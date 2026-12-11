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
} from '../../src/modules/auction/v2/auction2.tournament.js';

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

  it('gives each tactic the better of one match-up and makes aggressive games higher-scoring', () => {
    const lines = { att: 80, def: 80 };
    expect(withTactic(lines)).toEqual(lines);
    expect(withTactic(lines, 'aggressive', 'counter')).toEqual({ att: 83, def: 77 });
    expect(withTactic(lines, 'aggressive', 'balanced')).toEqual({ att: 85, def: 78 });
    expect(withTactic(lines, 'counter', 'aggressive')).toEqual({ att: 79, def: 84 });
    expect(withTactic(lines, 'balanced', 'counter')).toEqual({ att: 82, def: 81 });

    // A manager's style moves the lines and has no match-up either way.
    const full = { gk: 80, def: 80, mid: 80, att: 80 };
    expect(withTactic(full, 'manager', 'balanced', 'park_the_bus')).toEqual({ gk: 81, def: 85, mid: 80, att: 78 });
    expect(withTactic(full, 'aggressive', 'manager')).toEqual({ gk: 80, def: 77, mid: 80, att: 83 });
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
