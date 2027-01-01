import { describe, expect, it } from 'vitest';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import type { AuctionEngineContext } from '../../src/modules/auction/auction-context.js';
import {
  AUCTION2_LOT_RESULT_MS,
  AUCTION2_TIMELINE_LEGACY,
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindowMs,
  AUCTION2_SILENT,
  auction2ElapsedAt,
  auction2TimelineAtSpeed,
  auction2TimelineOf,
  auction2TournamentDurationMs,
} from '../../src/modules/auction/v2/auction2.constants.js';
import {
  applyAway,
  applyBid,
  applyClockExpiry,
  applyOut,
  applyForfeit,
  applyLeagueSpeed,
  beginTournament,
  changeWindowOpen,
  createAuction2Match,
  nextChangeMatchday,
  openNextLotOrFinish,
} from '../../src/modules/auction/v2/auction2.engine.js';
import { EMOTES, type Emote } from '../../src/modules/emotes/emotes.constants.js';
import { botAnswer, botLeagueEmote, botReaction, decideAuction2Bot, finalStartsMs, leagueSeen } from '../../src/modules/auction/v2/auction2.bot.js';
import { maxBidFor, cardKeyOf } from '../../src/modules/auction/v2/auction2.rules.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

const M = 1_000_000;

function pool(perPosition: number): Auction2CardPool {
  const cards = (position: PositionGroup): AuctionFootballer[] => Array.from({ length: perPosition }, (_, index) => ({
    id: `${position}-${index}`, clueCardId: `card-${position}-${index}`, name: `${position} ${index}`, positionGroup: position,
    trueValue: 10 * M, rating: 60 + ((index * 7) % 35), startingPrice: 0,
  }));
  return { GK: cards('GK'), DEF: cards('DEF'), MID: cards('MID'), FWD: cards('FWD') };
}

/** A clock the test moves by hand, and a draw that is the same every run. */
function world(start = Date.parse('2026-12-24T10:00:00.000Z')) {
  let id = 0;
  let roll = 7;
  const clock = { at: start };
  const ctx: AuctionEngineContext = {
    now: () => new Date(clock.at),
    random: () => { roll = (roll * 16807) % 2147483647; return (roll - 1) / 2147483646; },
    createId: (kind) => `${kind}-${++id}`,
    bidClockMs: 10_000,
  };
  return { ctx, clock };
}

function table(ctx: AuctionEngineContext, humans = 4, clocks: { raiseClockMs?: number; duelClockMs?: number } = { raiseClockMs: 6_000, duelClockMs: 4_000 }): Auction2MatchState {
  return createAuction2Match({
    matchId: 'match-pace',
    humans: Array.from({ length: humans }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` })),
    ...clocks,
    context: ctx,
  });
}

/** The whole auction with nobody bidding against anybody, up to the tactics step. */
function toTactics(state: Auction2MatchState, cards: Auction2CardPool, ctx: AuctionEngineContext): Auction2MatchState {
  let next = openNextLotOrFinish(state, cards, ctx);
  for (let step = 0; step < 400 && next.phase !== 'tactics' && next.phase !== 'tournament'; step++) {
    if (next.phase === 'bidding') {
      const lot = next.currentLot!;
      next = applyBid(next, lot.eligibleSeatIds[0], Math.max(AUCTION2_MIN_PLAYER_COST_FOR_TEST, lot.highestBid + M), ctx);
      if (next.phase === 'bidding') next = applyClockExpiry(next, ctx);
    } else {
      next = openNextLotOrFinish(next, cards, ctx);
    }
  }
  return next;
}
const AUCTION2_MIN_PLAYER_COST_FOR_TEST = 3 * M;

describe('auction 2.0 pace: the clocks', () => {
  it('holds a settled lot two seconds (a pass 1.8 s), where it was 3.5 / 3.0 / 2.5', () => {
    expect(AUCTION2_LOT_RESULT_MS).toEqual({ sold: 2_000, assigned: 2_000, unsold: 2_600 });
  });

  it('gives a bid the raise clock while three are in the lot, and four seconds once it is a duel', () => {
    const { ctx, clock } = world();
    let state = openNextLotOrFinish(table(ctx), pool(12), ctx);
    const [a, b, c, d] = state.seats.map((seat) => seat.seatId);
    expect(state.currentLot).toMatchObject({ clockMs: 10_000 });
    // Four in: the raise clock.
    state = applyBid(state, a, 3 * M, ctx);
    expect(state.currentLot).toMatchObject({ clockMs: 6_000, clockEndsAt: new Date(clock.at + 6_000).toISOString() });
    state = applyOut(state, c, ctx);
    expect(state.currentLot!.clockMs).toBe(6_000);
    // d folds a second later: a and b are left, and the five seconds still on the clock are cut to four.
    clock.at += 1_000;
    state = applyOut(state, d, ctx);
    expect(state.currentLot).toMatchObject({ clockMs: 4_000, clockEndsAt: new Date(clock.at + 4_000).toISOString() });
    // A bid in the duel restarts the duel clock, not the raise clock.
    clock.at += 500;
    state = applyBid(state, b, 4 * M, ctx);
    expect(state.currentLot).toMatchObject({ clockMs: 4_000, clockEndsAt: new Date(clock.at + 4_000).toISOString() });
    expect(toPublicAuction2MatchState(state).rules).toMatchObject({ bidClockMs: 10_000, raiseClockMs: 6_000, duelClockMs: 4_000 });
    expect(toPublicAuction2MatchState(state).currentLot).toMatchObject({ clockMs: 4_000 });
  });

  it('never lengthens a clock that has less left than the duel clock, and changes nothing at a table without one', () => {
    const { ctx, clock } = world();
    let state = openNextLotOrFinish(table(ctx), pool(12), ctx);
    const [a, , c, d] = state.seats.map((seat) => seat.seatId);
    state = applyOut(applyBid(state, a, 3 * M, ctx), c, ctx);
    const endsAt = state.currentLot!.clockEndsAt;
    clock.at += 4_500;
    state = applyOut(state, d, ctx);
    expect(state.currentLot!.clockEndsAt).toBe(endsAt);

    // A match from before the duel clock (or a friendly table): the raise clock all the way.
    const old = world();
    let before = openNextLotOrFinish(table(old.ctx, 4, { raiseClockMs: 6_000 }), pool(12), old.ctx);
    const seats = before.seats.map((seat) => seat.seatId);
    before = applyOut(applyOut(applyBid(before, seats[0], 3 * M, old.ctx), seats[2], old.ctx), seats[3], old.ctx);
    expect(before.currentLot!.clockMs).toBe(6_000);
    before = applyBid(before, seats[1], 4 * M, old.ctx);
    expect(before.currentLot!.clockMs).toBe(6_000);
    expect(toPublicAuction2MatchState(before).rules.duelClockMs).toBe(6_000);
  });

  it('tells a manager who was priced out from one who folded', () => {
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx), pool(12), ctx);
    const [a, b, c, d] = state.seats.map((seat) => seat.seatId);
    // d has almost nothing left to bid with.
    state = { ...state, seats: state.seats.map((seat) => (seat.seatId === d ? { ...seat, budget: 12 * 3 * M + 2 * M } : seat)) };
    state = applyOut(state, c, ctx);
    state = applyBid(state, a, 10 * M, ctx);
    expect(state.currentLot!.outSeatIds.sort()).toEqual([c, d].sort());
    expect(state.currentLot!.pricedOutSeatIds).toEqual([d]);
    expect(toPublicAuction2MatchState(state).currentLot!.pricedOutSeatIds).toEqual([d]);
    expect(state.currentLot!.outSeatIds).not.toContain(b);
  });
});

describe('auction 2.0 pace: the market on show', () => {
  it('shows how many players each line has left, and never the lots to come', () => {
    const { ctx } = world();
    const cards = pool(12);
    const state = openNextLotOrFinish(table(ctx), cards, ctx);
    expect(state.market!.left).toEqual({ GK: 11, DEF: 12, MID: 12, FWD: 12 });
    expect(state.market!.nextUp).toEqual([]);
    expect(state.market!.nextLine).toBe('DEF');
    // A rating is never part of it.
    expect(JSON.stringify(toPublicAuction2MatchState(state).market)).not.toContain('rating');
  });

  it('offers no card twice when a lot goes unsold', () => {
    const { ctx } = world();
    const cards = pool(12);
    let state = openNextLotOrFinish(table(ctx), cards, ctx);
    const first = cardKeyOf(state.currentLot!.footballer);
    // Nobody bids: he goes, and another comes up.
    state = openNextLotOrFinish(applyClockExpiry(state, ctx), cards, ctx);
    expect(state.usedCardIds).toContain(first);
    expect(cardKeyOf(state.currentLot!.footballer)).not.toBe(first);
  });
});

describe('auction 2.0 pace: the league is optional to watch', () => {
  function league(humans = 2) {
    const { ctx, clock } = world();
    let state = toTactics(table(ctx, humans), pool(14), ctx);
    state = beginTournament(state, ctx);
    return { ctx, clock, state, started: Date.parse(state.tournamentStartedAt!) };
  }

  it('writes its timetable into the match, and reads a league that started without one on the old timetable', () => {
    const { state } = league();
    expect(state.timeline).toEqual(AUCTION2_TOURNAMENT_TIMELINE);
    expect(AUCTION2_TOURNAMENT_TIMELINE).toMatchObject({ changeMs: 10_000, awardsMs: 0 });
    // A deploy in the middle of somebody's league: his talks stay seven seconds and his awards fourteen.
    const { timeline: _none, ...inFlight } = state;
    expect(auction2TimelineOf(inFlight)).toEqual(AUCTION2_TIMELINE_LEGACY);
    expect(AUCTION2_TIMELINE_LEGACY).toMatchObject({ changeMs: 7_000, awardsMs: 14_000 });
    expect(toPublicAuction2MatchState(inFlight).tournamentTimeline).toMatchObject({ changeMs: 7_000, awardsMs: 14_000 });
    const started = Date.parse(inFlight.tournamentStartedAt!);
    const old = auction2ChangeWindowMs(1, null, AUCTION2_TIMELINE_LEGACY);
    expect(changeWindowOpen(inFlight, started + old.closesMs - 1)).toBe(true);
    expect(changeWindowOpen(inFlight, started + old.closesMs)).toBe(false);
    expect(changeWindowOpen(state, started + old.closesMs)).toBe(true);
    // The ranked league, start to closing screen: 444 s now (a match is two seconds longer than it was, for the kick-off), 424 s before.
    expect(auction2TournamentDurationMs(6)).toBe(444_000);
    expect(auction2TournamentDurationMs(6, false, null, false, false, AUCTION2_TIMELINE_LEGACY)).toBe(424_000);
  });

  it('plays a friendly league faster for its host: the same moment, shorter matches, the same time to choose', () => {
    const { ctx, clock, state: ranked, started } = league(2);
    const [a, b] = ranked.seats.map((seat) => seat.seatId);
    // Matchday 1, a quarter of the way in.
    clock.at = started + 26_000 + 10_000;
    expect(() => applyLeagueSpeed(ranked, a, 2, ctx)).toThrow();
    const state: Auction2MatchState = { ...ranked, origin: 'lobby', hostUserId: 'user-2' };
    expect(toPublicAuction2MatchState(state).hostSeatId).toBe(b);
    expect(toPublicAuction2MatchState(ranked).hostSeatId).toBeUndefined();
    expect(() => applyLeagueSpeed(state, a, 2, ctx)).toThrow();
    expect(() => applyLeagueSpeed(state, b, 5, ctx)).toThrow();
    const fast = applyLeagueSpeed(state, b, 2, ctx);
    expect(fast.timeline).toMatchObject({ speed: 2, matchdayMs: 21_000, changeMs: 10_000, transferMs: 30_000, finalMs: 32_000 });
    // Still a quarter into the same match; nothing has been played on or skipped.
    expect(clock.at - Date.parse(fast.tournamentStartedAt!)).toBe(fast.timeline!.introMs + 5_000);
    expect(fast.tournament).toBe(state.tournament);
    expect(fast.tournamentRevisions ?? 0).toBe(0);
    expect(applyLeagueSpeed(fast, b, 2, ctx)).toBe(fast);
    // And back.
    expect(applyLeagueSpeed(fast, b, 1, ctx).tournamentStartedAt).toBe(state.tournamentStartedAt);
    // The host has left: the next person at the table has the controls.
    expect(toPublicAuction2MatchState({ ...state, seats: state.seats.map((seat) => (seat.seatId === b ? { ...seat, forfeited: true } : seat)) }).hostSeatId).toBe(a);
  });

  it('keeps every part of the league in its place at any speed', () => {
    const base = AUCTION2_TOURNAMENT_TIMELINE;
    for (const speed of [2, 3]) {
      const fast = auction2TimelineAtSpeed(speed);
      const shape = { transferAfter: 3, finalOnPenalties: true };
      expect(auction2ElapsedAt(auction2TournamentDurationMs(6, true, 3), 6, shape, base, fast)).toBe(auction2TournamentDurationMs(6, true, 3, false, false, fast));
      for (const talk of [1, 3, 6]) {
        const [slow, quick] = [auction2ChangeWindowMs(talk, 3), auction2ChangeWindowMs(talk, 3, fast)];
        expect(quick.closesMs - quick.opensMs).toBe(slow.closesMs - slow.opensMs);
        expect(auction2ElapsedAt(slow.opensMs + 4_000, 6, shape, base, fast)).toBe(quick.opensMs + 4_000);
      }
    }
  });
});

describe('auction 2.0: the silent auction', () => {
  const silentTable = (n: number, humans = 4) => {
    const { ctx, clock } = world(Date.parse('2026-12-24T10:00:00.000Z') + n);
    let state = createAuction2Match({
      matchId: `silent-${n}`, silentAuction: true, raiseClockMs: 6_000, duelClockMs: 4_000,
      humans: Array.from({ length: humans }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` })),
      // A different draw at every table.
      context: { ...ctx, random: (() => { let roll = 7 + n * 7919; return () => { roll = (roll * 16807) % 2147483647; return (roll - 1) / 2147483646; }; })() },
    });
    return { ctx: { ...ctx, random: (() => { let roll = 11 + n * 104729; return () => { roll = (roll * 16807) % 2147483647; return (roll - 1) / 2147483646; }; })() }, clock, state };
  };
  /** Plays on, the neediest manager taking every open lot, until the silent lot is up (or the auction is over). */
  const toSilent = (start: Auction2MatchState, ctx: AuctionEngineContext, cards = pool(24)) => {
    let state = openNextLotOrFinish(start, cards, ctx);
    for (let step = 0; step < 400 && state.phase !== 'tactics' && state.phase !== 'tournament'; step++) {
      if (state.phase === 'bidding' && state.currentLot!.silentFrom) return state;
      if (state.phase === 'bidding') state = applyClockExpiry(applyBid(state, state.currentLot!.eligibleSeatIds[step % state.currentLot!.eligibleSeatIds.length], 3 * M, ctx), ctx);
      else state = openNextLotOrFinish(state, cards, ctx);
    }
    return state;
  };

  it('comes twice, on players rated 84 or more, in two different lines and never close together', () => {
    const pairs = new Set<string>();
    for (let n = 0; n < 80; n++) {
      const { ctx, state: start } = silentTable(n);
      let state = toSilent(start, ctx);
      const held: { line: string; lotIndex: number }[] = [];
      while (state.phase === 'bidding') {
        const lot = state.currentLot!;
        expect(lot.footballer.rating).toBeGreaterThanOrEqual(AUCTION2_SILENT.minRating);
        expect(lot.eligibleSeatIds.length).toBeGreaterThanOrEqual(2);
        const line = lot.positionGroup as 'DEF' | 'MID' | 'FWD';
        const signed = (of: 'DEF' | 'MID' | 'FWD') => state.seats.reduce((sum, seat) => sum + seat.team.slots[of].length, 0);
        // Never the first outfield lot; among the forwards only early.
        expect(signed('DEF')).toBeGreaterThan(0);
        if (line === 'FWD') expect(signed('FWD')).toBeLessThan(6);
        held.push({ line, lotIndex: lot.lotIndex });
        let after = applyBid(state, lot.eligibleSeatIds[0], 5 * M, ctx);
        for (const seatId of lot.eligibleSeatIds.slice(1)) after = applyOut(after, seatId, ctx);
        expect(after.phase).toBe('lot_result');
        state = toSilent(after, ctx);
      }
      expect(state.phase).toBe('tactics');
      expect(held).toHaveLength(2);
      expect(['DEF', 'MID', 'FWD']).toEqual(expect.arrayContaining(held.map((one) => one.line)));
      expect(held[0].line).not.toBe(held[1].line);
      expect(held[1].lotIndex - held[0].lotIndex).toBeGreaterThan(AUCTION2_SILENT.apart);
      pairs.add(held.map((one) => one.line).join('+'));
    }
    // Which two lines is a draw of its own at every table.
    expect([...pairs].sort()).toEqual(['DEF+FWD', 'DEF+MID', 'MID+FWD']);
  });

  it('plays on a match from before there were two, without another one', () => {
    const { ctx, state: start } = silentTable(4);
    expect(toSilent({ ...start, silent: { share: 0.2 } } as unknown as Auction2MatchState, ctx).phase).toBe('tactics');
  });

  it('is not held where nobody asked for one', () => {
    const { ctx } = world();
    expect(toSilent(table(ctx), ctx).phase).toBe('tactics');
  });

  it('keeps every number to itself until the last is written, then sells to the highest for what he wrote', () => {
    const { ctx, clock, state: start } = silentTable(3);
    let state = toSilent(start, ctx);
    const [a, b, ...rest] = state.currentLot!.eligibleSeatIds;
    const budget = state.seats.find((seat) => seat.seatId === b)!.budget;
    expect(Date.parse(state.currentLot!.clockEndsAt!) - clock.at).toBe(AUCTION2_SILENT.introMs + AUCTION2_SILENT.writeMs);
    state = applyBid(state, a, 21 * M, ctx);
    const seen = toPublicAuction2MatchState(state);
    expect(seen.currentLot).toMatchObject({ silent: { seatIds: [a] }, bids: [], highestBid: 0, highestBidderSeatId: null });
    expect(JSON.stringify(seen)).not.toContain('21000000');
    // Written once; more than he has is refused.
    expect(() => applyBid(state, a, 30 * M, ctx)).toThrow();
    expect(() => applyBid(state, b, maxBidFor(state.seats.find((seat) => seat.seatId === b)!) + M, ctx)).toThrow();
    state = applyBid(state, b, 34 * M, ctx);
    for (const seatId of rest) { expect(state.phase).toBe('bidding'); state = applyOut(state, seatId, ctx); }
    expect(state.phase).toBe('lot_result');
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: b, winningBid: 34 * M });
    expect(state.seats.find((seat) => seat.seatId === b)!.budget).toBe(budget - 34 * M);
    expect(toPublicAuction2MatchState(state).currentLot!.bids).toEqual([{ seatId: a, amount: 21 * M }, { seatId: b, amount: 34 * M }]);
  });

  it('gives two equal numbers to the first written, and closes on the clock with whoever has written', () => {
    const { ctx, clock, state: start } = silentTable(5);
    let state = toSilent(start, ctx);
    const [a, b] = state.currentLot!.eligibleSeatIds;
    state = applyBid(state, b, 20 * M, ctx);
    clock.at += 1_000;
    state = applyClockExpiry(applyBid(state, a, 20 * M, ctx), ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: b, winningBid: 20 * M });
  });

  it('gives equal numbers written at the same moment, or both during the announcement, to the first written', () => {
    const { ctx, state: start } = silentTable(5);
    let state = toSilent(start, ctx);
    const [a, b] = state.currentLot!.eligibleSeatIds;
    // (The clock has not moved: both are still inside the announcement, and at the same instant.)
    state = applyClockExpiry(applyBid(applyBid(state, b, 20 * M, ctx), a, 20 * M, ctx), ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: b, winningBid: 20 * M });
  });

  it('charges everyone who needed him when nobody writes a number, like any lot without a bid', () => {
    const { ctx, state: start } = silentTable(6);
    const state = applyClockExpiry(toSilent(start, ctx), ctx);
    expect(state.currentLot!.resolution).toBe('unsold');
    expect(state.currentLot!.penalties.map((penalty) => penalty.amount)).toEqual(state.currentLot!.eligibleSeatIds.map(() => 3 * M));
  });

  it('at a friendly table does not wait for a manager who has left, and his number leaves with him', () => {
    // Nobody plays an empty seat on among friends.
    const lobby = (state: Auction2MatchState): Auction2MatchState => ({ ...state, origin: 'lobby' });
    const { ctx, state: start } = silentTable(7);
    let state = lobby(toSilent(start, ctx));
    const [a, b, ...rest] = state.currentLot!.eligibleSeatIds;
    state = applyBid(applyBid(state, a, 40 * M, ctx), b, 12 * M, ctx);
    for (const seatId of rest) state = applyForfeit(state, seatId, ctx);
    if (state.phase === 'bidding') state = applyClockExpiry(state, ctx);
    expect(state.currentLot).toMatchObject({ winnerSeatId: a, winningBid: 40 * M });
    let again = lobby(toSilent(silentTable(7).state, silentTable(7).ctx));
    const seats = again.currentLot!.eligibleSeatIds;
    again = applyForfeit(applyBid(applyBid(again, seats[0], 40 * M, ctx), seats[1], 12 * M, ctx), seats[0], ctx);
    if (again.phase === 'bidding') again = applyClockExpiry(again, ctx);
    expect(again.currentLot).toMatchObject({ winnerSeatId: seats[1], winningBid: 12 * M });
  });

  it('elsewhere a bot takes the seat: the number written stands, and one still to come is the bot\'s, even for a manager who was away', () => {
    const { ctx, state: start } = silentTable(7);
    let state = toSilent(start, ctx);
    const [a, b, ...rest] = state.currentLot!.eligibleSeatIds;
    state = applyForfeit(applyBid(state, a, 120 * M, ctx), a, ctx);
    state = { ...state, seats: state.seats.map((seat) => (seat.seatId === b ? { ...seat, awaySince: ctx.now().toISOString() } : seat)) };
    state = applyForfeit(state, b, ctx);
    expect(state.phase).toBe('bidding');
    expect(state.seats.find((seat) => seat.seatId === b)!.awaySince).toBeUndefined();
    const decision = decideAuction2Bot(state, b);
    expect(decision.action).not.toBe('wait');
    state = decision.action === 'bid' ? applyBid(state, b, decision.amount, ctx) : applyOut(state, b, ctx);
    for (const seatId of rest) state = applyOut(state, seatId, ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winnerSeatId: a, winningBid: 120 * M });
  });

  it('has every bot write once, after the announcement, inside its money and not all the same', () => {
    const numbers = new Set<number>();
    for (let n = 0; n < 40; n++) {
      const { ctx, state: start } = silentTable(n, 1);
      const state = toSilent(start, ctx);
      const lot = state.currentLot!;
      for (const seat of state.seats.filter((entry) => entry.isBot && lot.eligibleSeatIds.includes(entry.seatId))) {
        const decision = decideAuction2Bot(state, seat.seatId);
        if (decision.action === 'wait') throw new Error('a bot must write something');
        expect(decision.delayMs).toBeGreaterThan(AUCTION2_SILENT.introMs);
        expect(decision.delayMs).toBeLessThan(AUCTION2_SILENT.introMs + AUCTION2_SILENT.writeMs - 1_000);
        if (decision.action === 'bid') { expect(decision.amount).toBeLessThanOrEqual(maxBidFor(seat)); numbers.add(decision.amount); }
        const written = decision.action === 'bid' ? applyBid(state, seat.seatId, decision.amount, ctx) : applyOut(state, seat.seatId, ctx);
        if (written.phase === 'bidding') expect(decideAuction2Bot(written, seat.seatId)).toEqual({ action: 'wait' });
      }
    }
    expect(numbers.size).toBeGreaterThan(8);
  });
});

describe('auction 2.0 pace: an absent manager, and the room', () => {
  it('marks a seat away and back, once each, and never a bot or a seat that has quit', () => {
    const { ctx } = world();
    const state = openNextLotOrFinish(table(ctx, 2), pool(12), ctx);
    const [a] = state.seats.map((seat) => seat.seatId);
    const bot = state.seats.find((seat) => seat.isBot)!.seatId;
    const away = applyAway(state, a, true, ctx);
    expect(away.seats[0].awaySince).toBeTruthy();
    expect(applyAway(away, a, true, ctx)).toBe(away);
    expect(toPublicAuction2MatchState(away).seats[0]).toMatchObject({ away: true });
    const back = applyAway(away, a, false, ctx);
    expect(back.seats[0].awaySince).toBeUndefined();
    expect(toPublicAuction2MatchState(back).seats[0].away).toBeUndefined();
    expect(applyAway(state, bot, true, ctx)).toBe(state);
  });

  it('judges a sale against the going rate, and has a bot react only when there is something to react to', () => {
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const lot = state.currentLot!;
    const [me, rival] = lot.eligibleSeatIds;
    state = applyBid(state, me, 3 * M, ctx);
    for (const seatId of lot.eligibleSeatIds.filter((id) => id !== me)) state = applyOut(state, seatId, ctx);
    expect(state.currentLot!.resolution).toBe('sold');
    // An ordinary player at the minimum price: nobody says a word, at any table.
    // (Ratings as they are in a pack of full strength.)
    const plain = { ...state, packLevel: undefined, currentLot: { ...state.currentLot!, footballer: { ...state.currentLot!.footballer, rating: 80 } } };
    for (const seat of plain.seats) expect(botReaction(plain, seat)).toBeNull();
    // Somebody paid far over the odds: across many tables some bots say so, most stay quiet, and never the buyer.
    let said = 0;
    for (let n = 0; n < 200; n++) {
      const over = { ...plain, matchId: `m-${n}`, currentLot: { ...plain.currentLot!, winningBid: 60 * M } };
      const reaction = botReaction(over, over.seats.find((seat) => seat.seatId === rival)!);
      if (reaction) {
        said++;
        // (The words are for a ranked table.)
        expect(['shock', 'laugh']).toContain(reaction.kind);
        expect(reaction.delayMs).toBeGreaterThanOrEqual(500);
        expect(reaction.delayMs).toBeLessThanOrEqual(1_800);
      }
      expect(botReaction(over, over.seats.find((seat) => seat.seatId === me)!)).toBeNull();
    }
    expect(said).toBeGreaterThan(10);
    expect(said).toBeLessThan(120);
  });

  it('has a computer seat with Toxic Cards use them where they fit, and only those it has', () => {
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const lot = state.currentLot!;
    const [me, rival] = lot.eligibleSeatIds;
    state = applyBid(state, me, 3 * M, ctx);
    for (const seatId of lot.eligibleSeatIds.filter((id) => id !== me)) state = applyOut(state, seatId, ctx);
    const kinds = (price: number, rating: number, emotes: Emote[]) => {
      const said = new Set<string>();
      for (let n = 0; n < 300; n++) {
        const now = { ...state, rated: true as const, matchId: `t-${n}`, packLevel: undefined, currentLot: { ...state.currentLot!, winningBid: price, footballer: { ...state.currentLot!.footballer, rating } } };
        const reaction = botReaction(now, now.seats.find((seat) => seat.seatId === rival)!, 99, emotes);
        if (reaction) said.add(reaction.kind);
      }
      return said;
    };
    expect([...kinds(60 * M, 80, [...EMOTES])]).toEqual(expect.arrayContaining(['robbed', 'clown', 'violin', 'finished']));
    expect(kinds(60 * M, 80, [])).toContain('overpaid');
    expect(kinds(60 * M, 80, ['yawn'])).not.toContain('robbed');
    const bargain = kinds(3 * M, 96, [...EMOTES]);
    expect(bargain).toContain('nobody_wanted');
    expect(bargain).not.toContain('robbed');
    expect(bargain).not.toContain('overpaid');
  });

  it('answers a toxic emote from one computer seat that has some, never from the sender or a seat without', () => {
    const { ctx } = world();
    const state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const bots = state.seats.filter((seat) => seat.isBot);
    const has = (id: string) => (seat: { seatId: string }) => (seat.seatId === id ? EMOTES : []);
    expect(botAnswer(state, 'somebody', has(bots[0].seatId), () => 0.1)).toMatchObject({ seat: { seatId: bots[0].seatId } });
    expect(botAnswer(state, bots[0].seatId, has(bots[0].seatId), () => 0.1)).toBeNull();
    expect(botAnswer(state, 'somebody', () => [], () => 0.1)).toBeNull();
    expect(botAnswer(state, 'somebody', () => EMOTES, () => 0.9)).toBeNull();
  });

  it('has a computer seat boast about a player it won, and only with emotes of its own', () => {
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const lot = state.currentLot!;
    const bot = state.seats.find((seat) => seat.isBot && lot.eligibleSeatIds.includes(seat.seatId))!.seatId;
    state = applyBid(state, bot, 3 * M, ctx);
    for (const seatId of lot.eligibleSeatIds.filter((id) => id !== bot)) state = applyOut(state, seatId, ctx);
    const said = (rated: boolean, emotes: readonly Emote[], quietFor = 99) => Array.from({ length: 200 }, (_, n) => {
      const now = { ...state, ...(rated ? { rated: true as const } : {}), matchId: `w-${n}` };
      return botReaction(now, now.seats.find((seat) => seat.seatId === bot)!, quietFor, emotes)?.kind;
    }).filter(Boolean);
    const words = said(true, EMOTES);
    expect(words).toContain('too_broke');
    expect(words.length).toBeGreaterThan(90);
    expect(words.length).toBeLessThan(150);
    expect(said(true, [])).toHaveLength(0);
    expect(said(false, EMOTES)).toHaveLength(0);
    // Not after every hammer.
    expect(said(true, EMOTES, 1)).toHaveLength(0);
  });

  it('says nothing about a league result before everybody has seen it', () => {
    const { ctx } = world();
    const state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const startedAt = Date.parse('2026-12-28T10:00:00.000Z');
    const fixtures = [1, 2, 3].map((matchday) => ({ matchday, homeSeatId: 'a', awaySeatId: 'b', homeGoals: 1, awayGoals: 0 }));
    const league = (tournamentRevisions: number, semis?: { penalties?: object }[]) => ({ ...state, phase: 'tournament', timeline: AUCTION2_TOURNAMENT_TIMELINE, tournamentStartedAt: new Date(startedAt).toISOString(), tournamentRevisions, tournament: { league: fixtures, semis, final: {} } }) as unknown as Auction2MatchState;
    const seen = (league: Auction2MatchState, matchday: number | null, nowMs?: number) => leagueSeen(league, matchday, nextChangeMatchday(league), nowMs);
    // Until the talk after matchday 1 has closed, matchday 2 is only a forecast.
    expect(seen(league(0), 1)).toBe(true);
    expect(seen(league(0), 2)).toBe(false);
    expect(seen(league(1), 2)).toBe(true);
    // The final: once it has started, and not while a semi-final is still on penalties.
    const plain = startedAt + finalStartsMs(league(3), false);
    expect(seen(league(2), null, plain + 1)).toBe(false);
    expect(seen(league(3), null, plain - 1)).toBe(false);
    expect(seen(league(3), null, plain + 1)).toBe(true);
    const semis = startedAt + finalStartsMs(league(3, [{}]), false);
    expect(seen(league(3, [{}]), null, semis + 1)).toBe(true);
    expect(seen(league(3, [{ penalties: {} }]), null, semis + 1)).toBe(false);
  });

  it('has the winner of a league match speak, first of all to a person, and a finalist in the final', () => {
    const { ctx } = world();
    const state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const person = state.seats.find((seat) => !seat.isBot)!.seatId;
    const [a, b, c] = state.seats.filter((seat) => seat.isBot).map((seat) => seat.seatId);
    const match = (homeSeatId: string, awaySeatId: string, homeGoals: number, awayGoals: number, matchday: number) => ({ homeSeatId, awaySeatId, homeGoals, awayGoals, matchday });
    const league = { ...state, tournament: { league: [match(a, b, 2, 0, 1), match(person, c, 0, 1, 1), match(person, a, 3, 0, 2), match(b, c, 1, 1, 2)], final: match(person, b, 0, 0, 0) } } as unknown as Auction2MatchState;
    const all = () => EMOTES;
    expect(botLeagueEmote(league, 1, all, () => 0.1)).toMatchObject({ seat: { seatId: c }, kind: 'no_defence' });
    expect(botLeagueEmote(league, 2, all, () => 0.1)).toBeNull();
    expect(botLeagueEmote(league, null, all, () => 0.1)).toMatchObject({ seat: { seatId: b }, kind: 'wake_keeper' });
    expect(botLeagueEmote(league, 1, () => [], () => 0.1)).toBeNull();
    expect(botLeagueEmote(league, 1, all, () => 0.9)).toBeNull();
  });
});
