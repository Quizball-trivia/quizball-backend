import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { CONEXIONES_ONLINE_VERSION, conexionesOnlineEngine as engine, groupFoundChance, linkNamedChance } from '../../src/modules/room/games/conexiones/conexiones.bot.js';
import { INTRO_MS, type ConexionesContent } from '../../src/modules/room/games/conexiones/conexiones.engine.js';
import type { CxBoard } from '../../src/modules/room/games/conexiones/conexiones.rules.js';

// Invented players and links only (the repo is public).
const L = (s: string) => ({ en: s, es: s, ka: s, tr: s, ru: s });
const tid = (b: number, i: number) => `t${String(b).padStart(2, '0')}${String(i).padStart(2, '0')}xyz`.slice(0, 8);
const board = (b: number, difficulty: CxBoard['difficulty']): CxBoard => ({
  id: `test-${b}`, difficulty,
  tiles: Array.from({ length: 16 }, (_, i) => ({ id: tid(b, i), player: `p-${b}-${i}`, name: { en: `Invented ${b}-${i}`, ka: `ka ${b}-${i}`, ru: `ru ${b}-${i}` }, portrait: null })),
  groups: [0, 1, 2, 3].map((g) => ({ id: `g${b}-${g}`, tier: (g + 1) as 1 | 2 | 3 | 4, key: `club:invented-${b}-${g}`, link: L(`Link ${b}-${g}`), decoys: [1, 2, 3].map((d) => L(`Decoy ${b}-${g}-${d}`)), members: [0, 1, 2, 3].map((m) => tid(b, g * 4 + m)) })),
});
const content: ConexionesContent = { first: 0, boards: [0, 1, 2, 3, 4].map((b) => ({ board: board(b, (['easy', 'medium', 'medium', 'medium', 'hard'] as const)[b]), order: Array.from({ length: 16 }, (_, i) => tid(b, 15 - i)), options: [2, 0, 3, 1] })) };
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 9_000_000;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  let state = engine.start(2, content, T + seed, ctx([true, true], skills));
  for (let step = 0; step < 800 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state;
}

describe('Football Connections: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats play five boards, every move their own, never a forfeit', () => {
    expect(engine.version).toBe(CONEXIONES_ONLINE_VERSION);
    expect(onlineGame('conexiones')?.engine.version).toBe(CONEXIONES_ONLINE_VERSION);
    for (let seed = 1; seed <= 25; seed += 1) {
      const state = play(seed, [0.5, 0.5]);
      expect(engine.terminal(state)).toBe('completed');
      expect(state.game.end).toEqual({ reason: 'score', loser: null });
      expect(engine.unitsPlayed!(state)).toBe(5);
      for (const p of engine.participation!(state)) { expect(p.total).toBeGreaterThan(5); expect(p.attempted).toBe(p.scored ? p.total : p.total! - 1); }
      expect(engine.forfeited!(state)).toEqual([false, false]);
    }
    expect(play(3, [0.8, 0.2])).toEqual(play(3, [0.8, 0.2]));
  });

  it('never repeats a four on a board, moves only on its turn, and nothing of the plans or the groups reaches a view early', () => {
    play(7, [0.9, 0.1], (state) => {
      const g = state.game;
      const keys = g.tries.flatMap((t) => (t.ids ? [[...t.ids].sort().join('|')] : []));
      expect(new Set(keys).size).toBe(keys.length);
      state.bots.plans.forEach((plan, seat) => { if (plan) { expect(g.turn).toBe(seat); expect(g.deadline - plan.at).toBeGreaterThanOrEqual(2_000); } });
      for (const seat of [0, 1]) {
        const view = engine.view(state, content, seat, 'en') as { phase: string; out: Array<{ id: string }> };
        const raw = JSON.stringify(view);
        expect(raw).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"had"|"made"/);
        // Only groups already out are named.
        if (view.phase === 'turn') expect(view.out.length).toBe(g.out.length);
      }
    });
  });

  it('the middle of the ladder finds a group as often as people do; a stronger seat wins more', () => {
    expect(groupFoundChance(0.5, 'hard')).toBeCloseTo(0.14, 2);
    expect(groupFoundChance(0.9, 'medium')).toBeGreaterThan(groupFoundChance(0.1, 'medium'));
    expect(linkNamedChance(0.5)).toBeCloseTo(0.5, 2);
    let strong = 0; let weak = 0;
    for (let s = 1; s <= 120; s += 1) {
      const flip = s % 2 === 0;
      const table = engine.standings(play(300 + s, flip ? [0.1, 0.9] : [0.9, 0.1]));
      if (table[0].place === table[1].place) continue;
      if (table.find((r) => r.place === 1)!.seat === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 2);
  });

  it('a person who never moves forfeits after two run-outs; a walk-out ends the table at once, also while the other seat is away', () => {
    let state = engine.start(2, content, T, ctx([false, true]));
    for (let i = 0; i < 60 && !engine.terminal(state); i += 1) state = engine.tick(state, content, state.deadline);
    expect(engine.terminal(state)).toBe('completed');
    expect(engine.forfeited!(state)).toEqual([true, false]);
    expect(engine.participation!(state)[0]).toMatchObject({ attempted: 0, total: 2, scored: false });
    const two = engine.tick(engine.start(2, content, T, ctx([false, false])), content, T + INTRO_MS);
    const away = engine.seatsChanged(two, [{ seat: 1, change: 'away' }], T + 5_000);
    expect(engine.terminal(away)).toBeNull();
    const gone = engine.seatsChanged(away, [{ seat: 0, change: 'leave' }], T + 6_000);
    expect([engine.terminal(gone), engine.forfeited!(gone)]).toEqual(['completed', [true, false]]);
    expect(engine.standings(gone).find((r) => r.seat === 1)!.place).toBe(1);
    expect(engine.unitsPlayed!(gone)).toBe(0);
    expect(engine.terminal(engine.seatsChanged(two, [{ seat: 0, change: 'leave' }, { seat: 1, change: 'leave' }], T + 6_000))).toBe('cancelled');
    // Any four can be clicked: a seat without a point is never "every turn played" (a loss pays only with a point).
    const wrongFour = [tid(0, 0), tid(0, 1), tid(0, 4), tid(0, 5)];
    const clicked = engine.apply(two, content, two.game.turn, { type: 'try', board: 0, n: 0, ids: wrongFour }, T + 9_000).state;
    expect(engine.participation!(clicked)[two.game.turn]).toMatchObject({ attempted: 1, total: 2, scored: false });
    const found = engine.apply(two, content, two.game.turn, { type: 'try', board: 0, n: 0, ids: [0, 1, 2, 3].map((i) => tid(0, i)) }, T + 9_000).state;
    expect(engine.participation!(found)[two.game.turn]).toMatchObject({ attempted: 1, total: 1, scored: true });
    // The last board on screen: leaving changes nothing, and a board with every group out counts whatever the phase.
    const full = play(2, [0.5, 0.5], undefined);
    const lastReveal = { ...full, game: { ...full.game, phase: 'reveal' as const, end: null } };
    const after = engine.seatsChanged(lastReveal, [{ seat: 0, change: 'leave' }], T);
    expect([engine.terminal(after), engine.forfeited!(after), engine.unitsPlayed!(after)]).toEqual(['completed', [false, false], 5]);
  });

  it('pay: from three boards played; half of own moves made; a loss needs a point', () => {
    const game = RANKED_GAMES.conexiones;
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: scored ? 2 : 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 400_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 20, 20, true), at(5)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 8, 8, true), at(2))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 20, 21, false), at(5))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 20, 20, true), at(5)).rule).toBe('paid');
    expect(coinsFor(game, side('loss', 5, 20, false), at(5))).toEqual({ coins: 0, rule: 'participation' });
  });
});
