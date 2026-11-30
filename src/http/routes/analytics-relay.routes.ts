import { createHash, timingSafeEqual } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../../core/config.js';
import { AuthenticationError, NotFoundError, ValidationError } from '../../core/errors.js';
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

function relayEvents(req: Request, res: Response): void {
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
  const candidates: z.infer<typeof eventSchema>[] = [];
  for (const raw of submitted.slice(0, granted)) {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success || !isFirstPartyEvent(parsed.data.event) || isServerOnlyEvent(parsed.data.event)) {
      dropped += 1;
      continue;
    }
    candidates.push(parsed.data);
  }

  let accepted = 0;
  for (const event of candidates) {
    if (enqueueAnalyticsEvent(buildWebEventRow(event, { receivedAt, country }))) accepted += 1;
    else dropped += 1;
  }
  res.status(202).json({ accepted, dropped });
}

const router = Router();

router.post('/', relayAuth, express.json({ limit: '64kb' }), relayEvents);

export { router as analyticsRelayRoutes };
