import { describe, expect, it } from 'vitest';
import { AUCTION2_LINEUP_FORMATIONS, FORMATION_BY_NAME, POSITION_GROUPS } from '../../src/modules/auction/auction.constants.js';
import type { AuctionFootballer, AuctionPlayer, FormationName } from '../../src/modules/auction/auction.types.js';
import { atBreakOf } from '../../src/modules/auction/v2/auction2.matchstory.js';
import {
  afterReds, engineExpectation, engineOdds, engineShootout, engineSide, playEngineMatch, quickMatches, type Auction2SimMatch,
} from '../../src/modules/auction/v2/auction2.match-engine.js';
import { createAuction2Match } from '../../src/modules/auction/v2/auction2.engine.js';
import { AUCTION2_TYPES_OF } from '../../src/modules/auction/v2/auction2.player-types.js';
import { slotsOf, type Auction2Position } from '../../src/modules/auction/v2/auction2.positions.js';
import { playTournament, rankTournament, titleChances } from '../../src/modules/auction/v2/auction2.tournament.js';
import type { Auction2Fixture } from '../../src/modules/auction/v2/auction2.types.js';
import { rng } from '../../src/modules/draft/draft.rules.js';

const SHAPES = AUCTION2_LINEUP_FORMATIONS.map((shape) => shape.name);

/** Every slot filled by a man at home there. `change` sets one slot apart. */
function squad(seatId: string, rating: number, name: FormationName = '4-3-3', change: (slot: Auction2Position) => Partial<AuctionFootballer> = () => ({}), extra: Partial<AuctionPlayer> = {}): AuctionPlayer {
  const formation = FORMATION_BY_NAME[name];
  const slots: AuctionPlayer['team']['slots'] = { GK: [], DEF: [], MID: [], FWD: [] };
  for (const line of POSITION_GROUPS) {
    slotsOf(name, line, formation.required[line])!.forEach((slot, index) => slots[line].push({
      id: `${seatId}-${line}-${index}`, name: `${seatId} ${slot} ${index}`, positionGroup: line, position: slot,
      trueValue: 0, rating, startingPrice: 0, ...change(slot),
    }));
  }
  return { seatId, userId: seatId, displayName: seatId, isBot: false, budget: 0, team: { formation, slots }, isEliminated: false, ...extra };
}
const side = (...input: Parameters<typeof squad>) => engineSide(squad(...input));
const many = (count: number, home = side('h', 85), away = side('a', 85)): Auction2SimMatch[] => (
  Array.from({ length: count }, (_, index) => playEngineMatch({ home, away, seed: `m-${index}` }))
);
const average = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const edge = (home: ReturnType<typeof side>, away: ReturnType<typeof side>) => { const [x, y] = engineExpectation(home, away); return Math.log(x / y); };

describe('auction 2.0 chance engine', () => {
  it('is the same match for the same squads and seed', () => {
    const input = { home: side('h', 86), away: side('a', 82) };
    expect(playEngineMatch({ ...input, seed: 'x' })).toEqual(playEngineMatch({ ...input, seed: 'x' }));
    expect(playEngineMatch({ ...input, seed: 'x' })).not.toEqual(playEngineMatch({ ...input, seed: 'y' }));
  });

  it('counts the score and the stats sheet from the same chances', () => {
    for (const match of many(300)) {
      for (const [seatId, goals, stats] of [['h', match.homeGoals, match.stats.home], ['a', match.awayGoals, match.stats.away]] as const) {
        const mine = match.chances.filter((chance) => chance.seatId === seatId);
        expect(mine.filter((chance) => chance.outcome === 'goal')).toHaveLength(goals);
        expect(stats.shots).toBe(mine.length);
        expect(stats.shotsOnTarget).toBeGreaterThanOrEqual(goals);
        for (const chance of mine) if (chance.assistId) expect(chance.assistId).not.toBe(chance.shooterId);
      }
      expect(match.stats.home.possession + match.stats.away.possession).toBe(100);
    }
  });

  it('plays like football: goals, draws and shots in the usual range, and as many goals as the chances were worth', () => {
    const matches = many(4000);
    const goals = average(matches.map((match) => match.homeGoals + match.awayGoals));
    // Level squads: a real auction's are apart, and score more (2.85).
    expect(goals).toBeGreaterThan(1.9);
    expect(goals).toBeLessThan(3.1);
    expect(average(matches.map((match) => match.stats.home.expectedGoals + match.stats.away.expectedGoals))).toBeCloseTo(goals, 0);
    expect(average(matches.map((match) => Number(match.homeGoals === match.awayGoals)))).toBeGreaterThan(0.2);
    expect(average(matches.map((match) => Number(match.homeGoals === match.awayGoals)))).toBeLessThan(0.34);
    expect(average(matches.map((match) => match.chances.length))).toBeGreaterThan(18);
    expect(average(matches.map((match) => match.chances.length))).toBeLessThan(32);
  });

  it('gives the better side more, and a big gap is no certainty', () => {
    const play = quickMatches(side('h', 88), side('a', 85)), draw = rng('gap');
    const results = Array.from({ length: 8000 }, () => play(draw));
    // Three points on every one of the eleven.
    const wins = average(results.map(([home, away]) => Number(home > away)));
    expect(wins).toBeGreaterThan(0.58);
    expect(wins).toBeLessThan(0.88);
  });

  it('meets the quick score, the odds and the full match on the same numbers', () => {
    const home = side('h', 87), away = side('a', 85);
    const full = many(6000, home, away), odds = engineOdds(home, away), play = quickMatches(home, away), draw = rng('quick');
    const quick = Array.from({ length: 20000 }, () => play(draw));
    const fullWins = average(full.map((match) => Number(match.homeGoals > match.awayGoals)));
    expect(Math.abs(average(quick.map(([h, a]) => Number(h > a))) - fullWins)).toBeLessThan(0.025);
    expect(Math.abs(odds.home - fullWins)).toBeLessThan(0.025);
    expect(Math.abs(average(quick.map(([h, a]) => h + a)) - average(full.map((match) => match.homeGoals + match.awayGoals)))).toBeLessThan(0.1);
  });

  it('takes a man sent off out of the match, and his side is weaker for it', () => {
    const sent = many(6000).filter((match) => match.reds.length > 0);
    expect(sent.length).toBeGreaterThan(300);
    for (const match of sent) {
      for (const red of match.reds) {
        expect(red.footballerId).not.toContain('GK');
        for (const chance of match.chances) if (chance.minute > red.minute) expect([chance.shooterId, chance.assistId]).not.toContain(red.footballerId);
      }
    }
    const early = many(20000).filter((match) => match.reds.length === 1 && match.reds[0].minute <= 45);
    const goals = (mine: boolean) => average(early.map((match) => ((match.reds[0].seatId === 'h') === mine ? match.homeGoals : match.awayGoals)));
    expect(goals(false)).toBeGreaterThan(goals(true) * 1.2);
    const whole = side('h', 85);
    expect(afterReds(whole, [{ seatId: 'h', footballerId: 'h-DEF-1' }]).players).toHaveLength(10);
    expect(afterReds(whole, [{ seatId: 'a', footballerId: 'h-DEF-1' }]).players).toHaveLength(11);
  });

  it('never makes a side better by sending its weakest man off', () => {
    for (const slot of ['CB', 'CM', 'ST'] as const) {
      let weakest = '';
      const seat = squad('h', 85);
      for (const line of POSITION_GROUPS) for (const card of seat.team.slots[line]) if (!weakest && card.position === slot) { card.rating = 60; weakest = card.id; }
      const whole = engineSide(seat), away = side('a', 85), ten = afterReds(whole, [{ seatId: 'h', footballerId: weakest }]);
      expect(weakest).not.toBe('');
      expect(engineOdds(ten, away).home, slot).toBeLessThan(engineOdds(whole, away).home);
      expect(engineExpectation(ten, away)[1], slot).toBeGreaterThanOrEqual(engineExpectation(whole, away)[1]);
    }
  });

  it('leaves the first half as it was when a half-time talk changes the second', () => {
    const input = { home: side('h', 85), away: side('a', 85), seed: 'talk' };
    const before = playEngineMatch(input), after = playEngineMatch({ ...input, halfTime: { home: { ...input.home, tactic: 'aggressive' }, seed: 'secret' } });
    expect(after.halfTimePossession).toBe(before.halfTimePossession);
    // What the break shows of the ball is the first half's, whatever the whole match came to.
    const row = { shots: 0, shotsOnTarget: 0, corners: 0, saves: 0, fouls: 0, offsides: 0, yellowCards: 0, passes: 0, tackles: 0 };
    const shown = [35, 50, 74].map((possession) => atBreakOf({
      homeSeatId: 'h', awaySeatId: 'a', events: [], stats: { home: { ...row, possession }, away: { ...row, possession: 100 - possession } },
    } as unknown as Auction2Fixture, before).stats);
    for (const stats of shown) expect([stats.home.possession, stats.away.possession]).toEqual([before.halfTimePossession, 100 - before.halfTimePossession]);
    const first = (match: Auction2SimMatch) => match.chances.filter((chance) => chance.minute <= 45);
    expect(first(after)).toEqual(first(before));
    expect(after.halfTime).toEqual(before.halfTime);
    expect(after.chances).not.toEqual(before.chances);
  });

  it('says who was sent off in a quick match too, so he takes no penalty', () => {
    const play = quickMatches(side('h', 85), side('a', 85)), draw = rng('quick-reds');
    const reds = Array.from({ length: 2000 }, () => play(draw)[2]).flat();
    expect(reds.length).toBeGreaterThan(120);
    for (const red of reds) expect(afterReds(side(red.seatId, 85), [red]).players).toHaveLength(10);
  });

  it('stops a shootout when it is decided, always with a winner', () => {
    for (let index = 0; index < 500; index++) {
      const { home, away, kicks } = engineShootout(side('h', 85), side('a', 85), `p-${index}`);
      expect(home).not.toBe(away);
      expect(kicks.filter((kick) => kick.scored && kick.seatId === 'h')).toHaveLength(home);
      expect(kicks.filter((kick) => kick.scored && kick.seatId === 'a')).toHaveLength(away);
      // One kick earlier nobody had won yet.
      const taken = kicks.slice(0, -1);
      if (kicks.length > 10) continue;
      const lead = taken.filter((kick) => kick.scored && kick.seatId === 'h').length - taken.filter((kick) => kick.scored && kick.seatId === 'a').length;
      const left = (seatId: string) => 5 - taken.filter((kick) => kick.seatId === seatId).length;
      expect(lead <= left('a') && -lead <= left('h')).toBe(true);
    }
  });

  it('gives no shape a head start with equal players', () => {
    const level = side('b', 85);
    for (const name of SHAPES) {
      // The same eleven moved about: what he was bought as stays out of it.
      const seat = squad('a', 85, name, () => ({}));
      for (const line of POSITION_GROUPS) for (const card of seat.team.slots[line]) card.positionGroup = line === 'GK' ? 'GK' : 'MID';
      expect(Math.abs(edge(engineSide(seat), level)), name).toBeLessThan(0.3);
    }
  });

  it('makes a type a different player, not a better one', () => {
    const plain = side('b', 85);
    for (const [slot, types] of Object.entries(AUCTION2_TYPES_OF) as [Auction2Position, readonly AuctionFootballer['playerType'][]][]) {
      const name: FormationName | undefined = SHAPES.find((shape) => POSITION_GROUPS.some((line) => slotsOf(shape, line, FORMATION_BY_NAME[shape].required[line])?.includes(slot)));
      if (!name) continue;
      const without = edge(side('a', 85, name), plain);
      for (const type of types) {
        const moved = edge(side('a', 85, name, (at) => (at === slot ? { playerType: type } : {})), plain) - without;
        expect(Math.abs(moved), `${slot} ${type}`).toBeLessThan(0.14);
      }
    }
  });
});

describe('auction 2.0 tournament on the chance engine', () => {
  it('gives the same results from squads it remembers as from squads read anew', () => {
    // Red cards and managers who quit are worked out once a pairing and kept: what came before must not show in a later match.
    const home = side('h', 88, '4-3-3'), away = side('a', 84, '4-4-2'), kept = quickMatches(home, away);
    let sentOff = 0;
    for (let index = 0; index < 1500; index++) {
      const score = kept(rng(`kept-${index}`));
      expect(score).toEqual(quickMatches(home, away)(rng(`kept-${index}`)));
      sentOff += score[2].length;
    }
    expect(sentOff).toBeGreaterThan(100);

    const seats = [squad('s1', 78), squad('s2', 92, '4-4-2', undefined, { forfeited: true }), squad('s3', 90, '3-5-2', undefined, { forfeited: true }), squad('s4', 85)];
    const alone = new Map(seats.map((seat) => [seat.seatId, 0]));
    for (let run = 0; run < 100; run++) {
      const { championSeatId } = playTournament(seats, `kept|chances|${run}`, [], `kept|chances|${run}`, { computeOdds: false, computeStory: false, scoreOnly: true, chanceEngine: true });
      alone.set(championSeatId, alone.get(championSeatId)! + 1);
    }
    expect(titleChances(seats, 'kept', 100, null, Infinity, true)).toEqual(Object.fromEntries(alone));
  });

  it('tells the replay that stands as fully as any other final', () => {
    let replayed = 0;
    for (let index = 0; index < 60; index++) {
      // (Whoever quit plays as an academy eleven: only a side weaker than that has to replay.)
      const seats = [squad('s1', 52), squad('s2', 94, '4-3-3', undefined, { forfeited: true }), squad('s3', 93, '4-4-2', undefined, { forfeited: true }), squad('s4', 92, '4-3-3', undefined, { forfeited: true })];
      const played = playTournament(seats, `told-${index}`, [], `told-${index}`, { chanceEngine: true, halfTime: true });
      const bare = playTournament(seats, `told-${index}`, [], `told-${index}`, { chanceEngine: true, halfTime: true, computeStory: false });
      expect(played.final.winnerSeatId).toBe('s1');
      expect([played.final.homeGoals, played.final.awayGoals, played.final.penalties]).toEqual([bare.final.homeGoals, bare.final.awayGoals, bare.final.penalties]);
      expect(played.final.odds).toBeDefined();
      expect(played.final.events?.length).toBeGreaterThan(0);
      expect(played.final.goals).toHaveLength(played.final.homeGoals + played.final.awayGoals);
      if (played.final.seed !== `told-${index}`) replayed++;
    }
    expect(replayed).toBeGreaterThan(0);
  });

  const four = (ratings: number[]) => ratings.map((rating, index) => squad(`seat-${index + 1}`, rating));
  const seats = four([87, 85, 84, 82]);
  const all = (seed: string): Auction2Fixture[] => { const t = playTournament(seats, seed, [], seed, { computeOdds: false, chanceEngine: true }); return [...t.league, t.final]; };

  it('is fixed on the match when it is made, and off unless asked for', () => {
    const humans = [{ userId: 'u1', displayName: 'U1' }];
    expect(createAuction2Match({ humans, chanceEngine: true }).chanceEngine).toBe(true);
    expect(createAuction2Match({ humans })).not.toHaveProperty('chanceEngine');
  });

  it('is another engine, on the same calendar', () => {
    const now = playTournament(seats, 'same', [], 'same', { chanceEngine: true }), before = playTournament(seats, 'same');
    expect(now.league.map((fixture) => [fixture.homeSeatId, fixture.awaySeatId])).toEqual(before.league.map((fixture) => [fixture.homeSeatId, fixture.awaySeatId]));
    expect(now.league.map((fixture) => fixture.goals)).not.toEqual(before.league.map((fixture) => fixture.goals));
    expect(now).toEqual(playTournament(seats, 'same', [], 'same', { chanceEngine: true }));
    expect(now.final.odds!.home).toBeGreaterThanOrEqual(1.01);
  });

  it('tells the match that was played: goals, order, numbers', () => {
    for (let seed = 0; seed < 60; seed++) {
      for (const fixture of all(`tell-${seed}`)) {
        const events = fixture.events!, stats = fixture.stats!;
        const goals = events.filter((event) => event.type === 'goal');
        expect(goals.filter((goal) => goal.seatId === fixture.homeSeatId)).toHaveLength(fixture.homeGoals);
        expect(goals.filter((goal) => goal.seatId === fixture.awaySeatId)).toHaveLength(fixture.awayGoals);
        expect(fixture.goals).toHaveLength(fixture.homeGoals + fixture.awayGoals);
        expect(stats.home.saves).toBe(stats.away.shotsOnTarget - fixture.awayGoals);
        expect(stats.home.shots).toBeGreaterThanOrEqual(stats.home.shotsOnTarget);
        expect(events.map((event) => event.minute)).toEqual([...events.map((event) => event.minute)].sort((a, b) => a - b));
        for (const goal of fixture.goals) {
          if (goal.how === 'penalty' || goal.how === 'free_kick') expect(goal.assistId ?? null).toBeNull();
          if (goal.assistId) expect(goal.assistId).not.toBe(goal.footballerId);
          if (goal.style === 'screamer') expect(goal.how).toBe('long_shot');
          if (goal.extra) expect(goal.extra).toBeLessThanOrEqual(fixture.addedTime![goal.minute === 45 ? 0 : 1]);
        }
        for (const red of events.filter((event) => event.type === 'red')) {
          expect(goals.filter((goal) => goal.minute > red.minute).flatMap((goal) => [goal.playerId, goal.ownGoal ? null : goal.otherId])).not.toContain(red.playerId);
        }
      }
    }
  });

  it('keeps the matchdays already shown when the rest is played again', () => {
    const shown = playTournament(seats, 'kept', [], 'kept', { chanceEngine: true }).league.filter((fixture) => fixture.matchday <= 3);
    const again = playTournament(seats, 'other', shown, 'kept', { chanceEngine: true });
    expect(again.league.slice(0, shown.length)).toEqual(shown);
  });

  it('never lets a manager who quit win', () => {
    const quit = four([95, 92, 72, 70]).map((seat, index) => (index < 3 ? { ...seat, forfeited: true } : seat));
    for (let seed = 0; seed < 20; seed++) {
      const t = playTournament(quit, `quit-${seed}`, [], `quit-${seed}`, { computeOdds: false, chanceEngine: true });
      expect(t.championSeatId).toBe('seat-4');
      expect(rankTournament(quit, t)[0].seatId).toBe('seat-4');
    }
    // His own slots empty too: an academy eleven has nobody to send off and still plays.
    const empty = quit.map((seat) => (seat.forfeited ? { ...seat, team: { ...seat.team, slots: { GK: [], DEF: [], MID: [], FWD: [] } } } : seat));
    expect(playTournament(empty, 'empty', [], 'empty', { chanceEngine: true }).championSeatId).toBe('seat-4');
  });

  it('gives title chances that add up and follow the squads', () => {
    const chances = titleChances(seats, 'title', 400, null, Infinity, true);
    expect(Object.values(chances).reduce((sum, value) => sum + value, 0)).toBe(100);
    expect(chances['seat-1']).toBeGreaterThan(chances['seat-4']);
  });
});
