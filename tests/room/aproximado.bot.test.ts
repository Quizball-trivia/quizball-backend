import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { APROXIMADO_ONLINE_VERSION, aproximadoOnlineEngine as engine, exactChance, guessAt, guessFor, medianError, wildChance } from '../../src/modules/room/games/aproximado/aproximado.bot.js';
import { validGuess } from '../../src/modules/room/games/aproximado/aproximado.engine.js';
import type { AproximadoContent } from '../../src/modules/room/room.types.js';

// Invented questions only: the repository is public.
const text = (t: string) => ({ en: t, es: t, ka: t, tr: t });
const VALUES: Array<[number, number, number]> = [[42, 0, 0], [7.5, 1, 0.5], [180, 0, 2], [3, 0, 0], [61000, 0, 500], [12.3, 1, 0.2], [95, 0, 1], [1.84, 2, 0.02], [28, 0, 0], [640, 0, 10]];
const content: AproximadoContent = { questions: VALUES.map(([value, precision, exactWithin], i) => ({ id: `inv-${i}`, kind: 'goals', prompt: text(`Invented figure ${i}?`), unit: text('units'), precision, exactWithin, value, difficulty: 'easy' })) } as never;
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  let state = engine.start(2, content, 1_000_000 + seed, ctx([true, true], skills));
  for (let step = 0; step < 300 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state;
}

describe('Closest Wins: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats play ten rounds', () => {
    expect(engine.version).toBe(APROXIMADO_ONLINE_VERSION);
    expect(onlineGame('aproximado')?.engine.version).toBe(APROXIMADO_ONLINE_VERSION);
    const state = play(2, [0.5, 0.5]);
    expect(engine.terminal(state)).toBe('completed');
    expect(engine.unitsPlayed!(state)).toBe(10);
    for (const p of engine.participation!(state)) { expect(p.total).toBe(10); expect(p.attempted).toBeGreaterThanOrEqual(7); }
  });

  it('the same match plays the same way again; no guess, plan or strength reaches a view before the reveal', () => {
    expect(play(5, [0.7, 0.3])).toEqual(play(5, [0.7, 0.3]));
    play(6, [0.7, 0.3], (state) => {
      expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
      for (const seat of [0, 1]) {
        const view = engine.view(state, content, seat, 'en') as { myGuess: number | null; reveal: unknown; question: Record<string, unknown> };
        const raw = JSON.stringify(view);
        expect(raw).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"exactWithin"/);
        if (state.game.phase === 'guess') {
          expect(view.reveal).toBeNull();
          expect(view.question).not.toHaveProperty('value');
          // Only the seat's own guess, never the other one's.
          expect(view.myGuess).toBe(state.game.guesses[seat]);
        }
      }
    });
  });

  it('every guess is one the game accepts, typed as a round figure, seconds into the round', () => {
    let seed = 99; const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (const [value, precision] of VALUES) for (let i = 0; i < 400; i += 1) {
      const g = guessFor(value, precision, 0.5, rand);
      expect(validGuess(g, precision)).toBe(true);
    }
    play(7, [0.9, 0.1], (state) => state.bots.plans.forEach((plan) => {
      if (!plan) return;
      expect(state.game.phase).toBe('guess');
      expect(state.game.deadline - plan.at).toBeGreaterThanOrEqual(1_500);
      expect(plan.at - (state.game.deadline - 20_000)).toBeGreaterThanOrEqual(state.game.missed.some((m) => m > 0) ? 1_200 : 4_000);
    }));
    // It never goes idle (two rounds in a row without a guess), whatever the seed.
    for (let seed = 1; seed <= 150; seed += 1) play(500 + seed, [0.5, 0.5], (state) => expect(Math.max(...state.game.missed)).toBeLessThan(2));
  });

  it('a seat of middle strength guesses like people do in real rooms; a stronger one is closer and wins more', () => {
    let seed = 4242; const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const errors: number[] = []; let exact = 0;
    for (let i = 0; i < 20_000; i += 1) { const g = guessFor(1000, 0, 0.5, rand); const e = Math.min(1, Math.abs(g - 1000) / 1000); errors.push(e); if (g === 1000) exact += 1; }
    errors.sort((a, b) => a - b);
    const at = (p: number) => errors[Math.floor(p * errors.length)];
    // People: 5% / 25% / 57% off at the quartiles, exact in 5%, 100% or more off in 11%.
    expect(at(0.25)).toBeGreaterThan(0.03); expect(at(0.25)).toBeLessThan(0.12);
    expect(at(0.5)).toBeGreaterThan(0.18); expect(at(0.5)).toBeLessThan(0.33);
    expect(at(0.75)).toBeGreaterThan(0.42); expect(at(0.75)).toBeLessThan(0.75);
    expect(exact / errors.length).toBeGreaterThan(0.03); expect(exact / errors.length).toBeLessThan(0.08);
    expect(medianError(0.8)).toBeLessThan(medianError(0.2));
    expect(exactChance(0.8)).toBeGreaterThan(exactChance(0.2));
    expect(wildChance(0.8)).toBeLessThan(wildChance(0.2));
    let strong = 0; let weak = 0;
    for (let s = 1; s <= 120; s += 1) {
      const flip = s % 2 === 0;
      const table = engine.standings(play(300 + s, flip ? [0.2, 0.8] : [0.8, 0.2]));
      if (table[0].place === table[1].place) continue;
      if (table[0].seat === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 2);
  });

  it('types a height, a year and a season\'s points that make sense, as people do; other kinds as before', () => {
    let seed = 77; const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const guesses = (kind: string, en: string, unit: string, value: number, skill = 0.5) => Array.from({ length: 3_000 }, () => guessAt({ kind, value, precision: 0, prompt: text(en), unit: text(unit) } as never, skill, rand));
    const missOf = (all: number[], value: number) => all.map((g) => Math.abs(g - value)).sort((a, b) => a - b)[all.length / 2]!;
    const heights = guesses('height', 'How tall is Vexor Dru?', 'cm', 184);
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(160); expect(Math.max(...heights)).toBeLessThanOrEqual(205);
    expect(missOf(heights, 184)).toBeGreaterThanOrEqual(2); expect(missOf(heights, 184)).toBeLessThanOrEqual(6);
    const years = guesses('year', 'In which year was the Moon Cup first played?', '', 1994);
    expect(Math.min(...years)).toBeGreaterThanOrEqual(1975); expect(Math.max(...years)).toBeLessThanOrEqual(2015);
    const points = guesses('points', 'How many points did Moon Rovers get?', 'points', 88);
    expect(Math.min(...points)).toBeGreaterThanOrEqual(40); expect(Math.max(...points)).toBeLessThanOrEqual(105);
    // A stronger seat is closer here too.
    expect(missOf(guesses('height', 'How tall is Vexor Dru?', 'cm', 184, 0.9), 184)).toBeLessThan(missOf(guesses('height', 'How tall is Vexor Dru?', 'cm', 184, 0.1), 184));
    // Fees and goals are missed by a share of the number, as before.
    expect(Math.max(...guesses('fee', 'For how much?', '€M', 60))).toBeGreaterThan(120);
  });

  it('a person against the computer seat: rounds guessed are counted; a walk-out after a round is a result, before any round a cancelled match', () => {
    let state = engine.start(2, content, 3_000_000, ctx([false, true]));
    state = engine.tick(state, content, state.deadline);
    expect(engine.terminal(engine.seatsChanged(state, [{ seat: 0, change: 'leave' }], state.deadline - 1))).toBe('cancelled');
    // Round 1 guessed, round 2 left to the clock.
    state = engine.apply(state, content, 0, { type: 'guess', round: 0, value: 40 }, state.game.deadline - 10_000).state;
    for (let i = 0; i < 40 && state.game.results.length < 2; i += 1) state = engine.tick(state, content, state.deadline);
    expect(engine.participation!(state)[0]).toMatchObject({ attempted: 1, total: 2 });
    const left = engine.seatsChanged(state, [{ seat: 0, change: 'leave' }], state.deadline - 1);
    expect(engine.terminal(left)).toBe('completed');
    expect(engine.standings(left).find((r) => r.seat === 0)!.place).toBe(2);
    expect(engine.unitsPlayed!(left)).toBe(2);
    expect(engine.apply(state, content, 1, { type: 'guess', round: state.game.round, value: 1 }, 0).error).toBe('bot_seat');
  });

  it('pay: from five revealed rounds; half of the rounds guessed; a loss needs a point or every round guessed', () => {
    const game = RANKED_GAMES.aproximado;
    const side = (result: 'win' | 'loss' | 'draw', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: scored ? 3 : 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 200_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 10, 10, true), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 4, 4, true), at(4))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('win', 5, 5, true), at(5)).rule).toBe('paid');
    expect(coinsFor(game, side('loss', 4, 10, true), at(10))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 10, 10, false), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('draw', 0, 10, false), at(10))).toEqual({ coins: 0, rule: 'participation' });
  });
});
