import type { sql } from '../../db/index.js';
import { NOT_CONTENT, PUT_OFF, WORD_MINUTES } from './harness.output.lines.js';

// Is anything getting done at all? One question for the whole of HQ: work that may run now has waited an hour, and in that hour
// nobody finished anything with success. Why it is so is for a person to find out.

type Db = typeof sql;
export interface Idle { waiting: number; since: Date | null; done: boolean; rests: boolean }

/** Words of the worker that hold work back on purpose: an account at its limit, or at its share of the week. */
const ON_PURPOSE = 'share of the week is used|limit reached|window at|blocked until|reserved for Tato';

export async function readIdle(tx: Db, now: Date): Promise<Idle> {
  const hour = tx`${now}::timestamptz - interval '1 hour'`;
  const [row] = await tx<Idle[]>`
    WITH held AS (
      SELECT DISTINCT agent_slug FROM harness.jobs
       WHERE status = 'queued' AND ${PUT_OFF(tx)} AND error ~ ${ON_PURPOSE} AND error !~ 'busy' AND (not_before > ${now} OR error_at > ${now}::timestamptz - make_interval(mins => ${WORD_MINUTES}))),
    -- A job that went back to the queue has waited since it was made, and is there although its next try is some minutes off.
    free AS (
      SELECT CASE WHEN ${PUT_OFF(tx)} OR j.attempts > 0 THEN j.created_at ELSE greatest(j.created_at, j.not_before) END AS at FROM harness.jobs j JOIN harness.agents a ON a.slug = j.agent_slug AND a.status = 'active'
       WHERE j.status = 'queued' AND j.kind !~ ${NOT_CONTENT} AND j.created_at <= ${now}
         AND j.not_before <= ${now}::timestamptz + CASE WHEN ${PUT_OFF(tx)} OR j.attempts > 0 THEN interval '1 hour' ELSE interval '0' END AND j.agent_slug NOT IN (SELECT agent_slug FROM held)
         AND (j.item_id IS NULL OR EXISTS (SELECT 1 FROM harness.items i WHERE i.id = j.item_id AND i.version = j.item_version)))
    SELECT (SELECT count(*)::int FROM free) AS waiting, (SELECT min(at) FROM free) AS since,
           EXISTS (SELECT 1 FROM harness.agents a JOIN harness.jobs d ON d.agent_slug = a.slug AND d.finished_at > ${hour} AND d.finished_at <= ${now} WHERE d.status = 'done') AS done,
           -- Paused, or switched on again within the hour; the runs of a day are used, now or within the hour.
           s.paused OR s.updated_at > ${hour} OR EXISTS (
             SELECT 1 FROM harness.daily_claims c WHERE c.n >= s.daily_run_limit AND c.day IN ((${now}::timestamptz AT TIME ZONE 'Asia/Tbilisi')::date, ((${hour}) AT TIME ZONE 'Asia/Tbilisi')::date)) AS rests
      FROM harness.settings s WHERE s.id`;
  return row!;
}

/** Pure: how many wait and since when, or null while something gets done or nothing has waited an hour. */
export function nothingDone(i: Idle, now: Date): { waiting: number; since: Date } | null {
  return !i.rests && !i.done && i.since && now.getTime() - i.since.getTime() >= 3_600_000 ? { waiting: i.waiting, since: i.since } : null;
}
