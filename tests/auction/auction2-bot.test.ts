import { describe, expect, it } from 'vitest';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import { auctionSkillAtElo, botEstimatedRating, botLimit, botUnit, decideAuction2Bot } from '../../src/modules/auction/v2/auction2.bot.js';
import { AUCTION2_BID_STEP, AUCTION2_MIN_PLAYER_COST } from '../../src/modules/auction/v2/auction2.constants.js';
import { applyBid, applyOut, createAuction2Match, openNextLotOrFinish } from '../../src/modules/auction/v2/auction2.engine.js';
import { maxBidFor, minBidFor } from '../../src/modules/auction/v2/auction2.rules.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

function onePlayerPool(rating: number): Auction2CardPool {
  const card = (position: PositionGroup): AuctionFootballer => ({
    id: `${position}-only`, name: `${position} only`, positionGroup: position, rating, trueValue: 0, startingPrice: 0,
  });
  return { GK: [card('GK')], DEF: [card('DEF')], MID: [card('MID')], FWD: [card('FWD')] };
}

function openLot(rating: number, matchId = 'bot-match'): Auction2MatchState {
  let now = Date.parse('2026-12-06T12:00:00Z');
  let id = 0;
  const context = { now: () => new Date(now), random: () => 0.3, createId: () => `id-${id++}` };
  const created = createAuction2Match({
    matchId,
    humans: [{ userId: 'human', displayName: 'Human' }],
    bots: [0, 1, 2].map((index) => ({ displayName: `Bot ${index}`, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: index } })),
    context,
  });
  now += 5_000;
  return openNextLotOrFinish(created, onePlayerPool(rating), context);
}

describe('auction 2.0 bot bidding', () => {
  it('draws stable, well-spread numbers', () => {
    expect(botUnit('a', 1)).toBe(botUnit('a', 1));
    const draws = Array.from({ length: 2000 }, (_, i) => botUnit('seed', i));
    expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...draws)).toBeLessThan(1);
    const mean = draws.reduce((sum, value) => sum + value, 0) / draws.length;
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
  });

  it('works from an estimate of the rating, not the rating itself', () => {
    const state = openLot(84);
    const lot = state.currentLot!;
    const estimates = state.seats.filter((seat) => seat.isBot).map((seat) => botEstimatedRating(state.matchId, seat, lot));
    for (const estimate of estimates) expect(Math.abs(estimate - 84)).toBeLessThanOrEqual(7);
    expect(new Set(estimates.map((value) => value.toFixed(3))).size).toBeGreaterThan(1);
  });

  it('will pay far more for a star than for a squad filler, and never more than it may', () => {
    const star = openLot(93);
    const filler = openLot(68);
    for (const seatId of star.seats.filter((seat) => seat.isBot).map((seat) => seat.seatId)) {
      const starSeat = star.seats.find((seat) => seat.seatId === seatId)!;
      const fillerSeat = filler.seats.find((seat) => seat.seatId === seatId)!;
      const high = botLimit(star, starSeat, star.currentLot!);
      const low = botLimit(filler, fillerSeat, filler.currentLot!);
      expect(high).toBeGreaterThan(low * 3);
      expect(high).toBeLessThanOrEqual(maxBidFor(starSeat));
      expect(high % AUCTION2_BID_STEP).toBe(0);
      expect(low).toBeGreaterThanOrEqual(AUCTION2_MIN_PLAYER_COST);
    }
  });

  it('gives the same decision for the same state, always a legal bid', () => {
    const state = openLot(86);
    for (const seat of state.seats.filter((entry) => entry.isBot)) {
      const first = decideAuction2Bot(state, seat.seatId);
      expect(decideAuction2Bot(state, seat.seatId)).toEqual(first);
      if (first.action !== 'bid') continue;
      expect(first.amount).toBeGreaterThanOrEqual(minBidFor(state.currentLot!));
      expect(first.amount).toBeLessThanOrEqual(maxBidFor(seat));
      expect(first.amount % AUCTION2_BID_STEP).toBe(0);
      expect(() => applyBid(state, seat.seatId, first.amount)).not.toThrow();
    }
  });

  it('never bids for a human seat, as the leader, or past its limit', () => {
    const state = openLot(86);
    expect(decideAuction2Bot(state, 'seat-human-1')).toEqual({ action: 'wait' });

    const bot = state.seats.find((seat) => seat.isBot)!;
    const leading = applyBid(state, bot.seatId, 5_000_000);
    expect(decideAuction2Bot(leading, bot.seatId)).toEqual({ action: 'wait' });

    // The human bids more than any bot values the player at: every bot drops out,
    // and once they all have the lot is his without waiting for the clock.
    const limit = Math.max(...state.seats.filter((seat) => seat.isBot).map((seat) => botLimit(state, seat, state.currentLot!)));
    let priced = applyBid(state, 'seat-human-1', limit);
    expect(priced.phase).toBe('bidding');
    for (const seat of priced.seats.filter((entry) => entry.isBot)) {
      const decision = decideAuction2Bot(priced, seat.seatId);
      expect(decision.action).toBe('out');
      priced = applyOut(priced, seat.seatId);
    }
    expect(priced.phase).toBe('lot_result');
    expect(priced.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: 'seat-human-1', winningBid: limit });
  });

  it('keeps quiet rather than dropping out while nobody has bid', () => {
    const state = openLot(60);
    for (const seat of state.seats.filter((entry) => entry.isBot)) {
      expect(decideAuction2Bot(state, seat.seatId).action).not.toBe('out');
    }
  });

  it('ends a fight between bots in a handful of bids', () => {
    let state = openLot(88);
    let bids = 0;
    while (state.phase === 'bidding' && bids < 40) {
      const next = state.seats
        .map((seat) => ({ seat, decision: decideAuction2Bot(state, seat.seatId) }))
        .filter((entry) => entry.decision.action === 'bid')
        .sort((a, b) => (a.decision as { delayMs: number }).delayMs - (b.decision as { delayMs: number }).delayMs)[0];
      if (!next) break;
      state = applyBid(state, next.seat.seatId, (next.decision as { amount: number }).amount);
      bids++;
    }
    expect(bids).toBeGreaterThan(0);
    expect(bids).toBeLessThanOrEqual(12);
  });

  it('a stronger bot knows the players better and pays less for a squad player', () => {
    const at = (skill: number, rating: number) => {
      const state = openLot(rating, `skill-${rating}`);
      const seat = { ...state.seats.find((entry) => entry.isBot)!, botProfile: { baseSkill: skill, consistency: 0.5, personalitySeed: 1 } };
      return { error: Math.abs(botEstimatedRating(state.matchId, seat, state.currentLot!) - rating), limit: botLimit(state, seat, state.currentLot!) };
    };
    expect(at(0.95, 84).error).toBeLessThan(at(0.5, 84).error);
    expect(at(0.5, 84).error).toBeLessThan(at(0.1, 84).error);
    expect(at(0.95, 72).limit).toBeLessThan(at(0.1, 72).limit);
  });

  it('turns an Elo into bidding skill, rising all the way and level past the ends', () => {
    expect(auctionSkillAtElo(1000)).toBe(0.5);
    expect(auctionSkillAtElo(100)).toBe(auctionSkillAtElo(500));
    expect(auctionSkillAtElo(2400)).toBe(auctionSkillAtElo(1900));
    const skills = Array.from({ length: 15 }, (_, i) => auctionSkillAtElo(500 + i * 100));
    expect(skills).toEqual([...skills].sort((a, b) => a - b));
    expect(new Set(skills).size).toBe(15);
  });
});
