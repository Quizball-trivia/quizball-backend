import { dressAuctionBots } from './auction-card-balls.js';
import { portraitBalls } from '../../modules/badges/badges.flair.js';
import { assertCapability, isGuestUser } from '../../modules/users/capabilities.js';
import { allowGuestOperation } from '../../modules/guest/guest-rate-limit.js';
import { guestNameCandidates } from '../../modules/guest/guest-identity.js';
import { randomUUID } from 'node:crypto';
import { config } from '../../core/config.js';
import { socketIpBucket } from '../socket-auth.js';
import { botPlayerSummaries, emitAuctionMatchFound } from './auction-prematch.js';
import { parseStoredAvatarCustomization } from '../../modules/users/avatar-customization.js';
import { isSearchCancelled, rememberResumedSearch, resumesCancelledSearch, watchCancels } from './cancelled-search.js';
import { announcePracticeStart, attachPracticeSearchId, practiceStartedElsewhere, withdrawPracticeStart, beginPracticeStart, claimPracticeSeating, finishPracticeStart, isPracticeStartCurrent, practiceStartDelayMs, waitForPracticeStart } from './practice-start-delay.js';
import { userSessionGuardService } from './user-session-guard.service.js';
import { findAuctionSeatByUserId } from '../../modules/auction/auction-match-state.js';
import { logger } from '../../core/logger.js';
import { ErrorCode } from '../../core/errors.js';
import {
  auctionContentService,
  type AuctionContentLocale,
} from '../../modules/auction/index.js';
import {
  createInitialAuctionMatch,
  startBiddingRound,
  type AuctionEngineContext,
} from '../../modules/auction/auction-engine.js';
import { needsPosition } from '../../modules/auction/auction-rules.js';
import {
  auctionStateStore,
} from '../../modules/auction/auction-state.store.js';
import {
  auctionMatchOrigin,
  toPublicAuctionMatchState,
  type AuctionMatchOrigin,
  type PublicAuctionMatchState,
} from '../../modules/auction/auction-match-state.js';
import { trackAuctionMatchStarted } from '../../core/analytics/game-events.js';
import { scheduleAuctionClueRevealTimer } from './auction-clue-timer.service.js';
import {
  AUCTION_FIRST_ROUND_UI_READY_CEILING_MS,
  openAuctionUiReadyGate,
} from './auction-ui-ready.service.js';
import { requirePublicRound } from './auction-realtime-payloads.js';
import type { AuctionPlayer, FormationName } from '../../modules/auction/auction.types.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type {
  AuctionSearchStartedPayload,
  AuctionMatchStartedPayload,
  AuctionRoundStartedPayload,
} from '../socket.types.js';
import {
  emitAuctionError,
  noMatchWithoutRedis,
  refuseAuctionSearch,
  toAuctionErrorPayload,
} from './auction-action-errors.js';
import {
  generateRankedAiAvatarUrl,
  generateRankedAiUsernameAvoiding,
  getAiNicknamePool,
} from '../ai-ranked.constants.js';
import { usersRepo } from '../../modules/users/users.repo.js';
import { rankedService } from '../../modules/ranked/ranked.service.js';
import { AUCTION_SEAT_COUNT } from '../../modules/auction/auction.constants.js';
import {
  armAuctionDisconnectGrace,
  resumeAuctionUserIfDisconnected,
} from './auction-disconnect.service.js';
import { resolveRealtimeAuctionContext } from './auction-engine-context.js';
import {
  fabricatedAuctionBotProfile,
  fabricatedRankedIdentity,
  reserveAuctionPersistentBots,
  type AuctionBotSeatProfile,
} from './auction-bot-selection.service.js';
import { releaseAuctionReservations } from './auction-bot-reservation.service.js';

export interface AuctionStartAiMatchServiceInput {
  formation?: FormationName;
  locale: AuctionContentLocale;
  resume?: boolean;
  searchId?: string;
}

export interface AuctionStartAiMatchOptions {
  /** Queue workers recover failed saves via their durable matchmaking claim. */
  claimKey?: string;
  context?: AuctionEngineContext;
  /**
   * Guest "Play now": every bot seat is presented as an anonymous guest-style
   * player (name, no avatar, no ranked identity) so the table looks like a
   * room of guests. Bidding behaviour is untouched.
   */
  anonymousBots?: boolean;
  /** Never rated: a start outside the queue (no active-match checks), whatever its origin says for coins. */
  unrated?: boolean;
  /** Practice: checked right before bots are reserved (a cancel may have landed during the wait/admission). */
  stillWanted?: () => boolean | Promise<boolean>;
  /** Practice: claims the non-cancellable seating step right before the table is saved; false = abandon. */
  claimSeating?: () => boolean;
  /**
   * Matchmaking uses this seam after every human socket has joined the match
   * room, but before any live Auction state is emitted. This guarantees the
   * ranked-style pre-match sequence (`match_found` -> showdown -> countdown)
   * cannot be overtaken by `match_started` / `round_started` on fast clients.
   *
   * May return when that pre-match sequence ends: Auction 2.0 opens its first
   * lot at that instant instead of guessing a delay. The legacy mode ignores it
   * (it waits for the clients' own "ready" acks).
   */
  beforeStartEvents?: (match: {
    roomIntro?: boolean;
    matchId: string;
    formation: FormationName;
    seats: readonly AuctionPlayer[];
  }) => void | { countdownEndsAtMs: number };
}

export interface AuctionMatchHumanPlayer {
  ballId?: string;
  userId: string;
  displayName: string;
  avatarCustomization?: unknown | null;
  /** Ranked identity for the pre-match showdown cards. */
  country?: string | null;
  favoriteClub?: string | null;
  tier?: string | null;
  rp?: number | null;
  /** Account-less friend-room guest: no ranked identity is created for the card. */
  isGuest?: boolean;
}

export interface StartAuctionMatchForHumansInput {
  humanPlayers: readonly AuctionMatchHumanPlayer[];
  formation?: FormationName;
  locale: AuctionContentLocale;
  /** Defaults to 'queue'; the lobby path passes 'lobby' so it awards no AP. */
  origin?: AuctionMatchOrigin;
  sourceLobbyId?: string;
  sourceSocket?: QuizballSocket;
}

export const auctionRealtimeService = {
  async handleStartAiMatch(
    io: QuizballServer,
    socket: QuizballSocket,
    rawInput: AuctionStartAiMatchServiceInput,
    options: AuctionStartAiMatchOptions = {}
  ): Promise<void> {
    const input = { ...rawInput, locale: await auctionContentService.resolveContentLocale(rawInput.locale) };
    const user = socket.data.user;
    if (user) assertCapability(user, 'queueEntry');
    if (!user?.id) {
      emitAuctionError(socket, {
        code: ErrorCode.AUTHENTICATION_ERROR,
        message: 'Authentication required',
      });
      return;
    }

    try {
      const { startAuctionMatchInCurrentMode } = await import('./auction-mode.js');
      // The direct start skips the queue's one-table-at-a-time checks: rated only through the queue.
      const saved = await startAuctionMatchInCurrentMode(io, {
        humanPlayers: [{
          userId: user.id,
          displayName: user.nickname ?? 'Player',
        }],
        formation: input.formation,
        locale: input.locale,
        sourceSocket: socket,
      }, { ...options, unrated: true }, socket.data.legacyClient);

      logger.info(
        {
          matchId: saved.matchId,
          userId: user.id,
          locale: input.locale,
          formation: saved.formation,
          mode: saved.mode,
        },
        'Auction AI match started'
      );
    } catch (error) {
      const payload = toAuctionErrorPayload(error, {
        fallbackCode: ErrorCode.AUCTION_CONTENT_UNAVAILABLE,
        fallbackMessage: 'Auction content unavailable',
      });
      emitAuctionError(socket, payload);
      logger.warn({ error, userId: user.id, code: payload.code }, 'auction:start_ai_match failed');
    }
  },

  /** Guest "Play now" from the public Auction page: an anonymous bot table, no AP, no leaderboard. */
  handleStartPracticeMatch,
};

/** The guest cancelled (or left) between admission and seating: no table, no error to show. */
export class AuctionPracticeStartAbandonedError extends Error {
  constructor() { super('auction practice start abandoned'); }
}

async function handleStartPracticeMatch(
  io: QuizballServer,
  socket: QuizballSocket,
  rawInput: AuctionStartAiMatchServiceInput,
  options: AuctionStartAiMatchOptions = {}
): Promise<void> {
  const user = socket.data.user;
  if (!user?.id) {
    emitAuctionError(socket, { code: ErrorCode.AUTHENTICATION_ERROR, message: 'Authentication required' });
    return;
  }
  if (!isGuestUser(user)) {
    emitAuctionError(socket, { code: 'AUCTION_PRACTICE_GUEST_ONLY', message: 'Members play the auction through matchmaking' });
    return;
  }
  if (!config.AUCTION_ENABLED || !config.GUEST_BOT_MATCHES_ENABLED) {
    emitAuctionError(socket, { code: ErrorCode.AUCTION_CONTENT_UNAVAILABLE, message: 'Practice auctions are temporarily unavailable' });
    return;
  }
  const pressedAtMs = Date.now();
  // Before the claim below, which would stop the search started since.
  if (rawInput.resume && await resumesCancelledSearch(rawInput).catch(() => false)) {
    socket.emit('auction:search_cancelled', { searchId: rawInput.searchId ?? null, reason: 'cancelled' });
    return;
  }
  // Claim the start before any async step: a newer start (second tab,
  // reconnect retry) supersedes this one at every await below.
  const key = `auction:${user.id}`;
  const token = beginPracticeStart(key);
  const current = () => isPracticeStartCurrent(key, token);
  const searchId = randomUUID();
  attachPracticeSearchId(key, token, searchId);
  // The cancel may have reached another server, which cannot see this wait.
  const stoppedByCancel = await watchCancels('auction', user.id, rawInput);
  const tabs = io.to(`user:${user.id}`);
  let shown = false;
  const cancelledElsewhere = async () => await isSearchCancelled(searchId).catch(() => false) || await stoppedByCancel().catch(() => false);
  const endedElsewhere = async () => {
    if (!await cancelledElsewhere()) return false;
    if (current()) tabs.emit('auction:search_cancelled', { searchId, reason: 'cancelled' });
    return true;
  };
  // Refused after every tab was shown the search: it is over for all of them, and this page gets the reason next.
  const endShownSearch = () => { if (shown) tabs.emit('auction:search_cancelled', { searchId, reason: 'cancelled' }); };
  // A reload or second tab re-attaches to the table the guest is still seated at.
  const rejoinLiveTable = async (): Promise<boolean> => {
    // An Auction 2.0 table lives in its own store; without this a reload mid-match seats a second table.
    const { auction2StateStore } = await import('../../modules/auction/v2/auction2-state.store.js');
    // A read that fails ends this start (it can be tried again) instead of passing for "no table".
    const activeV2MatchId = await auction2StateStore.getActiveMatchIdForUser(user.id).catch(noMatchWithoutRedis);
    if (activeV2MatchId) {
      const { syncAuction2Socket } = await import('./auction2-realtime.service.js');
      if (await syncAuction2Socket(io, socket, activeV2MatchId)) return true;
      await auction2StateStore.clearUserMatchIndex(user.id, activeV2MatchId).catch(() => {});
    }
    const activeMatchId = await auctionStateStore.getActiveMatchIdForUser(user.id).catch(noMatchWithoutRedis);
    if (!activeMatchId) return false;
    const state = await auctionStateStore.load(activeMatchId);
    const seat = state ? findAuctionSeatByUserId(state, user.id) : null;
    if (state && state.phase !== 'finished' && seat && !seat.isBot && !seat.forfeited) {
      if (await rejoinAuctionMatch(io, socket, activeMatchId)) return true;
    }
    await auctionStateStore.clearUserMatchIndex(user.id, activeMatchId).catch(() => {});
    return false;
  };
  try {
    const input = { ...rawInput, locale: await auctionContentService.resolveContentLocale(rawInput.locale) };
    if (!current()) return;
    if (await rejoinLiveTable()) return;
    if (!config.GUEST_LOBBIES_PROVISIONING_ENABLED || !config.GUEST_LOBBIES_RECONNECT_ENABLED) {
      emitAuctionError(socket, { code: ErrorCode.AUCTION_CONTENT_UNAVAILABLE, message: 'New practice auctions are temporarily unavailable' });
      return;
    }
    if (!current()) return;
    // Per-IP throttle at entry (abuse); the per-guest seated budget is charged
    // only once the wait is over, so cancelled starts do not burn it.
    if (!await allowGuestOperation(`ip:${socketIpBucket(socket)}`, 'bot_match_ip')) {
      emitAuctionError(socket, { code: ErrorCode.RATE_LIMIT_EXCEEDED, message: 'Too many matches started. Please try again later.' });
      return;
    }
    if (!current()) return;
    // "Searching" for a random while before the table is seated; a cancel or a
    // newer start abandons the wait, and a guest who left gets no table. The
    // client gets the same search_start it would from the queue (itself in the
    // lineup, fallback = the end of the wait), then the match_found pre-match
    // sequence once the table exists.
    const delayMs = practiceStartDelayMs();
    const searchStartedAt = Date.now();
    const humans: AuctionMatchHumanPlayer[] = [{ userId: user.id, displayName: user.nickname ?? 'Player', isGuest: true }];
    const avatarCustomization = parseStoredAvatarCustomization(user.avatar_customization);
    await rememberResumedSearch(rawInput, searchId).catch(() => {});
    await announcePracticeStart('auction', user.id, searchId, delayMs);
    if (!current()) return;
    // Every tab of theirs: this start replaces one another tab may be showing.
    shown = true;
    tabs.emit('auction:search_start', {
      searchId,
      locale: input.locale,
      queuedUserCount: 1,
      seatsNeeded: (await import('./auction-mode.js')).auctionQueueSeatCount(socket.data.legacyClient) - 1,
      fallbackAt: new Date(searchStartedAt + delayMs).toISOString(),
      queuedPlayers: [{ userId: user.id, displayName: humans[0].displayName, avatarCustomization }],
      botCount: 0,
    } satisfies AuctionSearchStartedPayload);
    const proceed = await waitForPracticeStart(key, token, delayMs);
    if (!proceed || await endedElsewhere()) return;
    // The tab that searched is gone; one that only shows its search would do so for ever.
    const endOrphanedSearch = async () => {
      if (await practiceStartedElsewhere('auction', user.id, searchId)) return;
      // The reloaded page may be at its table already.
      const { activeAuctionMatchIdForUser, isUserInLiveAuctionMatchAnyMode } = await import('./auction-mode.js');
      const seatedAt = await activeAuctionMatchIdForUser(user.id).catch(() => null);
      if (seatedAt && await isUserInLiveAuctionMatchAnyMode(seatedAt, user.id).catch(() => true)) return;
      io.to(`user:${user.id}`).emit('auction:error', { code: 'auction_queue_unavailable', message: 'Matchmaking is temporarily unavailable' });
    };
    if (!socket.connected) { await endOrphanedSearch(); return; }
    // Live auctions live in Redis (the session guard only sees Postgres): a
    // table seated meanwhile by another replica/tab is re-attached, never doubled.
    if (await rejoinLiveTable()) return;
    if (!current()) return;
    if (!await allowGuestOperation(`user:${user.id}`, 'bot_match')) {
      endShownSearch();
      emitAuctionError(socket, { code: ErrorCode.RATE_LIMIT_EXCEEDED, message: 'Too many matches started. Please try again later.' });
      return;
    }
  const completed = await userSessionGuardService.runWithUserTransitionLock(io, socket, async () => {
    if (await endedElsewhere() || !current()) return;
    if (!socket.connected) { await endOrphanedSearch(); return; }
    // Under the lock: a table another replica/tab seated since the wait is
    // re-attached here, so two starts can never produce two tables.
    if (await rejoinLiveTable()) return;
    if (!current()) return;
    if (!config.GUEST_LOBBIES_PROVISIONING_ENABLED || !config.GUEST_LOBBIES_RECONNECT_ENABLED) return;
    const prepared = await userSessionGuardService.prepareForQueueJoin(io, user.id, 'auction', { pressedAtMs, preserveWaitingLobbies: rawInput.resume === true });
    const snapshot = prepared.snapshot;
    if (!current()) return;
    if (!prepared.ok || snapshot.activeMatchId || snapshot.waitingLobbyId || snapshot.state === 'CORRUPT_MULTI_STATE') {
      endShownSearch();
      refuseAuctionSearch(socket, prepared, 'auction:practice_bot_start');
      return;
    }
    try {
      const { startAuctionMatchInCurrentMode } = await import('./auction-mode.js');
      const saved = await startAuctionMatchInCurrentMode(io, {
        humanPlayers: humans,
        formation: input.formation,
        locale: input.locale,
        origin: 'practice',
        sourceSocket: socket,
      }, {
        ...options,
        anonymousBots: true,
        beforeStartEvents: (prepared) => {
          return emitAuctionMatchFound(io, prepared.matchId, humans, botPlayerSummaries(prepared.seats), input.locale, prepared.formation, 'practice', prepared.roomIntro);
        },
        stillWanted: async () => !await cancelledElsewhere() && current() && socket.connected,
        claimSeating: () => socket.connected && claimPracticeSeating(key, token),
      }, socket.data.legacyClient);
      logger.info(
        { matchId: saved.matchId, userId: user.id, locale: input.locale, formation: saved.formation },
        'Auction guest practice match started'
      );
    } catch (error) {
      if (error instanceof AuctionPracticeStartAbandonedError) {
        if (current() && !await endedElsewhere() && !socket.connected) await endOrphanedSearch();
        return;
      }
      const payload = toAuctionErrorPayload(error, {
        fallbackCode: ErrorCode.AUCTION_CONTENT_UNAVAILABLE,
        fallbackMessage: 'Auction content unavailable',
      });
      endShownSearch();
      emitAuctionError(socket, payload);
      logger.warn({ error, userId: user.id, code: payload.code }, 'auction:practice_bot_start failed');
    }
  }, { operation: 'auction:practice_bot_start' });
  if (!completed) endShownSearch();
  if (!completed) emitAuctionError(socket, { code: 'auction_queue_unavailable', message: 'Another change is still going on. Please retry.' });
  } finally {
    finishPracticeStart(key, token);
    await withdrawPracticeStart('auction', user.id, searchId);
  }
}

export async function startAuctionMatchForHumans(
  io: QuizballServer,
  input: StartAuctionMatchForHumansInput,
  options: AuctionStartAiMatchOptions = {}
) {
  if (input.humanPlayers.length < 1 || input.humanPlayers.length > 3) {
    throw new Error('Auction match requires 1 to 3 human players');
  }

  await auctionContentService.assertPublishedAuctionContentAvailable(input.locale);
  const primary = input.humanPlayers[0];
  const botCount = Math.max(0, AUCTION_SEAT_COUNT - input.humanPlayers.length);

  // The match id must exist BEFORE selection, because auction reservations are
  // keyed by uuids derived from it (see auction-bot-reservation.service.ts).
  const context = resolveRealtimeAuctionContext(options);
  const matchId = context.createId('match');

  if (options.stillWanted && !await options.stillWanted()) {
    throw new AuctionPracticeStartAbandonedError();
  }
  // Persistent roster bots first; any seat we cannot reserve falls back to an
  // ephemeral generated profile, so a thin roster degrades seat-by-seat.
  const persistentBots = await reserveAuctionPersistentBots({
    matchId,
    count: botCount,
    humanUserIds: input.humanPlayers.map((player) => player.userId),
  });
  const ephemeralBots = await generateAuctionBotProfiles(botCount - persistentBots.length);
  const bots = options.anonymousBots
    ? anonymizeAuctionBots(matchId, [...persistentBots, ...ephemeralBots])
    : [...persistentBots, ...ephemeralBots];

  // Everything from here to the state SAVE is compensated: once reservations are
  // held, a throw before the match state exists would strand those bots with no
  // live match for any terminal hook to free them (the sweeper would only reap
  // them after the TTL). Release explicitly instead, then rethrow unchanged.
  let saved;
  try {
    // Resolve each human's real avatar so opponents render their actual avatar
    // (best-effort: a failed lookup just leaves it null → client falls back).
    const [humanPlayers, dressedBots] = await Promise.all([
      resolveHumanAvatars(input.humanPlayers),
      dressAuctionBots(bots, Boolean(options.anonymousBots)),
    ]);
    const initial = createInitialAuctionMatch({
      matchId,
      humanUserId: primary.userId,
      humanDisplayName: primary.displayName,
      humanPlayers,
      bots: dressedBots,
      // Formation is chosen by the SERVER (random, same for all seats) — ignore any
      // client-supplied formation so every player in the match gets the same one.
      formation: undefined,
      locale: input.locale,
      origin: input.origin ?? 'queue',
      sourceLobbyId: input.sourceLobbyId,
      context,
    });

    const firstCard = await auctionContentService.getRandomPublishedAuctionCard({
      locale: input.locale,
      scoutCycleUserIds: input.humanPlayers.map((player) => player.userId),
    });
    const needers = initial.seats.filter((seat) => needsPosition(seat, firstCard.positionGroup));
    const withRound = startBiddingRound(
      initial,
      firstCard.positionGroup,
      firstCard,
      needers,
      context
    );

    // Last look before the table exists (reservations are released by the
    // compensation below); from here on a cancel can no longer undo the seating.
    if (options.stillWanted && !await options.stillWanted()) throw new AuctionPracticeStartAbandonedError();
    if (options.claimSeating && !options.claimSeating()) throw new AuctionPracticeStartAbandonedError();
    saved = await auctionStateStore.save(withRound, { now: context.now(), claimKey: options.claimKey });
  } catch (error) {
    if (persistentBots.length > 0) {
      await releaseAuctionReservations(matchId, 'seating_failed');
    }
    throw error;
  }
  const publicState = toPublicAuctionMatchState(saved);

  // The OPENING card counts as seen too (later rounds record in the match-flow
  // step): without this the 30-day cross-match no-repeat skipped round 1. The
  // scout-season rotation needs nothing here — selection claims its cursor.
  {
    const humanUserIds = input.humanPlayers.map((player) => player.userId);
    const openingCard = saved.currentRound?.footballer ?? null;
    if (openingCard?.clueCardId) {
      void auctionContentService.recordSeenClueCards(humanUserIds, [openingCard.clueCardId]).catch((error) => {
        logger.warn({ error, matchId: saved.matchId }, 'Failed to record opening auction clue card');
      });
    }
  }

  for (const player of input.humanPlayers) {
    await attachUserSocketsToAuctionMatch(io, player.userId, saved.matchId, input.sourceSocket);
  }
  await Promise.all(input.humanPlayers.map((player) => (
    input.sourceSocket?.data.user?.id === player.userId
      ? false
      : armAuctionDisconnectGrace(io, saved, player.userId)
  )));

  options.beforeStartEvents?.({
    matchId: saved.matchId,
    formation: saved.formation,
    seats: saved.seats,
  });

  const startedAt = new Date().toISOString();
  const startedPayload: AuctionMatchStartedPayload = {
    matchId: saved.matchId,
    locale: input.locale,
    state: publicState,
    serverNow: startedAt,
  };

  // Analytics: one `match_started` per human seat, stamped with the same
  // instant the clients are told the match began. Deliberately AFTER
  // `beforeStartEvents` — that callback is what emits `auction_match_found`,
  // so tracking any earlier (or stamping with `saved.createdAt`) would order
  // the start ahead of the found event and invert the funnel.
  for (const player of input.humanPlayers) {
    trackAuctionMatchStarted({
      userId: player.userId,
      matchId: saved.matchId,
      origin: auctionMatchOrigin(saved),
      humanCount: input.humanPlayers.length,
      botCount: bots.length,
      locale: input.locale,
      formation: saved.formation,
      occurredAt: startedAt,
    });
  }

  const roundPayload = buildRoundStartedPayload(publicState);

  io.to(`match:${saved.matchId}`).emit('auction:match_started', startedPayload);
  io.to(`match:${saved.matchId}`).emit('auction:round_started', roundPayload);
  openAuctionUiReadyGate({
    io,
    state: saved,
    phase: 'round',
    ceilingMs: AUCTION_FIRST_ROUND_UI_READY_CEILING_MS,
    dispatch: () => (
      scheduleAuctionClueRevealTimer(saved, {
        now: options.context?.now?.(),
        context: options.context,
      })
    ),
  });

  return saved;
}

/**
 * Re-dress bot seats as anonymous guests for a guest-hosted practice table:
 * distinct guest-style names derived from the match id (stable across
 * reloads), no avatar, no tier/RP. Reservation ids and bot profiles stay.
 */
export function anonymizeAuctionBots(matchId: string, bots: readonly AuctionBotSeatProfile[]): AuctionBotSeatProfile[] {
  const names = guestNameCandidates(`auction-bot:${matchId}`, bots.length + 6);
  const used = new Set<string>();
  return bots.map((bot, index) => {
    const displayName = names.find((name) => !used.has(name)) ?? `${names[index % names.length]} ${index + 1}`;
    used.add(displayName);
    return { ...bot, displayName, avatarUrl: null, avatarCustomization: null, tier: null, rp: null };
  });
}

/**
 * Pick distinct AI bidder profiles for the empty seats — same name pool as
 * ranked bots, so auction opponents look like real people (e.g. "lukaberidze")
 * instead of "Bot 1"/"Bot 2". Avoids names already taken by real users and
 * keeps the bots in one match distinct from each other.
 */
export async function generateAuctionBotProfiles(
  count: number
): Promise<AuctionBotSeatProfile[]> {
  if (count <= 0) return [];
  let takenLower: Set<string>;
  try {
    takenLower = await usersRepo.findTakenLowerNicknames([...getAiNicknamePool()]);
  } catch (error) {
    // Name-collision avoidance is best-effort; never block a match on it, but
    // surface the failure so a persistently broken lookup is visible.
    logger.warn({ error }, 'Auction bot nickname-collision lookup failed; using pool without avoidance');
    takenLower = new Set<string>();
  }
  const used = new Set(takenLower);
  return Array.from({ length: count }, () => {
    const displayName = generateRankedAiUsernameAvoiding(used);
    used.add(displayName.toLowerCase());
    return {
      displayName,
      // Seed the avatar with the bot's own name: the default random pick
      // draws from ~23 fixed seeds, so two bots in one lobby often looked
      // near-identical (owner feedback 2026-08-26).
      avatarUrl: generateRankedAiAvatarUrl(96, displayName),
      botProfile: fabricatedAuctionBotProfile(displayName),
      ...fabricatedRankedIdentity(displayName),
    };
  });
}

/**
 * Fill in each human's real avatar (avatar_customization) from the DB so the
 * other players see their actual avatar — not a random one. Best-effort: a
 * lookup failure leaves avatarCustomization null and the client falls back.
 * A guest that already carries an avatar keeps it.
 */
export async function resolveHumanAvatars(
  players: readonly AuctionMatchHumanPlayer[]
): Promise<AuctionMatchHumanPlayer[]> {
  const balls = portraitBalls(players.filter((player) => !player.isGuest).map((player) => player.userId));
  return Promise.all(
    players.map(async (player) => {
      let resolved = player;
      // Independent best-effort enrichments: a failed avatar lookup must not
      // also cost the player their tier frame (and vice versa).
      try {
        if (!player.isGuest || resolved.avatarCustomization == null) {
          const user = await usersRepo.getById(player.userId);
          resolved = {
            // What a member wears now, not what their connection remembers: a look put on or refunded since shows.
            ...resolved, avatarCustomization: user && !player.isGuest ? user.avatar_customization ?? null : resolved.avatarCustomization ?? user?.avatar_customization ?? null,
            country: user?.country ?? null, favoriteClub: user?.favorite_club ?? null,
          };
        }
      } catch (error) {
        logger.warn({ error, userId: player.userId }, 'Auction: failed to load human avatar');
      }
      try {
        // Ranked identity dresses the showdown card (tier frame + RP). The
        // SERVICE (not repo) path also repairs tier/RP drift, so auction never
        // shows a tier ranked itself would normalize away.
        if (!player.isGuest && (resolved.tier == null || resolved.rp == null)) {
          const profile = await rankedService.ensureProfile(player.userId);
          resolved = { ...resolved, tier: profile.tier ?? null, rp: profile.rp ?? null };
        }
      } catch (error) {
        logger.warn({ error, userId: player.userId }, 'Auction: failed to load ranked identity');
      }
      return { ...resolved, ballId: (await balls).get(player.userId) };
    })
  );
}

export async function attachUserSocketsToAuctionMatch(
  io: QuizballServer,
  userId: string,
  matchId: string,
  sourceSocket?: QuizballSocket
): Promise<ReadonlyArray<{ id: string; rooms: ReadonlySet<string> }>> {
  if (sourceSocket?.data.user?.id === userId) {
    sourceSocket.data.lobbyId = undefined;
    sourceSocket.data.matchId = matchId;
    sourceSocket.join(`match:${matchId}`);
    return [sourceSocket];
  }

  await io.in(`user:${userId}`).socketsJoin(`match:${matchId}`);
  const sockets = await io.in(`user:${userId}`).fetchSockets();
  sockets.forEach((socket) => {
    socket.data.lobbyId = undefined;
    socket.data.matchId = matchId;
  });
  return sockets;
}

/**
 * Re-attach a user's (reloaded) socket to an auction match they're already in
 * and push the current state so the client re-syncs — instead of starting a new
 * match. Used by matchmaking when a fresh socket (post-reload, no socket.data.
 * matchId) re-runs search while the user is still seated in a live match.
 * Returns false if the match isn't loadable / already finished.
 */
export async function rejoinAuctionMatch(
  io: QuizballServer,
  socket: QuizballSocket,
  matchId: string,
): Promise<boolean> {
  // A failed read throws: "gone" would cost the player the way back to the table.
  const state = await auctionStateStore.load(matchId);
  if (!state || state.phase === 'finished') return false;

  const userId = socket.data.user?.id;
  if (userId) {
    await attachUserSocketsToAuctionMatch(io, userId, matchId, socket);
    await resumeAuctionUserIfDisconnected(io, socket, state);
  } else {
    socket.data.lobbyId = undefined;
    socket.data.matchId = matchId;
    socket.join(`match:${matchId}`);
  }

  socket.emit('auction:state', {
    matchId: state.matchId,
    state: toPublicAuctionMatchState(state),
    stateVersion: state.version,
    serverNow: new Date().toISOString(),
  });
  logger.info({ matchId, userId }, 'Auction rejoin: re-attached socket and resent state');
  return true;
}

function buildRoundStartedPayload(publicState: PublicAuctionMatchState): AuctionRoundStartedPayload {
  const round = requirePublicRound(publicState);

  return {
    matchId: publicState.matchId,
    round,
    stateVersion: publicState.version,
    serverNow: new Date().toISOString(),
  };
}
