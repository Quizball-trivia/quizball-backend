import { describe, expect, it } from 'vitest';
import { AUCTION2_FORMATION } from '../../src/modules/auction/auction.constants.js';
import { createEmptyTeam } from '../../src/modules/auction/auction-rules.js';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import {
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindowMs,
  auction2TournamentDurationMs,
  auction2TransferMatchday,
} from '../../src/modules/auction/v2/auction2.constants.js';
import { reviseTournament } from '../../src/modules/auction/v2/auction2.engine.js';
import { fieldLineup } from '../../src/modules/auction/v2/auction2.positions.js';
import type { Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

const POSITION_ORDER: PositionGroup[] = ['GK', 'DEF', 'MID', 'FWD'];
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import { playTournament, teamStrengthOf, titleChanceRuns } from '../../src/modules/auction/v2/auction2.tournament.js';
import { prepareTransferWindow } from '../../src/realtime/services/auction2-transfer-market.js';
import { ownChoices } from '../../src/realtime/services/auction2-realtime.service.js';
import {
  botTransferChoice,
  chooseTransfer,
  closeTransferWindow,
  dealTransferOffers,
  openTransferWindow,
  transferFee,
  transferWindowOpen,
  type TransferMarket,
} from '../../src/modules/auction/v2/auction2.transfers.js';
import type { Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';
import type { ClubSeason, DraftPlayer, Pos } from '../../src/modules/draft/draft.rules.js';

const M = 1_000_000;
const STARTED = Date.parse('2026-12-20T10:00:00.000Z');

function squad(seatId: string, rating: number, budget: number, overrides: Partial<AuctionPlayer> = {}): AuctionPlayer {
  const team = createEmptyTeam(AUCTION2_FORMATION);
  for (const position of ['GK', 'DEF', 'MID', 'FWD'] as PositionGroup[]) {
    team.slots[position] = Array.from({ length: team.formation.required[position] }, (_, index): AuctionFootballer => ({
      id: `${seatId}-${position}-${index}`,
      name: `${seatId} ${position} ${index}`,
      positionGroup: position,
      trueValue: 0,
      rating: rating - index,
      startingPrice: 0,
    }));
  }
  return { seatId, userId: seatId, displayName: seatId, isBot: false, budget, team, isEliminated: false, ...overrides };
}

function league(seats: AuctionPlayer[]): Auction2MatchState {
  return {
    matchId: 'match-tw',
    version: 1,
    origin: 'lobby',
    phase: 'tournament',
    // A league started today: it runs on today's timetable (one without is read on the old one).
    timeline: AUCTION2_TOURNAMENT_TIMELINE,
    formation: AUCTION2_FORMATION.name,
    seats,
    currentLot: null,
    completedLots: [],
    usedCardIds: [],
    unsoldCardIds: [],
    consecutiveUnsold: 0,
    tournament: playTournament(seats, 'match-tw'),
    tournamentStartedAt: new Date(STARTED).toISOString(),
    tournamentRevisions: 0,
    rankings: null,
    createdAt: new Date(STARTED).toISOString(),
    updatedAt: new Date(STARTED).toISOString(),
  } as Auction2MatchState;
}

// Invented players only.
const player = (id: string, name: string, pos: Pos, rating: number, alt?: Pos[]): DraftPlayer => ({
  id, name, pos, alt, rating, apps: 20, goals: 3, assists: 1, cleanSheets: 0, minutesShare: 0.6,
} as DraftPlayer);

const CLUB: ClubSeason = {
  id: 'club-lumen-2004', clubId: 'club-lumen', club: 'Lumen Athletic', season: '2004/05', leagueId: 'lg', legend: false, finish: 2,
  players: [
    player('p-star', 'Tarin Velloso', 'FWD', 91),
    player('p-mid', 'Okon Brask', 'MID', 84, ['FWD']),
    player('p-back', 'Emir Kosel', 'DEF', 78),
    player('p-keeper', 'Dago Ravin', 'GK', 75),
    player('p-taken', 'seat-2 FWD 0', 'FWD', 88),
  ],
};
/** The same squad under club `n` (other people: ids and names of their own); club 0 is CLUB itself. */
const clubNumber = (n: number): ClubSeason => (n === 0 ? CLUB : {
  ...CLUB, id: `club-${n}-2004`, clubId: `club-${n}`, club: `Club ${n}`,
  players: CLUB.players.map((entry) => ({ ...entry, id: `${entry.id}-${n}`, name: `${entry.name} ${n}` })),
});
/** Like the Draft's spin: the next club nobody at the table has spun yet (by club). */
const market: TransferMarket = {
  leagues: [{ id: 'lg' }],
  spin: (_league, _era, _seed, used) => {
    for (let n = 0; ; n++) if (!used.includes(clubNumber(n).clubId)) return clubNumber(n);
  },
};

/** A table that has reached the January window, with spins dealt. */
function atWindow(seats = [squad('seat-1', 80, 40 * M), squad('seat-2', 80, 5 * M), squad('seat-3', 80, 0), squad('seat-4', 70, 200 * M, { isBot: true })]) {
  const opened = openTransferWindow(league(seats));
  const dealt = dealTransferOffers(opened, market, 'seed-1');
  return { ...dealt, tournamentRevisions: dealt.transferWindow!.matchday - 1 };
}
const windowMs = (matchday: number) => auction2ChangeWindowMs(matchday, matchday);

describe('Auction 2.0 January transfer window', () => {
  it('prices a player from what the auction paid for his rating: whole millions, never under the minimum', () => {
    expect(transferFee(70)).toBe(10 * M);
    expect(transferFee(80)).toBe(16 * M);
    expect(transferFee(85)).toBe(20 * M);
    expect(transferFee(90)).toBe(34 * M);
    expect(transferFee(97)).toBe(71 * M);
    expect(transferFee(50)).toBe(4 * M);
    expect(transferFee(30)).toBe(3 * M);
    for (let rating = 45; rating < 97; rating++) expect(transferFee(rating + 1)).toBeGreaterThanOrEqual(transferFee(rating));
  });

  it('comes between the two rounds of a home-and-away league, and lengthens only that talk', () => {
    expect(auction2TransferMatchday(4)).toBe(3);
    expect(auction2TransferMatchday(3)).toBe(3);
    expect(auction2TransferMatchday(2)).toBe(1);
    expect(auction2TransferMatchday(5)).toBe(5);
    expect(auction2TransferMatchday(6)).toBe(5);
    expect(auction2TransferMatchday(7)).toBeNull();
    const t = AUCTION2_TOURNAMENT_TIMELINE;
    const extra = t.transferMs - t.changeMs;
    expect(windowMs(3).closesMs - windowMs(3).opensMs).toBe(t.transferMs);
    expect(auction2ChangeWindowMs(3, 3).opensMs).toBe(auction2ChangeWindowMs(3).opensMs);
    expect(auction2ChangeWindowMs(4, 3).opensMs).toBe(auction2ChangeWindowMs(4).opensMs + extra);
    expect(auction2TournamentDurationMs(6, false, 3)).toBe(auction2TournamentDurationMs(6) + extra);
    expect(openTransferWindow(league([1, 2, 3, 4, 5, 6, 7].map((n) => squad(`s-${n}`, 80, 0)))).transferWindow).toBeUndefined();
  });

  it('opens only at a friendly table whose host wants it: ranked, the queue and practice play their league without one', () => {
    const four = [squad('a', 80, 0), squad('b', 80, 0), squad('c', 80, 0), squad('d', 80, 0)];
    expect(openTransferWindow({ ...league(four), transfers: true }).transferWindow).toEqual({ matchday: 3 });
    expect(openTransferWindow({ ...league(four), transfers: false }).transferWindow).toBeUndefined();
    // A friendly match from before the host had a say was started with one.
    expect(openTransferWindow(league(four)).transferWindow).toEqual({ matchday: 3 });
    for (const origin of ['queue', 'practice', undefined] as const) {
      expect(openTransferWindow({ ...league(four), origin }).transferWindow).toBeUndefined();
    }
  });

  it('with semi-finals: hides who plays them until the league is over, and who reaches the final until they are played', () => {
    const state = league([1, 2, 3, 4, 5, 6].map((n) => squad(`s-${n}`, 80, 0)));
    expect(state.tournament!.semis).toHaveLength(2);
    // Mid-league: nobody is named in a semi-final or the final.
    const early = toPublicAuction2MatchState({ ...state, tournamentRevisions: 3 }).tournament!;
    expect(early.semis!.every((tie) => tie.homeSeatId === '' && tie.awaySeatId === '' && tie.winnerSeatId === null)).toBe(true);
    expect(early.final.homeSeatId).toBe('');
    // The talk after the last matchday (before the semi-finals): the four are named, their results and the finalists are not.
    const talk = toPublicAuction2MatchState({ ...state, tournamentRevisions: 9 }).tournament!;
    expect(talk.semis!.map((tie) => [tie.homeSeatId, tie.awaySeatId])).toEqual(state.tournament!.semis!.map((tie) => [tie.homeSeatId, tie.awaySeatId]));
    expect(talk.semis!.every((tie) => tie.winnerSeatId === null && tie.events!.length === 0)).toBe(true);
    expect(talk.final.homeSeatId).toBe('');
    // Every talk closed: the whole tournament is told.
    expect(toPublicAuction2MatchState({ ...state, tournamentRevised: true }).tournament!.semis).toEqual(state.tournament!.semis);
    const t = AUCTION2_TOURNAMENT_TIMELINE;
    expect(auction2TournamentDurationMs(10, false, 5, true)).toBe(auction2TournamentDurationMs(10, false, 5) + t.semiMs);
  });

  it('deals each manager still at the table a spin without anyone already in the match, best players first', () => {
    const state = atWindow();
    const offers = state.transferWindow!.offers!;
    expect(Object.keys(offers)).toEqual(['seat-1', 'seat-2', 'seat-3', 'seat-4']);
    const names = offers['seat-1'].players.map((entry) => entry.name);
    expect(names).toEqual(['Tarin Velloso', 'Okon Brask', 'Emir Kosel', 'Dago Ravin']);
    expect(offers['seat-1'].players[1]).toMatchObject({ lines: ['MID', 'FWD'], rating: 84, fee: transferFee(84) });
    // Dealt once.
    expect(dealTransferOffers(state, market, 'other-seed')).toBe(state);
    const quit = dealTransferOffers(openTransferWindow(league([squad('a', 80, 0), squad('b', 80, 0, { forfeited: true })])), market, 's');
    expect(Object.keys(quit.transferWindow!.offers!)).toEqual(['a']);
  });

  it('takes a pick only while the window is open, from the list, for a slot he plays, with money he has', () => {
    const state = atWindow();
    const { opensMs, closesMs } = windowMs(3);
    const inside = STARTED + opensMs + 1000;
    expect(transferWindowOpen(state, STARTED + opensMs - 1)).toBe(false);
    expect(transferWindowOpen(state, inside)).toBe(true);
    expect(transferWindowOpen(state, STARTED + closesMs)).toBe(false);
    expect(() => chooseTransfer(state, 'seat-1', { inId: 'p-mid', outId: 'seat-1-FWD-2' }, STARTED + closesMs)).toThrow(/closed/);
    expect(() => chooseTransfer(state, 'seat-1', { inId: 'p-taken', outId: 'seat-1-FWD-2' }, inside)).toThrow(/not on your list/);
    expect(() => chooseTransfer(state, 'seat-1', { inId: 'p-mid', outId: 'seat-2-FWD-0' }, inside)).toThrow(/not in your squad/);
    expect(() => chooseTransfer(state, 'seat-1', { inId: 'p-keeper', outId: 'seat-1-FWD-2' }, inside)).toThrow(/position/);
    expect(() => chooseTransfer(state, 'seat-2', { inId: 'p-mid-1', outId: 'seat-2-MID-0' }, inside)).toThrow(/money/);
    // A midfielder who also plays up front may take a forward's place; he can change his mind until the window shuts.
    const picked = chooseTransfer(state, 'seat-1', { inId: 'p-star', outId: 'seat-1-FWD-2' }, inside);
    const changed = chooseTransfer(picked, 'seat-1', { inId: 'p-mid', outId: 'seat-1-FWD-2' }, inside);
    expect(changed.transferWindow!.choices!['seat-1']).toEqual({ inId: 'p-mid', outId: 'seat-1-FWD-2' });
    expect(chooseTransfer(changed, 'seat-3', null, inside).transferWindow!.choices!['seat-3']).toBeNull();
    // The table is told nothing about a pick before the window closes.
    expect(JSON.stringify(toPublicAuction2MatchState(changed).transferWindow)).not.toContain('seat-1-FWD-2');
    expect(toPublicAuction2MatchState(changed).tournamentTimeline.transferAfterMatchday).toBe(3);
  });

  it('closes by making the signings: the fee leaves his money, the newcomer takes the slot, a bot picks its best upgrade', () => {
    const state = atWindow();
    const inside = STARTED + windowMs(3).opensMs + 1000;
    const picked = chooseTransfer(state, 'seat-1', { inId: 'p-mid', outId: 'seat-1-FWD-2' }, inside);
    const closed = closeTransferWindow(picked);
    const one = closed.seats[0];
    expect(one.budget).toBe(40 * M - transferFee(84));
    expect(one.team.slots.FWD.map((entry) => entry.name)).toEqual(['seat-1 FWD 0', 'seat-1 FWD 1', 'Okon Brask']);
    expect(one.team.slots.FWD[2]).toMatchObject({ id: 'transfer:p-mid', positionGroup: 'FWD', rating: 84 });
    // The bot (70s, deep pockets) buys the best upgrade it can pay for.
    expect(botTransferChoice(state.seats[3], state.transferWindow!.offers!['seat-4'])).toEqual({ inId: 'p-star-3', outId: 'seat-4-FWD-2' });
    expect(closed.seats[3].budget).toBe(200 * M - transferFee(91));
    expect(closed.transferWindow!.deals!.map((deal) => [deal.seatId, deal.in.name, deal.out.name, deal.fee])).toEqual([
      ['seat-1', 'Okon Brask', 'seat-1 FWD 2', transferFee(84)],
      ['seat-4', 'Tarin Velloso 3', 'seat-4 FWD 2', transferFee(91)],
    ]);
    // Nobody else moved; a closed window does not close twice or take picks.
    expect(closed.seats[1]).toEqual(state.seats[1]);
    expect(closeTransferWindow(closed)).toBe(closed);
    expect(() => chooseTransfer(closed, 'seat-2', null, inside)).toThrow(/closed/);
    expect(toPublicAuction2MatchState(closed).transferWindow!.deals).toHaveLength(2);
  });

  it('puts the newcomer in the saved lineup where the man who made way stood, and counts his fee as paid', () => {
    const state = atWindow();
    const inside = STARTED + windowMs(3).opensMs + 1000;
    const one = state.seats[0];
    const order = POSITION_ORDER.flatMap((line) => one.team.slots[line].map((footballer) => footballer.id));
    const withLineup: Auction2MatchState = { ...state, seats: state.seats.map((seat, index) => (index === 0 ? { ...seat, lineup: { formation: one.team.formation.name, order } } : seat)) };
    const closed = closeTransferWindow(chooseTransfer(withLineup, 'seat-1', { inId: 'p-mid', outId: 'seat-1-FWD-2' }, inside));
    const lineup = closed.seats[0].lineup!;
    expect(lineup.order).not.toContain('seat-1-FWD-2');
    expect(lineup.order[order.indexOf('seat-1-FWD-2')]).toBe('transfer:p-mid');
    // The saved lineup still fields the whole squad, one per slot.
    expect(fieldLineup(closed.seats[0].team, closed.seats[0].team.formation, lineup.order)).not.toBeNull();
    // A seat with no saved lineup keeps none.
    expect(closed.seats[3].lineup).toBeUndefined();
    expect(toPublicAuction2MatchState(closed).seats[0].paid['transfer:p-mid']).toBe(transferFee(84));
  });

  it('never puts the same club on two lists, nor the same person (another season of him, or a man already at the table)', () => {
    const seen: string[][] = [];
    const sameClubTwice: TransferMarket = {
      leagues: [{ id: 'lg' }],
      // The Draft's spin skips the clubs in `used`; record what it was told.
      spin: (_league, _era, _seed, used) => { seen.push([...used]); return market.spin('lg', 'all', '', used); },
    };
    const state = dealTransferOffers(openTransferWindow(league([squad('a', 80, 0), squad('b', 80, 0)])), sameClubTwice, 's');
    expect(seen).toEqual([[], ['club-lumen']]);
    // Another season of the same people (same personId) is not offered to the second manager.
    const otherSeason: ClubSeason = { ...CLUB, id: 'club-lumen-2006', clubId: 'club-other', players: CLUB.players.map((entry) => ({ ...entry, id: `${entry.id}-06`, personId: entry.id })) };
    const people: TransferMarket = { leagues: [{ id: 'lg' }], spin: (_l, _e, _s, used) => (used.length === 0 ? { ...CLUB, players: CLUB.players.map((entry) => ({ ...entry, personId: entry.id })) } : otherSeason) };
    const twice = dealTransferOffers(openTransferWindow(league([squad('a', 80, 0), squad('b', 80, 0)])), people, 's').transferWindow!.offers!;
    expect(twice.a.players.length).toBeGreaterThan(0);
    expect(twice.b.players).toEqual([]);
    expect(state.transferWindow!.offers!.b.players.map((entry) => entry.name)).not.toContain('Tarin Velloso');
  });

  it('is set up when the league starts and never later, and runs no more title chances than a big table cannot afford', () => {
    // A match already past its start (no window) never grows one from a later step.
    const started = { ...league([squad('a', 80, 0), squad('b', 80, 0), squad('c', 80, 0), squad('d', 80, 0)]), tournamentRevisions: 3 };
    const { transferWindow: _none, ...noWindow } = started;
    void _none;
    expect(prepareTransferWindow(noWindow as Auction2MatchState, { createId: () => 'x' } as never).transferWindow).toBeUndefined();
    expect(titleChanceRuns(4)).toBe(400);
    expect(titleChanceRuns(10) * 46).toBeLessThanOrEqual(5_200);
    expect(titleChanceRuns(10)).toBeGreaterThanOrEqual(40);
  });

  it('signs nobody, bots included, when the spins were never dealt before the window closed', () => {
    const seats = [squad('seat-1', 80, 40 * M), squad('seat-2', 70, 200 * M, { isBot: true })];
    const undealt = { ...openTransferWindow(league(seats)), tournamentRevisions: 0 };
    const closed = closeTransferWindow(undealt);
    expect(closed.transferWindow!.deals).toEqual([]);
    expect(closed.seats).toEqual(undealt.seats);
  });

  it('tells a manager his own pick, and nobody else', () => {
    const state = atWindow();
    const inside = STARTED + windowMs(3).opensMs + 1000;
    const picked = chooseTransfer(state, 'seat-1', { inId: 'p-mid', outId: 'seat-1-FWD-2' }, inside);
    expect(ownChoices(picked, picked.seats[0]).transfer).toEqual({ inId: 'p-mid', outId: 'seat-1-FWD-2' });
    expect('transfer' in ownChoices(picked, picked.seats[1])).toBe(false);
    expect(ownChoices(chooseTransfer(picked, 'seat-2', null, inside), picked.seats[1]).transfer).toBeNull();
  });

  it('plays the second round and the final with the new squads, leaving the first round as it was shown', () => {
    const state = atWindow();
    const inside = STARTED + windowMs(3).opensMs + 1000;
    const closed = closeTransferWindow(chooseTransfer(state, 'seat-1', { inId: 'p-star', outId: 'seat-1-FWD-2' }, inside));
    const revised = reviseTournament(closed, { now: () => new Date(STARTED + windowMs(3).closesMs), createId: () => 'r-1' });
    const firstRound = (s: Auction2MatchState) => s.tournament!.league.filter((fixture) => fixture.matchday <= 3);
    expect(firstRound(revised)).toEqual(firstRound(state));
    expect(revised.tournament!.teams.find((team) => team.seatId === 'seat-1')!.att).toBeGreaterThan(teamStrengthOf(state.seats[0]).att);
  });
});
