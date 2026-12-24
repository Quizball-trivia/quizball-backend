import { describe, expect, it } from 'vitest';
import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import type { AuctionEngineContext } from '../../src/modules/auction/auction-context.js';
import {
  AUCTION2_LOT_RESULT_MS,
  AUCTION2_TIMELINE_LEGACY,
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindowMs,
  auction2StageStartMs,
  auction2TimelineOf,
  auction2TournamentDurationMs,
} from '../../src/modules/auction/v2/auction2.constants.js';
import {
  applyAway,
  applyBid,
  applyClockExpiry,
  applyGuess,
  applyOut,
  applySkip,
  applySkipVote,
  beginTournament,
  changeWindowOpen,
  createAuction2Match,
  markLeftReplay,
  nobodyWatching,
  openNextLotOrFinish,
  playOutTournament,
  skipDueAt,
  skippableStage,
} from '../../src/modules/auction/v2/auction2.engine.js';
import { botReaction, saleVerdict } from '../../src/modules/auction/v2/auction2.bot.js';
import { auction2PriceBands, cardKeyOf, isOfferedBand, priceInBand } from '../../src/modules/auction/v2/auction2.rules.js';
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
    expect(AUCTION2_LOT_RESULT_MS).toEqual({ sold: 2_000, assigned: 2_000, unsold: 1_800 });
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
  it('shows the next lots of the line as they then come, and how many players each line has left', () => {
    const { ctx } = world();
    const cards = pool(12);
    let state = openNextLotOrFinish(table(ctx), cards, ctx);
    // Four goalkeepers to buy: after the one on the block, three more.
    expect(state.market!.left).toEqual({ GK: 11, DEF: 12, MID: 12, FWD: 12 });
    expect(state.market!.nextUp).toHaveLength(3);
    expect(state.market!.nextLine).toBe('DEF');
    const promised = state.market!.nextUp.map((entry) => entry.name);
    const came: string[] = [];
    for (let lots = 0; lots < 3; lots++) {
      state = applyClockExpiry(applyBid(state, state.currentLot!.eligibleSeatIds[0], 3 * M, ctx), ctx);
      state = openNextLotOrFinish(state, cards, ctx);
      came.push(state.currentLot!.footballer.name);
    }
    expect(came).toEqual(promised);
    // The last goalkeeper went to the one manager without (given at once): the line is done, defenders are on.
    expect(state.currentLot!.positionGroup).toBe('GK');
    expect(state.market!.nextUp).toEqual([]);
    // A rating is never part of it.
    expect(JSON.stringify(toPublicAuction2MatchState(openNextLotOrFinish(table(world().ctx), cards, world().ctx)).market)).not.toContain('rating');
  });

  it('keeps the promised order when a lot goes unsold, and offers no card twice', () => {
    const { ctx } = world();
    const cards = pool(12);
    let state = openNextLotOrFinish(table(ctx), cards, ctx);
    const first = cardKeyOf(state.currentLot!.footballer);
    const promised = state.market!.nextUp.map((entry) => entry.name);
    // Nobody bids: he goes, and the next one promised comes up.
    state = openNextLotOrFinish(applyClockExpiry(state, ctx), cards, ctx);
    expect(state.currentLot!.footballer.name).toBe(promised[0]);
    expect(state.usedCardIds).toContain(first);
    expect(state.market!.nextUp.map((entry) => entry.name).slice(0, 2)).toEqual(promised.slice(1));
  });
});

describe('auction 2.0 pace: guess the price', () => {
  it('offers bands built from the standing bid alone, each wider than the last', () => {
    expect(auction2PriceBands(0)).toEqual([{ min: 0, max: 10 * M }, { min: 10 * M, max: 25 * M }, { min: 25 * M, max: 45 * M }, { min: 45 * M, max: null }]);
    expect(auction2PriceBands(40 * M)).toEqual([{ min: 40 * M, max: 50 * M }, { min: 50 * M, max: 65 * M }, { min: 65 * M, max: 85 * M }, { min: 85 * M, max: null }]);
    expect(auction2PriceBands(12 * M)[0]).toEqual({ min: 12 * M, max: 17 * M });
    expect(priceInBand(10 * M, { min: 0, max: 10 * M })).toBe(false);
    expect(priceInBand(10 * M, { min: 10 * M, max: 25 * M })).toBe(true);
    expect(priceInBand(200 * M, { min: 45 * M, max: null })).toBe(true);
  });

  it('takes one guess from a manager who cannot bid, keeps it from the table, and pays a scout point when it holds', () => {
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx), pool(12), ctx);
    const [a, b, c, d] = state.seats.map((seat) => seat.seatId);
    // A manager still in the lot does not guess.
    expect(() => applyGuess(state, c, { min: 0, max: 10 * M }, ctx)).toThrow(/can still bid/);
    state = applyOut(applyOut(state, c, ctx), d, ctx);
    state = applyGuess(state, c, { min: 10 * M, max: 25 * M }, ctx);
    state = applyGuess(state, d, { min: 0, max: 10 * M }, ctx);
    expect(() => applyGuess(state, c, { min: 0, max: 10 * M }, ctx)).toThrow(/Already guessed/);
    // Not a band that was ever on offer.
    expect(isOfferedBand(state.currentLot!, { min: 0, max: null })).toBe(false);
    // Nothing of it on the wire while the lot is open.
    expect(JSON.stringify(toPublicAuction2MatchState(state))).not.toContain('guesses');
    state = applyBid(state, a, 12 * M, ctx);
    state = applyOut(state, b, ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'sold', winningBid: 12 * M, scoutHits: [c] });
    expect(state.scout).toEqual({ [c]: 1 });
    const shown = toPublicAuction2MatchState(state);
    expect(shown.scout).toEqual({ [c]: 1 });
    expect(shown.currentLot!.scoutHits).toEqual([c]);
  });

  it('pays nobody for a player nobody signed', () => {
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx), pool(12), ctx);
    const [a, b, c, d] = state.seats.map((seat) => seat.seatId);
    state = applyGuess(applyOut(state, d, ctx), d, { min: 0, max: 10 * M }, ctx);
    for (const seatId of [a, b, c]) state = applyOut(state, seatId, ctx);
    expect(state.currentLot).toMatchObject({ resolution: 'unsold' });
    expect(state.scout).toBeUndefined();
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
    // The ranked league, start to closing screen: 428 s now, 424 s before.
    expect(auction2TournamentDurationMs(6)).toBe(428_000);
    expect(auction2TournamentDurationMs(6, false, null, false, false, AUCTION2_TIMELINE_LEGACY)).toBe(424_000);
  });

  it('fast forwards the league once every person watching has asked, a moment after the bots go along', () => {
    const { ctx, clock, state, started } = league(2);
    const [a, b] = state.seats.map((seat) => seat.seatId);
    clock.at = started + 30_000;
    expect(skippableStage(state, clock.at)).toBe('league');
    expect(() => applySkipVote(state, a, 'final', ctx)).toThrow();
    let next = applySkipVote(state, a, 'league', ctx);
    expect(skipDueAt(next)).toBeNull();
    // What the table sees: one of four so far, bots included among those who have to.
    expect(toPublicAuction2MatchState(next, clock.at).skip).toEqual({ stage: 'league', seatIds: [a], needed: 4 });
    expect(applySkipVote(next, a, 'league', ctx)).toBe(next);
    next = applySkipVote(next, b, 'league', ctx);
    const dueAt = skipDueAt(next)!;
    // The bots agree within three seconds of the first ask, each at his own moment.
    expect(dueAt).toBeGreaterThan(clock.at);
    expect(dueAt).toBeLessThanOrEqual(clock.at + 2_700);
    expect(toPublicAuction2MatchState(next, dueAt).skip).toMatchObject({ seatIds: expect.arrayContaining(next.seats.map((seat) => seat.seatId)), needed: 4 });

    clock.at = dueAt;
    const skipped = applySkip(next, 'league', ctx);
    expect(skipped.skip).toBeUndefined();
    // Every talk before the last is closed: the league is played, the talk before the final is still to come.
    expect(skipped.tournamentRevisions).toBe(5);
    expect(skipped.tournamentRevised).toBeFalsy();
    const elapsed = clock.at - Date.parse(skipped.tournamentStartedAt!);
    expect(elapsed).toBe(auction2StageStartMs('lastTable', 6));
    // The screens are at the final table, the whole league told; who wins the final is not.
    const shown = toPublicAuction2MatchState(skipped, clock.at).tournament!;
    expect(shown.league.every((fixture) => fixture.events!.length > 0 || fixture.homeGoals + fixture.awayGoals === 0)).toBe(true);
    expect(shown.table.reduce((sum, row) => sum + row.played, 0)).toBe(24);
    expect(shown.final.winnerSeatId).toBeNull();
    // The talk before the final opens after that table, as on any league.
    const talk = auction2ChangeWindowMs(6);
    expect(changeWindowOpen(skipped, Date.parse(skipped.tournamentStartedAt!) + talk.opensMs)).toBe(true);
    expect(skippableStage(skipped, clock.at)).toBe('final');

    // Asked again: the final too, straight to the closing screen.
    const again = applySkip(skipped, 'final', ctx);
    expect(again.tournamentRevised).toBe(true);
    expect(clock.at - Date.parse(again.tournamentStartedAt!)).toBe(auction2TournamentDurationMs(6, Boolean(again.tournament!.final.penalties)));
    expect(skippableStage(again, clock.at)).toBeNull();
  });

  it('lets everyone ready move on from the squads and the market report', () => {
    const { ctx, clock, state, started } = league(1);
    clock.at = started + 4_000;
    const voted = applySkipVote(state, state.seats[0].seatId, 'intro', ctx);
    clock.at = skipDueAt(voted)!;
    const moved = applySkip(voted, 'intro', ctx);
    expect(clock.at - Date.parse(moved.tournamentStartedAt!)).toBe(AUCTION2_TOURNAMENT_TIMELINE.introMs);
    expect(moved.tournamentRevisions ?? 0).toBe(0);
    // Too late for it: nothing moves.
    clock.at += 60_000;
    expect(applySkip(voted, 'intro', ctx).tournamentStartedAt).toBe(state.tournamentStartedAt);
  });

  it('does not wait for a manager who has left the replay or lost his connection', () => {
    const { ctx, clock, state, started } = league(2);
    const [a, b] = state.seats.map((seat) => seat.seatId);
    clock.at = started + 30_000;
    const voted = applySkipVote(state, a, 'league', ctx);
    expect(skipDueAt(voted)).toBeNull();
    expect(skipDueAt(applyAway(voted, b, true, ctx))).not.toBeNull();
    expect(toPublicAuction2MatchState(applyAway(voted, b, true, ctx), clock.at).skip!.needed).toBe(3);
    const left = markLeftReplay(voted, b, ctx);
    expect(skipDueAt(left)).not.toBeNull();
    expect(toPublicAuction2MatchState(left, clock.at).seats.find((seat) => seat.seatId === b)).toMatchObject({ left: true, forfeited: false });
    expect(nobodyWatching(left)).toBe(false);
    expect(nobodyWatching(markLeftReplay(left, a, ctx))).toBe(true);
  });

  it('settles a league nobody is watching at once, with the places the replay would have ended on', () => {
    const { ctx, state } = league(1);
    const settled = playOutTournament(markLeftReplay(state, state.seats[0].seatId, ctx), ctx);
    expect(settled.phase).toBe('finished');
    expect(settled.tournamentRevised).toBe(true);
    expect(settled.rankings!.map((row) => row.rank).sort()).toEqual([1, 2, 3, 4]);
    expect(settled.rankings!.find((row) => row.seatId === state.seats[0].seatId)!.forfeited).toBe(false);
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
    expect(saleVerdict(81, 3 * M)).toBe('fair');
    expect(saleVerdict(91, 20 * M)).toBe('steal');
    expect(saleVerdict(91, 55 * M)).toBe('fair');
    expect(saleVerdict(84, 40 * M)).toBe('overpaid');
    const { ctx } = world();
    let state = openNextLotOrFinish(table(ctx, 1), pool(12), ctx);
    const lot = state.currentLot!;
    const [me, rival] = lot.eligibleSeatIds;
    state = applyBid(state, me, 3 * M, ctx);
    for (const seatId of lot.eligibleSeatIds.filter((id) => id !== me)) state = applyOut(state, seatId, ctx);
    expect(state.currentLot!.resolution).toBe('sold');
    // An ordinary player at the minimum price: nobody says a word, at any table.
    const plain = { ...state, currentLot: { ...state.currentLot!, footballer: { ...state.currentLot!.footballer, rating: 80 } } };
    for (const seat of plain.seats) expect(botReaction(plain, seat)).toBeNull();
    // Somebody paid far over the odds: across many tables some bots say so, most stay quiet, and never the buyer.
    let said = 0;
    for (let n = 0; n < 200; n++) {
      const over = { ...plain, matchId: `m-${n}`, currentLot: { ...plain.currentLot!, winningBid: 60 * M } };
      const reaction = botReaction(over, over.seats.find((seat) => seat.seatId === rival)!);
      if (reaction) {
        said++;
        expect(['overpaid', 'laugh']).toContain(reaction.kind);
        expect(reaction.delayMs).toBeGreaterThanOrEqual(450);
        expect(reaction.delayMs).toBeLessThanOrEqual(1_550);
      }
      expect(botReaction(over, over.seats.find((seat) => seat.seatId === me)!)).toBeNull();
    }
    expect(said).toBeGreaterThan(10);
    expect(said).toBeLessThan(120);
  });
});
