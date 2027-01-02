/**
 * First-party analytics events (analytics.events), write-behind. Server events (trackEvent) and web events (the
 * POST /api/v1/e relay) are pushed into one bounded in-process queue that is flushed every 2 s with a single multi-row
 * INSERT ... ON CONFLICT (id) DO NOTHING. Nothing here runs on a request's critical path or ever throws to a caller.
 *
 * Best-effort: a failed insert is retried once on the next flush, then dropped; the queue is lost on a crash; shutdown
 * drains for at most 2 s.
 */
import { sql, withStatementTimeout } from '../../db/index.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

export const FIRST_PARTY_EVENTS: ReadonlySet<string> = new Set([
  '$pageview', '$web_vitals', '$identify',
  'api_error', 'auth_panel_shown', 'auth_started',
  'campaign_quiz_hub_click', 'campaign_quiz_hub_view', 'campaign_quiz_page_view',
  'daily_challenge_completed', 'daily_challenge_quit', 'daily_challenge_started',
  'friend_lobby_invite_accepted', 'friend_lobby_invite_sent', 'friend_message_sent',
  'game_complete', 'game_start', 'game_view',
  'guest_converted', 'guest_member_play_started', 'guest_play_started', 'guest_returning_member_linked',
  'item_purchased', 'graphics_view', 'kickoff_answer_trace', 'lobby_created', 'lobby_joined',
  'match_completed', 'match_disconnected', 'match_forfeit', 'match_started',
  'matchmaking_human_found', 'matchmaking_started',
  'mobile_verification_failed', 'mode_selected', 'onboarding_completed',
  'partner_play_cancelled', 'partner_play_finished', 'partner_play_started',
  'partner_player_blocked', 'partner_player_unblocked', 'partner_ranked_match_found', 'partner_request_refused',
  'partner_score_delivered', 'partner_score_delivery_failed', 'partner_session_started',
  'purchase_cancelled', 'purchase_modal_opened',
  'customise_opened', 'coin_offer_shown', 'coin_offer_clicked',
  'checkout_opened', 'checkout_closed', 'checkout_started', 'checkout_returned',
  'store_test_seen', 'shirt_tried', 'shirt_goal_set', 'shirt_goal_shown',
  'quiz_complete', 'quiz_start', 'ranked_queue_join_ignored',
  'season3_trailer_impression', 'season3_trailer_click', 'season3_trailer_started', 'season3_trailer_progress',
  'season3_trailer_completed', 'season3_trailer_skip', 'season3_trailer_close', 'season3_trailer_error',
  'signup_click', 'signup_page_view', 'signup_started',
  'socket_connection_failed', 'socket_reconnected', 'store_viewed',
  'account_created', 'wl_checkin_completed', 'wl_entry_completed', 'lobby_invite_copied',
]);

// The web still sends match_started for ranked/friendly (the server doesn't) and is the only match_forfeit producer.
const SERVER_ONLY_EVENTS: ReadonlySet<string> = new Set([
  'account_created', 'match_completed', 'ranked_queue_join_ignored', 'lobby_created', 'lobby_joined',
  'friend_message_sent',
]);

export function isFirstPartyEvent(event: string): boolean {
  return FIRST_PARTY_EVENTS.has(event);
}

/** Events the server records authoritatively; a web copy of one is dropped at the relay. */
export function isServerOnlyEvent(event: string): boolean {
  return SERVER_ONLY_EVENTS.has(event) || event.startsWith('partner_');
}

export function isUuidShaped(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// ── Property sanitiser ───────────────────────────────────────────────────────

export type PropValue = string | number | boolean;

export interface AnalyticsEventRow {
  id: string;
  ts: string;
  event: string;
  source: 'web' | 'server';
  distinct_id: string;
  user_id: string | null;
  session_id: string | null;
  path: string | null;
  host: string | null;
  referring_domain: string | null;
  country: string | null;
  browser: string | null;
  os: string | null;
  device_type: string | null;
  props: Record<string, PropValue>;
}

type ColumnName = 'path' | 'host' | 'referring_domain' | 'browser' | 'os' | 'device_type' | 'session_id';

const COLUMN_PROPS: Readonly<Record<string, ColumnName>> = {
  $pathname: 'path',
  $host: 'host',
  $referring_domain: 'referring_domain',
  $browser: 'browser',
  $os: 'os',
  $device_type: 'device_type',
  $session_id: 'session_id',
};

const MAX_STRING = 300;
const MAX_KEY = 100;
const MAX_KEYS = 40;
const MAX_PROPS_BYTES = 4096;

const DROPPED_KEYS: ReadonlySet<string> = new Set([
  '$set', '$set_once', '$active_feature_flags', 'token', '$sent_at', '$lib_version', '$insert_id', '$window_id',
  '$pageview_id', '$time', 'distinct_id', '$ip',
]);
const SENSITIVE_KEY = /email|phone|password|token/i;
// Person names only; item_name, category_name and the like are useful and not personal.
const PERSON_NAME_KEY = /^\$?(?:name|nickname|username|display_name|first_name|last_name|full_name)$/i;
const PRIORITY_KEY = /^(?:\$current_url$|\$referrer$|\$search_engine$|\$raw_user_agent$|\$anon_distinct_id$|\$initial_|utm_|\$web_vitals_|\$session_entry_|\$lib$)/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Postgres jsonb/text reject NUL and unpaired surrogates (a cut can split a pair), and one bad row fails the whole batch. */
export function cleanText(value: string, max = MAX_STRING): string {
  return value.replace(/\u0000/g, '').slice(0, max).replace(LONE_SURROGATE, '�');
}

// URL properties are normalised server-side too: the relay is public, so the browser's sanitiser is not a guarantee.
const URL_KEY = /^\$(?:current_url|referrer|initial_current_url|initial_referrer|session_entry_url|session_entry_referrer)$/;
const PATH_KEY = /^\$(?:pathname|initial_pathname|session_entry_pathname|prev_pageview_pathname)$/;
const KEPT_QUERY = /^(?:utm_[a-z_]+|gclid|fbclid|ref|lang|locale)$/i;
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Hyphen-free mixed letters+digits of 20+ chars: tokens and codes, never our hyphenated SEO slugs.
const TOKEN_SEGMENT = /^(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{20,}$/;
const OWN_HOST = /(?:^|\.)quizball\.(?:io|com)$/i;

/** Profile URLs carry the player's nickname; ids and tokens are masked wherever they appear. */
export function normalizePath(path: string): string {
  const segments = path.split('/');
  return segments.map((segment, i) => {
    if (i > 0 && /^profile$/i.test(segments[i - 1] ?? '') && segment !== '') return ':id';
    if (UUID_SEGMENT.test(segment) || TOKEN_SEGMENT.test(segment)) return ':id';
    return segment;
  }).join('/');
}

export function normalizeUrl(value: string, sameSiteOnly = false): string | null {
  if (value === '$direct') return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value.startsWith('/') ? normalizePath(value.split(/[?#]/)[0] ?? '') : null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (sameSiteOnly && !OWN_HOST.test(url.hostname)) return url.origin;
  const kept = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (KEPT_QUERY.test(k)) kept.append(k, v);
  const query = kept.toString();
  return `${url.origin}${normalizePath(url.pathname)}${query ? `?${query}` : ''}`;
}

function isDroppedKey(key: string): boolean {
  if (DROPPED_KEYS.has(key)) return true;
  if (key.startsWith('$feature/') || key.startsWith('$elements')) return true;
  return SENSITIVE_KEY.test(key) || PERSON_NAME_KEY.test(key);
}

function primitive(value: unknown, key = ''): PropValue | undefined {
  if (typeof value === 'string') {
    if (URL_KEY.test(key)) {
      const url = normalizeUrl(value, /referrer$/.test(key));
      return url === null ? undefined : cleanText(url);
    }
    if (PATH_KEY.test(key)) return cleanText(normalizePath(value.split(/[?#]/)[0] ?? ''));
    // API error endpoints are grouped in charts: one label per route, not per id or query.
    if (key === 'endpoint') {
      return cleanText(normalizePath(value.split(/[?#]/)[0] ?? '').replace(/\/\d+(?=\/|$)/g, '/:id'));
    }
    return cleanText(value);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

export function sanitizeEventProperties(input: unknown): {
  columns: Partial<Record<ColumnName, string>>;
  props: Record<string, PropValue>;
} {
  const columns: Partial<Record<ColumnName, string>> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { columns, props: {} };

  const priority: Array<[string, PropValue]> = [];
  const custom: Array<[string, PropValue]> = [];
  const other: Array<[string, PropValue]> = [];
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const column = Object.prototype.hasOwnProperty.call(COLUMN_PROPS, key) ? COLUMN_PROPS[key] : undefined;
    if (column) {
      if (typeof raw === 'string' && raw !== '') {
        columns[column] = cleanText(column === 'path' ? normalizePath(raw.split(/[?#]/)[0] ?? '') : raw);
      }
      continue;
    }
    // A NUL or lone surrogate in a jsonb key would make Postgres reject the whole batch, so keys are cleaned too.
    const cleanKey = cleanText(key, MAX_KEY);
    if (cleanKey.length === 0 || cleanKey !== key || isDroppedKey(key)) continue;
    const value = primitive(raw, key);
    if (value === undefined) continue;
    if (PRIORITY_KEY.test(key)) priority.push([key, value]);
    else if (key.startsWith('$')) other.push([key, value]);
    else custom.push([key, value]);
  }

  // Bounded keys: the properties people chart on win over posthog-js's own bookkeeping.
  const kept = [...priority, ...custom, ...other].slice(0, MAX_KEYS);
  let props = Object.fromEntries(kept);
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(props)) > MAX_PROPS_BYTES) {
    kept.pop();
    props = Object.fromEntries(kept);
  }
  return { columns, props };
}

// ── Row builders ─────────────────────────────────────────────────────────────

const WEB_TS_PAST_MS = 24 * 60 * 60 * 1000;
const WEB_TS_FUTURE_MS = 5 * 60 * 1000;

/** Web clocks are untrusted: keep the occurrence time within [received - 1 day, received + 5 min]. */
export function clampWebTimestamp(ts: string, receivedAt: Date): Date {
  const received = receivedAt.getTime();
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return new Date(received);
  return new Date(Math.min(Math.max(parsed, received - WEB_TS_PAST_MS), received + WEB_TS_FUTURE_MS));
}

export function buildServerEventRow(input: {
  id: string;
  event: string;
  distinctId: string;
  userId: string | null;
  occurredAt: Date;
  properties: Record<string, unknown>;
}): AnalyticsEventRow {
  const { columns, props } = sanitizeEventProperties(input.properties);
  return {
    id: input.id,
    ts: input.occurredAt.toISOString(),
    event: input.event,
    source: 'server',
    distinct_id: cleanText(input.distinctId, 200),
    user_id: input.userId,
    session_id: columns.session_id ?? null,
    path: columns.path ?? null,
    host: columns.host ?? null,
    referring_domain: columns.referring_domain ?? null,
    country: null,
    browser: columns.browser ?? null,
    os: columns.os ?? null,
    device_type: columns.device_type ?? null,
    props,
  };
}

export function buildWebEventRow(
  input: { id: string; event: string; ts: string; distinct_id: string; session_id?: string | null; props?: unknown },
  context: { receivedAt: Date; country: string | null },
): AnalyticsEventRow {
  const { columns, props } = sanitizeEventProperties(input.props);
  const distinctId = cleanText(input.distinct_id, 200);
  const sessionId = input.session_id ? cleanText(input.session_id, 200) : columns.session_id;
  return {
    id: input.id,
    ts: clampWebTimestamp(input.ts, context.receivedAt).toISOString(),
    event: input.event,
    source: 'web',
    distinct_id: distinctId,
    user_id: isUuidShaped(distinctId) ? distinctId.toLowerCase() : null,
    session_id: sessionId || null,
    path: columns.path ?? null,
    host: columns.host ?? null,
    referring_domain: columns.referring_domain ?? null,
    country: context.country && /^[A-Z]{2}$/.test(context.country) ? context.country : null,
    browser: columns.browser ?? null,
    os: columns.os ?? null,
    device_type: columns.device_type ?? null,
    props,
  };
}

// ── Buffer ───────────────────────────────────────────────────────────────────

const MAX_QUEUE = 5_000;
const FLUSH_MS = 2_000;
const MAX_ROWS_PER_INSERT = 1_000;
const LOG_EVERY_MS = 60_000;
const SHUTDOWN_DRAIN_MS = 2_000;

interface Queued {
  row: AnalyticsEventRow;
  retried: boolean;
}

let queue: Queued[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;
let stopped = false;
let overflowSinceLog = 0;
let lastOverflowLog = 0;
let failedSinceLog = 0;
let lastFailureLog = 0;
let lastFailure: unknown = null;
const totals = { enqueued: 0, inserted: 0, overflow: 0, failed: 0 };

function reportOverflow(now = Date.now()): void {
  if (overflowSinceLog === 0 || now - lastOverflowLog < LOG_EVERY_MS) return;
  logger.warn({ dropped: overflowSinceLog, queueLimit: MAX_QUEUE }, 'Analytics events queue full; events dropped');
  overflowSinceLog = 0;
  lastOverflowLog = now;
}

function reportFailures(now = Date.now()): void {
  if (failedSinceLog === 0 || now - lastFailureLog < LOG_EVERY_MS) return;
  logger.warn({ err: lastFailure, dropped: failedSinceLog }, 'Analytics events insert failed; events dropped after one retry');
  failedSinceLog = 0;
  lastFailureLog = now;
}

function countOverflow(n: number): void {
  overflowSinceLog += n;
  totals.overflow += n;
  reportOverflow();
}

function schedule(): void {
  if (timer || stopped || queue.length === 0) return;
  timer = setTimeout(() => {
    timer = null;
    void flush().finally(schedule);
  }, FLUSH_MS);
  timer.unref();
}

/** Callers skip their own pre-work (user lookups) when the queue could not take the event anyway. */
export function analyticsQueueHasRoom(): boolean {
  if (stopped) return false;
  if (queue.length < MAX_QUEUE) return true;
  countOverflow(1);
  return false;
}

export function analyticsEventsEnabled(): boolean {
  return config.ANALYTICS_EVENTS_ENABLED !== false;
}

/** Never throws and never waits. False when the event was not kept (disabled, shutting down, or queue full). */
export function enqueueAnalyticsEvent(row: AnalyticsEventRow): boolean {
  if (stopped || !analyticsEventsEnabled()) return false;
  if (queue.length >= MAX_QUEUE) {
    countOverflow(1);
    return false;
  }
  queue.push({ row, retried: false });
  totals.enqueued += 1;
  schedule();
  return true;
}

const INSERT_TIMEOUT_MS = 5_000;

async function insertRows(rows: AnalyticsEventRow[]): Promise<void> {
  // The pooler ignores startup timeouts, so a lock wait would otherwise hold a pool slot and stall every flush.
  await withStatementTimeout((t) => {
    const tx = t as unknown as typeof sql;
    return tx`
    INSERT INTO analytics.events
      (id, ts, event, source, distinct_id, user_id, session_id, path, host, referring_domain, country, browser, os,
       device_type, props)
    SELECT t.id, t.ts, t.event, t.source, t.distinct_id, t.user_id, t.session_id, t.path, t.host, t.referring_domain,
           t.country, t.browser, t.os, t.device_type, COALESCE(t.props, '{}'::jsonb)
    FROM jsonb_to_recordset(${tx.json(rows as never)}) AS t(
      id uuid, ts timestamptz, event text, source text, distinct_id text, user_id uuid, session_id text, path text,
      host text, referring_domain text, country char(2), browser text, os text, device_type text, props jsonb)
    ON CONFLICT (id, source) DO NOTHING
  `;
  }, INSERT_TIMEOUT_MS);
}

async function runFlush(): Promise<void> {
  while (queue.length > 0) {
    const batch = queue.splice(0, MAX_ROWS_PER_INSERT);
    try {
      await insertRows(batch.map((q) => q.row));
      totals.inserted += batch.length;
    } catch (error) {
      const retry = batch.filter((q) => !q.retried);
      const requeued = retry.slice(0, Math.max(0, MAX_QUEUE - queue.length));
      for (const q of requeued) q.retried = true;
      queue = [...requeued, ...queue];
      const dropped = batch.length - requeued.length;
      failedSinceLog += dropped;
      totals.failed += dropped;
      lastFailure = error;
      if (dropped === 0) logger.debug({ err: error, rows: batch.length }, 'Analytics events insert failed; retrying once');
      reportFailures();
      break;
    }
  }
  reportOverflow();
}

/** Single flight: a flush already running is awaited, not doubled. */
export function flushAnalyticsEvents(): Promise<void> {
  flushing ??= runFlush()
    .catch((error) => logger.warn({ err: error }, 'Analytics events flush failed'))
    .finally(() => { flushing = null; });
  return flushing;
}

const flush = flushAnalyticsEvents;

/**
 * Shutdown, after requests have stopped and before the DB pool closes: stop taking events, let a running flush finish,
 * drain the rest, bounded by SHUTDOWN_DRAIN_MS.
 */
export async function stopAnalyticsEvents(): Promise<void> {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
  const drain = (async () => {
    await flushing?.catch(() => undefined);
    await flush();
  })();
  await Promise.race([drain, new Promise((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS).unref())]);
  if (overflowSinceLog + failedSinceLog + queue.length > 0) {
    logger.warn(
      { overflow: overflowSinceLog, failed: failedSinceLog, unflushed: queue.length },
      'Analytics events dropped since the last report or left unflushed at shutdown',
    );
  }
}

/** Tests only. */
export const __test = {
  queueLength: () => queue.length,
  peek: () => queue.map((q) => q.row),
  totals: () => ({ ...totals }),
  flush,
  limits: { MAX_QUEUE, MAX_ROWS_PER_INSERT, FLUSH_MS },
  reset: () => {
    if (timer) clearTimeout(timer);
    timer = null;
    queue = [];
    stopped = false;
    overflowSinceLog = 0;
    lastOverflowLog = 0;
    failedSinceLog = 0;
    lastFailureLog = 0;
    lastFailure = null;
    totals.enqueued = 0;
    totals.inserted = 0;
    totals.overflow = 0;
    totals.failed = 0;
  },
};
