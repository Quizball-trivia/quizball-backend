import { botFormation, botOpeningTactic, botTalkTactic, botUnit } from './auction2.bot.js';
import { AUCTION2_DECK_RULE, deckBandOf } from './auction2.packs.js';
import { AUCTION2_LINEUP_FORMATIONS, POSITION_GROUPS } from '../auction.constants.js';
import {
  resolveAuctionContext,
  type AuctionEngineContext,
  type ResolvedAuctionEngineContext,
} from '../auction-context.js';
import { AuctionEngineError, AuctionInvalidActionError } from '../auction-engine.js';
import type { AuctionMatchOrigin } from '../auction-match-state.js';
import {
  createEmptyTeam,
  getFilledCount,
  isTeamComplete,
  needsPosition,
} from '../auction-rules.js';
import type {
  AuctionBotProfile,
  AuctionFootballer,
  AuctionPlayer,
  AuctionTactic,
  FormationName,
  PositionGroup,
} from '../auction.types.js';
import {
  AUCTION2_ACADEMY_RATING,
  AUCTION2_FORMATION,
  AUCTION2_FORMATIONS,
  AUCTION2_MIN_PLAYER_COST,
  AUCTION2_TACTICS,
  AUCTION2_TACTICS_MS,
  AUCTION2_SEAT_COUNT,
  AUCTION2_STARTING_BUDGET,
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindowMs,
  auction2ChangeWindows,
  auction2StageStartMs,
  auction2TimelineOf,
} from './auction2.constants.js';
import {
  canRaise,
  cardKeyOf,
  isBidAmountValid,
  isLiveBidder,
  isOfferedBand,
  needsManager,
  noBidPenaltyFor,
  priceInBand,
  seatNeeds,
  type Auction2PriceBand,
} from './auction2.rules.js';
import { managerKeyOf, type Auction2ManagerCard } from './auction2.managers.js';
import { fieldLineup } from './auction2.positions.js';
import { playTournament, rankTournament, titleChanceRuns, titleChances } from './auction2.tournament.js';
import { closeTransferWindow, openTransferWindow } from './auction2.transfers.js';
import type {
  Auction2CardPool,
  Auction2LotPosition,
  Auction2LotResolution,
  Auction2LotState,
  Auction2Market,
  Auction2MatchCategory,
  Auction2MatchState,
  Auction2Penalty,
  Auction2SkipStage,
} from './auction2.types.js';

/**
 * Auction 2.0 engine: pure state transitions, no clock and no I/O of its own
 * (time, randomness and ids come from the context).
 *
 *   created ─▶ bidding ─▶ lot_result ─▶ bidding … ─▶ tournament ─▶ finished
 *
 * Two rules hold in every state the engine can produce:
 *  1. A seat's budget never drops below the minimum price for each of its empty
 *     slots (bids are capped, penalties stop at the reserve).
 *  2. So every seat that stays in the match finishes with a full squad.
 */

export interface CreateAuction2MatchInput {
  matchId?: string;
  humans: readonly {
    userId: string;
    displayName: string;
    ballId?: string;
    avatarCustomization?: unknown | null;
    country?: string | null;
    favoriteClub?: string | null;
    tier?: string | null;
    rp?: number | null;
    isGuest?: boolean;
  }[];
  /** Profiles for the seats no human fills (see the legacy engine for the roster-bot contract). */
  bots?: readonly {
    ballId?: string;
    userId?: string | null;
    displayName: string;
    avatarUrl?: string | null;
    avatarCustomization?: unknown | null;
    botProfile?: AuctionBotProfile | null;
    tier?: string | null;
    rp?: number | null;
  }[];
  locale?: Auction2MatchState['locale'];
  origin?: AuctionMatchOrigin;
  sourceLobbyId?: string;
  /** Cards this table was dealt lately (`dealKeyOf`): the match's deck is dealt around them. */
  avoidCardKeys?: readonly string[];
  category?: Auction2MatchCategory | null;
  /** There is a manager for every seat: after the forwards, the table bids for managers. */
  managers?: boolean;
  /** How many managers sit at the table; bots fill what the humans leave. Default: the ranked four. A friendly table is its humans, 2 to 10. */
  seatCount?: number;
  /** A friendly table's settings (the host's): what every manager starts with, and the bid clock. */
  startingBudget?: number;
  bidClockMs?: number;
  /** The clock after a lot's first bid (ranked: shorter than the opening one). Absent: the same as the opening clock. */
  raiseClockMs?: number;
  /** The clock once only two managers are left in a lot (ranked: shorter still). Absent: the raise clock. */
  duelClockMs?: number;
  /** A friendly table's tournament format. Absent: the default for the table's size. */
  format?: { rounds: 1 | 2; semis: boolean };
  context?: AuctionEngineContext;
}

export function createAuction2Match(input: CreateAuction2MatchInput): Auction2MatchState {
  const context = resolveAuctionContext(input.context);
  if (input.humans.length < 1) throw new AuctionEngineError('Auction match needs at least one human');
  const seatCount = input.seatCount ?? AUCTION2_SEAT_COUNT;
  if (!Number.isInteger(seatCount) || seatCount < 2 || input.humans.length > seatCount) {
    throw new AuctionEngineError('Auction match cannot exceed seat count');
  }
  const startingBudget = input.startingBudget ?? AUCTION2_STARTING_BUDGET;
  const now = context.nowIso();
  const matchId = input.matchId ?? context.createId('match');
  const base = () => ({
    budget: startingBudget,
    startingBudget,
    team: createEmptyTeam(AUCTION2_FORMATION),
    isEliminated: false,
    ...(input.managers ? { needsManager: true } : {}),
  });
  const seats: AuctionPlayer[] = [
    ...input.humans.map((human, index) => ({
      seatId: `seat-human-${index + 1}`,
      userId: human.userId,
      displayName: human.displayName,
      avatarCustomization: human.avatarCustomization ?? null,
      ballId: human.ballId,
      country: human.country,
      favoriteClub: human.favoriteClub,
      tier: human.tier ?? null,
      rp: human.rp ?? null,
      isBot: false,
      ...(human.isGuest ? { isGuest: true } : {}),
      ...base(),
    })),
    ...Array.from({ length: seatCount - input.humans.length }, (_, index) => ({
      seatId: context.createId('bot-seat') || `seat-bot-${index + 1}`,
      userId: input.bots?.[index]?.userId ?? null,
      displayName: input.bots?.[index]?.displayName ?? `Bot ${index + 1}`,
      avatarUrl: input.bots?.[index]?.avatarUrl ?? null,
      avatarCustomization: input.bots?.[index]?.avatarCustomization ?? null,
      ballId: input.bots?.[index]?.ballId,
      botProfile: input.bots?.[index]?.botProfile ?? null,
      tier: input.bots?.[index]?.tier ?? null,
      rp: input.bots?.[index]?.rp ?? null,
      isBot: true,
      ...base(),
    })),
  ].map((seat) => (seat.isBot
    // A bot manager has his own favourite shape; most play the default.
    ? { ...seat, team: createEmptyTeam(botFormation(matchId, seat)) }
    : seat));

  return {
    matchId,
    version: 0,
    locale: input.locale ?? 'en',
    origin: input.origin ?? 'queue',
    ...(input.sourceLobbyId ? { sourceLobbyId: input.sourceLobbyId } : {}),
    ...(input.avoidCardKeys?.length ? { avoidCardKeys: [...input.avoidCardKeys] } : {}),
    deckRule: AUCTION2_DECK_RULE,
    category: input.category ?? null,
    ...(input.bidClockMs ? { bidClockMs: input.bidClockMs } : {}),
    ...(input.raiseClockMs ? { raiseClockMs: input.raiseClockMs } : {}),
    ...(input.duelClockMs ? { duelClockMs: input.duelClockMs } : {}),
    ...(input.format ? { format: input.format } : {}),
    phase: 'created',
    formation: AUCTION2_FORMATION.name,
    seats,
    currentLot: null,
    completedLots: [],
    usedCardIds: [],
    unsoldCardIds: [],
    consecutiveUnsold: 0,
    tournament: null,
    rankings: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Seats still building a squad. A manager who quit stops buying; the rest never run out of money. */
function buyers(state: Auction2MatchState): AuctionPlayer[] {
  return state.seats.filter((seat) => !seat.forfeited && (!isTeamComplete(seat.team) || needsManager(seat)));
}

/** How many of the reserve's next cards the draw chooses between once a line's deck is spent. */
const RESERVE_WINDOW = 3;

/**
 * Cards that can be put up for a position: the ones this match has not seen.
 * A lot that has gone, sold or not, never comes back. When the table has
 * passed on so many players that the deck is spent, the next ones come from
 * the rest of the pack.
 */
function availableCards(
  state: Auction2MatchState,
  cards: Auction2CardPool,
  position: PositionGroup
): AuctionFootballer[] {
  const used = new Set(state.usedCardIds);
  const pool = cards[position] ?? [];
  const unseen = pool.filter((card) => !used.has(cardKeyOf(card)));
  if (unseen.length > 0) return unseen;
  const left = (cards.reserve?.[position] ?? []).filter((card) => !used.has(cardKeyOf(card)));
  // Good and squad players until there are none: the draw must not reach past them to a star.
  const plain = left.filter((card) => deckBandOf(card.rating) === 'good' || deckBandOf(card.rating) === 'squad');
  return (plain.length > 0 ? plain : left).slice(0, RESERVE_WINDOW);
}

/** How many of the lots to come the table is shown. */
const NEXT_UP = 3;

/**
 * The next lot of a line, and the ones after it. The order is drawn ahead (a few cards at a time) and kept, so the
 * "next up" the table is shown is what really comes; a card that has gone meanwhile simply drops out of it.
 */
function drawLot(
  state: Auction2MatchState,
  options: readonly AuctionFootballer[],
  position: PositionGroup,
  context: ResolvedAuctionEngineContext
): { footballer: AuctionFootballer; keys: string[] } {
  const byKey = new Map(options.map((card) => [cardKeyOf(card), card]));
  const queued = state.drawQueue?.line === position ? state.drawQueue.keys.filter((key) => byKey.has(key)) : [];
  const footballer = queued.length > 0 ? byKey.get(queued[0])! : options[Math.floor(context.random() * options.length)];
  const keys = queued.filter((key) => key !== cardKeyOf(footballer));
  const rest = options.filter((card) => cardKeyOf(card) !== cardKeyOf(footballer) && !keys.includes(cardKeyOf(card)));
  while (keys.length < NEXT_UP && rest.length > 0) {
    const [card] = rest.splice(Math.floor(context.random() * rest.length), 1);
    keys.push(cardKeyOf(card));
  }
  return { footballer, keys };
}

/** What the table may know of the pack while `position` is being bought (see Auction2Market). */
function marketOf(
  state: Auction2MatchState,
  cards: Auction2CardPool,
  position: Auction2LotPosition,
  queue: readonly string[],
  options: readonly AuctionFootballer[]
): Auction2Market {
  const used = new Set(state.usedCardIds);
  const left = Object.fromEntries(POSITION_GROUPS.map((line) => [
    line, (cards[line] ?? []).filter((card) => !used.has(cardKeyOf(card))).length,
  ])) as Record<PositionGroup, number>;
  const active = buyers(state);
  const lines: Auction2LotPosition[] = [...POSITION_GROUPS, 'MGR'];
  const nextLine = lines.slice(lines.indexOf(position) + 1).find((line) => active.some((seat) => seatNeeds(seat, line))) ?? null;
  if (position === 'MGR') return { left, nextUp: [], nextLine: null };
  // Lots this line still needs after the one on the block, if every one of them is sold.
  const toCome = active.reduce((sum, seat) => sum + Math.max(0, seat.team.formation.required[position] - seat.team.slots[position].length), 0) - 1;
  const byKey = new Map(options.map((card) => [cardKeyOf(card), card]));
  const nextUp = queue.slice(0, Math.max(0, Math.min(NEXT_UP, toCome))).flatMap((key) => {
    const card = byKey.get(key);
    return card ? [{ name: card.name, positionGroup: position, position: card.position ?? null, imageUrl: card.imageUrl ?? null }] : [];
  });
  return { left, nextUp, nextLine };
}

/** Stand-in for a position the category has run dry of, so a squad can always be completed. */
function academyFootballer(position: PositionGroup, context: ResolvedAuctionEngineContext): AuctionFootballer {
  return {
    id: `academy-${context.createId('round')}`,
    name: 'Academy player',
    positionGroup: position,
    trueValue: 0,
    rating: AUCTION2_ACADEMY_RATING,
    startingPrice: 0,
  };
}

/**
 * Settle the lot on screen (if any) and open the next one, or start the
 * tournament when every squad is full. The table buys a line at a time:
 * goalkeepers until every manager has his, then defenders, midfielders and
 * forwards. Which player of that line comes up is still a draw.
 */
export function openNextLotOrFinish(
  state: Auction2MatchState,
  cards: Auction2CardPool,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase === 'bidding') throw new AuctionInvalidActionError('A lot is still open');
  if (state.phase === 'tactics' || state.phase === 'tournament' || state.phase === 'finished') return state;

  let next = state;
  if (next.currentLot) {
    const lot = next.currentLot;
    const key = cardKeyOf(lot.footballer);
    next = {
      ...next,
      completedLots: [...next.completedLots, lot],
      currentLot: null,
      unsoldCardIds: lot.resolution === 'unsold'
        ? [...new Set([...next.unsoldCardIds, key])]
        : next.unsoldCardIds.filter((id) => id !== key),
    };
  }

  const active = buyers(next);
  if (active.length === 0) return startTactics(next, context);

  const positions = POSITION_GROUPS.filter((position) => active.some((seat) => needsPosition(seat, position)));
  // Every squad is full: what is left is the managers.
  if (positions.length === 0) return openManagerLot(next, cards, active, context);
  const position = positions[0];
  const needers = active.filter((seat) => needsPosition(seat, position));
  const options = availableCards(next, cards, position);
  const now = context.nowIso();

  if (options.length === 0) {
    // The category has no card left for this position: the neediest seat takes
    // an academy player for free and the auction moves on.
    const seat = neediest(needers);
    return settle(next, openLot(next, position, academyFootballer(position, context), needers, now, context), {
      resolution: 'assigned', winnerSeatId: seat.seatId, price: 0,
    }, context);
  }

  // Only one manager still needs this position: nobody to bid against, so the
  // player is his for the minimum price, whoever comes up. His reserve always covers it.
  const lone = needers.length === 1 ? needers[0] : null;
  const { footballer, keys } = drawLot(next, options, position, context);
  const lot = openLot(next, position, footballer, needers, now, context);
  const drawn: Auction2MatchState = {
    ...next,
    usedCardIds: [...new Set([...next.usedCardIds, cardKeyOf(footballer)])],
    drawQueue: { line: position, keys },
  };
  const opened: Auction2MatchState = { ...drawn, market: marketOf(drawn, cards, position, keys, options) };

  if (lone) {
    return settle(opened, lot, {
      resolution: 'assigned', winnerSeatId: lone.seatId, price: AUCTION2_MIN_PLAYER_COST,
    }, context);
  }

  const clockMs = opened.bidClockMs ?? context.bidClockMs;
  return touch({
    ...opened,
    phase: 'bidding',
    currentLot: { ...lot, clockEndsAt: addMs(context.now(), clockMs), clockMs },
  }, context);
}

/** The last lots: a manager for every seat. If the match has run out of managers the table simply goes without. */
function openManagerLot(
  state: Auction2MatchState,
  cards: Auction2CardPool,
  active: readonly AuctionPlayer[],
  context: ResolvedAuctionEngineContext
): Auction2MatchState {
  const used = new Set(state.usedCardIds);
  // A manager nobody wanted does not come back either.
  const options = (cards.managers ?? []).filter((manager) => !used.has(managerKeyOf(manager)));
  if (options.length === 0) {
    return startTactics({ ...state, seats: state.seats.map((seat) => (seat.needsManager ? { ...seat, needsManager: false } : seat)) }, context);
  }
  const manager = options[Math.floor(context.random() * options.length)];
  const needers = active.filter(needsManager);
  const lot: Auction2LotState = {
    ...openLot(state, 'MGR', managerStub(manager), needers, context.nowIso(), context),
    manager,
  };
  const taken: Auction2MatchState = { ...state, usedCardIds: [...new Set([...state.usedCardIds, managerKeyOf(manager)])] };
  const { drawQueue: _spent, ...rest } = taken;
  const opened: Auction2MatchState = { ...rest, market: marketOf(taken, cards, 'MGR', [], []) };
  // The last manager without a bench: nobody to bid against.
  if (needers.length === 1) {
    return settle(opened, lot, { resolution: 'assigned', winnerSeatId: needers[0].seatId, price: AUCTION2_MIN_PLAYER_COST }, context);
  }
  const clockMs = opened.bidClockMs ?? context.bidClockMs;
  return touch({ ...opened, phase: 'bidding', currentLot: { ...lot, clockEndsAt: addMs(context.now(), clockMs), clockMs } }, context);
}

/** A manager lot keeps the shape of every other lot: his name and picture ride in the footballer field. */
function managerStub(manager: Auction2ManagerCard): AuctionFootballer {
  return {
    id: managerKeyOf(manager), name: manager.name, positionGroup: 'FWD', trueValue: 0, startingPrice: 0,
    ...(manager.imageUrl ? { imageUrl: manager.imageUrl } : {}),
  };
}

function openLot(
  state: Auction2MatchState,
  positionGroup: Auction2LotPosition,
  footballer: AuctionFootballer,
  needers: readonly AuctionPlayer[],
  now: string,
  context: ResolvedAuctionEngineContext
): Auction2LotState {
  return {
    lotId: context.createId('round'),
    lotIndex: state.completedLots.length + 1,
    positionGroup,
    footballer,
    eligibleSeatIds: needers.map((seat) => seat.seatId),
    outSeatIds: [],
    bids: [],
    highestBidderSeatId: null,
    highestBid: 0,
    clockEndsAt: null,
    resolution: null,
    winnerSeatId: null,
    winningBid: 0,
    penalties: [],
    startedAt: now,
    updatedAt: now,
  };
}

export function applyBid(
  state: Auction2MatchState,
  seatId: string,
  amount: number,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const lot = requireOpenLot(state);
  const seat = requireLiveBidder(state, lot, seatId);
  if (lot.highestBidderSeatId === seatId) {
    throw new AuctionInvalidActionError('Current high bidder cannot bid against themselves');
  }
  if (!isBidAmountValid(seat, lot, amount)) {
    throw new AuctionInvalidActionError('Invalid auction bid');
  }

  const now = context.nowIso();
  const raised: Auction2LotState = {
    ...lot,
    bids: [...lot.bids, { seatId, amount, placedAt: now }],
    highestBidderSeatId: seatId,
    highestBid: amount,
    updatedAt: now,
  };
  // Anyone who can no longer afford to beat this bid is out of this lot
  // automatically (their reserve is untouched; they are back for the next card).
  const pricedOut = state.seats
    .filter((other) => other.seatId !== seatId && isLiveBidder(other, raised) && !canRaise(other, raised))
    .map((other) => other.seatId);
  const priced: Auction2LotState = {
    ...raised,
    outSeatIds: [...new Set([...raised.outSeatIds, ...pricedOut])],
    ...(pricedOut.length > 0 ? { pricedOutSeatIds: [...new Set([...(raised.pricedOutSeatIds ?? []), ...pricedOut])] } : {}),
  };

  const rivals = challengers(state, priced).length;
  if (rivals === 0) {
    return settle(state, priced, { resolution: 'sold', winnerSeatId: seatId, price: amount }, context);
  }
  // Open clock: every accepted bid buys the table a fresh clock (in ranked the shorter raise clock, and a
  // shorter one still once the lot is a duel: the leader and one rival).
  const raiseMs = state.raiseClockMs ?? state.bidClockMs ?? context.bidClockMs;
  const clockMs = rivals === 1 ? Math.min(raiseMs, state.duelClockMs ?? raiseMs) : raiseMs;
  return touch({
    ...state,
    currentLot: { ...priced, clockEndsAt: addMs(context.now(), clockMs), clockMs },
  }, context);
}

/** "I'm out": leave this lot. The leader cannot — dropping out is how you leave a fight, not how you cancel a bid. */
export function applyOut(
  state: Auction2MatchState,
  seatId: string,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const lot = requireOpenLot(state);
  requireLiveBidder(state, lot, seatId);
  if (lot.highestBidderSeatId === seatId) {
    throw new AuctionInvalidActionError('The highest bidder cannot drop out');
  }
  const next: Auction2LotState = duelClock(state, {
    ...lot,
    outSeatIds: [...lot.outSeatIds, seatId],
    updatedAt: context.nowIso(),
  }, context);
  return resolveIfDecided({ ...state, currentLot: next }, context) ?? touch({ ...state, currentLot: next }, context);
}

/**
 * Somebody left a lot that has a leader, and one rival is all that remains: the clock still running is cut to the
 * duel clock (never lengthened). Nothing changes on a table without one.
 */
function duelClock(state: Auction2MatchState, lot: Auction2LotState, context: ResolvedAuctionEngineContext): Auction2LotState {
  if (!state.duelClockMs || !lot.highestBidderSeatId || !lot.clockEndsAt) return lot;
  if (challengers(state, lot).length !== 1) return lot;
  const duelEndsAt = context.now().getTime() + state.duelClockMs;
  return duelEndsAt < Date.parse(lot.clockEndsAt) ? { ...lot, clockEndsAt: new Date(duelEndsAt).toISOString(), clockMs: state.duelClockMs } : lot;
}

/**
 * "Guess the price": a manager who cannot bid on the open lot (his line is full, or he is out of it) says what the
 * player will go for. One guess a lot, never changed, kept from the table until the hammer falls.
 */
export function applyGuess(
  state: Auction2MatchState,
  seatId: string,
  band: Auction2PriceBand,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const lot = requireOpenLot(state);
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.forfeited) throw new AuctionInvalidActionError('Seat is not in this auction');
  if (isLiveBidder(seat, lot)) throw new AuctionInvalidActionError('A manager who can still bid does not guess');
  if (lot.guesses?.[seatId]) throw new AuctionInvalidActionError('Already guessed on this lot');
  if (!isOfferedBand(lot, band)) throw new AuctionInvalidActionError('Unknown price band');
  return touch({ ...state, currentLot: { ...lot, guesses: { ...lot.guesses, [seatId]: { min: band.min, max: band.max } } } }, context);
}

/** A manager's connection dropped, or he is back. While away his seat folds for him (the caller's timer) and no vote waits for him. */
export function applyAway(
  state: Auction2MatchState,
  seatId: string,
  away: boolean,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.isBot || seat.forfeited || Boolean(seat.awaySince) === away) return state;
  return touch({
    ...state,
    seats: state.seats.map((entry) => {
      if (entry.seatId !== seatId) return entry;
      const { awaySince: _was, ...rest } = entry;
      return away ? { ...rest, awaySince: context.nowIso() } : rest;
    }),
  }, context);
}

/** The clock ran out: sold to the leader, or — with no bid at all — unsold. */
export function applyClockExpiry(
  state: Auction2MatchState,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const lot = requireOpenLot(state);
  if (lot.highestBidderSeatId) {
    return settle(state, lot, {
      resolution: 'sold', winnerSeatId: lot.highestBidderSeatId, price: lot.highestBid,
    }, context);
  }
  return settleWithoutBid(state, lot, context);
}

/**
 * A seat left the match (quit or disconnect timeout). It stops buying; if it
 * was leading the open lot its bid is void and the lot carries on between the
 * others, from the best bid still standing.
 */
export function applyForfeit(
  state: Auction2MatchState,
  seatId: string,
  contextInput?: AuctionEngineContext,
  quit = false,
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const seats = state.seats.map((seat) => (
    seat.seatId === seatId ? { ...seat, forfeited: true, isEliminated: true, ...(quit ? { quit: true } : {}) } : seat
  ));
  const next = { ...state, seats };
  const lot = state.currentLot;
  // Nobody left to wait for: the league starts.
  if (state.phase === 'tactics' && everyoneReady(seats)) return startTournament(next, context);
  if (state.phase !== 'bidding' || !lot || !lot.eligibleSeatIds.includes(seatId)) {
    return touch(next, context);
  }

  const standing = lot.bids
    .filter((bid) => bid.seatId !== seatId && !lot.outSeatIds.includes(bid.seatId))
    .reduce<{ seatId: string; amount: number } | null>((best, bid) => (
      !best || bid.amount > best.amount ? bid : best
    ), null);
  const stripped: Auction2LotState = {
    ...lot,
    outSeatIds: [...new Set([...lot.outSeatIds, seatId])],
    highestBidderSeatId: lot.highestBidderSeatId === seatId ? standing?.seatId ?? null : lot.highestBidderSeatId,
    highestBid: lot.highestBidderSeatId === seatId ? standing?.amount ?? 0 : lot.highestBid,
    updatedAt: context.nowIso(),
  };
  const carried = { ...next, currentLot: duelClock(next, stripped, context) };
  return resolveIfDecided(carried, context) ?? touch(carried, context);
}

/** Before the first lot: a manager picks the shape he will buy for. His squad is still empty, so nothing is lost. */
export function applyFormation(
  state: Auction2MatchState,
  seatId: string,
  formation: FormationName,
  ready: boolean,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase !== 'created') throw new AuctionInvalidActionError('The formation is fixed once the auction starts');
  const shape = AUCTION2_FORMATIONS.find((entry) => entry.name === formation);
  if (!shape) throw new AuctionInvalidActionError('Unknown formation');
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.forfeited) throw new AuctionInvalidActionError('Seat is not in this auction');
  if (seat.formationReady && ready) {
    // A second "ready" for the same shape (a reconnect, a double tap) changes nothing.
    if (seat.team.formation.name === formation) return state;
    throw new AuctionInvalidActionError('Your formation is already locked in');
  }
  // Taking "ready" back (owner 2026-12-20): open until the whole table is ready; then the first lot is already on its way.
  if (seat.formationReady && everyoneFormationReady(state)) throw new AuctionInvalidActionError('Every manager is ready: the auction is starting');
  return touch({
    ...state,
    seats: state.seats.map((entry) => (entry.seatId === seatId ? { ...entry, team: createEmptyTeam(shape), formationReady: ready } : entry)),
  }, context);
}

/** Every manager still at the table has locked his formation in: nothing is left to wait for before the first lot. */
export const everyoneFormationReady = (state: Auction2MatchState): boolean => (
  state.phase === 'created' && state.seats.every((seat) => seat.isBot || seat.forfeited || seat.formationReady)
);

/**
 * Between the auction and the league: a manager lines his squad up as he likes, in any shape and with any
 * player in any slot. The lineup is kept aside, unseen by the others, and takes the pitch when the league
 * starts; until he locks his tactic in he may change it as often as he wants.
 */
export function applyLineup(
  state: Auction2MatchState,
  seatId: string,
  formation: FormationName,
  order: readonly string[],
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase !== 'tactics') throw new AuctionInvalidActionError('The lineup can only be set before the league starts');
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.forfeited) throw new AuctionInvalidActionError('Seat is not in this auction');
  if (seat.tacticReady) throw new AuctionInvalidActionError('Your lineup is already locked in');
  const shape = AUCTION2_LINEUP_FORMATIONS.find((entry) => entry.name === formation);
  if (!shape) throw new AuctionInvalidActionError('Unknown formation');
  if (!fieldLineup(seat.team, shape, order)) throw new AuctionInvalidActionError('A lineup needs every player of the squad, one per slot');
  return touch({
    ...state,
    seats: state.seats.map((entry) => (entry.seatId === seatId ? { ...entry, lineup: { formation, order: [...order] } } : entry)),
  }, context);
}

/** The squads as they take the pitch: a manager who set his own lineup plays it, the rest play as they bought. */
function fieldLineups(seats: readonly AuctionPlayer[]): AuctionPlayer[] {
  return seats.map((seat) => {
    if (!seat.lineup) return seat;
    const { lineup, ...rest } = seat;
    const shape = AUCTION2_LINEUP_FORMATIONS.find((entry) => entry.name === lineup.formation);
    const team = shape ? fieldLineup(seat.team, shape, lineup.order) : null;
    return team ? { ...rest, team } : rest;
  });
}

/** Between the auction and the league: a manager sets his tactic. The league starts once every manager is ready. */
export function applyTactic(
  state: Auction2MatchState,
  seatId: string,
  tactic: AuctionTactic,
  ready: boolean,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.forfeited) throw new AuctionInvalidActionError('Seat is not in this auction');
  // His manager's style is open to him only; the three ordinary tactics to everyone.
  const known = tactic === 'manager' ? Boolean(seat.manager) : (AUCTION2_TACTICS as readonly string[]).includes(tactic);
  if (!known) throw new AuctionInvalidActionError('Unknown tactic');
  // The change window: the pick is kept aside, unseen by the others, and takes effect when the window closes.
  if (changeWindowOpen(state, context.now().getTime())) {
    return touch({ ...state, seats: state.seats.map((entry) => (entry.seatId === seatId ? { ...entry, nextTactic: tactic } : entry)) }, context);
  }
  if (state.phase !== 'tactics') throw new AuctionInvalidActionError('Tactics are closed');
  // Locked in, a manager can only take "ready" back (owner 2026-12-20), and then change what he likes until the clock ends.
  if (seat.tacticReady && ready) {
    if ((seat.tactic ?? 'balanced') === tactic) return state;
    throw new AuctionInvalidActionError('Your tactic is already locked in');
  }
  const seats = state.seats.map((entry) => (entry.seatId === seatId ? { ...entry, tactic, tacticReady: ready } : entry));
  const next = { ...state, seats };
  return everyoneReady(seats) ? startTournament(next, context) : touch(next, context);
}

/** The tactics clock ran out: whoever has not confirmed plays what he had selected. */
export function beginTournament(
  state: Auction2MatchState,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  if (state.phase !== 'tactics') return state;
  return startTournament(state, resolveAuctionContext(contextInput));
}

/** The matchday whose table the next team talk follows, or null when every talk has closed. */
export function nextChangeMatchday(state: Auction2MatchState): number | null {
  if (state.phase !== 'tournament' || !state.tournament || state.tournamentRevised) return null;
  const matchdays = new Set(state.tournament.league.map((fixture) => fixture.matchday)).size;
  const closed = state.tournamentRevisions ?? 0;
  const timeline = auction2TimelineOf(state);
  return closed < auction2ChangeWindows(matchdays, timeline) ? timeline.changeAfterMatchday + closed : null;
}

/** A team talk is open: the few seconds before a match in which a manager may change his tactic. */
export function changeWindowOpen(state: Auction2MatchState, nowMs: number): boolean {
  const matchday = nextChangeMatchday(state);
  if (matchday === null || !state.tournamentStartedAt) return false;
  const started = Date.parse(state.tournamentStartedAt);
  const { opensMs, closesMs } = auction2ChangeWindowMs(matchday, state.transferWindow?.matchday ?? null, auction2TimelineOf(state));
  return nowMs >= started + opensMs && nowMs < started + closesMs;
}

/**
 * A team talk has closed: the matchdays already shown stand, what is left of the league and the final are
 * played again with the tactics the managers chose. A bot that has just lost tries something else.
 * Closes one talk per call; the caller decides when a talk's time is up.
 */
export function reviseTournament(
  state: Auction2MatchState,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const matchday = nextChangeMatchday(state);
  if (matchday === null || !state.tournament) return state;
  const shown = state.tournament.league.filter((fixture) => fixture.matchday <= matchday);
  const last = shown.filter((fixture) => fixture.matchday === matchday);
  const closed = (state.tournamentRevisions ?? 0) + 1;
  // The replay runs on a seed no client has seen: with the public match id alone, a manager could work out
  // the rest of the league for each tactic before choosing one.
  const seed = `${state.matchId}|${context.createId('round')}`;
  const lost = new Set(last.flatMap((fixture) => (fixture.winnerSeatId === null ? [] : [fixture.winnerSeatId === fixture.homeSeatId ? fixture.awaySeatId : fixture.homeSeatId])));
  // Who each side meets next: the following matchday, or the final once the league has been shown.
  const upcoming = state.tournament.league.filter((fixture) => fixture.matchday === matchday + 1);
  const ahead = upcoming.length > 0 ? upcoming : state.tournament.semis?.length ? [] : [state.tournament.final];
  const nextOpponent = (seatId: string): AuctionPlayer | null => {
    const fixture = ahead.find((entry) => entry.homeSeatId === seatId || entry.awaySeatId === seatId);
    const otherId = fixture ? (fixture.homeSeatId === seatId ? fixture.awaySeatId : fixture.homeSeatId) : null;
    return state.seats.find((entry) => entry.seatId === otherId) ?? null;
  };
  const seats = state.seats.map((seat): AuctionPlayer => {
    const { nextTactic, ...rest } = seat;
    // A bot reads the tactic its opponent played last (never the one he has just picked, which nobody has seen).
    if (seat.isBot) return { ...rest, tactic: botTalkTactic(seed, seat, lost.has(seat.seatId), nextOpponent(seat.seatId)) };
    return nextTactic ? { ...rest, tactic: nextTactic } : rest;
  });
  return touch({
    ...state,
    seats,
    // Same calendar as before: only the results of what is still to be played are new.
    tournament: { ...playTournament(seats, seed, shown, state.matchId, { format: state.format }), ...(state.tournament.titleChances ? { titleChances: state.tournament.titleChances } : {}) },
    tournamentRevisions: closed,
    tournamentRevised: closed >= auction2ChangeWindows(new Set(state.tournament.league.map((fixture) => fixture.matchday)).size, auction2TimelineOf(state)),
  }, context);
}

/** The tournament has been shown: close the match with the final ranking. */
export function finishAuction2Match(
  state: Auction2MatchState,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase === 'finished') return state;
  if (state.phase !== 'tournament' || !state.tournament) {
    throw new AuctionInvalidActionError('The tournament has not been played');
  }
  return touch({
    ...state,
    phase: 'finished',
    rankings: rankTournament(state.seats, state.tournament),
  }, context);
}

// ── Internals ────────────────────────────────────────────────────────────────

/** Live bidders other than the leader who can still put in a higher bid. */
function challengers(state: Auction2MatchState, lot: Auction2LotState): AuctionPlayer[] {
  return state.seats.filter((seat) => (
    seat.seatId !== lot.highestBidderSeatId && isLiveBidder(seat, lot) && canRaise(seat, lot)
  ));
}

/** After someone leaves the lot: settle it at once if nothing is left to decide, else null. */
function resolveIfDecided(
  state: Auction2MatchState,
  context: ResolvedAuctionEngineContext
): Auction2MatchState | null {
  const lot = state.currentLot!;
  if (lot.highestBidderSeatId) {
    return challengers(state, lot).length === 0
      ? settle(state, lot, { resolution: 'sold', winnerSeatId: lot.highestBidderSeatId, price: lot.highestBid }, context)
      : null;
  }
  const live = state.seats.filter((seat) => isLiveBidder(seat, lot));
  return live.length === 0 ? settleWithoutBid(state, lot, context) : null;
}

function settleWithoutBid(
  state: Auction2MatchState,
  lot: Auction2LotState,
  context: ResolvedAuctionEngineContext
): Auction2MatchState {
  const needers = state.seats.filter((seat) => (
    lot.eligibleSeatIds.includes(seat.seatId) && !seat.forfeited && seatNeeds(seat, lot.positionGroup)
  ));
  // Passing on a player costs every manager who needed him the no-bid penalty. A manager who can no
  // longer pay it has nothing left to pass with: the player is his, for the minimum price, out of the
  // money already set aside for that slot. This is the only way a player is given to a manager who
  // still has rivals for the position, and it is what ends an auction nobody bids in.
  // When several of them are out of money for it, the one who ran out first is served first.
  const cannotPass = needers.filter((seat) => noBidPenaltyFor(seat) < AUCTION2_MIN_PLAYER_COST);
  if (cannotPass.length > 0) {
    const order = state.cannotPassOrder ?? [];
    const first = order.map((seatId) => cannotPass.find((seat) => seat.seatId === seatId)).find(Boolean);
    return settle(state, lot, {
      resolution: 'assigned', winnerSeatId: (first ?? neediest(cannotPass)).seatId, price: AUCTION2_MIN_PLAYER_COST,
    }, context);
  }
  return settle(state, lot, { resolution: 'unsold', winnerSeatId: null, price: 0 }, context, needers);
}

function settle(
  state: Auction2MatchState,
  lot: Auction2LotState,
  outcome: { resolution: Auction2LotResolution; winnerSeatId: string | null; price: number },
  context: ResolvedAuctionEngineContext,
  penalised: readonly AuctionPlayer[] = []
): Auction2MatchState {
  const penalties: Auction2Penalty[] = outcome.resolution === 'unsold'
    ? penalised
      .map((seat) => ({ seatId: seat.seatId, amount: noBidPenaltyFor(seat) }))
      .filter((penalty) => penalty.amount > 0)
    : [];
  const charged = new Map(penalties.map((penalty) => [penalty.seatId, penalty.amount]));

  const seats = state.seats.map((seat) => {
    if (outcome.winnerSeatId === seat.seatId && lot.positionGroup === 'MGR') {
      return { ...seat, budget: seat.budget - outcome.price, manager: lot.manager ?? null };
    }
    if (outcome.winnerSeatId === seat.seatId && lot.positionGroup !== 'MGR') {
      const line = lot.positionGroup;
      return {
        ...seat,
        budget: seat.budget - outcome.price,
        team: {
          ...seat.team,
          slots: {
            ...seat.team.slots,
            [line]: [...seat.team.slots[line], lot.footballer],
          },
        },
      };
    }
    const penalty = charged.get(seat.seatId);
    return penalty ? { ...seat, budget: seat.budget - penalty } : seat;
  });

  // The queue of managers who cannot pay for another pass. A manager given a player without a bid, by
  // whichever rule, has been served and goes to the back. One who can pay again (an academy player cost
  // him nothing and freed his reserve) leaves it, and would rejoin at the back. Whoever this lot left
  // unable to pay joins behind those already waiting.
  const broke = new Set(seats.filter((seat) => noBidPenaltyFor(seat) < AUCTION2_MIN_PLAYER_COST).map((seat) => seat.seatId));
  const served = outcome.resolution === 'assigned' ? outcome.winnerSeatId : null;
  const waiting = (state.cannotPassOrder ?? []).filter((seatId) => broke.has(seatId) && seatId !== served);
  const cannotPassOrder = [
    ...waiting,
    ...seats.filter((seat) => broke.has(seat.seatId) && !waiting.includes(seat.seatId) && seat.seatId !== served).map((seat) => seat.seatId),
    ...(served && broke.has(served) ? [served] : []),
  ];

  // "Guess the price" is settled with the lot. Only a lot the table could bid on has guesses (one given out as it
  // opened was never open), and a player nobody signed has no price to guess.
  const scoutHits = state.phase === 'bidding' && outcome.resolution !== 'unsold'
    ? state.seats.filter((seat) => !seat.forfeited && scoutHit(state, seat, lot, outcome)).map((seat) => seat.seatId)
    : [];
  const scout = scoutHits.length > 0
    ? { ...state.scout, ...Object.fromEntries(scoutHits.map((seatId) => [seatId, (state.scout?.[seatId] ?? 0) + 1])) }
    : state.scout;

  return touch({
    ...state,
    phase: 'lot_result',
    seats,
    cannotPassOrder,
    ...(scout ? { scout } : {}),
    consecutiveUnsold: outcome.resolution === 'unsold' ? state.consecutiveUnsold + 1 : 0,
    currentLot: {
      ...lot,
      clockEndsAt: null,
      resolution: outcome.resolution,
      winnerSeatId: outcome.winnerSeatId,
      winningBid: outcome.price,
      penalties,
      ...(scoutHits.length > 0 ? { scoutHits } : {}),
      updatedAt: context.nowIso(),
    },
  }, context);
}

/**
 * Did this seat call the price? A person: the band he chose holds it. A bot seat that sat the lot out guesses like
 * one would (most lots, not all) and is right about as often as a decent human scout, a little more with skill.
 */
function scoutHit(
  state: Auction2MatchState,
  seat: AuctionPlayer,
  lot: Auction2LotState,
  outcome: { resolution: Auction2LotResolution; price: number }
): boolean {
  if (!seat.isBot) {
    const guess = lot.guesses?.[seat.seatId];
    return Boolean(guess) && priceInBand(outcome.price, guess!);
  }
  if (outcome.resolution !== 'sold' || outcome.price <= 0) return false;
  const satOut = !lot.eligibleSeatIds.includes(seat.seatId) || lot.outSeatIds.includes(seat.seatId);
  if (!satOut || botUnit(state.matchId, seat.seatId, lot.lotId, 'scout-guess') >= 0.65) return false;
  const skill = Math.max(0, Math.min(1, seat.botProfile?.baseSkill ?? 0.4));
  return botUnit(state.matchId, seat.seatId, lot.lotId, 'scout-right') < 0.28 + 0.22 * skill;
}

const everyoneReady = (seats: readonly AuctionPlayer[]) => (
  seats.every((seat) => seat.isBot || seat.forfeited || seat.tacticReady)
);

/** The squads are complete. Bots have made up their minds; managers get a moment to set a tactic. */
function startTactics(
  state: Auction2MatchState,
  context: ResolvedAuctionEngineContext
): Auction2MatchState {
  const seats = state.seats.map((seat): AuctionPlayer => (seat.isBot
    // A bot that paid for a manager mostly plays his way; the others let their squad decide.
    ? { ...seat, tactic: botOpeningTactic(state.matchId, seat), tacticReady: true }
    : { ...seat, tactic: seat.tactic ?? 'balanced', tacticReady: false }));
  const next = { ...state, seats, currentLot: null };
  if (everyoneReady(seats)) return startTournament(next, context);
  return touch({
    ...next,
    phase: 'tactics',
    tacticsEndsAt: addMs(context.now(), AUCTION2_TACTICS_MS),
  }, context);
}

function startTournament(
  state: Auction2MatchState,
  context: ResolvedAuctionEngineContext
): Auction2MatchState {
  const seats = fieldLineups(state.seats);
  // The January window is set up with the league and only then: a match already past its start never grows one.
  return touch(openTransferWindow({
    ...state,
    seats,
    phase: 'tournament',
    currentLot: null,
    // The title chances shown over the squads before matchday 1: own seeds, never the tournament's.
    tournament: {
      ...playTournament(seats, state.matchId, [], state.matchId, { format: state.format }),
      titleChances: titleChances(seats, `${state.matchId}|${context.createId('round')}`, titleChanceRuns(seats.length, state.format), state.format),
    },
    tournamentStartedAt: context.nowIso(),
    timeline: AUCTION2_TOURNAMENT_TIMELINE,
  }), context);
}

/** Fewest players first, then most money, then seat order. */
function neediest(seats: readonly AuctionPlayer[]): AuctionPlayer {
  return [...seats].sort((a, b) => (
    getFilledCount(a.team) - getFilledCount(b.team) || b.budget - a.budget
  ))[0];
}

function requireOpenLot(state: Auction2MatchState): Auction2LotState {
  if (state.phase !== 'bidding' || !state.currentLot) {
    throw new AuctionInvalidActionError('No lot is open for bidding');
  }
  return state.currentLot;
}

function requireLiveBidder(state: Auction2MatchState, lot: Auction2LotState, seatId: string): AuctionPlayer {
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || !lot.eligibleSeatIds.includes(seatId) || seat.forfeited || !seatNeeds(seat, lot.positionGroup)) {
    throw new AuctionInvalidActionError('Seat cannot bid on this lot');
  }
  if (lot.outSeatIds.includes(seatId)) {
    throw new AuctionInvalidActionError('Seat is out of this lot');
  }
  return seat;
}

function addMs(date: Date, ms: number): string {
  return new Date(date.getTime() + ms).toISOString();
}

/**
 * A manager walked away from the league replay ("leave and get the result"). Nothing about the match changes: his
 * squad plays on with the tactic it has, and his place and rewards are settled as if he had stayed. He is just no
 * longer indexed to it, and no vote waits for him.
 */
export function markLeftReplay(state: Auction2MatchState, seatId: string, contextInput?: AuctionEngineContext): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const seats = state.seats.map((seat) => (seat.seatId === seatId ? { ...seat, leftReplay: true } : seat));
  const skip = state.skip ? { ...state.skip, seatIds: state.skip.seatIds.filter((id) => id !== seatId) } : undefined;
  return touch({ ...state, seats, ...(skip ? { skip } : {}) }, context);
}

// ── Fast forward ─────────────────────────────────────────────────────────────

/** The managers a fast forward waits for: people still watching, with a connection. */
export function skipVoters(state: Auction2MatchState): AuctionPlayer[] {
  return state.seats.filter((seat) => !seat.isBot && !seat.forfeited && !seat.leftReplay && !seat.awaySince);
}

/** Nobody is left to show the league to: every person at the table has quit or left the replay. */
export const nobodyWatching = (state: Auction2MatchState): boolean => (
  state.seats.every((seat) => seat.isBot || seat.forfeited || seat.leftReplay)
);

function tournamentShape(state: Auction2MatchState) {
  const tournament = state.tournament!;
  return {
    matchdays: new Set(tournament.league.map((fixture) => fixture.matchday)).size,
    options: {
      finalOnPenalties: Boolean(tournament.final.penalties),
      transferAfter: state.transferWindow?.matchday ?? null,
      semis: Boolean(tournament.semis?.length),
      semisOnPenalties: Boolean(tournament.semis?.some((tie) => tie.penalties)),
    },
  };
}

/** The part of the replay a fast forward can be asked for right now, or null (not in the league, or nothing left to skip). */
export function skippableStage(state: Auction2MatchState, nowMs: number): Auction2SkipStage | null {
  if (state.phase !== 'tournament' || !state.tournament || !state.tournamentStartedAt) return null;
  const elapsed = nowMs - Date.parse(state.tournamentStartedAt);
  const timeline = auction2TimelineOf(state);
  const { matchdays, options } = tournamentShape(state);
  if (elapsed < auction2StageStartMs('matchday1', matchdays, options, timeline)) return 'intro';
  if (elapsed < auction2StageStartMs('lastTable', matchdays, options, timeline)) return 'league';
  // What is left to skip once the final is known depends on its own result (a shootout), which the wire must not
  // carry before it is played: the caller never tells a client more than "the final can be skipped".
  return elapsed < auction2StageStartMs('end', matchdays, options, timeline) ? 'final' : null;
}

/**
 * A manager asks for the fast forward of the part now showing (or takes part in one already asked for). Each bot
 * seat is given a moment at which it agrees: bots go along with the table, a second or two behind it, like people.
 */
export function applySkipVote(
  state: Auction2MatchState,
  seatId: string,
  stage: Auction2SkipStage,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const now = context.now().getTime();
  if (skippableStage(state, now) !== stage) throw new AuctionInvalidActionError('Nothing to fast forward');
  if (!skipVoters(state).some((seat) => seat.seatId === seatId)) throw new AuctionInvalidActionError('Seat is not watching this league');
  const running = state.skip?.stage === stage ? state.skip : null;
  if (running?.seatIds.includes(seatId)) return state;
  const botAt = running?.botAt ?? Object.fromEntries(state.seats.filter((seat) => seat.isBot && !seat.forfeited).map((seat) => [
    seat.seatId, new Date(now + 700 + Math.round(2_000 * botUnit(state.matchId, seat.seatId, stage, 'skip'))).toISOString(),
  ]));
  return touch({ ...state, skip: { stage, seatIds: [...(running?.seatIds ?? []), seatId], botAt } }, context);
}

/** When the fast forward asked for happens: once everyone watching wants it and the last bot has agreed. Null: not (yet) agreed. */
export function skipDueAt(state: Auction2MatchState): number | null {
  const skip = state.skip;
  if (!skip || state.phase !== 'tournament') return null;
  const voters = skipVoters(state);
  if (voters.length === 0 || !voters.every((seat) => skip.seatIds.includes(seat.seatId))) return null;
  return Math.max(0, ...Object.values(skip.botAt).map((at) => Date.parse(at)));
}

/**
 * The fast forward itself. The league's results are not touched by the clock: what moves is where the replay
 * stands. 'intro' goes to the first matchday. 'league' closes every team talk still to come before the last one
 * (each team plays on with the tactic it has, or the one just picked), and the screens go to the final table;
 * the talk before the final and the final are played as usual. 'final' closes what is left and goes to the end.
 */
export function applySkip(
  state: Auction2MatchState,
  stage: Auction2SkipStage,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const now = context.now().getTime();
  const { skip: _done, ...rest } = state;
  if (skippableStage(state, now) !== stage) return state.skip ? touch(rest, context) : state;
  const timeline = auction2TimelineOf(state);
  const { matchdays } = tournamentShape(state);
  const next = stage === 'intro' ? rest : closeTalks(rest, stage === 'league' ? matchdays : Infinity, context);
  // Read again: the final (and so its shootout) may be new after the talks closed.
  const target = auction2StageStartMs(stage === 'intro' ? 'matchday1' : stage === 'league' ? 'lastTable' : 'end', matchdays, tournamentShape(next).options, timeline);
  return touch({ ...next, tournamentStartedAt: new Date(now - target).toISOString() }, context);
}

function touch(state: Auction2MatchState, context: ResolvedAuctionEngineContext): Auction2MatchState {
  return { ...state, updatedAt: context.nowIso() };
}

/** Closes the team talks still open, one at a time as the clock would (the January window with its own), up to but not including the talk after `beforeMatchday`. */
function closeTalks(state: Auction2MatchState, beforeMatchday: number, context: ResolvedAuctionEngineContext): Auction2MatchState {
  let next = state;
  for (let guard = 0; guard < 64; guard++) {
    const talk = nextChangeMatchday(next);
    if (talk === null || talk >= beforeMatchday) break;
    next = reviseTournament(next.transferWindow && talk === next.transferWindow.matchday ? closeTransferWindow(next) : next, context);
  }
  return next;
}

/**
 * Nobody is watching any more: the rest of the league and the final are settled at once, each squad on the tactic
 * it has, and the match closes. Places, rank and rewards are exactly what the replay would have ended on.
 */
export function playOutTournament(state: Auction2MatchState, contextInput?: AuctionEngineContext): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase !== 'tournament' || !state.tournament) return state;
  const { skip: _dropped, ...rest } = state;
  return finishAuction2Match(closeTalks(rest, Infinity, context), context);
}
