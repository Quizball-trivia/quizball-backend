import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { chooseDart, DARTS501_ONLINE_VERSION, darts501OnlineEngine as engine, dartsKnowsChance, dartsMissChance } from '../../src/modules/room/games/darts501/darts501.bot.js';
import { IDLE_LIMIT, type Darts501Content } from '../../src/modules/room/games/darts501/darts501.engine.js';
import { boardFor, category } from '../darts501/fixture.js';

// Invented footballers only (tests/darts501/fixture.ts): the repository is public.
const legs = [category('a', 'easy'), category('b', 'medium'), category('c', 'hard')];
const content = (seed = 0): Darts501Content => ({ pack: { legs, seed }, boards: legs.map(boardFor) });
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });

function play(seed: number, skills: [number, number], watch?: (state: State, c: Darts501Content) => void) {
  const c = content(seed);
  let state = engine.start(2, c, 1_000_000 + seed, ctx([true, true], skills));
  for (let step = 0; step < 600 && !engine.terminal(state); step += 1) {
    watch?.(state, c);
    const next = engine.tick(state, c, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return { state, c };
}

describe('Football Darts 501: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats play a match to its end', () => {
    expect(engine.version).toBe(DARTS501_ONLINE_VERSION);
    expect(onlineGame('darts501')?.engine.version).toBe(DARTS501_ONLINE_VERSION);
    const { state } = play(3, [0.6, 0.6]);
    expect(engine.terminal(state)).toBe('completed');
    expect(engine.unitsPlayed!(state)).toBeGreaterThanOrEqual(1);
    for (const p of engine.participation!(state)) { expect(p.total).toBeGreaterThan(0); expect(p.attempted).toBeLessThanOrEqual(p.total!); }
  });

  it('the same match plays the same way again; nothing of the plans, the strength or the counters reaches a view', () => {
    expect(play(8, [0.7, 0.3]).state).toEqual(play(8, [0.7, 0.3]).state);
    play(9, [0.7, 0.3], (state, c) => {
      expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
      for (const seat of [0, 1]) expect(JSON.stringify(engine.view(state, c, seat, 'en'))).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"had"|"tried"|"hit"|"liveLegs"/);
    });
  });

  it('the computer seat throws only on its own turn, after seconds, never a footballer already thrown, and is never benched', () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const { state } = play(seed, [0.9, 0.1], (s) => {
        s.bots.plans.forEach((plan, seat) => {
          if (!plan) return;
          expect(s.game.phase).toBe('turn');
          expect(s.game.turn).toBe(seat);
          expect(s.game.deadline - plan.at).toBeGreaterThanOrEqual(1_500);
          const pick = (plan.command as { pick?: string | null }).pick;
          expect(s.game.thrown.some((d) => d.e === pick)).toBe(false);
        });
      });
      expect(state.game.benched).toEqual([false, false]);
      expect(Math.max(...state.game.idle)).toBeLessThan(IDLE_LIMIT);
    }
  });

  it('choosing a dart: always an answer unless it misses on purpose; with the numbers known it checks out or takes the most off without busting', () => {
    const pool = [{ eid: 'a', value: 180, fame: 90 }, { eid: 'b', value: 60, fame: 80 }, { eid: 'c', value: 41, fame: 70 }, { eid: 'd', value: 200, fame: 60 }];
    const fixed = (values: number[]) => { let i = 0; return () => values[i++ % values.length]; };
    // No miss (0.99), numbers known (0): from 41 left it finds the checkout; from 500 the biggest that counts.
    expect(chooseDart(pool, 41, 1, fixed([0.99, 0, 0.75, 0.3, 0.6, 0.9, 0.2, 0.5]))).toBe('c');
    expect(chooseDart(pool, 500, 1, fixed([0.99, 0, 0.75, 0.3, 0.6, 0.9, 0.2, 0.5]))).toBe('a');
    // Nothing it thinks of helps (everything busts from 3 left): it still throws.
    expect(chooseDart(pool, 3, 1, fixed([0.99, 0, 0, 0.3, 0.6, 0.9]))).not.toBeNull();
    expect(chooseDart(pool, 500, 0.5, fixed([0.0]))).toBeNull();
    expect(chooseDart([], 500, 0.5, fixed([0.9]))).toBeNull();
    expect(dartsMissChance(0.2)).toBeGreaterThan(dartsMissChance(0.8));
    expect(dartsKnowsChance(0.8)).toBeGreaterThan(dartsKnowsChance(0.2));
  });

  it('a stronger seat wins more', () => {
    let strong = 0; let weak = 0;
    for (let seed = 1; seed <= 80; seed += 1) {
      const flip = seed % 2 === 0;
      const { state } = play(200 + seed, flip ? [0.15, 0.9] : [0.9, 0.15]);
      const table = engine.standings(state);
      if (table[0].place === table[1].place) continue;
      if (table[0].seat === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 2);
  });

  it('a person who lets three turns run out in the first leg has forfeited: a result, not a cancelled match', () => {
    const c = content(4);
    let state = engine.start(2, c, 5_000_000, ctx([false, true]));
    for (let step = 0; step < 200 && !engine.terminal(state); step += 1) state = engine.tick(state, c, state.deadline);
    expect(engine.terminal(state)).toBe('completed');
    expect(state.game.revealed).toBe(0);
    expect(engine.forfeited!(state)).toEqual([true, false]);
    expect(engine.standings(state).map((r) => [r.seat, r.place])).toEqual([[1, 1], [0, 2]]);
    expect(engine.participation!(state)[0]).toMatchObject({ attempted: 0, total: IDLE_LIMIT, scored: false });
    expect(engine.unitsPlayed!(state)).toBe(0);
    // Walking out in the first leg is the same; both gone is still nothing played.
    const fresh = engine.tick(engine.start(2, c, 6_000_000, ctx([false, false])), c, 6_000_000 + 3_000);
    const left = engine.seatsChanged(fresh, [{ seat: 0, change: 'leave' }], 6_010_000);
    expect([engine.terminal(left), engine.forfeited!(left)]).toEqual(['completed', [true, false]]);
    expect(engine.terminal(engine.seatsChanged(fresh, [{ seat: 0, change: 'leave' }, { seat: 1, change: 'leave' }], 6_010_000))).toBe('cancelled');
    // A seat that has checked out in the first leg keeps that leg when the other one walks out before its last dart.
    const opener = fresh.game.turn;
    const won = { ...fresh, game: { ...fresh.game, remaining: fresh.game.remaining.map((r, seat) => (seat === opener ? 0 : r)), finishing: [{ seat: opener, at: 0 }], turn: 1 - opener, round: [opener] } };
    const walked = engine.seatsChanged(won, [{ seat: 1 - opener, change: 'leave' }], 6_020_000);
    expect([engine.terminal(walked), engine.unitsPlayed!(walked)]).toEqual(['completed', 1]);
  });

  it('pay: from one leg in which somebody scored; half of own turns thrown; a loss needs a scoring dart or every turn thrown', () => {
    const game = RANKED_GAMES.darts501;
    const side = (result: 'win' | 'loss' | 'draw', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 300_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 12, 14, true), at(2)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 8, 10, true), at(1)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 2, 3, true), at(0))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 9, 20, true), at(2))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 12, 20, true), at(2)).rule).toBe('paid');
    // Three legs of darts thrown away on purpose by both: no leg counted, no draw money.
    expect(coinsFor(game, side('draw', 30, 30, false), at(0))).toEqual({ coins: 0, rule: 'participation' });
  });

  it('human vs bot: shared surname with two holders on the board asks human to choose while bot throws by pick cleanly', () => {
    const bothLegs = [
      { ...category('a', 'easy'), entries: [...category('a', 'easy').entries, { eid: 'p13', value: 25 }] },
      category('b', 'medium'), category('c', 'hard'),
    ];
    const c: Darts501Content = { pack: { legs: bothLegs, seed: 11 }, boards: bothLegs.map((l) => ({ ...boardFor(l), coverage: new Set([...boardFor(l).coverage, 'p13']) })) };
    let state = engine.start(2, c, 9_000_000, ctx([false, true], [null, 0.7]));
    state = engine.tick(state, c, state.deadline);
    while (state.game.phase === 'turn' && state.game.turn !== 0) state = engine.tick(state, c, state.deadline);
    const { epoch, attempts } = state.game;
    const amb = engine.apply(state, c, 0, { type: 'throw', epoch, attempt: attempts, text: 'Zorr' }, state.game.deadline - 5_000);
    expect(amb.error).toBeUndefined();
    expect(amb.state.game.turn).toBe(0);
    expect(amb.state.game.last?.v).toBe('ambiguous');
    expect(engine.view(amb.state, c, 0, 'en').last?.choices?.map((x) => x.label)).toEqual(['Bo Zorr', 'Yan Zorr']);
    const picked = engine.apply(amb.state, c, 0, { type: 'throw', epoch, attempt: amb.state.game.attempts, text: 'Yan Zorr', pick: 'p12' }, state.game.deadline - 4_000);
    expect(picked.state.game.last?.v).toBe('score');
    expect(picked.state.game.turn).toBe(1);
    const afterBot = engine.tick(picked.state, c, picked.state.deadline);
    expect(afterBot.game.thrown.length).toBeGreaterThanOrEqual(2);
  });
});
