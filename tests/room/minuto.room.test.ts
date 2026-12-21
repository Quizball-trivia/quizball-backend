import { describe, expect, it } from 'vitest';
import { MD_REVEAL_MS, MD_ROUNDS, MD_WINDOW_MS } from '../../src/modules/duel/engines/minuto.engine.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { exactMinuteChance, medianMinutesOff, minuteGuess, minutoOnlineEngine as engine } from '../../src/modules/room/games/minuto/minuto.room.js';
import { roomEngineFor } from '../../src/modules/room/room.registry.js';
import { isOnlineOnlyRoomGame, LOBBY_ROOM_GAMES } from '../../src/modules/room/room.types.js';
import { minuteOf, rawGoal } from '../minuto/fixtures.js';

// Invented goals only (tests/minuto/fixtures.ts): the repository is public.
const content = engine.parseContent({ rounds: Array.from({ length: MD_ROUNDS }, (_, r) => rawGoal('2026-10-01', r)) })!;
const real = (r: number) => minuteOf(r).base + minuteOf(r).added;
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 2_000_000;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  let state = engine.start(2, content, T + seed, ctx([true, true], skills));
  for (let step = 0; step < 200 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state;
}
const human = () => engine.start(2, content, T, ctx([false, false]));
const guess = (s: State, seat: number, minute: number, at = s.deadline - 5_000) => engine.apply(s, content, seat, { type: 'guess', round: s.game.inner.r, minute }, at);

describe('What Minute?: ranked table (a duel engine on the room runtime)', () => {
  it('is an online-only room game: the queue\'s engine, registered, never a friend room', () => {
    expect(onlineGame('minuto')?.engine).toBe(engine);
    expect(roomEngineFor('minuto', engine.version)?.version).toBe(engine.version);
    expect(isOnlineOnlyRoomGame('minuto')).toBe(true);
    expect(LOBBY_ROOM_GAMES).not.toContain('minuto');
    expect(LOBBY_ROOM_GAMES).toContain('tenable');
    expect(engine.parseContent({ rounds: [] })).toBeNull();
  });

  it('two computer seats play ten goals; the same match plays the same way from the same stored state', () => {
    const state = play(1, [0.5, 0.5]);
    expect(engine.terminal(state)).toBe('completed');
    expect(engine.unitsPlayed!(state)).toBe(10);
    for (const p of engine.participation!(state)) expect(p).toMatchObject({ attempted: 10, total: 10 });
    expect(engine.forfeited!(state)).toEqual([false, false]);
    // A finished match takes no more steps (the same object back).
    expect(engine.tick(state, content, state.deadline + 60_000)).toBe(state);
  });

  it('the window, the reveal and the early settle follow the duel\'s clock; nothing is due before the deadline', () => {
    let s = human();
    expect(s.game.deadline - T).toBe(MD_WINDOW_MS);
    expect(engine.tick(s, content, s.deadline - 1)).toBe(s);
    const first = guess(s, 0, 33);
    expect(first.error).toBeUndefined();
    expect(first.state.game.deadline).toBe(s.game.deadline);
    expect(guess(first.state, 0, 40).error).toBe('already_answered');
    const at = s.deadline - 4_000;
    s = guess(first.state, 1, 50, at).state;
    expect(s.game.inner.phase).toBe('reveal');
    expect(s.game.deadline).toBe(at + MD_REVEAL_MS);
    expect(guess(s, 0, 10, s.deadline).error).toBe('not_open');
    // An outage gives the open phase its own window again.
    expect(engine.afterOutage(s, content, 9_000_000).game.deadline).toBe(9_000_000 + MD_REVEAL_MS);
  });

  it('no view carries the minute, the other seat\'s guess, a plan or a strength before the reveal', () => {
    play(3, [0.8, 0.3], (state) => {
      expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
      for (const seat of [0, 1]) {
        const view = engine.view(state, content, seat, 'en') as { me: { guess: number | null }; settled: unknown };
        const raw = JSON.stringify(view);
        expect(raw).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"seed"|"draws"|"fingerprint"/);
        if (state.game.inner.phase === 'guess') {
          expect(view.settled).toBeNull();
          // (Earlier goals' answers are in `results`; the open goal's card carries no minute.)
          expect(JSON.stringify((view as unknown as { goal: unknown }).goal)).not.toMatch(/"minute"|"answer"/);
          expect((view as unknown as { results: unknown[] }).results).toHaveLength(state.game.inner.r);
          expect(view.me.guess).toBe(state.game.inner.guesses[seat]);
        }
      }
    });
  });

  it('a walk-out ends a ranked match at once: a forfeit after a goal, a cancelled match before one, nothing once the last answer is shown', () => {
    const fresh = human();
    const early = engine.seatsChanged(fresh, [{ seat: 0, change: 'leave' }], fresh.deadline - 1);
    expect([engine.terminal(early), engine.forfeited!(early)]).toEqual(['cancelled', [true, false]]);
    let s = guess(guess(fresh, 0, real(0)).state, 1, real(0) + 9).state;
    const left = engine.seatsChanged(s, [{ seat: 0, change: 'leave' }], s.deadline - 1);
    expect(engine.terminal(left)).toBe('completed');
    // The leaver had the points and still ranks last.
    expect(engine.standings(left).map((r) => [r.seat, r.place])).toEqual([[1, 1], [0, 2]]);
    expect(engine.forfeited!(left)).toEqual([true, false]);
    expect(engine.unitsPlayed!(left)).toBe(1);
    expect(engine.terminal(engine.seatsChanged(s, [{ seat: 0, change: 'leave' }, { seat: 1, change: 'leave' }], s.deadline - 1))).toBe('cancelled');
    expect(engine.terminal(engine.seatsChanged(s, [{ seat: 0, change: 'away' }], s.deadline - 1))).toBeNull();
    // Play to the last goal's reveal with seat 0 ahead, then seat 0 leaves: the score stands.
    for (let r = 1; r < MD_ROUNDS; r += 1) {
      s = engine.tick(s, content, s.deadline);
      s = guess(guess(s, 0, real(r)).state, 1, real(r) + 9).state;
    }
    expect(s.game.inner).toMatchObject({ phase: 'reveal', r: MD_ROUNDS - 1 });
    const after = engine.tick(engine.seatsChanged(s, [{ seat: 0, change: 'leave' }], s.deadline - 1), content, s.deadline);
    expect(engine.terminal(after)).toBe('completed');
    expect(engine.forfeited!(after)).toEqual([false, false]);
    expect(engine.standings(after)[0]).toMatchObject({ seat: 0, place: 1, points: 30 });
  });

  it('three goals without a guess forfeit (the duel\'s own rule), and the computer seat never idles out', () => {
    let s = engine.start(2, content, T, ctx([false, true]));
    for (let i = 0; i < 60 && !engine.terminal(s); i += 1) s = engine.tick(s, content, s.deadline);
    expect(engine.terminal(s)).toBe('completed');
    expect(engine.forfeited!(s)).toEqual([true, false]);
    expect(engine.unitsPlayed!(s)).toBe(3);
    expect(engine.apply(s, content, 1, { type: 'guess', round: 0, minute: 5 }, 0).error).toBe('bot_seat');
    for (let seed = 1; seed <= 60; seed += 1) expect(engine.forfeited!(play(40 + seed, [0.5, 0.5]))).toEqual([false, false]);
  });

  it('the computer seat guesses like people do at middle strength, closer the stronger it is, and a stronger seat wins more', () => {
    let seed = 77; const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const off: number[] = []; let exact = 0; let fives = 0;
    for (let i = 0; i < 20_000; i += 1) { const realMinute = 1 + Math.floor(rand() * 90); const g = minuteGuess(realMinute, 0.5, rand); expect(g).toBeGreaterThanOrEqual(1); expect(g).toBeLessThanOrEqual(130); off.push(Math.abs(g - realMinute)); if (g === realMinute) exact += 1; if (g % 5 === 0) fives += 1; }
    off.sort((a, b) => a - b);
    const at = (p: number) => off[Math.floor(p * off.length)];
    // People: off by 5 / 15 / 31 minutes at the quartiles, exact in 5%, a quarter of guesses multiples of five.
    expect(at(0.25)).toBeGreaterThanOrEqual(3); expect(at(0.25)).toBeLessThanOrEqual(8);
    expect(at(0.5)).toBeGreaterThanOrEqual(11); expect(at(0.5)).toBeLessThanOrEqual(19);
    expect(at(0.75)).toBeGreaterThanOrEqual(22); expect(at(0.75)).toBeLessThanOrEqual(40);
    expect(exact / off.length).toBeGreaterThan(0.03); expect(exact / off.length).toBeLessThan(0.09);
    expect(fives / off.length).toBeGreaterThan(0.25);
    expect(medianMinutesOff(0.8)).toBeLessThan(medianMinutesOff(0.2));
    expect(exactMinuteChance(0.8)).toBeGreaterThan(exactMinuteChance(0.2));
    let strong = 0; let weak = 0;
    for (let s = 1; s <= 120; s += 1) {
      const flip = s % 2 === 0;
      const table = engine.standings(play(600 + s, flip ? [0.2, 0.8] : [0.8, 0.2]));
      if (table[0].place === table[1].place) continue;
      if (table[0].seat === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 2);
  });

  it('pay: from five settled goals; half of them guessed; a loss needs a point or every goal guessed', () => {
    const game = RANKED_GAMES.minuto;
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: scored ? 2 : 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 200_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 10, 10, true), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 4, 4, true), at(4))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('win', 5, 5, true), at(5)).rule).toBe('paid');
    expect(coinsFor(game, side('loss', 10, 10, false), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('loss', 4, 10, false), at(10))).toEqual({ coins: 0, rule: 'participation' });
  });
});
