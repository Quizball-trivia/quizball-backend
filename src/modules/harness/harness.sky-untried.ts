import type { sql } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';

type Db = typeof sql;
/** Said so many days before players get the question. */
const SAY_DAYS = 2;

/**
 * The coming days of Sky Shot with questions the Answer Tester has not finished with (harness.answer-tester.ts): a right
 * answer our lists lack there is found by the players. A question is known by its place and its words, for days change places.
 */
export async function untriedSkyDays(db: Db, now: Date): Promise<Array<{ day: string; untried: number; of: number }>> {
  // The day begins at 07:00 in Georgia.
  const today = releaseDay(now);
  const rows = await db<Array<{ day: string; untried: number; of: number }>>`
    SELECT d.day::text AS day, count(*)::int AS of, (count(*) FILTER (WHERE NOT EXISTS (
             SELECT 1 FROM harness.answer_hunts h, jsonb_array_elements(h.questions) q
              WHERE h.game = 'sky-shot' AND h.step = 'done' AND q ->> 'id' = d.day::text || ':' || (x.n - 1) AND q ->> 'title' = left(x.p -> 'question' ->> 'en', 300))))::int AS untried
      FROM sky_shot_days d, jsonb_array_elements(d.prompts -> 'prompts') WITH ORDINALITY x(p, n)
     WHERE d.day > ${today}::date AND d.day <= ${today}::date + ${SAY_DAYS}::int
     GROUP BY d.day ORDER BY d.day`;
  return rows.filter((r) => r.untried > 0);
}
