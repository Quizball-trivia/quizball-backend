import { describe, expect, it } from 'vitest';
import { AUCTION2_FORMATION } from '../../src/modules/auction/auction.constants.js';
import { createEmptyTeam } from '../../src/modules/auction/auction-rules.js';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import { auction2TournamentDurationMs, AUCTION2_TOURNAMENT_TIMELINE } from '../../src/modules/auction/v2/auction2.constants.js';
import { playTournament } from '../../src/modules/auction/v2/auction2.tournament.js';
import type { Auction2Fixture, Auction2Tournament } from '../../src/modules/auction/v2/auction2.types.js';

function squad(seatId: string, rating: number): AuctionPlayer {
  const team = createEmptyTeam(AUCTION2_FORMATION);
  for (const position of ['GK', 'DEF', 'MID', 'FWD'] as PositionGroup[]) {
    team.slots[position] = Array.from({ length: team.formation.required[position] }, (_, index): AuctionFootballer => ({
      id: `${seatId}-${position}-${index}`, name: `${seatId} ${position} ${index}`, positionGroup: position,
      trueValue: 0, rating: rating + index, startingPrice: 0,
    }));
  }
  return { seatId, userId: seatId, displayName: seatId, isBot: false, budget: 0, team, isEliminated: false };
}

const seats = [84, 80, 76, 72].map((rating, index) => squad(`seat-${index + 1}`, rating));
const tournamentCache = new Map<string, Auction2Tournament>();
const tournamentOf = (seed: string): Auction2Tournament => {
  let cached = tournamentCache.get(seed);
  if (!cached) {
    cached = playTournament(seats, seed, [], seed, { computeOdds: false });
    tournamentCache.set(seed, cached);
  }
  return cached;
};
const fixturesOf = (seed: string): Auction2Fixture[] => {
  const tournament = tournamentOf(seed);
  return [...tournament.league, tournament.final];
};
const SEEDS = Array.from({ length: 120 }, (_, index) => `story-${index}`);

describe('auction 2.0 match story', () => {
  it('tells every match, and the goals it tells are the goals of the score', () => {
    for (const seed of SEEDS) {
      for (const fixture of fixturesOf(seed)) {
        const goals = fixture.events!.filter((event) => event.type === 'goal');
        expect(goals.filter((goal) => goal.seatId === fixture.homeSeatId)).toHaveLength(fixture.homeGoals);
        expect(goals.filter((goal) => goal.seatId === fixture.awaySeatId)).toHaveLength(fixture.awayGoals);
        expect(fixture.goals).toHaveLength(fixture.homeGoals + fixture.awayGoals);
        expect(fixture.events!.map((event) => event.minute)).toEqual([...fixture.events!.map((event) => event.minute)].sort((a, b) => a - b));
        for (const event of fixture.events!) {
          expect(event.minute).toBeGreaterThanOrEqual(1);
          expect(event.minute).toBeLessThanOrEqual(90);
        }
      }
    }
  });

  it('never has a player assist his own goal, and gives a penalty or direct free kick no assist', () => {
    for (const seed of SEEDS) {
      for (const goal of fixturesOf(seed).flatMap((fixture) => fixture.goals)) {
        if (goal.assistId) expect(goal.assistId).not.toBe(goal.footballerId);
        if (goal.how === 'penalty' || goal.how === 'free_kick') expect(goal.assistId ?? null).toBeNull();
      }
    }
  });

  it('only reviews what a referee would: open-play goals, and never an offside from a corner', () => {
    let reviewed = 0;
    for (const seed of SEEDS) {
      for (const fixture of fixturesOf(seed)) {
        for (const event of fixture.events!) {
          if (event.type === 'goal' && event.var) {
            reviewed++;
            expect(['open_play', 'long_shot']).toContain(event.how);
            expect(event.reason).toBeDefined();
            if (event.how === 'long_shot' || event.style === 'solo') expect(event.reason).not.toBe('offside');
          }
          if (event.type === 'disallowed' && event.how === 'corner') expect(event.reason).not.toBe('offside');
          if (event.type === 'disallowed') expect(['open_play', 'corner']).toContain(event.how);
        }
      }
    }
    expect(reviewed).toBeGreaterThan(0);
  });

  it('keeps the stats sheet consistent with the match', () => {
    for (const seed of SEEDS) {
      for (const fixture of fixturesOf(seed)) {
        const { home, away } = fixture.stats!;
        expect(home.possession + away.possession).toBe(100);
        for (const [side, scored, conceded, other] of [[home, fixture.homeGoals, fixture.awayGoals, away], [away, fixture.awayGoals, fixture.homeGoals, home]] as const) {
          expect(side.shotsOnTarget).toBeGreaterThanOrEqual(scored);
          expect(side.shots).toBeGreaterThanOrEqual(side.shotsOnTarget);
          expect(side.saves).toBe(other.shotsOnTarget - conceded);
          expect(side.saves).toBeGreaterThanOrEqual(0);
          expect(side.yellowCards).toBe(fixture.events!.filter((event) => event.type === 'yellow' && event.seatId === (side === home ? fixture.homeSeatId : fixture.awaySeatId)).length);
        }
      }
    }
  });

  it('leaves the special goals to midfielders and forwards, most of them to the star, and no dead ball or shot from distance to a defender', () => {
    const SPECIAL = ['bicycle', 'solo', 'chip', 'screamer', 'volley', 'curler', 'panenka', 'top_corner'];
    // One clear star in every side: his last forward, a point better than anyone else.
    const starred = [84, 80, 76, 72].map((rating, index) => {
      const seat = squad(`seat-${index + 1}`, rating);
      const best = Math.max(...Object.values(seat.team.slots).flat().map((footballer) => footballer.rating ?? 0));
      const star = seat.team.slots.FWD.at(-1)!;
      star.rating = best + 1;
      return { seat, starId: star.id };
    });
    const stars = new Set(starred.map((entry) => entry.starId));
    for (const chanceEngine of [true, false]) {
      let special = 0, byStar = 0;
      const seen = new Set<string>();
      for (const seed of [...SEEDS, ...SEEDS.map((name) => `more-${name}`)]) {
        const tournament = playTournament(starred.map((entry) => entry.seat), seed, [], seed, { computeOdds: false, chanceEngine });
        for (const fixture of [...tournament.league, tournament.final]) {
          for (const event of fixture.events!) {
            const line = event.playerId?.split('-')[2];
            if (['goal', 'save', 'miss', 'block', 'woodwork'].includes(event.type) && !event.ownGoal && ['penalty', 'free_kick', 'long_shot'].includes(event.how!)) {
              expect(['MID', 'FWD']).toContain(line);
            }
            if (!event.style || !SPECIAL.includes(event.style)) continue;
            special++;
            seen.add(event.style);
            expect(['MID', 'FWD']).toContain(line);
            if (stars.has(event.playerId!)) byStar++;
            if (event.style === 'screamer' || event.style === 'curler') expect(event.how).toBe('long_shot');
            if (event.style === 'panenka') expect(event.how).toBe('penalty');
            if (event.style === 'top_corner') expect(event.how).toBe('free_kick');
          }
        }
      }
      expect([...seen].sort()).toEqual([...SPECIAL].sort());
      expect(byStar / special).toBeGreaterThan(0.4);
    }
  });

  it('tells the pitch what each side played and how the engine made its open-play chances', () => {
    const tournament = playTournament(seats.map((seat, index) => ({ ...seat, tactic: index === 0 ? 'aggressive' as const : 'counter' as const })), 'route', [], 'route', { computeOdds: false, chanceEngine: true });
    for (const fixture of [...tournament.league, tournament.final]) {
      expect(fixture.tactics).toEqual({ home: fixture.homeSeatId === 'seat-1' ? 'aggressive' : 'counter', away: fixture.awaySeatId === 'seat-1' ? 'aggressive' : 'counter' });
      for (const event of fixture.events!) {
        if (!['save', 'miss', 'block', 'woodwork'].includes(event.type)) continue;
        expect(event.how === 'open_play').toBe(event.kind !== undefined);
      }
    }
  });

  it('marks all 22 players and names the best of them man of the match', () => {
    for (const seed of SEEDS.slice(0, 30)) {
      for (const fixture of fixturesOf(seed)) {
        expect(fixture.players).toHaveLength(22);
        const best = Math.max(...fixture.players!.map((player) => player.rating));
        expect(fixture.players!.find((player) => player.footballerId === fixture.manOfTheMatchId)!.rating).toBe(best);
        for (const player of fixture.players!) {
          expect(player.rating).toBeGreaterThanOrEqual(4.5);
          expect(player.rating).toBeLessThanOrEqual(10);
        }
        // An own goal counts for the side and for no player.
        expect(fixture.players!.reduce((sum, player) => sum + player.goals, 0) + fixture.goals.filter((goal) => goal.ownGoal).length)
          .toBe(fixture.homeGoals + fixture.awayGoals);
        // The rare moments never touch the score, and a man sent off does nothing afterwards.
        expect(fixture.events!.filter((event) => event.type === 'goal')).toHaveLength(fixture.homeGoals + fixture.awayGoals);
        for (const red of fixture.events!.filter((event) => event.type === 'red')) {
          const later = fixture.events!.filter((event) => event.type !== 'red' && event.minute > red.minute && !(event.type === 'goal' && event.ownGoal));
          expect(later.some((event) => event.playerId === red.playerId || event.otherId === red.playerId)).toBe(false);
        }
      }
    }
  });

  it('replays a shootout kick by kick to the stored score', () => {
    let shootouts = 0;
    let early = 0;
    let sudden = 0;
    for (const seed of Array.from({ length: 400 }, (_, index) => `pens-${index}`)) {
      const final = playTournament(seats, seed, [], seed, { computeOdds: false }).final;
      if (!final.penalties) { expect(final.shootout).toBeUndefined(); continue; }
      shootouts++;
      expect(final.shootout!.filter((kick) => kick.seatId === final.homeSeatId && kick.scored)).toHaveLength(final.penalties.home);
      expect(final.shootout!.filter((kick) => kick.seatId === final.awaySeatId && kick.scored)).toHaveLength(final.penalties.away);
      expect(final.penalties.home > final.penalties.away ? final.homeSeatId : final.awaySeatId).toBe(final.winnerSeatId);
      // Decided at the last kick taken, and never before it.
      const decidedAfter = (count: number): boolean => {
        const taken = final.shootout!.slice(0, count);
        const of = (seatId: string) => taken.filter((kick) => kick.seatId === seatId);
        const [home, away] = [of(final.homeSeatId), of(final.awaySeatId)];
        const lead = home.filter((kick) => kick.scored).length - away.filter((kick) => kick.scored).length;
        const rounds = Math.max(5, home.length);
        return lead > rounds - away.length || -lead > rounds - home.length;
      };
      const count = final.shootout!.length;
      expect(decidedAfter(count)).toBe(true);
      for (let before = 1; before < count; before++) expect(decidedAfter(before), `${seed} after ${before}`).toBe(false);
      if (count < 10) early++;
      if (count > 10) sudden++;
    }
    expect(shootouts).toBeGreaterThan(20);
    expect(early).toBeGreaterThan(0);
    expect(sudden).toBeGreaterThan(0);
  });

  it('hands out the prizes from what happened on the pitch', () => {
    for (const seed of SEEDS.slice(0, 40)) {
      const tournament = tournamentOf(seed);
      const awards = tournament.awards!;
      const all = [...tournament.league, tournament.final];
      const goalsBy = (id: string) => all.flatMap((fixture) => fixture.goals).filter((goal) => goal.footballerId === id).length;
      expect(awards.mvp).not.toBeNull();
      expect(awards.goldenGlove?.positionGroup).toBe('GK');
      if (awards.topScorer) {
        expect(awards.topScorer.goals).toBe(goalsBy(awards.topScorer.footballerId));
        expect(awards.topScorer.goals).toBe(Math.max(...awards.players.map((row) => row.goals)));
      }
    }
  });

  it('is the same story for the same seed', () => {
    expect(playTournament(seats, 'same')).toEqual(playTournament(seats, 'same'));
  });

  it('adds the shootout to the timetable only when there is one', () => {
    const t = AUCTION2_TOURNAMENT_TIMELINE;
    // A team talk after every matchday's table: one before each match still to come, the final included.
    expect(auction2TournamentDurationMs(3)).toBe(t.introMs + 3 * (t.matchdayMs + t.tableMs) + 3 * t.changeMs + t.finalMs + t.awardsMs);
    // A league of one matchday still has the final to talk about.
    expect(auction2TournamentDurationMs(1)).toBe(t.introMs + t.matchdayMs + t.tableMs + t.changeMs + t.finalMs + t.awardsMs);
    expect(auction2TournamentDurationMs(3, true) - auction2TournamentDurationMs(3)).toBe(t.shootoutMs);
  });
});
