import { describe, expect, it } from 'vitest';
import { BM_ROUNDS } from '../../src/modules/duel/engines/buscaminas.engine.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { buscaminasOnlineEngine as engine, mineChance } from '../../src/modules/room/games/buscaminas/buscaminas.room.js';
import { isOnlineOnlyRoomGame, LOBBY_ROOM_GAMES } from '../../src/modules/room/room.types.js';
import { buscaminasPack } from '../duel/duel-fixtures.js';

// Invented categories only (tests/duel/duel-fixtures.ts): the repository is public.
const content = engine.parseContent(buscaminasPack())!;
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 4_000_000;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  let state = engine.start(2, content, T + seed, ctx([true, true], skills));
  for (let step = 0; step < 600 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state;
}

describe('Football Minesweeper: ranked table (a duel engine on the room runtime)', () => {
  it('is an online-only room game; two computer seats play ten categories, every card picked by hand', () => {
    expect(onlineGame('buscaminas')?.engine).toBe(engine);
    expect(isOnlineOnlyRoomGame('buscaminas')).toBe(true);
    expect(LOBBY_ROOM_GAMES).not.toContain('buscaminas');
    const state = play(1, [0.5, 0.5]);
    expect(engine.terminal(state)).toBe('completed');
    // All ten categories, or fewer once nobody could catch up.
    expect(engine.unitsPlayed!(state)).toBe(state.game.inner.results.length);
    expect(state.game.inner.results.length).toBeGreaterThanOrEqual(BM_ROUNDS - 3);
    for (const p of engine.participation!(state)) { expect(p.total).toBeGreaterThan(5); expect(p.attempted).toBe(p.total); }
    expect(engine.forfeited!(state)).toEqual([false, false]);
  });

  it('no view says which unpicked card fits, and nothing of the plans reaches it', () => {
    play(2, [0.8, 0.3], (state) => {
      expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
      for (const seat of [0, 1]) {
        const view = engine.view(state, content, seat, 'en') as { phase: string; cards: Array<{ pick: unknown; fits: boolean | null }> };
        expect(JSON.stringify(view)).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"seed"|"draws"|"counts"|"ok"/);
        if (view.phase === 'turn') for (const card of view.cards) if (!card.pick) expect(card.fits).toBeNull();
      }
    });
  });

  it('the clock\'s picks are a seat\'s turns but not its own picks; two run-out turns in a row forfeit', () => {
    // A person who never picks against the computer seat.
    let state = engine.start(2, content, T, ctx([false, true]));
    for (let i = 0; i < 80 && !engine.terminal(state); i += 1) state = engine.tick(state, content, state.deadline);
    expect(engine.terminal(state)).toBe('completed');
    expect(engine.forfeited!(state)).toEqual([true, false]);
    const mine = engine.participation!(state)[0];
    expect(mine.attempted).toBe(0);
    expect(mine.total).toBeGreaterThanOrEqual(1);
    expect(engine.apply(state, content, 1, { type: 'pick', round: 0, at: 0, cardId: 'x' }, 0).error).toBeDefined();
  });

  it('a walk-out: a forfeit after a category was played, a cancelled match before', () => {
    const fresh = engine.start(2, content, T, ctx([false, false]));
    const early = engine.seatsChanged(fresh, [{ seat: 1, change: 'leave' }], T + 1_000);
    expect([engine.terminal(early), engine.forfeited!(early)]).toEqual(['cancelled', [false, true]]);
    let state = play(9, [0.5, 0.5]);
    // Rebuild a mid-match state: play until one category is done.
    state = engine.start(2, content, T + 9, ctx([true, true]));
    while (state.game.inner.results.length < 1) state = engine.tick(state, content, state.deadline);
    const left = engine.seatsChanged(state, [{ seat: 0, change: 'leave' }], state.deadline - 1);
    expect(engine.terminal(left)).toBe('completed');
    expect(engine.standings(left).map((r) => [r.seat, r.place])).toEqual([[1, 1], [0, 2]]);
    expect(engine.forfeited!(left)).toEqual([true, false]);
  });

  it('a stronger seat hits fewer mines and wins more; the middle follows people\'s rates by difficulty', () => {
    expect(mineChance(0.5, 'easy')).toBeCloseTo(0.074, 3);
    expect(mineChance(0.5, 'hard')).toBeGreaterThan(mineChance(0.5, 'easy'));
    expect(mineChance(0.9, 'medium')).toBeLessThan(mineChance(0.1, 'medium'));
    let strong = 0; let weak = 0;
    for (let s = 1; s <= 120; s += 1) {
      const flip = s % 2 === 0;
      const table = engine.standings(play(700 + s, flip ? [0.1, 0.9] : [0.9, 0.1]));
      if (table[0].place === table[1].place) continue;
      if (table[0].seat === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 1.5);
  });

  it('pay: from five categories; half of own turns by hand; a loss needs a point or every turn by hand', () => {
    const game = RANKED_GAMES.buscaminas;
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: scored ? 4 : 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 300_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 30, 30, true), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 12, 12, true), at(4))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 10, 30, true), at(10))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 30, 30, false), at(10)).rule).toBe('paid');
  });
});
