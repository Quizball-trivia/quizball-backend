import { describe, expect, it } from 'vitest';
import type { AuctionEngineContext } from '../../src/modules/auction/auction-context.js';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import { decideAuction2Bot } from '../../src/modules/auction/v2/auction2.bot.js';
import {
  applyBid, applyClockExpiry, applyDeal, applyForfeit, applyOut, createAuction2Match, openNextLotOrFinish,
} from '../../src/modules/auction/v2/auction2.engine.js';
import { drawLastDeal, marketPriceOf, regionOf } from '../../src/modules/auction/v2/auction2.last-deal.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import { maxBidFor } from '../../src/modules/auction/v2/auction2.rules.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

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

const COUNTRIES = ['Brazil', 'Italy', 'Senegal', 'Japan', 'Spain'];
const PLACES = { GK: ['GK'], DEF: ['CB', 'LB', 'RB'], MID: ['CM', 'CDM', 'CAM'], FWD: ['ST', 'LW', 'RW'] } as const;
const card = (line: PositionGroup, index: number, more: Partial<AuctionFootballer> = {}): AuctionFootballer => ({
  id: `${line}-${index}`, name: `${line} ${index}`, positionGroup: line, trueValue: 0, startingPrice: 3 * M,
  rating: 74 + ((index * 5) % 22), nationality: COUNTRIES[index % COUNTRIES.length], bornYear: 1961 + (index * 7) % 45,
  position: PLACES[line][index % PLACES[line].length], ...(index % 3 === 0 ? { stillPlaying: true } : {}), ...more,
});
const cardsOf = (line: PositionGroup, count: number) => Array.from({ length: count }, (_, index) => card(line, index));
const pool = (count = 30): Auction2CardPool => ({ GK: cardsOf('GK', count), DEF: cardsOf('DEF', count), MID: cardsOf('MID', count), FWD: cardsOf('FWD', count) });

function context(seed = 1): AuctionEngineContext {
  let id = 0;
  let clock = Date.parse('2026-12-30T10:00:00.000Z');
  return { now: () => new Date(clock += 250), random: seeded(seed), createId: (kind) => `${kind}-${++id}` };
}

function newMatch(ctx: AuctionEngineContext, more: Partial<Parameters<typeof createAuction2Match>[0]> = {}): Auction2MatchState {
  return createAuction2Match({
    matchId: 'match-1', humans: Array.from({ length: 4 }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` })),
    lastDeal: true, context: ctx, ...more,
  });
}

/** Three keepers go for the minimum price; the fourth manager is alone. */
function toDeal(ctx: AuctionEngineContext, cards: Auction2CardPool, start = newMatch(ctx)): Auction2MatchState {
  let state = openNextLotOrFinish(start, cards, ctx);
  while (state.phase === 'bidding' && !state.currentLot!.deal) {
    const [first, ...rest] = state.currentLot!.eligibleSeatIds;
    state = applyBid(state, first, 3 * M, ctx);
    for (const seatId of rest) if (state.phase === 'bidding') state = applyOut(state, seatId, ctx);
    state = openNextLotOrFinish(state, cards, ctx);
  }
  return state;
}

describe('auction 2.0: the last deal', () => {
  it('lets the last manager of a line choose, and gives him the card he takes for its price', () => {
    for (const pick of ['named', 'mystery'] as const) {
      const ctx = context(3);
      const cards = pool();
      const open = toDeal(ctx, cards);
      const lot = open.currentLot!;
      const deal = lot.deal!;
      expect(open.phase).toBe('bidding');
      expect(lot.eligibleSeatIds).toEqual([deal.seatId]);
      expect(deal.named.footballer.id).not.toBe(deal.mystery.footballer.id);
      expect(open.usedCardIds).toEqual(expect.arrayContaining([deal.named.footballer.id, deal.mystery.footballer.id]));
      const done = applyDeal(open, deal.seatId, pick, ctx);
      const seat = done.seats.find((entry) => entry.seatId === deal.seatId)!;
      expect(done.phase).toBe('lot_result');
      expect(seat.team.slots.GK.map((player) => player.id)).toEqual([deal[pick].footballer.id]);
      expect(seat.budget).toBe(300 * M - deal[pick].price);
      expect(done.currentLot).toMatchObject({ resolution: 'assigned', winnerSeatId: deal.seatId, winningBid: deal[pick].price });
      // The next line starts as ever.
      expect(openNextLotOrFinish(done, cards, ctx).currentLot).toMatchObject({ positionGroup: 'DEF' });
    }
  });

  it('is his alone, takes no bids, and is the mystery player when he does not choose', () => {
    const ctx = context(4);
    const open = toDeal(ctx, pool());
    const deal = open.currentLot!.deal!;
    const other = open.seats.find((seat) => seat.seatId !== deal.seatId)!;
    expect(() => applyDeal(open, other.seatId, 'named', ctx)).toThrow();
    expect(() => applyBid(open, deal.seatId, 5 * M, ctx)).toThrow();
    for (const done of [applyClockExpiry(open, ctx), applyOut(open, deal.seatId, ctx)]) {
      expect(done.currentLot).toMatchObject({ winningBid: 3 * M, footballer: { id: deal.mystery.footballer.id }, deal: { pick: 'mystery' } });
    }
  });

  it('closes at a friendly table when he leaves, and costs nobody anything; elsewhere a computer chooses for him', () => {
    const ctx = context(5);
    const friendly = toDeal(ctx, pool(), newMatch(ctx, { origin: 'lobby' }));
    const seatId = friendly.currentLot!.deal!.seatId;
    const left = applyForfeit(friendly, seatId, ctx, true);
    expect(left).toMatchObject({ phase: 'lot_result', currentLot: { resolution: 'unsold', penalties: [] } });
    const ranked = toDeal(context(5), pool());
    const seat = ranked.currentLot!.deal!.seatId;
    const carried = applyForfeit(ranked, seat, ctx, true);
    expect(carried.phase).toBe('bidding');
    expect(decideAuction2Bot(carried, seat).action).toBe('deal');
  });

  it('never tells anyone who the mystery player is before the choice, and shows both cards after it', () => {
    const ctx = context(6);
    const open = toDeal(ctx, pool());
    const { mystery, named, seatId } = open.currentLot!.deal!;
    for (const openRatings of [false, true]) {
      const view = toPublicAuction2MatchState(open, { openRatings });
      const told = JSON.stringify(view);
      expect(told).not.toContain(`"${mystery.footballer.id}"`);
      expect(told).not.toContain(`"${mystery.footballer.name}"`);
      expect(told).not.toContain('bornYear');
      expect(view.currentLot!.deal!.mystery).toMatchObject({ footballer: null, price: 3 * M });
      expect(view.currentLot!.deal!.mystery.clues).toHaveLength(2);
      expect(view.currentLot!.deal!.named.footballer.rating).toBe(openRatings ? named.footballer.rating : undefined);
    }
    const after = toPublicAuction2MatchState(applyDeal(open, seatId, 'named', ctx)).currentLot!;
    expect(after.deal).toMatchObject({ pick: 'named', mystery: { footballer: { id: mystery.footballer.id, rating: mystery.footballer.rating } } });
  });

  it('is off unless the match was made with it, and falls back when there are not two players left', () => {
    const ctx = context(7);
    const old = toDeal(ctx, pool(), newMatch(ctx, { lastDeal: false }));
    expect(old.completedLots.concat(old.currentLot!).every((lot) => !lot.deal)).toBe(true);
    const thin = context(8);
    const handed = toDeal(thin, { ...pool(), GK: cardsOf('GK', 4) });
    const last = handed.completedLots.concat(handed.currentLot!).filter((lot) => lot.positionGroup === 'GK').at(-1)!;
    expect(last).toMatchObject({ resolution: 'assigned', winningBid: 3 * M });
    expect(last.deal).toBeUndefined();
  });

  it('prices the player he sees near the market, always within his money, and keeps the mystery player plain', () => {
    const random = seeded(11);
    let stars = 0;
    const runs = 3_000;
    for (let run = 0; run < runs; run++) {
      const options = cardsOf('MID', 14).map((entry) => ({ ...entry }));
      const mostHePays = run % 3 === 0 ? 3 * M : run % 3 === 1 ? 15 * M : 120 * M;
      const deal = drawLastDeal({ seatId: 's', line: 'MID', options, mostHePays, startingBudget: 300 * M, year: 2026, random })!;
      expect(deal.named.price).toBeLessThanOrEqual(mostHePays);
      expect(deal.named.price % M).toBe(0);
      if (mostHePays === 120 * M) {
        const market = marketPriceOf(deal.named.footballer.rating!);
        expect(Math.abs(deal.named.price - market)).toBeLessThanOrEqual(market * 0.18 + M);
      }
      expect(deal.mystery.price).toBe(3 * M);
      expect(deal.mystery.clues).toHaveLength(2);
      expect(new Set(deal.mystery.clues.map((clue) => clue.kind)).size).toBe(2);
      if (deal.mystery.footballer.rating! >= 90) stars += 1;
    }
    expect(stars / runs).toBeGreaterThan(0.02);
    expect(stars / runs).toBeLessThan(0.09);
  });

  it('gives clues that are true and tell him apart where they can', () => {
    const random = seeded(12);
    const italians = Array.from({ length: 12 }, (_, index) => card('DEF', index, { nationality: 'Italy' }));
    for (let run = 0; run < 200; run++) {
      const { mystery } = drawLastDeal({ seatId: 's', line: 'DEF', options: italians, mostHePays: 50 * M, startingBudget: 300 * M, year: 2026, random })!;
      expect(mystery.clues.map((clue) => clue.kind).sort()).toEqual(['born', 'position']);
      for (const clue of mystery.clues) {
        if (clue.kind === 'born') expect(Math.floor(mystery.footballer.bornYear! / 10) * 10).toBe(clue.value);
        if (clue.kind === 'position') expect(mystery.footballer.position).toBe(clue.value);
      }
    }
    // A keeper without a rating for today is only called retired when he is surely too old to play.
    const keepers = [1990, 1991].map((bornYear, index) => card('GK', index, { bornYear, stillPlaying: false, nationality: 'Atlantis' }));
    const { mystery } = drawLastDeal({ seatId: 's', line: 'GK', options: keepers, mostHePays: 50 * M, startingBudget: 300 * M, year: 2026, random })!;
    expect(mystery.clues).toEqual([{ kind: 'born', value: 1990 }]);
    expect(regionOf('Türkiye')).toBe('europe');
    expect(regionOf('Atlantis')).toBeNull();
  });

  it('computer managers pay for a player worth it and keep their money otherwise', () => {
    const ctx = context(9);
    const open = toDeal(ctx, pool());
    const lot = open.currentLot!;
    const seatId = lot.deal!.seatId;
    const asBot = (named: { rating: number; price: number }, budget = 300 * M): Auction2MatchState => {
      const footballer = { ...lot.deal!.named.footballer, rating: named.rating };
      return {
        ...open,
        seats: open.seats.map((seat) => (seat.seatId === seatId ? { ...seat, isBot: true, budget } : seat)),
        currentLot: { ...lot, footballer, deal: { ...lot.deal!, named: { footballer, price: named.price } } },
      };
    };
    expect(maxBidFor(asBot({ rating: 92, price: 20 * M }).seats.find((seat) => seat.seatId === seatId)!)).toBeGreaterThan(20 * M);
    expect(decideAuction2Bot(asBot({ rating: 92, price: 20 * M }), seatId)).toMatchObject({ action: 'deal', pick: 'named' });
    expect(decideAuction2Bot(asBot({ rating: 76, price: 12 * M }), seatId)).toMatchObject({ action: 'deal', pick: 'mystery' });
    expect(decideAuction2Bot(asBot({ rating: 90, price: 40 * M }, 74 * M), seatId)).toMatchObject({ action: 'deal', pick: 'mystery' });
  });
});
