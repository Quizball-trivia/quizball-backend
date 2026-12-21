import { statsRepo, type RecentMatchRow, type RecentRoomMatchRow } from './stats.repo.js';
import { auctionPointsEarned } from '../auction/auction.points.js';
import { roomRow } from '../play/play.history.rules.js';
import { BadRequestError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { parseStoredAvatarCustomization, type AvatarCustomization } from '../users/avatar-customization.js';
import { tierFromRp } from '../ranked/ranked.service.js';
import { rankedRepo } from '../ranked/ranked.repo.js';
import type { RankedTier } from '../ranked/ranked.types.js';

export interface HeadToHeadSummary {
  userAId: string;
  userBId: string;
  winsA: number;
  winsB: number;
  draws: number;
  total: number;
  lastPlayedAt: string | null;
}

const VALID_WINNER_DECISION_METHODS = ['goals', 'penalty_goals', 'total_points', 'total_points_fallback', 'forfeit', 'draw'] as const;
export type WinnerDecisionMethod = (typeof VALID_WINNER_DECISION_METHODS)[number];

export interface RecentMatchOpponentSummary {
  id: string | null;
  username: string;
  avatarUrl: string | null;
  avatarCustomization: AvatarCustomization | null;
  isAi: boolean;
  /** Finishing place in a multi-player (auction) match. null for 1v1. */
  placement: number | null;
}

export interface RecentMatchSummary {
  matchId: string;
  /** The game, by the web's card slug. */
  game: RecentMatchGame;
  mode: 'friendly' | 'ranked' | 'auction';
  competition: 'friendly' | 'placement' | 'ranked' | 'auction';
  status: 'completed' | 'abandoned';
  result: 'win' | 'loss' | 'draw';
  endedAt: string | null;
  playerScore: number;
  opponentScore: number;
  playerGoals: number;
  playerPenaltyGoals: number;
  opponentGoals: number;
  opponentPenaltyGoals: number;
  winnerDecisionMethod: WinnerDecisionMethod | null;
  cancelledNoContest: boolean;
  rpDelta: number | null;
  /** Auction: the Auction Points the match paid (queue only). */
  apDelta: number | null;
  /** Auction: your finishing place (1 = won). null for 1v1 modes. */
  placement: number | null;
  /** Total players in the match (auction = 3). Used for "1st of N". */
  playerCount: number;
  /** Auction: all other players you faced (2 opponents). Empty for 1v1. */
  opponents: RecentMatchOpponentSummary[];
  opponent: {
    id: string | null;
    username: string;
    avatarUrl: string | null;
    avatarCustomization: AvatarCustomization | null;
    isAi: boolean;
    /** Opponent's ranked tier. null when the opponent is AI, unplaced, deleted,
     *  or has no ranked profile yet. */
    tier: RankedTier | null;
  };
}

export interface ModeStatsSummary {
  gamesPlayed: number;
  wins: number;
  losses: number;
  draws: number;
  winRate: number;
}

export interface RankedSeasonSplit {
  current: ModeStatsSummary;
  previous: ModeStatsSummary;
  currentSeasonNumber: number;
  previousSeasonNumber: number | null;
}

export interface UserStatsSummary {
  overall: ModeStatsSummary;
  ranked: ModeStatsSummary;
  friendly: ModeStatsSummary;
  rankedSeasons: RankedSeasonSplit;
}

interface SeasonBoundary {
  boundaryIso: string;
  /** Start of the previous season — the penultimate reset's completion, or the
   *  epoch when only one season has completed. Bounds the previous bucket from
   *  below so it never absorbs seasons older than the immediately previous one. */
  previousStartIso: string;
  currentSeasonNumber: number;
  previousSeasonNumber: number | null;
}

const EPOCH_ISO = '1970-01-01T00:00:00Z';
const SEASON_BOUNDARY_CACHE_TTL_MS = 5 * 60 * 1000;
const FRESH_SEASON_BOUNDARY: SeasonBoundary = {
  boundaryIso: EPOCH_ISO,
  previousStartIso: EPOCH_ISO,
  currentSeasonNumber: 1,
  previousSeasonNumber: null,
};

let seasonBoundaryCache: { value: SeasonBoundary; expiresAt: number } | null = null;
let seasonBoundaryLoad: Promise<SeasonBoundary> | null = null;

async function getSeasonBoundary(): Promise<SeasonBoundary> {
  const now = Date.now();
  if (seasonBoundaryCache && seasonBoundaryCache.expiresAt > now) {
    return seasonBoundaryCache.value;
  }

  seasonBoundaryLoad ??= rankedRepo.listRecentCompletedSeasonResets().then((resets) => {
    const [latest, penultimate] = resets;
    const value = latest
      ? {
          boundaryIso: latest.completedAt,
          previousStartIso: penultimate?.completedAt ?? EPOCH_ISO,
          currentSeasonNumber: latest.seasonNumber + 1,
          previousSeasonNumber: latest.seasonNumber,
        }
      : FRESH_SEASON_BOUNDARY;
    seasonBoundaryCache = {
      value,
      expiresAt: Date.now() + SEASON_BOUNDARY_CACHE_TTL_MS,
    };
    return value;
  });

  try {
    return await seasonBoundaryLoad;
  } finally {
    seasonBoundaryLoad = null;
  }
}

export function _resetSeasonBoundaryCacheForTests(): void {
  seasonBoundaryCache = null;
  seasonBoundaryLoad = null;
}

function toWinRate(wins: number, gamesPlayed: number): number {
  if (gamesPlayed <= 0) return 0;
  return Number(((wins / gamesPlayed) * 100).toFixed(2));
}

function emptyModeStats(): ModeStatsSummary {
  return {
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    winRate: 0,
  };
}

export type RecentMatchGame = 'match' | 'mini-football-grid' | 'auction';

/** Kick Off is played in these room games (Season 3); its older matches are in the matches table. */
const KICK_OFF_ROOMS = ['zone_match'] as const;
/** A Tic Tac Toe series closed without a contest (nobody played it out). */
const GRID_NO_CONTEST = new Set(['loading_no_show', 'simultaneous_disconnect', 'administrative_cancel']);
const GRID_FORFEIT = new Set(['forfeit', 'no_action_timeouts', 'disconnect_timeout']);

function decisionMethod(row: RecentMatchRow): WinnerDecisionMethod | null {
  const raw = row.winner_decision_method;
  if (!raw) return null;
  if ((VALID_WINNER_DECISION_METHODS as readonly string[]).includes(raw)) return raw as WinnerDecisionMethod;
  logger.warn({ matchId: row.match_id, value: raw }, 'Unexpected winner_decision_method');
  return null;
}

function legacyOpponent(row: Pick<RecentMatchRow, 'opponent_id' | 'opponent_username' | 'opponent_avatar_url' | 'opponent_avatar_customization' | 'opponent_is_ai'> & Partial<Pick<RecentMatchRow, 'opponent_placement_status' | 'opponent_rp'>>): RecentMatchSummary['opponent'] {
  return {
    id: row.opponent_id,
    username: row.opponent_username ?? 'Opponent',
    avatarUrl: row.opponent_avatar_url,
    avatarCustomization: parseStoredAvatarCustomization(row.opponent_avatar_customization),
    isAi: row.opponent_is_ai ?? false,
    // Only show a tier for placed opponents — unplaced/ephemeral-AI/deleted/
    // no-profile map to null so the client renders a neutral frame instead
    // of a wrong one. opponent_is_ai is already public-masked (persistent
    // bots read false), so a placed persistent bot shows its real tier.
    tier:
      !row.opponent_is_ai
      && row.opponent_placement_status === 'placed'
      && row.opponent_rp != null
        ? tierFromRp(row.opponent_rp)
        : null,
  };
}

/** A row of the matches table: Quiz Match (Kick Off before Season 3), a Tic Tac Toe series, or an Auction. */
export function legacyRecentMatch(row: RecentMatchRow, userId: string): RecentMatchSummary {
  const game: RecentMatchGame = row.mode === 'auction' ? 'auction' : row.game_variant === 'football_grid' ? 'mini-football-grid' : 'match';
  const opponents: RecentMatchOpponentSummary[] = (row.opponents ?? []).map((o) => ({
    id: o.id,
    username: o.username ?? 'Player',
    avatarUrl: o.avatarUrl,
    avatarCustomization: parseStoredAvatarCustomization(o.avatarCustomization),
    isAi: o.isAi ?? false,
    placement: o.placement,
  }));
  const base = {
    matchId: row.match_id,
    game,
    status: row.status,
    endedAt: row.ended_at,
    playerScore: row.player_score,
    opponentScore: row.opponent_score,
    playerGoals: row.player_goals,
    playerPenaltyGoals: row.player_penalty_goals,
    opponentGoals: row.opponent_goals,
    opponentPenaltyGoals: row.opponent_penalty_goals,
    winnerDecisionMethod: decisionMethod(row),
    cancelledNoContest: row.cancelled_no_contest === true,
    rpDelta: null,
    apDelta: null,
    placement: row.player_placement,
    playerCount: row.player_count,
    opponents,
    opponent: legacyOpponent(row),
  };

  if (game === 'auction') {
    return {
      ...base,
      mode: 'auction',
      competition: 'auction',
      // Auction has no single winner for the viewer: the place decides (1 = win).
      result: row.player_placement === 1 ? 'win' : 'loss',
      apDelta: auctionPointsEarned({
        version: row.auction_version === 2 ? 2 : 1,
        // Older Auction matches stored no origin; most were the queue's.
        origin: row.auction_origin ?? 'queue',
        placement: row.player_placement,
        forfeited: row.auction_forfeited === true,
      }),
    };
  }

  if (game === 'mini-football-grid') {
    const mine = row.grid_self_wins ?? 0;
    const theirs = row.grid_opp_wins ?? 0;
    const closed = row.grid_series_status === 'closed';
    const reason = row.grid_closed_reason ?? '';
    const noContest = closed && GRID_NO_CONTEST.has(reason) && mine === 0 && theirs === 0;
    const winner = closed && !GRID_NO_CONTEST.has(reason) ? row.grid_series_winner : undefined;
    const result: RecentMatchSummary['result'] = winner !== undefined
      ? winner === null ? 'draw' : winner === userId ? 'win' : 'loss'
      : mine > theirs ? 'win' : mine < theirs ? 'loss' : 'draw';
    const ranked = row.grid_origin === 'random';
    return {
      ...base,
      mode: ranked ? 'ranked' : 'friendly',
      competition: ranked ? (row.rank_placement ? 'placement' : 'ranked') : 'friendly',
      status: noContest ? 'abandoned' : base.status,
      result,
      // The series tally (games won each), shown as the score.
      playerScore: mine,
      opponentScore: theirs,
      playerGoals: mine,
      playerPenaltyGoals: 0,
      opponentGoals: theirs,
      opponentPenaltyGoals: 0,
      winnerDecisionMethod: GRID_FORFEIT.has(reason) ? 'forfeit' : 'goals',
      cancelledNoContest: noContest,
      rpDelta: ranked ? row.rank_delta_rp : null,
      placement: null,
    };
  }

  const competition: RecentMatchSummary['competition'] = row.mode === 'friendly' ? 'friendly' : row.ranked_is_placement ? 'placement' : 'ranked';
  return {
    ...base,
    mode: row.mode,
    competition,
    result: row.winner_user_id === null ? 'draw' : row.winner_user_id === userId ? 'win' : 'loss',
    rpDelta: row.mode === 'ranked' ? row.ranked_delta_rp : null,
  };
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^-?[0-9]+$/.test(v) ? Number(v) : null);

/** A Kick Off room match from the player's seat, or null when it was no contest. */
export function roomRecentMatch(row: RecentRoomMatchRow, userId: string): RecentMatchSummary | null {
  const play = roomRow({
    id: row.match_id,
    mode: row.origin === 'queue' ? 'online' : 'friends',
    at: row.ended_at,
    status: row.status,
    standings: row.standings,
    rated: row.rated,
    seatPlace: row.seat_place,
    seatPoints: row.seat_points,
    seatCount: row.seat_count,
    seatFirsts: row.seat_firsts,
    quit: null,
  }, userId, { penalties: true });
  if (!play || play.outcome === null) return null;

  const own = userId.toLowerCase();
  const standings = Array.isArray(row.standings) ? (row.standings as Array<Record<string, unknown>>) : [];
  const isMe = (v: unknown) => typeof v === 'string' && v.toLowerCase() === own;
  const mine = standings.find((s) => isMe(s.userId));
  const theirs = standings.find((s) => s !== mine);
  const sides = (row.rated as { sides?: Array<{ userId?: string; points?: unknown; forfeit?: boolean }> } | null)?.sides ?? [];
  const otherSide = sides.find((s) => !isMe(s.userId));
  const goals = int(mine?.points) ?? int(sides.find((s) => isMe(s.userId))?.points) ?? row.seat_points ?? 0;
  const otherGoals = int(theirs?.points) ?? int(otherSide?.points) ?? 0;
  const pens = int(mine?.roundWins) ?? 0;
  const otherPens = int(theirs?.roundWins) ?? 0;
  const rated = row.rated !== null && row.rated !== undefined;
  const forfeit = play.walkedOut || otherSide?.forfeit === true;
  const endedAt = row.ended_at instanceof Date ? row.ended_at.toISOString() : String(row.ended_at);

  return {
    matchId: row.match_id,
    game: 'match',
    mode: rated ? 'ranked' : 'friendly',
    competition: rated ? (row.rank_placement ? 'placement' : 'ranked') : 'friendly',
    status: 'completed',
    result: play.outcome,
    endedAt,
    playerScore: Math.max(0, goals + pens),
    opponentScore: Math.max(0, otherGoals + otherPens),
    playerGoals: Math.max(0, goals),
    playerPenaltyGoals: Math.max(0, pens),
    opponentGoals: Math.max(0, otherGoals),
    opponentPenaltyGoals: Math.max(0, otherPens),
    winnerDecisionMethod: forfeit ? 'forfeit' : pens > 0 || otherPens > 0 ? 'penalty_goals' : 'goals',
    cancelledNoContest: false,
    rpDelta: rated ? row.rank_delta_rp : null,
    apDelta: null,
    placement: null,
    playerCount: Math.max(2, play.seats),
    opponents: [],
    opponent: legacyOpponent(row),
  };
}

export const statsService = {
  async getHeadToHead(userAId: string, userBId: string): Promise<HeadToHeadSummary> {
    if (userAId === userBId) {
      throw new BadRequestError('userA and userB must be different');
    }

    const row = await statsRepo.getHeadToHead(userAId, userBId);
    return {
      userAId,
      userBId,
      winsA: row.wins_a,
      winsB: row.wins_b,
      draws: row.draws,
      total: row.total,
      lastPlayedAt: row.last_played_at,
    };
  },

  async getRecentMatchesForUser(userId: string, limit: number): Promise<RecentMatchSummary[]> {
    const [rows, rooms] = await Promise.all([
      statsRepo.listRecentMatchesForUser(userId, limit),
      statsRepo.listRecentRoomMatchesForUser(userId, KICK_OFF_ROOMS, limit),
    ]);
    const legacy = rows.map((row) => legacyRecentMatch(row, userId));
    const roomItems = rooms.flatMap((row) => {
      const item = roomRecentMatch(row, userId);
      return item ? [item] : [];
    });
    return [...legacy, ...roomItems]
      .sort((a, b) => Date.parse(b.endedAt ?? '') - Date.parse(a.endedAt ?? '') || 0)
      .slice(0, limit);
  },

  async getUserStatsSummary(userId: string): Promise<UserStatsSummary> {
    const seasonBoundary = await getSeasonBoundary();
    const [rows, split] = await Promise.all([
      statsRepo.getUserModeStats(userId),
      statsRepo.getRankedStatsSplitAtBoundary(
        userId,
        seasonBoundary.boundaryIso,
        seasonBoundary.previousStartIso,
      ),
    ]);

    const ranked = emptyModeStats();
    const friendly = emptyModeStats();
    const overall = emptyModeStats();

    for (const row of rows) {
      // Auction contributes to lifetime totals but has its own competition.
      overall.gamesPlayed += row.games_played;
      overall.wins += row.wins;
      overall.losses += row.losses;
      overall.draws += row.draws;
      if (row.mode === 'auction') continue;
      const target = row.mode === 'ranked' ? ranked : friendly;
      target.gamesPlayed = row.games_played;
      target.wins = row.wins;
      target.losses = row.losses;
      target.draws = row.draws;
      target.winRate = toWinRate(row.wins, row.games_played);
    }
    overall.winRate = toWinRate(overall.wins, overall.gamesPlayed);

    const currentGames = split.current_wins + split.current_losses + split.current_draws;
    const previousGames = split.previous_wins + split.previous_losses + split.previous_draws;

    return {
      overall,
      ranked,
      friendly,
      rankedSeasons: {
        current: {
          gamesPlayed: currentGames,
          wins: split.current_wins,
          losses: split.current_losses,
          draws: split.current_draws,
          winRate: toWinRate(split.current_wins, currentGames),
        },
        previous: {
          gamesPlayed: previousGames,
          wins: split.previous_wins,
          losses: split.previous_losses,
          draws: split.previous_draws,
          winRate: toWinRate(split.previous_wins, previousGames),
        },
        currentSeasonNumber: seasonBoundary.currentSeasonNumber,
        previousSeasonNumber: seasonBoundary.previousSeasonNumber,
      },
    };
  },

  /**
   * Returns the user's last `limit` completed match results as 'W' | 'L' | 'D'
   * letters, most recent first. Used by the showdown screen.
   */
  async getRecentFormForUser(userId: string, limit: number): Promise<Array<'W' | 'L' | 'D'>> {
    const rows = await statsRepo.listRecentFormForUser(userId, limit);
    return rows.map((row) =>
      row.winner_user_id === null ? 'D' : row.winner_user_id === userId ? 'W' : 'L',
    );
  },

  async getRecentFormsForUsers(
    userIds: string[],
    limit: number,
  ): Promise<Map<string, Array<'W' | 'L' | 'D'>>> {
    const uniqueUserIds = [...new Set(userIds)];
    const forms = new Map<string, Array<'W' | 'L' | 'D'>>(
      uniqueUserIds.map((userId) => [userId, []]),
    );
    const rows = await statsRepo.listRecentFormsForUsers(uniqueUserIds, limit);
    for (const row of rows) {
      forms.get(row.user_id)?.push(
        row.winner_user_id === null ? 'D' : row.winner_user_id === row.user_id ? 'W' : 'L',
      );
    }
    return forms;
  },
};
