import { config } from '../../core/config.js';
import { bounded } from '../../db/bounded.js';
import { sql } from '../../db/index.js';

export type CheckStep = 'recall' | 'search';

const capOf = (step: CheckStep): number => (step === 'recall' ? config.ANSWER_CHECK_DAILY_RECALLS : config.ANSWER_CHECK_DAILY_SEARCHES);

/**
 * Takes one check from today's allowance (UTC day, shared by every server); false when it is used up. A game splits its
 * allowance over several pools by giving each its `share`, so that one kind of use cannot eat what another needs.
 * `limitMs` ends the lookup in the database for a caller that waits no longer.
 */
export const takeCheck = async (pool: string, step: CheckStep, share = 1, limitMs?: number): Promise<boolean> => (await takeCheckOn(pool, step, share, limitMs)) !== null;

/** The same, and says from which day's allowance it was taken (null: used up), for a caller that may give it back. */
export async function takeCheckOn(pool: string, step: CheckStep, share = 1, limitMs?: number): Promise<string | null> {
  // Ranked Grid verifies every exception by search. Its override must never
  // increase the search allowance of friend rooms or other games.
  const override = pool === 'football_grid_ranked' && step === 'search'
    ? config.FOOTBALL_GRID_RANKED_DAILY_SEARCHES : undefined;
  const cap = override ?? Math.floor(capOf(step) * share);
  if (cap <= 0) return null;
  const take = (db: typeof sql) => db`
    INSERT INTO open_answer_checks (day, game, step, used) VALUES ((now() AT TIME ZONE 'UTC')::date, ${pool}, ${step}, 1)
    ON CONFLICT (day, game, step) DO UPDATE SET used = open_answer_checks.used + 1 WHERE open_answer_checks.used < ${cap}
    RETURNING day::text AS day`;
  const rows = limitMs ? await bounded(sql, limitMs, async (tx) => take(tx as typeof sql)) : await take(sql);
  return (rows[0]?.day as string | undefined) ?? null;
}

/** Puts back a check that was taken and never asked, into the allowance of the day it came from. */
export async function giveBackCheck(pool: string, step: CheckStep, day: string): Promise<void> {
  await sql`UPDATE open_answer_checks SET used = used - 1 WHERE day = ${day}::date AND game = ${pool} AND step = ${step} AND used > 0`;
}
