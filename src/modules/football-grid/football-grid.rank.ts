import { config } from '../../core/config.js';
import type { TransactionSql } from '../../db/index.js';
import { db, rankLayerReadyIn } from '../rank/rank.db.js';
import { FORMULA_VERSION, START_MMR, TIER_NAMES, tierBands } from '../rank/rank.formula.js';
import { isRankedAdmissionOn } from '../rank/rank.games.js';
import { resolveRankedHold } from '../rank/rank.payout.js';
import { rankRepo } from '../rank/rank.repo.js';
import type { AdmittedSeat, RatedOutcome, RatedSide } from '../rank/rank.types.js';

/**
 * Tic Tac Toe (the Grid stack) in the per-game rank layer: a thin adapter. Grid keeps its queue, its match flow, its
 * series, its own points (TP) and XP; this only produces ONE rated contest per queue series, in the Grid settlement
 * transaction of the series' deciding game: the admission (who was seated, as what) and the outcome together, for the
 * shared settlement to rate and to pay through the one ranked payout path (which then replaces Grid's own coins).
 * Nothing unless `football_grid` is in SEASON3_RANKED_GAMES and a season is open.
 */
export const GRID_RANK_KEY = 'football_grid';
export const GRID_RULESET = 'grid-queue-series';

/**
 * The rating a Grid bot is played at. Grid pins a bot's strength per match as a tier of the same eleven-name ladder the
 * rank layer uses, so the bot stands at the middle of that tier's RP band (the open top band: 200 RP above its floor),
 * turned back into hidden rating by the inverse of the placement line (RP = 600 + 2 × (rating − 1000)):
 * Academy 750, Youth Prospect 850, Reserve 950, Bench 1050, Rotation 1150, Starting11 1250, Key Player 1363,
 * Captain 1488, World-Class 1625, Legend 1800, GOAT 2000. An unknown or absent tier is Reserve, as in Grid's own bot.
 * The governor's small per-tier trim is not part of it.
 */
export function gridBotMmr(tier: string | null | undefined): number {
  const bands = tierBands(GRID_RANK_KEY);
  const found = TIER_NAMES.indexOf(tier as never);
  const i = found < 0 ? TIER_NAMES.indexOf('Reserve') : found;
  const midRp = i + 1 < bands.length ? (bands[i].minRp + bands[i + 1].minRp) / 2 : bands[i].minRp + 200;
  return Math.round(START_MMR + (midRp - 600) / 2);
}

export interface GridSeatFacts { user_id: string; is_bot: boolean; is_guest: boolean; claim_count: number; answer_turn_count: number }

let pinColumns = false;
async function pinColumnsReady(tx: TransactionSql): Promise<boolean> {
  if (pinColumns) return true;
  const [row] = await db(tx)<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name IN ('rank_season_id', 'rank_evaluated_at')`;
  pinColumns = row?.n === 2;
  return pinColumns;
}

/**
 * A queue series starting while Tic Tac Toe's ranked switch is on is decided for the rank layer now, once: pinned to the
 * open season (share-locked, so a season close waits for it and then sees it) or, with no season open, unrated. Either
 * holds whenever the series ends, whatever the switch or the season is then. Switch off: nothing (no query).
 */
export async function pinGridRankSeasonTx(tx: TransactionSql, seriesId: string, origin: string): Promise<void> {
  if (origin !== 'random' || !isRankedAdmissionOn(GRID_RANK_KEY) || !(await rankLayerReadyIn(tx)) || !(await pinColumnsReady(tx))) return;
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
  await db(tx)`UPDATE football_grid_series SET rank_season_id = ${season?.id ?? null}, rank_evaluated_at = clock_timestamp() WHERE id = ${seriesId}`;
}

/**
 * The rank season a queue series settling now is rated in (null: unrated). A series decided when it started keeps that
 * decision (its season, even closed since; or unrated), even with its switch off now, as long as some ranked game is
 * still configured (an empty SEASON3_RANKED_GAMES is the whole layer off: unrated, no query). A series never decided (started
 * before this, or with the switch off) follows the rule from before: rated in the season open now while the switch is
 * on. The season row is share-locked.
 */
export async function gridRatedSeason(tx: TransactionSql, origin: string, matchId: string): Promise<number | null> {
  if (origin !== 'random') return null;
  // No ranked game configured at all (production before Season 3): nothing was ever pinned, so no query, as before.
  if (!isRankedAdmissionOn(GRID_RANK_KEY) && config.SEASON3_RANKED_GAMES.length === 0) return null;
  if (!(await rankLayerReadyIn(tx))) return null;
  if (await pinColumnsReady(tx)) {
    const [series] = await db(tx)<Array<{ season_id: number | null; evaluated: boolean }>>`
      SELECT s.rank_season_id AS season_id, s.rank_evaluated_at IS NOT NULL AS evaluated
      FROM football_grid_matches m JOIN football_grid_series s ON s.id = m.series_id WHERE m.match_id = ${matchId}`;
    if (series?.evaluated) {
      if (series.season_id === null) return null;
      const [pinned] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE id = ${series.season_id} FOR SHARE`;
      return pinned?.id ?? null;
    }
  }
  if (!isRankedAdmissionOn(GRID_RANK_KEY)) return null;
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
  return season?.id ?? null;
}

/**
 * Writes the series' rated admission and outcome, once (a replayed settlement finds them). `withheld`: players whose
 * rewards Grid's own risk check refused: they are rated, but the ranked path pays them nothing for this one.
 */
export async function recordGridContestTx(tx: TransactionSql, input: {
  seasonId: number;
  matchId: string;
  participants: readonly GridSeatFacts[];
  winnerUserId: string | null;
  forfeit: boolean;
  durationMs: number | null;
  endedAt: string | null;
  withheld: ReadonlySet<string>;
  /** Players whose rewards that check is holding: their coins are decided now and wait on the receipt. */
  held: ReadonlySet<string>;
}): Promise<string | null> {
  // (A guest's practice game against the bot is stored like a queue match: nobody in it is rated, so nothing is written.)
  if (input.participants.length !== 2 || !input.participants.some((p) => !p.is_bot && !p.is_guest)) return null;
  // The contest is the series (one result for a best-of-N); a single game is its own contest.
  const [row] = await db(tx)<Array<{ series_id: string | null; bot_tier: string | null }>>`SELECT series_id, bot_tier FROM football_grid_matches WHERE match_id = ${input.matchId}`;
  const contestId = row?.series_id ?? input.matchId;
  const seats: AdmittedSeat[] = [];
  for (const p of input.participants) {
    if (p.is_bot) {
      // Rated against at the strength Grid pinned for this match; the bot itself keeps no rank (its strength is the
      // match's, not the roster identity's).
      seats.push({ userId: p.user_id, kind: 'bot', mmr: gridBotMmr(row?.bot_tier), botModel: `grid-bot:${row?.bot_tier ?? 'Reserve'}`, ephemeral: true });
      continue;
    }
    const rating = await rankRepo.rating(tx, p.user_id, GRID_RANK_KEY, input.seasonId);
    const mmr = rating ? Number(rating.mmr) : START_MMR;
    // A guest is rated against, never rated here: Grid admits at settlement, after a sign-up screen could have shown
    // (and let the visitor refuse) what would be added, so nothing of a guest's is kept to be claimed later.
    seats.push({ userId: p.user_id, kind: p.is_guest ? 'guest' : 'user', mmr, ...(p.is_guest ? { unrated: true } : {}) });
  }
  // The contest is the whole series: its time and its claimed cells count over every game, not only the deciding one
  // (a best-of-three won 2–0 can end on a game shorter than the minimum play time).
  const span = row?.series_id
    ? (await db(tx)<Array<{ played_ms: number | null }>>`
        SELECT (EXTRACT(EPOCH FROM (COALESCE(${input.endedAt}::timestamptz, clock_timestamp()) - min(created_at))) * 1000)::bigint AS played_ms
          FROM football_grid_matches WHERE series_id = ${row.series_id}`)[0]
    : null;
  const claims = row?.series_id
    ? await db(tx)<Array<{ user_id: string; n: number }>>`
        SELECT c.claimant_user_id AS user_id, count(*)::int AS n
          FROM football_grid_claims c JOIN football_grid_matches gm ON gm.match_id = c.match_id
         WHERE gm.series_id = ${row.series_id} GROUP BY 1`
    : [];
  const claimed = (p: GridSeatFacts): number => Math.max(p.claim_count, claims.find((c) => c.user_id === p.user_id)?.n ?? 0);
  const playedMs = span?.played_ms != null ? Math.max(0, Number(span.played_ms)) : input.durationMs;
  const sides: RatedSide[] = input.participants.map((p) => {
    const result = input.winnerUserId === null ? 'draw' as const : input.winnerUserId === p.user_id ? 'win' as const : 'loss' as const;
    return {
      userId: p.user_id, result, forfeit: result === 'loss' && input.forfeit, points: claimed(p),
      // Grid counts the turns a player answered in, not the turns they had.
      turns: null, scored: claimed(p) > 0, ...(input.withheld.has(p.user_id) ? { withhold: true } : {}), ...(input.held.has(p.user_id) ? { hold: true } : {}),
    };
  });
  const outcome: RatedOutcome = { kind: 'result', cause: input.forfeit ? 'forfeit' : 'score', sides, ...(playedMs !== null ? { playedMs } : {}) };
  const admitted = await db(tx)`
    INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
    VALUES ('grid', ${contestId}, ${GRID_RANK_KEY}, ${input.seasonId}, ${GRID_RULESET}, ${FORMULA_VERSION}, ${db(tx).json(seats as never)}, ${seats.map((s) => s.userId)}::uuid[])
    ON CONFLICT (source, match_id) DO NOTHING`;
  if (admitted.count === 0) return null;
  await db(tx)`
    INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at)
    VALUES ('grid', ${contestId}, ${GRID_RANK_KEY}, ${seats.map((s) => s.userId)}::uuid[], ${db(tx).json(outcome as never)}, COALESCE(${input.endedAt}::timestamptz, clock_timestamp()))
    ON CONFLICT (source, match_id) DO NOTHING`;
  return contestId;
}

/** The rated contest a Grid match belongs to (its series, or itself). */
async function contestOf(tx: TransactionSql, matchId: string): Promise<string> {
  const [row] = await db(tx)<Array<{ series_id: string | null }>>`SELECT series_id FROM football_grid_matches WHERE match_id = ${matchId}`;
  return row?.series_id ?? matchId;
}

/**
 * Grid's risk hold on a player's rewards for a match was cleared (`released`) or refused: the ranked coins held on the
 * series' receipt follow, in the same transaction. Nothing where the rank layer is absent or nothing is held.
 */
export async function settleGridHoldTx(tx: TransactionSql, matchId: string, userId: string, verdict: 'released' | 'refused'): Promise<number> {
  if (!(await rankLayerReadyIn(tx))) return 0;
  const contestId = await contestOf(tx, matchId);
  return resolveRankedHold(tx, 'grid', contestId, userId, verdict);
}
