import { BOARD_ID_PATTERN } from '../football-grid/football-grid-board-id.js';
import { z } from 'zod';
import { sql, withStatementTimeout } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import type { OutputBoard } from './harness.output.js';

const key = z.string().regex(/^[a-zA-Z0-9:_.@-]{1,140}$/);
export const watchSnapshot = z.object({
  source: z.enum(['job-watch', 'job-tell', 'stock-watch']),
  alarms: z.array(z.object({ key, stopped: z.string().datetime().optional(), retried: z.boolean().optional() }).strict()).max(500),
}).strict();
export const alarmMark = z.object({
  day: z.string().date(), source: key, key, action: z.enum(['person', 'retry', 'false']),
}).strict();

export function hqSnapshot(board: OutputBoard) {
  const since = new Map([
    ...board.outputs.map(o => ['output:' + o.key, o.since] as const),
    ...board.queues.map(q => ['queue:' + q.agent, q.since] as const),
  ]);
  // HQ could not read something for a moment, as at every release: it reads it again by itself. Nothing stopped.
  return board.alarms.filter(a => a.key !== 'not-read').map(a => ({ key: a.key, stopped: since.get(a.key) ?? undefined }));
}

type Seen = z.infer<typeof watchSnapshot>['alarms'];
// A partial board can add evidence but can never resolve an alarm. Serialize the
// snapshot with its receipt so a slow older request cannot reopen a cleared alarm.
// An alarm is one row, on the day it began, however many midnights it lasts.
export async function observe(source: string, alarms: Seen, now: Date, complete = true) {
  const day = new Date(+now + 4 * 3600_000).toISOString().slice(0, 10);
  const unique = [...new Map(alarms.map(a => [a.key, a])).values()];
  await withStatementTimeout(async transaction => {
    const tx = transaction as unknown as typeof sql;
    await tx`SELECT pg_advisory_xact_lock(hashtext('proof:' || ${source}::text))`;
    if ((await tx`SELECT 1 FROM harness.proof_days WHERE source=${source} AND sampled_at >= ${now} LIMIT 1`).length) return;
    await tx`INSERT INTO harness.proof_days(day,source,sampled_at) VALUES (${day},${source},${now})
      ON CONFLICT(day,source) DO UPDATE SET sampled_at=excluded.sampled_at`;
    if (complete) await tx`UPDATE harness.alarm_days a SET cleared_at=${now}, retried=retried OR
      (starts_with(key,'maker:') AND EXISTS (SELECT FROM harness.maker_runs r WHERE r.maker_id=substr(a.key,7) AND r.finished_at BETWEEN a.first_seen AND ${now}))
      OR (starts_with(key,'queue:') AND EXISTS (SELECT FROM harness.jobs j WHERE j.agent_slug=substr(a.key,7) AND j.attempts>1 AND j.started_at BETWEEN a.first_seen AND ${now}))
      WHERE source=${source} AND cleared_at IS NULL AND NOT (key=ANY(${unique.map(a => a.key)}::text[]))`;
    if (!unique.length) return;
    const shown = tx`jsonb_to_recordset(${tx.json(unique as never)}) x(key text,stopped timestamptz,retried boolean)`;
    await tx`UPDATE harness.alarm_days a SET last_seen=${now},retried=a.retried OR coalesce(x.retried,false)
      FROM ${shown} WHERE a.source=${source} AND a.key=x.key AND a.cleared_at IS NULL`;
    await tx`INSERT INTO harness.alarm_days AS a(day,source,key,first_seen,last_seen,stopped_at,retried)
      SELECT ${day},${source},x.key,${now},${now},x.stopped,coalesce(x.retried,false)
      FROM ${shown} WHERE NOT EXISTS (SELECT FROM harness.alarm_days o WHERE o.source=${source} AND o.key=x.key AND o.cleared_at IS NULL)
      ON CONFLICT(day,source,key) DO UPDATE SET last_seen=excluded.last_seen,cleared_at=NULL,retried=a.retried OR excluded.retried`;
  }, 1500);
}

export async function markAlarm(m: z.infer<typeof alarmMark>) {
  return (await sql`UPDATE harness.alarm_days SET person=person OR ${m.action === 'person'},
    retried=retried OR ${m.action === 'retry'},marked_false=marked_false OR ${m.action === 'false'}
    WHERE day=${m.day} AND source=${m.source} AND key=${m.key} RETURNING key`).length > 0;
}

/** It went away and nobody did anything. A job that failed has failed: the next good run ends that alarm and does not make it false. */
const falseAlarm = () => sql`(a.marked_false OR (a.cleared_at IS NOT NULL AND NOT a.person AND NOT a.retried AND a.key NOT LIKE 'failed:%'))`;

export async function week() {
  return sql`SELECT p.source,count(DISTINCT p.day)::int AS days_observed,count(a.key)::int AS alarms,
      count(*) FILTER (WHERE ${falseAlarm()})::int AS false_alarms,
      count(*) FILTER (WHERE a.stopped_at<=a.first_seen)::int AS known_starts,
      count(*) FILTER (WHERE a.stopped_at<=a.first_seen AND a.first_seen-a.stopped_at<=interval '1 hour')::int AS within_hour
    FROM harness.proof_days p LEFT JOIN harness.alarm_days a USING(day,source)
    WHERE p.day BETWEEN (now() AT TIME ZONE 'Asia/Tbilisi')::date-7 AND (now() AT TIME ZONE 'Asia/Tbilisi')::date-1
      AND p.waiting IS NULL GROUP BY 1 ORDER BY 1`;
}

export async function alarmHistory() {
  return sql`SELECT p.day::text,p.source,p.sampled_at,a.key,a.first_seen,a.cleared_at,a.person,a.retried,
      ${falseAlarm()} AS false_alarm,
      CASE WHEN a.stopped_at<=a.first_seen THEN round(extract(epoch FROM a.first_seen-a.stopped_at)/60,1) END AS minutes_to_notice
    FROM harness.proof_days p LEFT JOIN harness.alarm_days a USING(day,source)
    WHERE p.day >= (now() AT TIME ZONE 'Asia/Tbilisi')::date-13 AND p.waiting IS NULL ORDER BY p.day DESC,p.source,a.key`;
}

// Keep pending work separate from decisions. The same card may wait for several days.
// A failure is only logged: the half-hourly round must not count it as a broken step.
export async function inbox() {
  try {
    // Another server counted just now.
    if ((await sql`SELECT 1 FROM harness.proof_days WHERE source='show' AND day=(now() AT TIME ZONE 'Asia/Tbilisi')::date AND sampled_at > now()-interval '25 minutes'`).length) return;
    const { waitingForEditors } = await import('./harness.editor-pages.js');
    const waiting = await waitingForEditors();
    const [show] = await sql`SELECT count(*)::int AS n FROM harness.show_packs WHERE status IN ('ready','flagged')`;
    await sql`INSERT INTO harness.proof_days(day,source,sampled_at,waiting)
      SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date,key,now(),value::int
      FROM jsonb_each_text(${sql.json({ ...waiting, show: show!.n })})
      ON CONFLICT(day,source) DO UPDATE SET sampled_at=now(),waiting=excluded.waiting`;
  } catch (err) { logger.warn({ err }, 'Editor inbox not counted'); }
}

/** The tables of the cost page. One that cannot be read says so and leaves the others alone. */
export async function proofTables(): Promise<Record<string, Record<string, unknown>[]>> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const [title, read] of [['Seven completed days', week], ['Alarms', alarmHistory], ['Decisions', people], ['Scripted days', scriptDays], ['Coming days looked at', async () => (await import('./harness.days.look.js')).comingDays()]] as const) {
    try { tables[title] = [...(await read())] as Record<string, unknown>[]; }
    catch (err) { logger.warn({ err, title }, 'A proof table could not be read'); tables[title] = [{ not_read: 'Could not be read just now' }]; }
  }
  return tables;
}

export async function people() {
  return sql`WITH decisions AS (
      SELECT kind,decided_at AS at_time FROM harness.editor_decisions
      UNION ALL SELECT 'local',created_at FROM harness.local_desk_decisions
      UNION ALL SELECT 'show',updated_at FROM harness.show_packs WHERE approved_by IS NOT NULL
      UNION ALL SELECT 'question',created_at FROM harness.events WHERE type='editor' AND data ? 'action'
      UNION ALL SELECT 'answer tester',state_at FROM harness.answer_finds WHERE state_by IS NOT NULL AND state_by <> 'Answer Tester'
      UNION ALL SELECT 'goal',decided_at FROM harness.goal_boards b WHERE decided_by IS NOT NULL AND decided_by <> 'Goal gate'
        AND NOT EXISTS (SELECT FROM harness.editor_decisions e WHERE e.kind='goal' AND e.item_id=b.id::text AND e.member=left(b.decided_by,200))
      UNION ALL SELECT 'doubt',updated_at FROM harness.doubt_checks d WHERE decided_by IS NOT NULL
        AND NOT EXISTS (SELECT FROM harness.editor_decisions e WHERE e.kind='doubt' AND e.item_id=d.id::text AND e.member=left(d.decided_by,200))
      UNION ALL SELECT 'refused',state_at FROM harness.refused_answers a WHERE state_by IS NOT NULL
        AND NOT EXISTS (SELECT FROM harness.editor_decisions e WHERE e.kind='refused' AND e.item_id=a.id AND e.member=left(a.state_by,200))
    ), done AS (
      SELECT (at_time AT TIME ZONE 'Asia/Tbilisi')::date AS day,kind,count(*)::int AS pressed FROM decisions
      WHERE at_time >= ((now() AT TIME ZONE 'Asia/Tbilisi')::date-13)::timestamp AT TIME ZONE 'Asia/Tbilisi' GROUP BY 1,2
    ), pending AS (
      SELECT day,source AS kind,waiting FROM harness.proof_days WHERE waiting IS NOT NULL AND day >= (now() AT TIME ZONE 'Asia/Tbilisi')::date-13
    )
    SELECT day::text,kind,waiting,coalesce(pressed,0) AS pressed,coalesce(sum(pressed) OVER (PARTITION BY day),0)::int AS daily_total,
      coalesce(sum(pressed) OVER (PARTITION BY day),0)<10 AS under_ten
    FROM done FULL JOIN pending USING(day,kind) ORDER BY day DESC,kind`;
}

/** As long as the longest stock of days (60) and the two weeks shown: what built a shown day is not older. */
const BUILT_WITHIN = '75 days';
const list = (json: string) => `jsonb_array_elements(CASE WHEN jsonb_typeof(${json})='array' THEN ${json} ELSE '[]'::jsonb END)`;
// Compare only the version actually stored. A late reading cannot establish pre-release coverage.
export async function scriptDays() {
  const { DRAWN_GAMES } = await import('./harness.days.drawn.js');
  const stored = Object.entries(DRAWN_GAMES).map(([game, { table }]) =>
    // A Tic Tac Toe board is read as a board, not as a day (harness.grid-judge.ts).
    `SELECT '${game}' AS game,day,content_version,${game === 'grid-daily' ? `(SELECT 'grid-board/' || b.canonical_checksum FROM football_grid_boards b WHERE b.id = CASE WHEN ${table}.board->>'boardId' ~* '${BOARD_ID_PATTERN}' THEN (${table}.board->>'boardId')::uuid END)` : 'NULL::text'} AS read_key FROM public.${table}, dates WHERE day BETWEEN ${game === 'card-detective' ? 'utc' : 'release'}-13 AND ${game === 'card-detective' ? 'utc' : 'release'}`);
  const query = stored.join(' UNION ALL ');
  return withStatementTimeout(async transaction => (transaction as unknown as typeof sql).unsafe(`
    WITH dates AS (SELECT (now() AT TIME ZONE 'UTC')::date AS utc,(now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS release),
    days AS (${query}), versions AS (
      SELECT *,day::timestamp AT TIME ZONE (CASE WHEN game='card-detective' THEN 'UTC' ELSE 'America/Argentina/Buenos_Aires' END) AS opens FROM days
    ), judged AS (
      SELECT r.game,m->>'day' AS label,m->>'version' AS version,r.finished_at,
        EXISTS(SELECT FROM ${list("r.result->'kept'")} k WHERE k->>'day'=m->>'day') AS weak
      FROM harness.day_readings r CROSS JOIN LATERAL ${list('r.made')} m
      WHERE status='done' AND r.result->'stored' ? (m->>'day') AND r.created_at>now()-interval '${BUILT_WITHIN}'
    ), builds AS (
      SELECT data->>'game' AS game,m->>'day' AS label,m->>'version' AS version,min(created_at) AS at_time
      FROM harness.events CROSS JOIN LATERAL ${list("data->'built'")} m
      WHERE type='day_build' AND created_at>now()-interval '${BUILT_WITHIN}' GROUP BY 1,2,3
    )
    SELECT v.day::text,v.game,b.at_time<=opens AS code_before_open,
      coalesce(j.finished_at<=opens,false) OR coalesce(r.updated_at<=opens AND r.state='good' AND (r.parts @? '$[*].said' OR r.parts @? '$[*].first'),false)
        OR coalesce(l.updated_at<=opens AND l.state IN ('good','person'),false) AS judge_before_open,
      coalesce(r.updated_at<=opens AND r.state='good' AND r.parts @? '$[*].second',false) AS second_before_open,
      EXISTS(SELECT FROM harness.replaced_days d WHERE d.game=v.game AND d.day=v.day AND d.new_version=v.content_version) AS replaced,
      j.weak AS kept_after_retries
    FROM versions v LEFT JOIN builds b ON b.game=v.game AND b.label=v.day::text AND b.version=v.content_version::text
    LEFT JOIN LATERAL (SELECT * FROM judged WHERE game=v.game AND label=v.day::text AND version=v.content_version::text ORDER BY finished_at LIMIT 1) j ON true
    LEFT JOIN harness.day_reads r ON r.game=coalesce(v.read_key,v.game) AND (v.read_key IS NOT NULL OR (r.day=v.day AND r.content_version=v.content_version))
    LEFT JOIN harness.day_reads l ON l.game='look/' || v.game AND l.day=v.day AND l.content_version=v.content_version
    ORDER BY v.day DESC,v.game`), 3000);
}
