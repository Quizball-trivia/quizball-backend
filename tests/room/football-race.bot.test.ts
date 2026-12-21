import { describe, expect, it } from 'vitest';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { coinsFor, RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { FOOTBALL_RACE_ONLINE_VERSION, footballRaceOnlineEngine as engine, goodPickChance } from '../../src/modules/room/games/football-race/football-race.bot.js';
import type { FootballRaceContent } from '../../src/modules/room/games/football-race/football-race.engine.js';
import { raceTournamentDataSchema, type RaceMetric, type RaceTournamentData } from '../../src/modules/room/games/football-race/football-race.rules.js';

// INVENTED nations and numbers (public repo). Nation A leads the a* stats, B the b*, C the c*, D the d*.
const L = (en: string) => ({ en, es: en, ka: en, tr: en });
const metric = (id: string): RaceMetric => ({ id, family: 'results', dir: 'high', unwanted: false, decimals: 0, kind: 'count', label: L(id), keywords: '' });
const NATIONS = ['A', 'B', 'C', 'D'];
const stats = NATIONS.flatMap((leader) => Array.from({ length: 9 }, (_, k) => ({
  id: `TT.all:${leader.toLowerCase()}${k}`, scope: 'TT.all', metric: `${leader.toLowerCase()}${k}`,
  values: Object.fromEntries(NATIONS.map((n) => [n, n === leader ? 50 + k : 10 + NATIONS.indexOf(n)])),
})));
const DATA: RaceTournamentData = raceTournamentDataSchema.parse({
  release: 'test-1', cutoff: '2031-01-01', source: L('Invented'), tournament: { id: 'TT', label: L('Invented Cup') },
  nations: NATIONS.map((id, tier) => ({ id, code: id + id + id, flag: 'xx', name: L(`Nation ${id}`), tier })),
  scopes: [{ id: 'TT.all', label: L('All-time') }], families: [{ id: 'results', label: L('Results') }],
  metrics: stats.map((s) => metric(s.metric)), stats,
});
const content = (seed: number): FootballRaceContent => ({ pack: { release: 'test-1', tournament: 'TT', seed }, data: DATA });
type State = ReturnType<typeof engine.start>;
const ctx = (bots: boolean[], skill: Array<number | null> = [0.5, 0.5]) => ({ locales: ['en', 'en'], russianVersion: null, bots, botSkill: skill });
const T = 11_000_000;

function play(seed: number, skills: [number, number], watch?: (state: State) => void) {
  const c = content(seed);
  let state = engine.start(2, c, T + seed, ctx([true, true], skills));
  for (let step = 0; step < 600 && !engine.terminal(state); step += 1) {
    watch?.(state);
    const next = engine.tick(state, c, state.deadline);
    if (next === state) throw new Error('the race stopped moving');
    state = next;
  }
  return state;
}

describe('Football Horserace: ranked table', () => {
  it('is the ranked queue\'s engine, version 2; two computer seats draft and race to a result, every pick their own', () => {
    expect(engine.version).toBe(FOOTBALL_RACE_ONLINE_VERSION);
    expect(onlineGame('football_race')?.engine.version).toBe(FOOTBALL_RACE_ONLINE_VERSION);
    for (let seed = 1; seed <= 25; seed += 1) {
      const state = play(seed, [0.5, 0.5]);
      expect(engine.terminal(state)).toBe('completed');
      expect(state.game.draftAuto).toEqual([false, false].map((v, seat) => (state.game.draftOrder[1] === seat ? state.game.draftAuto[seat] : v)));
      expect(engine.unitsPlayed!(state)).toBeGreaterThanOrEqual(3);
      for (const p of engine.participation!(state)) expect(p.attempted).toBeGreaterThanOrEqual(2);
      expect(engine.standings(state).map((r) => r.points)).toEqual([0, 0]);
      expect(engine.forfeited!(state)).toEqual([false, false]);
    }
    expect(play(4, [0.8, 0.2])).toEqual(play(4, [0.8, 0.2]));
  });

  it('decides its pick when the round opens (never after the other seat picked), and no view shows a pick or a plan before the reveal', () => {
    play(6, [0.9, 0.1], (state) => {
      const g = state.game;
      expect(engine.publicDeadline!(state)).toBe(g.deadline);
      if (g.phase === 'pick') {
        // Both plans exist as soon as the round is open.
        const waiting = g.picks.flatMap((p, seat) => (p === null ? [seat] : []));
        for (const seat of waiting) expect(state.bots.plans[seat]?.key).toBe(`pick:${g.round}`);
      }
      for (const seat of [0, 1]) {
        const raw = JSON.stringify(engine.view(state, content(6), seat, 'en'));
        expect(raw).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"/);
      }
    });
  });

  it('the middle of the ladder picks a stat its own nation leads as often as people do; a stronger seat wins more', () => {
    expect(goodPickChance(0.5)).toBeCloseTo(0.58, 2);
    expect(goodPickChance(0.9)).toBeGreaterThan(goodPickChance(0.1));
    let strong = 0; let weak = 0;
    for (let s = 1; s <= 160; s += 1) {
      const flip = s % 2 === 0;
      const table = engine.standings(play(400 + s, flip ? [0.1, 0.9] : [0.9, 0.1]));
      if (table[0].place === table[1].place) continue;
      if (table.find((r) => r.place === 1)!.seat === (flip ? 1 : 0)) strong += 1; else weak += 1;
    }
    expect(strong).toBeGreaterThan(weak * 1.5);
  });

  it('a person who leaves everything to the clock has made no pick; a walk-out mid-race ends it for the seat that stayed, in the draft it is a forfeit too', () => {
    const c = content(9);
    let state = engine.start(2, c, T, ctx([false, true]));
    const inDraft = engine.seatsChanged(state, [{ seat: 0, change: 'leave' }], T + 500);
    expect([engine.terminal(inDraft), engine.forfeited!(inDraft)]).toEqual(['cancelled', [true, false]]);
    // A person who picks by hand, then leaves: the seat that stayed wins.
    let played = state;
    for (let i = 0; i < 600 && !engine.terminal(played) && played.game.rounds.length < 2; i += 1) {
      const g = played.game;
      if (g.phase === 'draft' && g.draftOrder[g.draftTurn] === 0) { played = engine.tick(played, c, played.deadline); continue; }
      if (g.phase === 'pick' && g.picks[0] === null) {
        const stat = g.statIds.find((id) => !g.used.includes(id) && !g.picks.includes(id))!;
        const applied = engine.apply(played, c, 0, { type: 'pick', round: g.round, stat }, played.deadline - 1);
        if (!applied.error) { played = applied.state; continue; }
      }
      played = engine.tick(played, c, played.deadline);
    }
    expect(engine.participation!(played)[0].attempted).toBeGreaterThanOrEqual(2);
    const left = engine.seatsChanged(played, [{ seat: 0, change: 'leave' }], played.deadline - 1);
    expect([engine.terminal(left), engine.forfeited!(left)]).toEqual(['completed', [true, false]]);
    expect(engine.standings(left).find((r) => r.seat === 1)!.place).toBe(1);
    // Three rounds running left to the clock: out of the race, whatever the positions (an idle seat never wins).
    for (let seed = 1; seed <= 20; seed += 1) {
      const cc = content(seed);
      let idle = engine.start(2, cc, T + seed, ctx([false, true]));
      for (let i = 0; i < 600 && !engine.terminal(idle); i += 1) idle = engine.tick(idle, cc, idle.deadline);
      expect(engine.forfeited!(idle)).toEqual([true, false]);
      expect(engine.standings(idle).find((r) => r.seat === 1)!.place).toBe(1);
      expect(engine.participation!(idle)[0]).toMatchObject({ attempted: 0, scored: false });
    }
  });

  it('two seats that both leave everything to the clock: no race, nobody wins', () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const cc = content(seed);
      let state = engine.start(2, cc, T + seed, ctx([false, false]));
      for (let i = 0; i < 600 && !engine.terminal(state); i += 1) state = engine.tick(state, cc, state.deadline);
      // Cancelled by the idle rule, or (a race over before it could apply) both flagged: the rank layer reads no contest.
      expect(engine.terminal(state) === 'cancelled' || engine.forfeited!(state).every(Boolean)).toBe(true);
    }
  });

  it('pay: from three rounds; half of own picks by hand; a loss needs a good call of its own', () => {
    const game = RANKED_GAMES.football_race;
    const side = (result: 'win' | 'loss', attempted: number, total: number, scored: boolean) => ({ admittedAs: 'user', result, forfeit: false, points: 0, turns: { attempted, total }, scored });
    const at = (units: number) => ({ byForfeit: false, playedMs: 200_000, units, repeatFactor: 1 });
    expect(coinsFor(game, side('win', 4, 4, true), at(4)).rule).toBe('paid');
    expect(coinsFor(game, side('win', 2, 2, true), at(2))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 4, 5, false), at(4))).toEqual({ coins: 0, rule: 'participation' });
    expect(coinsFor(game, side('loss', 4, 4, true), at(4)).rule).toBe('paid');
  });
});
