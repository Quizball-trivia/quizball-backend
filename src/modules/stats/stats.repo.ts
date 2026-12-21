import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';

export interface HeadToHeadRow {
  wins_a: number;
  wins_b: number;
  draws: number;
  total: number;
  last_played_at: string | null;
}

export interface RecentMatchOpponentJson {
  id: string | null;
  username: string | null;
  avatarUrl: string | null;
  avatarCustomization: Json | null;
  isAi: boolean;
  placement: number | null;
  totalPoints: number | null;
}

export interface RecentMatchRow {
  match_id: string;
  mode: 'friendly' | 'ranked' | 'auction';
  status: 'completed' | 'abandoned';
  winner_user_id: string | null;
  ended_at: string | null;
  started_at: string;
  player_score: number;
  opponent_score: number;
  player_goals: number;
  player_penalty_goals: number;
  opponent_goals: number;
  opponent_penalty_goals: number;
  winner_decision_method: string | null;
  cancelled_no_contest: boolean;
  ranked_delta_rp: number | null;
  ranked_is_placement: boolean | null;
  opponent_id: string | null;
  opponent_username: string | null;
  opponent_avatar_url: string | null;
  opponent_avatar_customization: Json | null;
  opponent_is_ai: boolean;
  opponent_rp: number | null;
  opponent_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
  player_placement: number | null;
  player_count: number;
  opponents: RecentMatchOpponentJson[] | null;
  game_variant: string | null;
  /** Tic Tac Toe: the series (or the single game) shown as one row. */
  grid_origin: string | null;
  grid_self_wins: number | null;
  grid_opp_wins: number | null;
  grid_series_status: string | null;
  grid_series_winner: string | null;
  grid_closed_reason: string | null;
  /** Rank layer (Season 3) receipt for this contest: the RP it moved and whether it was a placement game. */
  rank_delta_rp: number | null;
  rank_placement: boolean | null;
  auction_origin: string | null;
  auction_version: number | null;
  auction_forfeited: boolean | null;
}

/** A finished room match (Kick Off's zone_match) from one seat's side. */
export interface RecentRoomMatchRow {
  match_id: string;
  ended_at: Date;
  status: string;
  origin: string | null;
  standings: unknown;
  rated: unknown;
  seat_place: number | null;
  seat_points: number | null;
  seat_count: number;
  seat_firsts: number;
  opponent_id: string | null;
  opponent_username: string | null;
  opponent_avatar_url: string | null;
  opponent_avatar_customization: Json | null;
  opponent_is_ai: boolean;
  rank_delta_rp: number | null;
  rank_placement: boolean | null;
}

export interface UserModeMatchStatsRow {
  mode: 'friendly' | 'ranked' | 'auction';
  games_played: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface RankedSplitStatsRow {
  previous_wins: number;
  previous_losses: number;
  previous_draws: number;
  current_wins: number;
  current_losses: number;
  current_draws: number;
}

export interface RecentFormRow {
  user_id: string;
  winner_user_id: string | null;
  ended_at: string | null;
}

const HIDDEN_OPP = '(opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL)';

export const statsRepo = {
  async getHeadToHead(userAId: string, userBId: string): Promise<HeadToHeadRow> {
    const [row] = await sql<HeadToHeadRow[]>`
      WITH h2h AS (
        SELECT m.id, m.ended_at, m.winner_user_id
        FROM matches m
        JOIN match_players a ON a.match_id = m.id AND a.user_id = ${userAId}
        JOIN match_players b ON b.match_id = m.id AND b.user_id = ${userBId}
        WHERE m.status = 'completed'
          AND m.partner_pool IS NULL
      )
      SELECT
        COUNT(*) FILTER (WHERE winner_user_id = ${userAId})::int AS wins_a,
        COUNT(*) FILTER (WHERE winner_user_id = ${userBId})::int AS wins_b,
        COUNT(*) FILTER (WHERE winner_user_id IS NULL)::int AS draws,
        COUNT(*)::int AS total,
        MAX(ended_at) AS last_played_at
      FROM h2h
    `;

    return (
      row ?? {
        wins_a: 0,
        wins_b: 0,
        draws: 0,
        total: 0,
        last_played_at: null,
      }
    );
  },

  async listRecentMatchesForUser(userId: string, limit: number): Promise<RecentMatchRow[]> {
    return sql<RecentMatchRow[]>`
      -- Tic Tac Toe stores each game of a series as its own match: one row per series (its latest game) with the
      -- series' tally. Picked from this player's own matches first, so the joins below run for the shown rows only.
      WITH mine AS (
        SELECT
          m.id,
          COALESCE(m.ended_at, m.started_at) AS sort_at,
          count(*) FILTER (WHERE m.status = 'completed' AND m.winner_user_id = ${userId}) OVER series AS grid_self_wins,
          count(*) FILTER (WHERE m.status = 'completed' AND m.winner_user_id IS NOT NULL AND m.winner_user_id <> ${userId}) OVER series AS grid_opp_wins,
          row_number() OVER (PARTITION BY COALESCE(fg.series_id, m.id) ORDER BY COALESCE(m.ended_at, m.started_at) DESC) AS series_rn
        FROM match_players mp
        JOIN matches m ON m.id = mp.match_id
        LEFT JOIN football_grid_matches fg ON fg.match_id = m.id
        WHERE mp.user_id = ${userId}
          AND m.status IN ('completed', 'abandoned')
          AND m.is_dev = false
          AND m.partner_pool IS NULL
        WINDOW series AS (PARTITION BY COALESCE(fg.series_id, m.id))
      ),
      picked AS (
        SELECT id, sort_at, grid_self_wins, grid_opp_wins
        FROM mine
        WHERE series_rn = 1
        ORDER BY sort_at DESC
        LIMIT ${limit}
      )
      SELECT
        m.id AS match_id,
        m.mode,
        m.status,
        m.winner_user_id,
        m.ended_at,
        m.started_at,
        CASE
          WHEN m.state_payload->>'variant' = 'friendly_party_quiz' THEN mp_self.total_points
          ELSE (mp_self.goals + mp_self.penalty_goals)
        END AS player_score,
        CASE
          WHEN m.state_payload->>'variant' = 'friendly_party_quiz' THEN COALESCE(mp_opp.total_points, 0)
          ELSE COALESCE(mp_opp.goals + mp_opp.penalty_goals, 0)
        END AS opponent_score,
        mp_self.goals AS player_goals,
        mp_self.penalty_goals AS player_penalty_goals,
        COALESCE(mp_opp.goals, 0) AS opponent_goals,
        COALESCE(mp_opp.penalty_goals, 0) AS opponent_penalty_goals,
        m.state_payload->>'winnerDecisionMethod' AS winner_decision_method,
        COALESCE((m.state_payload->>'cancelledNoContest')::boolean, false) AS cancelled_no_contest,
        rrc.delta_rp AS ranked_delta_rp,
        rrc.is_placement AS ranked_is_placement,
        CASE
          WHEN opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL THEN NULL
          ELSE opp.id
        END AS opponent_id,
        CASE
          WHEN opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL THEN 'Deleted Player'
          ELSE opp.nickname
        END AS opponent_username,
        CASE
          WHEN opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL THEN NULL
          ELSE opp.avatar_url
        END AS opponent_avatar_url,
        CASE
          WHEN opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL THEN NULL
          ELSE opp.avatar_customization
        END AS opponent_avatar_customization,
        -- Public mask (§1.2): persistent roster bots present as human (isAi
        -- false, tier shown); only ephemeral/auction bots read as AI. Internal
        -- users.is_ai is untouched.
        COALESCE(opp.is_ai, false) AND opp.ai_kind IS DISTINCT FROM 'persistent' AS opponent_is_ai,
        CASE
          WHEN opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL THEN NULL
          ELSE opp_ranked.rp
        END AS opponent_rp,
        CASE
          WHEN opp.is_deleted = true OR opp.deleted_at IS NOT NULL OR opp.pending_deletion_at IS NOT NULL THEN NULL
          ELSE opp_ranked.placement_status
        END AS opponent_placement_status,
        -- Finishing place for multi-player modes (auction). NULL for 1v1.
        mp_self.placement AS player_placement,
        -- Count of players (auction = 3). Used to render "1st of N".
        (SELECT COUNT(*)::int FROM match_players mpc WHERE mpc.match_id = m.id) AS player_count,
        -- All other seats (auction shows BOTH opponents), as JSON.
        opps.opponents AS opponents,
        m.game_variant,
        fg.origin AS grid_origin,
        CASE WHEN fg.match_id IS NOT NULL THEN picked.grid_self_wins::int END AS grid_self_wins,
        CASE WHEN fg.match_id IS NOT NULL THEN picked.grid_opp_wins::int END AS grid_opp_wins,
        gs.status AS grid_series_status,
        gs.winner_user_id AS grid_series_winner,
        gs.closed_reason AS grid_closed_reason,
        rk.delta_rp AS rank_delta_rp,
        rk.placement AS rank_placement,
        CASE WHEN m.mode = 'auction' THEN m.state_payload->>'origin' END AS auction_origin,
        CASE WHEN m.mode = 'auction' THEN COALESCE(NULLIF(m.state_payload->>'auctionVersion', '')::int, 1) END AS auction_version,
        ark.forfeited AS auction_forfeited
      FROM picked
      JOIN matches m ON m.id = picked.id
      JOIN match_players mp_self
        ON mp_self.match_id = m.id
       AND mp_self.user_id = ${userId}
      LEFT JOIN LATERAL (
        SELECT mp2.user_id, mp2.goals, mp2.penalty_goals, mp2.total_points
        FROM match_players mp2
        WHERE mp2.match_id = m.id
          AND mp2.user_id <> ${userId}
        ORDER BY mp2.seat ASC
        LIMIT 1
      ) AS mp_opp ON true
      LEFT JOIN ranked_rp_changes rrc
        ON rrc.match_id = m.id
       AND rrc.user_id = mp_self.user_id
      LEFT JOIN users opp ON opp.id = mp_opp.user_id
      LEFT JOIN ranked_profiles opp_ranked ON opp_ranked.user_id = mp_opp.user_id
      -- All other seats with name/avatar/placement (auction has 2 opponents).
      LEFT JOIN LATERAL (
        SELECT json_agg(
          json_build_object(
            'id', ou.id,
            'username', ou.nickname,
            'avatarUrl', ou.avatar_url,
            'avatarCustomization', ou.avatar_customization,
            'isAi', COALESCE(ou.is_ai, false) AND ou.ai_kind IS DISTINCT FROM 'persistent',
            'placement', mpo.placement,
            'totalPoints', mpo.total_points
          ) ORDER BY mpo.placement NULLS LAST, mpo.seat
        ) AS opponents
        FROM match_players mpo
        JOIN users ou ON ou.id = mpo.user_id
        WHERE mpo.match_id = m.id AND mpo.user_id <> ${userId}
      ) opps ON true
      LEFT JOIN football_grid_matches fg ON fg.match_id = m.id
      LEFT JOIN football_grid_series gs ON gs.id = fg.series_id
      -- Tic Tac Toe's rated contest is its series (or the single game).
      LEFT JOIN LATERAL (
        SELECT sum(rc.delta_rp)::int AS delta_rp, bool_or(rc.placement_game_no IS NOT NULL) AS placement
        FROM rating_changes rc
        WHERE rc.source = 'grid' AND rc.match_id = COALESCE(fg.series_id, m.id) AND rc.rated_user_id = ${userId}
      ) rk ON fg.match_id IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT (e->>'forfeited') = 'true' AS forfeited
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.state_payload->'rankings') = 'array' THEN m.state_payload->'rankings' ELSE '[]'::jsonb END) e
        WHERE e->>'userId' = ${userId}::text
        LIMIT 1
      ) ark ON m.mode = 'auction'
      ORDER BY picked.sort_at DESC
    `;
  },

  /**
   * Kick Off's room matches (zone_match) from this player's seat, newest first: the standings, the rated outcome of a
   * queue match and its rank receipt, and the other seat of a 1v1.
   */
  async listRecentRoomMatchesForUser(userId: string, games: readonly string[], limit: number): Promise<RecentRoomMatchRow[]> {
    return sql<RecentRoomMatchRow[]>`
      SELECT
        rm.id::text AS match_id,
        rm.ended_at,
        rm.status,
        rm.origin,
        rm.result->'standings' AS standings,
        ro.outcome AS rated,
        rs.place::int AS seat_place,
        rs.points AS seat_points,
        (SELECT count(*)::int FROM room_seats x WHERE x.match_id = rm.id AND x.admitted) AS seat_count,
        (SELECT count(*)::int FROM room_seats x WHERE x.match_id = rm.id AND x.admitted AND x.place = 1) AS seat_firsts,
        CASE WHEN ${sql.unsafe(HIDDEN_OPP)} THEN NULL ELSE opp.id END AS opponent_id,
        CASE WHEN ${sql.unsafe(HIDDEN_OPP)} THEN 'Deleted Player' ELSE opp.nickname END AS opponent_username,
        CASE WHEN ${sql.unsafe(HIDDEN_OPP)} THEN NULL ELSE opp.avatar_url END AS opponent_avatar_url,
        CASE WHEN ${sql.unsafe(HIDDEN_OPP)} THEN NULL ELSE opp.avatar_customization END AS opponent_avatar_customization,
        COALESCE(opp.is_ai, false) AND opp.ai_kind IS DISTINCT FROM 'persistent' AS opponent_is_ai,
        rk.delta_rp AS rank_delta_rp,
        rk.placement AS rank_placement
      FROM room_seats rs
      JOIN room_matches rm ON rm.id = rs.match_id
      LEFT JOIN rated_outcomes ro ON ro.source = 'room' AND ro.match_id = rm.id
      LEFT JOIN LATERAL (
        SELECT o.user_id FROM room_seats o
        WHERE o.match_id = rm.id AND o.admitted AND o.seat <> rs.seat
        ORDER BY o.seat
        LIMIT 1
      ) other ON true
      LEFT JOIN users opp ON opp.id = other.user_id
      LEFT JOIN LATERAL (
        SELECT sum(rc.delta_rp)::int AS delta_rp, bool_or(rc.placement_game_no IS NOT NULL) AS placement
        FROM rating_changes rc
        WHERE rc.source = 'room' AND rc.match_id = rm.id AND rc.rated_user_id = ${userId}
      ) rk ON ro.match_id IS NOT NULL
      WHERE rs.user_id = ${userId}
        AND rs.admitted
        AND rm.game = ANY(${[...games]}::text[])
        AND rm.ended_at IS NOT NULL
        -- A cancelled room counts only when the rank settled it (a forfeit after the start); a no-contest is no play.
        AND (rm.status = 'completed' OR (rm.status = 'cancelled' AND ro.match_id IS NOT NULL))
      ORDER BY rm.ended_at DESC
      LIMIT ${limit}
    `;
  },

  async getUserModeStats(userId: string): Promise<UserModeMatchStatsRow[]> {
    return sql<UserModeMatchStatsRow[]>`
      SELECT mode, games_played, wins, losses, draws
      FROM user_mode_match_stats
      WHERE user_id = ${userId}
    `;
  },

  /**
   * Ranked W/D/L split around the latest completed season-reset boundary.
   * The pre-aggregated `user_mode_match_stats` table has no date dimension, so we
   * count from `matches` directly. Current matches ended at or after the boundary;
   * previous matches ended before it but not before the previous season's own
   * start, so seasons older than the immediately previous one are excluded.
   * Only ranked, completed, non-dev matches are counted.
   */
  async getRankedStatsSplitAtBoundary(
    userId: string,
    boundaryIso: string,
    previousStartIso: string,
  ): Promise<RankedSplitStatsRow> {
    // A no-winner match is only a real DRAW when both players were present and
    // the result was tied. Abandoned / opponent-never-joined matches also have a
    // NULL winner but only one match_players row, and the RP system scores those
    // as losses — so count them as losses here too (via pc.player_count), not as
    // draws, to keep the profile W/L/D consistent with RP.
    const [row] = await sql<RankedSplitStatsRow[]>`
      SELECT
        COUNT(*) FILTER (WHERE m.ended_at >= ${previousStartIso}::timestamptz AND m.ended_at < ${boundaryIso}::timestamptz AND m.winner_user_id = ${userId})::int AS previous_wins,
        COUNT(*) FILTER (WHERE m.ended_at >= ${previousStartIso}::timestamptz AND m.ended_at < ${boundaryIso}::timestamptz AND ((m.winner_user_id IS NOT NULL AND m.winner_user_id <> ${userId}) OR (m.winner_user_id IS NULL AND pc.player_count < 2)))::int AS previous_losses,
        COUNT(*) FILTER (WHERE m.ended_at >= ${previousStartIso}::timestamptz AND m.ended_at < ${boundaryIso}::timestamptz AND m.winner_user_id IS NULL AND pc.player_count >= 2)::int AS previous_draws,
        COUNT(*) FILTER (WHERE m.ended_at >= ${boundaryIso}::timestamptz AND m.winner_user_id = ${userId})::int AS current_wins,
        COUNT(*) FILTER (WHERE m.ended_at >= ${boundaryIso}::timestamptz AND ((m.winner_user_id IS NOT NULL AND m.winner_user_id <> ${userId}) OR (m.winner_user_id IS NULL AND pc.player_count < 2)))::int AS current_losses,
        COUNT(*) FILTER (WHERE m.ended_at >= ${boundaryIso}::timestamptz AND m.winner_user_id IS NULL AND pc.player_count >= 2)::int AS current_draws
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
      -- Count peers only for this user's already-selected matches. The former
      -- global GROUP BY scanned all match_players rows on every stats request,
      -- so its cost grew with the entire match-history table rather than with
      -- the caller's history. The match_players PK starts with match_id, making
      -- this lateral count a small index-only lookup per selected match.
      JOIN LATERAL (
        SELECT COUNT(*) AS player_count
        FROM match_players peers
        WHERE peers.match_id = m.id
      ) pc ON true
      WHERE mp.user_id = ${userId}
        AND m.mode = 'ranked'
        AND m.status = 'completed'
        AND m.is_dev = false
        AND m.partner_pool IS NULL
        -- Older and undated matches contribute to neither displayed season.
        AND m.ended_at >= LEAST(${previousStartIso}::timestamptz, ${boundaryIso}::timestamptz)
    `;
    return (
      row ?? {
        previous_wins: 0,
        previous_losses: 0,
        previous_draws: 0,
        current_wins: 0,
        current_losses: 0,
        current_draws: 0,
      }
    );
  },

  /**
   * Lightweight query: just W/L/D for the user's last `limit` finished matches.
   * Used by the showdown screen "recent form" chip strip — much cheaper than
   * `listRecentMatchesForUser` since we skip the opponent/score joins.
   */
  async listRecentFormForUser(
    userId: string,
    limit: number,
  ): Promise<Array<{ winner_user_id: string | null; ended_at: string | null }>> {
    return sql<Array<{ winner_user_id: string | null; ended_at: string | null }>>`
      SELECT m.winner_user_id, m.ended_at
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
      WHERE mp.user_id = ${userId}
        AND m.status = 'completed'
        AND m.is_dev = false
        AND m.partner_pool IS NULL
      ORDER BY m.ended_at DESC NULLS LAST, m.started_at DESC
      LIMIT ${limit}
    `;
  },

  /** Fetch the recent-form strips for a group in one round trip. */
  async listRecentFormsForUsers(userIds: string[], limit: number): Promise<RecentFormRow[]> {
    const uniqueUserIds = [...new Set(userIds)];
    if (uniqueUserIds.length === 0) return [];

    return sql<RecentFormRow[]>`
      SELECT user_id, winner_user_id, ended_at
      FROM (
        SELECT
          mp.user_id,
          m.winner_user_id,
          m.ended_at,
          ROW_NUMBER() OVER (
            PARTITION BY mp.user_id
            ORDER BY m.ended_at DESC NULLS LAST, m.started_at DESC
          ) AS form_rank
        FROM match_players mp
        JOIN matches m ON m.id = mp.match_id
        WHERE mp.user_id = ANY(${sql.array(uniqueUserIds)}::uuid[])
          AND m.status = 'completed'
          AND m.is_dev = false
          AND m.partner_pool IS NULL
      ) recent
      WHERE form_rank <= ${limit}
      ORDER BY user_id, form_rank
    `;
  },
};
