/**
 * Content gaps retention, a batch at a time, by one replica at a time (transaction advisory lock). Gone are:
 * - open gaps nobody has typed for 60 days;
 * - open ones typed only once and not again for 14 days: random typing, which otherwise fills the table to its ceiling
 *   and stops new gaps being kept. A player's own report is no random typing and keeps its 60 days, and one a person or
 *   the fixer reopened has to be untouched for 14 days again;
 * - closed ones after 180 days.
 */
import type { TransactionSql } from 'postgres';
import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';

const exec = (tx: TransactionSql): typeof sql => tx as unknown as typeof sql;
const EVERY_MS = 60 * 60_000;
const BATCH = 2_000;
/** Full batches one run may take, so a backlog clears within a day without one long transaction. */
const BATCHES_PER_RUN = 10;
const BETWEEN_BATCHES_MS = 1_000;
const LOCK_KEY = 'content-gaps-sweeper';

let timer: ReturnType<typeof setInterval> | null = null;

export async function sweepContentGaps(): Promise<number> {
  return sql.begin(async (raw) => {
    const tx = exec(raw);
    await tx.unsafe(`SET LOCAL statement_timeout = 5000`);
    await tx.unsafe(`SET LOCAL lock_timeout = 1000`);
    const [lock] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})) AS ok`;
    if (!lock?.ok) return 0;
    // Rows a flush holds are skipped (no lock cycle with the recorder); the predicate is re-checked on the locked rows,
    // so a gap typed again while we waited is kept.
    const gone = await tx`
      DELETE FROM content_gaps g
      WHERE g.id IN (
        SELECT id FROM content_gaps
        WHERE (status = 'open' AND last_seen < now() - interval '60 days')
           OR (status = 'open' AND count = 1 AND verdict <> 'reported' AND last_seen < now() - interval '14 days' AND updated_at < now() - interval '14 days')
           OR (status IN ('fixed', 'junk', 'correct', 'wontfix') AND updated_at < now() - interval '180 days')
        ORDER BY id
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED
      )
      AND ((g.status = 'open' AND g.last_seen < now() - interval '60 days')
        OR (g.status = 'open' AND g.count = 1 AND g.verdict <> 'reported' AND g.last_seen < now() - interval '14 days' AND g.updated_at < now() - interval '14 days')
        OR (g.status IN ('fixed', 'junk', 'correct', 'wontfix') AND g.updated_at < now() - interval '180 days'))
    `;
    return gone.count;
  });
}

let running: Promise<unknown> | null = null;
let stopping = false;

/** Batches until one comes back short, the run's share is done or the server is stopping. */
export async function sweepBacklog(pauseMs = BETWEEN_BATCHES_MS): Promise<number> {
  let total = 0;
  for (let i = 0; i < BATCHES_PER_RUN && !stopping; i += 1) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    if (stopping) break;
    const gone = await sweepContentGaps();
    total += gone;
    if (gone < BATCH) break;
  }
  return total;
}

export function startContentGapsSweeper(): void {
  if (timer) return;
  stopping = false;
  timer = setInterval(() => {
    if (running) return;
    running = sweepBacklog()
      .then((n) => { if (n > 0) logger.info({ deleted: n }, 'Content gaps swept'); })
      .catch((error: unknown) => logger.warn({ err: error }, 'Content gaps sweep failed'))
      .finally(() => { running = null; });
  }, EVERY_MS);
  timer.unref();
}

/** Stops the schedule and waits for a sweep already running (bounded by its own 5 s statement / 1 s lock timeouts). */
export async function stopContentGapsSweeper(): Promise<void> {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
  if (running) await running;
}
