import type postgres from 'postgres';
import { CLAUDE_MODEL } from '../room/content-checks.js';

// When the GPT account is used up a second Claude reads in its place. That is allowed, but two models of one maker miss
// the same things: such readings are counted, and GPT reads one in twenty of them again when it has room for it.

type Db = postgres.Sql;

/** Days a stand-in's reading stays in the sample, so a whole week without GPT is still covered. */
const SAMPLE_DAYS = 14;
const ONE_IN = 20;
/** One that went to a second Claude once more (GPT was gone again when its turn came) does not come first in every round. */
const RETRY_DAYS = 2;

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
