import { createHash } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { logger } from '../../core/logger.js';

export const STEPS = [0, 5, 25, 50, 100];
export const rolloutKey = (environment: string, url: string) =>
  `quizball:auth:jwks:v1:${environment}:${new URL(url).host}`;

type Reader = { isReady: boolean; get(key: string): Promise<string | null> };
type Controller = Reader & {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
};
type Plan = { percent: number; issuedAt: number; expiresAt: number };
const MAX_AGE = 15_000;

// Unverified claims select a verification path only. Neither path trusts this decode.
export function eligible(token: string, percent: number) {
  if (!percent) return false;
  try {
    if (decodeProtectedHeader(token).alg !== 'ES256') return false;
    const { sub } = decodeJwt(token);
    if (!sub || typeof sub !== 'string') return false;
    const bucket = createHash('sha256').update('quizball-jwks-v1:' + sub).digest().readUInt32BE(0);
    return bucket / 0x100000000 < percent / 100;
  } catch { return false; }
}

export class JwksRollout {
  private plan?: Plan;
  private lastRead = 0;
  private blockedUntil = 0;
  private disable?: (issuedAt: number) => Promise<unknown>;
  get revision() { return this.plan?.issuedAt; }
  private refreshing = false;
  private counts: Record<string, number> = {};

  get percent() {
    const now = Date.now();
    return this.plan && now - this.lastRead < MAX_AGE && now < this.plan.expiresAt
      && this.plan.issuedAt > this.blockedUntil ? this.plan.percent : 0;
  }

  record(event: 'selected' | 'verified' | 'rejected' | 'fallback') {
    this.counts[event] = (this.counts[event] ?? 0) + 1;
  }

  // A failed key or session service stops this replica using this plan.
  // Never let malformed or expired user tokens trip the circuit.
  suspend(revision: number | undefined) {
    if (!revision || revision !== this.revision || revision <= this.blockedUntil) return;
    this.blockedUntil = revision;
    void this.disable?.(revision).catch(() => logger.warn('JWKS shared rollback failed'));
    logger.warn({ replica: process.env.RAILWAY_REPLICA_ID }, 'JWKS rollout suspended on replica');
  }

  async refresh(client: Reader | null, key: string) {
    if (this.refreshing) return;
    this.refreshing = true;
    const started = Date.now();
    const previous = this.percent;
    try {
      const raw = client?.isReady ? await client.get(key) : null;
      const p: Plan | null = raw ? JSON.parse(raw) : null;
      const shadow = process.env.SUPABASE_JWKS_SHADOW_START;
      this.plan = p && STEPS.includes(p.percent) && Number.isSafeInteger(p.issuedAt)
        && Number.isSafeInteger(p.expiresAt) && p.issuedAt <= started
        && p.expiresAt > started && p.expiresAt - p.issuedAt <= 86_400_000
        && (!shadow || p.issuedAt >= Date.parse(shadow) + 86_400_000)
        ? p : undefined;
      this.lastRead = started;
    } catch {
      this.plan = undefined;
    } finally {
      this.refreshing = false;
      if (previous !== this.percent) logger.info({ percent: this.percent }, 'JWKS rollout changed');
    }
  }

  start(getClient: () => Controller | null, key: string) {
    this.disable = async revision => {
      const client = getClient();
      if (!client?.isReady) throw Error('Control client offline');
      // Never cancel a newer plan from a late in-flight error.
      return client.eval(`
        local raw = redis.call('get', KEYS[1])
        if raw and cjson.decode(raw).issuedAt == tonumber(ARGV[1]) then
          return redis.call('del', KEYS[1])
        end
        return 0`, { keys: [key], arguments: [String(revision)] });
    };
    const poll = () => this.refresh(getClient(), key);
    void poll();
    setInterval(poll, 5_000).unref();
    setInterval(() => {
      logger.info({ replica: process.env.RAILWAY_REPLICA_ID, percent: this.percent, counts: this.counts }, 'JWKS rollout interval');
      this.counts = {};
    }, 60_000).unref();
  }
}

export const rollout = new JwksRollout();
