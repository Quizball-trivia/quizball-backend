import { describe, expect, it } from 'vitest';
import { AUCTION2_FORMATION } from '../../src/modules/auction/auction.constants.js';
import { createEmptyTeam } from '../../src/modules/auction/auction-rules.js';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import { AUCTION2_BID_CLOCK_MS, AUCTION2_STARTING_BUDGET, auction2FormatOf, auction2TransferMatchday } from '../../src/modules/auction/v2/auction2.constants.js';
import { createAuction2Match } from '../../src/modules/auction/v2/auction2.engine.js';
import { auction2FriendlyOptionsSchema, auction2FriendlyTableOf } from '../../src/modules/auction/v2/auction2.friendly.js';
import { AUCTION2_DECK_SIZE, AUCTION2_PACK_MINIMUM, buildMatchDeck, packSeatLimit } from '../../src/modules/auction/v2/auction2.packs.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import { playTournament, rankTournament } from '../../src/modules/auction/v2/auction2.tournament.js';
import type { Auction2CardPool } from '../../src/modules/auction/v2/auction2.types.js';

const POSITIONS = ['GK', 'DEF', 'MID', 'FWD'] as const satisfies readonly PositionGroup[];

function pool(times: number): Auction2CardPool {
  return Object.fromEntries(POSITIONS.map((position) => [position, Array.from({ length: AUCTION2_PACK_MINIMUM[position] * times }, (_, index): AuctionFootballer => ({
    id: `${position}-${index}`, name: `${position} ${index}`, positionGroup: position, trueValue: 0, rating: 70 + (index % 26), startingPrice: 0,
  }))]));
}

function squad(seatId: string, rating: number): AuctionPlayer {
  const team = createEmptyTeam(AUCTION2_FORMATION);
  for (const position of POSITIONS) {
    team.slots[position] = Array.from({ length: team.formation.required[position] }, (_, index): AuctionFootballer => ({
      id: `${seatId}-${position}-${index}`, name: `${seatId} ${position} ${index}`, positionGroup: position, trueValue: 0, rating, startingPrice: 0,
    }));
  }
  return { seatId, userId: seatId, displayName: seatId, isBot: false, budget: 0, team, isEliminated: false };
}

const humans = (count: number) => Array.from({ length: count }, (_, index) => ({ userId: `user-${index + 1}`, displayName: `Manager ${index + 1}` }));

describe('auction 2.0 friendly tables', () => {
  it('seats exactly the people in the room: no bots, 2 to 10', () => {
    for (const count of [2, 3, 7, 10]) {
      const state = createAuction2Match({ matchId: `m-${count}`, humans: humans(count), seatCount: count });
      expect(state.seats).toHaveLength(count);
      expect(state.seats.every((seat) => !seat.isBot)).toBe(true);
    }
    expect(() => createAuction2Match({ matchId: 'm', humans: humans(5), seatCount: 4 })).toThrow();
    expect(() => createAuction2Match({ matchId: 'm', humans: humans(1), seatCount: 1 })).toThrow();
    // Ranked is unchanged: four seats, bots fill the rest.
    const ranked = createAuction2Match({ matchId: 'm-ranked', humans: humans(1) });
    expect(ranked.seats).toHaveLength(4);
    expect(ranked.seats.filter((seat) => seat.isBot)).toHaveLength(3);
    expect(ranked.bidClockMs).toBeUndefined();
  });

  it("plays on the host's budget and clock, and tells the clients", () => {
    const state = createAuction2Match({ matchId: 'm', humans: humans(3), seatCount: 3, startingBudget: 500_000_000, bidClockMs: 15_000 });
    expect(state.seats.every((seat) => seat.budget === 500_000_000 && seat.startingBudget === 500_000_000)).toBe(true);
    expect(toPublicAuction2MatchState(state).rules.bidClockMs).toBe(15_000);
    expect(toPublicAuction2MatchState(createAuction2Match({ matchId: 'n', humans: humans(2) })).rules.bidClockMs).toBe(AUCTION2_BID_CLOCK_MS);
  });

  it('reads the room options, and plays the defaults for anything absent or broken', () => {
    expect(auction2FriendlyTableOf(null)).toEqual({ packSlug: null, startingBudget: AUCTION2_STARTING_BUDGET, bidClockMs: AUCTION2_BID_CLOCK_MS, managers: true, silentAuction: false, format: {} });
    expect(auction2FriendlyTableOf({ pack: 'la-liga', budget: 150, clock: 20, managers: false, silent: true, rounds: 1, knockout: 'semis' }))
      .toEqual({ packSlug: 'la-liga', startingBudget: 150_000_000, bidClockMs: 20_000, managers: false, silentAuction: true, format: { rounds: 1, semis: true } });
    expect(auction2FriendlyTableOf({ knockout: 'final' }).format).toEqual({ semis: false });
    expect(auction2FriendlyOptionsSchema.safeParse({ rounds: 3 }).success).toBe(false);
    expect(auction2FriendlyOptionsSchema.safeParse({ knockout: 'quarters' }).success).toBe(false);
    expect(auction2FriendlyTableOf({ budget: 1 })).toEqual(auction2FriendlyTableOf(null));
    expect(auction2FriendlyOptionsSchema.safeParse({ budget: 123 }).success).toBe(false);
    expect(auction2FriendlyOptionsSchema.safeParse({ clock: 3 }).success).toBe(false);
    expect(auction2FriendlyOptionsSchema.safeParse({ pack: 'Bad Slug' }).success).toBe(false);
    expect(auction2FriendlyOptionsSchema.safeParse({ other: true }).success).toBe(false);
  });

  it('plays the host\'s format: rounds and semi-finals, the defaults for what is not chosen, and never semis below four', () => {
    const table = (count: number) => Array.from({ length: count }, (_, index) => squad(`seat-${index + 1}`, 70 + index));
    const play = (count: number, format?: { rounds?: 1 | 2; semis?: boolean }) => playTournament(table(count), 'fmt', [], 'fmt', { computeOdds: false, computeStory: false, format });
    const days = (t: ReturnType<typeof play>) => new Set(t.league.map((fixture) => fixture.matchday)).size;
    // Defaults: four plays home and away then the final (the ranked game); six adds semi-finals; eight plays once.
    expect([days(play(4)), Boolean(play(4).semis)]).toEqual([6, false]);
    expect([days(play(6)), Boolean(play(6).semis)]).toEqual([10, true]);
    expect([days(play(8)), Boolean(play(8).semis)]).toEqual([7, false]);
    // Chosen: four with one round and semi-finals; six with one round and straight to the final; eight home and away.
    expect([days(play(4, { rounds: 1, semis: true })), play(4, { rounds: 1, semis: true }).semis?.length]).toEqual([3, 2]);
    expect([days(play(6, { rounds: 1, semis: false })), Boolean(play(6, { rounds: 1, semis: false }).semis)]).toEqual([5, false]);
    expect(days(play(8, { rounds: 2 }))).toBe(14);
    expect(play(3, { semis: true }).semis).toBeUndefined();
    expect(auction2FormatOf(6, { rounds: 1 })).toEqual({ rounds: 1, semis: true });
    expect(auction2TransferMatchday(6, 1)).toBeNull();
    expect(auction2TransferMatchday(8, 2)).toBe(7);
  });

  it('deals a bigger table a deck in proportion, and the ranked table the deck it always had', () => {
    const cards = pool(3);
    const ranked = buildMatchDeck(cards, 'match-1');
    expect(buildMatchDeck(cards, 'match-1', 4)).toEqual(ranked);
    const ten = buildMatchDeck(cards, 'match-1', 10);
    for (const position of POSITIONS) {
      expect(ranked[position]).toHaveLength(AUCTION2_DECK_SIZE[position]);
      expect(ten[position]).toHaveLength(Math.min(Math.ceil(AUCTION2_DECK_SIZE[position] * 2.5), cards[position]!.length));
    }
  });

  it('knows how many managers a pack can seat', () => {
    expect(packSeatLimit(pool(1))).toBe(4);
    expect(packSeatLimit(pool(2))).toBe(8);
    expect(packSeatLimit(pool(5))).toBe(10);
    expect(packSeatLimit({ ...pool(3), GK: pool(1).GK })).toBe(4);
    expect(packSeatLimit({})).toBe(0);
  });

  it('plays everyone twice at a table of up to six, and once at a bigger one', () => {
    const table = (count: number) => Array.from({ length: count }, (_, index) => squad(`seat-${index + 1}`, 70 + index));
    const matchdays = (count: number) => new Set(playTournament(table(count), 'seed', [], 'seed', { computeOdds: false, computeStory: false }).league.map((fixture) => fixture.matchday)).size;
    expect(matchdays(2)).toBe(2);
    expect(matchdays(4)).toBe(6);
    expect(matchdays(5)).toBe(10);
    expect(matchdays(6)).toBe(10);
    expect(matchdays(7)).toBe(7);
    expect(matchdays(10)).toBe(9);

    const seats = table(7);
    const tournament = playTournament(seats, 'seed');
    // Seven squads, each meeting the six others once.
    expect(tournament.league).toHaveLength(21);
    for (const row of tournament.table) expect(row.played).toBe(6);
    const ranking = rankTournament(seats, tournament);
    expect(ranking.map((entry) => entry.rank)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(ranking[0].seatId).toBe(tournament.championSeatId);
  });
});
