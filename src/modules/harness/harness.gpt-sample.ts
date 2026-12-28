import type postgres from 'postgres';

// When the GPT account is used up a second Claude reads in its place. That is allowed, but two models of one maker miss
// the same things: such readings are counted, and GPT reads one in twenty of them again when it has room for it.

type Db = postgres.Sql;

/** Days a stand-in's reading stays in the sample, so a whole week without GPT is still covered. */
const SAMPLE_DAYS = 14;
const ONE_IN = 20;
/** One that went to a second Claude once more (GPT was gone again when its turn came) does not come first in every round. */
const RETRY_DAYS = 2;

/** The items of a game GPT should read again now; none while its account has no room for second readings, or has not said so within the hour. */
export async function gptSample(db: Db, game: string): Promise<string[]> {
  const rows = await db<Array<{ id: string }>>`
    SELECT c.item_id AS id FROM content_checks c
     WHERE c.game = ${game} AND c.checker = 'codex' AND c.model LIKE 'claude-%' AND c.checked_at > now() - make_interval(days => ${SAMPLE_DAYS})
       AND ('x' || substr(md5(c.item_id), 1, 6))::bit(24)::int % ${ONE_IN} = 0
       AND c.item_id <> ALL (ARRAY(SELECT a->>'id' FROM harness.content_rounds r CROSS JOIN LATERAL jsonb_array_elements(r.asked) a WHERE r.game = ${game} AND r.created_at > now() - make_interval(days => ${RETRY_DAYS}) AND a ? 'again'))
       AND EXISTS (SELECT 1 FROM harness.accounts a WHERE a.provider = 'codex' AND a.status = 'active' AND NOT a.reserved_for_people AND (a.blocked_until IS NULL OR a.blocked_until < now())
                      AND (a.windows #>> '{seven_day,seen_at}')::timestamptz > now() - interval '1 hour' AND NOT a.windows #> '{seven_day,waits}' ? 'stored')`;
  return rows.map((r) => r.id);
}

/** `checks`, `oneMaker`: the checks of the last 24 hours, and those that had no second maker. */
export interface GptGap { instead: number; again: number; objected: number; checks: number; oneMaker: number }
/** The last seven days: what a second Claude read in GPT's place, how much of the sample GPT read since, and what it objected to. Every agent set to GPT checks what a Claude wrote or read. */
export async function gptGap(db: Db): Promise<GptGap> {
  const [row] = await db<GptGap[]>`
    SELECT d.checks, d.one AS "oneMaker", s.instead + s.again AS instead, s.again, s.objected FROM (
    -- GPT's word takes the place of the second Claude's, so what it read again is added.
    SELECT (SELECT count(*)::int FROM content_checks WHERE checker = 'codex' AND model LIKE 'claude-%' AND checked_at > now() - interval '7 days') AS instead,
           count(DISTINCT c.item_id)::int AS again, (count(DISTINCT c.item_id) FILTER (WHERE c.verdict NOT IN ('ok', 'unsure')))::int AS objected
      FROM harness.content_rounds r CROSS JOIN LATERAL jsonb_array_elements(r.asked) a
      JOIN content_checks c ON c.game = r.game AND c.item_id = a->>'id' AND c.checker = 'codex' AND c.model NOT LIKE 'claude-%' AND c.checked_at >= r.created_at
     WHERE r.status = 'done' AND r.created_at > now() - interval '7 days' AND a ? 'again') s, (
    SELECT count(*)::int AS checks, (count(*) FILTER (WHERE u.provider = 'claude'))::int AS one FROM harness.runs u JOIN harness.agents g ON g.slug = u.agent_slug
     WHERE g.provider = 'codex' AND u.status = 'succeeded' AND u.started_at > now() - interval '24 hours') d`;
  return row!;
}
