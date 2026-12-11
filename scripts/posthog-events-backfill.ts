/**
 * One-time (idempotent, resumable) backfill of historical PostHog events into `analytics.events`.
 *
 * Reads Dashboard & Person events from PostHog HogQL day-by-day (newest first, keyset-paginated),
 * normalizes them through the exact same property sanitizer as first-party ingestion, and inserts
 * with `ON CONFLICT (id, source) DO NOTHING` in gentle batches so production gameplay is unaffected.
 *
 * Usage:
 *   POSTHOG_PERSONAL_API_KEY=... POSTHOG_PROJECT_ID=307329 DATABASE_URL=... \
 *     npx tsx scripts/posthog-events-backfill.ts [--from 2026-02-07] [--to 2026-11-30] [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import {
  cleanText,
  isServerOnlyEvent,
  isUuidShaped,
  sanitizeEventProperties,
  type AnalyticsEventRow,
} from '../src/core/analytics/first-party.js';

const POSTHOG_API_HOST = (process.env.POSTHOG_API_HOST ?? 'https://us.posthog.com').replace(/\/+$/, '');
const POSTHOG_PROJECT_ID = process.env.POSTHOG_PROJECT_ID ?? '';
const POSTHOG_PERSONAL_API_KEY = process.env.POSTHOG_PERSONAL_API_KEY ?? '';
const DATABASE_URL = process.env.DATABASE_URL ?? '';

// Every event queried by tiles/seo.ts, tiles/events-misc.ts, tiles/extra-db.ts, and analytics-board.person.ts.
// Skips high-volume gameplay duplicates already answered from matches / audience.player_days / guest_journey_events / partner_plays.
export const BACKFILL_EVENTS: readonly string[] = [
  '$pageview', '$web_vitals', '$identify',
  'api_error', 'auth_panel_shown', 'auth_started',
  'campaign_quiz_hub_click', 'campaign_quiz_hub_view', 'campaign_quiz_page_view',
  'daily_challenge_completed', 'daily_challenge_quit', 'daily_challenge_started',
  'friend_lobby_invite_accepted', 'friend_lobby_invite_sent', 'lobby_invite_copied',
  'game_complete', 'game_start', 'game_view',
  'item_purchased', 'purchase_cancelled', 'purchase_modal_opened', 'store_viewed',
  'match_disconnected', 'match_started', 'matchmaking_human_found', 'matchmaking_started',
  'mobile_verification_failed', 'onboarding_completed', 'partner_request_refused',
  'quiz_complete', 'quiz_start', 'ranked_queue_join_ignored',
  'signup_click', 'signup_page_view', 'signup_started', 'account_created',
  'socket_connection_failed', 'socket_reconnected',
];

const PROP_KEYS: readonly string[] = [
  '$lib',
  '$session_id',
  '$pathname',
  '$host',
  '$referring_domain',
  '$geoip_country_code',
  '$browser',
  '$os',
  '$device_type',
  '$anon_distinct_id',
  '$raw_user_agent',
  '$search_engine',
  '$current_url',
  '$referrer',
  '$session_entry_referring_domain',
  '$session_entry_utm_source',
  '$initial_utm_source',
  '$initial_utm_medium',
  '$initial_utm_campaign',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  '$web_vitals_LCP_value',
  '$web_vitals_INP_value',
  '$web_vitals_CLS_value',
  'quiz_type',
  'quiz_slug',
  'score_percent',
  'placement',
  'source',
  'campaign_conversion_id',
  'environment',
  'access_type',
  'mode_id',
  'mode',
  'challenge_type',
  'method',
  'endpoint',
  'status',
  'reason',
  'caller',
  'partner_slug',
  'partner_environment',
  'item_name',
];

const PAGE_SIZE = 10_000;
const INSERT_BATCH = 5_000;
const INSERT_PAUSE_MS = 20;
const HOGQL_TIMEOUT_MS = 90_000;
const MAX_RETRIES = 8;

const EV_SQL_LIST = BACKFILL_EVENTS.map((e) => `'${e}'`).join(',');
const PROP_SELECT_SQL = PROP_KEYS.map((k) => `properties.${k}`).join(',\n    ');

function parseArgs(argv: string[]) {
  let fromDay = '2026-02-07';
  let toDay = '2026-11-30'; // exclusive upper UTC date boundary, capped at 2026-11-30T17:00:00Z
  let dryRun = false;
  let stateFile = '/tmp/posthog-events-backfill.state.json';
  let concurrency = 2;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from' && argv[i + 1]) fromDay = argv[++i]!;
    else if (a === '--to' && argv[i + 1]) toDay = argv[++i]!;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--state' && argv[i + 1]) stateFile = argv[++i]!;
    else if (a === '--concurrency' && argv[i + 1]) concurrency = Math.max(1, Math.min(4, Number(argv[++i]) || 2));
  }
  return { fromDay, toDay, dryRun, stateFile, concurrency };
}

function addDaysUtc(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function listDaysDesc(fromDay: string, toDay: string): string[] {
  const days: string[] = [];
  for (let d = toDay; d >= fromDay; d = addDaysUtc(d, -1)) {
    days.push(d);
  }
  return days;
}

interface StateFile {
  completedDays: string[];
  totals: { fetched: number; inserted: number; skipped: number };
}

function loadState(file: string): StateFile {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StateFile>;
    return {
      completedDays: Array.isArray(parsed.completedDays) ? parsed.completedDays : [],
      totals: {
        fetched: parsed.totals?.fetched ?? 0,
        inserted: parsed.totals?.inserted ?? 0,
        skipped: parsed.totals?.skipped ?? 0,
      },
    };
  } catch {
    return { completedDays: [], totals: { fetched: 0, inserted: 0, skipped: 0 } };
  }
}

function saveState(file: string, state: StateFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function hogql(query: string): Promise<unknown[][]> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const res = await fetch(`${POSTHOG_API_HOST}/api/projects/${encodeURIComponent(POSTHOG_PROJECT_ID)}/query/`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${POSTHOG_PERSONAL_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
        signal: AbortSignal.timeout(HOGQL_TIMEOUT_MS),
      });
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after') ?? '0');
        const waitMs = Math.max(retryAfter * 1000, attempt * 2_500);
        console.warn(`[hogql] HTTP ${res.status} on attempt ${attempt}, retrying in ${waitMs}ms`);
        await sleep(waitMs);
        continue;
      }
      if (!res.ok) {
        const msg = `PostHog HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
        if (res.status >= 400 && res.status < 500) {
          throw Object.assign(new Error(msg), { fatal: true });
        }
        throw new Error(msg);
      }
      const json = (await res.json()) as { results?: unknown[][] };
      return Array.isArray(json.results) ? json.results : [];
    } catch (err) {
      lastErr = err;
      if ((err as { fatal?: boolean })?.fatal) throw err;
      if (attempt < MAX_RETRIES) {
        const waitMs = attempt * 3_000;
        console.warn(`[hogql] Error on attempt ${attempt}: ${(err as Error).message}; retrying in ${waitMs}ms`);
        await sleep(waitMs);
      }
    }
  }
  throw lastErr;
}

function toEventRow(raw: unknown[]): AnalyticsEventRow | null {
  const id = typeof raw[0] === 'string' ? raw[0] : '';
  const tsRaw = typeof raw[1] === 'string' ? raw[1] : '';
  const event = typeof raw[2] === 'string' ? raw[2] : '';
  const distinctIdRaw = typeof raw[3] === 'string' ? raw[3] : '';
  if (!isUuidShaped(id) || !tsRaw || !event || !distinctIdRaw) return null;

  const propObj: Record<string, unknown> = {};
  let countryRaw: string | null = null;
  let libRaw: string | null = null;

  for (let i = 0; i < PROP_KEYS.length; i += 1) {
    const val = raw[4 + i];
    if (val === null || val === undefined || val === '') continue;
    const key = PROP_KEYS[i]!;
    if (key === '$geoip_country_code') {
      if (typeof val === 'string') countryRaw = val.toUpperCase();
      continue;
    }
    if (key === '$lib' && typeof val === 'string') {
      libRaw = val;
    }
    propObj[key] = val;
  }

  const source: 'web' | 'server' = libRaw === 'posthog-node' ? 'server' : 'web';
  if (source === 'web' && isServerOnlyEvent(event)) return null;

  const { columns, props } = sanitizeEventProperties(propObj);
  const distinctId = cleanText(distinctIdRaw, 200);
  const tsIso = tsRaw.endsWith('Z') ? tsRaw : `${tsRaw}Z`;
  if (!Number.isFinite(Date.parse(tsIso))) return null;

  return {
    id: id.toLowerCase(),
    ts: tsIso,
    event,
    source,
    distinct_id: distinctId,
    user_id: isUuidShaped(distinctId) ? distinctId.toLowerCase() : null,
    session_id: columns.session_id ?? null,
    path: columns.path ?? null,
    host: columns.host ?? null,
    referring_domain: columns.referring_domain ?? null,
    country: countryRaw && /^[A-Z]{2}$/.test(countryRaw) ? countryRaw : null,
    browser: columns.browser ?? null,
    os: columns.os ?? null,
    device_type: columns.device_type ?? null,
    props,
  };
}

async function insertBatch(sql: postgres.Sql, rows: AnalyticsEventRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const inserted = await sql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL statement_timeout = 60000');
        await tx.unsafe('SET LOCAL synchronous_commit = off');
        const t = tx as unknown as postgres.Sql;
        const res = await t`
          INSERT INTO analytics.events
            (id, ts, event, source, distinct_id, user_id, session_id, path, host, referring_domain, country, browser, os,
             device_type, props)
          SELECT r.id, r.ts, r.event, r.source, r.distinct_id, r.user_id, r.session_id, r.path, r.host, r.referring_domain,
                 r.country, r.browser, r.os, r.device_type, COALESCE(r.props, '{}'::jsonb)
          FROM jsonb_to_recordset(${t.json(rows as never)}) AS r(
            id uuid, ts timestamptz, event text, source text, distinct_id text, user_id uuid, session_id text, path text,
            host text, referring_domain text, country char(2), browser text, os text, device_type text, props jsonb)
          ON CONFLICT (id, source) DO NOTHING
        `;
        return res.count;
      });
      return inserted;
    } catch (err) {
      lastErr = err;
      console.warn(`[pg] Insert failed on attempt ${attempt}: ${(err as Error).message}`);
      await sleep(attempt * 2_000);
    }
  }
  throw lastErr;
}

// Serialize DB writes across concurrent PostHog day-fetchers so Postgres only ever sees 1 gentle writer.
let insertChain: Promise<void> = Promise.resolve();
function enqueueInsert<T>(fn: () => Promise<T>): Promise<T> {
  const next = insertChain.then(fn, fn);
  insertChain = next.then(() => undefined, () => undefined);
  return next;
}

async function backfillDay(
  day: string,
  sql: postgres.Sql | null,
  dryRun: boolean,
): Promise<{ fetched: number; inserted: number; skipped: number }> {
  const startUtc = `${day} 00:00:00`;
  // First-party tracking took over in production at 2026-11-30T17:00:00Z (21:00 Asia/Tbilisi).
  const endUtc = day === '2026-11-30' ? '2026-11-30 17:00:00' : `${addDaysUtc(day, 1)} 00:00:00`;

  let cursorTs: string | null = null;
  let cursorUuid: string | null = null;
  let fetched = 0;
  let inserted = 0;
  let skipped = 0;

  while (true) {
    const cursorClause = cursorTs && cursorUuid
      ? `AND (timestamp > toDateTime64('${cursorTs}', 6, 'UTC')
              OR (timestamp = toDateTime64('${cursorTs}', 6, 'UTC') AND toString(uuid) > '${cursorUuid}'))`
      : '';

    const query = `
      SELECT
        toString(uuid),
        formatDateTime(toTimeZone(timestamp, 'UTC'), '%Y-%m-%dT%H:%i:%S.%fZ'),
        event,
        distinct_id,
        ${PROP_SELECT_SQL}
      FROM events
      WHERE event IN (${EV_SQL_LIST})
        AND timestamp >= toDateTime64('${startUtc}', 6, 'UTC')
        AND timestamp < toDateTime64('${endUtc}', 6, 'UTC')
        ${cursorClause}
      ORDER BY timestamp ASC, uuid ASC
      LIMIT ${PAGE_SIZE}
    `;

    const rawRows = await hogql(query);
    if (rawRows.length === 0) break;

    fetched += rawRows.length;
    const last = rawRows[rawRows.length - 1]!;
    cursorUuid = String(last[0]);
    cursorTs = String(last[1]).replace('T', ' ').replace(/Z$/, '');

    const mapped: AnalyticsEventRow[] = [];
    for (const r of rawRows) {
      const row = toEventRow(r);
      if (row) mapped.push(row);
      else skipped += 1;
    }

    if (!dryRun && sql) {
      for (let i = 0; i < mapped.length; i += INSERT_BATCH) {
        const chunk = mapped.slice(i, i + INSERT_BATCH);
        const n = await enqueueInsert(async () => {
          const count = await insertBatch(sql, chunk);
          if (INSERT_PAUSE_MS > 0) await sleep(INSERT_PAUSE_MS);
          return count;
        });
        inserted += n;
      }
    } else if (dryRun) {
      inserted += mapped.length;
    }

    if (rawRows.length < PAGE_SIZE) break;
  }

  return { fetched, inserted, skipped };
}

async function main() {
  const { fromDay, toDay, dryRun, stateFile, concurrency } = parseArgs(process.argv.slice(2));
  if (!POSTHOG_PERSONAL_API_KEY || !POSTHOG_PROJECT_ID) {
    throw new Error('POSTHOG_PERSONAL_API_KEY and POSTHOG_PROJECT_ID are required');
  }
  if (!dryRun && !DATABASE_URL) {
    throw new Error('DATABASE_URL is required unless --dry-run is set');
  }

  const state = loadState(stateFile);
  const doneSet = new Set(state.completedDays);
  const allDays = listDaysDesc(fromDay, toDay);
  const remaining = allDays.filter((d) => !doneSet.has(d));

  console.log(
    `[backfill] range=${fromDay}..${toDay} totalDays=${allDays.length} alreadyDone=${doneSet.size} remaining=${remaining.length} concurrency=${concurrency} dryRun=${dryRun}`,
  );

  const sql = dryRun
    ? null
    : postgres(DATABASE_URL, {
        max: 2,
        idle_timeout: 20,
        connect_timeout: 15,
        prepare: false,
        onnotice: () => {},
        connection: { application_name: 'quizball-posthog-backfill' },
      });

  const startedAt = Date.now();
  let nextIdx = 0;
  let completedNow = 0;

  try {
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = nextIdx++;
        if (i >= remaining.length) return;
        const day = remaining[i]!;
        const t0 = Date.now();
        const stats = await backfillDay(day, sql, dryRun);
        completedNow += 1;

        if (!dryRun) {
          doneSet.add(day);
          state.completedDays = [...doneSet].sort();
          state.totals.fetched += stats.fetched;
          state.totals.inserted += stats.inserted;
          state.totals.skipped += stats.skipped;
          saveState(stateFile, state);
        }

        if (stats.fetched > 0 || completedNow % 10 === 0 || completedNow === remaining.length) {
          const elapsedS = Math.round((Date.now() - startedAt) / 1000);
          console.log(
            `[backfill] ${day} (${completedNow}/${remaining.length}, ${elapsedS}s) fetched=${stats.fetched} inserted=${stats.inserted} skipped=${stats.skipped} dayMs=${Date.now() - t0} | totalInserted=${state.totals.inserted}`,
          );
        }
      }
    });
    await Promise.all(workers);
  } finally {
    await sql?.end();
  }

  console.log(`[backfill] DONE in ${Math.round((Date.now() - startedAt) / 1000)}s`, state.totals);
}

main().catch((err) => {
  console.error('[backfill] FATAL:', err);
  process.exit(1);
});
