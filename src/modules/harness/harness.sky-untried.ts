import type { sql } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { showBegan } from './harness.show-longshot.js';

type Db = typeof sql;
/** Said so many days before players get the question. */
const SAY_DAYS = 2;
/** A show stored at the last moment is first given this long: its five hunts take five or six hours. */
const SHOW_HOURS = 12;
/** From this hour of its own day on, in Georgia, it is said however late the show was stored. */
const SHOW_DAY_FROM = 12;

/**
 * The coming days of Sky Shot with questions the Answer Tester has not finished with (harness.answer-tester.ts): a right
 * answer our lists lack there is found by the players. A question is known by its place and its words, for days change places.
 * `show`: the Monday show of that day, until its host presses Start.
 */
export async function untriedSkyDays(db: Db, now: Date): Promise<Array<{ day: string; untried: number; of: number; show?: true }>> {
  const shows = await db<Array<{ day: string; untried: number; of: number }>>`
    SELECT p.event_date::text AS day, count(*)::int AS of, (count(*) FILTER (WHERE NOT EXISTS (
             SELECT 1 FROM harness.answer_hunts h, jsonb_array_elements(h.questions) q
              WHERE h.game = 'monday-show' AND h.step = 'done' AND q ->> 'id' = p.event_date::text || ':' || x.at AND q ->> 'title' = left(x.title, 300))))::int AS untried
      FROM wl_show_packs p CROSS JOIN (SELECT ${now}::timestamptz AT TIME ZONE 'Asia/Tbilisi' AS here) t, LATERAL (
             SELECT row_number() OVER (ORDER BY r.n, s.n) - 1 AS at, coalesce(s.q -> 'prompt' ->> 'en', s.q -> 'prompt' ->> 'ka') AS title
               FROM jsonb_array_elements(p.pack -> 'rounds') WITH ORDINALITY r(round, n), jsonb_array_elements(r.round -> 'questions') WITH ORDINALITY s(q, n) WHERE r.round ->> 'kind' = 'sky_shot') x
     WHERE p.slug = 'orshabatoba' AND NOT ${showBegan(db, db`p.event_date`)} AND p.event_date BETWEEN t.here::date AND t.here::date + ${SAY_DAYS}::int
       AND (p.updated_at < ${now}::timestamptz - make_interval(hours => ${SHOW_HOURS}) OR t.here >= p.event_date + make_interval(hours => ${SHOW_DAY_FROM}))
     GROUP BY p.event_date ORDER BY p.event_date`;
  // The day begins at 07:00 in Georgia.
  const today = releaseDay(now);
  const rows = await db<Array<{ day: string; untried: number; of: number }>>`
    SELECT d.day::text AS day, count(*)::int AS of, (count(*) FILTER (WHERE NOT EXISTS (
             SELECT 1 FROM harness.answer_hunts h, jsonb_array_elements(h.questions) q
              WHERE h.game = 'sky-shot' AND h.step = 'done' AND q ->> 'id' = d.day::text || ':' || (x.n - 1) AND q ->> 'title' = left(x.p -> 'question' ->> 'en', 300))))::int AS untried
      FROM sky_shot_days d, jsonb_array_elements(d.prompts -> 'prompts') WITH ORDINALITY x(p, n)
     WHERE d.day > ${today}::date AND d.day <= ${today}::date + ${SAY_DAYS}::int
     GROUP BY d.day ORDER BY d.day`;
  return [...shows.map((r) => ({ ...r, show: true as const })), ...rows].filter((r) => r.untried > 0);
}
