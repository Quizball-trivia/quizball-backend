import type postgres from 'postgres';
import { CLAUDE_MODEL, kickOffPoolId, kickOffStatPoolId } from '../room/content-checks.js';

// When the GPT account is used up a second Claude reads in its place. That is allowed, but two models of one maker miss
// the same things: such readings are counted, and GPT reads one in twenty of them again when it has room for it.

type Db = postgres.Sql;

/** Days a stand-in's reading stays in the sample, so a whole week without GPT is still covered. */
const SAMPLE_DAYS = 14;
const ONE_IN = 20;
/** One that went to a second Claude once more (GPT was gone again when its turn came) does not come first in every round. */
const RETRY_DAYS = 2;

/** So many at once are more than a night's rounds ask. */
const MOST_ONE_MAKER = 200;
const MAKER_NOT_CLAUDE = '^(gpt|gemini)';

/**
 * Live questions whose facts only Claude has checked, which also wrote them: it was GPT's day off (owner, 25 December 2026: new
 * ones do not wait for it). They are the first GPT reads once its account has room for second readings. The newest first.
 * Not one a person called right, and none the Question Checker cannot ask (a picture, a broken one): those would keep their place for ever.
 */
export async function oneMakerQuestions(db: Db, doubtsForAPerson: number): Promise<string[]> {
  const [room] = await db`
    SELECT 1 FROM harness.accounts a WHERE a.provider = 'codex' AND a.status = 'active' AND NOT a.reserved_for_people AND (a.blocked_until IS NULL OR a.blocked_until < now())
       AND (a.windows #>> '{seven_day,seen_at}')::timestamptz > now() - interval '1 hour' AND NOT a.windows #> '{seven_day,waits}' ? 'stored' LIMIT 1`;
  if (!room) return [];
  const rows = await db<Array<{ id: string }>>`
    WITH checked AS (
      SELECT i.question_id AS id, max(i.created_at) AS made FROM harness.runs r JOIN harness.jobs j ON j.id = r.job_id AND j.kind = 'fact_check' JOIN harness.items i ON i.id = j.item_id
       WHERE r.agent_slug = 'fact-checker' AND r.status = 'succeeded' AND i.question_id IS NOT NULL GROUP BY 1 HAVING bool_and(r.model ~* ${CLAUDE_MODEL.source}))
    SELECT q.id::text AS id FROM checked c JOIN questions q ON q.id = c.id AND q.status = 'published' AND q.type IN ('mcq_single', 'true_false') AND q.visibility IN ('public', 'local')
      JOIN question_payloads qp ON qp.question_id = q.id AND NOT qp.payload ? 'image' LEFT JOIN harness.question_watch w ON w.question_id = q.id
     WHERE coalesce(w.doubts, 0) < ${doubtsForAPerson}
       AND NOT EXISTS (SELECT 1 FROM content_checks k WHERE (k.model ~* ${MAKER_NOT_CLAUDE} OR (k.checker = 'person' AND k.verdict = 'ok'))
                          AND ((k.game = 'bank' AND k.item_id = q.id::text) OR (k.game = 'zone_match' AND k.item_id IN (${kickOffPoolId(db`q.id`)}, ${kickOffStatPoolId(db`q.id`)}))))
       AND NOT EXISTS (SELECT 1 FROM harness.content_rounds r CROSS JOIN LATERAL jsonb_array_elements(r.asked) a WHERE r.game = 'bank' AND r.created_at > now() - make_interval(days => ${RETRY_DAYS}) AND a->>'id' = q.id::text AND a ? 'again')
     ORDER BY c.made DESC LIMIT ${MOST_ONE_MAKER}`;
  return rows.map((r) => r.id);
}

/** The items of a game GPT should read again now; none while hurt.auto is OFF, or while GPT's account has no room for second readings or has not said so within the hour. */
export async function gptSample(db: Db, game: string): Promise<string[]> {
  const rows = await db<Array<{ id: string }>>`
    SELECT c.item_id AS id FROM content_checks c
     WHERE c.game = ${game} AND c.checker = 'codex' AND c.model ~* ${CLAUDE_MODEL.source} AND c.checked_at > now() - make_interval(days => ${SAMPLE_DAYS})
       AND EXISTS (SELECT 1 FROM harness.policies p WHERE p.key = 'hurt.auto' AND p.value = 'true'::jsonb)
       AND ('x' || substr(md5(c.item_id), 1, 6))::bit(24)::int % ${ONE_IN} = 0
       AND c.item_id <> ALL (ARRAY(SELECT a->>'id' FROM harness.content_rounds r CROSS JOIN LATERAL jsonb_array_elements(r.asked) a WHERE r.game = ${game} AND r.created_at > now() - make_interval(days => ${RETRY_DAYS}) AND a ? 'again'))
       AND EXISTS (SELECT 1 FROM harness.accounts a WHERE a.provider = 'codex' AND a.status = 'active' AND NOT a.reserved_for_people AND (a.blocked_until IS NULL OR a.blocked_until < now())
                      AND (a.windows #>> '{seven_day,seen_at}')::timestamptz > now() - interval '1 hour' AND NOT a.windows #> '{seven_day,waits}' ? 'stored')`;
  return rows.map((r) => r.id);
}
