import { dressAuctionBots, withSeatCards } from './auction-card-balls.js';
import { karmaService } from '../../modules/karma/karma.service.js';
import { isComputerRun } from '../../modules/auction/v2/auction2.rules.js';
import { dressAuctionManagers } from './auction-manager-kits.js';
import { trackAuctionMatchStarted } from '../../core/analytics/game-events.js';
import { harnessDelayMs, isHarnessFastTimers } from '../../core/harness-timing.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import {
  resolveAuctionContext,
  type AuctionEngineContext,
  type ResolvedAuctionEngineContext,
} from '../../modules/auction/auction-context.js';
import { AuctionEngineError } from '../../modules/auction/auction-engine.js';
import { Auction2NoPlayableCategoryError, auction2ContentService, type Auction2MatchDeal, type Auction2ResolvedPool } from '../../modules/auction/v2/auction2-content.service.js';
import { AUCTION2_FRIENDLY_MAX_SEATS } from '../../modules/auction/v2/auction2.packs.js';
import {
  AUCTION2_PLAYER_LOCK_WAIT_MS,
  auction2PresenceKey,
  auction2StateStore,
  saveAuction2,
  skipAuction2,
} from '../../modules/auction/v2/auction2-state.store.js';
import { AUCTION2_BOT_TIMING, botAnswer, botLeagueEmote, botReaction, decideAuction2Bot, finalStartsMs, leagueSeen } from '../../modules/auction/v2/auction2.bot.js';
import {
  AUCTION2_AWAY_FOLD_MS,
  AUCTION2_BID_CLOCK_MS,
  AUCTION2_DUEL_CLOCK_MS,
  AUCTION2_RAISE_CLOCK_MS,
  AUCTION2_FREE_REACTIONS,
  AUCTION2_REACTION_EVERY_MS,
  auction2TimelineOf,
  type Auction2Reaction,
  AUCTION2_FIRST_LOT_DELAY_MS,
  AUCTION2_FRIENDLY_INTRO_MS,
  AUCTION2_INTRO_MAX_SEATS,
  AUCTION2_FORMATION_PICK_MS,
  AUCTION2_FORMATION_READY_LEAD_MS,
  AUCTION2_LOT_RESULT_MS,
  AUCTION2_PACK_DRAFT,
  AUCTION2_SILENT,
  AUCTION2_LAST_DEAL,
  AUCTION2_SEAT_COUNT,
  auction2FormatOf,
  auction2TournamentDurationMs,
  auction2ChangeWindowMs,
} from '../../modules/auction/v2/auction2.constants.js';
import {
  applyAway,
  applyBid,
  applyLeagueSpeed,
  applyFormation,
  applyLineup,
  everyoneFormationReady,
  applyTactic,
  beginTournament,
  markLeftReplay,
  reviseTournament,
  nextChangeMatchday,
  nextHalfTime,
  nextTalkMs,
  applyClockExpiry,
  applyDeal,
  applyForfeit,
  applyOut,
  createAuction2Match,
  finishAuction2Match,
  openNextLotOrFinish,
} from '../../modules/auction/v2/auction2.engine.js';
import {
  findAuction2SeatByUserId,
  toPublicAuction2MatchState,
} from '../../modules/auction/v2/auction2.public.js';
import { hasRatingViewer, seesOpenRatings } from '../../modules/auction/v2/auction2.rating-viewers.js';
import { applyPackBan, packBanFor, packDraftOpen, packDraftSeat, packDraftSize, packTurnDueMs, startPackDraftAt, withPackDraft, type PackDraftClocks } from '../../modules/auction/v2/auction2.pack-draft.js';
import { diffState } from '../../modules/auction/v2/auction2.patch.js';
import type { Auction2MatchState } from '../../modules/auction/v2/auction2.types.js';
import { isLiveBidder, maxBidFor, minBidFor, seatNeeds } from '../../modules/auction/v2/auction2.rules.js';
import { botToxicOf, claimBotMoment, claimBotWord, toxicOnSale } from '../../modules/emotes/bot-emotes.js';
import type { Emote } from '../../modules/emotes/emotes.constants.js';
import { firstTimeSaid } from '../../modules/emotes/emotes.service.js';
import { emotesOf, ownedAuctionEmotes } from '../../modules/auction/v2/auction2.emotes.js';
import { everyoneTests } from '../../modules/moments/dark-arts-testers.js';
import { AUCTION_MOMENTS } from '../../modules/moments/moments.constants.js';
import { momentsService } from '../../modules/moments/moments.service.js';
import { isRewardsEnabled } from '../../modules/rewards/rewards.service.js';
import {
  cancelRealtimeTimer,
  scheduleRealtimeTimer,
  type RealtimeTimerPayload,
} from '../realtime-timer-scheduler.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { startSweepInterval } from '../../core/sweep-interval.js';
import { prepareTransferWindow, warmTransferMarket } from './auction2-transfer-market.js';
import { Auction2TransferError, chooseTransfer, closeTransferWindow } from '../../modules/auction/v2/auction2.transfers.js';
import type {
  Auction2BanPackPayload,
  Auction2BidPayload,
  Auction2DealPayload,
  Auction2ReactPayload,
  Auction2SpeedPayload,
  Auction2FormationPayload,
  Auction2LotActionPayload,
  Auction2LineupPayload,
  Auction2TacticPayload,
  Auction2TransferPayload,
  Auction2StatePayload,
  Auction2StateEvent,
} from '../socket.types.js';
import type { AuctionPlayer } from '../../modules/auction/auction.types.js';
import { releaseAuctionReservations } from './auction-bot-reservation.service.js';
import { countRatedAuctionBots, reserveAuctionPersistentBots } from './auction-bot-selection.service.js';
import {
  AuctionPracticeStartAbandonedError,
  anonymizeAuctionBots,
  attachUserSocketsToAuctionMatch,
  generateAuctionBotProfiles,
  resolveHumanAvatars,
  type AuctionStartAiMatchOptions,
  type StartAuctionMatchForHumansInput,
} from './auction-realtime.service.js';
import { admitAuctionTable, AuctionRankedAdmissionError, auctionPlaysOn, withdrawAuctionTable, auctionRankedOn, finishAuctionRank, withAuctionRank } from '../../modules/auction/v2/auction2.rank.js';
import { loadAuction2Payout, persistFinishedAuction2Match, type Auction2MatchRewards } from './auction2-persistence.service.js';
import { userSessionGuardService } from './user-session-guard.service.js';
import { recentAuction2Deals, rememberAuction2Deal } from './auction2-deal-memory.js';
import { roomRepo } from '../../modules/room/room.repo.js';
import { teardownFinishedLobbyAuction } from './auction-lobby-teardown.service.js';

/**
 * Live Auction 2.0: turns socket events and timers into engine transitions,
 * saves them, and tells the table. Every change is broadcast as the full
 * public state plus a one-line `event` saying what just happened, so a client
 * that missed a packet (or just reconnected) is correct after the next one.
 *
 * Four timers drive a match, all durable (Redis) so a deploy mid-match loses
 * nothing:
 *   auction2_clock       the open clock ran out on a lot
 *   auction2_advance     next lot / start of the league / end of the match
 *   auction2_bot         a bot seat's planned bid
 *   auction2_disconnect  a manager has been gone too long: his seat forfeits
 */

type ClockTimer = Extract<RealtimeTimerPayload, { kind: 'auction2_clock' }>;
type AdvanceTimer = Extract<RealtimeTimerPayload, { kind: 'auction2_advance' }>;
type BotTimer = Extract<RealtimeTimerPayload, { kind: 'auction2_bot' }>;
type DisconnectTimer = Extract<RealtimeTimerPayload, { kind: 'auction2_disconnect' }>;

const FAST = isHarnessFastTimers();
/**
 * A bid sent before the clock hit zero can land just after it. Bids are taken
 * until this long past the deadline and the expiry timer fires only then, so
 * whether a buzzer-beater counts never depends on timer jitter.
 */
const BID_GRACE_MS = FAST ? 40 : 350;
/** How long a manager may be disconnected before his seat forfeits. */
const DISCONNECT_GRACE_MS = FAST ? 300 : 60_000;
const BID_CLOCK_MS = harnessDelayMs(AUCTION2_BID_CLOCK_MS, 500);
const RAISE_CLOCK_MS = harnessDelayMs(AUCTION2_RAISE_CLOCK_MS, 300);
const DUEL_CLOCK_MS = harnessDelayMs(AUCTION2_DUEL_CLOCK_MS, 300);
const AWAY_FOLD_MS = FAST ? 60 : AUCTION2_AWAY_FOLD_MS;
/** The last deal waits a little longer for him: a short drop must not cost him his choice. */
const AWAY_DEAL_MS = FAST ? 60 : 6_000;
const FIRST_LOT_DELAY_MS = harnessDelayMs(AUCTION2_FIRST_LOT_DELAY_MS, 60);
/** Time to pick a formation, after the pre-match sequence and before the first lot. */
const FORMATION_PICK_MS = FAST ? 0 : AUCTION2_FORMATION_PICK_MS;
const FORMATION_READY_LEAD_MS = FAST ? 0 : AUCTION2_FORMATION_READY_LEAD_MS;
const DRAFT_CLOCKS: PackDraftClocks = {
  turnMs: harnessDelayMs(AUCTION2_PACK_DRAFT.turnMs, 60),
  gapMs: FAST ? 0 : AUCTION2_PACK_DRAFT.gapMs,
  revealMs: FAST ? 0 : AUCTION2_PACK_DRAFT.revealMs,
  pickMs: FORMATION_PICK_MS,
  readyLeadMs: FORMATION_READY_LEAD_MS,
};
/** Timers can fire a poll early relative to a deadline that moved; never cut a screen short. */
const TIMER_SLACK_MS = FAST ? 30 : 150;
const BOT_TIMING = FAST ? { minDelayMs: 40, maxDelayMs: 160 } : AUCTION2_BOT_TIMING;
/** A bot never plans a bid inside the last moments of the clock: it must land before the deadline. */
const BOT_CLOCK_MARGIN_MS = FAST ? 120 : 900;

const lotResultMs = (lot: Auction2MatchState['currentLot']): number => (
  // The silent auction's numbers are turned over first.
  FAST ? 40 : lot?.silentFrom ? AUCTION2_SILENT.resultMs : lot?.deal?.pick ? AUCTION2_LAST_DEAL.resultMs : AUCTION2_LOT_RESULT_MS[lot?.resolution ?? 'assigned']
);
const tournamentMs = (state: Auction2MatchState): number => {
  if (FAST) return 150;
  const matchdays = new Set(state.tournament?.league.map((fixture) => fixture.matchday) ?? []).size;
  return auction2TournamentDurationMs(matchdays, Boolean(state.tournament?.final.penalties), state.transferWindow?.matchday ?? null,
    Boolean(state.tournament?.semis?.length), Boolean(state.tournament?.semis?.some((tie) => tie.penalties)), auction2TimelineOf(state));
};

export class Auction2ActionError extends Error {
  constructor(readonly code: string, message: string, readonly meta?: Record<string, unknown>) {
    super(message);
    this.name = 'Auction2ActionError';
  }
}

function engineContext(input?: AuctionEngineContext): ResolvedAuctionEngineContext {
  return resolveAuctionContext({ ...input, bidClockMs: input?.bidClockMs ?? BID_CLOCK_MS });
}

const room = (matchId: string) => `match:${matchId}`;
/** Beside the table's own room: the pages at it that are shown an open lot's rating (auction2.rating-viewers). */
const ratingsRoom = (matchId: string) => `match:${matchId}:ratings`;

/** The pre-match sequence's own end when the caller ran one; a short fixed pause otherwise. */
const firstLotAtMs = (state: Auction2MatchState): number => (
  state.firstLotAt ? Date.parse(state.firstLotAt) : Date.parse(state.createdAt) + FIRST_LOT_DELAY_MS + FORMATION_PICK_MS
);
/** The league starts by itself when the tactics clock runs out. */
const tacticsEndAtMs = (state: Auction2MatchState): number => (
  FAST ? 0 : Date.parse(state.tacticsEndsAt ?? state.updatedAt)
);

/** Sockets whose page applies `auction2:patch`: they are spared the whole table (tens of kilobytes, a hundred in the league) after every bid. */
const PATCH_READERS = 'auction2:patch-readers';

function emitState(io: QuizballServer, state: Auction2MatchState, event: Auction2StateEvent): void {
  const meta = { matchId: state.matchId, stateVersion: state.version, serverNow: new Date().toISOString(), event };
  // At the start nobody holds a state to change.
  const before = event.type === 'match_started' ? undefined : auction2StateStore.before(state);
  const tell = (target: string, except: string[], options: { openRatings?: boolean }): void => {
    const to = (skip: string[]) => (skip.length ? io.to(target).except(skip) : io.to(target));
    const next = toPublicAuction2MatchState(state, options);
    if (!before) {
      to(except).emit('auction2:state', { ...meta, state: next });
      return;
    }
    // To the whole table: a page that does not know the message ignores it, and it is small.
    to(except).emit('auction2:patch', { ...meta, fromVersion: before.version, ops: diffState(toPublicAuction2MatchState(before, options), next) });
    to([...except, PATCH_READERS]).emit('auction2:state', { ...meta, state: next });
  };
  if (!hasRatingViewer(state)) {
    tell(room(state.matchId), [], {});
    return;
  }
  tell(room(state.matchId), [ratingsRoom(state.matchId)], {});
  tell(ratingsRoom(state.matchId), [], { openRatings: true });
}

/** Keeps the pages that follow patches in step with a save the table is not told about; `exceptUserId` is no longer at it. */
function emitQuietChange(io: QuizballServer, state: Auction2MatchState, exceptUserId: string): void {
  const before = auction2StateStore.before(state);
  if (!before) return;
  // (Made while the league is shown, when no lot is open: the same for a manager who sees the ratings early.)
  io.to(room(state.matchId)).except(`user:${exceptUserId}`).emit('auction2:patch', {
    matchId: state.matchId, fromVersion: before.version, stateVersion: state.version, serverNow: new Date().toISOString(), event: { type: 'sync' },
    ops: diffState(toPublicAuction2MatchState(before), toPublicAuction2MatchState(state)),
  });
}

/** The table as this one manager may see it. */
const stateFor = (state: Auction2MatchState, userId: string | null | undefined) => (
  toPublicAuction2MatchState(state, { openRatings: seesOpenRatings(userId) })
);

function emitError(socket: QuizballSocket, error: unknown, context?: { action?: string; matchId?: string }): void {
  if (error instanceof Auction2ActionError) {
    socket.emit('auction2:error', { code: error.code, message: error.message, ...(error.meta ? { meta: error.meta } : {}) });
    return;
  }
  if (error instanceof AuctionEngineError) {
    socket.emit('auction2:error', { code: 'auction2_invalid_action', message: error.message });
    return;
  }
  logger.error({ err: error, error, action: context?.action, matchId: context?.matchId, userId: socket.data.user?.id }, 'Auction 2.0 action failed');
  socket.emit('auction2:error', { code: 'auction2_action_failed', message: 'Auction action failed' });
}

/** A team talk is still to close: the matches after it have to be played again when it does. */
const revisionDue = (state: Auction2MatchState): boolean => nextTalkMs(state) !== null;
/** When the next talk closes, after the replay started. In the harness the talks close a few milliseconds apart, all inside the replay. */
const changeWindowEndMs = (state: Auction2MatchState): number => (
  FAST ? 15 * ((state.tournamentRevisions ?? 0) + 1) : nextTalkMs(state)?.closesMs ?? 0
);

/** What the table should be told after a transition, read off the state it produced. */
function eventAfter(
  before: Auction2MatchState,
  after: Auction2MatchState,
  fallback: Auction2StateEvent
): Auction2StateEvent {
  if (after.phase === 'finished') return { type: 'finished' };
  if (after.phase === 'tournament' && before.phase !== 'tournament') return { type: 'tournament_started' };
  if (after.phase === 'lot_result' && after.currentLot?.resolution
    && (before.phase !== 'lot_result' || before.currentLot?.lotId !== after.currentLot.lotId)) {
    return { type: 'lot_settled', resolution: after.currentLot.resolution };
  }
  if (after.phase === 'bidding' && after.currentLot && before.currentLot?.lotId !== after.currentLot.lotId) {
    return { type: 'lot_opened' };
  }
  return fallback;
}

// ── Timers ───────────────────────────────────────────────────────────────────

async function scheduleBots(state: Auction2MatchState, now: Date): Promise<void> {
  const lot = state.currentLot;
  if (state.phase !== 'bidding' || !lot?.clockEndsAt) return;
  const latest = Date.parse(lot.clockEndsAt) - BOT_CLOCK_MARGIN_MS;
  // A bot's pause runs from the last bid (or from the lot opening), not from this call: a manager dropping out
  // re-plans the others, and that must not make them start thinking all over again.
  const since = Date.parse(lot.bids[lot.bids.length - 1]?.placedAt ?? lot.startedAt);
  const from = Number.isFinite(since) ? since : now.getTime();
  await Promise.all(state.seats.filter(isComputerRun).map(async (seat) => {
    const decision = decideAuction2Bot(state, seat.seatId, BOT_TIMING);
    if (decision.action === 'wait') return;
    const dueAt = Math.max(now.getTime() + 20, Math.min(from + decision.delayMs, latest));
    await scheduleRealtimeTimer('auction2_bot', `${state.matchId}:${seat.seatId}`, new Date(dueAt), {
      kind: 'auction2_bot',
      matchId: state.matchId,
      lotId: lot.lotId,
      seatId: seat.seatId,
      stateVersion: state.version,
    });
  }));
  // A manager whose connection is gone does not make the table wait the clock out: his seat folds for him, a
  // moment after the lot opens (or after he dropped). The leader cannot fold; his bid stands.
  await Promise.all(state.seats.filter((seat) => awayFolds(state, seat)).map(async (seat) => {
    const since = Math.max(Date.parse(lot.startedAt), Date.parse(seat.awaySince ?? lot.startedAt));
    const dueAt = Math.max(now.getTime() + 20, (Number.isFinite(since) ? since : now.getTime()) + (lot.deal ? AWAY_DEAL_MS : AWAY_FOLD_MS));
    await scheduleRealtimeTimer('auction2_bot', `${state.matchId}:${seat.seatId}`, new Date(dueAt), {
      kind: 'auction2_bot', matchId: state.matchId, lotId: lot.lotId, seatId: seat.seatId, stateVersion: state.version,
    });
  }));
}

/** A person's seat that is to fold by itself on the open lot: he is away, still in the lot, and not leading it. */
function awayFolds(state: Auction2MatchState, seat: AuctionPlayer): boolean {
  const lot = state.currentLot;
  return Boolean(lot && state.phase === 'bidding' && !seat.isBot && seat.awaySince && isLiveBidder(seat, lot) && lot.highestBidderSeatId !== seat.seatId
    // The silent auction holds nobody up for long, and there a fold is for good: a short drop must not cost him his number.
    && !lot.silentFrom);
}

async function armBidClock(matchId: string, lotId: string, clockEndsAt: string): Promise<void> {
  await scheduleRealtimeTimer('auction2_clock', matchId, new Date(Date.parse(clockEndsAt) + BID_GRACE_MS), {
    kind: 'auction2_clock', matchId, lotId, clockEndsAt,
  });
}

/** Arms whatever the current phase is waiting for. Safe to call again for the same state (boot, reconnect). */
export async function scheduleAuction2Timers(
  state: Auction2MatchState,
  now: Date = new Date(),
  /**
   * `backup`: the caller read the state outside the match lock (a reconnect), so it may be a moment old.
   * The first lot can be brought forward while everyone waits; such a caller only fills in a missing
   * timer and never moves the one a ready table has already shortened.
   */
  options: { backup?: boolean } = {}
): Promise<void> {
  const advanceAt = (at: number, mode?: 'absent' | 'earlier') => scheduleRealtimeTimer(
    'auction2_advance', state.matchId, new Date(Math.max(at, now.getTime())), { kind: 'auction2_advance', matchId: state.matchId },
    mode === 'absent' ? { onlyIfAbsent: true } : mode === 'earlier' ? { onlyIfEarlier: true } : undefined
  );
  switch (state.phase) {
    case 'created':
      // The turn now being played, only ever brought forward: a save that arrives late must not restore the full turn of a
      // manager who has left. A timer left over from an earlier turn fires, sees that, and is set again from the match itself.
      if (packDraftOpen(state)) {
        await advanceAt(packTurnDueMs(state, BID_GRACE_MS), options.backup === true ? 'absent' : 'earlier');
        return;
      }
      // The first lot is only ever brought forward (a ready table). Two formation saves can reach this
      // point out of order, so neither may push the timer back to the longer wait.
      await advanceAt(firstLotAtMs(state), options.backup === true ? 'absent' : 'earlier');
      return;
    case 'bidding': {
      const lot = state.currentLot;
      if (!lot?.clockEndsAt) return;
      await armBidClock(state.matchId, lot.lotId, lot.clockEndsAt);
      await scheduleBots(state, now);
      return;
    }
    case 'lot_result':
      await advanceAt(Date.parse(state.currentLot?.updatedAt ?? state.updatedAt) + lotResultMs(state.currentLot));
      return;
    case 'tactics':
      // The league is next: have the transfer window's squads in memory by the time it starts.
      warmTransferMarket();
      await advanceAt(tacticsEndAtMs(state));
      return;
    case 'tournament':
      // First to the end of the change window, where the rest of the league is played; then to the end of the replay.
      await advanceAt(Date.parse(state.tournamentStartedAt ?? state.updatedAt) + (revisionDue(state) ? changeWindowEndMs(state) : tournamentMs(state)));
      return;
    case 'finished':
      return;
  }
}

async function afterSave(
  io: QuizballServer,
  saved: Auction2MatchState,
  event: Auction2StateEvent
): Promise<void> {
  emitState(io, saved, event);
  if (event.type === 'lot_settled') void planBotReactions(io, saved).catch((error) => botSilent(saved.matchId, error));
  // (At every step of the league: the server that began it may have gone since.)
  if (saved.phase === 'tournament') planLeagueEmotes(io, saved);
  if (saved.phase === 'finished') {
    await onFinished(io, saved);
    return;
  }
  await scheduleAuction2Timers(saved);
}

async function onFinished(io: QuizballServer, state: Auction2MatchState): Promise<void> {
  // The final state has already enabled Play Again. Release the old room while rewards
  // persist so ten players do not all wait for one another's account writes.
  const closingTable = state.origin === 'lobby' && state.sourceLobbyId
    ? teardownFinishedLobbyAuction(io, state).catch((error) => {
        logger.warn({ error, matchId: state.matchId, lobbyId: state.sourceLobbyId }, 'Failed to close the room of a finished friendly auction 2.0');
      })
    : undefined;
  // Before the rewards: their failure must not cost anyone their result.
  const ranked = await finishAuctionRank(state);
  const rewards = await persistFinishedAuction2Match(state, ranked);
  if (rewards) announceResult(io, state, rewards);
  await releaseAuctionReservations(state.matchId, 'finish');
  await closingTable;
  await detachRoom(io, state.matchId);
}

/**
 * Why a finished match paid this player no coins, when the reason is known: a "+0" with nothing next to it reads as a
 * fault. Nothing while the pay is still on its way, or when coins were paid.
 */
function coinsReasonOf(state: Auction2MatchState, userId: string, rewards: Auction2MatchRewards): 'guest' | 'friendly' | 'left' | 'daily_limit' | undefined {
  if ((rewards.coinsByUserId[userId] ?? 0) > 0) return undefined;
  const seat = findAuction2SeatByUserId(state, userId);
  // A practice table is the guest's table.
  if (seat?.isGuest || state.origin === 'practice') return 'guest';
  if (state.origin === 'lobby') return 'friendly';
  if (seat?.forfeited) return 'left';
  if (!rewards.persisted || rewards.unrecorded || rewards.waitingUserIds?.includes(userId)) return undefined;
  // With the Season 3 rewards on, a finished ranked match pays inside the day's ranked allowance, and nothing past it.
  return isRewardsEnabled() ? 'daily_limit' : undefined;
}

const finishedPayload = (state: Auction2MatchState, rank: number, userId: string, rewards: Auction2MatchRewards) => ({
  matchId: state.matchId,
  rank,
  coins: rewards.coinsByUserId[userId] ?? 0,
  auctionPoints: rewards.apByUserId ? (rewards.apByUserId[userId] ?? 0) : null,
  ...(rewards.persisted && !rewards.waitingUserIds?.includes(userId) ? {} : { payoutPending: true }),
  ...(coinsReasonOf(state, userId, rewards) ? { coinsReason: coinsReasonOf(state, userId, rewards) } : {}),
});

/** The lot after which a computer seat last reacted, by match: the room is not given two of them in a row. */
const botReactedAt = new Map<string, number>();

/** Bot seats react when something worth it has happened, a moment after the hammer. Cosmetic: nothing is saved, a lost timer loses nothing. */
const botSilent = (matchId: string, error: unknown) => logger.warn({ err: error, matchId }, 'A computer seat could not react');
/** The Toxic Cards a computer seat has at this table: none outside the ranks, as for everybody. */
const botEmotesAt = (state: Auction2MatchState, onSale: boolean) => (seat: AuctionPlayer): readonly Emote[] =>
  state.rated && seat.userId ? botToxicOf(seat.userId, onSale).emotes : [];
/** Bought emotes from one computer seat in a match (the longest of the three games). */
const BOT_EMOTES_PER_AUCTION = 10;
/** How far into the final one of its managers speaks. */
const FINAL_WORD_MS = 18_000;
const LEAGUE_WORD_LATE_MS = 3_000;
/** The leagues whose words wait on this server. Another may have them too: only one speaks (claimBotMoment). */
const leaguesPlanned = new Set<string>();

async function planBotReactions(io: QuizballServer, state: Auction2MatchState): Promise<void> {
  if (FAST) return;
  const emotes = botEmotesAt(state, await toxicOnSale());
  const lotIndex = state.currentLot?.lotIndex ?? 0;
  const quietFor = lotIndex - (botReactedAt.get(state.matchId) ?? -99);
  const wanted = state.seats.flatMap((seat) => {
    const reaction = botReaction(state, seat, quietFor, emotes(seat));
    return reaction ? [{ seat, ...reaction }] : [];
  }).sort((a, b) => a.delayMs - b.delayMs);
  // One, or two at a moment the whole room would laugh at.
  const sent = wanted.slice(0, wanted[0]?.big ? 2 : 1);
  for (const says of sent) showBotReaction(io, state, says, lotIndex);
}

function showBotReaction(io: QuizballServer, state: Auction2MatchState, { seat, kind, or = [], delayMs }: { seat: AuctionPlayer; kind: Auction2Reaction; or?: readonly Emote[]; delayMs: number }, aboutLot?: number): void {
  const { matchId, phase } = state;
  const free = AUCTION2_FREE_REACTIONS.includes(kind);
  const show = async () => {
    // The table may have moved on meanwhile.
    const now = await auction2StateStore.load(matchId);
    if (now?.phase !== phase || (aboutLot !== undefined && now.currentLot?.lotIndex !== aboutLot)) return;
    const said = free
      // (Two may laugh at one sale; two with the same word, or both shocked, is a give-away.)
      ? await claimBotWord(matchId, seat.seatId, [kind], { free: `lot-${aboutLot ?? 'none'}`, table: kind !== 'laugh' && kind !== 'applause' })
      : (await toxicOnSale()) && await claimBotWord(matchId, seat.seatId, [kind, ...or], { most: BOT_EMOTES_PER_AUCTION, table: true });
    if (!said) return;
    if (aboutLot !== undefined) {
      botReactedAt.set(matchId, aboutLot);
      if (botReactedAt.size > 2_000) for (const key of [...botReactedAt.keys()].slice(0, 1_000)) botReactedAt.delete(key);
    }
    // Under the name a page that knows the kind listens to, as for a player's own (handleAuction2React).
    io.to(room(matchId)).emit(free ? 'auction2:reaction' : 'auction2:emote', { matchId, seatId: seat.seatId, kind: said, at: new Date().toISOString() });
  };
  setTimeout(() => void show().catch((error: unknown) => botSilent(matchId, error)), delayMs).unref?.();
}

/** The league's words: as each matchday's table comes up, and once in the final. What is said is chosen then, from the league as it stands (a team talk changes the matches still to come). */
function planLeagueEmotes(io: QuizballServer, state: Auction2MatchState): void {
  if (FAST || !state.rated || !state.tournament || leaguesPlanned.has(state.matchId)) return;
  leaguesPlanned.add(state.matchId);
  if (leaguesPlanned.size > 2_000) for (const key of [...leaguesPlanned].slice(0, 1_000)) leaguesPlanned.delete(key);
  const emotesOf = botEmotesAt(state, true);
  if (!state.seats.some((seat) => seat.isBot && emotesOf(seat).length > 0)) return;
  const { matchId } = state;
  const timeline = auction2TimelineOf(state);
  const at = (matchday: number | null, elapsedMs: number) => {
    const dueInMs = Date.parse(state.tournamentStartedAt ?? state.updatedAt) + elapsedMs - Date.now();
    // Planned again by a server that has just started: what is past stays unsaid.
    if (dueInMs < -LEAGUE_WORD_LATE_MS) return;
    const speak = async () => {
      const now = await auction2StateStore.load(matchId);
      if (now?.phase !== 'tournament' || !leagueSeen(now, matchday, nextChangeMatchday(now)) || (matchday === null && nextHalfTime(now) === 'semi') || !(await claimBotMoment(matchId, `league-${matchday ?? 'final'}`))) return;
      await sayAsBot(io, now, (emotes) => botLeagueEmote(now, matchday, emotes));
    };
    setTimeout(() => void speak().catch((error: unknown) => botSilent(matchId, error)), Math.max(0, dueInMs)).unref?.();
  };
  for (const matchday of new Set(state.tournament.league.map((fixture) => fixture.matchday))) {
    at(matchday, auction2ChangeWindowMs(matchday, state.transferWindow?.matchday ?? null, timeline).opensMs - timeline.tableMs + 700);
  }
  // Which of the last matches go to penalties can still change with a team talk: asked at both of the times the final can start.
  if (state.tournament.semis?.length) at(null, finalStartsMs(state, true) + FINAL_WORD_MS);
  at(null, finalStartsMs(state, false) + FINAL_WORD_MS);
}

/** A computer seat's emote outside the hammer's moments. Cosmetic, like the reactions: it never fails. */
async function sayAsBot(io: QuizballServer, state: Auction2MatchState, choose: (emotesOf: (seat: AuctionPlayer) => readonly Emote[]) => Parameters<typeof showBotReaction>[2] | null): Promise<void> {
  if (FAST || !state.rated) return;
  try {
    const says = choose(botEmotesAt(state, await toxicOnSale()));
    if (says) showBotReaction(io, state, says);
  } catch (error) {
    botSilent(state.matchId, error);
  }
}

function announceResult(io: QuizballServer, state: Auction2MatchState, rewards: Auction2MatchRewards, except: ReadonlySet<string> = new Set()): void {
  for (const ranking of state.rankings ?? []) {
    if (ranking.isBot || !ranking.userId || except.has(ranking.userId)) continue;
    io.to(`user:${ranking.userId}`).emit('auction2:finished', finishedPayload(state, ranking.rank, ranking.userId, rewards));
  }
}

const UNSAVED_SWEEP_MS = 15_000;
const UNSAVED_BATCH = 10;
const UNSAVED_MAX_WAIT_MS = 10 * 60_000;

/** Finished tables whose result or rewards the database never took (it was away, the server died): saved from their kept state. */
export async function saveUnfinishedAuction2Results(io: QuizballServer): Promise<void> {
  const nowMs = Date.now();
  for (const matchId of await auction2StateStore.listDueUnsaved(nowMs, UNSAVED_BATCH)) {
    try {
      const state = await auction2StateStore.load(matchId);
      if (!state || state.phase !== 'finished') {
        if (!state) {
          logger.error({ matchId }, 'Auction 2.0: a finished match was never saved and its state is gone');
          await auction2StateStore.markSaved(matchId);
        } else {
          // Listed just before its end is written: that write may still be on its way.
          await auction2StateStore.retryUnsavedAt(matchId, nowMs + UNSAVED_SWEEP_MS);
        }
        continue;
      }
      // Rarer the longer it keeps failing.
      await auction2StateStore.retryUnsavedAt(matchId, nowMs + Math.min(UNSAVED_MAX_WAIT_MS, Math.max(UNSAVED_SWEEP_MS, (nowMs - Date.parse(state.updatedAt)) / 2)));
      const rewards = await persistFinishedAuction2Match(state, await finishAuctionRank(state));
      if (!rewards?.persisted) continue;
      // Whoever is at another table by now has the coins; news of the old one would land on the new one's screen.
      const elsewhere = new Set<string>();
      for (const { userId, isBot } of state.rankings ?? []) {
        if (userId && !isBot && await auction2StateStore.getActiveMatchIdForUser(userId).catch(() => null)) elsewhere.add(userId);
      }
      announceResult(io, state, rewards, elsewhere);
    } catch (error) {
      logger.warn({ error, matchId }, 'Auction 2.0: unsaved result could not be retried');
    }
  }
}

let stopUnsavedSweep: (() => void) | undefined;
let unsavedSweep: Promise<void> | undefined;

async function detachRoom(io: QuizballServer, matchId: string): Promise<void> {
  try {
    const sockets = await io.in(room(matchId)).fetchSockets();
    for (const socket of sockets) {
      if (socket.data.matchId === matchId) socket.data.matchId = undefined;
    }
    io.in(room(matchId)).socketsLeave(room(matchId));
    // Asked of the room itself: a friendly table's teardown may have emptied the other one already.
    io.in(ratingsRoom(matchId)).socketsLeave(ratingsRoom(matchId));
  } catch (error) {
    logger.warn({ error, matchId }, 'Auction 2.0: failed to detach sockets from finished match');
  }
}

export async function runAuction2ClockTimer(io: QuizballServer, payload: ClockTimer): Promise<void> {
  const context = engineContext();
  const result = await auction2StateStore.mutate<{ before: Auction2MatchState; saved: Auction2MatchState } | null>(
    payload.matchId,
    (current) => {
      const lot = current.currentLot;
      // A bid since this timer was set moved the deadline: that bid armed its own timer.
      if (current.phase !== 'bidding' || !lot || lot.lotId !== payload.lotId || lot.clockEndsAt !== payload.clockEndsAt) {
        return skipAuction2(null);
      }
      // The scheduler can pair an old firing with a newer payload: the lot closes once bids are no longer taken, never before.
      if (lot.clockEndsAt && context.now().getTime() < Date.parse(lot.clockEndsAt) + BID_GRACE_MS) return skipAuction2(null);
      return saveAuction2(applyClockExpiry(current, context), (saved) => ({ before: current, saved }));
    },
    { now: context.now, onMissingState: () => null, op: 'clock_timer' }
  );
  if (!result) {
    // This timer was stale or early. If it had replaced a newer one (a reconnect re-arming an older snapshot while a
    // bid moved the clock), nothing would be left to close the lot: arm the deadline the match has now.
    const current = await auction2StateStore.load(payload.matchId).catch(() => null);
    const lot = current?.currentLot;
    if (current?.phase === 'bidding' && lot?.clockEndsAt) {
      await armBidClock(current.matchId, lot.lotId, lot.clockEndsAt);
    }
    return;
  }
  await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
}

export async function runAuction2AdvanceTimer(io: QuizballServer, payload: AdvanceTimer): Promise<void> {
  const context = engineContext();
  warmTransferMarket();
  const peek = await auction2StateStore.load(payload.matchId);
  if (!peek || peek.phase === 'finished' || peek.phase === 'bidding') return;
  if (packDraftOpen(peek)) return playPackTurn(io, payload.matchId, context);
  // Read outside the match lock: the pool is cached and never depends on the match's own state.
  // A match from before the deck rules were numbered carries none: it keeps the deal it began with (rule 1).
  const pool = await auction2ContentService.getPoolByCategoryId(peek.category?.id, context.now(), payload.matchId, peek.seats.length, dealOf(peek));

  const result = await auction2StateStore.mutate<
    { kind: 'saved'; before: Auction2MatchState; saved: Auction2MatchState } | { kind: 'early'; state: Auction2MatchState } | null
  >(payload.matchId, (current) => {
    const nowMs = context.now().getTime();
    const slack = TIMER_SLACK_MS;
    if (current.phase === 'created' || current.phase === 'lot_result') {
      const dueAt = current.phase === 'created'
        ? firstLotAtMs(current)
        : Date.parse(current.currentLot?.updatedAt ?? current.updatedAt) + lotResultMs(current.currentLot);
      if (nowMs + slack < dueAt) return skipAuction2({ kind: 'early' as const, state: current });
      return saveAuction2(openNextLotOrFinish(current, pool, context), (saved) => ({ kind: 'saved' as const, before: current, saved }));
    }
    if (current.phase === 'tactics') {
      if (nowMs + slack < tacticsEndAtMs(current)) return skipAuction2({ kind: 'early' as const, state: current });
      return saveAuction2(prepareTransferWindow(beginTournament(current, context), context), (saved) => ({ kind: 'saved' as const, before: current, saved }));
    }
    if (current.phase === 'tournament') {
      const startedAt = Date.parse(current.tournamentStartedAt ?? current.updatedAt);
      if (revisionDue(current)) {
        if (nowMs + slack < startedAt + changeWindowEndMs(current)) return skipAuction2({ kind: 'early' as const, state: current });
        // The January window closes with its talk: the signings are made before the rest of the league is played again.
        // A window whose spins were never dealt before it closed signs nobody, bots included: none are dealt now.
        const window = current.transferWindow;
        const closing = window && nextChangeMatchday(current) === window.matchday ? closeTransferWindow(current) : prepareTransferWindow(current, context);
        return saveAuction2(reviseTournament(closing, context), (saved) => ({ kind: 'saved' as const, before: current, saved }));
      }
      const dueAt = startedAt + tournamentMs(current);
      if (nowMs + slack < dueAt) return skipAuction2({ kind: 'early' as const, state: current });
      return saveAuction2(finishAuction2Match(current, context), (saved) => ({ kind: 'saved' as const, before: current, saved }));
    }
    return skipAuction2(null);
  }, { now: context.now, onMissingState: () => null, op: 'advance_timer' });

  if (!result) return;
  if (result.kind === 'early') {
    await scheduleAuction2Timers(result.state);
    return;
  }
  await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
}

/** The turn's time has come and its manager has not blocked a pack himself: a computer seat makes its choice, a clock that ran out makes one for him. */
async function playPackTurn(io: QuizballServer, matchId: string, context: ResolvedAuctionEngineContext): Promise<void> {
  const result = await auction2StateStore.mutate<{ saved: Auction2MatchState } | { waiting: Auction2MatchState } | null>(matchId, (current) => {
    const ban = packBanFor(current);
    if (!ban || context.now().getTime() + TIMER_SLACK_MS < packTurnDueMs(current, BID_GRACE_MS)) return skipAuction2({ waiting: current });
    return saveAuction2(applyPackBan(current, ban.seatId, ban.slug, DRAFT_CLOCKS, context), (saved) => ({ saved }));
  }, { now: context.now, onMissingState: () => null, op: 'pack_turn' });
  if (!result) return;
  if ('waiting' in result) {
    // Blocked meanwhile, or not due yet: whatever the match waits for now.
    await scheduleAuction2Timers(result.waiting);
    return;
  }
  await afterPackBan(io, result.saved);
}

async function afterPackBan(io: QuizballServer, saved: Auction2MatchState): Promise<void> {
  await afterSave(io, saved, { type: 'sync' });
  if (packDraftOpen(saved)) return;
  // The pack is settled, and with it the deck: written down for its players' next tables. Nothing waits on it.
  void writeDownDeal(saved, saved.seats.flatMap((seat) => (!seat.isBot && seat.userId ? [seat.userId] : [])), new Date());
}

async function getPresenceStrict(matchId: string, userId: string): Promise<number | null> {
  if (!auction2StateStore.getPresence) return null;
  return auction2StateStore.getPresence(matchId, userId);
}

async function ensurePresenceStrict(matchId: string, userId: string): Promise<number | null> {
  if (!auction2StateStore.ensurePresence) return null;
  return auction2StateStore.ensurePresence(matchId, userId);
}

async function bumpPresenceSafe(matchId: string, userId: string): Promise<number | null> {
  if (!auction2StateStore.bumpPresence) return null;
  return auction2StateStore.bumpPresence(matchId, userId).catch((error) => {
    logger.warn({ err: error, matchId, userId }, 'Auction 2.0: failed to bump presence generation');
    return null;
  });
}

export async function runAuction2BotTimer(io: QuizballServer, payload: BotTimer): Promise<void> {
  const context = engineContext();
  type BotMutResult =
    | { kind: 'saved'; before: Auction2MatchState; saved: Auction2MatchState; amount: number | null; back?: boolean }
    | { kind: 'check_presence'; userId: string }
    | null;

  let result = await auction2StateStore.mutate<BotMutResult>(payload.matchId, async (current) => {
    // Planned against an older state: whoever changed it re-planned every bot.
    if (current.version !== payload.stateVersion || current.currentLot?.lotId !== payload.lotId) return skipAuction2(null);
    // Past the deadline the lot is closed to everyone, a bot included, even if the clock timer has yet to run.
    const closesAt = current.currentLot?.clockEndsAt;
    if (!closesAt || context.now().getTime() > Date.parse(closesAt)) return skipAuction2(null);
    const absent = current.seats.find((seat) => seat.seatId === payload.seatId && awayFolds(current, seat));
    if (absent) {
      if (absent.userId) {
        // Fast path: if Redis presence already advanced past awayPresenceGen, restore the reconnected manager immediately (<1ms).
        if (absent.awayPresenceGen !== undefined) {
          const currentGen = await getPresenceStrict(current.matchId, absent.userId);
          if (currentGen !== null && currentGen !== absent.awayPresenceGen) {
            return saveAuction2(applyAway(current, absent.seatId, false, context), (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null, back: true }));
          }
        }
        // Before folding an away human seat, release the match lock first and verify live socket presence outside the lock
        // (protects both mixed-version rolling deploys and missing/expired generations without ever holding the lock on fetchSockets()).
        return skipAuction2({ kind: 'check_presence' as const, userId: absent.userId });
      }
      return saveAuction2(applyOut(current, payload.seatId, context), (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null }));
    }
    const decision = decideAuction2Bot(current, payload.seatId, BOT_TIMING);
    if (decision.action === 'wait') return skipAuction2(null);
    try {
      if (decision.action === 'deal') {
        return saveAuction2(
          applyDeal(current, payload.seatId, decision.pick, context),
          (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null })
        );
      }
      if (decision.action === 'out') {
        return saveAuction2(
          applyOut(current, payload.seatId, context),
          (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null })
        );
      }
      return saveAuction2(
        applyBid(current, payload.seatId, decision.amount, context),
        (saved) => ({ kind: 'saved' as const, before: current, saved, amount: decision.amount as number | null })
      );
    } catch (error) {
      logger.warn({ err: error, error, matchId: payload.matchId, seatId: payload.seatId }, 'Auction 2.0 bot bid rejected');
      return skipAuction2(null);
    }
  }, { now: context.now, onMissingState: () => null, op: 'bot_timer' });

  // Phase 2: check cross-replica presence OUTSIDE the match lock, fenced by an initialized presence generation before fetchSockets().
  if (result?.kind === 'check_presence') {
    const checkUserId = result.userId;
    const genBeforeFetch = await ensurePresenceStrict(payload.matchId, checkUserId);
    const present = await userIsPresent(io, payload.matchId, checkUserId);
    if (!present && genBeforeFetch !== null) {
      const genAfterFetch = await getPresenceStrict(payload.matchId, checkUserId);
      // A reconnect occurred while fetchSockets() ran: let the reconnect win without folding.
      if (genAfterFetch !== genBeforeFetch) return;
    }
    result = await auction2StateStore.mutate<BotMutResult>(payload.matchId, async (current) => {
      if (current.version !== payload.stateVersion || current.currentLot?.lotId !== payload.lotId) return skipAuction2(null);
      const closesAt = current.currentLot?.clockEndsAt;
      if (!closesAt || context.now().getTime() > Date.parse(closesAt)) return skipAuction2(null);
      const absent = current.seats.find((seat) => seat.seatId === payload.seatId && awayFolds(current, seat));
      if (!absent || absent.userId !== checkUserId) return skipAuction2(null);
      if (present) {
        return saveAuction2(applyAway(current, absent.seatId, false, context), (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null, back: true }));
      }
      if (genBeforeFetch !== null) {
        const latestGen = await getPresenceStrict(current.matchId, checkUserId);
        if (latestGen !== genBeforeFetch) return skipAuction2(null);
        return saveAuction2(
          applyOut(current, payload.seatId, context),
          (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null }),
          { presenceFence: { matchId: current.matchId, userId: checkUserId, expected: genBeforeFetch }, onPresenceChanged: () => null }
        );
      }
      return saveAuction2(applyOut(current, payload.seatId, context), (saved) => ({ kind: 'saved' as const, before: current, saved, amount: null }));
    }, { now: context.now, onMissingState: () => null, op: 'bot_timer_away' });
  }

  if (!result || result.kind !== 'saved') return;
  // In the silent auction the table is told that a manager has written, never what (nor that it was nothing).
  await afterSave(io, result.saved, eventAfter(result.before, result.saved, result.back ? { type: 'back', seatId: payload.seatId } : result.before.currentLot?.silentFrom ? { type: 'sealed', seatId: payload.seatId } : result.amount === null
    ? { type: 'out', seatId: payload.seatId }
    : { type: 'bid', seatId: payload.seatId, amount: result.amount }));
}

// ── Starting a match ─────────────────────────────────────────────────────────

/** A friendly table: the people in the room, by the ranked rules, but for what its host set otherwise. */
export interface Auction2FriendlyTable {
  /** Null: the host chose none, and the table settles its pack by blocking, as in ranked. */
  packSlug: string | null;
  startingBudget: number;
  bidClockMs: number;
  /** The clocks after a bid, and in a duel: the ranked ones, at the pace of the host's opening clock. */
  raiseClockMs: number;
  duelClockMs: number;
  managers: boolean;
  silentAuction: boolean;
  /** The January transfer window (ranked has none). */
  transfers: boolean;
  hostUserId: string;
  /** What the host chose of the tournament format (rounds, semi-finals); the rest is the default for the table. */
  format?: { rounds?: 1 | 2; semis?: boolean };
  /** The packs this table's host may put on it (paid Auction packs). Absent: every pack. */
  usablePacks?: (slug: string) => boolean;
  lobbyLockToken?: string;
}

/** How a match's deck is dealt, from its own state: the same answer at every rebuild of its pool. */
const dealOf = (match: Pick<Auction2MatchState, 'deckRule' | 'avoidCardKeys'>): Auction2MatchDeal => ({ rule: match.deckRule ?? 1, avoid: match.avoidCardKeys });

/** Writes a new table's deal down for its players' next tables. It can fail; it can never fail the table. */
async function writeDownDeal(match: Auction2MatchState, humanUserIds: readonly string[], now: Date): Promise<void> {
  try {
    const packId = match.category?.id;
    if (!packId) return;
    const pool = await auction2ContentService.getPlayerPoolByCategoryId(packId, now, match.matchId, match.seats.length, dealOf(match));
    // Only a pack deals a deck (it comes with a reserve). A legacy category puts up its whole pool: nothing to write down.
    if (pool.reserve) await rememberAuction2Deal(humanUserIds, packId, pool);
  } catch (error) {
    logger.warn({ err: error, matchId: match.matchId }, 'Auction 2.0: the deal of a new table was not written down');
  }
}

export async function startAuction2MatchForHumans(
  io: QuizballServer,
  input: StartAuctionMatchForHumansInput & { friendly?: Auction2FriendlyTable },
  options: AuctionStartAiMatchOptions = {}
): Promise<Auction2MatchState> {
  const friendly = input.friendly;
  const seatCount = friendly ? input.humanPlayers.length : AUCTION2_SEAT_COUNT;
  if (friendly && (seatCount < 2 || seatCount > AUCTION2_FRIENDLY_MAX_SEATS)) {
    throw new Error(`A friendly auction needs 2 to ${AUCTION2_FRIENDLY_MAX_SEATS} players`);
  }
  if (input.humanPlayers.length < 1 || input.humanPlayers.length > seatCount) {
    throw new Error(`Auction match requires 1 to ${seatCount} human players`);
  }
  const context = engineContext(options.context);
  // Throws when no category can fill four squads: the caller reports "content unavailable".
  // A pack kept for one country or language is drawn only when everyone at the table belongs to it. Guests have no profile: unknown.
  let category: Auction2ResolvedPool['category'] & { drawnFrom?: string[] };
  /** The packs the table settles between (auction2.pack-draft); none at a friendly table whose host chose one. */
  let draftPacks: Auction2ResolvedPool['category'][] | null = null;
  // What these players were dealt in their last matches: the table is dealt another pack (unless its host chose one),
  // and its deck around those cards.
  const humanUserIds = input.humanPlayers.map((player) => player.userId);
  const recent = await recentAuction2Deals(humanUserIds);
  if (friendly) {
    if (!friendly.packSlug) {
      draftPacks = await auction2ContentService.pickDraftPacks(
        packDraftSize(seatCount), context.random, context.now(), await auction2ContentService.listAudienceMembers(humanUserIds),
        recent.lastPackIds, { seatCount, usable: friendly.usablePacks }
      );
    }
    const chosen = draftPacks?.[0]
      ?? (await auction2ContentService.pickFriendlyPool(friendly.packSlug, seatCount, context.now(), friendly.usablePacks))?.category;
    if (!chosen) throw new Auction2NoPlayableCategoryError();
    category = chosen;
  } else {
    const members = await auction2ContentService.listAudienceMembers(humanUserIds);
    draftPacks = await auction2ContentService.pickDraftPacks(packDraftSize(seatCount), context.random, context.now(), members, recent.lastPackIds);
    if (draftPacks) {
      [category] = draftPacks;
    } else {
      // Fewer packs live than a draft needs: one is drawn for the table.
      const drawn = await auction2ContentService.pickRankedPool(context.random, context.now(), members, recent.lastPackIds);
      category = { ...drawn.category, ...(drawn.drawnFrom?.length ? { drawnFrom: drawn.drawnFrom } : {}) };
    }
  }
  const matchId = context.createId('match');
  const botCount = seatCount - input.humanPlayers.length;

  if (options.stillWanted && !await options.stillWanted()) throw new AuctionPracticeStartAbandonedError();
  const rated = (input.origin ?? 'queue') === 'queue' && !options.unrated && auctionRankedOn();
  const persistentBots = botCount === 0 ? [] : await reserveAuctionPersistentBots({
    matchId,
    count: botCount,
    humanUserIds: input.humanPlayers.map((player) => player.userId),
    rated,
  });
  // A rated table seats roster players only: a one-off seat would never have a rank, a profile or a history.
  // Short of them (the whole roster busy), the table is not played, like any table the rank layer cannot admit.
  if (rated && persistentBots.length < botCount) {
    if (persistentBots.length > 0) await releaseAuctionReservations(matchId, 'seating_failed');
    throw new AuctionRankedAdmissionError(matchId);
  }
  // A rated table's roster bots count their match for the day once the table is on (once).
  let counted = false;
  const countRatedBots = async () => {
    if (!rated || counted) return;
    counted = true;
    await countRatedAuctionBots(matchId, persistentBots.flatMap((bot) => (bot.userId ? [bot.userId] : [])));
  };
  const ephemeralBots = await generateAuctionBotProfiles(botCount - persistentBots.length);
  const bots = options.anonymousBots
    ? anonymizeAuctionBots(matchId, [...persistentBots, ...ephemeralBots])
    : [...persistentBots, ...ephemeralBots];

  let saved: Auction2MatchState;
  try {
    const managers = dressAuctionManagers(await dressAuctionBots(bots, Boolean(options.anonymousBots)));
    const [humans, dressedBots] = await Promise.all([
      resolveHumanAvatars(input.humanPlayers).then((players) => (rated ? withAuctionRank(players) : players)),
      // A rated table shows a computer player's rank as anybody's: none until its placement games are played.
      rated && !options.anonymousBots ? withAuctionRank(managers) : managers,
    ]);
    // Managers are auctioned only when the pack has one for every seat (and a friendly table's host has not turned them off).
    const hasManagers = async (packId: string) => (friendly?.managers ?? true) && (await auction2ContentService.listManagers(packId, context.now())).length >= seatCount;
    const made = createAuction2Match({
      matchId,
      humans,
      bots: dressedBots,
      locale: input.locale,
      origin: input.origin ?? 'queue',
      sourceLobbyId: input.sourceLobbyId,
      avoidCardKeys: recent.avoidCardKeys,
      category: { id: category.id, slug: category.slug, title: category.title, ...(category.drawnFrom ? { drawnFrom: category.drawnFrom } : {}) },
      managers: await hasManagers(category.id),
      seatCount,
      silentAuction: friendly ? friendly.silentAuction : true,
      lastDeal: config.AUCTION_LAST_DEAL_ENABLED,
      chanceEngine: config.AUCTION_CHANCE_ENGINE_ENABLED,
      ...(friendly ? { hostUserId: friendly.hostUserId, startingBudget: friendly.startingBudget, transfers: friendly.transfers } : {}),
      // A shorter clock once a lot has a bid, and a shorter one still in a duel, at every table. The harness plays on its
      // own fast clock; a host's clock would slow it to real time.
      ...(friendly && !FAST
        ? { bidClockMs: friendly.bidClockMs, raiseClockMs: friendly.raiseClockMs, duelClockMs: friendly.duelClockMs }
        : { raiseClockMs: RAISE_CLOCK_MS, duelClockMs: DUEL_CLOCK_MS }),
      // Ranked never carries a format: it always plays the default for its table.
      ...(friendly ? { format: auction2FormatOf(seatCount, friendly.format) } : {}),
      context,
    });
    // A friendly table has no search screen to be introduced on (see beforeStartEvents): its own state says until when its managers are.
    const introMs = friendly && !FAST && seatCount <= AUCTION2_INTRO_MAX_SEATS ? AUCTION2_FRIENDLY_INTRO_MS : null;
    const startMs = context.now().getTime() + (introMs ?? FIRST_LOT_DELAY_MS);
    const timed: Auction2MatchState = friendly
      ? { ...made, firstLotAt: new Date(startMs + FORMATION_PICK_MS).toISOString(), ...(introMs === null ? {} : { introEndsAt: new Date(startMs).toISOString() }) }
      : made;
    const created = draftPacks
      ? withPackDraft(
        timed,
        await Promise.all(draftPacks.map(async ({ id, slug, title }) => ({ id, slug, title, managers: await hasManagers(id) }))),
        startMs,
        DRAFT_CLOCKS,
        context
      )
      : timed;
    const dealt = options.anonymousBots ? created : { ...created, seats: await withSeatCards(matchId, created.seats) };
    const guests = new Set(input.humanPlayers.filter((player) => player.isGuest).map((player) => player.userId));
    const [emotes, moments] = await Promise.all([
      ownedAuctionEmotes(input.humanPlayers.filter((player) => everyoneTests || !player.isGuest).map((player) => player.userId)),
      momentsService.forSeats(dealt.seats.filter((seat) => rated || everyoneTests || !seat.isBot).map((seat) => ({ userId: seat.userId ?? seat.seatId, bot: seat.isBot, guest: guests.has(seat.userId ?? '') })), AUCTION_MOMENTS),
    ]);
    const seated = {
      ...dealt,
      seats: dealt.seats.map((seat) => {
        const own = seat.isBot || !seat.userId ? undefined : emotes.get(seat.userId);
        const plays = moments.get(seat.userId ?? seat.seatId);
        return own?.length || plays ? { ...seat, ...(own?.length ? { emotes: own } : {}), ...(plays ? { moments: plays } : {}) } : seat;
      }),
    };
    const initial: Auction2MatchState = rated ? { ...seated, rated: true } : seated;
    if (options.stillWanted && !await options.stillWanted()) throw new AuctionPracticeStartAbandonedError();
    if (options.claimSeating && !options.claimSeating()) throw new AuctionPracticeStartAbandonedError();
    const rosterElo = new Map(persistentBots.flatMap((bot) => (bot.userId && bot.elo !== undefined
      ? [[bot.userId, { elo: bot.elo, skill: bot.botProfile?.baseSkill ?? 0.5 }] as const] : [])));
    // A rated table is rated or not played.
    if (rated && !(await admitAuctionTable(initial, rosterElo))) throw new AuctionRankedAdmissionError(matchId);
    try {
      saved = await auction2StateStore.save(initial, { now: context.now(), claimKey: options.claimKey, lobbyLockToken: friendly?.lobbyLockToken });
    } catch (error) {
      // Not started (a lost claim, Redis away): the admission goes too, or it would wait hours as a match nobody plays.
      if (rated && !(await auction2StateStore.load(matchId).catch(() => initial))) {
        await withdrawAuctionTable(matchId).catch((e) => logger.warn({ err: e, matchId }, 'Auction 2.0: unstarted table still admitted; closed as no contest later'));
      }
      throw error;
    }
  } catch (error) {
    // Saved after all (a failure after the write, e.g. its indexes): the table is on, its bots stay seated and count.
    // Unknown (the lookup failed): they stay reserved for the sweeper to judge. Not saved: released at once.
    const live = persistentBots.length > 0 ? await auction2StateStore.load(matchId).catch(() => undefined) : null;
    if (live) await countRatedBots();
    else if (live === null && persistentBots.length > 0) await releaseAuctionReservations(matchId, 'seating_failed');
    throw error;
  }

  await countRatedBots();
  // The table is on: its deal is written down for its players, for their next tables. Nothing waits on it.
  // (A table that settles its pack first has no deal yet: see afterPackBan.)
  if (!packDraftOpen(saved)) void writeDownDeal(saved, humanUserIds, context.now());
  for (const player of input.humanPlayers) {
    await attachUserSocketsToAuctionMatch(io, player.userId, saved.matchId, input.sourceSocket);
    // After the table's room (a page opened between the two is in both) and before anything is sent to either.
    if (seesOpenRatings(player.userId)) {
      if (input.sourceSocket?.data.user?.id === player.userId) await input.sourceSocket.join(ratingsRoom(saved.matchId));
      else await io.in(`user:${player.userId}`).socketsJoin(ratingsRoom(saved.matchId));
    }
    await bumpPresenceSafe(saved.matchId, player.userId);
  }
  // A matched manager who is already gone starts his grace clock now, not at his first missed lot.
  await Promise.all(input.humanPlayers.map((player) => armDisconnectIfAbsent(io, saved.matchId, player.userId)));

  const prematch = options.beforeStartEvents?.({ roomIntro: true, matchId: saved.matchId, formation: saved.formation, seats: saved.seats });
  if (prematch && Number.isFinite(prematch.countdownEndsAtMs) && !FAST) {
    // The clients are introducing the managers: the first lot waits for it to end.
    saved = await auction2StateStore.mutate(saved.matchId, (current) => saveAuction2(
      packDraftOpen(current)
        ? startPackDraftAt(current, prematch.countdownEndsAtMs, DRAFT_CLOCKS)
        : { ...current, firstLotAt: new Date(prematch.countdownEndsAtMs + FORMATION_PICK_MS).toISOString() },
      (next) => next
    ), { now: context.now, op: 'prematch_countdown' });
  }

  const startedAt = new Date().toISOString();
  for (const player of input.humanPlayers) {
    trackAuctionMatchStarted({
      userId: player.userId,
      matchId: saved.matchId,
      origin: saved.origin ?? 'queue',
      humanCount: input.humanPlayers.length,
      botCount: bots.length,
      locale: input.locale,
      formation: saved.formation,
      occurredAt: startedAt,
    });
  }

  emitState(io, saved, { type: 'match_started' });
  // Whoever has bought emotes is told so: they are his alone to see unlocked.
  for (const seat of saved.seats) {
    if (seat.emotes?.length && seat.userId) {
      io.to(`user:${seat.userId}`).emit('auction2:state', {
        matchId: saved.matchId, state: stateFor(saved, seat.userId), stateVersion: saved.version,
        serverNow: new Date().toISOString(), event: { type: 'sync' }, own: ownChoices(saved, seat),
      });
    }
  }
  await scheduleAuction2Timers(saved);
  return saved;
}

// ── Manager actions ──────────────────────────────────────────────────────────

function requireUserId(socket: QuizballSocket): string {
  const userId = socket.data.user?.id;
  if (!userId) throw new Auction2ActionError('auction2_auth_required', 'Sign in to play');
  return userId;
}

function requireOpenLotFor(state: Auction2MatchState, userId: string, lotId: string, now: Date) {
  const seat = findAuction2SeatByUserId(state, userId);
  if (!seat) throw new Auction2ActionError('auction2_not_in_match', 'You are not seated in this auction');
  if (seat.forfeited) throw new Auction2ActionError('auction2_forfeited', 'You have left this auction');
  const lot = state.currentLot;
  if (state.phase !== 'bidding' || !lot || lot.lotId !== lotId) {
    throw new Auction2ActionError('auction2_lot_closed', 'This lot is closed');
  }
  if (lot.clockEndsAt && now.getTime() > Date.parse(lot.clockEndsAt) + BID_GRACE_MS) {
    throw new Auction2ActionError('auction2_lot_closed', 'This lot is closed');
  }
  return seat;
}

export async function handleAuction2Bid(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2BidPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const result = await auction2StateStore.mutate(input.matchId, (current) => {
      const seat = requireOpenLotFor(current, userId, input.lotId, context.now());
      // A page from before the silent auction shows it as any lot: its opening bid must not become his one number.
      if (current.currentLot?.silentFrom && !input.sealed) throw new Auction2ActionError('auction2_bid_failed', 'Reload the page to take part in the silent auction');
      if (current.currentLot?.deal) throw new Auction2ActionError('auction2_bid_failed', 'There is nobody to bid against: choose one of the two cards');
      refuseBidWithReason(current, seat, input.amount);
      return saveAuction2(applyBid(back(current, seat, context, socket), seat.seatId, input.amount, context), (saved) => ({
        before: current, saved, seatId: seat.seatId,
      }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'bid',
    });
    const sealed = Boolean(result.before.currentLot?.silentFrom);
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, sealed
      ? { type: 'sealed', seatId: result.seatId }
      : { type: 'bid', seatId: result.seatId, amount: input.amount }));
    if (sealed) confirmChoice(socket, result.saved, result.seatId);
  } catch (error) {
    emitError(socket, error, { action: 'bid', matchId: input.matchId });
  }
}

/**
 * Why a bid cannot be taken, said in a code of its own, so the screen can tell the manager what happened instead of
 * "that did not go through". The engine refuses the same bids; this only names the reason first.
 */
function refuseBidWithReason(state: Auction2MatchState, seat: AuctionPlayer, amount: number): void {
  const lot = state.currentLot;
  if (!lot) return;
  if (!lot.eligibleSeatIds.includes(seat.seatId) || !seatNeeds(seat, lot.positionGroup)) {
    throw new Auction2ActionError('auction2_bid_not_needed', 'You do not need this position');
  }
  if (lot.outSeatIds.includes(seat.seatId)) {
    throw lot.pricedOutSeatIds?.includes(seat.seatId)
      ? new Auction2ActionError('auction2_bid_priced_out', 'The price has passed your maximum', { max: maxBidFor(seat) })
      : new Auction2ActionError('auction2_bid_folded', 'You folded on this lot');
  }
  if (lot.sealed?.[seat.seatId]) throw new Auction2ActionError('auction2_bid_sealed', 'Your number is already written');
  if (lot.highestBidderSeatId === seat.seatId) throw new Auction2ActionError('auction2_bid_leader', 'You already have the highest bid');
  if (amount > maxBidFor(seat)) throw new Auction2ActionError('auction2_bid_too_high', 'Above your maximum bid', { max: maxBidFor(seat) });
  if (amount < minBidFor(lot)) throw new Auction2ActionError('auction2_bid_too_low', 'Somebody has already bid more', { min: minBidFor(lot) });
}

/** Anything a manager does himself shows he is here: a seat still marked away (a reconnect the mark lost a race to) is his again. */
const back = (state: Auction2MatchState, seat: AuctionPlayer, context: ResolvedAuctionEngineContext, socket: QuizballSocket): Auction2MatchState => (
  // Not when his connection went while this waited for the table: then the mark is right.
  seat.awaySince && !socket.disconnected ? applyAway(state, seat.seatId, false, context) : state
);

function requireSeat(state: Auction2MatchState, userId: string) {
  const seat = findAuction2SeatByUserId(state, userId);
  if (!seat) throw new Auction2ActionError('auction2_not_in_match', 'You are not seated in this auction');
  if (seat.forfeited || seat.leftReplay) throw new Auction2ActionError('auction2_forfeited', 'You have left this auction');
  return seat;
}

const ELSEWHERE_CHECK_MS = 1_000;

/**
 * One rated match at a time: the league still running here takes no more choices from someone playing another match.
 * Asked before the table is locked, and only for a moment: a slow answer must not use up anybody's seconds to choose.
 */
async function refuseChoiceFromElsewhere(matchId: string, userId: string, code: string): Promise<void> {
  const state = await auction2StateStore.load(matchId).catch(() => null);
  if (state?.phase !== 'tournament' || state.origin !== 'queue') return;
  let timer: NodeJS.Timeout | undefined;
  const busy = await Promise.race([
    Promise.all([userSessionGuardService.resolveState(userId), roomRepo.liveMatchForUser(userId)])
      .then(([session, room]) => Boolean(session.activeMatchId || room), () => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ELSEWHERE_CHECK_MS); }),
  ]);
  clearTimeout(timer);
  if (busy) throw new Auction2ActionError(code, 'You are playing another match');
}

/**
 * Everyone has locked a formation in: the first lot comes forward. Never to
 * before the formation screen itself has opened, so the pre-match sequence
 * still plays in full, and only on the "ready" that completes the table.
 */
function openFirstLotEarly(before: Auction2MatchState, picked: Auction2MatchState, nowMs: number): Auction2MatchState {
  // While the packs are being blocked nobody's "ready" opens anything: the last block looks at who is.
  if (packDraftOpen(picked) || everyoneFormationReady(before) || !everyoneFormationReady(picked)) return picked;
  const dueAt = firstLotAtMs(picked);
  const earlyAt = Math.max(nowMs, dueAt - FORMATION_PICK_MS) + FORMATION_READY_LEAD_MS;
  return earlyAt < dueAt ? { ...picked, firstLotAt: new Date(earlyAt).toISOString() } : picked;
}

export async function handleAuction2BanPack(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2BanPackPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const saved = await auction2StateStore.mutate(input.matchId, (current) => {
      const seat = requireSeat(current, userId);
      // A second tap, or one the clock was faster than: the table has moved on, and he is shown how.
      if (packDraftSeat(current)?.seatId !== seat.seatId || !packDraftOpen(current)) {
        throw new Auction2ActionError('auction2_pack_not_your_turn', 'It is not your turn to block a pack');
      }
      // Before his turn has opened, or after its clock ran out (the block is then the clock's to make, however late it fires).
      const nowMs = context.now().getTime();
      if (nowMs + TIMER_SLACK_MS < Date.parse(current.packDraft.turnStartsAt) || nowMs > Date.parse(current.packDraft.turnEndsAt) + BID_GRACE_MS) {
        throw new Auction2ActionError('auction2_pack_not_your_turn', 'It is not your turn to block a pack');
      }
      return saveAuction2(applyPackBan(back(current, seat, context, socket), seat.seatId, input.slug, DRAFT_CLOCKS, context), (next) => next);
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'ban_pack',
    });
    await afterPackBan(io, saved);
  } catch (error) {
    emitError(socket, error, { action: 'ban_pack', matchId: input.matchId });
  }
}

export async function handleAuction2Formation(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2FormationPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const refuseSuperseded = supersededCheck(socket, input.matchId, userId);
    const result = await saveChoiceInOrder(input.matchId, userId, Promise.resolve(), () => auction2StateStore.mutate(input.matchId, async (current) => {
      const seat = requireSeat(current, userId);
      await refuseSuperseded();
      const picked = applyFormation(back(current, seat, context, socket), seat.seatId, input.formation, input.ready ?? false, context);
      return saveAuction2(openFirstLotEarly(current, picked, context.now().getTime()), (saved) => ({ before: current, saved }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'formation',
    }));
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
  } catch (error) {
    emitError(socket, error, { action: 'formation', matchId: input.matchId });
  }
}

export async function handleAuction2Lineup(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2LineupPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const refuseSuperseded = supersededCheck(socket, input.matchId, userId);
    const result = await saveChoiceInOrder(input.matchId, userId, Promise.resolve(), () => auction2StateStore.mutate(input.matchId, async (current) => {
      const seat = requireSeat(current, userId);
      await refuseSuperseded();
      return saveAuction2(applyLineup(back(current, seat, context, socket), seat.seatId, input.formation, input.order, context), (saved) => ({ before: current, saved }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'lineup',
    }));
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
  } catch (error) {
    emitError(socket, error, { action: 'lineup', matchId: input.matchId });
  }
}

export async function handleAuction2Tactic(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2TacticPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const refuseSuperseded = supersededCheck(socket, input.matchId, userId);
    const check = refuseChoiceFromElsewhere(input.matchId, userId, 'auction2_busy_elsewhere');
    const result = await saveChoiceInOrder(input.matchId, userId, check, () => auction2StateStore.mutate(input.matchId, async (current) => {
      const seat = requireSeat(current, userId);
      await refuseSuperseded();
      return saveAuction2(prepareTransferWindow(applyTactic(back(current, seat, context, socket), seat.seatId, input.tactic, input.ready, context), context), (saved) => ({ before: current, saved, seatId: seat.seatId }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'tactic',
    }));
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
    if (result.saved.phase === 'tournament') confirmChoice(socket, result.saved, result.seatId);
  } catch (error) {
    emitError(socket, error, { action: 'tactic', matchId: input.matchId });
  }
}

/** The pick as the server now holds it, to him alone (the table learns nothing until the window closes). */
function confirmChoice(socket: QuizballSocket, saved: Auction2MatchState, seatId: string): void {
  const seat = saved.seats.find((entry) => entry.seatId === seatId);
  if (!seat) return;
  socket.emit('auction2:state', {
    matchId: saved.matchId, state: stateFor(saved, seat.userId), stateVersion: saved.version,
    serverNow: new Date().toISOString(), event: { type: 'sync' }, own: ownChoices(saved, seat),
  });
}

/**
 * A choice that waited for the table while its connection went and the manager came back on another one (maybe on the
 * other server) must not replace what he chose there. Call it when the choice arrives, and the result under the lock.
 */
function supersededCheck(socket: QuizballSocket, matchId: string, userId: string): () => Promise<void> {
  const presence = () => getPresenceStrict(matchId, userId).catch(() => null);
  const arrived = presence();
  return async () => {
    if (!socket.disconnected) return;
    const [then, now] = await Promise.all([arrived, presence()]);
    // Unknown counts as superseded: he is not here to miss it, and a newer choice may be saved.
    if (then === null || then !== now) throw new Auction2ActionError('auction2_choice_superseded', 'You have since come back on another connection');
  };
}

const choicesUnderWay = new Map<string, Promise<void>>();

/** A manager's choices are saved in the order he made them: the check and the wait for the table before each take their own time, and the last choice has to win. */
function saveChoiceInOrder<T>(matchId: string, userId: string, check: Promise<void>, save: () => Promise<T>): Promise<T> {
  const key = `${matchId}:${userId}`;
  // Its refusal is handled in turn, by `run`.
  check.catch(() => undefined);
  const run = (choicesUnderWay.get(key) ?? Promise.resolve()).then(() => check).then(save);
  const settled = run.then(() => undefined, () => undefined);
  choicesUnderWay.set(key, settled);
  void settled.then(() => { if (choicesUnderWay.get(key) === settled) choicesUnderWay.delete(key); });
  return run;
}

/** January transfer window: a manager's signing (or none). He may change it until the window closes. */
export async function handleAuction2Transfer(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2TransferPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const refuseSuperseded = supersededCheck(socket, input.matchId, userId);
    const check = refuseChoiceFromElsewhere(input.matchId, userId, 'auction2_transfer_refused');
    const result = await saveChoiceInOrder(input.matchId, userId, check, () => auction2StateStore.mutate(input.matchId, async (current) => {
      const seat = requireSeat(current, userId);
      await refuseSuperseded();
      let next: Auction2MatchState;
      try {
        next = chooseTransfer(back(current, seat, context, socket), seat.seatId, input.choice, context.now().getTime());
      } catch (error) {
        if (error instanceof Auction2TransferError) throw new Auction2ActionError('auction2_transfer_refused', error.message);
        throw error;
      }
      return saveAuction2(next, (saved) => ({ before: current, saved, seatId: seat.seatId }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'transfer',
    }));
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
    confirmChoice(socket, result.saved, result.seatId);
  } catch (error) {
    emitError(socket, error, { action: 'transfer', matchId: input.matchId });
  }
}

export async function handleAuction2Deal(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2DealPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const result = await auction2StateStore.mutate(input.matchId, (current) => {
      const seat = requireOpenLotFor(current, userId, input.lotId, context.now());
      const deal = current.currentLot?.deal;
      if (!deal || deal.seatId !== seat.seatId) throw new Auction2ActionError('auction2_deal_failed', 'It is not your choice to make');
      return saveAuction2(applyDeal(back(current, seat, context, socket), seat.seatId, input.pick, context), (saved) => ({ before: current, saved }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'deal',
    });
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'sync' }));
  } catch (error) {
    emitError(socket, error, { action: 'deal', matchId: input.matchId });
  }
}

export async function handleAuction2Out(
  io: QuizballServer,
  socket: QuizballSocket,
  input: Auction2LotActionPayload
): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const result = await auction2StateStore.mutate(input.matchId, (current) => {
      const seat = requireOpenLotFor(current, userId, input.lotId, context.now());
      if (current.currentLot?.highestBidderSeatId === seat.seatId) throw new Auction2ActionError('auction2_fold_leader', 'The highest bidder cannot fold');
      return saveAuction2(applyOut(back(current, seat, context, socket), seat.seatId, context), (saved) => ({
        before: current, saved, seatId: seat.seatId,
      }));
    }, {
      now: context.now,
      lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'out',
    });
    const sealed = Boolean(result.before.currentLot?.silentFrom);
    await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: sealed ? 'sealed' : 'out', seatId: result.seatId }));
    if (sealed) confirmChoice(socket, result.saved, result.seatId);
  } catch (error) {
    emitError(socket, error, { action: 'out', matchId: input.matchId });
  }
}

/** A manager's own choices, sent to him alone: the shared state keeps them from the table until they are revealed. */
export function ownChoices(state: Auction2MatchState, seat: AuctionPlayer): NonNullable<Auction2StatePayload['own']> {
  const choices = state.transferWindow?.choices;
  return {
    formation: seat.team.formation.name, tactic: seat.tactic ?? null, nextTactic: seat.nextTactic ?? null,
    tacticReady: Boolean(seat.tacticReady), formationReady: Boolean(seat.formationReady), lineup: seat.lineup ?? null,
    ...(choices && seat.seatId in choices ? { transfer: choices[seat.seatId] } : {}),
    ...(seat.emotes?.length ? { emotes: emotesOf(seat) } : {}),
    // The number he wrote in the silent auction now open.
    ...(state.currentLot?.sealed?.[seat.seatId] ? { sealed: { lotId: state.currentLot.lotId, amount: state.currentLot.sealed[seat.seatId].amount } } : {}),
  };
}

const lastReactionAt = new Map<string, number>();

/** A reaction for the whole room, shown at the sender's seat. One per manager every two seconds; more are dropped without a word. */
export async function handleAuction2React(io: QuizballServer, socket: QuizballSocket, input: Auction2ReactPayload): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const key = `${input.matchId}:${userId}`;
    const now = Date.now();
    // A little under the limit the screen keeps to, so a tap on the beat is not lost to the network.
    if (now - (lastReactionAt.get(key) ?? 0) < AUCTION2_REACTION_EVERY_MS - 200) return;
    lastReactionAt.set(key, now);
    if (lastReactionAt.size > 5_000) {
      for (const [entry, at] of lastReactionAt) if (now - at > 60_000) lastReactionAt.delete(entry);
    }
    const state = await auction2StateStore.load(input.matchId);
    if (!state) throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found');
    if (state.phase === 'finished') return;
    const seat = requireSeat(state, userId);
    // An emote he has not got: the screen shows it locked, so nothing is said.
    if (!emotesOf(seat).includes(input.kind as Auction2Reaction) || !firstTimeSaid(state.matchId, userId, input.kind, now)) return;
    const kind = input.kind as Auction2Reaction;
    // A page loaded before the emotes existed breaks on a kind it does not know: they come under a name of their own, which it does not listen to.
    io.to(room(state.matchId)).emit(AUCTION2_FREE_REACTIONS.includes(kind) ? 'auction2:reaction' : 'auction2:emote', { matchId: state.matchId, seatId: seat.seatId, kind, at: new Date(now).toISOString() });
    if (!AUCTION2_FREE_REACTIONS.includes(kind)) void sayAsBot(io, state, (emotes) => botAnswer(state, seat.seatId, emotes));
  } catch (error) {
    emitError(socket, error, { action: 'react', matchId: input.matchId });
  }
}

/** The host of a friendly table sets how fast the league plays. Ranked has no such thing: the engine refuses it. */
export async function handleAuction2Speed(io: QuizballServer, socket: QuizballSocket, input: Auction2SpeedPayload): Promise<void> {
  try {
    const userId = requireUserId(socket);
    const context = engineContext();
    const result = await auction2StateStore.mutate(input.matchId, (current) => {
      const seat = requireSeat(current, userId);
      const next = applyLeagueSpeed(current, seat.seatId, input.speed, context);
      return next === current ? skipAuction2(null) : saveAuction2(next, (saved) => ({ saved }));
    }, {
      now: context.now,
      onMissingState: () => { throw new Auction2ActionError('auction2_match_not_found', 'Auction match not found'); },
      op: 'speed',
    });
    if (result) await afterSave(io, result.saved, { type: 'speed', speed: input.speed });
  } catch (error) {
    emitError(socket, error, { action: 'speed', matchId: input.matchId });
  }
}

/** Seat the socket in its match room and send it the current state. False when there is nothing to rejoin; a failed read throws. */
export async function syncAuction2Socket(
  io: QuizballServer,
  socket: QuizballSocket,
  matchId: string
): Promise<boolean> {
  const userId = socket.data.user?.id;
  if (!userId) return false;
  const state = await auction2StateStore.load(matchId);
  return state ? seatSocket(io, socket, userId, state) : false;
}

/** The seat he may still play or watch from. */
function openSeat(state: Auction2MatchState | null, userId: string) {
  const seat = state && state.phase !== 'finished' ? findAuction2SeatByUserId(state, userId) : null;
  return seat && !seat.forfeited && !seat.leftReplay ? seat : null;
}

async function seatSocket(io: QuizballServer, socket: QuizballSocket, userId: string, seen: Auction2MatchState): Promise<boolean> {
  const { matchId } = seen;
  if (!openSeat(seen, userId)) return false;

  socket.data.lobbyId = undefined;
  socket.data.matchId = matchId;
  if (seesOpenRatings(userId)) await socket.join(ratingsRoom(matchId));
  await socket.join(room(matchId));
  await bumpPresenceSafe(matchId, userId);
  await cancelRealtimeTimer('auction2_disconnect', `${matchId}:${userId}`);
  // Read again: a change saved before the join was told to a room this socket was not in, and nothing may follow it.
  const state = await auction2StateStore.load(matchId).catch(() => auction2StateStore.load(matchId)).catch(() => seen);
  const seat = openSeat(state, userId);
  if (!state || !seat) {
    if (socket.data.matchId === matchId) socket.data.matchId = undefined;
    await socket.leave(room(matchId));
    await socket.leave(ratingsRoom(matchId));
    return false;
  }
  socket.emit('auction2:state', {
    matchId,
    state: stateFor(state, userId),
    stateVersion: state.version,
    serverNow: new Date().toISOString(),
    event: { type: 'sync' },
    // His own choices, which the shared state keeps from everyone until they are revealed.
    own: ownChoices(state, seat),
  });
  // A restart may have lost nothing durable, but re-arming costs one write and removes the doubt.
  await scheduleAuction2Timers(state, new Date(), { backup: true }).catch((error) => {
    logger.warn({ error, matchId }, 'Auction 2.0: failed to re-arm timers on sync');
  });
  // He was away and is back: the table is told, and his seat is his again.
  // (Asked of the saved state, not of the one read above: a disconnect may have marked him since.)
  await markAway(io, matchId, userId, false, null, async () => !socket.disconnected);
  // Gone again meanwhile: the clock his disconnect started may be the one stopped above.
  if (socket.disconnected) await armDisconnectIfAbsent(io, matchId, userId, socket.id);
  return true;
}

/**
 * Writes down that a manager's connection is gone (his seat then folds for him and no vote waits for him), or that
 * he is back, and tells the table. Fenced by Redis presence generation (never cross-replica fetchSockets inside the
 * match lock) so a mark that lost a race to a reconnect is skipped atomically.
 */
async function markAway(
  io: QuizballServer,
  matchId: string,
  userId: string,
  away: boolean,
  expectedPresenceGen?: number | null,
  localCheck?: () => Promise<boolean>
): Promise<void> {
  try {
    const context = engineContext();
    const result = await auction2StateStore.mutate<{ saved: Auction2MatchState; seatId: string } | null>(matchId, async (current) => {
      const seat = findAuction2SeatByUserId(current, userId);
      if (!seat || seat.forfeited || seat.leftReplay || current.phase === 'finished') return skipAuction2(null);
      if (localCheck && !(await localCheck())) return skipAuction2(null);
      if (away && expectedPresenceGen !== null && expectedPresenceGen !== undefined) {
        const latestGen = await getPresenceStrict(matchId, userId);
        if (latestGen !== expectedPresenceGen) return skipAuction2(null);
      }
      const awayGen = away && expectedPresenceGen !== null && expectedPresenceGen !== undefined ? expectedPresenceGen : undefined;
      const next = applyAway(current, seat.seatId, away, context, awayGen);
      if (next === current) return skipAuction2(null);
      return saveAuction2(
        next,
        (saved) => ({ saved, seatId: seat.seatId }),
        awayGen !== undefined
          ? { presenceFence: { matchId, userId, expected: awayGen }, onPresenceChanged: () => null }
          : undefined
      );
    }, { now: context.now, onMissingState: () => null, op: away ? 'mark_away' : 'mark_back' });
    if (result) await afterSave(io, result.saved, { type: away ? 'away' : 'back', seatId: result.seatId });
  } catch (error) {
    logger.warn({ err: error, error, matchId, userId, away }, 'Auction 2.0: failed to mark a seat away or back');
  }
}

/**
 * Answers a client that asks for one match by id: its seat, the podium when the match ended while it was away, or that
 * it has no place there. True when a match was sent. `quietIfUnknown`: the id may be a classic auction's.
 */
export async function returnToAuction2(io: QuizballServer, socket: QuizballSocket, matchId: string, options: { quietIfUnknown?: boolean } = {}): Promise<boolean> {
  const userId = requireUserId(socket);
  let state = await auction2StateStore.load(matchId);
  if (state && await seatSocket(io, socket, userId, state)) return true;
  // It may have ended while he was being seated.
  if (openSeat(state, userId)) state = await auction2StateStore.load(matchId);
  const seat = state && findAuction2SeatByUserId(state, userId);
  if (!state && options.quietIfUnknown) return false;
  if (!state || !seat || seat.forfeited || seat.leftReplay || state.phase !== 'finished') {
    emitError(socket, new Auction2ActionError('auction2_match_not_found', 'This auction can no longer be joined', { matchId, reason: seat?.leftReplay ? 'left' : !seat?.forfeited ? 'gone' : seat.quit ? 'quit' : 'forfeited' }));
    return false;
  }
  // The podium, without joining a match that is over.
  socket.emit('auction2:state', {
    matchId, state: toPublicAuction2MatchState(state), stateVersion: state.version, serverNow: new Date().toISOString(),
    event: { type: 'sync' }, own: ownChoices(state, seat),
  });
  const rank = state.rankings?.find((row) => row.userId === userId)?.rank;
  // Unreadable or not written yet is "still on its way": the page asks again.
  const payout: Auction2MatchRewards = await loadAuction2Payout(matchId).catch(() => null) ?? { persisted: false, coinsByUserId: {} };
  // A page that already shows its pay keeps it, instead of a made-up 0.
  if (rank && !payout.unrecorded) socket.emit('auction2:finished', finishedPayload(state, rank, userId, payout));
  return true;
}

export async function handleAuction2Sync(io: QuizballServer, socket: QuizballSocket, matchId?: string, patches = false): Promise<void> {
  try {
    const userId = requireUserId(socket);
    // Before the state is read: nothing saved after it may miss this page.
    if (patches) await socket.join(PATCH_READERS);
    else await socket.leave(PATCH_READERS);
    if (!matchId) {
      // A screen that just mounted asking "am I in a match?": no match is an answer, not an error.
      const active = await auction2StateStore.getActiveMatchIdForUser(userId).catch(() => null);
      if (active) await syncAuction2Socket(io, socket, active);
      return;
    }
    await returnToAuction2(io, socket, matchId);
  } catch (error) {
    emitError(socket, error, { action: 'sync', matchId });
  }
}

// ── Leaving ──────────────────────────────────────────────────────────────────

async function userIsPresent(io: QuizballServer, matchId: string, userId: string, exceptSocketId?: string): Promise<boolean> {
  const sockets = await io.in(`user:${userId}`).fetchSockets();
  // By room, not by socket data: a socket on another replica is seen as a copy, and what the match start wrote on that copy never reached it.
  return sockets.some((socket) => socket.id !== exceptSocketId && (socket.data.matchId === matchId || socket.rooms.has(room(matchId))));
}

async function armDisconnectIfAbsent(
  io: QuizballServer,
  matchId: string,
  userId: string,
  exceptSocketId?: string
): Promise<void> {
  try {
    // Initialize a positive presence generation before fetchSockets() so a concurrent reconnect cannot bypass the fence.
    const genBefore = await ensurePresenceStrict(matchId, userId);
    if (await userIsPresent(io, matchId, userId, exceptSocketId)) return;
    if (genBefore !== null) {
      const genAfter = await getPresenceStrict(matchId, userId);
      if (genAfter !== genBefore) return;
    }
    const expiresAtMs = Date.now() + DISCONNECT_GRACE_MS;
    const payload: DisconnectTimer = {
      kind: 'auction2_disconnect',
      matchId,
      userId,
      expiresAtMs,
      ...(genBefore !== null ? { presenceGen: genBefore } : {}),
    };
    if (genBefore !== null) {
      const scheduled = await scheduleRealtimeTimer(
        'auction2_disconnect',
        `${matchId}:${userId}`,
        new Date(expiresAtMs),
        payload,
        { fence: { key: auction2PresenceKey(matchId, userId), expected: String(genBefore) } }
      );
      // Atomic timer fence saw a reconnect before scheduling: do not overwrite a newer timer or mark away.
      if (!scheduled) return;
    } else {
      await scheduleRealtimeTimer('auction2_disconnect', `${matchId}:${userId}`, new Date(expiresAtMs), payload);
    }
    await markAway(io, matchId, userId, true, genBefore);
  } catch (error) {
    logger.warn({ err: error, error, matchId, userId }, 'Auction 2.0: failed to arm disconnect grace');
  }
}

/** His other tabs hear nothing more from the match: each must leave its screen, whichever of them ended it. */
function tellSeatGone(io: QuizballServer, matchId: string, userId: string, reason: 'quit' | 'left' | 'forfeited'): void {
  io.to(`user:${userId}`).emit('auction2:error', { code: 'auction2_match_not_found', message: 'You have left this auction', meta: { matchId, reason } });
}

export async function forfeitAuction2Seat(
  io: QuizballServer,
  matchId: string,
  userId: string,
  reason: 'quit' | 'disconnect',
  /** Expected Redis presence generation for disconnect forfeits (checked atomically at save time, never via fetchSockets under lock). */
  expectedPresenceGen?: number | null
): Promise<void> {
  const context = engineContext();
  const fenceGen = reason === 'disconnect' && expectedPresenceGen !== null && expectedPresenceGen !== undefined ? expectedPresenceGen : undefined;
  const result = await auction2StateStore.mutate<
    | { before: Auction2MatchState; saved: Auction2MatchState; seatId: string }
    | { leftReplay: Auction2MatchState }
    | { recoveredAway: Auction2MatchState; seatId: string; rearmGraceAtMs: number }
    | { rearmGraceAtMs: number }
    | 'watching_only'
    | null
  >(
    matchId,
    async (current) => {
      const seat = findAuction2SeatByUserId(current, userId);
      if (!seat || seat.forfeited || current.phase === 'finished') return skipAuction2(null);
      if (fenceGen !== undefined) {
        const latestGen = await getPresenceStrict(matchId, userId);
        if (latestGen !== fenceGen) return skipAuction2(null);
      }
      // Every disconnect forfeit must revalidate live away state and elapsed grace (protects mixed-version rolling deploys
      // where an older replica may reconnect or set a fresh legacy away mark without bumping presenceGen).
      if (reason === 'disconnect') {
        if (!seat.awaySince) {
          // If the initial away write failed (e.g., lock contention) while the player stayed absent under the same
          // presence generation, recover the away mark atomically under the fence and re-arm full grace.
          if (fenceGen === undefined) return skipAuction2(null);
          const recovered = applyAway(current, seat.seatId, true, context, fenceGen);
          const rearmGraceAtMs = context.now().getTime() + DISCONNECT_GRACE_MS;
          return saveAuction2(
            recovered,
            (saved) => ({ recoveredAway: saved, seatId: seat.seatId, rearmGraceAtMs }),
            { presenceFence: { matchId, userId, expected: fenceGen }, onPresenceChanged: () => null }
          );
        }
        const expiresAtMs = Date.parse(seat.awaySince) + DISCONNECT_GRACE_MS;
        if (Number.isFinite(expiresAtMs) && context.now().getTime() < expiresAtMs) {
          return skipAuction2({ rearmGraceAtMs: expiresAtMs });
        }
      }
      // The squad is built and the league is only being shown: walking away
      // from the replay is not quitting the match, and costs nothing.
      if (current.phase === 'tournament') {
        // A disconnect changes nothing. Leaving on purpose is recorded, so that the saves still to come
        // (the team talk, the revised league) do not point him back to a match he has left.
        if (reason === 'disconnect' || seat.leftReplay) return skipAuction2('watching_only' as const);
        return saveAuction2(markLeftReplay(current, seat.seatId, context), (saved) => ({ leftReplay: saved }));
      }
      // A manager who leaves while the others are ready is no longer anyone to wait for.
      return saveAuction2(
        openFirstLotEarly(current, applyForfeit(current, seat.seatId, context, reason === 'quit'), context.now().getTime()),
        (saved) => ({ before: current, saved, seatId: seat.seatId }),
        fenceGen !== undefined
          ? { presenceFence: { matchId, userId, expected: fenceGen }, onPresenceChanged: () => null }
          : undefined
      );
    },
    { now: context.now, onMissingState: () => null, op: reason === 'quit' ? 'quit_forfeit' : 'disconnect_forfeit',
      lockWaitMs: reason === 'quit' ? AUCTION2_PLAYER_LOCK_WAIT_MS : undefined }
  );
  if (!result) return;
  if (typeof result === 'object' && 'rearmGraceAtMs' in result) {
    if ('recoveredAway' in result) {
      await afterSave(io, result.recoveredAway, { type: 'away', seatId: result.seatId });
    }
    const rearmPayload: DisconnectTimer = {
      kind: 'auction2_disconnect',
      matchId,
      userId,
      expiresAtMs: result.rearmGraceAtMs,
      ...(fenceGen !== undefined ? { presenceGen: fenceGen } : {}),
    };
    if (fenceGen !== undefined) {
      await scheduleRealtimeTimer(
        'auction2_disconnect',
        `${matchId}:${userId}`,
        new Date(result.rearmGraceAtMs),
        rearmPayload,
        { onlyIfAbsent: true, fence: { key: auction2PresenceKey(matchId, userId), expected: String(fenceGen) } }
      );
    } else {
      await scheduleRealtimeTimer('auction2_disconnect', `${matchId}:${userId}`, new Date(result.rearmGraceAtMs), rearmPayload, { onlyIfAbsent: true });
    }
    return;
  }
  if (result === 'watching_only' || 'leftReplay' in result) {
    if (result !== 'watching_only') emitQuietChange(io, result.leftReplay, userId);
    // A disconnect during the replay changes nothing: he can come back to it, and is paid at the end either way.
    if (reason === 'disconnect') return;
    await auction2StateStore.clearUserMatchIndex(userId, matchId).catch(() => undefined);
    try {
      const sockets = await io.in(`user:${userId}`).fetchSockets();
      for (const socket of sockets) {
        if (socket.data.matchId === matchId) socket.data.matchId = undefined;
        if (socket.rooms.has(room(matchId))) socket.leave(room(matchId));
        if (socket.rooms.has(ratingsRoom(matchId))) socket.leave(ratingsRoom(matchId));
      }
    } catch (error) {
      logger.warn({ error, matchId, userId }, 'Auction 2.0: failed to detach leaving sockets');
    }
    tellSeatGone(io, matchId, userId, 'left');
    return;
  }
  logger.info({ matchId, userId, seatId: result.seatId, reason }, 'Auction 2.0 seat forfeited');
  // The table never waits for it: the timers below
  // belong to this save, and a bid made meanwhile would lose its computer replies to them.
  const karma = result.saved.rated ? karmaService.leftAuction(matchId, userId, reason === 'quit' ? 'quit' : 'away') : null;

  await auction2StateStore.clearUserMatchIndex(userId, matchId).catch(() => undefined);
  try {
    const sockets = await io.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
      if (socket.data.matchId === matchId) socket.data.matchId = undefined;
      if (socket.rooms.has(room(matchId))) socket.leave(room(matchId));
      if (socket.rooms.has(ratingsRoom(matchId))) socket.leave(ratingsRoom(matchId));
    }
  } catch (error) {
    logger.warn({ error, matchId, userId }, 'Auction 2.0: failed to detach forfeiting sockets');
  }
  tellSeatGone(io, matchId, userId, reason === 'quit' ? 'quit' : 'forfeited');

  const humansLeft = result.saved.seats.some((seat) => !seat.isBot && !seat.forfeited);
  const abandoned = !humansLeft && !auctionPlaysOn(result.saved);
  // Settling now: whether it was a quit has to be noted before.
  if (abandoned || result.saved.phase === 'finished') await karma;
  if (abandoned) {
    // Nobody is watching: there is no one to play the league for. The rank still counts who left (before the state goes).
    // Not written: the state stays, the rank layer's reconciler writes it from there.
    if (await finishAuctionRank(result.saved)) await auction2StateStore.delete(matchId).catch((error) => {
      logger.warn({ error, matchId }, 'Auction 2.0: failed to delete abandoned match');
    });
    await Promise.all([
      cancelRealtimeTimer('auction2_clock', matchId),
      cancelRealtimeTimer('auction2_advance', matchId),
    ]).catch(() => undefined);
    await releaseAuctionReservations(matchId, 'forfeit_finish');
    // A friendly table everyone has left: its room closes too, or it would hold its members for the stale window.
    if (result.saved.origin === 'lobby' && result.saved.sourceLobbyId) {
      await teardownFinishedLobbyAuction(io, { matchId, origin: 'lobby', sourceLobbyId: result.saved.sourceLobbyId, phase: 'finished' }).catch((error) => {
        logger.warn({ error, matchId, lobbyId: result.saved.sourceLobbyId }, 'Failed to close the room of an abandoned friendly auction 2.0');
      });
    }
    return;
  }
  await afterSave(io, result.saved, eventAfter(result.before, result.saved, { type: 'forfeit', seatId: result.seatId }));
  await karma;
}

export async function handleAuction2Forfeit(io: QuizballServer, socket: QuizballSocket, matchId: string): Promise<void> {
  try {
    await forfeitAuction2Seat(io, matchId, requireUserId(socket), 'quit');
  } catch (error) {
    emitError(socket, error, { action: 'forfeit', matchId });
  }
}

export async function runAuction2DisconnectTimer(io: QuizballServer, payload: DisconnectTimer): Promise<void> {
  // Reject early execution when an old ZSET pop read a newly overwritten payload for a fresh grace period.
  if (payload.expiresAtMs !== undefined && Date.now() < payload.expiresAtMs) {
    if (payload.presenceGen !== undefined) {
      const currentGen = await getPresenceStrict(payload.matchId, payload.userId);
      if (currentGen === payload.presenceGen) {
        await scheduleRealtimeTimer(
          'auction2_disconnect',
          `${payload.matchId}:${payload.userId}`,
          new Date(payload.expiresAtMs),
          payload,
          { onlyIfAbsent: true, fence: { key: auction2PresenceKey(payload.matchId, payload.userId), expected: String(payload.presenceGen) } }
        );
      }
    }
    return;
  }

  if (payload.presenceGen !== undefined) {
    // Versioned disconnect timer: let transient Redis errors propagate so the scheduler retries rather than dropping the timer.
    const genBefore = await getPresenceStrict(payload.matchId, payload.userId);
    if (genBefore !== payload.presenceGen) return;
    if (await userIsPresent(io, payload.matchId, payload.userId)) return;
    const genAfter = await getPresenceStrict(payload.matchId, payload.userId);
    if (genAfter !== payload.presenceGen) return;
    await forfeitAuction2Seat(io, payload.matchId, payload.userId, 'disconnect', payload.presenceGen);
    return;
  }

  // Legacy unversioned timer (rolling deploy): ensure a positive generation BEFORE fetchSockets() and enforce full grace inside the lock.
  const genBefore = await ensurePresenceStrict(payload.matchId, payload.userId);
  if (await userIsPresent(io, payload.matchId, payload.userId)) return;
  if (genBefore !== null) {
    const genAfter = await getPresenceStrict(payload.matchId, payload.userId);
    if (genAfter !== genBefore) return;
  }
  await forfeitAuction2Seat(io, payload.matchId, payload.userId, 'disconnect', genBefore);
}

// ── Socket lifecycle ─────────────────────────────────────────────────────────

export const auction2LifecycleService = {
  /** A reconnecting manager goes straight back to his seat. */
  async rejoinOnConnect(io: QuizballServer, socket: QuizballSocket): Promise<boolean> {
    const userId = socket.data.user?.id;
    if (!userId) return false;
    const matchId = await auction2StateStore.getActiveMatchIdForUser(userId);
    if (!matchId) return false;
    // A failed read throws: it must not cost him the pointer to a table he still has a seat at.
    const state = await auction2StateStore.load(matchId);
    if (state && await seatSocket(io, socket, userId, state)) return true;
    await auction2StateStore.clearUserMatchIndex(userId, matchId).catch(() => undefined);
    return false;
  },

  async handleSocketDisconnect(io: QuizballServer, socket: QuizballSocket): Promise<void> {
    const userId = socket.data.user?.id;
    if (!userId) return;
    const matchId = await auction2StateStore.getActiveMatchIdForUser(userId).catch(() => null);
    if (!matchId) return;
    const state = await auction2StateStore.load(matchId).catch(() => null);
    if (!state || state.phase === 'finished') return;
    const seat = findAuction2SeatByUserId(state, userId);
    if (!seat || seat.forfeited) return;
    await armDisconnectIfAbsent(io, matchId, userId, socket.id);
  },

  startUnsavedSweep(io: QuizballServer): void {
    stopUnsavedSweep ??= startSweepInterval(() => {
      unsavedSweep ??= saveUnfinishedAuction2Results(io)
        .catch((error) => logger.warn({ error }, 'Auction 2.0: unsaved results sweep failed'))
        .finally(() => { unsavedSweep = undefined; });
    }, UNSAVED_SWEEP_MS);
  },

  /** Resolves once a sweep already running is done. */
  async stopUnsavedSweep(): Promise<void> {
    stopUnsavedSweep?.();
    stopUnsavedSweep = undefined;
    await unsavedSweep;
  },

  /** After a deploy: make sure every live match still has its timers. */
  async rearmOnBoot(io: QuizballServer): Promise<{ scanned: number; rearmed: number }> {
    const matchIds = await auction2StateStore.listActiveMatchIds().catch(() => [] as string[]);
    let rearmed = 0;
    for (const matchId of matchIds) {
      try {
        const state = await auction2StateStore.load(matchId);
        if (!state || state.phase === 'finished') {
          await auction2StateStore.clearIndexes(state ?? matchId);
          continue;
        }
        await scheduleAuction2Timers(state);
        // Its words were waiting on the server that has gone; if that one is still here, only one of the two speaks.
        if (state.phase === 'tournament') planLeagueEmotes(io, state);
        rearmed++;
      } catch (error) {
        logger.warn({ error, matchId }, 'Auction 2.0: boot timer re-arm failed');
      }
    }
    return { scanned: matchIds.length, rearmed };
  },
};
