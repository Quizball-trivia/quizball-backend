import { describe, expect, it } from 'vitest';
import { AUCTION2_FORMATION } from '../../src/modules/auction/auction.constants.js';
import { createEmptyTeam } from '../../src/modules/auction/auction-rules.js';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import { AUCTION2_ACADEMY_RATING } from '../../src/modules/auction/v2/auction2.constants.js';
import {
  playTournament,
  withTactic,
  rankTournament,
  teamStrengthOf,
  titleChances,
} from '../../src/modules/auction/v2/auction2.tournament.js';
import { AUCTION2_MANAGER_STYLES } from '../../src/modules/auction/v2/auction2.managers.js';
import { attackPower, defencePower } from '../../src/modules/draft/draft.rules.js';

function squad(seatId: string, rating: number, overrides: Partial<AuctionPlayer> = {}): AuctionPlayer {
  const team = createEmptyTeam(AUCTION2_FORMATION);
  for (const position of ['GK', 'DEF', 'MID', 'FWD'] as PositionGroup[]) {
    team.slots[position] = Array.from({ length: team.formation.required[position] }, (_, index): AuctionFootballer => ({
      id: `${seatId}-${position}-${index}`,
      name: `${seatId} ${position} ${index}`,
      positionGroup: position,
      trueValue: 0,
      rating,
      startingPrice: 0,
    }));
  }
  return { seatId, userId: seatId, displayName: seatId, isBot: false, budget: 0, team, isEliminated: false, ...overrides };
}

const four = (ratings: number[]) => ratings.map((rating, index) => squad(`seat-${index + 1}`, rating));

describe('auction 2.0 tournament', () => {
  it('rates a team by its lines, and an empty slot as an academy player', () => {
    expect(teamStrengthOf(squad('a', 80))).toMatchObject({ gk: 80, def: 80, mid: 80, att: 80, overall: 80 });
    const short = squad('b', 80);
    short.team.slots.GK = [];
    expect(teamStrengthOf(short).gk).toBe(AUCTION2_ACADEMY_RATING);
  });

  it('is the same tournament for the same squads and seed', () => {
    const seats = four([82, 78, 74, 70]);
    const full = playTournament(seats, 'match-x');
    expect(full).toEqual(playTournament(seats, 'match-x'));
    expect(full).not.toEqual(playTournament(seats, 'match-y'));
    expect(full.final.odds).toBeDefined();
    expect(full.final.odds!.home).toBeGreaterThanOrEqual(1.01);
    const fast = playTournament(seats, 'match-x', [], 'match-x', { computeOdds: false, computeStory: false });
    expect(fast.championSeatId).toBe(full.championSeatId);
    expect(fast.table).toEqual(full.table);
  });

  it('plays every pair home and away, then a final between first and second with a winner', () => {
    const seats = four([80, 80, 80, 80]);
    for (let seed = 0; seed < 200; seed++) {
      const t = playTournament(seats, `seed-${seed}`, [], `seed-${seed}`, { computeOdds: false, computeStory: false });
      const pairs = t.league.map((f) => [f.homeSeatId, f.awaySeatId].sort().join('|'));
      expect(new Set(pairs).size).toBe(6);
      expect(t.league.map((f) => f.matchday)).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
      for (const fixture of t.league) {
        expect(fixture.goals).toHaveLength(fixture.homeGoals + fixture.awayGoals);
        // One goal a minute in normal time; added time (45+ and 90+) can hold several.
        const normalTime = fixture.goals.filter((goal) => !goal.extra);
        expect(new Set(normalTime.map((goal) => goal.minute)).size).toBe(normalTime.length);
      }
      expect(t.table.map((row) => row.position)).toEqual([1, 2, 3, 4]);
      for (let i = 1; i < t.table.length; i++) expect(t.table[i - 1].points).toBeGreaterThanOrEqual(t.table[i].points);
      expect(t.final.winnerSeatId).toBe(t.championSeatId);
      if (t.final.homeGoals === t.final.awayGoals) {
        expect(t.final.penalties).not.toBeNull();
        expect(t.final.penalties!.home).not.toBe(t.final.penalties!.away);
      } else {
        expect(t.final.penalties).toBeNull();
      }
    }
  });

  it('gives the stronger squad better odds, never a guarantee', () => {
    const seats = four([84, 78, 78, 78]);
    let titles = 0;
    const runs = 2000;
    for (let seed = 0; seed < runs; seed++) {
      if (playTournament(seats, `odds-${seed}`, [], `odds-${seed}`, { computeOdds: false, computeStory: false }).championSeatId === 'seat-1') titles++;
    }
    const share = titles / runs;
    // Six rating points clear of three level rivals: clearly the favourite (a
    // fair draw would be 25%), but beaten often enough to keep the league alive.
    expect(share).toBeGreaterThan(0.45);
    expect(share).toBeLessThan(0.9);
  });

  it('is a fair draw between level squads', () => {
    const seats = four([78, 78, 78, 78]);
    const titles: Record<string, number> = {};
    const runs = 4000;
    for (let seed = 0; seed < runs; seed++) {
      const champion = playTournament(seats, `fair-${seed}`, [], `fair-${seed}`, { computeOdds: false, computeStory: false }).championSeatId;
      titles[champion] = (titles[champion] ?? 0) + 1;
    }
    for (const seat of seats) {
      expect(titles[seat.seatId] / runs).toBeGreaterThan(0.2);
      expect(titles[seat.seatId] / runs).toBeLessThan(0.3);
    }
  });

  it('keeps scores realistic', () => {
    const seats = four([86, 80, 74, 68]);
    let goals = 0;
    let games = 0;
    let biggest = 0;
    for (let seed = 0; seed < 500; seed++) {
      for (const fixture of playTournament(seats, `goals-${seed}`, [], `goals-${seed}`, { computeOdds: false, computeStory: false }).league) {
        goals += fixture.homeGoals + fixture.awayGoals;
        biggest = Math.max(biggest, fixture.homeGoals, fixture.awayGoals);
        games++;
      }
    }
    expect(goals / games).toBeGreaterThan(1.8);
    expect(goals / games).toBeLessThan(3.6);
    expect(biggest).toBeLessThanOrEqual(12);
  });

  it('ranks champion, runner-up, then league order, and a quitter last', () => {
    const seats = four([82, 80, 76, 72]);
    const t = playTournament(seats, 'rank');
    const rankings = rankTournament(seats, t);
    expect(rankings[0].seatId).toBe(t.championSeatId);
    expect([t.final.homeSeatId, t.final.awaySeatId]).toContain(rankings[1].seatId);
    expect(rankings.map((ranking) => ranking.rank)).toEqual([1, 2, 3, 4]);

    const withQuitter = [squad('seat-1', 95, { forfeited: true }), ...four([70, 70, 70]).map((seat, i) => ({ ...seat, seatId: `seat-${i + 2}` }))];
    const quit = playTournament(withQuitter, 'quit');
    expect([quit.final.homeSeatId, quit.final.awaySeatId]).not.toContain('seat-1');
    expect(rankTournament(withQuitter, quit).at(-1)).toMatchObject({ seatId: 'seat-1', forfeited: true });
  });

  it('never crowns a manager who quit when only one stayed', () => {
    for (let seed = 0; seed < 150; seed++) {
      // The one who stayed has the weakest squad by far: on merit he would lose most finals.
      const seats = [squad('seat-1', 62), squad('seat-2', 92, { forfeited: true }), squad('seat-3', 90, { forfeited: true }), squad('seat-4', 88, { forfeited: true })];
      const t = playTournament(seats, `alone-${seed}`, [], `alone-${seed}`, { computeOdds: false, computeStory: false });
      expect(t.championSeatId).toBe('seat-1');
      expect(t.final.winnerSeatId).toBe('seat-1');
      expect(rankTournament(seats, t)[0].seatId).toBe('seat-1');
    }
  });

  it('plays semi-finals at a table of five or six: 1st v 4th, 2nd v 3rd, decided on penalties if level, the winners in the final', () => {
    for (const count of [5, 6]) {
      const seats = Array.from({ length: count }, (_, index) => squad(`seat-${index + 1}`, 80));
      for (let seed = 0; seed < 60; seed++) {
        const t = playTournament(seats, `semis-${count}-${seed}`, [], `semis-${count}-${seed}`, { computeOdds: false, computeStory: false });
        const at = (position: number) => t.table[position - 1].seatId;
        expect(t.semis!.map((tie) => [tie.stage, tie.homeSeatId, tie.awaySeatId])).toEqual([['semi', at(1), at(4)], ['semi', at(2), at(3)]]);
        for (const tie of t.semis!) {
          expect(tie.winnerSeatId).not.toBeNull();
          if (tie.homeGoals === tie.awayGoals) expect(tie.penalties).not.toBeNull();
        }
        const winners = t.semis!.map((tie) => tie.winnerSeatId!);
        // The better-placed winner is listed first.
        const placed = [...winners].sort((a, b) => t.table.findIndex((row) => row.seatId === a) - t.table.findIndex((row) => row.seatId === b));
        expect([t.final.homeSeatId, t.final.awaySeatId]).toEqual(placed);
        expect(winners).toContain(t.championSeatId);
      }
    }
  });

  it('has no semi-finals at a table of four or fewer, or seven and more', () => {
    for (const count of [2, 3, 4, 7, 8]) {
      const seats = Array.from({ length: count }, (_, index) => squad(`seat-${index + 1}`, 80));
      const t = playTournament(seats, `none-${count}`, [], `none-${count}`, { computeOdds: false, computeStory: false });
      expect(t.semis).toBeUndefined();
      expect([t.final.homeSeatId, t.final.awaySeatId]).toEqual([t.table[0].seatId, t.table[1].seatId]);
    }
  });

  it('ranks champion, runner-up, then the beaten semi-finalists by league place, then the rest', () => {
    const seats = Array.from({ length: 6 }, (_, index) => squad(`seat-${index + 1}`, 76 + index));
    const t = playTournament(seats, 'rank-semis');
    const ranks = rankTournament(seats, t).map((row) => row.seatId);
    const losers = t.semis!.map((tie) => (tie.winnerSeatId === tie.homeSeatId ? tie.awaySeatId : tie.homeSeatId))
      .sort((a, b) => t.table.findIndex((row) => row.seatId === a) - t.table.findIndex((row) => row.seatId === b));
    const runnerUp = t.final.winnerSeatId === t.final.homeSeatId ? t.final.awaySeatId : t.final.homeSeatId;
    expect(ranks.slice(0, 4)).toEqual([t.championSeatId, runnerUp, ...losers]);
    expect(ranks.slice(4)).toEqual([t.table[4].seatId, t.table[5].seatId]);
    expect(t.awards!.players.length).toBeGreaterThan(0);
  });

  it('never sends a manager who quit through a semi-final against one who stayed', () => {
    const seats = [squad('a', 90), squad('b', 70), squad('c', 70), squad('d', 70), squad('e', 60, { forfeited: true }), squad('f', 60, { forfeited: true })];
    for (let seed = 0; seed < 40; seed++) {
      const t = playTournament(seats, `quit-${seed}`, [], `quit-${seed}`, { computeOdds: false, computeStory: false });
      for (const tie of t.semis!) {
        const quit = [tie.homeSeatId, tie.awaySeatId].filter((id) => id === 'e' || id === 'f');
        if (quit.length === 1) expect(quit).not.toContain(tie.winnerSeatId);
      }
      expect(['e', 'f']).not.toContain(t.championSeatId);
    }
  });

  it('who walked out shares the place below the stayers; a table everybody left has no first place', () => {
    const seats = [squad('seat-1', 62, { forfeited: true }), squad('seat-2', 92, { forfeited: true }), squad('seat-3', 90, { forfeited: true }), squad('seat-4', 88, { forfeited: true })];
    const t = playTournament(seats, 'all-left', [], 'all-left', { computeOdds: false, computeStory: false });
    expect(rankTournament(seats, t).map((r) => r.rank)).toEqual([4, 4, 4, 4]);
    const two = seats.map((s, i) => (i < 2 ? { ...s, forfeited: false } : s));
    expect(rankTournament(two, playTournament(two, 'two-left', [], 'two-left', { computeOdds: false, computeStory: false })).map((r) => r.rank)).toEqual([1, 2, 3, 3]);
  });

  it('gives each tactic the better of one match-up and makes aggressive games higher-scoring', () => {
    const lines = { att: 80, def: 80 };
    const near = (got: Record<string, number>, want: Record<string, number>) => {
      expect(Object.keys(got).sort()).toEqual(Object.keys(want).sort());
      for (const key of Object.keys(want)) expect(got[key]).toBeCloseTo(want[key], 6);
    };
    expect(withTactic(lines)).toEqual(lines);
    // Read: +1 attack, +0.6 defence. Read by the other side: the same off.
    near(withTactic(lines, 'aggressive', 'counter'), { att: 82, def: 76.15 });
    near(withTactic(lines, 'aggressive', 'balanced'), { att: 84, def: 77.35 });
    near(withTactic(lines, 'counter', 'aggressive'), { att: 78, def: 83.85 });
    near(withTactic(lines, 'balanced', 'counter'), { att: 81, def: 80.6 });
    near(withTactic(lines, 'balanced', 'aggressive'), { att: 79, def: 79.4 });
    near(withTactic(lines, 'counter', 'counter'), { att: 77, def: 83.25 });

    // A manager's style moves the lines and has no match-up either way.
    const full = { gk: 80, def: 80, mid: 80, att: 80 };
    near(withTactic(full, 'manager', 'balanced', 'park_the_bus'), { gk: 81.2, def: 85, mid: 80, att: 78 });
    near(withTactic(full, 'aggressive', 'manager'), { gk: 80, def: 76.75, mid: 80, att: 83 });
    expect(withTactic(full, 'manager', 'balanced', 'no-such-style')).toEqual(full);

    const goalsWith = (tactic: 'aggressive' | 'counter') => {
      let goals = 0;
      for (let index = 0; index < 150; index++) {
        const seats = four([80, 80, 80, 80]).map((seat) => ({ ...seat, tactic }));
        const played = playTournament(seats, `tactic-${index}`, [], `tactic-${index}`, { computeOdds: false, computeStory: false });
        goals += played.league.reduce((sum, fixture) => sum + fixture.homeGoals + fixture.awayGoals, 0);
      }
      return goals;
    };
    expect(goalsWith('aggressive')).toBeGreaterThan(goalsWith('counter') * 1.2);

    // Counter against three aggressive sides finishes higher, on average, than one more aggressive side would.
    let points = 0;
    for (let index = 0; index < 300; index++) {
      const seats = four([80, 80, 80, 80]).map((seat, at) => ({ ...seat, tactic: at === 0 ? 'counter' as const : 'aggressive' as const }));
      points += playTournament(seats, `edge-${index}`, [], `edge-${index}`, { computeOdds: false, computeStory: false }).table.find((row) => row.seatId === 'seat-1')!.points;
    }
    expect(points / 300).toBeGreaterThan(4.6);
  });
});

describe('auction 2.0 balance (owner 2026-12-20)', () => {
  it('makes every manager style worth the same as the match reads the lines, and as much as reading a tactic right', () => {
    const base = { gk: 80, def: 80, mid: 80, att: 80 };
    const value = (lines: typeof base) => attackPower(lines) - attackPower(base) + defencePower(lines) - defencePower(base);
    for (const style of Object.keys(AUCTION2_MANAGER_STYLES)) {
      expect(value(withTactic(base, 'manager', 'balanced', style))).toBeCloseTo(2, 1);
    }
    // A tactic's lean alone is worth nothing; reading the other side is worth about 2 points against him.
    expect(Math.abs(value(withTactic(base, 'aggressive', 'manager')))).toBeLessThan(0.01);
    expect(Math.abs(value(withTactic(base, 'counter', 'manager')))).toBeLessThan(0.01);
    const read = value(withTactic(base, 'counter', 'aggressive')) - value(withTactic(base, 'aggressive', 'counter'));
    expect(read).toBeGreaterThan(1.9);
    expect(read).toBeLessThan(2.2);
  });

  it('gives title chances that add up to 100, favour the better squad and never touch the real result', () => {
    const seats = four([84, 80, 80, 76]);
    // The real result, taken before any estimate runs.
    const before = playTournament(seats, 'real-seed');
    const chances = titleChances(seats, 'invented-seed', 300);
    expect(Object.values(chances).reduce((sum, chance) => sum + chance, 0)).toBe(100);
    expect(chances['seat-1']).toBeGreaterThan(chances['seat-2']);
    expect(chances['seat-2'] + chances['seat-3']).toBeGreaterThan(chances['seat-4'] * 2);
    // Same squads and seed, same chances; the real tournament on its own seed is the same with or without them.
    expect(titleChances(seats, 'invented-seed', 300)).toEqual(chances);
    const after = playTournament(seats, 'real-seed');
    expect(after.championSeatId).toBe(before.championSeatId);
    expect(after.league.map((fixture) => [fixture.homeGoals, fixture.awayGoals])).toEqual(before.league.map((fixture) => [fixture.homeGoals, fixture.awayGoals]));
  });

  it('only counts winners for the title chances, exactly as whole tournaments would', () => {
    const seats = four([84, 80, 77, 73]);
    seats[1].tactic = 'aggressive';
    seats[3].forfeited = true;
    const wins = new Map(seats.map((seat) => [seat.seatId, 0]));
    for (let run = 0; run < 100; run++) {
      const { championSeatId } = playTournament(seats, `m|chances|${run}`, [], `m|chances|${run}`, { computeOdds: false });
      wins.set(championSeatId, wins.get(championSeatId)! + 1);
    }
    expect(titleChances(seats, 'm', 100)).toEqual(Object.fromEntries(wins));
  });

  it('stops the title chances when their time is up, and they still add up to 100', () => {
    const chances = titleChances(four([84, 80, 77, 73]), 'm', 1_000_000, null, 0);
    expect(Object.values(chances).reduce((sum, share) => sum + share, 0)).toBe(100);
    expect(chances).toEqual(titleChances(four([84, 80, 77, 73]), 'm', 60));
  });
});
