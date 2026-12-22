import { describe, expect, it } from 'vitest';
import { buildDirectory } from '../../src/modules/tenable/tenable.identify.js';
import { onlineGame } from '../../src/modules/online/online.registry.js';
import { tenableHitChance, tenableOnlineEngine, TENABLE_ONLINE_VERSION } from '../../src/modules/room/games/tenable/tenable.bot.js';
import type { TenableContent } from '../../src/modules/room/games/tenable/tenable.engine.js';

// Invented clubs only: the repository is public.
const RELEASE = 'bot-test-release';
const PREFIXES = ['Ma', 'Jo', 'Da', 'Al', 'Ro', 'Lu', 'An', 'Mi', 'Ca', 'Pa', 'Fr', 'Di'];
const ENTITIES = Array.from({ length: 60 }, (_, i) => ({
  eid: `c-${String(i).padStart(2, '0')}`, name: `${PREFIXES[i % PREFIXES.length]}rrowfield ${String.fromCharCode(65 + (i % 26))}${i} Athletic`,
  known: `${PREFIXES[i % PREFIXES.length]}rrowfield ${String.fromCharCode(65 + (i % 26))}${i}`, fame: 90 - i, aliases: [], qualifier: null,
}));
const directory = buildDirectory('club', RELEASE, ENTITIES);
const list = (tier: 'easy' | 'medium' | 'hard', from: number) => ({
  id: `bot-list-${tier}`, kind: 'club' as const, release: RELEASE, matcher: 1 as const, tier, topicKey: `topic-${tier}`,
  title: { en: tier, es: tier, ka: tier, tr: tier }, note: null, asOf: null,
  slots: ENTITIES.slice(from, from + 10).map((e, i) => ({ eid: e.eid, figure: { value: 100 - i, unit: 'titles' as const } })),
});
const content = (seed: number): TenableContent => ({ pack: { lists: [list('easy', 0), list('medium', 10), list('hard', 20)], seed }, directories: [directory, directory, directory] });
const engine = tenableOnlineEngine;

/** A whole match between two computer seats; `watch` sees every state on the way. */
function play(seed: number, skills: [number, number], watch?: (state: ReturnType<typeof engine.start>, c: TenableContent) => void) {
  const c = content(seed);
  let state = engine.start(2, c, 1_000_000 + seed, { locales: ['en', 'en'], russianVersion: null, bots: [true, true], botSkill: skills });
  for (let step = 0; step < 2_000 && !engine.terminal(state); step += 1) {
    watch?.(state, c);
    const next = engine.tick(state, c, state.deadline);
    if (next === state) throw new Error('the match stopped moving');
    state = next;
  }
  return { state, standings: engine.standings(state) };
}

describe('Football Tenable computer seat', () => {
  it('is the ranked queue\'s engine, version 2, and plays a whole match to a result', () => {
    expect(engine.version).toBe(TENABLE_ONLINE_VERSION);
    expect(onlineGame('tenable')?.engine.version).toBe(TENABLE_ONLINE_VERSION);
    const { state, standings } = play(11, [0.5, 0.5]);
    expect(engine.terminal(state)).toBe('completed');
    expect(standings).toHaveLength(2);
    expect(standings[0].points + standings[1].points).toBeGreaterThan(0);
  });

  it('the same match plays the same way again (plans come from the stored stream)', () => {
    const a = play(23, [0.6, 0.4]);
    const b = play(23, [0.6, 0.4]);
    expect(a.state).toEqual(b.state);
  });

  it('no view ever names a slot that is still hidden, and nothing about the plans reaches a view', () => {
    let views = 0;
    play(31, [0.7, 0.3], (state, c) => {
      const inner = state.game;
      for (const seat of [0, 1]) {
        const view = engine.view(state, c, seat, 'en') as { slots: Array<{ name: string | null; detail: string | null; by: number | null; missed: boolean }> };
        const text = JSON.stringify(view);
        expect(text).not.toMatch(/"bots"|"plans"|"rng"|"skill"|"isBot"/);
        const revealed = inner.list < inner.revealed;
        view.slots.forEach((slot, i) => {
          if (inner.claimed[i] === null && !revealed) {
            expect(slot.name).toBeNull();
            expect(slot.detail).toBeNull();
            // The hidden answer's name appears nowhere else in the view either.
            expect(text.includes(directory.entity(c.pack.lists[inner.list].slots[i].eid)!.known)).toBe(inner.last?.eid === c.pack.lists[inner.list].slots[i].eid);
          }
        });
        views += 1;
      }
    });
    expect(views).toBeGreaterThan(40);
  });

  it('a snapshot deadline is the turn\'s, never the bot\'s planned move', () => {
    const c = content(41);
    let state = engine.start(2, c, 5_000_000, { locales: ['en', 'en'], russianVersion: null, bots: [false, true], botSkill: [null, 0.9] });
    state = engine.tick(state, c, state.deadline); // intro over: someone's turn
    for (let i = 0; i < 6 && state.game.turn !== 1; i += 1) state = engine.tick(state, c, state.game.deadline); // the person times out until the bot is on turn
    expect(state.game.turn).toBe(1);
    expect(state.deadline).toBeLessThan(state.game.deadline);
    expect(engine.publicDeadline!(state)).toBe(state.game.deadline);
  });

  it('a person cannot move for the computer seat', () => {
    const c = content(43);
    let state = engine.start(2, c, 6_000_000, { locales: ['en', 'en'], russianVersion: null, bots: [false, true], botSkill: [null, 0.5] });
    state = engine.tick(state, c, state.deadline);
    expect(engine.apply(state, c, 1, { type: 'answer', epoch: state.game.epoch, attempt: 0, text: 'x' }, state.game.deadline - 5).error).toBe('bot_seat');
  });

  it('strength decides: the stronger seat wins most matches, equal seats split them', () => {
    const wins = (skills: [number, number], n = 300) => {
      let first = 0;
      let second = 0;
      for (let seed = 1; seed <= n; seed += 1) {
        const { standings } = play(seed * 7919, skills);
        const top = standings.find((s) => s.place === 1 && standings.filter((o) => o.place === 1).length === 1);
        if (top?.seat === 0) first += 1;
        if (top?.seat === 1) second += 1;
      }
      return first / Math.max(1, first + second);
    };
    const equal = wins([0.5, 0.5]);
    expect(equal).toBeGreaterThan(0.4);
    expect(equal).toBeLessThan(0.6);
    // 200 MMR apart on the queue's scale (Elo expects about 76 %).
    const skill = onlineGame('tenable')!.bot.skill;
    const gap = wins([skill(1100, 0), skill(900, 0)]);
    expect(gap).toBeGreaterThan(0.66);
    expect(gap).toBeLessThan(0.86);
    expect(wins([skill(1300, 0), skill(1000, 0)])).toBeGreaterThan(gap);
  });

  it('an ordinary seat finds a slot as often as people do in ranked matches (46–47% of turns)', () => {
    let turns = 0;
    let found = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const { game } = play(seed * 104_729, [0.5, 0.5]).state;
      turns += game.turnsHad![0] + game.turnsHad![1];
      found += game.found[0] + game.found[1];
    }
    expect(found / turns).toBeGreaterThan(0.42);
    expect(found / turns).toBeLessThan(0.51);
  });

  it('a ranked table counts each seat\'s turns for the payout rule; a friend room (version 1) stores no counters', async () => {
    const { state } = play(53, [0.6, 0.4]);
    const played = engine.participation!(state);
    expect(played).toHaveLength(2);
    for (const seat of played) {
      expect(seat.total).toBeGreaterThan(0);
      expect(seat.attempted).toBeLessThanOrEqual(seat.total!);
    }
    expect(played.some((seat) => seat.scored)).toBe(true);
    // Nothing of it in a view.
    expect(JSON.stringify(engine.view(state, content(53), 0, 'en'))).not.toMatch(/turnsHad|turnsTried/);
    const { tenableRoomEngine } = await import('../../src/modules/room/games/tenable/tenable.room.js');
    const friend = tenableRoomEngine.start(2, content(53), 1_000);
    expect(friend.turnsHad).toBeUndefined();
    expect(tenableRoomEngine.tick(tenableRoomEngine.tick(friend, content(53), friend.deadline), content(53), friend.deadline + 60_000).turnsHad).toBeUndefined();
    expect(tenableRoomEngine.participation!(friend)[0].total).toBeNull();
  });

  it('the hit chance rises with strength, falls with the tier and as the list empties, and stays inside (0, 1)', () => {
    expect(tenableHitChance(0.8, 'easy', 10)).toBeGreaterThan(tenableHitChance(0.3, 'easy', 10));
    expect(tenableHitChance(0.5, 'easy', 10)).toBeGreaterThan(tenableHitChance(0.5, 'hard', 10));
    expect(tenableHitChance(0.5, 'medium', 10)).toBeGreaterThan(tenableHitChance(0.5, 'medium', 2));
    for (const s of [-1, 0, 0.5, 1, 2]) {
      expect(tenableHitChance(s, 'easy', 10)).toBeGreaterThan(0);
      expect(tenableHitChance(s, 'hard', 1)).toBeLessThan(1);
    }
  });
});
