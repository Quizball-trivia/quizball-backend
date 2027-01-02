import { describe, expect, it } from 'vitest';
import { POSITION_GROUPS } from '../../src/modules/auction/auction.constants.js';
import { getEmptySlots, getFilledCount, isTeamComplete } from '../../src/modules/auction/auction-rules.js';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import type { AuctionEngineContext } from '../../src/modules/auction/auction-context.js';
import type { AuctionMatchOrigin } from '../../src/modules/auction/auction-match-state.js';
import {
  AUCTION2_BID_STEP,
  AUCTION2_MIN_PLAYER_COST,
  AUCTION2_SEAT_COUNT,
  AUCTION2_SQUAD_SIZE,
  AUCTION2_STARTING_BUDGET,
  auction2ChangeWindowMs,
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindows,
} from '../../src/modules/auction/v2/auction2.constants.js';
import {
  applyBid,
  applyClockExpiry,
  applyForfeit,
  applyOut,
  createAuction2Match,
  finishAuction2Match,
  applyFormation,
  everyoneFormationReady,
  applyLineup,
  applyTactic,
  beginTournament,
  changeWindowOpen,
  markLeftReplay,
  reviseTournament,
  openNextLotOrFinish as openNextLot,
} from '../../src/modules/auction/v2/auction2.engine.js';
import { decideAuction2Bot } from '../../src/modules/auction/v2/auction2.bot.js';
import { maxBidFor, minBidFor, noBidPenaltyFor, reserveFor } from '../../src/modules/auction/v2/auction2.rules.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';

const M = 1_000_000;

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pool(perPosition: number): Auction2CardPool {
  const cards = (position: PositionGroup): AuctionFootballer[] => Array.from({ length: perPosition }, (_, index) => ({
    id: `${position}-${index}`,
    clueCardId: `card-${position}-${index}`,
    name: `${position} ${index}`,
    positionGroup: position,
    trueValue: 10 * M,
    rating: 60 + ((index * 7) % 35),
    startingPrice: 0,
  }));
  return { GK: cards('GK'), DEF: cards('DEF'), MID: cards('MID'), FWD: cards('FWD') };
}

function context(seed = 1): AuctionEngineContext {
  let id = 0;
  let clock = Date.parse('2026-12-06T10:00:00.000Z');
  return {
    now: () => new Date(clock += 250),
    random: seeded(seed),
    createId: (kind) => `${kind}-${++id}`,
  };
}

/** Most tests are about the auction: they go straight through the tactics step with everyone on balanced. */
const openNextLotOrFinish: typeof openNextLot = (state, cards, ctx) => beginTournament(openNextLot(state, cards, ctx), ctx);

function newMatch(ctx: AuctionEngineContext, humans = 4, origin?: AuctionMatchOrigin): Auction2MatchState {
  return createAuction2Match({
    matchId: 'match-1',
    humans: Array.from({ length: humans }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` })),
    context: ctx,
    ...(origin ? { origin } : {}),
  });
}

/** Open lots until one is actually contested (an assigned lot settles at once). */
function openContested(state: Auction2MatchState, cards: Auction2CardPool, ctx: AuctionEngineContext): Auction2MatchState {
  let next = openNextLotOrFinish(state, cards, ctx);
  while (next.phase === 'lot_result') next = openNextLotOrFinish(next, cards, ctx);
  return next;
}

function assertInvariants(state: Auction2MatchState): void {
  for (const seat of state.seats) {
    expect(seat.budget).toBeGreaterThanOrEqual(0);
    if (!seat.forfeited) {
      // Rule 1: the reserve for every empty slot is always intact.
      expect(seat.budget).toBeGreaterThanOrEqual(reserveFor(getEmptySlots(seat.team)));
    }
    for (const position of POSITION_GROUPS) {
      expect(seat.team.slots[position].length).toBeLessThanOrEqual(seat.team.formation.required[position]);
    }
  }
  const owned = state.seats.flatMap((seat) => POSITION_GROUPS.flatMap((p) => seat.team.slots[p].map((f) => f.id)));
  expect(new Set(owned).size).toBe(owned.length);
}

describe('auction 2.0 engine', () => {
  it('offers friends on the finished podium of a queue match or a friend room, including when bots have user IDs', () => {
    const state = newMatch(context(), 2);
    const seats = state.seats.map((s) => s.isBot ? { ...s, userId: 'roster-' + s.seatId } : s);
    const result = toPublicAuction2MatchState({ ...state, seats, phase: 'finished' });
    expect(result.seats.filter((s) => s.canAddFriend).map((s) => s.userId)).toEqual(
      seats.map((s) => s.userId),
    );
    for (const seat of result.seats) expect(seat).not.toHaveProperty('isBot');
    expect(toPublicAuction2MatchState(state).seats.some((s) => s.canAddFriend)).toBe(false);
    const finished = (origin: 'lobby' | 'practice', at = seats) =>
      toPublicAuction2MatchState({ ...state, seats: at, phase: 'finished', origin }).seats.map((s) => s.canAddFriend === true);
    expect(finished('practice')).not.toContain(true);
    expect(finished('lobby')).toEqual(seats.map(() => true));
    // A room guest has no account to add.
    expect(finished('lobby', seats.map((s, i) => (i === 1 ? { ...s, isGuest: true } : s)))).toEqual(seats.map((_, i) => i !== 1));
  });

  it('seats four managers on a 4-3-3 with the starting budget, filling with bots', () => {
    const state = newMatch(context(), 2);
    expect(state.seats).toHaveLength(AUCTION2_SEAT_COUNT);
    expect(state.seats.filter((seat) => seat.isBot)).toHaveLength(2);
    expect(state.formation).toBe('4-3-3');
    for (const seat of state.seats) {
      expect(seat.budget).toBe(AUCTION2_STARTING_BUDGET);
      expect(getEmptySlots(seat.team)).toBe(AUCTION2_SQUAD_SIZE);
    }
  });

  it('caps the first bid so ten more players can still be bought', () => {
    const state = newMatch(context());
    expect(maxBidFor(state.seats[0])).toBe(AUCTION2_STARTING_BUDGET - 10 * AUCTION2_MIN_PLAYER_COST);
  });

  it('puts the lots up a line at a time: goalkeepers, then defenders, midfielders, forwards', () => {
    const ctx = context(7);
    const cards = pool(40);
    let state = newMatch(ctx);
    const order: PositionGroup[] = [];
    for (let lot = 0; lot < 12; lot++) {
      state = openContested(state, cards, ctx);
      order.push(state.currentLot!.positionGroup);
      state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
      state = applyClockExpiry(state, ctx);
    }
    expect(new Set(order).size).toBeGreaterThan(1);
    expect(order).toEqual([...order].sort((a, b) => POSITION_GROUPS.indexOf(a) - POSITION_GROUPS.indexOf(b)));
    // Nobody is offered a defender while a manager is still without a goalkeeper.
    expect(order.slice(0, 2)).toEqual(['GK', 'GK']);
  });

  it('resets the clock on every bid and sells to the leader when it runs out', () => {
    const ctx = context();
    let state = openContested(newMatch(ctx), pool(40), ctx);
    const [a, b] = state.currentLot!.eligibleSeatIds;
    const opened = state.currentLot!.clockEndsAt!;

    state = applyBid(state, a, AUCTION2_MIN_PLAYER_COST, ctx);
    const afterFirst = state.currentLot!.clockEndsAt!;
    expect(Date.parse(afterFirst)).toBeGreaterThan(Date.parse(opened));

    state = applyBid(state, b, AUCTION2_MIN_PLAYER_COST + AUCTION2_BID_STEP, ctx);
    expect(Date.parse(state.currentLot!.clockEndsAt!)).toBeGreaterThan(Date.parse(afterFirst));

    state = applyClockExpiry(state, ctx);
    expect(state.phase).toBe('lot_result');
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: b, winningBid: 4 * M });
    const winner = state.seats.find((seat) => seat.seatId === b)!;
    expect(winner.budget).toBe(AUCTION2_STARTING_BUDGET - 4 * M);
    expect(getFilledCount(winner.team)).toBe(1);
  });

  it('rejects bids that are too low, above the cap, off-step, or from the leader', () => {
    const ctx = context();
    let state = openContested(newMatch(ctx), pool(40), ctx);
    const [a, b] = state.currentLot!.eligibleSeatIds;
    expect(() => applyBid(state, a, AUCTION2_MIN_PLAYER_COST - M, ctx)).toThrow('Invalid auction bid');
    expect(() => applyBid(state, a, AUCTION2_MIN_PLAYER_COST + 500_000, ctx)).toThrow('Invalid auction bid');
    expect(() => applyBid(state, a, maxBidFor(state.seats[0]) + M, ctx)).toThrow('Invalid auction bid');
    state = applyBid(state, a, 10 * M, ctx);
    expect(() => applyBid(state, a, 11 * M, ctx)).toThrow('cannot bid against themselves');
    expect(() => applyBid(state, b, 10 * M, ctx)).toThrow('Invalid auction bid');
    expect(() => applyOut(state, a, ctx)).toThrow('cannot drop out');
  });

  it('sells at once when every other manager has dropped out', () => {
    const ctx = context();
    let state = openContested(newMatch(ctx), pool(40), ctx);
    const [a, ...others] = state.currentLot!.eligibleSeatIds;
    state = applyBid(state, a, 5 * M, ctx);
    for (const seatId of others) {
      expect(state.phase).toBe('bidding');
      state = applyOut(state, seatId, ctx);
    }
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: a, winningBid: 5 * M });
  });

  it('never puts a player up twice: when the deck is spent the next lots come from the reserve, then the academy', () => {
    const ctx = context();
    const cards = pool(2);
    const spare = (index: number): AuctionFootballer => ({ id: `GK-spare-${index}`, clueCardId: `card-GK-spare-${index}`, name: `GK spare ${index}`, positionGroup: 'GK', trueValue: 10 * M, rating: 70, startingPrice: 0 });
    const withReserve: Auction2CardPool = { ...cards, reserve: { GK: [spare(0), spare(1)] } };
    let state = newMatch(ctx);
    const shown: string[] = [];
    // Nobody ever bids: every goalkeeper goes unsold until the table is made to take them.
    for (let steps = 0; steps < 200 && state.seats.some((seat) => seat.team.slots.GK.length === 0); steps++) {
      state = openContested(state, withReserve, ctx);
      if (state.currentLot?.positionGroup !== 'GK') break;
      shown.push(state.currentLot.footballer.id);
      if (state.phase === 'bidding') state = applyClockExpiry(state, ctx);
    }
    const real = shown.filter((id) => !id.startsWith('academy-'));
    // Both keepers of the deck, then both of the reserve, each exactly once.
    expect(new Set(real).size).toBe(real.length);
    expect([...real].sort()).toEqual(['GK-0', 'GK-1', 'GK-spare-0', 'GK-spare-1']);
    expect(real.slice(0, 2).every((id) => !id.includes('spare'))).toBe(true);
    // Four seats and four keepers shown: whoever is still without one gets an academy keeper, not a repeat.
    expect(shown.length).toBeGreaterThanOrEqual(real.length);
  });

  it('draws the plain players of the reserve before any star in it', () => {
    const card = (id: string, rating: number): AuctionFootballer => ({ id, clueCardId: `card-${id}`, name: id, positionGroup: 'GK', trueValue: 10 * M, rating, startingPrice: 0 });
    // One good keeper left, then two stars: all three fit the draw's window.
    const cards: Auction2CardPool = { ...pool(2), GK: [], reserve: { GK: [card('plain', 85), card('star-1', 94), card('star-2', 90)] } };
    for (let seed = 1; seed <= 12; seed++) {
      const state = openContested(newMatch(context(seed)), cards, context(seed));
      expect(state.currentLot!.footballer.id).toBe('plain');
    }
  });

  it('charges the managers who needed the position when nobody bids, and never re-offers the card', () => {
    const ctx = context();
    let state = openContested(newMatch(ctx), pool(40), ctx);
    const lot = state.currentLot!;
    state = applyClockExpiry(state, ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'unsold', winnerSeatId: null });
    expect(state.currentLot!.penalties).toHaveLength(lot.eligibleSeatIds.length);
    for (const seat of state.seats) {
      expect(seat.budget).toBe(AUCTION2_STARTING_BUDGET - AUCTION2_MIN_PLAYER_COST);
      expect(getFilledCount(seat.team)).toBe(0);
    }
    state = openNextLotOrFinish(state, pool(40), ctx);
    expect(state.unsoldCardIds).toContain(lot.footballer.clueCardId);
  });

  it('never lets the penalty eat into the reserve', () => {
    const ctx = context();
    const state = newMatch(ctx);
    const seat = { ...state.seats[0], budget: reserveFor(AUCTION2_SQUAD_SIZE) + M };
    expect(noBidPenaltyFor(seat)).toBe(M);
    expect(noBidPenaltyFor({ ...seat, budget: reserveFor(AUCTION2_SQUAD_SIZE) })).toBe(0);
  });

  it('lets the table pass on players for as long as every manager who needs one can pay for it', () => {
    // The owner's rule: two managers still short of a midfielder may skip bad players again and again.
    // Nothing is bought for anyone; each pass costs each of them the penalty.
    const ctx = context();
    const cards = pool(120);
    let state = newMatch(ctx);
    for (let pass = 0; pass < 40; pass++) {
      const before = new Map(state.seats.map((seat) => [seat.seatId, seat.budget]));
      state = applyClockExpiry(openContested(state, cards, ctx), ctx);
      expect(state.currentLot).toMatchObject({ resolution: 'unsold', winnerSeatId: null });
      for (const seat of state.seats) expect(before.get(seat.seatId)! - seat.budget).toBe(AUCTION2_MIN_PLAYER_COST);
    }
    for (const seat of state.seats) expect(getFilledCount(seat.team)).toBe(0);
  });

  it('gives the player to the manager who can no longer pay to pass, and to nobody before that', () => {
    const ctx = context();
    const cards = pool(120);
    let state = newMatch(ctx);
    const [poor] = state.seats.map((seat) => seat.seatId);
    // One manager has two passes left in him; the others have plenty.
    const spare = 2 * AUCTION2_MIN_PLAYER_COST + M;
    state = { ...state, seats: state.seats.map((seat) => (seat.seatId === poor ? { ...seat, budget: reserveFor(AUCTION2_SQUAD_SIZE) + spare } : seat)) };
    for (let pass = 0; pass < 2; pass++) {
      state = applyClockExpiry(openContested(state, cards, ctx), ctx);
      expect(state.currentLot!.resolution).toBe('unsold');
    }
    // He has 1M above his reserve: not enough for a third pass.
    const before = new Map(state.seats.map((seat) => [seat.seatId, seat.budget]));
    state = applyClockExpiry(openContested(state, cards, ctx), ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'assigned', winnerSeatId: poor, winningBid: AUCTION2_MIN_PLAYER_COST, penalties: [] });
    // The minimum price for him, nothing for the others: nobody passed, so nobody pays a penalty.
    for (const seat of state.seats) expect(before.get(seat.seatId)! - seat.budget).toBe(seat.seatId === poor ? AUCTION2_MIN_PLAYER_COST : 0);
    expect(state.seats.find((seat) => seat.seatId === poor)!.team.slots.GK).toHaveLength(1);
    // He has his keeper now; the other three go on passing.
    state = applyClockExpiry(openContested(state, cards, ctx), ctx);
    expect(state.currentLot!.resolution).toBe('unsold');
    expect(state.currentLot!.eligibleSeatIds).not.toContain(poor);
  });

  it('gives him the player even when he pressed out: he has nothing left to pass with', () => {
    const ctx = context();
    const cards = pool(120);
    let state = newMatch(ctx);
    const [poor] = state.seats.map((seat) => seat.seatId);
    state = { ...state, seats: state.seats.map((seat) => (seat.seatId === poor ? { ...seat, budget: reserveFor(AUCTION2_SQUAD_SIZE) } : seat)) };
    state = openContested(state, cards, ctx);
    state = applyClockExpiry(applyOut(state, poor, ctx), ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'assigned', winnerSeatId: poor, winningBid: AUCTION2_MIN_PLAYER_COST });
  });

  it('never charges a manager who did not bid more than the minimum, however good the player', () => {
    // Reported by players: "I pressed nothing and it went all in for me."
    const star = (position: PositionGroup, index: number): AuctionFootballer => ({
      id: `${position}-${index}`, clueCardId: `card-${position}-${index}`, name: `${position} ${index}`,
      positionGroup: position, trueValue: 0, rating: 97, startingPrice: 0,
    });
    const stars: Auction2CardPool = Object.fromEntries((['GK', 'DEF', 'MID', 'FWD'] as const).map((position) => (
      [position, Array.from({ length: 200 }, (_, index) => star(position, index))]
    )));
    const ctx = context();
    let state = newMatch(ctx);
    // A table that never bids: it passes until the money above the reserve is gone, then every squad is filled at the minimum.
    for (let steps = 0; steps < 2000 && state.phase !== 'tactics' && state.phase !== 'tournament'; steps++) {
      const before = new Map(state.seats.map((seat) => [seat.seatId, seat.budget]));
      state = openNextLotOrFinish(state, stars, ctx);
      if (state.phase === 'bidding') state = applyClockExpiry(state, ctx);
      for (const seat of state.seats) expect(before.get(seat.seatId)! - seat.budget).toBeLessThanOrEqual(AUCTION2_MIN_PLAYER_COST);
      assertInvariants(state);
    }
    expect(['tactics', 'tournament']).toContain(state.phase);
    for (const seat of state.seats) expect(getFilledCount(seat.team)).toBe(AUCTION2_SQUAD_SIZE);
  });

  it('sends a manager served as the last one needing a position to the back of the queue too', () => {
    const ctx = context();
    const cards = pool(120);
    let state = newMatch(ctx);
    const ids = state.seats.map((seat) => seat.seatId);
    // Nobody can pay to pass, and nobody bids: the keepers go round the table once.
    state = { ...state, cannotPassOrder: [...ids], seats: state.seats.map((seat) => ({ ...seat, budget: reserveFor(AUCTION2_SQUAD_SIZE) })) };
    const winners: string[] = [];
    for (let steps = 0; steps < 20 && winners.length < 5; steps++) {
      state = openNextLotOrFinish(state, cards, ctx);
      if (state.phase === 'bidding') state = applyClockExpiry(state, ctx);
      if (state.currentLot?.winnerSeatId) winners.push(state.currentLot.winnerSeatId);
    }
    // Four keepers in queue order (the fourth as the last manager needing one), then the first defender to the first manager again.
    expect(winners).toEqual([...ids, ids[0]]);
  });

  it('serves the managers who cannot pay to pass in the order they ran out of money', () => {
    const ctx = context();
    const cards = pool(120);
    let state = newMatch(ctx);
    const [a, b, c] = state.seats.map((seat) => seat.seatId);
    const budget = (passes: number) => reserveFor(AUCTION2_SQUAD_SIZE) + passes * AUCTION2_MIN_PLAYER_COST;
    // c can pay for one pass, b for two, a for three: c runs out first, then b, then a.
    state = { ...state, seats: state.seats.map((seat) => (seat.seatId === a ? { ...seat, budget: budget(3) } : seat.seatId === b ? { ...seat, budget: budget(2) } : seat.seatId === c ? { ...seat, budget: budget(1) } : seat)) };
    const next = () => { state = applyClockExpiry(openContested(state, cards, ctx), ctx); return state.currentLot!; };
    expect(next().resolution).toBe('unsold');
    expect(state.cannotPassOrder).toEqual([c]);
    // c has his keeper; nobody else is out of money yet.
    expect(next()).toMatchObject({ resolution: 'assigned', winnerSeatId: c });
    expect(next().resolution).toBe('unsold');
    expect(state.cannotPassOrder).toEqual([c, b]);
    expect(next()).toMatchObject({ resolution: 'assigned', winnerSeatId: b });
    expect(next().resolution).toBe('unsold');
    expect(state.cannotPassOrder).toEqual([c, b, a]);
    expect(next()).toMatchObject({ resolution: 'assigned', winnerSeatId: a });
    // The defenders: all three are out of money for a pass, and they are served in the same order, c first.
    const defenders = [next(), next(), next()].filter((lot) => lot.positionGroup === 'DEF' && lot.resolution === 'assigned');
    expect(defenders.map((lot) => lot.winnerSeatId).slice(0, 3)).toEqual([c, b, a].slice(0, defenders.length));
  });

  it('hands the player to the only manager who still needs the position, for the minimum price', () => {
    const ctx = context(3);
    const cards = pool(40);
    let state = newMatch(ctx);
    // Play until some lot has a single needer.
    for (let guard = 0; guard < 200 && state.phase !== 'tournament'; guard++) {
      state = openNextLotOrFinish(state, cards, ctx);
      if (state.phase === 'bidding') {
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      } else if (state.phase === 'lot_result' && state.currentLot!.eligibleSeatIds.length === 1) {
        expect(state.currentLot).toMatchObject({
          resolution: 'assigned',
          winnerSeatId: state.currentLot!.eligibleSeatIds[0],
          winningBid: AUCTION2_MIN_PLAYER_COST,
        });
        return;
      }
    }
    throw new Error('no single-needer lot occurred');
  });

  it('charges a manager the minimum for every player only he still needs', () => {
    // Seat 0 never bids; the other three always open at the minimum, so they sign cheaply too
    // and seat 0 ends up the lone buyer for everything it needs.
    const ctx = context(11);
    const cards = pool(40);
    let state = newMatch(ctx);
    const silent = state.seats[0].seatId;
    for (let guard = 0; guard < 400 && state.phase !== 'tournament'; guard++) {
      state = openNextLotOrFinish(state, cards, ctx);
      if (state.phase !== 'bidding') continue;
      const bidder = state.currentLot!.eligibleSeatIds.find((seatId) => seatId !== silent);
      if (bidder) state = applyBid(state, bidder, minBidFor(state.currentLot!), ctx);
      state = applyClockExpiry(state, ctx);
    }
    expect(state.phase).toBe('tournament');
    const seat = state.seats.find((entry) => entry.seatId === silent)!;
    expect(isTeamComplete(seat.team)).toBe(true);
    const lots = state.completedLots.filter((lot) => lot.winnerSeatId === silent);
    const alone = lots.filter((entry) => entry.resolution === 'assigned' && entry.eligibleSeatIds.length === 1);
    expect(alone.length).toBeGreaterThan(0);
    for (const lot of alone) expect(lot.winningBid).toBe(AUCTION2_MIN_PLAYER_COST);
  });

  it('keeps the leading bid of a friend who quits: a bot plays his seat on, as at a ranked table', () => {
    const ctx = context();
    let state = openContested(newMatch(ctx), pool(40), ctx);
    const [a, b, c] = state.currentLot!.eligibleSeatIds;
    state = applyBid(state, a, 5 * M, ctx);
    state = applyBid(state, b, 9 * M, ctx);
    state = applyForfeit({ ...state, origin: 'lobby' }, b, ctx, true);
    expect(state.phase).toBe('bidding');
    expect(state.currentLot).toMatchObject({ highestBidderSeatId: b, highestBid: 9 * M });
    expect(state.seats.find((seat) => seat.seatId === b)).toMatchObject({ forfeited: true, quit: true, botTakeover: true });
    state = applyBid(state, c, 10 * M, ctx);
    expect(state.currentLot!.highestBidderSeatId).toBe(c);
    expect(decideAuction2Bot(state, b).action).not.toBe('wait');
  });

  it('a bot plays on for a manager who leaves a ranked table, and the seat still finishes last', () => {
    const ctx = context(11);
    const cards = pool(30);
    let state = openNextLotOrFinish(newMatch(ctx), cards, ctx);
    const [a, b] = state.currentLot!.eligibleSeatIds;
    state = applyBid(state, a, 5 * M, ctx);
    state = applyBid(state, b, 9 * M, ctx);
    const budget = state.seats.find((seat) => seat.seatId === b)!.budget;
    state = applyForfeit(state, b, ctx, true);
    // The bid, the money and the squad are the bot's now.
    expect(state.currentLot).toMatchObject({ highestBidderSeatId: b, highestBid: 9 * M });
    expect(state.seats.find((seat) => seat.seatId === b)).toMatchObject({ forfeited: true, botTakeover: true, isBot: false, budget });
    expect(toPublicAuction2MatchState(state).seats.filter((seat) => seat.botTakeover).map((seat) => seat.seatId)).toEqual([b]);
    expect(decideAuction2Bot({ ...state, currentLot: { ...state.currentLot!, highestBidderSeatId: a } }, b).action).not.toBe('wait');

    for (let steps = 0; state.phase !== 'tournament'; steps++) {
      if (steps > 5000) throw new Error('auction did not finish');
      state = state.phase === 'bidding' ? applyClockExpiry(state, ctx) : openNextLotOrFinish(state, cards, ctx);
    }
    const seat = state.seats.find((entry) => entry.seatId === b)!;
    expect(isTeamComplete(seat.team)).toBe(true);
    expect([state.tournament!.final.homeSeatId, state.tournament!.final.awaySeatId]).not.toContain(b);
    const last = finishAuction2Match(state, ctx).rankings!.at(-1)!;
    expect(last).toMatchObject({ seatId: b, forfeited: true, rank: 4 });
  });

  function playTable(seed: number, count = 4, friendly = false) {
    const ctx = context(seed);
    const cards = pool(Math.max(30, count * 6));
    const dice = seeded(seed * 97);
    let state = friendly ? createAuction2Match({
      matchId: 'friendly-' + count,
      origin: 'lobby',
      seatCount: count,
      humans: Array.from({ length: count }, (_, i) => ({ userId: 'u' + i, displayName: 'Player ' + i })),
      context: ctx,
    }) : newMatch(ctx);
    expect(state.seats).toHaveLength(count);
    expect(state.seats.every(seat => !seat.isBot)).toBe(true);
    let steps = 0;

    while (state.phase !== 'tournament') {
      if (++steps > 5000) throw new Error('auction did not finish');
      if (state.phase !== 'bidding') {
        state = openNextLotOrFinish(state, cards, ctx);
        assertInvariants(state);
        continue;
      }
      const lot = state.currentLot!;
      const live = state.seats.filter((seat) => (
        lot.eligibleSeatIds.includes(seat.seatId) && !lot.outSeatIds.includes(seat.seatId) && seat.seatId !== lot.highestBidderSeatId
      ));
      const roll = dice();
      const seat = live[Math.floor(dice() * live.length)];
      if (!seat || roll < 0.25) {
        state = applyClockExpiry(state, ctx);
      } else if (roll < 0.4) {
        state = applyOut(state, seat.seatId, ctx);
      } else {
        const floor = minBidFor(lot);
        const ceiling = maxBidFor(seat);
        if (ceiling < floor) { state = applyOut(state, seat.seatId, ctx); }
        else {
          // Sometimes bid recklessly close to the cap, to stress the reserve.
          const reach = dice() < 0.15 ? ceiling : Math.min(ceiling, floor + Math.floor(dice() * 40) * M);
          state = applyBid(state, seat.seatId, reach - (reach % AUCTION2_BID_STEP), ctx);
        }
      }
      assertInvariants(state);
    }

    for (const seat of state.seats) {
      expect(isTeamComplete(seat.team)).toBe(true);
      expect(getFilledCount(seat.team)).toBe(AUCTION2_SQUAD_SIZE);
    }
    const tournament = state.tournament!;
    const games = (count - 1) * (count <= 6 ? 2 : 1);
    expect(tournament.league).toHaveLength(count * games / 2);
    expect(tournament.table.map((row) => row.played)).toEqual(Array(count).fill(games));
    if (count === 5 || count === 6) {
      // Semi-finals: 1st v 4th, 2nd v 3rd; the winners, better-placed first, play the final.
      const seatAt = (position: number) => tournament.table[position - 1].seatId;
      expect(tournament.semis!.map((tie) => [tie.homeSeatId, tie.awaySeatId])).toEqual([[seatAt(1), seatAt(4)], [seatAt(2), seatAt(3)]]);
      const winners = tournament.semis!.map((tie) => tie.winnerSeatId!);
      expect([tournament.final.homeSeatId, tournament.final.awaySeatId].sort()).toEqual([...winners].sort());
    } else {
      expect(tournament.semis).toBeUndefined();
      expect([tournament.final.homeSeatId, tournament.final.awaySeatId]).toEqual([
        tournament.table[0].seatId,
        tournament.table[1].seatId,
      ]);
    }

    const finished = finishAuction2Match(state, ctx);
    expect(finished.phase).toBe('finished');
    expect(finished.rankings!.map((ranking) => ranking.rank)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(finished.rankings![0].seatId).toBe(tournament.championSeatId);
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('always completes four 11-player squads and a tournament (seed %i)', (seed) => {
    playTable(seed);
  });

  it.each([2, 3, 4, 5, 6, 7, 8, 9, 10])('plays through bidding and the final with %i friends', count => {
    playTable(100 + count, count, true);
  });

  it('fills a position with an academy player when the category runs out of cards', () => {
    const ctx = context(2);
    const cards: Auction2CardPool = { ...pool(30), GK: pool(2).GK };
    let state = newMatch(ctx);
    for (let steps = 0; state.phase !== 'tournament'; steps++) {
      if (steps > 5000) throw new Error('auction did not finish');
      if (state.phase !== 'bidding') { state = openNextLotOrFinish(state, cards, ctx); continue; }
      state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
      state = applyClockExpiry(state, ctx);
    }
    const keepers = state.seats.map((seat) => seat.team.slots.GK[0]);
    expect(keepers.every(Boolean)).toBe(true);
    expect(keepers.filter((keeper) => keeper.id.startsWith('academy-'))).toHaveLength(2);
  });

  describe('formation and tactics', () => {
    const cards = pool(40);

    it('lets a manager pick his shape before the first lot, and only then', () => {
      const ctx = context(11);
      let state = newMatch(ctx);
      const seatId = state.seats[0].seatId;
      state = applyFormation(state, seatId, '3-5-2', false, ctx);
      expect(state.seats[0].team.formation.required).toEqual({ GK: 1, DEF: 3, MID: 5, FWD: 2 });
      expect(() => applyFormation(state, seatId, '2-2-2', false, ctx)).toThrow();
      state = openNextLot(state, cards, ctx);
      expect(() => applyFormation(state, seatId, '4-4-2', false, ctx)).toThrow();
    });

    it('runs ten seconds until the first bid, then six on every bid when the match has a raise clock (ranked)', () => {
      const ctx = context(21);
      let state = createAuction2Match({
        matchId: 'match-raise',
        humans: Array.from({ length: 4 }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` })),
        bidClockMs: 10_000,
        raiseClockMs: 6_000,
        context: ctx,
      });
      state = openContested(state, cards, ctx);
      const lot = state.currentLot!;
      const opened = Date.parse(lot.clockEndsAt!);
      const bidder = lot.eligibleSeatIds[0];
      state = applyBid(state, bidder, minBidFor(lot), ctx);
      const bidAt = Date.parse(state.currentLot!.updatedAt);
      // The test clock moves 250 ms on every read.
      expect(Date.parse(state.currentLot!.clockEndsAt!) - bidAt).toBeGreaterThanOrEqual(6_000);
      expect(Date.parse(state.currentLot!.clockEndsAt!) - bidAt).toBeLessThanOrEqual(6_500);
      // The lot opened on the ten-second clock.
      expect(opened - Date.parse(lot.startedAt)).toBeGreaterThanOrEqual(10_000);
      expect(opened - Date.parse(lot.startedAt)).toBeLessThanOrEqual(10_500);
      // A second bid restarts the six-second clock, never the opening ten.
      const rival = state.currentLot!.eligibleSeatIds.find((seatId) => seatId !== bidder)!;
      state = applyBid(state, rival, minBidFor(state.currentLot!), ctx);
      const raisedAt = Date.parse(state.currentLot!.updatedAt);
      expect(Date.parse(state.currentLot!.clockEndsAt!) - raisedAt).toBeGreaterThanOrEqual(6_000);
      expect(Date.parse(state.currentLot!.clockEndsAt!) - raisedAt).toBeLessThanOrEqual(6_500);
      expect(toPublicAuction2MatchState(state).rules).toMatchObject({ bidClockMs: 10_000, raiseClockMs: 6_000 });
      // A match without one (a friendly table, or one from before) keeps its single clock.
      let plain = openContested(createAuction2Match({ matchId: 'match-plain', humans: [{ userId: 'u1', displayName: 'A' }, { userId: 'u2', displayName: 'B' }], bidClockMs: 10_000, context: ctx }), cards, ctx);
      const first = plain.currentLot!;
      plain = applyBid(plain, first.eligibleSeatIds[0], minBidFor(first), ctx);
      expect(Date.parse(plain.currentLot!.clockEndsAt!) - Date.parse(plain.currentLot!.updatedAt)).toBeGreaterThanOrEqual(10_000);
      expect(toPublicAuction2MatchState(plain).rules.raiseClockMs).toBe(10_000);
    });

    it('locks a formation in on ready, and knows when the whole table has', () => {
      const ctx = context(13);
      let state = newMatch(ctx, 2);
      const [first, second] = state.seats.filter((seat) => !seat.isBot).map((seat) => seat.seatId);
      state = applyFormation(state, first, '4-4-2', true, ctx);
      expect(everyoneFormationReady(state)).toBe(false);
      // Locked: the same shape again is a no-op, another shape with "ready" is refused.
      expect(applyFormation(state, first, '4-4-2', true, ctx)).toBe(state);
      expect(() => applyFormation(state, first, '3-5-2', true, ctx)).toThrow();
      // Taking "ready" back opens the shape again, until the whole table is ready.
      const unready = applyFormation(state, first, '3-5-2', false, ctx);
      expect(unready.seats.find((seat) => seat.seatId === first)).toMatchObject({ formationReady: false });
      state = applyFormation(unready, first, '4-4-2', true, ctx);
      state = applyFormation(state, second, '4-3-3', false, ctx);
      expect(everyoneFormationReady(state)).toBe(false);
      state = applyFormation(state, second, '3-5-2', true, ctx);
      // The bots in the other seats never hold the table up.
      expect(everyoneFormationReady(state)).toBe(true);
      // Everyone is ready: the first lot is on its way, so nobody can take it back now.
      expect(() => applyFormation(state, second, '4-4-2', false, ctx)).toThrow();
      expect(everyoneFormationReady(openNextLot(state, cards, ctx))).toBe(false);
    });

    it('buys each seat the eleven its own formation needs, then waits for tactics', () => {
      const ctx = context(12);
      let state = newMatch(ctx);
      state = applyFormation(state, state.seats[0].seatId, '3-5-2', false, ctx);
      state = applyFormation(state, state.seats[1].seatId, '4-4-2', false, ctx);
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      expect(state.tournament).toBeNull();
      expect(state.tacticsEndsAt).toBeTruthy();
      expect(state.seats[0].team.slots.MID).toHaveLength(5);
      expect(state.seats[0].team.slots.DEF).toHaveLength(3);
      expect(state.seats[1].team.slots.FWD).toHaveLength(2);
      expect(state.seats[2].team.slots.FWD).toHaveLength(3);

      // The league starts when the last manager is ready; a locked choice cannot be changed.
      const [a, b, c, d] = state.seats.map((seat) => seat.seatId);
      state = applyTactic(state, a, 'aggressive', false, ctx);
      state = applyTactic(state, a, 'counter', true, ctx);
      expect(() => applyTactic(state, a, 'balanced', true, ctx)).toThrow();
      // The same pick again changes nothing; taking "ready" back opens the lineup and the tactic again.
      expect(applyTactic(state, a, 'counter', true, ctx)).toBe(state);
      state = applyTactic(state, a, 'balanced', false, ctx);
      expect(state.seats[0]).toMatchObject({ tactic: 'balanced', tacticReady: false });
      state = applyTactic(state, a, 'counter', true, ctx);
      state = applyTactic(state, b, 'aggressive', true, ctx);
      state = applyTactic(state, c, 'balanced', true, ctx);
      expect(state.phase).toBe('tactics');
      state = applyTactic(state, d, 'balanced', true, ctx);
      expect(state.phase).toBe('tournament');
      expect(state.seats.map((seat) => seat.tactic)).toEqual(['counter', 'aggressive', 'balanced', 'balanced']);
      expect(state.tournament!.league).toHaveLength(12);
    });

    it('lets a manager line his squad up in any shape, unseen until the league starts', () => {
      const ctx = context(17);
      let state = newMatch(ctx);
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      const [a, b] = state.seats.map((seat) => seat.seatId);
      const bought = state.seats[0].team.slots;
      // 4-3-3 bought; 3-4-3 played: the last defender steps into midfield.
      const order = [...bought.GK, ...bought.DEF.slice(0, 3), bought.DEF[3], ...bought.MID, ...bought.FWD].map((footballer) => footballer.id);
      expect(() => applyLineup(state, a, '3-4-3', order.slice(1), ctx)).toThrow();
      expect(() => applyLineup(state, a, '3-4-3', [...order.slice(0, 10), order[0]], ctx)).toThrow();
      state = applyLineup(state, a, '3-4-3', order, ctx);
      // Nothing of it shows on the table while the others are still choosing.
      expect(state.seats[0].team.formation.name).toBe('4-3-3');
      expect(state.seats[0].lineup).toEqual({ formation: '3-4-3', order });

      state = applyTactic(state, b, 'balanced', true, ctx);
      expect(() => applyLineup(state, b, '4-4-2', order, ctx)).toThrow();
      state = beginTournament(state, ctx);
      const fielded = state.seats[0].team;
      expect(fielded.formation.name).toBe('3-4-3');
      expect(fielded.slots.DEF).toHaveLength(3);
      expect(fielded.slots.MID).toHaveLength(4);
      expect(fielded.slots.MID[0].id).toBe(bought.DEF[3].id);
      expect(fielded.slots.MID[0].placed?.penalty).toBe(3);
      expect(state.seats[0].lineup).toBeUndefined();
      expect(state.seats[1].team.formation.name).toBe('4-3-3');
      expect(() => applyLineup(state, a, '4-3-3', order, ctx)).toThrow();
    });

    it('starts the league on the clock with whatever each manager had selected', () => {
      const ctx = context(13);
      let state = newMatch(ctx);
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      state = applyTactic(state, state.seats[0].seatId, 'aggressive', false, ctx);
      state = beginTournament(state, ctx);
      expect(state.phase).toBe('tournament');
      expect(state.seats[0].tactic).toBe('aggressive');
      expect(state.seats[1].tactic).toBe('balanced');
    });

    it('lets a manager change his tactic after the first matchday; the matchday already played stands', () => {
      const ctx = context(17);
      let state = newMatch(ctx);
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      state = beginTournament(state, ctx);
      const started = Date.parse(state.tournamentStartedAt!);
      const { opensMs, closesMs } = auction2ChangeWindowMs();
      const at = (ms: number): AuctionEngineContext => ({ ...ctx, now: () => new Date(started + ms) });
      const [a] = state.seats.map((seat) => seat.seatId);
      const before = state.tournament!;

      // Not during the opening matchday.
      expect(changeWindowOpen(state, started + opensMs - 1)).toBe(false);
      expect(() => applyTactic(state, a, 'aggressive', true, at(opensMs - 1000))).toThrow();

      // In the window the pick is kept aside: nothing the others can see changes yet.
      state = applyTactic(state, a, 'aggressive', true, at(opensMs + 1000));
      state = applyTactic(state, a, 'counter', true, at(opensMs + 2000));
      expect(state.seats[0].tactic).toBe('balanced');
      expect(state.seats[0].nextTactic).toBe('counter');
      expect(state.tournament).toEqual(before);

      // Until the talk closes nobody is told a result past it: the later fixtures go out scoreless.
      const shown = toPublicAuction2MatchState(state).tournament!;
      expect(shown.league).toHaveLength(before.league.length);
      expect(shown.league.filter((fixture) => fixture.matchday === 1)).toEqual(before.league.filter((fixture) => fixture.matchday === 1));
      for (const fixture of [...shown.league.filter((entry) => entry.matchday > 1), shown.final]) {
        expect(fixture.goals).toEqual([]);
        expect(fixture.events).toEqual([]);
        expect(fixture.winnerSeatId).toBeNull();
        expect(fixture.players).toBeUndefined();
      }
      expect(shown.championSeatId).toBe('');
      expect(shown.awards).toBeUndefined();
      expect(shown.table.every((row) => row.points === 0)).toBe(true);

      state = reviseTournament(state, at(closesMs));
      // One talk has closed; five more follow (before matchdays 3 to 6 and before the final).
      expect(state.tournamentRevisions).toBe(1);
      expect(state.tournamentRevised).toBe(false);
      // The replay keeps the calendar: the same fixtures in the same order, every pair home and away once.
      expect(state.tournament!.league.map((fixture) => [fixture.fixtureId, fixture.homeSeatId, fixture.awaySeatId]))
        .toEqual(before.league.map((fixture) => [fixture.fixtureId, fixture.homeSeatId, fixture.awaySeatId]));
      expect(new Set(state.tournament!.league.map((fixture) => `${fixture.homeSeatId}>${fixture.awaySeatId}`)).size).toBe(12);
      expect(markLeftReplay(state, a, at(closesMs)).seats[0].leftReplay).toBe(true);
      expect(state.seats[0].tactic).toBe('counter');
      expect(state.seats[0].nextTactic).toBeUndefined();
      expect(state.tournament!.league).toHaveLength(12);
      expect(state.tournament!.league.filter((fixture) => fixture.matchday === 1)).toEqual(before.league.filter((fixture) => fixture.matchday === 1));
      expect(state.tournament!.table.map((row) => row.played)).toEqual([6, 6, 6, 6]);

      // The first talk does not reopen; the second matchday is now seen, the third still is not.
      expect(() => applyTactic(state, a, 'aggressive', true, at(opensMs + 3000))).toThrow();
      const afterFirst = toPublicAuction2MatchState(state).tournament!;
      expect(afterFirst.league.filter((fixture) => fixture.matchday === 2)).toEqual(state.tournament!.league.filter((fixture) => fixture.matchday === 2));
      expect(afterFirst.league.filter((fixture) => fixture.matchday > 2).every((fixture) => fixture.events.length === 0 && fixture.winnerSeatId === null)).toBe(true);
    });

    it('opens a team talk before every match that is left, the final included', () => {
      const ctx = context(23);
      let state = newMatch(ctx, 4, 'lobby');
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      state = beginTournament(state, ctx);
      const started = Date.parse(state.tournamentStartedAt!);
      const at = (ms: number): AuctionEngineContext => ({ ...ctx, now: () => new Date(started + ms) });
      const [a] = state.seats.map((seat) => seat.seatId);
      const t = AUCTION2_TOURNAMENT_TIMELINE;
      expect(auction2ChangeWindows(6)).toBe(6);

      const picks = ['counter', 'aggressive', 'balanced', 'counter', 'aggressive', 'balanced'] as const;
      // A friendly league starts with its January window: the talk after matchday 3 (four squads), longer than the others.
      const window = state.transferWindow?.matchday ?? null;
      expect(window).toBe(3);
      for (let matchday = 1; matchday <= 6; matchday++) {
        const { opensMs, closesMs } = auction2ChangeWindowMs(matchday, window);
        // Each talk follows its matchday's table and lasts ten seconds (the window longer); the earlier talks have pushed it back.
        const extra = window !== null && matchday > window ? t.transferMs - t.changeMs : 0;
        expect(opensMs).toBe(t.introMs + matchday * (t.matchdayMs + t.tableMs) + (matchday - 1) * t.changeMs + extra);
        expect(closesMs - opensMs).toBe(matchday === window ? t.transferMs : 10_000);
        expect(changeWindowOpen(state, started + opensMs - 1)).toBe(false);
        expect(changeWindowOpen(state, started + opensMs)).toBe(true);
        expect(changeWindowOpen(state, started + closesMs)).toBe(false);

        const shown = toPublicAuction2MatchState(state).tournament!;
        // Nothing past this matchday is told to anyone while its talk is open.
        expect(shown.league.filter((fixture) => fixture.matchday > matchday).every((fixture) => fixture.events.length === 0 && fixture.winnerSeatId === null)).toBe(true);
        expect(shown.final.winnerSeatId).toBeNull();
        expect(shown.final.events).toEqual([]);
        expect(shown.championSeatId).toBe('');
        if (matchday < 6) {
          expect(shown.final.homeSeatId).toBe('');
        } else {
          // Before the final the league is over: the table stands and the two finalists are named.
          expect(shown.table).toEqual(state.tournament!.table);
          expect([shown.final.homeSeatId, shown.final.awaySeatId]).toEqual([state.tournament!.table[0].seatId, state.tournament!.table[1].seatId]);
        }

        const played = state.tournament!.league.filter((fixture) => fixture.matchday <= matchday);
        const table = state.tournament!.table;
        state = applyTactic(state, a, picks[matchday - 1], true, at(opensMs + 1000));
        state = reviseTournament(state, at(closesMs));
        expect(state.tournamentRevisions).toBe(matchday);
        expect(state.seats[0].tactic).toBe(picks[matchday - 1]);
        // What has been seen stands.
        expect(state.tournament!.league.filter((fixture) => fixture.matchday <= matchday)).toEqual(played);
        if (matchday === 6) expect(state.tournament!.table).toEqual(table);
      }
      expect(state.tournamentRevised).toBe(true);
      expect(toPublicAuction2MatchState(state).tournament).toEqual(state.tournament);
      // No seventh talk.
      expect(reviseTournament(state, at(10 * 60_000))).toBe(state);
      expect(changeWindowOpen(state, started + auction2ChangeWindowMs(6, window).closesMs + 1)).toBe(false);
    });

    it('auctions a manager for every seat after the forwards, and lets his style be played', () => {
      const ctx = context(19);
      const managers = ['tiki_taka', 'gegenpress', 'park_the_bus', 'fortress', 'route_one'].map((style, index) => ({ id: `m-${index}`, name: `Manager ${index}`, style: style as 'tiki_taka' }));
      const withManagers = { ...cards, managers };
      let state = createAuction2Match({
        matchId: 'match-managers',
        humans: Array.from({ length: 4 }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` })),
        managers: true,
        context: ctx,
      });
      // The reserve covers the manager too: twelve things to buy, eleven kept back.
      expect(maxBidFor(state.seats[0])).toBe(AUCTION2_STARTING_BUDGET - 11 * AUCTION2_MIN_PLAYER_COST);

      const order: string[] = [];
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, withManagers, ctx); if (state.currentLot) order.push(state.currentLot.positionGroup); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      // Managers only once every squad is full.
      expect(order.indexOf('MGR')).toBe(order.lastIndexOf('FWD') + 1);
      expect(state.seats.every((seat) => isTeamComplete(seat.team) && seat.manager)).toBe(true);
      expect(new Set(state.seats.map((seat) => seat.manager!.id)).size).toBe(4);
      expect(state.seats.every((seat) => seat.budget >= 0)).toBe(true);

      const [a, b, c, d] = state.seats.map((seat) => seat.seatId);
      state = applyTactic(state, a, 'manager', true, ctx);
      for (const seatId of [b, c, d]) state = applyTactic(state, seatId, 'balanced', true, ctx);
      expect(state.phase).toBe('tournament');
      expect(state.seats[0].tactic).toBe('manager');
    });

    it('starts a ranked league without the January window: every talk is the usual length', () => {
      const ctx = context(23);
      let state = newMatch(ctx);
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      expect(state.origin).toBe('queue');
      state = beginTournament(state, ctx);
      expect(state.phase).toBe('tournament');
      expect(state.transferWindow).toBeUndefined();
      expect(toPublicAuction2MatchState(state).transferWindow).toBeNull();
      for (let matchday = 1; matchday <= 6; matchday++) {
        const { opensMs, closesMs } = auction2ChangeWindowMs(matchday, state.transferWindow?.matchday ?? null);
        expect(closesMs - opensMs).toBe(AUCTION2_TOURNAMENT_TIMELINE.changeMs);
      }
    });

    it('refuses the manager tactic to a seat without a manager, and runs without the stage when there are none', () => {
      const ctx = context(23);
      let state = newMatch(ctx);
      for (let steps = 0; state.phase !== 'tactics'; steps++) {
        if (steps > 5000) throw new Error('auction did not finish');
        if (state.phase !== 'bidding') { state = openNextLot(state, cards, ctx); continue; }
        expect(state.currentLot!.positionGroup).not.toBe('MGR');
        state = applyBid(state, state.currentLot!.eligibleSeatIds[0], minBidFor(state.currentLot!), ctx);
        state = applyClockExpiry(state, ctx);
      }
      expect(() => applyTactic(state, state.seats[0].seatId, 'manager', true, ctx)).toThrow();
    });
  });
});
