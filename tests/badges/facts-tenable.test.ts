import { afterEach, describe, expect, it } from 'vitest';
import { setBadgesModeForTests } from '../../src/modules/badges/badges.definitions.js';
import { tenableOnlineEngine } from '../../src/modules/room/games/tenable/tenable.bot.js';
import {
  applyCommand, badgeFacts, seatsChanged, startMatch, tick, withPerfectLists, type TenableContent, type TenableState,
} from '../../src/modules/room/games/tenable/tenable.engine.js';
import { tenableRoomEngine } from '../../src/modules/room/games/tenable/tenable.room.js';
import { buildDirectory } from '../../src/modules/tenable/tenable.identify.js';

// Invented clubs only: the repository is public.
const RELEASE = 'facts-test-release';
const ENTITIES = Array.from({ length: 40 }, (_, i) => ({
  eid: `x-${String(i).padStart(2, '0')}`, name: `Inventa Rovers ${i}`, known: `Inventa ${i}`, fame: 90 - i, aliases: [], qualifier: null,
}));
const directory = buildDirectory('club', RELEASE, ENTITIES);
const list = (tier: 'easy' | 'medium' | 'hard', from: number) => ({
  id: `facts-list-${tier}`, kind: 'club' as const, release: RELEASE, matcher: 1 as const, tier, topicKey: `topic-${tier}`,
  title: { en: tier, es: tier, ka: tier, tr: tier }, note: null, asOf: null,
  slots: ENTITIES.slice(from, from + 10).map((e, i) => ({ eid: e.eid, figure: { value: 100 - i, unit: 'titles' as const } })),
});
const content: TenableContent = { pack: { lists: [list('easy', 0), list('medium', 10), list('hard', 20)], seed: 7 }, directories: [directory, directory, directory] };
const OFF_LIST = ENTITIES[35]!.eid;

/**
 * Plays the three lists. `plan[i]`: 'solo:A' = seat A takes every slot of list i (the other seat only misses), 'shared'
 * = both seats answer right in turn. `seed` the state (a plain start, or one keeping evidence).
 */
function play(start: TenableState, plan: Array<'solo:0' | 'solo:1' | 'shared'>): TenableState {
  let s = tick(start, start.deadline);
  let now = start.deadline;
  for (let guard = 0; guard < 500 && s.phase !== 'over'; guard += 1) {
    if (s.phase === 'listEnd') {
      now = s.deadline;
      s = tick(s, now);
      continue;
    }
    const mode = plan[s.list]!;
    const hidden = s.claimed.findIndex((by) => by === null);
    const right = mode === 'shared' || mode === `solo:${s.turn}`;
    const eid = right ? content.pack.lists[s.list]!.slots[hidden]!.eid : OFF_LIST;
    now += 10;
    const r = applyCommand(s, content, s.turn, { type: 'answer', epoch: s.epoch, attempt: s.attempts, text: 'x', pick: eid }, now);
    expect(r.error).toBeUndefined();
    s = r.state;
  }
  return s;
}

describe('Tenable badge facts (Perfect Ten)', () => {
  afterEach(() => setBadgesModeForTests(null));

  it('a seat that takes all ten of a list on its own has that list, once; a shared list gives nobody anything', () => {
    const s = play(withPerfectLists(startMatch(2, content, 0)), ['solo:0', 'shared', 'solo:1']);
    expect(s.phase).toBe('over');
    expect(s.perfectLists).toEqual([{ seat: 0, list: 'facts-list-easy' }, { seat: 1, list: 'facts-list-hard' }]);
    expect(badgeFacts(s)).toEqual([
      { seat: 0, perfect: false, comeback: false, specialist: [], perfectTen: ['facts-list-easy'] },
      { seat: 1, perfect: false, comeback: false, specialist: [], perfectTen: ['facts-list-hard'] },
    ]);
  });

  it('nobody perfect: an empty list (nothing to write but the receipt)', () => {
    expect(badgeFacts(play(withPerfectLists(startMatch(2, content, 0)), ['shared', 'shared', 'shared']))).toEqual([]);
  });

  it('no evidence kept (friend rooms, tables started with badges off): null, and the state is exactly the plain one', () => {
    const plain = play(startMatch(2, content, 0), ['solo:0', 'shared', 'solo:1']);
    const kept = play(withPerfectLists(startMatch(2, content, 0)), ['solo:0', 'shared', 'solo:1']);
    expect('perfectLists' in plain).toBe(false);
    expect(badgeFacts(plain)).toBeNull();
    const { perfectLists: _evidence, ...rest } = kept;
    expect(rest).toEqual(plain);
  });

  it('a match that is not over earns nothing; a seat that quit earns nothing', () => {
    const mid = play(withPerfectLists(startMatch(3, content, 0)), ['solo:0', 'shared', 'shared']);
    expect(badgeFacts({ ...mid, phase: 'listEnd' })).toBeNull();
    const before = play(withPerfectLists(startMatch(2, content, 0)), ['solo:0', 'shared', 'shared']);
    expect(badgeFacts({ ...before, quit: [true, false] })).toEqual([]);
    // A list completed before the opponent walked out still counts for the seat that stayed.
    let s = tick(withPerfectLists(startMatch(2, content, 0)), 3_000);
    const opener = s.turn;
    for (let slot = 0; s.phase === 'turn' && slot < 20; slot += 1) {
      const eid = s.turn === opener ? content.pack.lists[0]!.slots[s.claimed.findIndex((by) => by === null)]!.eid : OFF_LIST;
      s = applyCommand(s, content, s.turn, { type: 'answer', epoch: s.epoch, attempt: s.attempts, text: 'x', pick: eid }, 3_010 + slot).state;
    }
    s = seatsChanged(s, [{ seat: 1 - opener, change: 'leave' }], 4_000);
    expect(s.phase).toBe('over');
    expect(badgeFacts(s)?.map((f) => [f.seat, f.perfectTen])).toEqual([[opener, ['facts-list-easy']]]);
  });

  it('the room engine and the online engine expose the hook; only online tables keep evidence, and only while badges project', () => {
    expect(tenableRoomEngine.badgeFacts).toBeTypeOf('function');
    expect(tenableOnlineEngine.badgeFacts).toBeTypeOf('function');
    expect('perfectLists' in tenableRoomEngine.start(2, content, 0, undefined as never)).toBe(false);
    const ctx = { locales: ['en', 'en'], russianVersion: null, bots: [false, true], botSkill: [0.5, 0.5] };
    setBadgesModeForTests('off');
    expect('perfectLists' in tenableOnlineEngine.start(2, content, 0, ctx as never).game).toBe(false);
    setBadgesModeForTests('shadow');
    expect(tenableOnlineEngine.start(2, content, 0, ctx as never).game.perfectLists).toEqual([]);
    setBadgesModeForTests('on');
    expect(tenableOnlineEngine.start(2, content, 0, ctx as never).game.perfectLists).toEqual([]);
  });
});
