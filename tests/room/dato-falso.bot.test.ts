import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { DATO_FALSO_ONLINE_VERSION, datoFalsoOnlineEngine as engine, fakeFoundChance } from '../../src/modules/room/games/dato-falso/dato-falso.bot.js';
import type { DatoFalsoContent } from '../../src/modules/room/games/dato-falso/dato-falso.engine.js';
import type { DfCard } from '../../src/modules/room/games/dato-falso/dato-falso.rules.js';

// Invented players and clubs only (the repo is public).
const L = (s: string) => ({ en: s, es: s, ka: s, tr: s, ru: s });
const ORDER: DfCard['difficulty'][] = ['easy', 'medium', 'easy', 'medium', 'hard', 'medium', 'easy', 'hard', 'medium', 'hard'];
const card = (i: number): DfCard => ({
  id: `test-${i}`, category: 'clubs', difficulty: ORDER[i], player: { id: `p-${i}`, name: L(`Invented Player ${i}`), portrait: null },
  options: [0, 1, 2, 3, 4].map((o) => ({ label: L(`Club ${i}-${o}`), art: { kind: 'text' as const } })), fake: (i * 3) % 5, explain: L(`Never played for Club ${i}.`),
});
const content: DatoFalsoContent = { salt: '0123456789abcdef0123', cards: Array.from({ length: 10 }, (_, i) => card(i)) };
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 6_000_000;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  let state = engine.start(2, content, T + seed, ctx([true, true], skills));
  for (let step = 0; step < 300 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, content, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return state;
}

describe('Football Odd One Out: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats answer all ten cards and never go idle', () => {
    expect(engine.version).toBe(DATO_FALSO_ONLINE_VERSION);
    expect(onlineGame('dato_falso')?.engine.version).toBe(DATO_FALSO_ONLINE_VERSION);
    for (let seed = 1; seed <= 40; seed += 1) {
      const state = play(seed, [0.5, 0.5], (s) => expect(Math.max(...s.game.missed)).toBeLessThan(2));
      expect(engine.terminal(state)).toBe('completed');
      expect(engine.unitsPlayed!(state)).toBe(10);
      for (const p of engine.participation!(state)) expect(p).toMatchObject({ attempted: 10, total: 10 });
    }
    expect(play(3, [0.7, 0.2])).toEqual(play(3, [0.7, 0.2]));
  });

  it('no view names the fake of an open card, another seat\'s pick, a plan or a strength', () => {
    play(5, [0.8, 0.3], (state) => {
      expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
      for (const seat of [0, 1]) {
        const view = engine.view(state, content, seat, 'en') as { phase: string; reveal: unknown; mine: { pick: number | null } };
        const raw = JSON.stringify({ ...view, results: undefined });
        expect(raw).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"|"salt"/);
        if (view.phase === 'card') { expect(view.reveal).toBeNull(); expect(raw).not.toMatch(/"fake"|"explain"/); expect(view.mine.pick).toBe(state.game.picks[seat]); }
      }
    });
  });

  it('the middle of the ladder finds the fake as often as people do, by difficulty; a stronger seat wins more', () => {
    expect(fakeFoundChance(0.5, 'easy')).toBeCloseTo(0.56, 2);
    expect(fakeFoundChance(0.5, 'hard')).toBeCloseTo(0.295, 2);
    expect(fakeFoundChance(0.9, 'medium')).toBeGreaterThan(fakeFoundChance(0.1, 'medium'));
    let strong = 0; let weak = 0;
    for (let s = 1; s <= 120; s += 1) {
      const flip = s % 2 === 0;
      const table = engine.standings(play(800 + s, flip ? [0.15, 0.85] : [0.85, 0.15]));
      if (table[0].place === table[1].place) continue;
      const first = table.find((r) => r.place === 1)!.seat;
      if (first === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 2);
  });

  it('a person against the computer seat: unanswered cards are counted; a walk-out is a result with the leaver last, never a vanished match', () => {
    let state = engine.start(2, content, T, ctx([false, true]));
    const early = engine.seatsChanged(state, [{ seat: 0, change: 'leave' }], T + 500);
    expect(engine.terminal(early)).toBe('completed');
    expect(engine.standings(early).find((r) => r.seat === 0)!.place).toBe(2);
    expect(engine.unitsPlayed!(early)).toBe(0);
    // Two people: one is away, the other walks out: the match ends at once for the one who stayed (never a wait that
    // could end in a cancelled match).
    const two = engine.tick(engine.start(2, content, T, ctx([false, false])), content, T + 3_000);
    const away = engine.seatsChanged(two, [{ seat: 1, change: 'away' }], T + 4_000);
    expect(engine.terminal(away)).toBeNull();
    const gone = engine.seatsChanged(away, [{ seat: 0, change: 'leave' }], T + 5_000);
    expect(engine.terminal(gone)).toBe('completed');
    expect(engine.standings(gone).find((r) => r.seat === 1)!.place).toBe(1);
    expect(engine.terminal(engine.seatsChanged(two, [{ seat: 0, change: 'leave' }, { seat: 1, change: 'leave' }], T + 5_000))).toBe('cancelled');
    // The last card on screen: leaving changes nothing.
    const full = play(2, [0.5, 0.5]);
    const lastReveal = { ...full, game: { ...full.game, phase: 'reveal' as const } };
    const stays = engine.seatsChanged(lastReveal, [{ seat: 0, change: 'leave' }], T);
    expect(engine.terminal(stays)).toBe('completed');
    expect(engine.standings(stays)).toEqual(engine.standings(full));
    for (let i = 0; i < 40 && state.game.results.length < 3; i += 1) state = engine.tick(state, content, state.deadline);
    expect(engine.participation!(state)[0]).toMatchObject({ attempted: 0, total: 3, scored: false });
    expect(engine.apply(state, content, 1, { type: 'pick', card: state.game.card, option: 0 }, 0).error).toBe('bot_seat');
  });

  it('pay: from five revealed cards; half of them answered; a loss needs a right pick or every card answered', () => {
    const game = RANKED_GAMES.dato_falso;
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: scored ? 3 : 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 200_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 10, 10, true), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 4, 4, true), at(4))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 10, 10, false), at(10)).rule).toBe('paid');
    expect(coinsFor(game, side('loss', 4, 10, false), at(10))).toEqual({ coins: 0, rule: 'participation' });
  });
});
