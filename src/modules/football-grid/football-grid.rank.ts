import { rankedLayerConfigured } from '../../core/config.js';
import type { TransactionSql } from '../../db/index.js';
import { db, rankLayerReadyIn } from '../rank/rank.db.js';
import { admitPinnedTable, pinStakes } from '../rank/rank.admission.js';
import { isRankedAdmissionOn } from '../rank/rank.games.js';
import { resolveRankedHold } from '../rank/rank.payout.js';
import type { AdmittedSeat, RatedOutcome, RatedSide } from '../rank/rank.types.js';

/**
 * Tic Tac Toe (the Grid stack) in the per-game rank layer: a thin adapter. Grid keeps its queue, its match flow, its
 * series, its own points (TP) and XP; this only produces ONE rated contest per queue series, in the Grid settlement
 * transaction of the series' deciding game: the admission (who was seated, as what) and the outcome together, for the
 * shared settlement to rate and to pay through the one ranked payout path (which then replaces Grid's own coins).
 * Nothing unless ranked Elo is on (SEASON3_RANKED_ENABLED) and a season is open.
 */
export const GRID_RANK_KEY = 'football_grid';
export const GRID_RULESET = 'grid-queue-series';

export interface GridSeatFacts { user_id: string; is_bot: boolean; is_guest: boolean; claim_count: number; answer_turn_count: number }

/** Who starts a series; a computer player comes with its Elo and the strength it plays at. */
export interface GridRankPlayer { userId: string; isBot?: boolean; elo?: number; skill?: number }

let pinColumns = false;
async function pinColumnsReady(tx: TransactionSql): Promise<boolean> {
  if (pinColumns) return true;
  const [row] = await db(tx)<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name IN ('rank_season_id', 'rank_evaluated_at', 'rank_seats')`;
  pinColumns = row?.n === 3;
  return pinColumns;
}

/**
 * A queue series starting while Tic Tac Toe's ranked switch is on is decided for the rank layer now, once: pinned to the
 * open season (share-locked, so a season close waits for it and then sees it) or, with no season open, unrated. Either
 * holds whenever the series ends, whatever the switch or the season is then. What the series is worth to each player is
 * fixed here too, from their Elo now: the numbers they see before the first game are the ones applied after the last.
 * Switch off: nothing (no query).
 */
export async function pinGridRankSeasonTx(tx: TransactionSql, seriesId: string, origin: string, players: readonly GridRankPlayer[]): Promise<void> {
  if (origin !== 'random' || !isRankedAdmissionOn(GRID_RANK_KEY) || !(await rankLayerReadyIn(tx)) || !(await pinColumnsReady(tx))) return;
  const [season] = await db(tx)<Array<{ id: number }>>`SELECT id FROM seasons WHERE status = 'open' FOR SHARE`;
  const seats = season ? await gridSeats(tx, season.id, players) : null;
  await db(tx)`
    UPDATE football_grid_series SET rank_season_id = ${season?.id ?? null}, rank_evaluated_at = clock_timestamp(), rank_seats = ${seats ? db(tx).json(seats as never) : null}
    WHERE id = ${seriesId}`;
}

/** The series' rated seats (null: nobody at it is a member, so nothing is rated). */
async function gridSeats(tx: TransactionSql, seasonId: number, players: readonly GridRankPlayer[]): Promise<AdmittedSeat[] | null> {
  const guests = new Set((await db(tx)<Array<{ id: string }>>`SELECT id FROM users WHERE id = ANY(${players.map((p) => p.userId)}::uuid[]) AND is_guest`).map((r) => r.id));
  if (players.length !== 2 || !players.some((p) => !p.isBot && !guests.has(p.userId))) return null;
  return pinStakes(tx, GRID_RANK_KEY, seasonId, players.map((p) => {
    // (A bot without its Elo: a series from before bots had one. It is played against and keeps no rank.)
    if (p.isBot) return { userId: p.userId, kind: 'bot' as const, ...(p.elo !== undefined ? { mmr: p.elo } : { ephemeral: true }), ...(p.skill !== undefined ? { botSkill: p.skill } : {}) };
    // A guest is rated against, never rated here: their sign-up could otherwise bring a result they chose to keep.
    return guests.has(p.userId) ? { userId: p.userId, kind: 'guest' as const, unrated: true } : { userId: p.userId, kind: 'user' as const };
  }));
}

/**
 * The rank season a queue series settling now is rated in (null: unrated). A series decided when it started keeps that
 * decision (its season, even closed since; or unrated), even with its switch off now, as long as some ranked game is
 * still configured (ranked Elo switched off entirely is the whole layer off: unrated, no query). A series never decided (started
 * before this, or with the switch off) follows the rule from before: rated in the season open now while the switch is
 * on. The season row is share-locked.
 */
export async function gridRatedSeason(tx: TransactionSql, origin: string, matchId: string): Promise<number | null> {
  if (origin !== 'random') return null;
  // No ranked game configured at all (production before Season 3): nothing was ever pinned, so no query, as before.
  if (!isRankedAdmissionOn(GRID_RANK_KEY) && !rankedLayerConfigured()) return null;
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
  const [row] = await db(tx)<Array<{ series_id: string | null; seats: AdmittedSeat[] | null }>>`
    SELECT m.series_id, s.rank_seats AS seats FROM football_grid_matches m LEFT JOIN football_grid_series s ON s.id = m.series_id WHERE m.match_id = ${input.matchId}`;
  const contestId = row?.series_id ?? input.matchId;
  // (No seats pinned: a series from before they were.)
  const seats = row?.seats ?? await gridSeats(tx, input.seasonId, input.participants.map((p) => ({ userId: p.user_id, isBot: p.is_bot })));
  if (!seats) return null;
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
  if (!(await admitPinnedTable(tx, { source: 'grid', matchId: contestId, gameKey: GRID_RANK_KEY, seasonId: input.seasonId, ruleset: GRID_RULESET, seats }))) return null;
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
