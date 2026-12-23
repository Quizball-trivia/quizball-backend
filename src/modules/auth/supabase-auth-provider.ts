import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { eligible, rollout } from './jwks-rollout.js';
import { JwksShadow } from './jwks-shadow.js';
import { createHash } from 'node:crypto';
import { config } from '../../core/config.js';
import { AppError, AuthenticationError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { withSpan } from '../../core/tracing.js';
import type { AuthIdentity } from '../../core/types.js';
import type { AuthProvider } from './auth.provider.js';

// Only failures attributable to the supplied token should invalidate a session.
// Key fetches can throw plain Node errors, including DNS and socket failures.
const INVALID_TOKEN_CODES = new Set([
  'ERR_JWT_EXPIRED', 'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWT_INVALID',
  'ERR_JWS_INVALID', 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JOSE_ALG_NOT_ALLOWED', 'ERR_JOSE_NOT_SUPPORTED',
]);

const INTROSPECTION_CACHE_MAX_TTL_MS = 60_000;
const INTROSPECTION_CACHE_MAX_ENTRIES = 5000;
const INTROSPECTION_DEADLINE_MS = 5_000;
const INTROSPECTION_FIRST_ATTEMPT_MS = 2_500;
const JWKS_DEADLINE_MS = 2_500;
const FREEZE_LATE_MS = 50;
const FREEZE_GRACE_MS = 250;

type IntrospectedUser = {
  id?: string;
  email?: string;
  phone?: string;
  phone_confirmed_at?: string | null;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
};

class BudgetExceededError extends Error {
  constructor(budgetMs: number) {
    super(`Timed out after ${budgetMs} ms`);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Settles within the budget even if the work ignores its abort signal. On Node 20 a signal made with
 * AbortSignal.any() can be garbage-collected while a request is stalled, so its timeout never fires.
 */
async function withinBudget<T>(budgetMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const endsAt = performance.now() + budgetMs;
  const expired = new Promise<never>((_resolve, reject) => {
    const expire = () => {
      const error = new BudgetExceededError(budgetMs);
      reject(error);
      controller.abort(error);
    };
    timer = setTimeout(() => {
      // After a freeze Node runs overdue timers before it reads answers that already arrived.
      if (performance.now() - endsAt < FREEZE_LATE_MS) expire();
      else timer = setTimeout(expire, FREEZE_GRACE_MS);
    }, budgetMs);
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * jose stops timing a key download once its headers arrive, and every later check joins that download.
 * Closing the connection makes jose drop it, so the next check starts a new one.
 */
function remoteKeys(url: string): JWTVerifyGetKey {
  const target = new URL(url);
  const agent = target.protocol === 'http:' ? new HttpAgent() : new HttpsAgent();
  // jose's own timer would also fire late after a freeze. The budget below already covers the download.
  const keys = createRemoteJWKSet(target, { agent, timeoutDuration: 60_000 });
  return (header, token) => withinBudget(JWKS_DEADLINE_MS, (signal) => {
    signal.addEventListener('abort', () => agent.destroy(), { once: true });
    return keys(header, token);
  });
}

const authUnavailable = () => new AppError('Authentication service temporarily unavailable', 503, ErrorCode.EXTERNAL_SERVICE_ERROR);

function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function tokenCacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function decodeJwtExpMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payloadSegment = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = payloadSegment.padEnd(
      payloadSegment.length + ((4 - (payloadSegment.length % 4)) % 4),
      '=',
    );
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

function cloneIdentity(identity: AuthIdentity): AuthIdentity {
  return {
    ...identity,
    claims: { ...identity.claims },
  };
}

type IntrospectionCacheEntry = {
  identity: AuthIdentity;
  expiresAtMs: number;
};

/**
 * Supabase auth provider.
 * JWKS-first verification with introspection fallback.
 */
export class SupabaseAuthProvider implements AuthProvider {
  private readonly baseUrl: string;
  private readonly anonKey: string;
  private readonly jwks: JWTVerifyGetKey | null;
  private readonly shadow = new JwksShadow();
  private shadowKeys?: JWTVerifyGetKey;
  private readonly issuer: string | undefined;
  private readonly audience: string | undefined;
  private readonly introspectionCache = new Map<string, IntrospectionCacheEntry>();
  private readonly introspectionInFlight = new Map<string, Promise<AuthIdentity>>();
  private readonly localTest: { issuer: string; jwks: ReturnType<typeof createRemoteJWKSet> } | null;

  constructor() {
    if (!config.SUPABASE_URL || !config.SUPABASE_ANON_KEY) {
      throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY are required');
    }

    this.baseUrl = config.SUPABASE_URL.replace(/\/$/, '');
    this.anonKey = config.SUPABASE_ANON_KEY;
    this.issuer = config.SUPABASE_JWT_ISSUER;
    this.audience = config.SUPABASE_JWT_AUDIENCE;

    // Create JWKS resolver if URL is configured
    // jose caches internally - create once at startup
    if (config.SUPABASE_JWKS_URL) {
      this.jwks = remoteKeys(config.SUPABASE_JWKS_URL);
      logger.info('Using JWKS verification for Supabase tokens');
    } else {
      this.jwks = null;
      logger.info('Using introspection fallback for Supabase tokens (no JWKS URL)');
    }
    this.localTest = config.NODE_ENV === 'local' && config.LOCAL_TEST_AUTH_ISSUER && config.LOCAL_TEST_AUTH_JWKS_URL
      ? { issuer: config.LOCAL_TEST_AUTH_ISSUER, jwks: createRemoteJWKSet(new URL(config.LOCAL_TEST_AUTH_JWKS_URL)) }
      : null;
    if (this.localTest) logger.info({ issuer: this.localTest.issuer }, 'Local test sign-in tokens accepted (NODE_ENV=local)');
  }

  /** The token was minted by the local test issuer (local stack only). Synchronous: real tokens take no extra step. */
  private isLocalTest(token: string): boolean {
    if (!this.localTest) return false;
    try {
      return decodeJwt(token).iss === this.localTest.issuer;
    } catch {
      return false;
    }
  }

  private async verifyLocalTest(token: string): Promise<AuthIdentity> {
    try {
      const { payload } = await jwtVerify(token, this.localTest!.jwks, { issuer: this.localTest!.issuer, audience: 'authenticated' });
      return this.extractIdentity(payload);
    } catch {
      throw new AuthenticationError('Invalid or expired token');
    }
  }

  async verifyToken(token: string): Promise<AuthIdentity> {
    const selected = !this.jwks && eligible(token, rollout.percent);
    return withSpan('auth.verify_token', {
      'quizball.auth_provider': 'supabase',
      'quizball.auth_verify_method': this.jwks ? 'jwks' : selected ? 'jwks_rollout' : 'introspection',
    }, async () => {
      if (this.isLocalTest(token)) return this.verifyLocalTest(token);
      if (selected) {
        const revision = rollout.revision;
        rollout.record('selected');
        try {
          this.shadowKeys ??= remoteKeys(`${this.baseUrl}/auth/v1/.well-known/jwks.json`);
          const identity = await this.verifyWithJwks(token, this.shadowKeys, true);
          if (!eligible(token, rollout.percent)) return this.verifyWithCachedIntrospection(token);
          rollout.record('verified');
          identity.phoneVerifiedAt = null;
          return this.withPhoneCheck(identity, token);
        } catch (err) {
          if (err instanceof AuthenticationError) {
            rollout.record('rejected');
            throw err;
          }
          rollout.record('fallback');
          rollout.suspend(revision);
          return this.verifyWithCachedIntrospection(token);
        }
      }
      if (this.jwks) {
        const identity = await this.verifyWithJwks(token);
        // JWT phone claims can be stale. Shadow comparisons still inspect the raw claims.
        identity.phoneVerifiedAt = null;
        return this.withPhoneCheck(identity, token);
      }
      return this.verifyWithCachedIntrospection(token);
    });
  }

  private withPhoneCheck(identity: AuthIdentity, token: string): AuthIdentity {
    const phone = normalizeOptionalText(identity.phoneNumber);
    if (!phone) return identity;
    const subject = identity.subject;
    // Attach only to this request's identity, never to the cached value or serialized claims.
    Object.defineProperty(identity, 'resolvePhoneConfirmation', {
      value: async () => {
        const current = await this.verifyWithIntrospection(token);
        if (current.subject !== subject || normalizeOptionalText(current.phoneNumber) !== phone) return null;
        return current.phoneVerifiedAt ?? null;
      },
    });
    return identity;
  }

  /**
   * Verify token using JWKS (preferred method).
   */
  private async verifyWithJwks(token: string, keys = this.jwks!, checkSession = false): Promise<AuthIdentity> {
    return withSpan('auth.verify_token.jwks', {
      'quizball.auth_provider': 'supabase',
    }, async () => {
      let stage = 'keys';
      try {
        // One budget for the key download and the session query, so the fallback still answers in time.
        const { payload, subject } = await withinBudget(JWKS_DEADLINE_MS, async () => {
          const { payload } = await jwtVerify(token, keys, {
            issuer: this.issuer || `${this.baseUrl}/auth/v1`,
            audience: this.audience || 'authenticated',
            requiredClaims: ['exp', 'sub'],
            algorithms: ['ES256', 'RS256'],
          });
          const subject = payload.sub;
          if (!subject || typeof subject !== 'string') throw new AuthenticationError('Invalid subject');
          if (checkSession) {
            stage = 'session';
            const { sessionActive } = await import('./jwks-session.js');
            if (!await sessionActive(subject, payload.session_id)) throw new AuthenticationError('Invalid session');
          }
          return { payload, subject };
        });
        // Match /user provisioning. Never infer a public nickname from OAuth metadata.
        return {
          provider: 'supabase',
          subject,
          email: typeof payload.email === 'string' ? payload.email : undefined,
          phoneNumber: normalizeOptionalText(payload.phone),
          phoneVerifiedAt: typeof payload.phone_confirmed_at === 'string' ? payload.phone_confirmed_at : null,
          claims: { app_metadata: payload.app_metadata, user_metadata: payload.user_metadata },
        };
      } catch (error) {
        if (error instanceof AuthenticationError) throw error;
        const code = (error as { code?: string } | null)?.code;
        if (!code || !INVALID_TOKEN_CODES.has(code)) {
          logger.warn({ stage, code, name: error instanceof Error ? error.name : undefined }, 'JWKS unavailable');
          throw authUnavailable();
        }
        throw new AuthenticationError('Invalid or expired token');
      }
    });
  }

  /**
   * Verify token using introspection (fallback method).
   * Calls Supabase /auth/v1/user endpoint.
   */
  private async verifyWithCachedIntrospection(token: string): Promise<AuthIdentity> {
    const cacheKey = tokenCacheKey(token);
    const cached = this.introspectionCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) {
      return this.withPhoneCheck(cloneIdentity(cached.identity), token);
    }
    if (cached) {
      this.introspectionCache.delete(cacheKey);
    }

    const existing = this.introspectionInFlight.get(cacheKey);
    if (existing) {
      return cloneIdentity(await existing);
    }

    const verification = this.verifyWithIntrospection(token)
      .then((identity) => {
        this.cacheIntrospectionResult(cacheKey, token, identity);
        return identity;
      })
      .finally(() => {
        this.introspectionInFlight.delete(cacheKey);
      });

    this.introspectionInFlight.set(cacheKey, verification);
    this.shadow.observe(verification, () => {
      this.shadowKeys ??= remoteKeys(`${this.baseUrl}/auth/v1/.well-known/jwks.json`);
      return this.verifyWithJwks(token, this.shadowKeys);
    });
    return cloneIdentity(await verification);
  }

  private cacheIntrospectionResult(cacheKey: string, token: string, identity: AuthIdentity): void {
    const expMs = decodeJwtExpMs(token);
    if (!expMs) return;

    const ttlMs = Math.min(expMs - Date.now(), INTROSPECTION_CACHE_MAX_TTL_MS);
    if (ttlMs <= 0) return;

    if (this.introspectionCache.size >= INTROSPECTION_CACHE_MAX_ENTRIES) {
      this.pruneIntrospectionCache();
    }
    this.introspectionCache.set(cacheKey, {
      identity: cloneIdentity(identity),
      expiresAtMs: Date.now() + ttlMs,
    });
  }

  private pruneIntrospectionCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.introspectionCache) {
      if (entry.expiresAtMs <= now) {
        this.introspectionCache.delete(key);
      }
    }
    while (this.introspectionCache.size >= INTROSPECTION_CACHE_MAX_ENTRIES) {
      const oldestKey = this.introspectionCache.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.introspectionCache.delete(oldestKey);
    }
  }

  private async verifyWithIntrospection(token: string): Promise<AuthIdentity> {
    return withSpan('auth.verify_token.introspection', {
      'quizball.auth_provider': 'supabase',
    }, async (span) => {
      try {
        // Retry a reset or stalled read once for this read-only GET, inside one shared deadline.
        // Never replay a refresh or OTP request.
        const endsAt = performance.now() + INTROSPECTION_DEADLINE_MS;
        const readUser = (budgetMs: number) => withinBudget(budgetMs, async (signal) => {
          const response = await fetch(`${this.baseUrl}/auth/v1/user`, {
            signal,
            headers: {
              Authorization: `Bearer ${token}`,
              apikey: this.anonKey,
            },
          });
          if (response.ok) return { ok: true as const, status: response.status, user: (await response.json()) as IntrospectedUser };
          await response.body?.cancel().catch(() => undefined);
          return { ok: false as const, status: response.status };
        });

        const result = await readUser(INTROSPECTION_FIRST_ATTEMPT_MS).catch((error: unknown) => {
          const failure = error as { code?: string; cause?: { code?: string } };
          const timedOut = error instanceof BudgetExceededError;
          const code = timedOut ? 'TIMEOUT' : failure?.cause?.code ?? failure?.code;
          const remainingMs = endsAt - performance.now();
          if (remainingMs <= 0 || (!timedOut && code !== 'ECONNRESET' && code !== 'UND_ERR_SOCKET')) throw error;
          logger.warn({ code }, 'Retrying interrupted token introspection');
          return readUser(remainingMs);
        });
        const { status } = result;
        span.setAttribute('http.response.status_code', status);
        if (!result.ok) {
          logger.warn({ status }, 'Token introspection failed');
          if (status === 429 || status === 408 || status >= 500) throw authUnavailable();
          throw new AuthenticationError('Invalid or expired token');
        }

        const { user } = result;
        if (!user.id) {
          throw new AuthenticationError('Invalid token: no user ID');
        }

        return {
          provider: 'supabase',
          subject: user.id,
          email: user.email,
          phoneNumber: user.phone,
          phoneVerifiedAt: user.phone_confirmed_at ?? null,
          claims: {
            app_metadata: user.app_metadata,
            user_metadata: user.user_metadata,
          },
        };
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }
        logger.error({ err: error }, 'Token introspection request failed');
        throw authUnavailable();
      }
    });
  }

  /**
   * Extract identity from JWT payload.
   */
  private extractIdentity(payload: JWTPayload): AuthIdentity {
    if (!payload.sub) {
      throw new AuthenticationError('Invalid token: no subject claim');
    }

    const userMetadata = payload.user_metadata as Record<string, unknown> | undefined;
    const name =
      (userMetadata?.full_name as string | undefined) ||
      (userMetadata?.name as string | undefined) ||
      (userMetadata?.preferred_username as string | undefined);
    const avatarUrl =
      (userMetadata?.avatar_url as string | undefined) ||
      (userMetadata?.picture as string | undefined);

    return {
      provider: 'supabase',
      subject: payload.sub,
      email: typeof payload.email === 'string' ? payload.email : undefined,
      phoneNumber: normalizeOptionalText(payload.phone),
      phoneVerifiedAt: typeof payload.phone_confirmed_at === 'string' ? payload.phone_confirmed_at : null,
      name,
      avatarUrl,
      claims: payload as Record<string, unknown>,
    };
  }
}

/**
 * Singleton instance.
 */
let authProviderInstance: SupabaseAuthProvider | null = null;

export function getAuthProvider(): AuthProvider {
  if (!authProviderInstance) {
    authProviderInstance = new SupabaseAuthProvider();
  }
  return authProviderInstance;
}
