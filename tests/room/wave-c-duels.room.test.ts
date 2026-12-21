import { describe, expect, it } from 'vitest';
import { PD_ROUNDS } from '../../src/modules/duel/engines/pistas.engine.js';
import { UL_TIERS } from '../../src/modules/duel/engines/ultimo.engine.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { findChance, pistasOnlineEngine as clues } from '../../src/modules/room/games/pistas/pistas.room.js';
import { blankChance, ultimoOnlineEngine as ultimo } from '../../src/modules/room/games/ultimo/ultimo.room.js';
import { isOnlineOnlyRoomGame, LOBBY_ROOM_GAMES } from '../../src/modules/room/room.types.js';
import { pistasPack } from '../duel/duel-fixtures.js';
import { category, plainCategory } from '../ultimo/fixtures.js';

// Invented footballers and categories only (tests/duel/duel-fixtures.ts, tests/ultimo/fixtures.ts): the repository is public.
const cluesContent = clues.parseContent(pistasPack())!;
const ultimoContent = ultimo.parseContent({ rounds: UL_TIERS.map((difficulty, i) => (i === 0 ? { ...category('c0'), difficulty } : { ...plainCategory(`c${i}`, 8 + i), difficulty })) })!;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 12_000_000;

function run<E extends { start: (...a: never[]) => unknown; tick: (...a: never[]) => unknown; terminal: (s: never) => unknown }>(engine: E, content: unknown, seed: number, bots: boolean[], skills: [number, number], watch?: (s: never) => void) {
  const e = engine as unknown as { start: (n: number, c: unknown, t: number, x: unknown) => { deadline: number }; tick: (s: unknown, c: unknown, t: number) => { deadline: number }; terminal: (s: unknown) => string | null };
  let state = e.start(2, content, T + seed, ctx(bots, skills));
  for (let step = 0; step < 3_000 && !e.terminal(state); step += 1) {
    watch?.(state as never);
    const next = e.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state as never;
}

describe('Clues: ranked table (a duel engine on the room runtime)', () => {
  type S = ReturnType<typeof clues.start>;
  it('is online-only; two computer seats play ten rounds and never idle out; asking for a clue is not a turn played', () => {
    expect(onlineGame('pistas')?.engine).toBe(clues);
    expect(isOnlineOnlyRoomGame('pistas')).toBe(true);
    expect(LOBBY_ROOM_GAMES).not.toContain('pistas');
    for (let seed = 1; seed <= 30; seed += 1) {
      const state = run(clues, cluesContent, seed, [true, true], [0.5, 0.5]) as S;
      expect(clues.terminal(state)).toBe('completed');
      expect(clues.unitsPlayed!(state)).toBe(state.game.inner.results.length);
      expect(state.game.inner.results.length).toBeGreaterThanOrEqual(PD_ROUNDS - 4);
      expect(clues.forfeited!(state)).toEqual([false, false]);
      const scores = state.game.inner.scores;
      clues.participation!(state).forEach((p, seat) => {
        expect(p.scored).toBe(scores[seat] > 0);
        // Guesses only (here: right ones); a seat with no point answers for the rounds it had a chance in.
        expect(p.attempted).toBe(state.game.inner.results.filter((r) => r.winner === seat).length);
        if (!p.scored) expect(p.total).toBeGreaterThanOrEqual(1);
      });
    }
  });

  it('a person who only asks for clues quickly cannot idle the computer seat out, and a person who does nothing forfeits', () => {
    let state = clues.start(2, cluesContent, T, ctx([false, true]));
    for (let i = 0; i < 400 && !clues.terminal(state); i += 1) {
      const s = state.game.inner;
      // The person asks for the next clue a second into every window.
      if (s.phase === 'clue' && !s.seats[0].passed && !s.seats[0].locked) {
        const applied = clues.apply(state, cluesContent, 0, { type: 'pass', round: s.r, clue: s.n }, state.game.deadline - (state.game.ms - 1_000));
        if (!applied.error) { state = applied.state; continue; }
      }
      state = clues.tick(state, cluesContent, state.deadline);
    }
    expect(clues.terminal(state)).toBe('completed');
    expect(clues.forfeited!(state)).toEqual([false, false]);
    expect(clues.participation!(state)[0]).toMatchObject({ attempted: 0, scored: false });
    const idle = run(clues, cluesContent, 3, [false, true], [0.5, 0.5]) as S;
    expect(clues.forfeited!(idle)).toEqual([true, false]);
  });

  it('a person asking for every clue at once neither takes the computer seat\'s finds away nor adds to them', () => {
    // The first six rounds only: a match can end after them once nobody can catch up.
    // Start both paths from the same match. The duel has a separate random
    // seed for clue knowledge, so matching only the bot clock sampled unrelated opponents.
    const starts = Array.from({ length: 40 }, (_, i) =>
      clues.start(2, cluesContent, T + i + 1, ctx([false, true], [null, 0.95])));
    const wins = (quick: boolean): number => {
      let total = 0;
      for (const start of starts) {
        let state = structuredClone(start);
        for (let i = 0; i < 600 && !clues.terminal(state); i += 1) {
          const s = state.game.inner;
          // At once; or only after the computer seat has acted in this window.
          if (s.phase === 'clue' && !s.seats[0].passed && (quick || s.seats[1].passed)) {
            const at = quick ? Math.min(state.deadline, state.game.deadline - state.game.ms + 300) : state.deadline - 1;
            const applied = clues.apply(state, cluesContent, 0, { type: 'pass', round: s.r, clue: s.n }, at);
            if (!applied.error) { state = clues.tick(applied.state, cluesContent, at); continue; }
          }
          state = clues.tick(state, cluesContent, state.deadline);
        }
        total += state.game.inner.results.slice(0, 6).filter((r) => r.winner === 1).length;
      }
      return total;
    };
    const [slow, quick] = [wins(false), wins(true)];
    expect(slow).toBeGreaterThan(24);
    expect(quick).toBe(slow);
  });

  it('no view shows a clue not opened yet, the answer, or anything of the plans; strength shifts the chance', () => {
    run(clues, cluesContent, 5, [true, true], [0.9, 0.2], (state: S) => {
      expect(clues.publicDeadline!(state)).toBe(state.game.deadline);
      const s = state.game.inner;
      const view = clues.view(state, cluesContent, 0, 'en') as { clues: unknown[]; settled: unknown };
      expect(JSON.stringify(view)).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"seed"|"counts"|"accepted"/);
      if (s.phase === 'clue') { expect(view.clues).toHaveLength(s.n); expect(view.settled).toBeNull(); }
    });
    expect(findChance(0.9, 4)).toBeGreaterThan(findChance(0.1, 4));
    expect(findChance(0.5, 1)).toBe(0);
  });
});

describe('Último: ranked table (a duel engine on the room runtime)', () => {
  type S = ReturnType<typeof ultimo.start>;
  it('is online-only; two computer seats play to three categories; places without points; turns counted by names taken', () => {
    expect(onlineGame('ultimo')?.engine).toBe(ultimo);
    expect(isOnlineOnlyRoomGame('ultimo')).toBe(true);
    for (let seed = 1; seed <= 30; seed += 1) {
      const state = run(ultimo, ultimoContent, seed, [true, true], [0.5, 0.5]) as S;
      expect(ultimo.terminal(state)).toBe('completed');
      expect(ultimo.unitsPlayed!(state)).toBeGreaterThanOrEqual(3);
      expect(ultimo.standings(state).map((r) => r.points)).toEqual([0, 0]);
      const named = state.game.inner.results.reduce((sum, r) => [sum[0] + r.named[0], sum[1] + r.named[1]], [0, 0]);
      ultimo.participation!(state).forEach((p, seat) => { expect(p.attempted).toBe(named[seat]); expect(p.total).toBeGreaterThanOrEqual(p.attempted); expect(p.scored).toBe(named[seat] > 0); });
    }
    expect(blankChance(0.5)).toBeCloseTo(0.2, 2);
    expect(blankChance(0.9)).toBeLessThan(blankChance(0.1));
  });

  it('a person who never types loses on the clock having named nobody; a 2–0 leader keeps the match when the other walks out', () => {
    const state = run(ultimo, ultimoContent, 7, [false, true], [0.5, 0.5]) as S;
    expect(ultimo.terminal(state)).toBe('completed');
    expect(ultimo.participation!(state)[0]).toMatchObject({ attempted: 0, scored: false });
    // Two categories won by seat 1 on the clock, then seat 0 leaves: seat 1 has played a match; the other way round it has not.
    let mid = ultimo.start(2, ultimoContent, T, ctx([false, false]));
    while (mid.game.inner.results.length < 2 && !ultimo.terminal(mid)) mid = ultimo.tick(mid, ultimoContent, mid.deadline);
    const leader = [0, 1].find((seat) => mid.game.inner.results.filter((r) => r.winner === seat).length === 2);
    if (leader !== undefined) {
      expect(ultimo.unitsPlayed!(ultimo.seatsChanged(mid, [{ seat: 1 - leader, change: 'leave' }], mid.deadline - 1))).toBe(3);
      expect(ultimo.unitsPlayed!(ultimo.seatsChanged(mid, [{ seat: leader, change: 'leave' }], mid.deadline - 1))).toBe(2);
    }
  });

  it('no view lists the members nobody has said, nor anything of the plans', () => {
    run(ultimo, ultimoContent, 9, [true, true], [0.8, 0.3], (state: S) => {
      const view = ultimo.view(state, ultimoContent, 0, 'en') as { phase: string; missing: unknown };
      expect(JSON.stringify(view)).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"seed"|"counts"/);
      if (view.phase === 'turn') expect(view.missing).toBeNull();
    });
  });
});

describe('wave C duel games: pay', () => {
  it('Clues from five rounds, Último from three categories; a loss needs a real act of the seat\'s own', () => {
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 300_000, units, repeatFactor: 1 });
    expect(coinsFor(RANKED_GAMES.pistas, side('win', 3, 3, true), at(10)).rule).toBe('paid');
    expect(coinsFor(RANKED_GAMES.pistas, side('win', 2, 2, true), at(4))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(RANKED_GAMES.pistas, side('loss', 0, 10, false), at(10))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(RANKED_GAMES.ultimo, side('win', 9, 10, true), at(3)).rule).toBe('paid');
    expect(coinsFor(RANKED_GAMES.ultimo, side('loss', 0, 3, false), at(3))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(RANKED_GAMES.ultimo, side('loss', 5, 8, true), at(4)).rule).toBe('paid');
  });
});
