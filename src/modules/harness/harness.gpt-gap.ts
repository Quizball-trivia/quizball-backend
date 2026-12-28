import type postgres from 'postgres';
import { CLAUDE_MODEL } from '../room/content-checks.js';
import { judgeWithEvidence, type Answer, type Asked } from './harness.content-care.js';
import { twoWay } from './harness.question-checker.js';

type Db = postgres.Sql;

/** `checks`, `oneMaker`: the checks of the last 24 hours, and those that had no second maker. */
export interface GptGap { instead: number; again: number; objected: number; checks: number; oneMaker: number }
/**
 * What a second Claude read in GPT's place in the last seven days, how much of that GPT read since, and what it objected to.
 * Counted from the rounds, which keep their own time and answers: content_checks holds only the last word on a question.
 */
export async function gptGap(db: Db): Promise<GptGap> {
  const [n] = await db<Array<{ instead: number; seconds: Array<{ asked: Asked; answer: Answer }> }>>`
    WITH reads AS (
      SELECT r.game, a->>'id' AS id, r.finished_at AS at, w.model ~* ${CLAUDE_MODEL.source} AS claude, a ? 'again' AS again, a - 'candidate' AS asked, i AS answer
        FROM harness.content_rounds r JOIN harness.content_round_answers w ON w.round_id = r.id AND w.checker = 'codex' AND w.model IS NOT NULL
        CROSS JOIN LATERAL jsonb_array_elements(r.asked) a JOIN LATERAL jsonb_array_elements(w.items) i ON i->>'id' = a->>'id'
       WHERE r.status = 'done' AND r.finished_at > now() - interval '7 days' AND NOT a ? 'test'),
    stood_in AS (SELECT game, id, min(at) AS at FROM reads WHERE claude GROUP BY game, id),
    second AS (SELECT DISTINCT ON (game, id) r.asked, r.answer FROM reads r JOIN stood_in s USING (game, id) WHERE NOT r.claude AND r.again AND r.at > s.at ORDER BY game, id, r.at DESC)
    SELECT (SELECT count(*)::int FROM stood_in) AS instead, (SELECT coalesce(jsonb_agg(to_jsonb(second)), '[]') FROM second) AS seconds`;
  const [day] = await db<Array<{ checks: number; oneMaker: number }>>`
    SELECT count(*)::int AS checks, (count(*) FILTER (WHERE u.provider = 'claude'))::int AS "oneMaker" FROM harness.runs u JOIN harness.agents g ON g.slug = u.agent_slug
     WHERE g.provider = 'codex' AND u.status = 'succeeded' AND u.started_at > now() - interval '24 hours'`;
  const objects = ({ asked, answer }: { asked: Asked; answer: Answer }) => !['ok', 'unsure'].includes(judgeWithEvidence(asked, twoWay(asked, answer)).verdict);
  return { instead: n!.instead, again: n!.seconds.length, objected: n!.seconds.filter(objects).length, ...day! };
}
