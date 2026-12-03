import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { PLACEMENT_GAMES, TIER_NAMES, tierOf } from '../rank/rank.formula.js';
import {
  BADGE_BY_KEY, BADGE_DEFS, CABINET_TIERS, CLASSIC_IDS, PER_SCOPE_COUNT_CAP, badgesProjecting, eventKindOf, gradeFor,
} from './badges.definitions.js';
import { badgesRepo, db, type GrantChange } from './badges.repo.js';
import { daysPerGame } from './badges.games.js';
import { streakBest } from '../rewards/streak.service.js';
import { isRewardsEnabled } from '../rewards/rewards.service.js';

type Q = Parameters<typeof db>[0];

const CAPTAIN = TIER_NAMES.indexOf('Captain');
const PROMOTED_TIERS = 2;

/** Members only: no guests, bots, partner accounts or deleted accounts ever earn. */
export async function isEarner(q: Q, userId: string): Promise<boolean> {
  const [u] = await db(q)<Array<{ ok: boolean }>>`
    SELECT NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS ok
    FROM users WHERE id = ${userId}`;
  return u?.ok ?? false;
}

export interface StreakFacts { best: number; current: number; currentEnd: string | null; fullMonths: string[] }

/**
 * The daily streak as the profile shows it (STREAKS.md: one online win a day): runs of consecutive local days, a
 * freeze or repair day joining the run around it but never counting. `current`: the run that ends on the latest kept
 * day (the caller decides if it is still alive). `fullMonths`: calendar months with a Matchday on every day.
 */
export async function streakFacts(q: Q, userId: string): Promise<StreakFacts> {
  // Rewards off (or a database before the streak tables): the Matchday streak as before.
  const runs = (isRewardsEnabled() ? await streakBest(db(q), userId) : null) ?? await matchdayRuns(q, userId);
  const months = await db(q)<Array<{ month: string }>>`
    SELECT to_char(date_trunc('month', local_day), 'YYYY-MM') AS month
    FROM reward_matchdays WHERE user_id = ${userId}
    GROUP BY 1
    HAVING COUNT(DISTINCT local_day) = EXTRACT(DAY FROM (date_trunc('month', MIN(local_day)) + interval '1 month - 1 day'))::int`;
  return { ...runs, fullMonths: months.map((m) => m.month) };
}

async function matchdayRuns(q: Q, userId: string): Promise<{ best: number; current: number; currentEnd: string | null }> {
  const runs = await db(q)<Array<{ length: number; end: string }>>`
    WITH all_days AS (
      SELECT local_day, true AS played FROM reward_matchdays WHERE user_id = ${userId}
      UNION ALL
      SELECT local_day, false AS played FROM reward_freeze_days WHERE user_id = ${userId}
    ), d AS (
      SELECT local_day, played, local_day - (ROW_NUMBER() OVER (ORDER BY local_day))::int AS grp FROM all_days
    )
    SELECT (COUNT(*) FILTER (WHERE played))::int AS length, MAX(local_day)::text AS "end" FROM d GROUP BY grp ORDER BY MAX(local_day) DESC`;
  return { best: runs.reduce((m, r) => Math.max(m, r.length), 0), current: runs[0]?.length ?? 0, currentEnd: runs[0]?.end ?? null };
}

/** Distinct local days with a verified finish, per canonical game (Mastery); its size = games played (All-Rounder). */
export async function gameDays(q: Q, userId: string): Promise<Map<string, number>> {
  const rows = await db(q)<Array<{ game_key: string; local_day: string }>>`
    SELECT DISTINCT game_key, local_day::text AS local_day
    FROM reward_finishes WHERE user_id = ${userId} AND local_day IS NOT NULL`;
  return daysPerGame(rows);
}

/**
 * Per season and game: the season peak tier and the tier at the end of placement (a member's own rank rows only; a
 * guest's rank claimed by the account is rated on the account, so it is included).
 */
export async function rankFacts(q: Q, userId: string): Promise<Array<{ season: number; game: string; peak: number; placed: number | null }>> {
  const rows = await db(q)<Array<{ season: number; game_key: string; peak_rp: number; placed_rp: number | null; placement_played: number }>>`
    SELECT s.number AS season, g.game_key, g.peak_rp, g.placement_played,
           (SELECT rc.new_rp FROM rating_changes rc
             WHERE (rc.rated_user_id = g.subject_id
                    OR rc.rated_user_id IN (SELECT c.guest_user_id FROM rank_claims c WHERE c.member_user_id = g.subject_id))
               AND rc.game_key = g.game_key AND rc.season_id = g.season_id
               AND rc.placement_game_no = ${PLACEMENT_GAMES}
             ORDER BY rc.event_at LIMIT 1) AS placed_rp
    FROM game_ratings g JOIN seasons s ON s.id = g.season_id
    WHERE g.subject_id = ${userId} AND g.subject_kind = 'user'`;
  return rows.map((r) => ({
    season: r.season,
    game: r.game_key,
    peak: TIER_NAMES.indexOf(tierOf(r.game_key, r.peak_rp)),
    placed: r.placement_played >= PLACEMENT_GAMES && r.placed_rp !== null ? TIER_NAMES.indexOf(tierOf(r.game_key, r.placed_rp)) : null,
  }));
}

/**
 * "Different badges" for the cabinet tiers (IDENTITY §7.1): a graded badge once (best grade), a ×N badge once, dated
 * editions once, per-game / per-category families at most PER_SCOPE_COUNT_CAP, meta badges never. Legacy Classics and
 * event families (per place) count.
 */
export async function distinctBadgeCount(q: Q, userId: string): Promise<number> {
  const grants = await db(q)<Array<{ badge_key: string; scopes: number }>>`
    SELECT badge_key, COUNT(*)::int AS scopes FROM badge_grants
    WHERE user_id = ${userId} AND revoked_at IS NULL
    GROUP BY badge_key`;
  let count = 0;
  for (const g of grants) {
    const def = BADGE_BY_KEY.get(g.badge_key);
    if (!def || def.meta) continue;
    count += def.scope === 'game' || def.scope === 'category' ? Math.min(PER_SCOPE_COUNT_CAP, g.scopes) : 1;
  }
  const [legacy] = await db(q)<Array<{ n: number }>>`
    SELECT COUNT(DISTINCT achievement_id)::int AS n FROM (
      SELECT achievement_id FROM user_achievements WHERE user_id = ${userId} AND unlocked_at IS NOT NULL
      UNION SELECT achievement_id FROM legacy_badge_snapshot WHERE user_id = ${userId}
    ) l WHERE achievement_id = ANY(${[...CLASSIC_IDS]}::text[])`;
  count += legacy?.n ?? 0;
  const events = await db(q)<Array<{ event_slug: string; place: number }>>`SELECT event_slug, place FROM event_awards WHERE user_id = ${userId}`;
  count += new Set(events.flatMap((e) => { const k = eventKindOf(e.event_slug); return k ? [`${k.kind}:${e.place}`] : []; })).size;
  return count;
}

/**
 * Recomputes every derived badge of one member from its sources and raises grades (never lowers them). Idempotent and
 * safe to call from any writer: after a reward finish (its transaction), from the cabinet read, from the sweep. The
 * meta step (Professor, Utility Player, cabinet tiers) runs last, over the grants as they now stand.
 */
export async function refreshDerivedInTx(tx: TransactionSql, userId: string, opts: { sourceRef?: string; metaOnly?: boolean } = {}): Promise<GrantChange[]> {
  if (!badgesProjecting()) return [];
  // Every badge writer takes the member's row first (as the rewards finish does), then grant rows in this fixed order.
  const [me] = await db(tx)<Array<{ ok: boolean }>>`
    SELECT NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS ok
    FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  if (!me?.ok) return [];
  // Grades already held: an unchanged grade is never upserted (an ON CONFLICT would lock the row for nothing).
  const held = new Map((await db(tx)<Array<{ badge_key: string; scope_key: string; grade: number }>>`
    SELECT badge_key, scope_key, grade FROM badge_grants WHERE user_id = ${userId} AND revoked_at IS NULL`).map((g) => [`${g.badge_key}|${g.scope_key}`, g.grade]));
  const changes: GrantChange[] = [];
  const grant = async (badgeKey: string, scopeKey: string, value: number, evidence: Record<string, unknown>) => {
    const def = BADGE_BY_KEY.get(badgeKey)!;
    const grade = gradeFor(def, value);
    if (grade < 1 || grade <= (held.get(`${badgeKey}|${scopeKey}`) ?? 0)) return;
    held.set(`${badgeKey}|${scopeKey}`, grade);
    const change = await badgesRepo.upsertGrant(tx, { userId, badgeKey, scopeKey, grade, ruleVersion: def.ruleVersion, sourceRef: opts.sourceRef, evidence });
    if (change) changes.push(change);
  };

  if (!opts.metaOnly) {
    const streak = await streakFacts(tx, userId);
    await grant('on_fire', '', streak.best, { best: streak.best });
    for (const month of streak.fullMonths) await grant('ever_present', `M:${month}`, 1, { month });

    const days = await gameDays(tx, userId);
    for (const [game, n] of days) await grant('mastery', `game:${game}`, n, { days: n });
    await grant('all_rounder', '', days.size, { games: days.size });

    for (const r of await rankFacts(tx, userId)) {
      if (r.peak >= CAPTAIN) await grant('title_contender', `S${r.season}`, 1, { game: r.game, tier: TIER_NAMES[r.peak] });
      if (r.placed !== null && r.peak - r.placed >= PROMOTED_TIERS) {
        await grant('promoted', `S${r.season}`, 1, { game: r.game, from: TIER_NAMES[r.placed], to: TIER_NAMES[r.peak] });
      }
    }
  }

  const grades = [...held].map(([k, grade]) => ({ key: k.slice(0, k.indexOf('|')), grade }));
  await grant('professor', '', grades.filter((g) => g.key === 'specialist' && g.grade >= 2).length, {});
  await grant('utility_player', '', grades.filter((g) => g.key === 'mastery' && g.grade >= 1).length, {});
  const distinct = await distinctBadgeCount(tx, userId);
  await grant('cabinet', '', distinct, { badges: distinct });
  return changes;
}

/** The same, from outside any transaction (its own; failures are logged and left to the next trigger). */
export async function refreshDerived(userId: string): Promise<GrantChange[]> {
  if (!badgesProjecting()) return [];
  try {
    return (await sql.begin((tx) => refreshDerivedInTx(tx, userId))) as GrantChange[];
  } catch (error) {
    logger.warn({ err: error, userId }, 'Derived badges not refreshed');
    return [];
  }
}

export const DERIVED_KEYS = BADGE_DEFS.filter((d) => d.source === 'derived').map((d) => d.key);
export { CABINET_TIERS };
