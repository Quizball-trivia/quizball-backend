import { createHash, timingSafeEqual } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { AuthenticationError, NotFoundError, ValidationError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import {
  buildWebEventRow,
  enqueueAnalyticsEvent,
  isFirstPartyEvent,
  isServerOnlyEvent,
} from '../../core/analytics/first-party.js';

/**
 * POST /api/v1/e: web analytics events relayed by the Next.js /api/e route (server to server, shared secret).
 * Mounted ahead of the /api/v1 per-IP limiter and the app-wide body parsers: every request comes from a few relay
 * IPs, so it is limited per visitor (x-qb-client-key) instead.
 */

const MAX_EVENTS = 50;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_EVENTS = 600;
const RATE_MAX_KEYS = 50_000;

const envelopeSchema = z.object({ events: z.array(z.unknown()).min(1).max(MAX_EVENTS) });
const eventSchema = z.object({
  id: z.string().uuid(),
  event: z.string().min(1).max(200),
  ts: z.string().datetime({ offset: true }),
  distinct_id: z.string().min(1).max(200),
  session_id: z.string().max(200).nullish(),
  props: z.record(z.unknown()).nullish(),
});

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

function relayAuth(req: Request, _res: Response, next: NextFunction): void {
  const secret = config.ANALYTICS_RELAY_SECRET;
  if (!secret) {
    next(new NotFoundError('Not found'));
    return;
  }
  const given = req.get('x-qb-relay-secret') ?? '';
  // Digests are equal-length, so the comparison is constant-time without leaking the secret's length.
  if (!timingSafeEqual(digest(given), digest(secret))) {
    next(new AuthenticationError('Invalid relay secret'));
    return;
  }
  next();
}

// Two-window approximation of a sliding window, per replica.
const rateWindows = new Map<string, { start: number; current: number; previous: number }>();

/** How many of `wanted` events this client may still send in the trailing minute; consumes them. */
export function takeRelayBudget(key: string, wanted: number, now = Date.now()): number {
  const windowStart = now - (now % RATE_WINDOW_MS);
  let entry = rateWindows.get(key);
  if (!entry) {
    if (rateWindows.size >= RATE_MAX_KEYS) pruneRateWindows(windowStart);
    entry = { start: windowStart, current: 0, previous: 0 };
    rateWindows.set(key, entry);
  } else if (entry.start !== windowStart) {
    entry.previous = entry.start === windowStart - RATE_WINDOW_MS ? entry.current : 0;
    entry.current = 0;
    entry.start = windowStart;
  }
  const elapsed = (now - windowStart) / RATE_WINDOW_MS;
  const used = entry.previous * (1 - elapsed) + entry.current;
  const granted = Math.max(0, Math.min(wanted, Math.floor(RATE_MAX_EVENTS - used)));
  entry.current += granted;
  return granted;
}

function pruneRateWindows(windowStart: number): void {
  for (const [key, entry] of rateWindows) {
    if (entry.start < windowStart - RATE_WINDOW_MS) rateWindows.delete(key);
  }
  // Still full of live keys: fail open rather than grow without bound.
  if (rateWindows.size >= RATE_MAX_KEYS) rateWindows.clear();
}

export function resetRelayRateLimit(): void {
  rateWindows.clear();
}

async function defaultBotLookup(ids: string[]): Promise<Set<string>> {
  const rows = await sql<{ id: string }[]>`SELECT id::text FROM users WHERE id = ANY(${ids}::uuid[]) AND (is_ai OR is_seed)`;
  return new Set(rows.map((r) => r.id));
}
let botLookup = defaultBotLookup;
/** The pool bounds acquiring a connection, not a query that hangs once running; the batch must not wait on one. */
const BOT_LOOKUP_DEADLINE_MS = 1500;
let botLookupDeadlineMs = BOT_LOOKUP_DEADLINE_MS;

export function setRelayBotLookupForTests(fn: ((ids: string[]) => Promise<Set<string>>) | null, deadlineMs?: number): void {
  botLookup = fn ?? defaultBotLookup;
  botLookupDeadlineMs = deadlineMs ?? BOT_LOOKUP_DEADLINE_MS;
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`bot-account check exceeded ${ms} ms`)), ms);
    timer.unref?.();
  });
  work.catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Account ids among the rows' user ids (the cleaned distinct ids that are stored) that are bots or seed fillers. Bots never run a
 * browser, so this only stops a client that sends a bot's id. Anonymous browser ids are UUID-shaped too and simply
 * match nothing. A failed lookup keeps the batch: dropping every identified visitor's events on a database blip
 * would cost real data.
 */
async function botUserIds(rows: { user_id: string | null }[]): Promise<Set<string>> {
  const ids = [...new Set(rows.map((r) => r.user_id).filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Set();
  try {
    return await withDeadline(botLookup(ids), botLookupDeadlineMs);
  } catch (error) {
    logger.warn({ error }, 'Analytics relay: bot-account check failed; batch kept');
    return new Set();
  }
}

async function relayEvents(req: Request, res: Response): Promise<void> {
  const envelope = envelopeSchema.safeParse(req.body);
  if (!envelope.success) throw new ValidationError('Invalid analytics batch');

  const receivedAt = new Date();
  const countryHeader = req.get('x-qb-country');
  const country = countryHeader && /^[A-Z]{2}$/.test(countryHeader) ? countryHeader : null;
  const clientKey = (req.get('x-qb-client-key') ?? '').slice(0, 128) || `ip:${req.ip ?? ''}`;

  // Every submitted entry is charged before validation, so junk batches spend the client's budget too.
  const submitted = envelope.data.events;
  const granted = takeRelayBudget(clientKey, submitted.length);
  let dropped = submitted.length - granted;
  const rows: ReturnType<typeof buildWebEventRow>[] = [];
  for (const raw of submitted.slice(0, granted)) {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success || !isFirstPartyEvent(parsed.data.event) || isServerOnlyEvent(parsed.data.event)) {
      dropped += 1;
      continue;
    }
    rows.push(buildWebEventRow(parsed.data, { receivedAt, country }));
  }

  const bots = await botUserIds(rows);
  let accepted = 0;
  for (const row of rows) {
    if ((row.user_id !== null && bots.has(row.user_id)) || !enqueueAnalyticsEvent(row)) dropped += 1;
    else accepted += 1;
  }
  res.status(202).json({ accepted, dropped });
}

const router = Router();

router.post('/', relayAuth, express.json({ limit: '64kb' }), (req, res, next) => {
  relayEvents(req, res).catch(next);
});

export { router as analyticsRelayRoutes };
