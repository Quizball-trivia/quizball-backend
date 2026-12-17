import {
  AUCTION_SEAT_COUNT,
  FORMATIONS,
  POSITION_GROUPS,
  STARTING_BUDGET,
} from './auction.constants.js';
import {
  canPlayerContinue,
  createEmptyTeam,
  getEmptySlots,
  getMaxBid,
  isBidValid,
  needsPosition,
  rankAuctionPlayers,
  shouldEliminateAfterPurchase,
} from './auction-rules.js';
import type {
  AuctionBotProfile,
  AuctionFootballer,
  AuctionPlayer,
  FormationName,
  PositionGroup,
} from './auction.types.js';
import type {
  AuctionBidState,
  AuctionMatchOrigin,
  AuctionMatchState,
  AuctionRoundState,
  AuctionSoloPickOptionState,
} from './auction-match-state.js';
import {
  resolveAuctionContext,
  type AuctionEngineContext,
  type ResolvedAuctionEngineContext,
} from './auction-context.js';

export type { AuctionEngineContext } from './auction-context.js';

export type AuctionCardPool = Partial<Record<PositionGroup, readonly AuctionFootballer[]>>;

export interface CreateInitialAuctionMatchInput {
  matchId?: string;
  humanUserId: string;
  humanDisplayName: string;
  humanPlayers?: readonly {
    userId: string;
    displayName: string;
    ballId?: string;
    avatarCustomization?: unknown | null;
    tier?: string | null;
    rp?: number | null;
    isGuest?: boolean;
  }[];
  // AI bidder profiles (name + avatar) for the seats not filled by humans.
  // Picked by the realtime layer from the shared AI pool so bots look like
  // real people; falls back to `Bot N` when not supplied (e.g. pure-engine tests).
  //
  // A PERSISTENT roster bot additionally carries its real `userId` (so the match
  // lands in that bot's public history) and its `botProfile` (bidding
  // personality). Ephemeral bots leave both unset and keep `userId: null`.
  bots?: readonly {
    ballId?: string;
    userId?: string | null;
    displayName: string;
    avatarUrl?: string | null;
    botProfile?: AuctionBotProfile | null;
    tier?: string | null;
    rp?: number | null;
  }[];
  formation?: FormationName;
  locale?: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  origin?: AuctionMatchOrigin;
  sourceLobbyId?: string;
  context?: AuctionEngineContext;
}

export class AuctionEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class AuctionInvalidActionError extends AuctionEngineError {}

export function createInitialAuctionMatch(input: CreateInitialAuctionMatchInput): AuctionMatchState {
  const context = resolveAuctionContext(input.context);
  const now = context.nowIso();
  const formation = input.formation ?? pickOne(FORMATIONS, context.random).name;
  const humanPlayers = input.humanPlayers && input.humanPlayers.length > 0
    ? [...input.humanPlayers]
    : [{ userId: input.humanUserId, displayName: input.humanDisplayName }];
  if (humanPlayers.length > AUCTION_SEAT_COUNT) {
    throw new AuctionEngineError('Auction match cannot exceed seat count');
  }
  const seats: AuctionPlayer[] = [
    ...humanPlayers.map((player, index) => ({
      seatId: humanPlayers.length === 1 ? 'seat-human' : `seat-human-${index + 1}`,
      userId: player.userId,
      displayName: player.displayName,
      avatarCustomization: player.avatarCustomization ?? null,
      ballId: player.ballId,
      tier: player.tier ?? null,
      rp: player.rp ?? null,
      isBot: false,
      ...(player.isGuest ? { isGuest: true } : {}),
      budget: STARTING_BUDGET,
      startingBudget: STARTING_BUDGET,
      team: createEmptyTeam(formation),
      isEliminated: false,
    })),
    ...Array.from({ length: AUCTION_SEAT_COUNT - humanPlayers.length }, (_, index) => ({
      seatId: context.createId('bot-seat') || `seat-bot-${index + 1}`,
      // Persistent roster bots seat with their REAL user id; ephemeral bots keep
      // the historical null. `isBot` stays true either way — a userId on a bot
      // seat must never be read as "this is a human".
      userId: input.bots?.[index]?.userId ?? null,
      displayName: input.bots?.[index]?.displayName ?? `Bot ${index + 1}`,
      avatarUrl: input.bots?.[index]?.avatarUrl ?? null,
      ballId: input.bots?.[index]?.ballId,
      botProfile: input.bots?.[index]?.botProfile ?? null,
      tier: input.bots?.[index]?.tier ?? null,
      rp: input.bots?.[index]?.rp ?? null,
      isBot: true,
      budget: STARTING_BUDGET,
      startingBudget: STARTING_BUDGET,
      team: createEmptyTeam(formation),
      isEliminated: false,
    })),
  ];

  return {
    matchId: input.matchId ?? context.createId('match'),
    version: 0,
    locale: input.locale ?? 'en',
    origin: input.origin ?? 'queue',
    ...(input.sourceLobbyId ? { sourceLobbyId: input.sourceLobbyId } : {}),
    phase: 'created',
    formation,
    seats,
    currentRound: null,
    completedRounds: [],
    soloPick: null,
    usedClueCardIds: [],
    rankings: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function pickNextPosition(
  state: AuctionMatchState,
  cards: AuctionCardPool,
  contextInput?: AuctionEngineContext
): PositionGroup | null {
  const context = resolveAuctionContext(contextInput);
  const activePlayers = state.seats.filter(canPlayerContinue);
  const candidates = POSITION_GROUPS.filter((position) => (
    activePlayers.some((player) => needsPosition(player, position))
    && getAvailableFootballers(cards, position, state.usedClueCardIds).length > 0
  ));

  if (candidates.length === 0) return null;
  return pickOne(candidates, context.random);
}

export function startBiddingRound(
  state: AuctionMatchState,
  positionGroup: PositionGroup,
  footballer: AuctionFootballer,
  needers: readonly AuctionPlayer[],
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const now = context.nowIso();
  // The opening turn ROTATES with the round count instead of being a fresh
  // shuffle: a random draw could hand the same seat the opener many rounds
  // in a row. Rotation happens WITHIN the needer list (in stable seat
  // order) — rotating all seats and filtering afterward would bias the
  // opener toward whichever needers sit after a non-needer's offset. Who
  // opens FIRST still varies match to match: seat order comes from
  // matchmaking, so the rotation's starting seat is already arbitrary.
  const neederIds = new Set(needers.map((player) => player.seatId));
  const neederOrder = state.seats
    .map((player) => player.seatId)
    .filter((seatId) => neederIds.has(seatId));
  const offset = state.completedRounds.length % Math.max(1, neederOrder.length);
  const turnOrder = [...neederOrder.slice(offset), ...neederOrder.slice(0, offset)];
  const round: AuctionRoundState = {
    roundId: context.createId('round'),
    roundIndex: state.completedRounds.length + 1,
    positionGroup,
    footballer,
    clueRevealIndex: 0,
    bids: [],
    highestBidderSeatId: null,
    highestBid: 0,
    startingPrice: footballer.startingPrice,
    winnerSeatId: null,
    winningBid: 0,
    revealed: false,
    turnOrder,
    currentTurnSeatId: null,
    foldedSeatIds: [],
    turnEndsAt: null,
    biddingStartsAt: null,
    startedAt: now,
    updatedAt: now,
  };

  return touch({
    ...state,
    phase: 'clue_reveal',
    currentRound: round,
    soloPick: null,
    usedClueCardIds: appendUsedClueCardId(state.usedClueCardIds, footballer),
  }, context);
}

export function startSoloPick(
  state: AuctionMatchState,
  playerSeatId: string,
  positionGroup: PositionGroup,
  optionA: AuctionFootballer,
  optionB: AuctionFootballer,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const now = context.nowIso();

  return touch({
    ...state,
    phase: 'solo_pick',
    currentRound: null,
    soloPick: {
      playerSeatId,
      positionGroup,
      optionA: { type: 'revealed', footballer: optionA },
      optionB: {
        type: 'mystery',
        footballer: optionB,
      },
      selectedOption: null,
      startedAt: now,
    },
    usedClueCardIds: appendUsedClueCardId(
      appendUsedClueCardId(state.usedClueCardIds, optionA),
      optionB
    ),
  }, context);
}

export function selectSoloPickOption(
  state: AuctionMatchState,
  playerSeatId: string,
  option: 'A' | 'B',
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  if (state.phase !== 'solo_pick' || !state.soloPick) {
    throw new AuctionInvalidActionError('No active solo pick');
  }
  if (state.soloPick.playerSeatId !== playerSeatId) {
    throw new AuctionInvalidActionError('Solo pick belongs to another seat');
  }

  const selected = option === 'A' ? state.soloPick.optionA : state.soloPick.optionB;
  // Solo picks are not free: under profit scoring a zero-cost card would count
  // its whole value as profit — a match-deciding subsidy for whoever lands the
  // uncontested rounds. Charge the opening price, capped at what the seat can
  // afford while still filling its remaining slots (same cap as a normal bid).
  const soloSeat = state.seats.find((seat) => seat.seatId === playerSeatId);
  const soloPrice = soloSeat
    ? Math.max(0, Math.min(
        selected.footballer.startingPrice,
        getMaxBid(soloSeat.budget, getEmptySlots(soloSeat.team))
      ))
    : 0;
  const players = assignFootballerToSquad(
    state.seats,
    playerSeatId,
    selected.footballer,
    soloPrice,
    state.soloPick.positionGroup
  );
  const completedRound = createCompletedSoloPickRound(state, selected, context, soloPrice);

  return touch({
    ...state,
    phase: 'created',
    seats: players,
    currentRound: null,
    completedRounds: [...state.completedRounds, completedRound],
    soloPick: {
      ...state.soloPick,
      selectedOption: option,
    },
  }, context);
}

export function revealNextClue(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireCurrentRound(state);
  if (state.phase !== 'clue_reveal') {
    throw new AuctionInvalidActionError('Cannot reveal clue outside clue reveal phase');
  }

  const clueCount = round.footballer.clues?.length ?? 0;
  if (round.clueRevealIndex >= clueCount) return state;

  return touch({
    ...state,
    currentRound: {
      ...round,
      clueRevealIndex: round.clueRevealIndex + 1,
      updatedAt: context.nowIso(),
    },
  }, context);
}

/**
 * Opens the study window that sits between the last clue and the first turn:
 * every clue is on screen and players get the configured study duration to read them
 * before anyone can bid. Stays in `clue_reveal` — only `biddingStartsAt` moves.
 */
export function beginClueStudy(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireCurrentRound(state);
  if (state.phase !== 'clue_reveal') {
    throw new AuctionInvalidActionError('Cannot start clue study outside clue reveal phase');
  }
  const clueCount = round.footballer.clues?.length ?? 0;
  if (round.clueRevealIndex < clueCount) {
    throw new AuctionInvalidActionError('All clues must be revealed before the study window');
  }

  return touch({
    ...state,
    currentRound: {
      ...round,
      biddingStartsAt: addMs(context.now(), context.clueStudyMs),
      updatedAt: context.nowIso(),
    },
  }, context);
}

export function startBidding(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireCurrentRound(state);
  if (state.phase !== 'clue_reveal') {
    throw new AuctionInvalidActionError('Cannot start bidding outside clue reveal phase');
  }
  const clueCount = round.footballer.clues?.length ?? 0;
  if (round.clueRevealIndex < clueCount) {
    throw new AuctionInvalidActionError('All clues must be revealed before bidding starts');
  }

  const firstTurn = getNextBidderSeatId(
    { ...round, currentTurnSeatId: round.turnOrder.at(-1) ?? null },
    state.seats
  );

  if (!firstTurn) {
    return resolveUnsoldRound(state, context);
  }

  return touch({
    ...state,
    phase: 'bidding',
    currentRound: {
      ...round,
      currentTurnSeatId: firstTurn,
      turnEndsAt: addMs(context.now(), getTurnMs(round, context)),
      biddingStartsAt: null,
      updatedAt: context.nowIso(),
    },
  }, context);
}

export function applyBid(
  state: AuctionMatchState,
  seatId: string,
  amount: number,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireBiddingRound(state);
  const player = requireCurrentTurnPlayer(state, seatId);

  if (round.highestBidderSeatId === seatId) {
    throw new AuctionInvalidActionError('Current high bidder cannot bid against themselves');
  }

  const emptySlots = getEmptySlots(player.team);
  if (!isBidValid({
    amount,
    budget: player.budget,
    emptySlots,
    startingPrice: round.startingPrice,
    highestBid: round.highestBid,
  })) {
    throw new AuctionInvalidActionError('Invalid auction bid');
  }

  const nextRound = {
    ...round,
    bids: [...round.bids, { seatId, amount, placedAt: context.nowIso() }],
    highestBidderSeatId: seatId,
    highestBid: amount,
    updatedAt: context.nowIso(),
  };

  return advanceTurnOrResolveRound({ ...state, currentRound: nextRound }, context);
}

export function applyFold(
  state: AuctionMatchState,
  seatId: string,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireBiddingRound(state);
  requireCurrentTurnPlayer(state, seatId);

  // The opener may pass like anyone else. If every seat passes, the round
  // resolves unsold and the flow draws a fresh card — nobody is ever forced
  // to buy a lot they did not choose.
  const nextRound = {
    ...round,
    foldedSeatIds: unique([...round.foldedSeatIds, seatId]),
    updatedAt: context.nowIso(),
  };

  return advanceTurnOrResolveRound({ ...state, currentRound: nextRound }, context);
}

export function applyTurnTimeout(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireBiddingRound(state);
  const seatId = round.currentTurnSeatId;
  if (!seatId) throw new AuctionInvalidActionError('No active turn');

  // A timeout is always a pass — opening turn included. Auto-buying the
  // starting price on the opener's timeout forced players into purchases
  // they never chose; letting the round resolve unsold is the fair outcome.
  const nextRound = {
    ...round,
    foldedSeatIds: unique([...round.foldedSeatIds, seatId]),
    updatedAt: context.nowIso(),
  };
  return advanceTurnOrResolveRound({ ...state, currentRound: nextRound }, context);
}

export function advanceTurnOrResolveRound(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireBiddingRound(state);
  const remaining = getRemainingBidders(round, state.seats);

  if (round.highestBidderSeatId && remaining.length <= 1) {
    return resolveRoundWin(state, context);
  }

  const nextSeatId = getNextBidderSeatId(round, state.seats);
  if (!nextSeatId) {
    return round.highestBidderSeatId
      ? resolveRoundWin(state, context)
      : resolveUnsoldRound(state, context);
  }

  return touch({
    ...state,
    currentRound: {
      ...round,
      currentTurnSeatId: nextSeatId,
      turnEndsAt: addMs(context.now(), getTurnMs(round, context)),
      updatedAt: context.nowIso(),
    },
  }, context);
}

export function resolveRoundWin(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireCurrentRound(state);
  if (!round.highestBidderSeatId) {
    throw new AuctionInvalidActionError('Cannot resolve round win without a bidder');
  }

  const seats = assignFootballerToSquad(
    state.seats,
    round.highestBidderSeatId,
    round.footballer,
    round.highestBid,
    round.positionGroup
  );

  return touch({
    ...state,
    phase: 'reveal',
    seats,
    currentRound: {
      ...round,
      currentTurnSeatId: null,
      turnEndsAt: null,
      biddingStartsAt: null,
      winnerSeatId: round.highestBidderSeatId,
      winningBid: round.highestBid,
      revealed: true,
      clueRevealIndex: round.footballer.clues?.length ?? round.clueRevealIndex,
      updatedAt: context.nowIso(),
    },
  }, context);
}

/**
 * Remove a (forfeiting) seat's bid leadership from the current round: when it
 * holds the highest bid, recompute the highest bid from the remaining bids of
 * seats that are still live (not folded, not eliminated). A quitter must never
 * win the round — without this, resolveRoundWin would still assign the
 * footballer to the forfeited seat once the others fold out.
 */
export function stripSeatBidLeadership(
  state: AuctionMatchState,
  seatId: string
): AuctionMatchState {
  const round = state.currentRound;
  if (!round || round.highestBidderSeatId !== seatId) return state;

  const liveBids = round.bids.filter((bid) => {
    if (bid.seatId === seatId) return false;
    if (round.foldedSeatIds.includes(bid.seatId)) return false;
    const bidder = state.seats.find((entry) => entry.seatId === bid.seatId);
    return Boolean(bidder) && !bidder!.isEliminated;
  });
  const top = liveBids.reduce<AuctionBidState | null>((best, bid) => (
    !best || bid.amount > best.amount ? bid : best
  ), null);

  return {
    ...state,
    currentRound: {
      ...round,
      highestBidderSeatId: top?.seatId ?? null,
      highestBid: top?.amount ?? 0,
    },
  };
}

export function resolveUnsoldRound(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  const round = requireCurrentRound(state);
  const unsoldRound = {
    ...round,
    currentTurnSeatId: null,
    turnEndsAt: null,
    biddingStartsAt: null,
    winnerSeatId: null,
    winningBid: 0,
    revealed: true,
    clueRevealIndex: round.footballer.clues?.length ?? round.clueRevealIndex,
    updatedAt: context.nowIso(),
  };

  // An unsold lot goes through the same reveal as a sold one (winnerSeatId
  // null) so everyone sees who the passed-on player was; the post-reveal
  // advance moves it into completedRounds and draws a fresh card.
  return touch({
    ...state,
    phase: 'reveal',
    currentRound: unsoldRound,
  }, context);
}

export function assignFootballerToSquad(
  players: readonly AuctionPlayer[],
  seatId: string,
  footballer: AuctionFootballer,
  price: number,
  positionGroup: PositionGroup = footballer.positionGroup
): AuctionPlayer[] {
  return players.map((player) => {
    if (player.seatId !== seatId) return player;

    const budget = player.budget - price;
    const slots = {
      ...player.team.slots,
      [positionGroup]: [...player.team.slots[positionGroup], footballer],
    };
    const team = { ...player.team, slots };
    const emptySlots = getEmptySlots(team);

    return {
      ...player,
      budget,
      team,
      isEliminated: shouldEliminateAfterPurchase(budget, emptySlots),
    };
  });
}

export function advanceToNextRoundOrFinish(
  state: AuctionMatchState,
  cards: AuctionCardPool,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  let nextState = state;

  if (nextState.phase === 'reveal' && nextState.currentRound) {
    nextState = {
      ...nextState,
      phase: 'created',
      completedRounds: [...nextState.completedRounds, nextState.currentRound],
      currentRound: null,
    };
  }

  if (nextState.seats.every((player) => !canPlayerContinue(player))) {
    return finishMatch(nextState, context);
  }

  const position = pickNextPosition(nextState, cards, context);
  if (!position) {
    return finishMatch(nextState, context);
  }

  const needers = nextState.seats.filter((player) => canPlayerContinue(player) && needsPosition(player, position));
  const available = getAvailableFootballers(cards, position, nextState.usedClueCardIds);
  const [optionA, optionB] = available;

  if (!optionA) {
    return finishMatch(nextState, context);
  }

  if (needers.length === 1) {
    return startSoloPick(nextState, needers[0].seatId, position, optionA, optionB ?? optionA, context);
  }

  return startBiddingRound(nextState, position, optionA, needers, context);
}

export function finishMatch(
  state: AuctionMatchState,
  contextInput?: AuctionEngineContext
): AuctionMatchState {
  const context = resolveAuctionContext(contextInput);
  return touch({
    ...state,
    phase: 'finished',
    currentRound: null,
    soloPick: null,
    rankings: rankAuctionPlayers(state.seats),
  }, context);
}

function requireCurrentRound(state: AuctionMatchState): AuctionRoundState {
  if (!state.currentRound) throw new AuctionInvalidActionError('No active auction round');
  return state.currentRound;
}

function requireBiddingRound(state: AuctionMatchState): AuctionRoundState {
  const round = requireCurrentRound(state);
  if (state.phase !== 'bidding') {
    throw new AuctionInvalidActionError('No active bidding round');
  }
  return round;
}

function requireCurrentTurnPlayer(state: AuctionMatchState, seatId: string): AuctionPlayer {
  const round = requireBiddingRound(state);
  if (round.currentTurnSeatId !== seatId) {
    throw new AuctionInvalidActionError('Not this seat turn');
  }
  const player = state.seats.find((seat) => seat.seatId === seatId);
  if (!player || player.isEliminated || !needsPosition(player, round.positionGroup)) {
    throw new AuctionInvalidActionError('Seat cannot bid this round');
  }
  if (round.foldedSeatIds.includes(seatId)) {
    throw new AuctionInvalidActionError('Seat already folded');
  }
  return player;
}

function getRemainingBidders(round: AuctionRoundState, players: readonly AuctionPlayer[]): AuctionPlayer[] {
  return round.turnOrder
    .filter((seatId) => !round.foldedSeatIds.includes(seatId))
    .map((seatId) => players.find((player) => player.seatId === seatId))
    .filter((player): player is AuctionPlayer => (
      Boolean(player)
      && !player!.isEliminated
      && needsPosition(player!, round.positionGroup)
    ));
}

function getNextBidderSeatId(round: AuctionRoundState, players: readonly AuctionPlayer[]): string | null {
  const startIndex = round.currentTurnSeatId ? round.turnOrder.indexOf(round.currentTurnSeatId) : -1;
  const noBidYet = !round.highestBidderSeatId;

  for (let step = 1; step <= round.turnOrder.length; step++) {
    const seatId = round.turnOrder[(startIndex + step) % round.turnOrder.length];
    if (round.foldedSeatIds.includes(seatId)) continue;
    if (seatId === round.highestBidderSeatId) continue;

    const player = players.find((entry) => entry.seatId === seatId);
    if (!player || player.isEliminated || !needsPosition(player, round.positionGroup)) continue;
    if (noBidYet && getMaxBid(player.budget, getEmptySlots(player.team)) < round.startingPrice) continue;

    return seatId;
  }

  return null;
}

function createCompletedSoloPickRound(
  state: AuctionMatchState,
  selected: AuctionSoloPickOptionState,
  context: ResolvedAuctionEngineContext,
  price: number
): AuctionRoundState {
  if (!state.soloPick) throw new AuctionInvalidActionError('No active solo pick');
  const now = context.nowIso();
  const seatId = state.soloPick.playerSeatId;
  const footballer = selected.footballer;
  return {
    roundId: context.createId('round'),
    roundIndex: state.completedRounds.length + 1,
    positionGroup: state.soloPick.positionGroup,
    footballer,
    clueRevealIndex: footballer.clues?.length ?? 0,
    bids: [{ seatId, amount: price, placedAt: now }],
    highestBidderSeatId: seatId,
    highestBid: price,
    startingPrice: footballer.startingPrice,
    winnerSeatId: seatId,
    winningBid: price,
    revealed: true,
    turnOrder: [seatId],
    currentTurnSeatId: null,
    foldedSeatIds: [],
    turnEndsAt: null,
    biddingStartsAt: null,
    startedAt: now,
    updatedAt: now,
  };
}

function getAvailableFootballers(
  cards: AuctionCardPool,
  position: PositionGroup,
  usedClueCardIds: readonly string[]
): AuctionFootballer[] {
  const used = new Set(usedClueCardIds);
  return (cards[position] ?? []).filter((card) => !card.clueCardId || !used.has(card.clueCardId));
}

export function getTurnMs(
  round: AuctionRoundState,
  contextInput?: AuctionEngineContext
): number {
  const context = resolveAuctionContext(contextInput);
  return round.highestBidderSeatId ? context.raiseTurnMs : context.openingTurnMs;
}

function appendUsedClueCardId(
  usedClueCardIds: readonly string[],
  footballer: AuctionFootballer
): string[] {
  if (!footballer.clueCardId || usedClueCardIds.includes(footballer.clueCardId)) {
    return [...usedClueCardIds];
  }
  return [...usedClueCardIds, footballer.clueCardId];
}

function addMs(date: Date, ms: number): string {
  return new Date(date.getTime() + ms).toISOString();
}

function touch(state: AuctionMatchState, context: ResolvedAuctionEngineContext): AuctionMatchState {
  return {
    ...state,
    updatedAt: context.nowIso(),
  };
}

function pickOne<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)];
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}
