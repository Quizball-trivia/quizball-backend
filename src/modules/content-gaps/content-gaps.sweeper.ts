/**
 * Content gaps retention, a batch at a time, by one replica at a time (transaction advisory lock). Gone are:
 * - open gaps nobody has typed for 60 days;
 * - open ones typed only once and not again for 14 days: random typing, which otherwise fills the table to its ceiling
 *   and stops new gaps being kept. A player's own report is no random typing and keeps its 60 days, and one a person or
 *   the fixer reopened has to be untouched for 14 days again;
 * - closed ones after 180 days.
 * The samples of accepted answers, in their own table, go after 14 days, and the counts per day after 30.
 * When the table fills up faster than that (it stood full from 8 to 23 December 2026), texts typed once stay 4 days only.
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
/** Rows (planner estimate) from which texts typed once are dropped sooner; well below the recorder's TABLE_CEILING. */
const CROWDED = 200_000;
const LOCK_KEY = 'content-gaps-sweeper';

let timer: ReturnType<typeof setInterval> | null = null;

export async function sweepContentGaps(): Promise<number> {
  return sql.begin(async (raw) => {
    const tx = exec(raw);
    await tx.unsafe(`SET LOCAL statement_timeout = 5000`);
    await tx.unsafe(`SET LOCAL lock_timeout = 1000`);
    const [lock] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})) AS ok`;
    if (!lock?.ok) return 0;
    const [size] = await tx<Array<{ rows: string }>>`SELECT GREATEST(reltuples, 0)::bigint AS rows FROM pg_class WHERE oid = 'public.content_gaps'::regclass`;
    const once = Number(size?.rows ?? 0) >= CROWDED ? '4 days' : '14 days';
    const due = () => tx`(
      (status = 'open' AND last_seen < now() - interval '60 days')
      OR (status = 'open' AND count = 1 AND verdict <> 'reported' AND last_seen < now() - ${once}::interval AND updated_at < now() - ${once}::interval)
      OR (status IN ('fixed', 'junk', 'correct', 'wontfix') AND updated_at < now() - interval '180 days'))`;
    // Rows a flush holds are skipped (no lock cycle with the recorder); the predicate is re-checked on the locked rows,
    // so a gap typed again while we waited is kept.
    const gone = await tx`
      DELETE FROM content_gaps
      WHERE id IN (SELECT id FROM content_gaps WHERE ${due()} ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED) AND ${due()}
    `;
    return gone.count;
  });
}

async function sweepAccepted(): Promise<number> {
  return sql.begin(async (raw) => {
    const tx = raw as unknown as typeof sql & Pick<TransactionSql, 'unsafe'>;
    await tx.unsafe(`SET LOCAL statement_timeout = 5000`);
    await tx.unsafe(`SET LOCAL lock_timeout = 1000`);
    const gone = await tx`
      DELETE FROM accepted_answer_samples
      WHERE ctid = ANY(ARRAY(SELECT ctid FROM accepted_answer_samples WHERE last_seen < now() - interval '14 days' ORDER BY last_seen LIMIT ${BATCH} FOR UPDATE SKIP LOCKED))
    `;
    return gone.count;
  });
}

async function sweepDays(): Promise<number> {
  return sql.begin(async (raw) => {
    const tx = raw as unknown as typeof sql & Pick<TransactionSql, 'unsafe'>;
    await tx.unsafe(`SET LOCAL statement_timeout = 5000`);
    await tx.unsafe(`SET LOCAL lock_timeout = 1000`);
    const gone = await tx`
      DELETE FROM content_gap_days WHERE ctid = ANY(ARRAY(SELECT ctid FROM content_gap_days WHERE day < current_date - 30 ORDER BY day LIMIT ${BATCH} FOR UPDATE SKIP LOCKED))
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
  for (const sweep of [sweepAccepted, sweepDays]) for (let i = 0; i < BATCHES_PER_RUN && !stopping; i += 1) {
    const gone = await sweep();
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
