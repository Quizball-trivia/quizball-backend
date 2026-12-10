import { createHash, randomUUID } from 'node:crypto';
import { PostHog } from 'posthog-node';
import { logger } from './logger.js';
import { sql } from '../db/index.js';
import { DbOverloadedError } from '../db/admission.js';
import { DISABLED_ANALYTICS_EVENTS } from './analytics/disabled-events.js';
import {
  analyticsEventsEnabled,
  analyticsQueueHasRoom,
  buildServerEventRow,
  enqueueAnalyticsEvent,
  isFirstPartyEvent,
  stopAnalyticsEvents,
} from './analytics/first-party.js';
import { parseClientPlatform, type ClientPlatform } from './client-platform.js';
import {
  campaignAttributionProperties,
  type CampaignAttribution,
} from './campaign-attribution.js';
import {
  utmAttributionProperties,
  type UtmAttribution,
} from './utm-attribution.js';

let posthogClient: PostHog | null = null;

// ── AI-user suppression ──────────────────────────────────────────────────
// AI opponents are persisted as real `users` rows (is_ai=true) so they can
// take part in matches, but they are NOT real people and must never become
// PostHog persons. Backend gameplay analytics fan out over every match member,
// so we short-circuit any capture/identify for a known AI id here — one choke
// point that covers all call sites.
//
// The guard resolves `is_ai` directly from the database (cached in-process with
// a short TTL), so it works regardless of process restarts/redeploys and does
// NOT depend on AI ids being registered at creation time. An account id that
// cannot be resolved fails CLOSED (event dropped): a bot must never reach
// analytics. Rows the caller already loaded (signup, login, /me) warm the cache,
// so a DB blip does not drop those people's events.
const AI_LOOKUP_TTL_MS = 5 * 60 * 1000; // 5 min — well within a match lifetime
// Partner players are Quizball users too: their events are kept, tagged access_type 'partner' with their
// partner_slug, so dashboards can count them overall and break them out. They never become PostHog persons.
type AccessType = 'guest' | 'member' | 'partner' | 'staff' | 'unknown';
const aiCache = new Map<string, { isAi: boolean; accessType: AccessType; partnerSlug?: string | null; expiresAt: number }>();
const aiLookupInFlight = new Map<string, Promise<boolean>>();

// trackEvent/identifyUser defer the actual capture behind an async AI lookup
// (fire-and-forget for callers). Track those pending promises so shutdown can
// await them before closing the client — otherwise events emitted near shutdown
// are captured against a shut-down client (lost).
const pendingAnalytics = new Set<Promise<void>>();
function runDeferred(task: () => Promise<void>): void {
  const p = task().finally(() => pendingAnalytics.delete(p));
  pendingAnalytics.add(p);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function pruneAiCache(): void {
  const now = Date.now();
  for (const [id, entry] of aiCache) {
    if (entry.expiresAt <= now) aiCache.delete(id);
  }
}

const AI_LOOKUP_RETRY_MS = 250;
const DROP_WARN_INTERVAL_MS = 60_000;

type UserLookupRow = {
  is_ai: boolean; is_seed?: boolean; is_guest: boolean; partner_slug?: string | null; role?: string | null;
};

function cacheUserRow(userId: string, row: UserLookupRow): void {
  if (aiCache.size > 5000) pruneAiCache();
  const accessType: AccessType = row.partner_slug ? 'partner'
    : row.role === 'partner_staff' ? 'staff'
    : row.is_guest === true ? 'guest'
    : row.is_guest === false ? 'member'
    : 'unknown';
  // Seed fillers are synthetic accounts too: never a person.
  aiCache.set(userId, { isAi: row.is_ai === true || row.is_seed === true, accessType, partnerSlug: row.partner_slug ?? null, expiresAt: Date.now() + AI_LOOKUP_TTL_MS });
}

function registeredAi(userId: string): boolean {
  const registered = aiCache.get(userId);
  return registered?.isAi === true && registered.expiresAt > Date.now();
}

// A DB outage would otherwise log one line per dropped event.
let failedSinceWarn = 0;
let lastDropWarnAt = 0;
function warnDropped(userId: string, error: Error | undefined): void {
  failedSinceWarn += 1;
  const now = Date.now();
  if (now - lastDropWarnAt < DROP_WARN_INTERVAL_MS) return;
  logger.warn({ error, userId, failedLookups: failedSinceWarn }, 'AI-user lookup unresolved; events dropped');
  failedSinceWarn = 0;
  lastDropWarnAt = now;
}

/**
 * Resolve whether a distinctId belongs to an AI user. Cached. An account id that cannot be resolved (the lookup
 * fails, or no users row, e.g. an insert not committed yet) is retried once, then treated as AI: its event is dropped
 * rather than risk a bot reaching analytics. Unresolved results are not cached, so the next event looks again.
 */
async function isAiUser(userId: string): Promise<boolean> {
  // distinctIds that aren't user UUIDs (e.g. anonymous web-SDK ids) are never AI.
  if (!userId || !isUuid(userId)) return false;

  const cached = aiCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.isAi;

  const existing = aiLookupInFlight.get(userId);
  if (existing) return existing;

  const lookup = (async () => {
    const select = async (): Promise<UserLookupRow | null | Error> => {
      try {
        const rows = await sql<UserLookupRow[]>`SELECT is_ai, is_seed, is_guest, partner_slug, role FROM users WHERE id = ${userId}`;
        return rows[0] ?? null;
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    };
    try {
      let row = await select();
      // An overloaded pool is not helped by a second query.
      if (row === null || (row instanceof Error && !(row instanceof DbOverloadedError))) {
        await new Promise((resolve) => setTimeout(resolve, AI_LOOKUP_RETRY_MS));
        row = await select();
      }
      // A row remembered while this lookup ran (a bot registered, a person signing in) wins.
      const meanwhile = aiCache.get(userId);
      if (meanwhile && meanwhile.expiresAt > Date.now() && (meanwhile.isAi || row === null || row instanceof Error)) {
        return meanwhile.isAi;
      }
      if (row === null || row instanceof Error) {
        warnDropped(userId, row ?? undefined);
        return true;
      }
      cacheUserRow(userId, row);
      return aiCache.get(userId)!.isAi;
    } finally {
      aiLookupInFlight.delete(userId);
    }
  })();

  aiLookupInFlight.set(userId, lookup);
  return lookup;
}

/**
 * Warm the AI suppression cache for a freshly-created AI user. Optional —
 * the guard works without it (it falls back to a DB lookup) — but calling it
 * at AI-creation time avoids the first event for that user racing the lookup.
 * Kept as a stable export so existing call sites continue to compile.
 */
export function registerAiUserId(userId: string): void {
  if (!userId || !isUuid(userId)) return;
  aiCache.set(userId, { isAi: true, accessType: 'unknown', expiresAt: Date.now() + AI_LOOKUP_TTL_MS });
}

export function getPostHogFlagsConfig(): { apiKey: string; host: string } | null {
  if (!process.env.POSTHOG_API_KEY) return null;
  return {
    apiKey: process.env.POSTHOG_API_KEY,
    host: (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/+$/, ''),
  };
}

export function getPostHogClient(): PostHog | null {
  if (!process.env.POSTHOG_API_KEY) {
    return null;
  }

  if (!posthogClient) {
    posthogClient = new PostHog(process.env.POSTHOG_API_KEY, {
      host: process.env.POSTHOG_HOST || 'https://us.i.posthog.com',
      flushAt: 10, // Flush after 10 events
      flushInterval: 10000, // Flush every 10 seconds
    });

    logger.info('PostHog client initialized');
  }

  return posthogClient;
}

export async function shutdownPostHog(): Promise<void> {
  if (posthogClient) {
    // Let any in-flight deferred captures (behind the async AI lookup) settle so
    // their events reach the client before we flush + close it.
    if (pendingAnalytics.size > 0) {
      await Promise.allSettled([...pendingAnalytics]);
    }
    await posthogClient.shutdown();
    posthogClient = null;
    logger.info('PostHog client shutdown');
  }
}

// Helper function to track events
export function trackEvent(
  eventName: string,
  distinctId: string,
  properties?: Record<string, any>,
  delivery?: {
    /** Stable UUID for retry-safe server events. */
    uuid?: string;
    /** Stable occurrence time paired with uuid for PostHog deduplication. */
    occurredAt?: string | Date;
  },
): void {
  const client = DISABLED_ANALYTICS_EVENTS.has(eventName) ? null : getPostHogClient();
  // The first-party mirror has its own allowlist: some events PostHog no longer receives are kept here.
  const mirror = isFirstPartyEvent(eventName) && analyticsEventsEnabled() && analyticsQueueHasRoom();
  if (!client && !mirror) return;

  // Stamp the time the event actually occurred (now), BEFORE the async AI
  // lookup — otherwise a slow DB lookup would skew $timestamp later.
  const requestedOccurredAt = delivery?.occurredAt
    ? new Date(delivery.occurredAt)
    : new Date();
  const occurredAt = Number.isFinite(requestedOccurredAt.getTime())
    ? requestedOccurredAt
    : new Date();

  // Resolve AI status asynchronously, then capture. Callers stay synchronous
  // (fire-and-forget); a known AI distinctId never reaches PostHog. Registered as
  // pending so shutdown awaits it.
  runDeferred(async () => {
    try {
      if (await isAiUser(distinctId)) return;
      const audience = aiCache.get(distinctId);
      const fresh = audience && audience.expiresAt > Date.now() ? audience : null;
      const accessType = fresh?.accessType ?? 'unknown';
      const serverProperties = {
        access_type: accessType,
        ...(fresh?.partnerSlug ? { partner_slug: fresh.partnerSlug } : {}),
      };
      if (client) {
        try {
          client.capture({
            distinctId,
            event: eventName,
            ...(delivery?.uuid ? { uuid: delivery.uuid } : {}),
            timestamp: occurredAt,
            properties: {
              ...properties,
              ...serverProperties,
              // Server SDK captures identified events by default. Guest/unknown
              // gameplay must remain measurable without creating a PostHog person.
              ...(accessType === 'member' ? {} : { $process_person_profile: false }),
              event_source: 'server',
              $timestamp: occurredAt.toISOString(),
              environment: process.env.NODE_ENV || 'development',
            },
          });
        } catch (error) {
          logger.error({ error }, 'Failed to track PostHog event');
        }
      }
      if (mirror) {
        enqueueAnalyticsEvent(buildServerEventRow({
          id: delivery?.uuid && isUuid(delivery.uuid) ? delivery.uuid : randomUUID(),
          event: eventName,
          distinctId,
          userId: isUuid(distinctId) && fresh && fresh.accessType !== 'unknown' ? distinctId.toLowerCase() : null,
          occurredAt,
          properties: {
            ...properties,
            ...serverProperties,
            event_source: 'server',
            environment: process.env.NODE_ENV || 'development',
          },
        }));
      }
    } catch (error) {
      logger.error({ error }, 'Failed to track analytics event');
    }
  });
}

/**
 * Shutdown, before the DB pool closes: let deferred trackEvent calls (behind the
 * AI lookup) reach the first-party queue, then drain it.
 */
export async function shutdownAnalyticsEvents(): Promise<void> {
  if (pendingAnalytics.size > 0) {
    await Promise.race([
      Promise.allSettled([...pendingAnalytics]),
      new Promise((resolve) => setTimeout(resolve, 2_000).unref()),
    ]);
  }
  await stopAnalyticsEvents();
}

/**
 * Convert an internal idempotency key into a namespaced UUID. PostHog retries
 * deduplicate on this UUID together with event time and distinct ID.
 */
export function stableAnalyticsEventUuid(idempotencyKey: string): string {
  const bytes = createHash('sha256')
    .update(`quizball-analytics:${idempotencyKey}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Helper function to identify users (set user properties)
export function identifyUser(
  userId: string,
  properties: Record<string, any>
): void {
  const client = getPostHogClient();
  if (!client) return;

  runDeferred(async () => {
    try {
      if (await isAiUser(userId)) return;
      const audience = aiCache.get(userId);
      // A match participant may be a guest. Only confirmed members should
      // create or update a PostHog person; a failed lookup can retry later.
      if (!audience || audience.expiresAt <= Date.now() || audience.accessType !== 'member') return;
      client.identify({
        distinctId: userId,
        properties: {
          ...properties,
        },
      });
    } catch (error) {
      logger.error({ error }, 'Failed to identify user in PostHog');
    }
  });
}

export type AnalyticsUserProfile = {
  id: string;
  email?: string | null;
  nickname?: string | null;
  created_at?: string | null;
  country?: string | null;
  favorite_club?: string | null;
  preferred_language?: string | null;
  is_ai?: boolean;
  is_seed?: boolean;
  is_guest?: boolean;
  partner_slug?: string | null;
  role?: string | null;
};

/** A users row the caller already holds answers the AI check without a DB round trip. */
function rememberUserRow(user: AnalyticsUserProfile): void {
  if (!isUuid(user.id) || typeof user.is_ai !== 'boolean' || typeof user.is_seed !== 'boolean'
    || typeof user.is_guest !== 'boolean') return;
  if (registeredAi(user.id)) return;
  cacheUserRow(user.id, {
    is_ai: user.is_ai, is_seed: user.is_seed, is_guest: user.is_guest, partner_slug: user.partner_slug, role: user.role,
  });
}

export function identifyUserProfile(user: AnalyticsUserProfile): void {
  rememberUserRow(user);
  const displayName = user.nickname ?? user.email ?? user.id;

  identifyUser(user.id, {
    $email: user.email ?? undefined,
    $name: displayName,
    email: user.email ?? undefined,
    name: displayName,
    nickname: user.nickname ?? undefined,
    created_at: user.created_at ?? undefined,
    country: user.country ?? undefined,
    favorite_club: user.favorite_club ?? undefined,
    preferred_language: user.preferred_language ?? undefined,
  });
}

/**
 * Emit the canonical signup conversion from the only authoritative point: the
 * successful application-user insert. Campaign conversion IDs correlate an
 * email-confirmation callback across browsers without accepting a client-
 * supplied PostHog person ID or merging unrelated person histories.
 */
export function trackAccountCreated(
  user: AnalyticsUserProfile,
  method: string,
  attribution?: CampaignAttribution | null,
  utm?: UtmAttribution | null,
  clientPlatform: ClientPlatform = 'unknown',
): void {
  identifyUserProfile(user);

  trackEvent('account_created', user.id, {
    method,
    is_new_user: true,
    signup_platform: parseClientPlatform(clientPlatform),
    signup_attribution_version: 1,
    ...(attribution ? campaignAttributionProperties(attribution) : {}),
    ...(utm ? utmAttributionProperties(utm) : {}),
  });
}

// ── Session-restore identify dedup ───────────────────────────────────────────
// identifyUserProfile fires on signup/fresh-login only, so already-authenticated
// users (session restore, no fresh sign-in) never get email/nickname attached
// and show up as bare-UUID persons in PostHog. maybeIdentifyUserProfile closes
// that gap from a "user is active" signal (GET /users/me) WITHOUT spamming: it
// identifies each user at most once per UTC day.
//
// The dedup marker lives in Redis (`identify:{userId}:{utcDate}`, SET NX EX) so
// it survives redeploys and is shared across instances — otherwise an in-memory
// marker resets on every deploy / differs per instance, re-identifying each
// active user many times (the identify-event spam). Falls back to an in-memory
// Map if Redis is unavailable, so identify never breaks. The marker is claimed
// only when we actually dispatch identify, so a no-op run never burns the slot.
const IDENTIFY_DEDUP_TTL_SEC = 26 * 60 * 60; // > 24h so a day is always covered
const identifiedTodayFallback = new Map<string, string>(); // userId -> 'YYYY-MM-DD'

function identifyDedupKey(userId: string, utcDate: string): string {
  return `identify:${userId}:${utcDate}`;
}

export async function maybeIdentifyUserProfile(user: AnalyticsUserProfile): Promise<void> {
  // Warm even when today's identify is already done: /me is the steadiest proof this account is a person.
  rememberUserRow(user);
  if (!getPostHogClient()) return;
  const today = new Date().toISOString().slice(0, 10);

  let claimed = false;
  try {
    // Lazy import to avoid a static core -> realtime dependency.
    const { getRedisClient } = await import('../realtime/redis.js');
    const redis = getRedisClient();
    if (redis && redis.isOpen) {
      const result = await redis.set(identifyDedupKey(user.id, today), '1', {
        NX: true,
        EX: IDENTIFY_DEDUP_TTL_SEC,
      });
      // NX returns 'OK' only when we won the claim; null means already identified.
      if (result !== 'OK') return;
      claimed = true;
    }
  } catch (error) {
    logger.warn({ error, userId: user.id }, 'Identify dedup: Redis unavailable, using in-memory fallback');
  }

  if (!claimed) {
    // Redis missing/unavailable — fall back to per-process daily dedup.
    if (identifiedTodayFallback.get(user.id) === today) return;
    // Prune entries from previous days so a prolonged Redis outage doesn't
    // turn this map into an unbounded leak (it only ever needs today's users).
    for (const [userId, date] of identifiedTodayFallback) {
      if (date !== today) identifiedTodayFallback.delete(userId);
    }
    identifiedTodayFallback.set(user.id, today);
  }

  identifyUserProfile(user);
}

// Alias user (link anonymous ID to identified user)
export function aliasUser(alias: string, distinctId: string): void {
  const client = getPostHogClient();
  if (!client) return;

  try {
    client.alias({
      distinctId,
      alias,
    });
  } catch (error) {
    logger.error({ error }, 'Failed to alias user in PostHog');
  }
}
