import { describe, expect, it } from 'vitest';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { NAME_CHAIN_ONLINE_VERSION, nameChainOnlineEngine as engine, noNameChance } from '../../src/modules/room/games/name-chain/name-chain.bot.js';
import type { NameChainContent } from '../../src/modules/room/games/name-chain/name-chain.engine.js';

// Invented footballers only: the repository is public. 400 two-part names over ten letters, so every letter has many answers.
const SYL = ['Bar', 'Dev', 'Kol', 'Lun', 'Mar', 'Nor', 'Ros', 'Sel', 'Tam', 'Vor'];
const END = ['ib', 'ad', 'ok', 'el', 'am', 'on', 'ir', 'os', 'ut', 'av'];
const ROWS: UniversePlayer[] = Array.from({ length: 400 }, (_, i) => {
  const name = `${SYL[i % 10]}${'aeiou'[i % 5]}x${Math.floor(i / 10)} ${SYL[(i * 3 + 1) % 10]}${END[(i * 7 + Math.floor(i / 10)) % 10]}`;
  return { pid: `p-${i}`, name, game: name.split(' ').pop()!, fame: 100 - (i % 60), aliases: [] };
});
const universe = buildUniverse('rel-nc', ROWS);
const content = (seed: number): NameChainContent => ({ pack: { release: 'rel-nc', seed }, universe });
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 8_000_000;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  const c = content(seed);
  let state = engine.start(2, c, T + seed, ctx([true, true], skills));
  for (let step = 0; step < 2_000 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, c, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state;
}

describe('Name Chain: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats play to three rounds, turns counted', () => {
    expect(engine.version).toBe(NAME_CHAIN_ONLINE_VERSION);
    expect(onlineGame('name_chain')?.engine.version).toBe(NAME_CHAIN_ONLINE_VERSION);
    const state = play(1, [0.5, 0.5]);
    expect(engine.terminal(state)).toBe('completed');
    expect(engine.unitsPlayed!(state)).toBeGreaterThanOrEqual(3);
    const [a, b] = engine.participation!(state);
    // Every accepted name and every lost turn is a turn had; a computer seat that says nothing has not tried that turn.
    expect(a.total! + b.total!).toBe(state.game.answers[0] + state.game.answers[1] + state.game.roundsWon);
    expect(a.attempted).toBe(state.game.answers[0]);
    // The rated outcome is given places only (a round can be won without naming anyone).
    expect(engine.standings(state).map((r) => r.points)).toEqual([0, 0]);
    expect(play(4, [0.7, 0.2])).toEqual(play(4, [0.7, 0.2]));
  });

  it('answers only on its own turn, after seconds, with a name the judge takes; nothing of the plans reaches a view', () => {
    let accepted = 0;
    const state = play(6, [0.9, 0.9], (s) => {
      expect(engine.publicDeadline!(s)).toBe(s.game.deadline);
      for (const seat of [0, 1]) expect(JSON.stringify(engine.view(s, content(6), seat, 'en'))).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"had"|"tried"/);
      s.bots.plans.forEach((plan, seat) => {
        if (!plan) return;
        expect(s.game.phase).toBe('turn');
        expect(s.game.turn).toBe(seat);
        expect(plan.at - (s.game.deadline - 10_000)).toBeGreaterThanOrEqual(2_000);
        expect(s.game.deadline - plan.at).toBeGreaterThanOrEqual(1_200);
      });
    });
    accepted = state.game.answers[0] + state.game.answers[1];
    expect(accepted).toBeGreaterThan(6);
    // No refused name was ever said by a computer seat (a refusal would leave an attempt behind at a lost turn).
    expect(state.game.last === null || state.game.last.kind === 'ok').toBe(true);
  });

  it('the middle of the ladder misses a turn as often as people do; a stronger seat wins more', () => {
    expect(noNameChance(0.5)).toBeCloseTo(0.19, 2);
    expect(noNameChance(0.9)).toBeLessThan(noNameChance(0.1));
    let strong = 0; let weak = 0; let rounds = 0; let names = 0;
    for (let s = 1; s <= 100; s += 1) {
      const flip = s % 2 === 0;
      const state = play(900 + s, flip ? [0.15, 0.85] : [0.85, 0.15]);
      const table = engine.standings(state);
      if (table[0].place !== table[1].place) { if (table.find((r) => r.place === 1)!.seat === (flip ? 1 : 0)) strong += 1; else weak += 1; }
    }
    for (let s = 1; s <= 100; s += 1) { const state = play(2_000 + s, [0.5, 0.5]); rounds += state.game.roundsWon; names += state.game.answers[0] + state.game.answers[1]; }
    expect(strong).toBeGreaterThan(weak * 2);
    // People: 4.2 accepted names a round.
    expect(names / rounds).toBeGreaterThan(3.2);
    expect(names / rounds).toBeLessThan(5.4);
  });

  it('a person who never types loses every turn on the clock and has tried none; a walk-out forfeits', () => {
    const c = content(11);
    let state = engine.start(2, c, T, ctx([false, true]));
    for (let i = 0; i < 400 && !engine.terminal(state); i += 1) state = engine.tick(state, c, state.deadline);
    expect(engine.terminal(state)).toBe('completed');
    const mine = engine.participation!(state)[0];
    expect(mine.attempted).toBe(0);
    expect(mine.total).toBeGreaterThanOrEqual(3);
    expect(mine.scored).toBe(false);
    // Typing junk (or passing after it) is not playing: a turn counts as tried only when a name was taken.
    let junk = engine.tick(engine.start(2, c, T, ctx([false, false])), c, T + 3_000);
    const onTurn = junk.game.turn;
    junk = engine.apply(junk, c, onTurn, { type: 'answer', epoch: junk.game.epoch, attempt: 0, text: 'x' }, T + 4_000).state;
    junk = engine.apply(junk, c, onTurn, { type: 'pass', epoch: junk.game.epoch }, T + 5_000).state;
    expect(engine.participation!(junk)[onTurn]).toMatchObject({ attempted: 0, total: 1, scored: false });
    expect(engine.participation!(junk)[1 - onTurn].scored).toBe(false);
    const fresh = engine.tick(engine.start(2, c, T, ctx([false, false])), c, T + 3_000);
    const left = engine.seatsChanged(fresh, [{ seat: 0, change: 'leave' }], T + 4_000);
    expect([engine.terminal(left), engine.forfeited!(left)]).toEqual(['cancelled', [true, false]]);
  });

  it('pay: from three rounds won (or two won by the seat that stayed); half of own turns tried; a loss needs a name or every turn tried', () => {
    const game = RANKED_GAMES.name_chain;
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: scored ? 1 : 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 100_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 9, 10, true), at(3)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 4, 4, true), at(2))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('win', 4, 4, true), at(3)).rule).toBe('paid');
    // A 2–0 leader whose opponent walks out has played a match; a 1–1 table has not.
    const c = content(21);
    const mid = engine.tick(engine.start(2, c, T, ctx([false, false])), c, T + 3_000);
    const led = { ...mid, game: { ...mid.game, points: [2, 0], roundsWon: 2 } };
    expect(engine.unitsPlayed!(engine.seatsChanged(led, [{ seat: 1, change: 'leave' }], T + 4_000))).toBe(3);
    expect(engine.unitsPlayed!(engine.seatsChanged(led, [{ seat: 0, change: 'leave' }], T + 4_000))).toBe(2);
    expect(engine.unitsPlayed!({ ...mid, game: { ...mid.game, points: [1, 1], roundsWon: 2 } })).toBe(2);
    expect(coinsFor(game, side('loss', 0, 3, false), at(3))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 5, 8, true), at(4)).rule).toBe('paid');
  });
});
