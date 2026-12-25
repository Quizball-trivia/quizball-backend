/**
 * Fills analytics.player_events from what the rest of the app has already committed, once a minute on one replica at a
 * time. Nothing in a game, a payment or a request waits for it or can fail because of it; whatever it misses while it
 * is down is read when it is back.
 */
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { SOURCES, streakStandings, type SourceName, type Window } from './player-events.sources.js';
import type { PlayerEvent } from './player-events.types.js';

const EVERY_MS = 60_000;
const STANDINGS_EVERY_MS = 10 * 60_000;
/** Rows carry the start of their transaction, so a slow one shows up behind the cursor. */
const OVERLAP_MS = 10 * 60_000;
/** A match's own row and its rank row land seconds apart: by the time the first is read, the other is there too. */
const SETTLE_MS = 30_000;
/** The most one run reads, after a long stop: small enough to finish, large enough to catch up a day in minutes. */
const MAX_WINDOW_MS = 60 * 60_000;
const KEEP_DAYS = 400;
const INSERT_CHUNK = 1_000;

type Tx = typeof sql;
type Collect = (tx: Tx, window: Window, now: Date) => Promise<PlayerEvent[]>;

async function insertEvents(tx: Tx, collected: readonly PlayerEvent[]): Promise<number> {
  const first = new Map<string, PlayerEvent>();
  for (const e of collected) if (!first.has(e.key)) first.set(e.key, e);
  const events = [...first.values()];
  let added = 0;
  for (let i = 0; i < events.length; i += INSERT_CHUNK) {
    const rows = events.slice(i, i + INSERT_CHUNK).map((e) => ({ key: e.key, user_id: e.userId, event: e.event, occurred_at: e.occurredAt.toISOString(), props: e.props }));
    added += (await tx`
      INSERT INTO analytics.player_events (id, user_id, event, occurred_at, props)
      SELECT md5(e.key)::uuid, e.user_id, e.event, e.occurred_at, e.props
        FROM jsonb_to_recordset(${tx.json(rows)}) AS e(key text, user_id uuid, event text, occurred_at timestamptz, props jsonb)
        JOIN users u ON u.id = e.user_id AND NOT u.is_deleted
      ON CONFLICT (id) DO NOTHING`).count;
  }
  return added;
}

/**
 * One source, in its own transaction: null when another replica is on it or has just done it. `now` is for tests; the
 * database's clock otherwise, as the rows' own times are.
 */
async function runSource(name: string, everyMs: number, collect: Collect, now?: Date): Promise<number | null> {
  return sql.begin(async (raw: TransactionSql) => {
    const tx = raw as unknown as Tx;
    await tx.unsafe('SET LOCAL statement_timeout = 10000');
    await tx.unsafe('SET LOCAL lock_timeout = 1000');
    const [lock] = await tx<Array<{ ok: boolean; now: Date }>>`SELECT pg_try_advisory_xact_lock(hashtext(${`player-events:${name}`})) AS ok, now() AS now`;
    if (!lock?.ok) return null;
    const at = now ?? lock.now;
    // The first run starts here: what happened before is history, not news.
    await tx`INSERT INTO analytics.player_event_cursors (source, started_at, read_through, ran_at) VALUES (${name}, ${at}, ${at}, 'epoch') ON CONFLICT (source) DO NOTHING`;
    const [cursor] = await tx<Array<{ started_at: Date; read_through: Date; ran_at: Date }>>`SELECT started_at, read_through, ran_at FROM analytics.player_event_cursors WHERE source = ${name}`;
    if (at.getTime() - cursor!.ran_at.getTime() < everyMs * 0.75) return null;
    const since = cursor!.started_at;
    const start = cursor!.read_through.getTime();
    const to = new Date(Math.max(start, Math.min(at.getTime() - SETTLE_MS, start + MAX_WINDOW_MS)));
    const events = await collect(tx, { since, from: new Date(Math.max(since.getTime(), start - OVERLAP_MS)), to }, at);
    const added = await insertEvents(tx, events);
    await tx`UPDATE analytics.player_event_cursors SET read_through = ${to}, ran_at = ${at} WHERE source = ${name}`;
    return added;
  }) as Promise<number | null>;
}

export async function runPlayerEvents(now?: Date): Promise<Record<string, number>> {
  const added: Record<string, number> = {};
  const run = async (name: string, everyMs: number, collect: Collect) => {
    if (stopped) return;
    try {
      const n = await runSource(name, everyMs, collect, now);
      if (n) added[name] = n;
    } catch (error) {
      // One source in trouble must not keep the others from being read; its cursor stays, so nothing is lost.
      logger.warn({ err: error, source: name }, 'Player events: a source failed');
    }
  };
  for (const name of Object.keys(SOURCES) as SourceName[]) await run(name, EVERY_MS, SOURCES[name]);
  await run('standings', STANDINGS_EVERY_MS, (tx, { since }, at) => streakStandings(tx, since, at));
  await run('retention', 60 * 60_000, async (tx, w) => {
    await tx`
      DELETE FROM analytics.player_events WHERE id = ANY(ARRAY(
        SELECT id FROM analytics.player_events WHERE created_at < now() - make_interval(days => ${KEEP_DAYS}) ORDER BY created_at LIMIT 5000))`;
    // An account closed in the instant its events were being written.
    await tx`
      DELETE FROM analytics.player_events e USING users u
       WHERE e.created_at >= ${w.from} AND e.created_at < ${w.to} AND u.id = e.user_id AND u.is_deleted`;
    return [];
  });
  return added;
}

let stopped = false;
let stopInterval: (() => void) | null = null;
let running: Promise<void> | null = null;

export function startPlayerEventsWorker(): void {
  if (stopInterval || !config.PLAYER_EVENTS_ENABLED || (config.NODE_ENV !== 'prod' && config.NODE_ENV !== 'staging')) return;
  stopped = false;
  stopInterval = startSweepInterval(() => {
    if (running) return;
    running = runPlayerEvents()
      .then((added) => { if (Object.keys(added).length > 0) logger.info({ added }, 'Player events added'); })
      .catch((error: unknown) => logger.warn({ err: error }, 'Player events run failed'))
      .finally(() => { running = null; });
  }, EVERY_MS);
}

export async function stopPlayerEventsWorker(): Promise<void> {
  stopped = true;
  stopInterval?.();
  stopInterval = null;
  await running;
}
