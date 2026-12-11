import { flairOrNull, withFlair } from '../badges/badges.flair.js';
import type { BoardFilter } from '../leaderboards/board-filter.js';
import { PLACEMENT_GAMES, tierBands, tierOf } from './rank.formula.js';
import { RANKED_GAMES, rankedGamesOn } from './rank.games.js';
import { usersRepo } from '../users/users.repo.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { isRoomGame } from '../room/room.types.js';
import { sql } from '../../db/index.js';
import { rankLayerReady } from './rank.db.js';
import { rankRepo } from './rank.repo.js';
import type { GameRatingRow, RatedSource } from './rank.types.js';

export interface RankResult {
  source: RatedSource;
  matchId: string;
  game: string;
  state: 'pending' | 'no_contest' | 'settled' | 'unrated';
  cause?: string;
  result?: 'win' | 'loss' | 'draw';
  forfeit?: boolean;
  placement?: { played: number; needed: number };
  placed?: boolean;
  rp?: number;
  deltaRp?: number;
  tier?: string;
  previousTier?: string;
  coins?: number;
  coinsNote?: 'daily_limit' | 'participation' | 'forfeit' | 'held' | 'voided' | 'refused';
  /** With `coinsNote: 'held'`: the coins waiting for a check. */
  pendingCoins?: number;
  provisional?: boolean;
  guestCoins?: number;
  bands?: Array<{ tier: string; minRp: number }>;
}

export const rankService = {
  /** The release state the web reads: the open season and the games whose ranked queue admits matches now. */
  async state(): Promise<{ season: { number: number } | null; games: string[]; placementGames: number }> {
    const season = await rankRepo.openSeason();
    // A game is listed only while it would really admit a match: its ranked switch, and (a room game) its kill switch.
    const games = season ? rankedGamesOn().filter((key) => !isRoomGame(key) || isRoomGameEnabled(key)) : [];
    return { season: season ? { number: season.number } : null, games, placementGames: PLACEMENT_GAMES };
  },

  /**
   * One player's own result of a rated match. Only for a seat of that match; what it says about the opponent is
   * nothing (no kind, no strength). `pending` until the settlement's receipt exists; `no_contest` is final.
   */
  async resultFor(userId: string, source: RatedSource, matchId: string): Promise<RankResult> {
    const admission = await rankRepo.admission(undefined, source, matchId);
    const base = { source, matchId, game: admission?.game_key ?? '' };
    // A seat of the match, or the account that claimed the guest who sat in it.
    const mine = admission ? await rankRepo.ownedSeats(undefined, userId) : [];
    if (!admission || !admission.seats.some((s) => mine.includes(s.userId) && s.kind !== 'bot')) return { ...base, state: 'unrated' };
    const outcome = await rankRepo.outcomeState(source, matchId);
    if (!outcome) return { ...base, state: 'pending' };
    if (outcome.outcome.kind === 'no_contest') return { ...base, state: 'no_contest', cause: outcome.outcome.cause };
    const change = outcome.settled ? await rankRepo.change(undefined, source, matchId, userId) : null;
    if (!outcome.settled) return { ...base, state: 'pending' };
    // Settled without this seat's receipt: the result moved nothing (an invalid pairing): final, like a no contest.
    if (!change) return { ...base, state: 'no_contest', cause: 'invalid' };
    // The seat of a guest whose rank lives on an account now: the result only (the account's rank is not this session's to see).
    if (change.rated_user_id !== userId && change.seat_user_id === userId) return { ...base, state: 'settled', result: change.result, forfeit: change.forfeit, coins: 0 };
    const placed = change.placement_game_no === null || change.placement_game_no >= PLACEMENT_GAMES;
    const wasPlaced = change.placement_game_no === null;
    return {
      ...base, state: 'settled', result: change.result, forfeit: change.forfeit, placed,
      ...(change.placement_game_no !== null ? { placement: { played: change.placement_game_no, needed: PLACEMENT_GAMES } } : {}),
      // RP and tier are shown once placed (the last placement game reveals them).
      ...(placed ? { rp: change.new_rp, tier: tierOf(change.game_key, change.new_rp), bands: tierBands(change.game_key) } : {}),
      ...(wasPlaced ? { deltaRp: change.delta_rp, previousTier: tierOf(change.game_key, change.old_rp) } : {}),
      coins: change.coins,
      // Why no coins when there are none: the day's limit (rank still counts), too little of the match played, a walk-out.
      ...(change.coins === 0 && change.held_coins === 0 && change.coin_rule && change.coin_rule !== 'paid' ? { coinsNote: change.coin_rule } : {}),
      ...(change.coin_rule === 'held' ? { pendingCoins: change.pending_coins ?? 0 } : {}),
      provisional: change.subject_kind === 'guest' && change.rated_user_id === userId,
      // What signing up would pay this guest (everything held so far, capped).
      ...(change.subject_kind === 'guest' && change.rated_user_id === userId ? { guestCoins: await rankRepo.heldCoins(undefined, userId) } : {}),
    };
  },

  /**
   * What a guest session would bring to an account at sign-up, for the sign-up screen ("Add your guest progress: Bench ·
   * 581 RP · +300 coins"): its provisional rank per game and the coins held for it. Null when there is nothing (no rank
   * layer, no season, no rated match, or the record was claimed already).
   */
  async guestProgress(guestSessionId: string) {
    if (!(await rankLayerReady())) return null;
    const guestUserId = await rankRepo.guestUserOf(guestSessionId);
    const season = guestUserId ? await rankRepo.openSeason() : null;
    if (!guestUserId || !season || (await rankRepo.claimState(undefined, guestUserId))) return null;
    const rows = await rankRepo.ratingsOf(guestUserId, season.id);
    const coins = await rankRepo.heldCoins(undefined, guestUserId);
    const games = rows.filter((r) => r.subject_kind === 'guest' && RANKED_GAMES[r.game_key]).map((r) => {
      const placed = r.placement_played >= PLACEMENT_GAMES;
      return { game: r.game_key, placed, placement: { played: Math.min(r.placement_played, PLACEMENT_GAMES), needed: PLACEMENT_GAMES }, ...(placed ? { rp: r.rp, tier: tierOf(r.game_key, r.rp) } : {}) };
    }).sort((a, b) => Number(b.placed) - Number(a.placed) || (b.rp ?? 0) - (a.rp ?? 0) || b.placement.played - a.placement.played);
    if (games.length > 0 || coins > 0) return { games, coins };
    // A rated match still running or still to be settled: the sign-up would take it, so the screen must offer the way out.
    return (await sql.begin((tx) => rankRepo.hasGuestRecord(tx, guestUserId))) ? { games, coins } : null;
  },

  /** "Not mine — skip" at a sign-up: this browser's guest record is closed and can never be added to an account. */
  async declineGuestProgress(guestSessionId: string): Promise<void> {
    if (!(await rankLayerReady())) return;
    const guestUserId = await rankRepo.guestUserOf(guestSessionId);
    if (guestUserId) await rankRepo.declineGuest(guestUserId);
  },

  /** A game's table for the open season (empty while no season is open). */
  async board(gameKey: string, filter: BoardFilter, limit: number, offset: number) {
    const season = RANKED_GAMES[gameKey] ? await rankRepo.openSeason() : null;
    if (!season) return { entries: [], bands: tierBands(gameKey), season: null };
    const rows = await rankRepo.board(gameKey, season.id, filter, limit, offset);
    return {
      season: season.number,
      bands: tierBands(gameKey),
      entries: await withFlair(rows.map((r) => ({
        userId: r.user_id, username: r.nickname ?? 'Player', avatarUrl: r.avatar_url, avatarCustomization: r.avatar_customization ?? null, country: r.country,
        rp: r.rp, tier: tierOf(gameKey, r.rp), rank: r.rank, games: r.games, wins: r.wins, trend: 'same' as const, trendValue: 0,
      }))),
    };
  },

  /** The caller's own row on a game's board (the shape the other boards' "/me" answers); null when not on it. */
  async boardMe(userId: string, gameKey: string, filter: BoardFilter) {
    const season = RANKED_GAMES[gameKey] ? await rankRepo.openSeason() : null;
    if (!season) return null;
    const rating = await rankRepo.rating(undefined, userId, gameKey, season.id);
    if (!rating || rating.subject_kind !== 'user' || rating.placement_played < PLACEMENT_GAMES) return null;
    const position = await rankRepo.position(gameKey, season.id, userId, filter);
    if (!position) return null;
    const user = await usersRepo.getById(userId);
    return {
      userId, username: user?.nickname ?? 'Player', avatarUrl: user?.avatar_url ?? null, avatarCustomization: user?.avatar_customization ?? null, country: user?.country ?? null,
      rp: rating.rp, tier: tierOf(gameKey, rating.rp), rank: position.rank, total: position.total, trend: 'same' as const, trendValue: 0, nextTarget: null,
      flair: await flairOrNull(userId),
    };
  },

  /** The caller's own standing in a game: placement progress, or RP, tier and place once placed. */
  async me(userId: string, gameKey: string) {
    const season = RANKED_GAMES[gameKey] ? await rankRepo.openSeason() : null;
    if (!season) return null;
    const rating = await rankRepo.rating(undefined, userId, gameKey, season.id);
    const placed = Boolean(rating && rating.placement_played >= PLACEMENT_GAMES);
    // `userId`: whose standing this is, so a client can drop an answer read for a previous account.
    return { ...gameStanding(gameKey, season.number, rating, placed ? await rankRepo.position(gameKey, season.id, userId) : null), userId };
  },
};

export type GameStanding = ReturnType<typeof gameStanding>;

/** One player's standing in one game and season (the `/me` shape; no rating row: nothing played yet). */
export function gameStanding(gameKey: string, seasonNumber: number, rating: GameRatingRow | null, position: { rank: number; total: number } | null) {
  const bands = tierBands(gameKey);
  if (!rating) return { game: gameKey, season: seasonNumber, placed: false, placement: { played: 0, needed: PLACEMENT_GAMES }, games: 0, wins: 0, draws: 0, losses: 0, bands };
  const placed = rating.placement_played >= PLACEMENT_GAMES;
  return {
    game: gameKey, season: seasonNumber, placed, placement: { played: Math.min(rating.placement_played, PLACEMENT_GAMES), needed: PLACEMENT_GAMES },
    ...(placed ? { rp: rating.rp, tier: tierOf(gameKey, rating.rp), peakRp: rating.peak_rp, rank: position?.rank ?? null, total: position?.total ?? null } : {}),
    games: rating.games, wins: rating.wins, draws: rating.draws, losses: rating.losses, bands,
  };
}
