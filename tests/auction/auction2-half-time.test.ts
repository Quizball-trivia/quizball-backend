import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORMATION_BY_NAME, POSITION_GROUPS } from '../../src/modules/auction/auction.constants.js';
import type { AuctionPlayer, AuctionTactic } from '../../src/modules/auction/auction.types.js';
import {
  AUCTION2_HALF_TIME_MS,
  AUCTION2_TOURNAMENT_TIMELINE,
  auction2ChangeWindowMs,
  auction2ElapsedAt,
  auction2HalfTimeWindowMs,
  auction2TimelineAtSpeed,
  auction2TournamentDurationMs,
} from '../../src/modules/auction/v2/auction2.constants.js';
import {
  applyLeagueSpeed, applyTactic, beginTournament, changeWindowOpen, createAuction2Match, finishAuction2Match, nextChangeMatchday, nextHalfTime, nextTalkMs, reviseTournament,
} from '../../src/modules/auction/v2/auction2.engine.js';
import { AUCTION2_PLAYER_TYPES, AUCTION2_TYPES_OF, isAuction2PlayerType, typeFitsPosition } from '../../src/modules/auction/v2/auction2.player-types.js';
import { slotsOf, type Auction2Position } from '../../src/modules/auction/v2/auction2.positions.js';
import { toPublicAuction2MatchState } from '../../src/modules/auction/v2/auction2.public.js';
import type { Auction2Fixture, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

const STARTED = Date.parse('2026-12-31T12:00:00.000Z');
let ids = 0;
const at = (ms: number) => ({ now: () => new Date(STARTED + ms), createId: (kind: string) => `${kind}-${ids++}` });

function squad(seat: AuctionPlayer, rating: number): AuctionPlayer {
  const formation = FORMATION_BY_NAME['4-3-3'];
  const slots: AuctionPlayer['team']['slots'] = { GK: [], DEF: [], MID: [], FWD: [] };
  for (const line of POSITION_GROUPS) {
    slotsOf('4-3-3', line, formation.required[line])!.forEach((slot, index) => slots[line].push({
      id: `${seat.seatId}-${line}-${index}`, name: `${seat.seatId} ${slot} ${index}`, positionGroup: line, position: slot, trueValue: 0, rating, startingPrice: 0,
    }));
  }
  return { ...seat, team: { formation, slots } };
}

/** The league under way, played by people (no bot chooses anything here). */
function league(ratings: number[], options: { chanceEngine?: boolean; origin?: 'lobby'; matchId?: string; tactics?: AuctionTactic[] } = {}): Auction2MatchState {
  const { chanceEngine = true, origin, matchId = 'half-time', tactics = [] } = options;
  const made = createAuction2Match({
    matchId, seatCount: ratings.length, ...(origin ? { origin, hostUserId: 'u1' } : {}), chanceEngine, context: at(0),
    humans: ratings.map((_, index) => ({ userId: `u${index + 1}`, displayName: `U${index + 1}` })),
  } as Parameters<typeof createAuction2Match>[0]);
  return beginTournament({ ...made, phase: 'tactics', seats: made.seats.map((seat, index) => ({ ...squad(seat, ratings[index]), tactic: tactics[index] ?? 'balanced' })) }, at(0));
}
/** Every talk of the league closed: the knockouts come next. */
function toKnockouts(state: Auction2MatchState): Auction2MatchState {
  let next = state;
  while (nextChangeMatchday(next) !== null) next = reviseTournament(next, at(nextTalkMs(next)!.closesMs));
  return next;
}
const first = <T extends { minute: number }>(moments: readonly T[] = []) => moments.filter((moment) => moment.minute <= 45);
const score = (fixture: Auction2Fixture, seatId: string) => fixture.goals.filter((goal) => goal.seatId === seatId).length;

describe('auction 2.0 half-time in the knockouts', () => {
  it('exists only where the second half can be played again', () => {
    expect(league([85, 85, 85, 85]).timeline?.halfTimeMs).toBe(AUCTION2_HALF_TIME_MS);
    const old = toKnockouts(league([85, 85, 85, 85], { chanceEngine: false }));
    expect(old.timeline).toEqual(AUCTION2_TOURNAMENT_TIMELINE);
    expect(old.tournamentRevised).toBe(true);
    expect(nextHalfTime(old)).toBeNull();
    expect(old.tournament!.final.atBreak).toBeUndefined();
  });

  it('opens in the middle of the final, for the two finalists only', () => {
    const state = toKnockouts(league([90, 88, 80, 78]));
    expect(state.tournamentRevised).toBe(false);
    expect(nextHalfTime(state)).toBe('final');
    const t = state.timeline!;
    const { opensMs, closesMs } = nextTalkMs(state)!;
    expect(opensMs).toBe(auction2ChangeWindowMs(6, null, t).closesMs + t.finalMs / 2);
    expect(closesMs - opensMs).toBe(AUCTION2_HALF_TIME_MS);
    expect(auction2TournamentDurationMs(6, false, null, false, false, t)).toBe(auction2TournamentDurationMs(6) + AUCTION2_HALF_TIME_MS);
    expect([opensMs - 1, opensMs, closesMs - 1, closesMs].map((ms) => changeWindowOpen(state, STARTED + ms))).toEqual([false, true, true, false]);

    const { final } = state.tournament!;
    const watching = state.seats.find((seat) => ![final.homeSeatId, final.awaySeatId].includes(seat.seatId))!;
    expect(() => applyTactic(state, watching.seatId, 'counter', true, at(opensMs + 1))).toThrow();
    const chosen = applyTactic(state, final.homeSeatId, 'counter', true, at(opensMs + 1));
    expect(chosen.seats.find((seat) => seat.seatId === final.homeSeatId)).toMatchObject({ tactic: 'balanced', nextTactic: 'counter' });
    // Nobody but him is told.
    expect(JSON.stringify(toPublicAuction2MatchState(chosen))).not.toContain('nextTactic');

    const after = reviseTournament(chosen, at(closesMs));
    expect(after.tournamentRevised).toBe(true);
    expect(after.tournament!.final.tactics).toEqual({ home: 'balanced', away: 'balanced' });
    expect(after.tournament!.final.secondHalfTactics).toEqual({ home: 'counter', away: 'balanced' });
    expect(nextTalkMs(after)).toBeNull();
    expect(reviseTournament(after, at(closesMs + 1))).toBe(after);
    expect(finishAuction2Match(after, at(closesMs + 60_000)).rankings![0].seatId).toBe(after.tournament!.championSeatId);
  });

  it('tells nobody the second half before the break is over', () => {
    for (let index = 0; index < 25; index++) {
      const state = toKnockouts(league([90, 88, 86, 84], { matchId: `hidden-${index}` }));
      const { tournament } = toPublicAuction2MatchState(state);
      const shown = tournament!.final, real = state.tournament!.final;
      expect(shown.firstHalfOnly).toBe(true);
      expect([shown.homeGoals, shown.awayGoals]).toEqual([score({ ...real, goals: first(real.goals) }, real.homeSeatId), score({ ...real, goals: first(real.goals) }, real.awaySeatId)]);
      expect(shown.events).toEqual(first(real.events));
      expect(shown).toMatchObject({ winnerSeatId: null, penalties: null });
      for (const key of ['stats', 'players', 'shootout', 'manOfTheMatchId', 'seed'] as const) expect(shown).not.toHaveProperty(key);
      expect(tournament).toMatchObject({ championSeatId: '', seed: '' });
      expect(tournament!.awards).toBeUndefined();
      const done = toPublicAuction2MatchState(reviseTournament(state, at(nextTalkMs(state)!.closesMs)));
      expect(done.tournament!.final).not.toHaveProperty('firstHalfOnly');
      expect(done.tournament!.final).not.toHaveProperty('seed');
      expect(done.tournament!.final.winnerSeatId).toBe(done.tournament!.championSeatId);
    }
  });

  it('leaves the first half exactly as shown and adds up at the end', () => {
    let changed = 0;
    for (let index = 0; index < 60; index++) {
      const state = toKnockouts(league([88, 88, 87, 86], { matchId: `joined-${index}`, tactics: ['aggressive', 'balanced', 'counter', 'balanced'] }));
      const before = state.tournament!.final;
      const { opensMs, closesMs } = nextTalkMs(state)!;
      const after = reviseTournament(applyTactic(state, before.awaySeatId, 'aggressive', true, at(opensMs + 5)), at(closesMs)).tournament!;
      const { final } = after;
      expect(first(final.events)).toEqual(first(before.events));
      expect(first(final.goals)).toEqual(first(before.goals));
      expect(final.atBreak).toEqual(before.atBreak);
      expect([score(final, final.homeSeatId), score(final, final.awaySeatId)]).toEqual([final.homeGoals, final.awayGoals]);
      expect(final.events!.filter((event) => event.type === 'goal')).toHaveLength(final.homeGoals + final.awayGoals);
      expect(final.events!.map((event) => event.minute)).toEqual([...final.events!.map((event) => event.minute)].sort((a, b) => a - b));
      expect(final.addedTime![0]).toBe(before.addedTime![0]);
      expect(after.table).toEqual(state.tournament!.table);
      expect(after.league).toEqual(state.tournament!.league);
      expect(after.awards).toBeDefined();
      if (JSON.stringify(final.goals) !== JSON.stringify(before.goals)) changed++;
      for (const [name, seatId] of [['home', final.homeSeatId], ['away', final.awaySeatId]] as const) {
        const half = final.atBreak!.stats[name], whole = final.stats![name];
        for (const key of ['shots', 'shotsOnTarget', 'corners', 'fouls', 'offsides', 'yellowCards', 'redCards', 'saves', 'expectedGoals', 'bigChances', 'passes', 'tackles'] as const) {
          expect(whole[key], key).toBeGreaterThanOrEqual(half[key]);
        }
        const booked = final.events!.filter((event) => event.type === 'yellow' && event.seatId === seatId);
        expect(whole.yellowCards).toBe(booked.length);
        expect(new Set(booked.map((event) => event.playerId)).size).toBe(booked.length);
        for (const red of final.events!.filter((event) => event.type === 'red' && event.second && event.seatId === seatId)) {
          expect(booked.filter((event) => event.playerId === red.playerId && event.minute <= red.minute)).toHaveLength(1);
        }
        expect(final.events!.filter((event) => event.type === 'disallowed' && event.seatId === seatId).length).toBeLessThanOrEqual(1);
      }
    }
    expect(changed).toBeGreaterThan(40);
  });

  it('gives the semi-finals a break of their own, both at once, before the final has one', () => {
    let state = toKnockouts(league([90, 89, 88, 87, 80], { origin: 'lobby' }));
    const t = state.timeline!, transferAfter = state.transferWindow!.matchday;
    expect(nextHalfTime(state)).toBe('semi');
    const semi = nextTalkMs(state)!;
    expect(semi).toEqual(auction2HalfTimeWindowMs('semi', new Set(state.tournament!.league.map((fixture) => fixture.matchday)).size, { transferAfter, semis: true }, t));
    const shown = toPublicAuction2MatchState(state).tournament!;
    expect(shown.semis!.every((tie) => tie.firstHalfOnly && tie.winnerSeatId === null)).toBe(true);
    expect(shown.final).toMatchObject({ homeSeatId: '', awaySeatId: '', events: [] });

    const before = state.tournament!.semis!;
    state = reviseTournament(applyTactic(state, before[1].homeSeatId, 'aggressive', true, at(semi.opensMs + 5)), at(semi.closesMs));
    expect(state.tournament!.semis!.map((tie) => first(tie.events))).toEqual(before.map((tie) => first(tie.events)));
    expect(state.tournament!.semis![1].secondHalfTactics!.home).toBe('aggressive');
    expect(state.tournamentRevised).toBe(false);
    expect(nextHalfTime(state)).toBe('final');
    const { semis, final } = state.tournament!;
    expect(semis!.map((tie) => tie.winnerSeatId).sort()).toEqual([final.homeSeatId, final.awaySeatId].sort());
    // The semi-finals are told in full now; the final up to its break.
    const later = toPublicAuction2MatchState(state).tournament!;
    expect(later.semis!.every((tie) => tie.winnerSeatId && !tie.firstHalfOnly)).toBe(true);
    expect(later.final.firstHalfOnly).toBe(true);

    const last = nextTalkMs(state)!;
    const pens = semis!.some((tie) => tie.penalties) ? t.shootoutMs : 0;
    expect(last.opensMs).toBe(semi.closesMs + t.semiMs / 2 + pens + t.finalMs / 2);
    const done = reviseTournament(state, at(last.closesMs));
    expect(done.tournament!.semis).toEqual(semis);
    expect(done.tournamentRevised).toBe(true);
    expect([final.homeSeatId, final.awaySeatId]).toContain(done.tournament!.championSeatId);
  });

  it('never lets a manager who quit win, however far ahead he was at the break', () => {
    let trailing = 0;
    for (let index = 0; index < 40; index++) {
      const base = league([97, 50, 50, 50], { origin: 'lobby', matchId: `quit-${index}` });
      const quit = toKnockouts({ ...base, seats: base.seats.map((seat, place) => (place === 1 ? seat : { ...seat, forfeited: true })) });
      const { final } = quit.tournament!;
      const mine = final.homeSeatId === quit.seats[1].seatId ? 'home' : 'away';
      if (final.atBreak![mine] < final.atBreak![mine === 'home' ? 'away' : 'home']) trailing++;
      expect(reviseTournament(quit, at(nextTalkMs(quit)!.closesMs)).tournament!.championSeatId).toBe(quit.seats[1].seatId);
    }
    expect(trailing).toBeGreaterThan(0);
  });

  it('keeps the break as long at every speed, and the replay at its moment', () => {
    const state = toKnockouts(league([90, 88, 80, 78], { origin: 'lobby' }));
    const { opensMs } = nextTalkMs(state)!;
    const fast = applyLeagueSpeed(state, state.seats[0].seatId, 3, at(opensMs + 4_000));
    expect(fast.timeline).toEqual({ ...auction2TimelineAtSpeed(3), halfTimeMs: AUCTION2_HALF_TIME_MS });
    const elapsed = STARTED + opensMs + 4_000 - Date.parse(fast.tournamentStartedAt!);
    expect(Math.abs(elapsed - nextTalkMs(fast)!.opensMs - 4_000)).toBeLessThanOrEqual(1);
    const shape = { transferAfter: 3, finalOnPenalties: true };
    const [slow, quick] = [state.timeline!, fast.timeline!];
    expect(auction2ElapsedAt(auction2TournamentDurationMs(6, true, 3, false, false, slow), 6, shape, slow, quick)).toBe(auction2TournamentDurationMs(6, true, 3, false, false, quick));
  });

  it('says which goals the tactic made, only for the side whose tactic had the better of the other', () => {
    const made = { with: 0, goals: 0 };
    for (let index = 0; index < 30; index++) {
      const { tournament } = league([86, 86, 86, 86], { matchId: `edge-${index}`, tactics: ['counter', 'aggressive', 'counter', 'aggressive'] });
      for (const fixture of tournament!.league) {
        for (const goal of fixture.goals) {
          const own = goal.seatId === fixture.homeSeatId ? fixture.tactics!.home : fixture.tactics!.away;
          const other = goal.seatId === fixture.homeSeatId ? fixture.tactics!.away : fixture.tactics!.home;
          if (goal.tactic) expect([goal.tactic, own, other]).toEqual(['counter', 'counter', 'aggressive']);
          if (own === 'counter' && other === 'aggressive') { made.goals++; if (goal.tactic) made.with++; }
        }
        expect(fixture.events!.filter((event) => event.tactic)).toHaveLength(fixture.goals.filter((goal) => goal.tactic).length);
      }
    }
    expect(made.with / made.goals).toBeGreaterThan(0.2);
    expect(made.with / made.goals).toBeLessThan(0.6);
  });
});

describe('auction 2.0 player types on file', () => {
  const sql = readFileSync(new URL('../../supabase/migrations/20270101100000_auction_player_types.sql', import.meta.url), 'utf8');

  it('drafts only types that exist, each for a position it fits, once a player', () => {
    const rows = [...sql.matchAll(/^ {2}\('((?:[^']|'')+)', '([A-Z]+)', '([a-z_]+)'\)/gm)].map(([, name, position, type]) => ({ name, position: position as Auction2Position, type }));
    expect(rows.length).toBeGreaterThan(2_000);
    expect(new Set(rows.map((row) => `${row.name}|${row.position}`)).size).toBe(rows.length);
    for (const row of rows) {
      expect(isAuction2PlayerType(row.type), row.type).toBe(true);
      if (isAuction2PlayerType(row.type)) expect(typeFitsPosition(row.type, row.position), `${row.name} ${row.type}`).toBe(true);
    }
  });

  it('allows every type the game knows, and only those', () => {
    const allowed = sql.match(/auction_player_type IN \(([^)]+)\)/)![1].split(',').map((type) => type.trim().replaceAll("'", ''));
    expect(allowed.sort()).toEqual(Object.keys(AUCTION2_PLAYER_TYPES).sort());
    expect(typeFitsPosition('poacher', 'GK')).toBe(false);
    expect(typeFitsPosition('poacher', null)).toBe(false);
    expect(Object.values(AUCTION2_TYPES_OF).flat().every((type) => type !== ('all_round' as string))).toBe(true);
  });
});
