import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { rankLayerReady } from '../rank/rank.db.js';
import type { RecentMatchRow } from './stats.repo.js';

/**
 * Kick Off (Quiz Match in Season 3) is played in the room runtime, not in the `matches` tables the profile's record was
 * built on. These reads give the same numbers from the rooms: a ranked match as its rank receipt says, a friend match
 * by the room's final places. Both start from a per-player index.
 */

export type KickOffResult = 'win' | 'loss' | 'draw';

export interface KickOffTotalsRow {
  ranked: boolean;
  season: 'current' | 'previous' | 'older';
  result: KickOffResult;
  played: number;
}

interface Standing { userId?: unknown; points?: unknown; roundWins?: unknown; withdrawn?: unknown; place?: unknown }
interface RatedSide { userId?: unknown; result?: unknown; forfeit?: unknown }

export interface KickOffRoomRow {
  match_id: string;
  started_at: string;
  ended_at: string;
  seat_user_id: string;
  seat_place: number | null;
  standings: unknown;
  /** The rated outcome of a ranked match; null for a friend match. */
  sides: unknown;
  /** How the engine says it ended ('score', 'left', 'idle'); null once the match's state is gone. */
  end_reason: string | null;
  shootout: boolean;
  delta_rp: number | null;
  is_placement: boolean;
  opponent_id: string | null;
  opponent_exists: boolean;
  opponent_hidden: boolean;
  opponent_username: string | null;
  opponent_avatar_url: string | null;
  opponent_avatar_customization: Json | null;
  opponent_is_ai: boolean;
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0);
const NOBODY = '00000000-0000-0000-0000-000000000000';

/** One room match as a row of the recent-matches list, or null when it has no result for this player. */
export function kickOffRecentRow(row: KickOffRoomRow, userId: string): RecentMatchRow | null {
  const standings = Array.isArray(row.standings) ? (row.standings as Standing[]) : [];
  const mine = standings.find((s) => s.userId === row.seat_user_id);
  const theirs = standings.find((s) => s.userId !== row.seat_user_id);
  const ranked = Array.isArray(row.sides);
  const sides = ranked ? (row.sides as RatedSide[]) : [];

  let result: KickOffResult | null = null;
  if (ranked) {
    const own = sides.find((s) => s.userId === row.seat_user_id)?.result;
    if (own === 'win' || own === 'loss' || own === 'draw') result = own;
  } else if (standings.length > 1 && row.seat_place !== null) {
    const firsts = standings.filter((s) => s.place === 1).length;
    result = row.seat_place !== 1 ? 'loss' : firsts > 1 ? 'draw' : 'win';
  }
  if (!result) return null;

  const penalties = row.shootout || count(mine?.roundWins) + count(theirs?.roundWins) > 0;
  const forfeit = ranked
    ? sides.some((s) => s.forfeit === true)
    : row.end_reason !== null
      ? row.end_reason !== 'score'
      : result !== 'draw' && (result === 'loss' ? mine : theirs)?.withdrawn === true;
  const opponent = {
    id: row.opponent_exists && !row.opponent_hidden ? row.opponent_id : null,
    username: row.opponent_hidden ? 'Deleted Player' : row.opponent_username,
    avatarUrl: row.opponent_hidden ? null : row.opponent_avatar_url,
    avatarCustomization: row.opponent_hidden ? null : row.opponent_avatar_customization,
  };
  return {
    match_id: row.match_id,
    mode: ranked ? 'ranked' : 'friendly',
    status: 'completed',
    // (A claimed guest's seat is the member's own.)
    winner_user_id: result === 'win' ? userId : result === 'loss' ? row.opponent_id ?? NOBODY : null,
    ended_at: row.ended_at,
    started_at: row.started_at,
    player_score: count(mine?.points) + count(mine?.roundWins),
    opponent_score: count(theirs?.points) + count(theirs?.roundWins),
    player_goals: count(mine?.points),
    player_penalty_goals: count(mine?.roundWins),
    opponent_goals: count(theirs?.points),
    opponent_penalty_goals: count(theirs?.roundWins),
    winner_decision_method: forfeit ? 'forfeit' : penalties ? (result === 'draw' ? 'draw' : 'penalty_goals') : result === 'draw' ? null : 'goals',
    cancelled_no_contest: false,
    ranked_delta_rp: row.delta_rp,
    ranked_is_placement: ranked ? row.is_placement : null,
    grid_ranked: false,
    grid_placement: false,
    game_variant: 'zone_match',
    opponent_id: opponent.id,
    opponent_username: opponent.username,
    opponent_avatar_url: opponent.avatarUrl,
    opponent_avatar_customization: opponent.avatarCustomization,
    opponent_is_ai: row.opponent_is_ai,
    // The old ladder's tier says nothing about a Kick Off rank.
    opponent_rp: null,
    opponent_placement_status: null,
    player_placement: null,
    player_count: 2,
    opponents: [{ ...opponent, isAi: row.opponent_is_ai, placement: null, totalPoints: null }],
  };
}

/** The player's own seats, and those of a guest record they claimed at sign-up (its receipts keep the guest's id). */
const selfIds = (userId: string) => sql`(SELECT ${userId}::uuid UNION ALL SELECT c.guest_user_id FROM rank_claims c WHERE c.member_user_id = ${userId})`;

/** A room where two of the player's own ids sat (their account against their guest record) is no match of theirs. */
const againstSelf = (userId: string, matchId: unknown, seatUser: unknown) => sql`
  EXISTS (SELECT 1 FROM room_seats own WHERE own.match_id = ${matchId as never} AND own.admitted AND own.user_id <> ${seatUser as never} AND own.user_id IN ${selfIds(userId)})`;

export const kickOffStatsRepo = {
  /** Seasons closed since the old ladder's resets stopped, newest first. */
  async closedSeasons(): Promise<Array<{ seasonNumber: number; completedAt: string }>> {
    if (!(await rankLayerReady())) return [];
    return sql<Array<{ seasonNumber: number; completedAt: string }>>`
      SELECT number AS "seasonNumber", ends_at AS "completedAt" FROM seasons WHERE status = 'closed' ORDER BY number DESC LIMIT 2
    `;
  },

  async totals(userId: string, currentSeason: number): Promise<KickOffTotalsRow[]> {
    // (Before the rank layer's migration there is no Kick Off to count.)
    if (!(await rankLayerReady())) return [];
    return sql<KickOffTotalsRow[]>`
      SELECT ranked, result,
        CASE season WHEN ${currentSeason}::int THEN 'current' WHEN ${currentSeason}::int - 1 THEN 'previous' ELSE 'older' END AS season,
        COUNT(*)::int AS played
      FROM (
        SELECT true AS ranked, rc.result, s.number AS season
        FROM rating_changes rc
        JOIN seasons s ON s.id = rc.season_id
        WHERE rc.rated_user_id IN ${selfIds(userId)} AND rc.game_key = 'zone_match'
          AND NOT ${againstSelf(userId, sql`rc.match_id`, sql`rc.seat_user_id`)}
        UNION ALL
        SELECT false, CASE WHEN rs.place <> 1 THEN 'loss' WHEN final.firsts > 1 THEN 'draw' ELSE 'win' END, NULL
        FROM room_seats rs
        JOIN room_matches rm ON rm.id = rs.match_id
        -- The stored result, not the seats: an opponent's seat goes when their account does.
        JOIN LATERAL (
          SELECT COUNT(*) AS seats, COUNT(*) FILTER (WHERE e->>'place' = '1') AS firsts
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END) e
        ) final ON final.seats > 1
        WHERE rs.user_id = ${userId} AND rs.admitted AND rs.place IS NOT NULL
          AND rm.game = 'zone_match' AND rm.status = 'completed' AND rm.ended_at IS NOT NULL AND rm.partner_pool IS NULL
          AND NOT ${againstSelf(userId, sql`rm.id`, sql`rs.user_id`)}
          AND NOT EXISTS (SELECT 1 FROM rated_admissions ra WHERE ra.source = 'room' AND ra.match_id = rm.id)
      ) plays
      GROUP BY 1, 2, 3
    `;
  },

  /**
   * The finished games neither the mode totals nor the Kick Off reads hold: Tic Tac Toe, and every other room game by its
   * final places (a first place shared is a draw, except between Codenames teammates).
   */
  async otherGames(userId: string): Promise<Array<{ result: KickOffResult; played: number }>> {
    if (!(await rankLayerReady())) return [];
    return sql<Array<{ result: KickOffResult; played: number }>>`
      SELECT result, COUNT(*)::int AS played
      FROM (
        SELECT CASE WHEN m.winner_user_id = mp.user_id THEN 'win' WHEN m.winner_user_id IS NOT NULL THEN 'loss' ELSE 'draw' END AS result
        FROM match_players mp
        JOIN matches m ON m.id = mp.match_id
        JOIN football_grid_matches fg ON fg.match_id = m.id
        WHERE mp.user_id = ${userId} AND m.game_variant = 'football_grid' AND m.status = 'completed' AND NOT m.is_dev AND m.partner_pool IS NULL
          AND NOT (m.winner_user_id IS NULL AND fg.status = 'cancelled')
        UNION ALL
        SELECT CASE WHEN rs.place <> 1 THEN 'loss' WHEN final.firsts > 1 AND rm.game <> 'codenames' THEN 'draw' ELSE 'win' END
        FROM room_seats rs
        JOIN room_matches rm ON rm.id = rs.match_id
        JOIN LATERAL (
          SELECT COUNT(*) AS seats, COUNT(*) FILTER (WHERE e->>'place' = '1') AS firsts
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rm.result->'standings') = 'array' THEN rm.result->'standings' ELSE '[]'::jsonb END) e
        ) final ON final.seats > 1
        WHERE rs.user_id = ${userId} AND rs.admitted AND rs.place IS NOT NULL
          AND rm.game <> 'zone_match' AND rm.status = 'completed' AND rm.ended_at IS NOT NULL
          AND NOT ${againstSelf(userId, sql`rm.id`, sql`rs.user_id`)}
      ) plays
      GROUP BY 1
    `;
  },

  async recent(userId: string, limit: number): Promise<RecentMatchRow[]> {
    if (!(await rankLayerReady())) return [];
    const rows = await sql<KickOffRoomRow[]>`
      WITH latest AS (
        SELECT rm.id, rm.ended_at, rs.user_id, rs.place, ro.outcome, rc.delta_rp, rc.placement_game_no
        FROM room_seats rs
        JOIN room_matches rm ON rm.id = rs.match_id
        LEFT JOIN rated_admissions ra ON ra.source = 'room' AND ra.match_id = rm.id
        LEFT JOIN rated_outcomes ro ON ro.source = 'room' AND ro.match_id = rm.id
        LEFT JOIN rating_changes rc ON rc.source = 'room' AND rc.match_id = rm.id AND rc.seat_user_id = rs.user_id
        WHERE rm.game = 'zone_match' AND rm.ended_at IS NOT NULL AND rm.partner_pool IS NULL AND rs.admitted AND rs.user_id IN ${selfIds(userId)}
          AND NOT ${againstSelf(userId, sql`rm.id`, sql`rs.user_id`)}
          AND (
            -- Ranked: it moved the rank, or is about to. Settled without a receipt is no contest.
            rc.match_id IS NOT NULL
            OR (rs.user_id = ${userId} AND ro.settled_at IS NULL AND ro.outcome->>'kind' = 'result')
            OR (rs.user_id = ${userId} AND ra.match_id IS NULL AND rm.status = 'completed')
          )
        ORDER BY rm.ended_at DESC
        LIMIT ${limit}
      )
      SELECT l.id AS match_id, COALESCE(rm.started_at, rm.ended_at) AS started_at, rm.ended_at,
        l.user_id AS seat_user_id, l.place::int AS seat_place, rm.result->'standings' AS standings,
        l.outcome->'sides' AS sides, l.delta_rp, l.placement_game_no IS NOT NULL AS is_placement,
        rm.state->'end'->>'reason' AS end_reason, COALESCE(jsonb_typeof(rm.state->'match'->'shootout') = 'object', false) AS shootout,
        opp.user_id AS opponent_id, u.id IS NOT NULL AND u.ai_kind IS DISTINCT FROM 'staged' AS opponent_exists,
        COALESCE(u.is_deleted = true OR u.deleted_at IS NOT NULL OR u.pending_deletion_at IS NOT NULL, false) AS opponent_hidden,
        u.nickname AS opponent_username, u.avatar_url AS opponent_avatar_url, u.avatar_customization AS opponent_avatar_customization,
        -- The same public mask as the match tables': a roster bot reads as a player, also once it is switched off.
        COALESCE(u.is_ai AND u.ai_kind IS DISTINCT FROM 'persistent' AND u.ai_kind IS DISTINCT FROM 'staged', false) AS opponent_is_ai
      FROM latest l
      JOIN room_matches rm ON rm.id = l.id
      LEFT JOIN LATERAL (
        SELECT o.user_id FROM room_seats o WHERE o.match_id = l.id AND o.admitted AND o.user_id <> l.user_id ORDER BY o.seat LIMIT 1
      ) opp ON true
      LEFT JOIN users u ON u.id = opp.user_id
      ORDER BY rm.ended_at DESC
    `;
    return rows.flatMap((row) => kickOffRecentRow(row, userId) ?? []);
  },
};
