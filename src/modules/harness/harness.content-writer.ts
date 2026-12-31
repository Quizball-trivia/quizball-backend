import { sql } from '../../db/index.js';
import { config } from '../../core/config.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { checkReady, writtenPerDay, writtenPerRound } from './harness.content-care.js';

// The Kick Off writer (harness.content_write_requests). HQ's "Write more", or the daily writer when it is on, asks for
// new questions; a request without a category goes to the thinnest one. Four-option questions are written by an agent
// (job content_write); number questions are counted from match data by the facts writer outside this server. Neither
// switches anything on: what they hand in waits for the daily check (harness.content-care.ts).

type Db = typeof sql;
const GAME = 'zone_match';
const WRITER = 'kickoff-writer';
/** A request still being written after this long has lost its writer. */
const STUCK_HOURS = 12;
/** Written questions the daily check has not got to within this many days are given up, so requests cannot pile up. */
const CHECK_DAYS = 7;
/** Open requests at most, from HQ and the daily writer together. */
export const MAX_OPEN_REQUESTS = 10;
/** Number questions the daily writer asks for per category per day, at most: 73 categories × 1 already fill most of the daily check's 100. */
export const STAT_EACH_MAX = 3;
/** Who asked for the daily writer's requests; HQ's limit on open requests does not count them. */
export const DAILY_WRITER = 'daily writer';
/**
 * Where the writer works: production, once Kick Off is on there (its agents ship with it). Elsewhere a request would
 * wait for ever, so none is taken and none is started.
 */
export const writerRunsHere = (): boolean => config.NODE_ENV !== 'staging' && isRoomGameEnabled('zone_match');
/** Taken by everything that adds a request (HQ's button and the daily writer): the limit cannot be passed twice at once. */
export const REQUESTS_LOCK = 'content_write_requests';
/** The questions a category already asks, shown to the writer so it writes none twice. Capped: the prompt has a size. */
const ASKED_SHOWN = 700;
const DAILY = DAILY_WRITER;

async function policy<T>(db: Db, name: 'on' | 'per_day', fallback: T): Promise<T> {
  const [row] = await db<Array<{ value: T }>>`SELECT value FROM harness.policies WHERE key = ${`content_write.${GAME}.${name}`}`;
  return row?.value ?? fallback;
}

/** When the daily writer is on, once a Georgian day: four-option questions for the thinnest category, number questions for every category with facts left. */
async function dailyRequests(db: Db): Promise<void> {
  // The switches are read under the lock their changes take.
  await db`SELECT pg_advisory_xact_lock(hashtext(${REQUESTS_LOCK}))`;
  if (!(await policy(db, 'on', false))) return;
  // Written questions wait for the daily check; with it off they would only pile up.
  // Row-locked: a switch-off (by hand, or the check holding itself) waits for this, or this reads it as off.
  const [check] = await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${`content_check.${GAME}.on`} FOR SHARE`;
  if (check?.value !== true) return;
  // Nor while it cannot run (a checker agent paused, the agents paused): nobody would check them.
  if (!(await checkReady(db as never)).ready) return;
  const perDay = await policy<Record<string, number>>(db, 'per_day', {});
  // Four-option questions: one request a day for the thinnest category (the writer agent takes them one at a time).
  const mcq = Math.min(100, Math.max(0, Math.floor(Number(perDay.mcq) || 0)));
  const [open] = await db<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.content_write_requests
    WHERE game = ${GAME} AND status IN ('waiting', 'writing', 'checking') AND requested_by <> ${DAILY}`;
  if (mcq > 0 && (open?.n ?? 0) < MAX_OPEN_REQUESTS) {
    await db`
      INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by)
      SELECT ${GAME}, NULL, 'mcq', ${mcq}, ${DAILY}
       WHERE NOT EXISTS (SELECT 1 FROM harness.content_write_requests WHERE game = ${GAME} AND kind = 'mcq' AND requested_by = ${DAILY}
                            AND (requested_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date)`;
  }
  // Number questions: every category with facts not yet used gets its own few each day, so every category keeps
  // growing, not only the thinnest. What is left is the nightly count less what the pool and hand-ins already have
  // (the runway's sum), else an emptied category would be asked again every day. Never more than the daily check can
  // take after the four-option ones (thinnest categories first), nor while that category's last one is still open.
  const each = Math.min(STAT_EACH_MAX, Math.max(0, Math.floor(Number(perDay.stat) || 0)));
  if (each === 0) return;
  const [budget] = await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${`content_check.${GAME}.per_day`}`;
  const room = writtenPerDay(Number(budget?.value ?? 100) || 0, await writtenPerRound(db as never)) - mcq;
  if (room < each) return;
  await db`
    WITH s AS (SELECT report FROM harness.content_fact_stock WHERE game = ${GAME}),
    handed AS (
      SELECT left(md5(zone_prompt_key(payload->'prompt'->>'en')), 12) AS k FROM room_pool WHERE game = ${GAME}
      UNION SELECT left(md5(zone_prompt_key(payload->'prompt'->>'en')), 12) FROM harness.content_write_items WHERE game = ${GAME}),
    lefts AS (
      SELECT c.category, count(*) AS n
        FROM s, jsonb_array_elements(CASE WHEN jsonb_typeof(s.report->'unused') = 'array' THEN s.report->'unused' ELSE '[]'::jsonb END) u,
             jsonb_array_elements_text(CASE WHEN jsonb_typeof(u->'c') = 'array' THEN u->'c' ELSE '[]'::jsonb END) AS c(category)
       WHERE NOT EXISTS (SELECT 1 FROM handed h WHERE h.k = u->>'k')
       GROUP BY 1
      UNION ALL
      SELECT x->>'category', (x->>'left')::int - (SELECT count(DISTINCT lower(i.payload->'prompt'->>'en')) FROM harness.content_write_items i
                                                   WHERE i.game = ${GAME} AND i.tag = 'stat' AND i.payload->'category'->>'id' = x->>'category')
        FROM s, jsonb_array_elements(CASE WHEN jsonb_typeof(s.report->'categories') = 'array' THEN s.report->'categories' ELSE '[]'::jsonb END) x
       WHERE jsonb_typeof(s.report->'unused') IS DISTINCT FROM 'array'),
    cats AS (
      SELECT l.category, (SELECT count(*) FROM room_pool p WHERE p.game = ${GAME} AND p.enabled AND p.tags @> ARRAY['stat']::text[] AND p.payload->'category'->>'id' = l.category) AS live
        FROM lefts l
       WHERE l.n > 0
         -- A topic of one country has its own (harness.local-topics.ts), and a stopped one gets none.
         AND l.category NOT IN (SELECT category_id::text FROM harness.local_topics WHERE state IN ('filling', 'stopped', 'short'))
         AND EXISTS (SELECT 1 FROM room_pool p WHERE p.game = ${GAME} AND p.enabled AND p.tags @> ARRAY['mcq']::text[] AND p.payload->'category'->>'id' = l.category)
         AND NOT EXISTS (SELECT 1 FROM harness.content_write_requests r WHERE r.game = ${GAME} AND r.kind = 'stat' AND r.category_id = l.category
                           AND (r.status IN ('waiting', 'writing', 'checking')
                                OR r.requested_by = ${DAILY} AND (r.requested_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date)))
    INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by)
    SELECT ${GAME}, category, 'stat', ${each}, ${DAILY} FROM cats ORDER BY live, category
     LIMIT greatest(0, ${Math.floor(room / each)} - (SELECT count(*) FROM harness.content_write_requests WHERE game = ${GAME} AND kind = 'stat' AND requested_by = ${DAILY}
                                          AND (requested_at AT TIME ZONE 'Asia/Tbilisi')::date = (now() AT TIME ZONE 'Asia/Tbilisi')::date))`;
}

interface Taken { id: string; kind: string; wanted: number; category: { id: string; name?: Record<string, string> }; asked: string[] }

/** Gives the oldest waiting four-option request to the writer agent, one at a time. */
async function startJob(db: Db): Promise<void> {
  const [busy] = await db<Array<{ id: string }>>`SELECT id FROM harness.jobs WHERE kind = 'content_write' AND status IN ('queued', 'running') LIMIT 1`;
  if (busy) return;
  const [agent] = await db<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${WRITER}`;
  if (agent?.status !== 'active') return;
  const [row] = await db<Array<{ t: Taken | null }>>`SELECT harness.content_write_take('mcq', 'Kick Off Writer') AS t`;
  const t = row?.t;
  if (!t) return;
  const input = {
    category: { id: t.category.id, name: t.category.name ?? {} },
    wanted: t.wanted,
    asked: t.asked.slice(0, ASKED_SHOWN),
    languages: ROOM_LOCALES,
    today: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' }),
  };
  await db`INSERT INTO harness.jobs (kind, agent_slug, write_request_id, priority, input) VALUES ('content_write', ${WRITER}, ${t.id}, 5, ${sql.json(input as never)})`;
  await db`INSERT INTO harness.events (type, level, message) VALUES ('content_write', 'info', ${`Kick Off Writer: ${t.wanted} questions for ${t.category.name?.en ?? t.category.id}`})`;
}

/** A request whose writer failed or went quiet is closed, with why, so HQ can ask again. */
async function closeLost(db: Db): Promise<void> {
  // A writer job that never got an account (all busy, or deferred) must not hold the queue for ever.
  await db`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${`No writer was free within ${STUCK_HOURS} hours`}
            WHERE kind = 'content_write' AND status = 'queued' AND created_at < now() - make_interval(hours => ${STUCK_HOURS})`;
  await db`
    UPDATE harness.content_write_requests r SET status = 'failed', updated_at = now(), finished_at = now(),
           note = left('The writer stopped: ' || coalesce(j.error, 'no answer'), 500)
      FROM harness.jobs j
     WHERE j.write_request_id = r.id AND r.status = 'writing' AND j.status IN ('failed', 'cancelled')
       AND NOT EXISTS (SELECT 1 FROM harness.jobs k WHERE k.write_request_id = r.id AND k.status IN ('queued', 'running', 'done'))`;
  await db`
    UPDATE harness.content_write_requests r SET status = 'failed', updated_at = now(), finished_at = now(),
           note = ${`Nothing was handed in within ${STUCK_HOURS} hours`}
     WHERE r.game = ${GAME} AND r.status = 'writing' AND r.updated_at < now() - make_interval(hours => ${STUCK_HOURS})
       AND NOT EXISTS (SELECT 1 FROM harness.jobs k WHERE k.write_request_id = r.id AND k.status IN ('queued', 'running'))`;
  // Written but never checked within CHECK_DAYS of being handed in (the daily check off, behind, or passing them over):
  // its questions stop waiting and the request is closed. A restore after a rollback sets resumed_at (the release
  // runbook): both limits count from there too, not across the time the feature was gone. Questions are locked before their request, as the daily check
  // does when it picks them, so the two cannot deadlock.
  const stale = (await db<Array<{ id: string }>>`
    SELECT r.id FROM harness.content_write_requests r
     WHERE r.game = ${GAME} AND r.status = 'checking'
       AND greatest(r.resumed_at, (SELECT min(i.created_at) FROM harness.content_write_items i WHERE i.request_id = r.id)) < now() - make_interval(days => ${CHECK_DAYS})`).map((r) => r.id);
  if (stale.length > 0) {
    await db`UPDATE harness.content_write_items SET status = 'turned_down', note = 'Not checked in time', decided_at = now()
              WHERE request_id = ANY(${stale}::uuid[]) AND status = 'waiting'`;
    await db`UPDATE harness.content_write_requests SET status = 'failed', updated_at = now(), finished_at = now(),
                    note = ${`The daily check did not get to these questions within ${CHECK_DAYS} days`}
              WHERE id = ANY(${stale}::uuid[]) AND status = 'checking'`;
  }
  // Never taken by a writer (the facts writer not running): closed, so it does not hold a place for ever.
  await db`UPDATE harness.content_write_requests SET status = 'failed', updated_at = now(), finished_at = now(),
                  note = ${`No writer took it within ${CHECK_DAYS} days`}
            WHERE game = ${GAME} AND status = 'waiting' AND greatest(requested_at, resumed_at) < now() - make_interval(days => ${CHECK_DAYS})`;
}

export const contentWriter = {
  /** The loop's step. Does nothing until the request table exists (the migration is out before the code). */
  async runDue(): Promise<void> {
    const [ready] = await sql<Array<{ ok: boolean }>>`SELECT to_regclass('harness.content_write_requests') IS NOT NULL AS ok`;
    if (!ready?.ok || !writerRunsHere()) return;
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      // Two servers ticking at once must not both add the day's requests or both start a writer.
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_write'))`;
      // The check's switch before any request or written question, as a switch-off takes them (switch, then questions,
      // then requests): the two cannot wait on each other.
      await tx`SELECT 1 FROM harness.policies WHERE key = ${`content_check.${GAME}.on`} FOR SHARE`;
      await closeLost(tx);
      await dailyRequests(tx);
      await startJob(tx);
    });
  },

  /** `checkOn`: the daily check can run (on, its agents active, the agents not paused); `checkWhy` says why not. Without it the daily writer adds no requests (dailyRequests). */
  async status(): Promise<{ on: boolean; perDay: Record<string, number>; checkOn: boolean; checkWhy: string | null; runsHere: boolean }> {
    const [on, perDay, check] = await Promise.all([policy(sql, 'on', false), policy<Record<string, number>>(sql, 'per_day', {}), checkReady()]);
    return { on: Boolean(on), perDay, checkOn: check.ready, checkWhy: check.why, runsHere: writerRunsHere() };
  },

  async switchOn(on: boolean, by: string): Promise<{ on: boolean }> {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${REQUESTS_LOCK}))`;
      await tx`INSERT INTO harness.policies (key, value, note) VALUES (${`content_write.${GAME}.on`}, ${sql.json(on as never)}, 'Kick Off: whether new questions are written every day (four-option for the thinnest category, numbers for every category).')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    });
    await sql`INSERT INTO harness.events (type, level, message) VALUES ('content_write', 'info', ${`Kick Off daily writer switched ${on ? 'on' : 'off'} by ${by}`.slice(0, 1000)})`;
    return { on };
  },
};
