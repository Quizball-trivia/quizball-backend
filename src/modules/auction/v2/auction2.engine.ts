import { botFormation, botOpeningTactic, botTalkTactic } from './auction2.bot.js';
import { AUCTION2_DECK_RULE, deckBandOf, packLevelOf, ratingInPack } from './auction2.packs.js';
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
  AUCTION2_BID_STEP,
  AUCTION2_MIN_PLAYER_COST,
  AUCTION2_TACTICS,
  AUCTION2_TACTICS_MS,
  AUCTION2_SEAT_COUNT,
  AUCTION2_STARTING_BUDGET,
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindowMs,
  auction2ChangeWindows,
  auction2HalfTimeWindowMs,
  AUCTION2_HALF_TIME_MS,
  type Auction2Timeline,
  AUCTION2_LEAGUE_SPEEDS,
  AUCTION2_SILENT,
  AUCTION2_BID_CLOCK_MS,
  AUCTION2_LAST_DEAL,
  AUCTION2_LAST_BUYER_STAR_CHANCE,
  AUCTION2_LATE_STAR_CHANCE,
  AUCTION2_SQUAD_SIZE,
  auction2ElapsedAt,
  auction2TimelineAtSpeed,
  auction2TimelineOf,
} from './auction2.constants.js';
import {
  canRaise,
  hostSeatOf,
  maxBidFor,
  sealedToCome,
  cardKeyOf,
  isBidAmountValid,
  isComputerRun,
  isLiveBidder,
  isVacant,
  needsManager,
  noBidPenaltyFor,
  seatNeeds,
} from './auction2.rules.js';
import { managerKeyOf, type Auction2ManagerCard } from './auction2.managers.js';
import { fieldLineup } from './auction2.positions.js';
import { AUCTION2_TITLE_CHANCE_BUDGET_MS, playTournament, rankTournament, titleChanceRuns, titleChances } from './auction2.tournament.js';
import { openTransferWindow } from './auction2.transfers.js';
import { drawLastDeal } from './auction2.last-deal.js';
import type {
  Auction2CardPool,
  Auction2DealPick,
  Auction2Fixture,
  Auction2LastDeal,
  Auction2LotPosition,
  Auction2LotResolution,
  Auction2LotState,
  Auction2Market,
  Auction2MatchCategory,
  Auction2MatchState,
  Auction2Penalty,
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
  /** Silent auctions in the match (ranked: always; a friendly table: its host's choice). */
  silentAuction?: boolean;
  /** The last manager of a line chooses between two cards instead of being handed one. */
  lastDeal?: boolean;
  /** The matches are played by the chance engine. */
  chanceEngine?: boolean;
  /** A friendly table's host. */
  hostUserId?: string;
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
    ...(input.hostUserId ? { hostUserId: input.hostUserId } : {}),
    ...(input.silentAuction ? { silent: planSilent(context) } : {}),
    ...(input.lastDeal ? { lastDeal: true as const } : {}),
    ...(input.chanceEngine ? { chanceEngine: true as const } : {}),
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

type SilentLine = keyof typeof AUCTION2_SILENT.lines;
const SILENT_LINES = Object.keys(AUCTION2_SILENT.lines) as SilentLine[];

/** Two of the three lines, and a moment in each: drawn when the match is made, so when they come is its own secret from the start. */
function planSilent(context: ResolvedAuctionEngineContext): NonNullable<Auction2MatchState['silent']> {
  const lines = [...SILENT_LINES];
  while (lines.length > AUCTION2_SILENT.perMatch) lines.splice(Math.floor(context.random() * lines.length), 1);
  return { held: [], plan: lines.map((line) => {
    const { from, to } = AUCTION2_SILENT.lines[line];
    return { line, at: from + (to - from) * context.random() };
  }) };
}

/**
 * Is this the lot for a silent auction? Its moment in this line has come, the line has not had one, the last one is far
 * enough back, and enough managers need the player and have the money for their numbers to mean something. A line that
 * passed without the one it was drawn for (nobody good came up, or nobody could pay) leaves it to a later line.
 */
function silentDue(state: Auction2MatchState, position: PositionGroup, needers: readonly AuctionPlayer[]): boolean {
  const { plan, held } = state.silent ?? {};
  // (A match made before there were two a match has neither.)
  if (!plan || !held || held.length >= plan.length || held.some((one) => one.line === position)) return false;
  const line = SILENT_LINES.find((entry) => entry === position);
  if (!line) return false;
  const later = SILENT_LINES.slice(SILENT_LINES.indexOf(line) + 1);
  const owed = plan.length - held.length - plan.filter((one) => later.includes(one.line as SilentLine)).length;
  const at = plan.find((one) => one.line === line)?.at ?? (owed > 0 ? AUCTION2_SILENT.lines[line].from : null);
  if (at === null) return false;
  const table = state.seats.filter((seat) => !isVacant(seat));
  const slots = table.reduce((sum, seat) => sum + seat.team.formation.required[line], 0);
  const signed = table.reduce((sum, seat) => sum + seat.team.slots[line].length, 0);
  if (signed < Math.round(slots * at) || (line === 'FWD' && signed >= slots * AUCTION2_SILENT.forwardsUntil)) return false;
  // The very first outfield lot is never one.
  if (line === 'DEF' && signed === 0) return false;
  const last = held[held.length - 1];
  if (last && state.completedLots.length + 1 - last.lotIndex <= AUCTION2_SILENT.apart) return false;
  const able = needers.filter((seat) => maxBidFor(seat) >= (seat.startingBudget ?? AUCTION2_STARTING_BUDGET) * AUCTION2_SILENT.rivalMoney);
  // The line is running out: two who can fight for him are better than a match without its silent auction.
  const rivals = signed >= slots * AUCTION2_SILENT.lastCall[line] ? 2 : AUCTION2_SILENT.rivals;
  return able.length >= Math.min(rivals, table.length);
}

/** Seats still building a squad. A manager who quit stops buying; the rest never run out of money. */
function buyers(state: Auction2MatchState): AuctionPlayer[] {
  return state.seats.filter((seat) => !isVacant(seat) && (!isTeamComplete(seat.team) || needsManager(seat)));
}

/** One of the best players of this match's pack: an 89 where the pack is of full strength. */
const isStarHere = (state: Auction2MatchState, card: AuctionFootballer) =>
  ['superstar', 'star'].includes(deckBandOf(ratingInPack(card.rating ?? 0, state.packLevel)));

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

/** What the table may know of the pack while `position` is being bought (see Auction2Market). */
function marketOf(
  state: Auction2MatchState,
  cards: Auction2CardPool,
  position: Auction2LotPosition
): Auction2Market {
  const used = new Set(state.usedCardIds);
  const left = Object.fromEntries(POSITION_GROUPS.map((line) => [
    line, (cards[line] ?? []).filter((card) => !used.has(cardKeyOf(card))).length,
  ])) as Record<PositionGroup, number>;
  const active = buyers(state);
  const lines: Auction2LotPosition[] = [...POSITION_GROUPS, 'MGR'];
  const nextLine = lines.slice(lines.indexOf(position) + 1).find((line) => active.some((seat) => seatNeeds(seat, line))) ?? null;
  // The lots to come are not shown: `nextUp` stays in the shape for clients that read it, always empty.
  return { left, nextUp: [], nextLine: position === 'MGR' ? null : nextLine };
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

  // What the bots take for a good player is read once, from the deck as it was dealt.
  if (next.completedLots.length === 0 && !next.packLevel) {
    const level = packLevelOf(cards, next.seats.length * AUCTION2_SQUAD_SIZE);
    if (level) next = { ...next, packLevel: level };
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
  const dealt = lone && next.lastDeal ? openLastDeal(next, cards, position, lone, context) : null;
  if (dealt) return dealt;
  // A silent auction is held over a good player: once one is due, the draw is made among those still in the pack.
  const worthy = !lone && silentDue(next, position, needers) ? options.filter((card) => (card.rating ?? 0) >= AUCTION2_SILENT.minRating) : [];
  const draw = worthy.length > 0 ? worthy : options;
  const pickOf = (from: readonly AuctionFootballer[]) => from[Math.floor(context.random() * from.length)];
  let footballer = pickOf(draw);
  // The line is nearly bought and the deck still holds stars: they come up while there is someone to fight for them.
  const slotsLeft = needers.reduce((sum, seat) => sum + seat.team.formation.required[position] - seat.team.slots[position].length, 0);
  if (!lone && slotsLeft <= next.seats.length && !isStarHere(next, footballer) && context.random() < AUCTION2_LATE_STAR_CHANCE) {
    const stars = draw.filter((card) => isStarHere(next, card));
    if (stars.length > 0) footballer = pickOf(stars);
  }
  // A star for the minimum price is a stroke of luck, not the rule: mostly another player comes up for the last buyer.
  if (lone && isStarHere(next, footballer) && context.random() >= AUCTION2_LAST_BUYER_STAR_CHANCE) {
    const others = draw.filter((card) => !isStarHere(next, card));
    if (others.length > 0) footballer = pickOf(others);
  }
  const lot = openLot(next, position, footballer, needers, now, context);
  const drawn: Auction2MatchState = {
    ...next,
    usedCardIds: [...new Set([...next.usedCardIds, cardKeyOf(footballer)])],
  };
  const opened: Auction2MatchState = { ...drawn, market: marketOf(drawn, cards, position) };

  if (lone) {
    return settle(opened, lot, {
      resolution: 'assigned', winnerSeatId: lone.seatId, price: AUCTION2_MIN_PLAYER_COST,
    }, context);
  }

  if (worthy.length > 0) {
    const writeMs = Math.max(opened.bidClockMs ?? 0, AUCTION2_SILENT.writeMs);
    return touch({
      ...opened,
      phase: 'bidding',
      silent: { ...opened.silent!, held: [...opened.silent!.held, { line: position, lotIndex: lot.lotIndex }] },
      currentLot: {
        ...lot, silentFrom: addMs(context.now(), AUCTION2_SILENT.introMs), sealed: {},
        clockEndsAt: addMs(context.now(), AUCTION2_SILENT.introMs + writeMs), clockMs: writeMs,
      },
    }, context);
  }

  const clockMs = opened.bidClockMs ?? context.bidClockMs;
  return touch({
    ...opened,
    phase: 'bidding',
    currentLot: { ...lot, clockEndsAt: addMs(context.now(), clockMs), clockMs },
  }, context);
}

/** The last manager of a line and his two cards. Null when the pack has not two players left for it. */
function openLastDeal(
  state: Auction2MatchState,
  cards: Auction2CardPool,
  position: PositionGroup,
  seat: AuctionPlayer,
  context: ResolvedAuctionEngineContext
): Auction2MatchState | null {
  let options = availableCards(state, cards, position);
  if (options.length === 1) {
    // One card left of the deck: the other comes from the rest of the pack.
    const seen = { ...state, usedCardIds: [...state.usedCardIds, cardKeyOf(options[0])] };
    options = [...options, ...availableCards(seen, cards, position)];
  }
  const deal = drawLastDeal({
    seatId: seat.seatId, line: position, options, mostHePays: maxBidFor(seat),
    startingBudget: seat.startingBudget ?? AUCTION2_STARTING_BUDGET, packLevel: state.packLevel,
    year: context.now().getUTCFullYear(), random: context.random,
  });
  if (!deal) return null;
  const drawn: Auction2MatchState = {
    ...state,
    usedCardIds: [...new Set([...state.usedCardIds, cardKeyOf(deal.named.footballer), cardKeyOf(deal.mystery.footballer)])],
  };
  // A table on faster clocks (the harness) deals faster too; a host's longer clock counts here as well.
  const clockMs = Math.max(state.bidClockMs ?? 0, Math.round(AUCTION2_LAST_DEAL.clockMs * context.bidClockMs / AUCTION2_BID_CLOCK_MS));
  return touch({
    ...drawn,
    phase: 'bidding',
    market: marketOf(drawn, cards, position),
    currentLot: {
      ...openLot(state, position, deal.named.footballer, [seat], context.nowIso(), context),
      deal, clockEndsAt: addMs(context.now(), clockMs), clockMs,
    },
  }, context);
}

/** The last deal: he takes one of his two cards, for the price on it. */
export function applyDeal(
  state: Auction2MatchState,
  seatId: string,
  pick: Auction2DealPick,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const lot = requireOpenLot(state);
  if (!lot.deal) throw new AuctionInvalidActionError('There is nothing to choose between');
  requireLiveBidder(state, lot, seatId);
  return settleDeal(state, lot, lot.deal, pick, context);
}

function settleDeal(
  state: Auction2MatchState,
  lot: Auction2LotState,
  deal: Auction2LastDeal,
  pick: Auction2DealPick,
  context: ResolvedAuctionEngineContext
): Auction2MatchState {
  const { footballer, price } = deal[pick];
  return settle(state, { ...lot, footballer, deal: { ...deal, pick } }, {
    resolution: 'assigned', winnerSeatId: deal.seatId, price,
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
  const opened: Auction2MatchState = { ...taken, market: marketOf(taken, cards, 'MGR') };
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
  if (lot.deal) throw new AuctionInvalidActionError('There is nobody to bid against');
  if (lot.silentFrom) return applySealed(state, seat, amount, context);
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

/**
 * The silent auction: a manager writes his number down (0: he wants no part of it), once. Nobody is told what it is.
 * When the last one is in, all are opened.
 */
function applySealed(state: Auction2MatchState, seat: AuctionPlayer, amount: number, context: ResolvedAuctionEngineContext): Auction2MatchState {
  const lot = requireOpenLot(state);
  if (lot.sealed?.[seat.seatId]) throw new AuctionInvalidActionError('Your number is already written');
  const written = amount === 0 || (Number.isSafeInteger(amount) && amount % AUCTION2_BID_STEP === 0 && amount >= AUCTION2_MIN_PLAYER_COST && amount <= maxBidFor(seat));
  if (!written) throw new AuctionInvalidActionError('Invalid auction bid');
  // A number sent during the announcement counts as written when writing opens: being early wins no tie.
  const at = lot.silentFrom && Date.parse(lot.silentFrom) > context.now().getTime() ? lot.silentFrom : context.nowIso();
  const next: Auction2LotState = { ...lot, sealed: { ...lot.sealed, [seat.seatId]: { amount, at } }, updatedAt: context.nowIso() };
  return sealedToCome(state.seats, next).length === 0
    ? openSealed(state, next, context)
    : touch({ ...state, currentLot: next }, context);
}

/** Every number is shown at once: the highest takes him for what he wrote; of two equal ones, the first written. Nobody wrote one: the lot goes as any lot without a bid. */
function openSealed(state: Auction2MatchState, lot: Auction2LotState, context: ResolvedAuctionEngineContext): Auction2MatchState {
  const inIt = (seatId: string) => state.seats.some((seat) => seat.seatId === seatId && isLiveBidder(seat, lot));
  const bids = Object.entries(lot.sealed ?? {})
    .filter(([seatId, { amount }]) => amount > 0 && inIt(seatId))
    .map(([seatId, { amount, at }], order) => ({ seatId, amount, placedAt: at, order }))
    // Lowest first, as a lot's bids stand; the winner is last. Equal numbers at the same moment: the one written first.
    .sort((a, b) => a.amount - b.amount || Date.parse(b.placedAt) - Date.parse(a.placedAt) || b.order - a.order)
    .map(({ order: _order, ...bid }) => bid);
  const best = bids[bids.length - 1];
  if (!best) return settleWithoutBid(state, lot, context);
  return settle(state, { ...lot, bids, highestBidderSeatId: best.seatId, highestBid: best.amount }, { resolution: 'sold', winnerSeatId: best.seatId, price: best.amount }, context);
}

/** "I'm out": leave this lot. The leader cannot — dropping out is how you leave a fight, not how you cancel a bid. */
export function applyOut(
  state: Auction2MatchState,
  seatId: string,
  contextInput?: AuctionEngineContext
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const lot = requireOpenLot(state);
  const seat = requireLiveBidder(state, lot, seatId);
  // He will not have the player he sees: the other card is his.
  if (lot.deal) return settleDeal(state, lot, lot.deal, 'mystery', context);
  if (lot.silentFrom) return applySealed(state, seat, 0, context);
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

/** A manager's connection dropped, or he is back. While away his seat folds for him (the caller's timer) and no vote waits for him. */
export function applyAway(
  state: Auction2MatchState,
  seatId: string,
  away: boolean,
  contextInput?: AuctionEngineContext,
  awayPresenceGen?: number
): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  const seat = state.seats.find((entry) => entry.seatId === seatId);
  if (!seat || seat.isBot || seat.forfeited) return state;
  if (Boolean(seat.awaySince) === away) {
    // A reconnect whose back mutation failed, followed by another disconnect, must refresh the away generation and timestamp.
    if (!away || awayPresenceGen === undefined || seat.awayPresenceGen === awayPresenceGen) return state;
  }
  return touch({
    ...state,
    seats: state.seats.map((entry) => {
      if (entry.seatId !== seatId) return entry;
      const { awaySince: _was, awayPresenceGen: _wasGen, ...rest } = entry;
      return away
        ? { ...rest, awaySince: context.nowIso(), ...(awayPresenceGen !== undefined ? { awayPresenceGen } : {}) }
        : rest;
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
  // The last deal: no choice is the mystery player, for the minimum price.
  if (lot.deal) return settleDeal(state, lot, lot.deal, 'mystery', context);
  // The silent auction: whoever has written nothing by now has no number in it.
  if (lot.silentFrom) return openSealed(state, lot, context);
  if (lot.highestBidderSeatId) {
    return settle(state, lot, {
      resolution: 'sold', winnerSeatId: lot.highestBidderSeatId, price: lot.highestBid,
    }, context);
  }
  return settleWithoutBid(state, lot, context);
}

/**
 * A seat left the match (quit or disconnect timeout). At a ranked or practice
 * table a bot plays it on. At a friendly one it stops buying; if it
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
  // A friendly table is its people and nobody else; every other table plays on with a bot in the empty seat.
  const takeover = (state.origin ?? 'queue') !== 'lobby';
  const seats = state.seats.map((seat) => (
    seat.seatId === seatId ? {
      ...seat, forfeited: true, isEliminated: true, ...(quit ? { quit: true } : {}),
      // (Not away any more: an absent manager's seat folds, a bot's plays.)
      ...(takeover ? { botTakeover: true as const, awaySince: undefined } : {}),
      // Left before settling on a tactic: the bot picks one.
      ...(takeover && state.phase === 'tactics' && !seat.tacticReady ? { tactic: botOpeningTactic(state.matchId, seat) } : {}),
    } : seat
  ));
  const next = { ...state, seats };
  const lot = state.currentLot;
  // Nobody left to wait for: the league starts.
  if (state.phase === 'tactics' && everyoneReady(seats)) return startTournament(next, context);
  // The bot carries on from here: a bid already made stands.
  if (takeover || state.phase !== 'bidding' || !lot || !lot.eligibleSeatIds.includes(seatId)) {
    return touch(next, context);
  }

  // It was his to choose and nobody else wants a player here: the lot closes, and costs no one anything.
  if (lot.deal) return settle(next, lot, { resolution: 'unsold', winnerSeatId: null, price: 0 }, context);

  if (lot.silentFrom) {
    // His number goes with him; the others may all have written theirs.
    const { [seatId]: _gone, ...sealed } = lot.sealed ?? {};
    const left: Auction2LotState = { ...lot, outSeatIds: [...new Set([...lot.outSeatIds, seatId])], sealed, updatedAt: context.nowIso() };
    return sealedToCome(seats, left).length === 0 ? openSealed(next, left, context) : touch({ ...next, currentLot: left }, context);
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
    // At half-time it is for the managers whose match it is.
    const half = nextHalfTime(state);
    if (half && !tiesOf(state, half).some((tie) => tie.homeSeatId === seatId || tie.awaySeatId === seatId)) throw new AuctionInvalidActionError('Only the managers playing this match can change their tactic');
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

/** The knockout round whose half-time break is the next talk to close (once the league's have), or null when there is none left. */
export function nextHalfTime(state: Auction2MatchState): 'semi' | 'final' | null {
  if (state.phase !== 'tournament' || !state.tournament || state.tournamentRevised) return null;
  const timeline = auction2TimelineOf(state);
  if (!timeline.halfTimeMs) return null;
  const closed = (state.tournamentRevisions ?? 0) - auction2ChangeWindows(leagueMatchdaysOf(state), timeline);
  return closed < 0 ? null : knockoutRounds(state)[closed] ?? null;
}

const leagueMatchdaysOf = (state: Auction2MatchState): number => new Set(state.tournament?.league.map((fixture) => fixture.matchday) ?? []).size;
const knockoutRounds = (state: Auction2MatchState): ('semi' | 'final')[] => (state.tournament?.semis?.length ? ['semi', 'final'] : ['final']);
const tiesOf = (state: Auction2MatchState, round: 'semi' | 'final'): readonly Auction2Fixture[] => (round === 'semi' ? state.tournament?.semis ?? [] : state.tournament ? [state.tournament.final] : []);

/** When the next talk opens and closes, after the replay started: one before a match, or a half-time break. Null when all have closed. */
export function nextTalkMs(state: Auction2MatchState): { opensMs: number; closesMs: number } | null {
  const timeline = auction2TimelineOf(state), transferAfter = state.transferWindow?.matchday ?? null;
  const matchday = nextChangeMatchday(state);
  if (matchday !== null) return auction2ChangeWindowMs(matchday, transferAfter, timeline);
  const half = nextHalfTime(state);
  return half && auction2HalfTimeWindowMs(half, leagueMatchdaysOf(state), {
    transferAfter, semis: Boolean(state.tournament!.semis?.length), semisOnPenalties: Boolean(state.tournament!.semis?.some((tie) => tie.penalties)),
  }, timeline);
}

/** A team talk is open: the few seconds before a match, or at half-time, in which a manager may change his tactic. */
export function changeWindowOpen(state: Auction2MatchState, nowMs: number): boolean {
  const talk = nextTalkMs(state);
  if (!talk || !state.tournamentStartedAt) return false;
  const started = Date.parse(state.tournamentStartedAt);
  return nowMs >= started + talk.opensMs && nowMs < started + talk.closesMs;
}

/** The managers' choices take effect, and the bots make theirs. `lost`: who has just lost, or is behind at the break. */
function afterTalk(state: Auction2MatchState, seed: string, lost: ReadonlySet<string>, opponentOf: (seatId: string) => AuctionPlayer | null, playing: ReadonlySet<string> | null): AuctionPlayer[] {
  return state.seats.map((seat): AuctionPlayer => {
    const { nextTactic, ...rest } = seat;
    if (playing && !playing.has(seat.seatId)) return rest;
    // A bot reads the tactic its opponent played last (never the one he has just picked, which nobody has seen).
    if (isComputerRun(seat)) return { ...rest, tactic: botTalkTactic(seed, seat, lost.has(seat.seatId), opponentOf(seat.seatId)) };
    return nextTactic ? { ...rest, tactic: nextTactic } : rest;
  });
}

const seatAt = (state: Auction2MatchState, seatId: string | null): AuctionPlayer | null => state.seats.find((entry) => entry.seatId === seatId) ?? null;
/** What the league and the knockouts of this match are played with. */
const playOptions = (state: Auction2MatchState) => ({ format: state.format, chanceEngine: state.chanceEngine, halfTime: Boolean(state.chanceEngine && auction2TimelineOf(state).halfTimeMs) });

/** The half-time break is over: the first half stands, the second is played with the tactics chosen in it. */
function resumeAfterBreak(state: Auction2MatchState, round: 'semi' | 'final', context: ResolvedAuctionEngineContext): Auction2MatchState {
  const tournament = state.tournament!;
  const seed = `${state.matchId}|${context.createId('round')}`;
  const ties = tiesOf(state, round);
  const behind = new Set(ties.flatMap((tie) => (!tie.atBreak || tie.atBreak.home === tie.atBreak.away ? [] : [tie.atBreak.home < tie.atBreak.away ? tie.homeSeatId : tie.awaySeatId])));
  const opponentOf = (seatId: string) => {
    const tie = ties.find((entry) => entry.homeSeatId === seatId || entry.awaySeatId === seatId);
    return tie ? seatAt(state, tie.homeSeatId === seatId ? tie.awaySeatId : tie.homeSeatId) : null;
  };
  const seats = afterTalk(state, seed, behind, opponentOf, new Set(ties.flatMap((tie) => [tie.homeSeatId, tie.awaySeatId])));
  const closed = (state.tournamentRevisions ?? 0) + 1;
  return touch({
    ...state,
    seats,
    tournament: {
      ...playTournament(seats, seed, tournament.league, state.matchId, { ...playOptions(state), afterBreak: { stage: round, semis: tournament.semis, final: tournament.final } }),
      ...(tournament.titleChances ? { titleChances: tournament.titleChances } : {}),
    },
    tournamentRevisions: closed,
    tournamentRevised: round === 'final',
  }, context);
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
  const half = nextHalfTime(state);
  if (half) return resumeAfterBreak(state, half, context);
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
    return seatAt(state, otherId);
  };
  const seats = afterTalk(state, seed, lost, nextOpponent, null);
  return touch({
    ...state,
    seats,
    // Same calendar as before: only the results of what is still to be played are new.
    tournament: { ...playTournament(seats, seed, shown, state.matchId, playOptions(state)), ...(state.tournament.titleChances ? { titleChances: state.tournament.titleChances } : {}) },
    tournamentRevisions: closed,
    // (With a break in the knockouts there are talks to come after the league's.)
    tournamentRevised: !auction2TimelineOf(state).halfTimeMs && closed >= auction2ChangeWindows(leagueMatchdaysOf(state), auction2TimelineOf(state)),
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
    lot.eligibleSeatIds.includes(seat.seatId) && !isVacant(seat) && seatNeeds(seat, lot.positionGroup)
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

  return touch({
    ...state,
    phase: 'lot_result',
    seats,
    cannotPassOrder,
    consecutiveUnsold: outcome.resolution === 'unsold' ? state.consecutiveUnsold + 1 : 0,
    currentLot: {
      ...lot,
      clockEndsAt: null,
      resolution: outcome.resolution,
      winnerSeatId: outcome.winnerSeatId,
      winningBid: outcome.price,
      penalties,
      updatedAt: context.nowIso(),
    },
  }, context);
}

const everyoneReady = (seats: readonly AuctionPlayer[]) => (
  seats.every((seat) => seat.isBot || seat.forfeited || seat.tacticReady)
);

/** The squads are complete. Bots have made up their minds; managers get a moment to set a tactic. */
function startTactics(
  state: Auction2MatchState,
  context: ResolvedAuctionEngineContext
): Auction2MatchState {
  const seats = state.seats.map((seat): AuctionPlayer => (isComputerRun(seat)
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
  const timeline = leagueTimeline(state, AUCTION2_TOURNAMENT_TIMELINE);
  // The January window is set up with the league and only then: a match already past its start never grows one.
  return touch(openTransferWindow({
    ...state,
    seats,
    phase: 'tournament',
    currentLot: null,
    // The title chances shown over the squads before matchday 1: own seeds, never the tournament's.
    tournament: {
      ...playTournament(seats, state.matchId, [], state.matchId, playOptions({ ...state, timeline })),
      titleChances: titleChances(seats, `${state.matchId}|${context.createId('round')}`, titleChanceRuns(seats.length, state.format), state.format, AUCTION2_TITLE_CHANCE_BUDGET_MS, state.chanceEngine),
    },
    tournamentStartedAt: context.nowIso(),
    timeline,
  }), context);
}

/** The knockouts of the chance engine have a half-time break: only that engine can play a second half again. */
const leagueTimeline = (state: Auction2MatchState, base: Auction2Timeline): Auction2Timeline => (state.chanceEngine ? { ...base, halfTimeMs: AUCTION2_HALF_TIME_MS } : base);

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
  if (!seat || !lot.eligibleSeatIds.includes(seatId) || isVacant(seat) || !seatNeeds(seat, lot.positionGroup)) {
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

/** A manager walked away from the league replay. Nothing about the match changes; he is just no longer indexed to it. */
export function markLeftReplay(state: Auction2MatchState, seatId: string, contextInput?: AuctionEngineContext): Auction2MatchState {
  return touch({ ...state, seats: state.seats.map((seat) => (seat.seatId === seatId ? { ...seat, leftReplay: true } : seat)) }, resolveAuctionContext(contextInput));
}

/**
 * The host of a friendly table sets how fast the league plays. No result changes and nothing is skipped: the replay
 * stays at the moment it is at and runs on to the new timetable. The time to choose a tactic is never shortened.
 */
export function applyLeagueSpeed(state: Auction2MatchState, seatId: string, speed: number, contextInput?: AuctionEngineContext): Auction2MatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase !== 'tournament' || !state.tournament || !state.tournamentStartedAt) throw new AuctionInvalidActionError('The league is not being shown');
  if (hostSeatOf(state)?.seatId !== seatId) throw new AuctionInvalidActionError('Only the host sets the speed');
  if (!(AUCTION2_LEAGUE_SPEEDS as readonly number[]).includes(speed)) throw new AuctionInvalidActionError('Unknown speed');
  const from = auction2TimelineOf(state);
  if ((from.speed ?? 1) === speed) return state;
  const { halfTimeMs } = from;
  const to: Auction2Timeline = { ...auction2TimelineAtSpeed(speed), ...(halfTimeMs ? { halfTimeMs } : {}) };
  const now = context.now().getTime();
  const { tournament } = state;
  const elapsed = auction2ElapsedAt(now - Date.parse(state.tournamentStartedAt), new Set(tournament.league.map((fixture) => fixture.matchday)).size, {
    finalOnPenalties: Boolean(tournament.final.penalties),
    transferAfter: state.transferWindow?.matchday ?? null,
    semis: Boolean(tournament.semis?.length),
    semisOnPenalties: Boolean(tournament.semis?.some((tie) => tie.penalties)),
  }, from, to);
  return touch({ ...state, timeline: to, tournamentStartedAt: new Date(now - elapsed).toISOString() }, context);
}

function touch(state: Auction2MatchState, context: ResolvedAuctionEngineContext): Auction2MatchState {
  return { ...state, updatedAt: context.nowIso() };
}
