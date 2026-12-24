/**
 * App telemetry retention: steps and counts go after 45 days (hourly counts after 3), sessions and problems after 180, and
 * a problem group with its last problem unless it is ignored. Every hour (a deploy restarts the clock), in small
 * transactions with a pause between them, until nothing is left or the table's time is up.
 */
import type { TransactionSql } from 'postgres';
import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { sql } from '../../db/index.js';
import { maxDiskBytes, noteDiskUse } from './app-telemetry.budget.js';

const EVERY_MS = 60 * 60_000;
const BATCH = 1_000;
const PAUSE_MS = 200;
const MAX_MS_PER_TABLE = 5 * 60_000;
const LOCK_KEY = 'app-telemetry-sweeper';

const exec = (tx: TransactionSql): typeof sql => tx as unknown as typeof sql;

const TABLES = {
  steps: (tx: typeof sql, limit: number) => tx`
    DELETE FROM analytics.app_steps WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM analytics.app_steps WHERE received_at < now() - interval '45 days' ORDER BY received_at LIMIT ${limit} FOR UPDATE SKIP LOCKED))`,
  hourlyCounts: (tx: typeof sql, limit: number) => tx`
    DELETE FROM analytics.app_counts WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM analytics.app_counts
       WHERE bucket = 'h' AND kind = ANY('{s,t,d,r,n,p}') AND at < now() - interval '3 days' LIMIT ${limit} FOR UPDATE SKIP LOCKED))`,
  dailyCounts: (tx: typeof sql, limit: number) => tx`
    DELETE FROM analytics.app_counts WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM analytics.app_counts
       WHERE bucket = 'd' AND kind = ANY('{s,t,d,r,n,p}') AND at < now() - interval '45 days' LIMIT ${limit} FOR UPDATE SKIP LOCKED))`,
  problems: (tx: typeof sql, limit: number) => tx`
    DELETE FROM analytics.app_problems WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM analytics.app_problems WHERE happened_at < now() - interval '180 days' ORDER BY happened_at LIMIT ${limit} FOR UPDATE SKIP LOCKED))`,
  sessions: (tx: typeof sql, limit: number) => tx`
    DELETE FROM analytics.app_sessions WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM analytics.app_sessions WHERE started_at < now() - interval '180 days' ORDER BY started_at LIMIT ${limit} FOR UPDATE SKIP LOCKED))`,
  // After the problems, which are kept 180 days: a group without any has not been seen for that long.
  groups: (tx: typeof sql, limit: number) => tx`
    DELETE FROM analytics.app_problem_groups WHERE fingerprint = ANY(ARRAY(
      SELECT g.fingerprint FROM analytics.app_problem_groups g
       WHERE g.state <> 'ignored' AND NOT EXISTS (SELECT 1 FROM analytics.app_problems p WHERE p.fingerprint = g.fingerprint)
       LIMIT ${limit} FOR UPDATE SKIP LOCKED))`,
} as const;

let stopped = false;

/** Null when another replica is sweeping. */
async function deleteBatch(table: keyof typeof TABLES): Promise<number | null> {
  return sql.begin(async (raw) => {
    const tx = exec(raw);
    await tx.unsafe('SET LOCAL statement_timeout = 5000');
    await tx.unsafe('SET LOCAL lock_timeout = 1000');
    const [lock] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})) AS ok`;
    if (!lock?.ok) return null;
    return (await TABLES[table](tx, BATCH)).count;
  });
}

type Deleted = Record<keyof typeof TABLES, number>;

export async function sweepAppTelemetry(pauseMs = PAUSE_MS): Promise<Deleted> {
  const deleted: Deleted = { steps: 0, hourlyCounts: 0, dailyCounts: 0, problems: 0, sessions: 0, groups: 0 };
  for (const table of Object.keys(TABLES) as (keyof typeof TABLES)[]) {
    const until = Date.now() + MAX_MS_PER_TABLE;
    try {
      while (!stopped) {
        const n = await deleteBatch(table);
        if (n === null) return deleted;
        deleted[table] += n;
        if (n < BATCH) break;
        if (Date.now() >= until) {
          logger.warn({ table, deleted: deleted[table] }, 'App telemetry sweep did not catch up; the rest waits for the next run');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
    } catch (error) {
      // One table in trouble must not keep the others from being cleaned.
      logger.warn({ err: error, table, deleted: deleted[table] }, 'App telemetry sweep of a table failed');
    }
  }
  return deleted;
}

/** What the log shows after every run: older than the retention means the sweeper falls behind. */
export async function oldestKept(): Promise<Record<'steps' | 'dailyCounts' | 'problems' | 'sessions', Date | null>> {
  const [row] = await sql<Record<'steps' | 'dailyCounts' | 'problems' | 'sessions', Date | null>[]>`
    SELECT (SELECT min(received_at) FROM analytics.app_steps) AS steps,
           (SELECT min(at) FROM unnest('{s,t,d,r,n,p}'::text[]) k CROSS JOIN LATERAL (
              SELECT min(at) AS at FROM analytics.app_counts WHERE bucket = 'd' AND kind = k) c) AS "dailyCounts",
           (SELECT min(happened_at) FROM analytics.app_problems) AS problems,
           (SELECT min(started_at) FROM analytics.app_sessions) AS sessions`;
  return row!;
}

/** Tables, indexes and all, for the budget of this server. */
export async function checkDiskUse(): Promise<number> {
  const [row] = await sql<{ bytes: string }[]>`
    SELECT sum(pg_total_relation_size(to_regclass('analytics.' || t))) AS bytes
      FROM unnest('{app_sessions,app_steps,app_counts,app_problems,app_problem_groups}'::text[]) t`;
  const bytes = Number(row!.bytes);
  noteDiskUse(bytes);
  if (bytes > maxDiskBytes()) logger.error({ bytes, limit: maxDiskBytes() }, 'App telemetry has used up its disk: only crashes are kept until the tables are rebuilt or APP_TELEMETRY_MAX_DISK_GB is raised');
  return bytes;
}

const noteDisk = () => checkDiskUse().catch((error: unknown) => {
  logger.warn({ err: error }, 'App telemetry disk check failed');
  return null;
});

let stopInterval: (() => void) | null = null;
let running: Promise<unknown> | null = null;

export function startAppTelemetrySweeper(): void {
  if (stopInterval) return;
  stopped = false;
  // A new server must not take an hour to learn that the disk is full.
  void noteDisk();
  stopInterval = startSweepInterval(() => {
    if (running) return;
    running = noteDisk()
      .then(async (bytes) => logger.info({ bytes, deleted: await sweepAppTelemetry(), oldest: await oldestKept() }, 'App telemetry swept'))
      .catch((error: unknown) => logger.warn({ err: error }, 'App telemetry sweep failed'))
      .finally(() => { running = null; });
  }, EVERY_MS);
}

/** Stops the schedule and waits for the batch being deleted (bounded by its own 5 s timeout). */
export async function stopAppTelemetrySweeper(): Promise<void> {
  stopped = true;
  stopInterval?.();
  stopInterval = null;
  if (running) await running;
}
