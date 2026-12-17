import { describe, expect, it } from 'vitest';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import type { AuctionEngineContext } from '../../src/modules/auction/auction-context.js';
import { getEmptySlots, getFilledCount } from '../../src/modules/auction/auction-rules.js';
import {
  AUCTION2_MIN_PLAYER_COST, AUCTION2_SQUAD_SIZE, AUCTION2_STARTING_BUDGET,
} from '../../src/modules/auction/v2/auction2.constants.js';
import {
  applyBid, applyClockExpiry, applyOut, createAuction2Match, openNextLotOrFinish,
} from '../../src/modules/auction/v2/auction2.engine.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import { emptySlotsOf, isLiveBidder, maxBidFor, minBidFor, reserveFor } from '../../src/modules/auction/v2/auction2.rules.js';
import type { Auction2CardPool, Auction2LotState, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

/**
 * Whole auctions played by four managers who press buttons at random: bid the
 * minimum, bid something bigger, go all in, pass, or do nothing at all. Each
 * manager has a temperament, from one who never touches the screen to one who
 * bids on everything. Whatever they do, money may leave a manager in three
 * ways only: a bid he placed himself, the minimum price of a player nobody
 * bid for, and the no-bid penalty.
 */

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

/** A pack with real stars in it: the dearer the player, the more a wrongly charged signing would show. */
function pool(perPosition: number): Auction2CardPool {
  const cards = (position: PositionGroup): AuctionFootballer[] => Array.from({ length: perPosition }, (_, index) => ({
    id: `${position}-${index}`, clueCardId: `card-${position}-${index}`, name: `${position} ${index}`,
    positionGroup: position, trueValue: 0, rating: 70 + ((index * 11) % 28), startingPrice: 0,
  }));
  return { GK: cards('GK'), DEF: cards('DEF'), MID: cards('MID'), FWD: cards('FWD') };
}

type Temperament = 'absent' | 'passer' | 'cautious' | 'eager' | 'reckless';
/** Per decision: [chance to bid, chance to pass]; the rest is doing nothing. */
const HABITS: Record<Temperament, readonly [number, number]> = {
  absent: [0, 0],
  passer: [0, 0.9],
  cautious: [0.15, 0.45],
  eager: [0.5, 0.15],
  reckless: [0.8, 0.05],
};
const TEMPERAMENTS = Object.keys(HABITS) as Temperament[];

interface Ledger { bids: number; signings: number; penalties: number; lotsBidOn: Set<string> }

function playTable(seed: number, temperaments: readonly Temperament[]) {
  const random = seeded(seed);
  let clock = Date.parse('2026-12-10T10:00:00.000Z');
  let id = 0;
  const ctx: AuctionEngineContext = { now: () => new Date(clock += 250), random: seeded(seed * 7919 + 1), createId: (kind) => `${kind}-${++id}` };
  const cards = pool(32);
  let state: Auction2MatchState = createAuction2Match({
    matchId: `table-${seed}`,
    humans: temperaments.map((_, index) => ({ userId: `user-${index}`, displayName: `Manager ${index}` })),
    context: ctx,
  });
  const habit = new Map(state.seats.map((seat, index) => [seat.seatId, HABITS[temperaments[index]]]));
  const ledger = new Map<string, Ledger>(state.seats.map((seat) => [seat.seatId, { bids: 0, signings: 0, penalties: 0, lotsBidOn: new Set() }]));
  const passed = new Map<string, Set<string>>();
  const settled: Auction2LotState[] = [];
  let actions = 0;

  const record = (lot: Auction2LotState) => {
    settled.push(lot);
    for (const penalty of lot.penalties) ledger.get(penalty.seatId)!.penalties += penalty.amount;
    if (!lot.winnerSeatId) return;
    const entry = ledger.get(lot.winnerSeatId)!;
    if (lot.resolution === 'sold') entry.bids += lot.winningBid;
    else entry.signings += lot.winningBid;
  };

  for (let guard = 0; guard < 20_000 && state.phase !== 'tactics'; guard++) {
    if (state.phase !== 'bidding') {
      if (state.phase === 'lot_result' && state.currentLot && !settled.includes(state.currentLot)) record(state.currentLot);
      state = openNextLotOrFinish(state, cards, ctx);
      continue;
    }
    // A few button presses per lot, then the clock runs out.
    const presses = 1 + Math.floor(random() * 6);
    for (let press = 0; press < presses && state.phase === 'bidding'; press++) {
      const open = state.currentLot!;
      const seat = state.seats[Math.floor(random() * state.seats.length)];
      if (!isLiveBidder(seat, open) || open.highestBidderSeatId === seat.seatId) continue;
      const [bidChance, passChance] = habit.get(seat.seatId)!;
      const roll = random();
      if (roll < bidChance) {
        const floor = minBidFor(open);
        const ceiling = maxBidFor(seat);
        if (ceiling < floor) continue;
        const kind = random();
        const amount = kind < 0.6 ? floor : kind < 0.9 ? Math.min(ceiling, floor + Math.floor(random() * 30) * M) : ceiling;
        ledger.get(seat.seatId)!.lotsBidOn.add(open.lotId);
        state = applyBid(state, seat.seatId, amount, ctx);
        actions++;
      } else if (roll < bidChance + passChance) {
        if (!passed.has(open.lotId)) passed.set(open.lotId, new Set());
        passed.get(open.lotId)!.add(seat.seatId);
        state = applyOut(state, seat.seatId, ctx);
        actions++;
      }
    }
    if (state.phase === 'bidding') state = applyClockExpiry(state, ctx);
  }
  return { state, ledger, passed, settled, actions };
}

describe('auction 2.0: whole auctions at a table of random managers', () => {
  it('replays the same table from the same seed', () => {
    // A failing table is only worth its seed if the seed gives the same draws again.
    const first = seeded(42), second = seeded(42), other = seeded(43);
    const draws = Array.from({ length: 50 }, () => first());
    expect(Array.from({ length: 50 }, () => second())).toEqual(draws);
    expect(Array.from({ length: 50 }, () => other())).not.toEqual(draws);
    expect(draws.every((value) => value >= 0 && value < 1)).toBe(true);
  });

  const tables = Array.from({ length: 300 }, (_, index) => {
    const pick = seeded(index + 1);
    // Every sixth table is all one temperament: four who never touch the screen, four who always pass, and so on.
    const same = index % 6 === 0 ? TEMPERAMENTS[(index / 6) % TEMPERAMENTS.length] : null;
    return { seed: index + 1, temperaments: Array.from({ length: 4 }, () => same ?? TEMPERAMENTS[Math.floor(pick() * TEMPERAMENTS.length)]) };
  });
  const results = tables.map((table) => ({ ...table, ...playTable(table.seed, table.temperaments) }));

  it('always finishes with four full squads and no manager below zero', () => {
    for (const { state, seed } of results) {
      expect(state.phase, `table ${seed}`).toBe('tactics');
      for (const seat of state.seats) {
        expect(getFilledCount(seat.team), `table ${seed}`).toBe(AUCTION2_SQUAD_SIZE);
        expect(getEmptySlots(seat.team)).toBe(0);
        expect(seat.budget).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('takes money from a manager only for his own bids, minimum-price signings and penalties', () => {
    for (const { state, ledger, seed } of results) {
      for (const seat of state.seats) {
        const entry = ledger.get(seat.seatId)!;
        expect(AUCTION2_STARTING_BUDGET - seat.budget, `table ${seed} ${seat.seatId}`).toBe(entry.bids + entry.signings + entry.penalties);
      }
    }
  });

  it('sells a player only to the manager who bid that amount himself', () => {
    for (const { settled, ledger, seed } of results) {
      for (const lot of settled) {
        if (lot.resolution !== 'sold') continue;
        const last = lot.bids[lot.bids.length - 1];
        expect(last, `table ${seed} ${lot.lotId}`).toMatchObject({ seatId: lot.winnerSeatId, amount: lot.winningBid });
        expect(ledger.get(lot.winnerSeatId!)!.lotsBidOn.has(lot.lotId)).toBe(true);
      }
    }
  });

  it('never signs a player to a manager who did not bid for more than the minimum price', () => {
    for (const { settled, seed } of results) {
      for (const lot of settled) {
        if (lot.resolution === 'assigned') {
          // The academy fill-in of an empty pack is free; everything else costs exactly the minimum.
          expect([0, AUCTION2_MIN_PLAYER_COST], `table ${seed} ${lot.lotId}`).toContain(lot.winningBid);
          expect(lot.bids).toHaveLength(0);
        }
        for (const penalty of lot.penalties) expect(penalty.amount).toBeLessThanOrEqual(AUCTION2_MIN_PLAYER_COST);
      }
    }
  });

  it('leaves a manager who never bids with all the money a silent manager can keep', () => {
    // Four managers who never touch the screen: eleven players each at the minimum, plus penalties that stop at the reserve.
    const silent = results.filter(({ temperaments }) => temperaments.every((entry) => entry === 'absent' || entry === 'passer'));
    expect(silent.length).toBeGreaterThan(10);
    for (const { state, ledger, seed } of silent) {
      for (const seat of state.seats) {
        const entry = ledger.get(seat.seatId)!;
        expect(entry.bids, `table ${seed}`).toBe(0);
        expect(entry.signings).toBeLessThanOrEqual(reserveFor(AUCTION2_SQUAD_SIZE));
      }
    }
  });

  it('really exercised bidding, passing and silence', () => {
    const lots = results.flatMap(({ settled }) => settled);
    const count = (resolution: string) => lots.filter((lot) => lot.resolution === resolution).length;
    expect(count('sold')).toBeGreaterThan(1000);
    expect(count('assigned')).toBeGreaterThan(1000);
    expect(count('unsold')).toBeGreaterThan(1000);
    expect(results.reduce((sum, { actions }) => sum + actions, 0)).toBeGreaterThan(10_000);
  });
});

describe('auction 2.0: players left to sign', () => {
  it('counts the manager every seat still needs', () => {
    let id = 0;
    const state = createAuction2Match({
      matchId: 'to-sign',
      managers: true,
      humans: ['Ana', 'Beka', 'Gio', 'Lela'].map((displayName, index) => ({ userId: `user-${index}`, displayName })),
      context: { now: () => new Date('2026-12-10T10:00:00.000Z'), random: seeded(4), createId: (kind) => `${kind}-${++id}` },
    });
    const shown = toPublicAuction2MatchState(state).lotsRemaining;
    expect(shown).toBe(state.seats.reduce((sum, seat) => sum + emptySlotsOf(seat), 0));
    expect(shown).toBe(state.seats.reduce((sum, seat) => sum + getEmptySlots(seat.team), 0) + state.seats.length);
  });
});
