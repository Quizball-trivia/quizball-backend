import { flairOrNull, withFlair } from '../badges/badges.flair.js';
import { karmaService } from '../karma/karma.service.js';
import type { BoardFilter } from '../leaderboards/board-filter.js';
import { drawStake, PLACEMENT_GAMES, shownStakes, tierBands, tierOf } from './rank.formula.js';
import { RANKED_GAMES, rankedGamesOn } from './rank.games.js';
import { usersRepo } from '../users/users.repo.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { isRoomGame } from '../room/room.types.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { placementProgress } from './rank.admission.js';
import { rankLayerReady } from './rank.db.js';
import { rankRepo } from './rank.repo.js';
import type { AdmittedSeat, GameRatingRow, RatedSource } from './rank.types.js';

/** What a rated match is worth to the asker, for the versus screen: pinned when the table formed, applied as shown. */
export interface RankStakes {
  source: RatedSource;
  matchId: string;
  game: string;
  /** `unrated`: nothing is at stake for the asker. */
  state: 'rated' | 'unrated';
  /** Placement games behind them, while in placement: their Elo stays hidden until it ends, what a match moves it by is shown. */
  placement?: { played: number; needed: number; waiting?: number };
  elo?: number;
  tier?: string;
  /** One value per finishing place (first .. last). */
  stakes?: number[];
  /** A table of two: what a draw is worth. */
  draw?: number;
  /** Meeting the same player again and again: the match is worth half. */
  half?: boolean;
  /** The others' standing, by seat (none while they are in placement). */
  rivals: Array<{ userId: string; elo?: number; tier?: string }>;
}

export interface RankResult {
  source: RatedSource;
  matchId: string;
  game: string;
  state: 'pending' | 'no_contest' | 'settled' | 'unrated';
  cause?: string;
  result?: 'win' | 'loss' | 'draw';
  forfeit?: boolean;
  /** Finishing place, at a table of more than two. */
  place?: number;
  placement?: { played: number; needed: number; waiting?: number };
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
  /** What this match did to the player's karma (absent: karma is off, or nobody's moved here). */
  karma?: { delta: number; score: number };
  bands?: Array<{ tier: string; minRp: number }>;
  /** Everybody's change at a table of more than two (Auction), best place first. */
  table?: Array<{ userId: string; place: number; deltaRp: number; rp?: number; tier?: string }>;
}

/**
 * A placement receipt as it stands when read: the games settled by now and the player's other placement games still
 * being played or waiting for their result (one left early plays on), in one snapshot. "N more matches" is never said
 * to someone who only has to wait; once every placement result is in, the receipt says placed, with the rank now.
 */
async function placementNow(ownerId: string, change: { game_key: string; season_id: number }, matchId: string) {
  const ids = await rankRepo.ownedSeats(undefined, ownerId);
  const now = await placementProgress(sql as unknown as TransactionSql, ids, change.game_key, change.season_id, matchId);
  if (now.settled >= PLACEMENT_GAMES && now.rp !== null) return { placed: true as const, rp: now.rp, placement: { played: PLACEMENT_GAMES, needed: PLACEMENT_GAMES } };
  return { placed: false as const, placement: { played: Math.min(PLACEMENT_GAMES, now.settled + now.open), needed: PLACEMENT_GAMES, ...(now.open > 0 ? { waiting: now.open } : {}) } };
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
   * The rank badge of each seat in a ranked game ({} while their Elo is hidden). Null: the game has no rank of its own
   * right now, and the caller shows what it showed before.
   */
  async badges(gameKey: string, userIds: readonly string[]): Promise<Map<string, { rp?: number; tier?: string }> | null> {
    if (!rankedGamesOn().includes(gameKey) || !(await rankLayerReady())) return null;
    const season = await rankRepo.openSeason();
    if (!season) return null;
    const shown = await rankRepo.shownElo(gameKey, season.id, userIds);
    return new Map([...shown].map(([id, elo]) => [id, elo === null ? {} : { rp: elo, tier: tierOf(gameKey, elo) }]));
  },

  /** See RankStakes. Only for a seat of that match; about the others it says what their rank badge would. */
  async stakesFor(userId: string, source: RatedSource, matchId: string): Promise<RankStakes> {
    const none = { source, matchId, game: '', state: 'unrated' as const, rivals: [] };
    if (!(await rankLayerReady())) return none;
    const table = await rankRepo.pinnedTable(source, matchId);
    const me = table?.seats.find((s) => s.userId === userId && s.kind !== 'bot');
    if (!table || !me) return none;
    const { game_key: game } = table;
    // A computer player too: its Elo shows once its placement games are played, as anybody's.
    const placing = (s: AdmittedSeat) => (s.placementSettled ?? s.placementPlayed ?? PLACEMENT_GAMES) < PLACEMENT_GAMES;
    // A per-match computer seat has no rating behind it: no tier, like a newcomer.
    const standing = (s: AdmittedSeat) => (placing(s) || s.ephemeral || (s.unrated && s.kind !== 'bot') ? {} : { elo: Math.round(s.mmr), tier: tierOf(game, Math.round(s.mmr)) });
    const rivals = table.seats.filter((s) => s !== me).map((s) => ({ userId: s.userId, ...standing(s) }));
    if (me.unrated || !me.stakes) return { source, matchId, game, state: 'unrated', rivals };
    const shared = { source, matchId, game, state: 'rated' as const, rivals, ...((me.repeat ?? 1) < 1 ? { half: true } : {}) };
    // What the match can win or cost is always shown before it, placement games included (the owner's rule).
    const priced = { stakes: shownStakes(me.stakes, me.mmr), ...(me.stakes.length === 2 && !RANKED_GAMES[game]?.noDraws ? { draw: drawStake(me.stakes, me.mmr) } : {}) };
    if (placing(me)) return { ...shared, placement: { played: Math.min(me.placementPlayed ?? 0, PLACEMENT_GAMES), needed: PLACEMENT_GAMES }, ...priced };
    return { ...shared, ...standing(me), ...priced };
  },

  /**
   * One player's own result of a rated match. Only for a seat of that match; what it says about the opponent is
   * nothing (no kind, no strength). `pending` until the settlement's receipt exists; `no_contest` is final.
   */
  async resultFor(userId: string, source: RatedSource, askedId: string): Promise<RankResult> {
    const matchId = source === 'grid' ? await rankRepo.gridContest(askedId) : askedId;
    const admission = await rankRepo.admission(undefined, source, matchId);
    // Answered under the id asked about: a Tic Tac Toe series is rated as one contest, its screens know their board's match.
    const base = { source, matchId: askedId, game: admission?.game_key ?? '' };
    // A seat of the match, or the account that claimed the guest who sat in it.
    const mine = admission ? await rankRepo.ownedSeats(undefined, userId) : [];
    const seats = admission?.seats.filter((s) => mine.includes(s.userId) && s.kind !== 'bot') ?? [];
    // A seat sat unrated (a guest whose account already closed): the match never counted for it.
    if (seats.length === 0 || seats.every((s) => s.unrated)) return { ...base, state: 'unrated' };
    const outcome = await rankRepo.outcomeState(source, matchId);
    if (!outcome) return { ...base, state: 'pending' };
    if (outcome.outcome.kind === 'no_contest') return { ...base, state: 'no_contest', cause: outcome.outcome.cause };
    const change = outcome.settled ? await rankRepo.change(undefined, source, matchId, userId) : null;
    if (!outcome.settled) return { ...base, state: 'pending' };
    // Settled without this seat's receipt: the result moved nothing (an invalid pairing): final, like a no contest.
    if (!change) return { ...base, state: 'no_contest', cause: 'invalid' };
    // The seat of a guest whose rank lives on an account now: the result only (the account's rank is not this session's to see).
    // (A receipt from before the claim names the guest still; the claim row says where the rank went.)
    const claimedAway = change.seat_user_id === userId && (change.rated_user_id !== userId || (change.subject_kind === 'guest' && (await rankRepo.claimedBy(undefined, userId)) !== null));
    if (claimedAway) return { ...base, state: 'settled', result: change.result, forfeit: change.forfeit, coins: 0 };
    const receiptPlaced = change.placement_game_no === null || change.placement_game_no >= PLACEMENT_GAMES;
    const wasPlaced = change.placement_game_no === null;
    // Read for the reader's own rank (a claimed guest's receipt: the account's, where that rank lives now). Unreadable:
    // still being worked out, never a guessed count.
    const live = receiptPlaced ? null : await placementNow(userId, change, matchId).catch(() => undefined);
    if (live === undefined) return { ...base, state: 'pending' };
    const karma = await karmaService.changeIn(userId, source, matchId).catch(() => null);
    const placed = receiptPlaced || live?.placed === true;
    // A table of more than two (Auction): what it did to everybody, as each of them reads it. A computer player's receipt
    // is like anybody's; a rank still hidden behind placement games stays hidden, only the change is told.
    const table = change.place ? (await rankRepo.tableChanges(source, matchId).catch(() => [])).map((row) => {
      const shown = row.placement_game_no === null || row.placement_game_no >= PLACEMENT_GAMES;
      return { userId: row.seat_user_id, place: row.place ?? 0, deltaRp: row.delta_rp, ...(shown ? { rp: row.new_rp, tier: tierOf(change.game_key, row.new_rp) } : {}) };
    }) : [];
    const rp = live?.placed ? live.rp : change.new_rp;
    return {
      ...base, state: 'settled', result: change.result, forfeit: change.forfeit, placed, ...(change.place ? { place: change.place } : {}),
      ...(change.placement_game_no !== null ? { placement: live ? live.placement : { played: change.placement_game_no, needed: PLACEMENT_GAMES } } : {}),
      // RP and tier are shown once placed (the last placement result reveals them; a receipt read later, the rank now).
      ...(placed ? { rp, tier: tierOf(change.game_key, rp), bands: tierBands(change.game_key) } : {}),
      // The change is shown after every rated match, as it was before it; the tier before only once there was one.
      deltaRp: change.delta_rp,
      ...(table.length > 0 ? { table } : {}),
      ...(wasPlaced ? { previousTier: tierOf(change.game_key, change.old_rp) } : {}),
      ...(karma ? { karma } : {}),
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
    const preview = await rankRepo.guestPreview(guestSessionId);
    if (!preview) return null;
    const { rows, coins } = preview;
    const games = rows.filter((r) => r.subject_kind === 'guest' && RANKED_GAMES[r.game_key]).map((r) => {
      const placed = r.placement_played >= PLACEMENT_GAMES;
      return { game: r.game_key, placed, placement: { played: Math.min(r.placement_played, PLACEMENT_GAMES), needed: PLACEMENT_GAMES }, ...(placed ? { rp: r.rp, tier: tierOf(r.game_key, r.rp) } : {}) };
    }).sort((a, b) => Number(b.placed) - Number(a.placed) || (b.rp ?? 0) - (a.rp ?? 0) || b.placement.played - a.placement.played);
    // Even a pending match with no settled rewards needs the skip option.
    return { games, coins };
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
