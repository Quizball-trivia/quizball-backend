import { describe, expect, it } from 'vitest';
import '../setup.js';
import { listsOf, RELEASE, text, universe } from './daily-makers.fixtures.js';

const { PAIR_REST_DAYS, pairClubs, pairOptions, pairsDay, pickPairs } = await import('../../src/modules/harness/harness.days.pairs.js');
const { sharedPlayerPackSchema } = await import('../../src/modules/room/games/shared-player/shared-player.engine.js');
const { clubPairKey } = await import('../../src/modules/wordgame-daily/wordgame-daily.seed.js');

const u = universe(40, 900);
const stored = u.clubs.map((c) => ({ key: c.key, label: text(c.name), crest: `club:${c.name}` }));
const fame = new Map(u.players.map((p) => [p.id, p.fame]));
const clubs = pairClubs(listsOf(u), stored);
const options = pairOptions(clubs, fame);

describe('Played for Both days', () => {
  it('reads a club the answer set holds twice as one club, and leaves out clubs the game has no reviewed list for', () => {
    const [first, second, ...rest] = listsOf(u);
    const twin = { ...first!, ref: `club:wl-${u.clubs[0]!.key}`, label: text('Another Name'), players: new Set([...first!.players].slice(1)) };
    const out = pairClubs([first!, twin, second!, ...rest], stored.filter((c) => c.key !== u.clubs[1]!.key));
    expect(out.find((c) => c.key === u.clubs[0]!.key)?.refs.sort()).toEqual([first!.ref, twin.ref].sort());
    expect(out.some((c) => c.key === u.clubs[1]!.key)).toBe(false);
    expect(out).toHaveLength(39);
  });

  it('never uses a club whose name is missing in one of the twelve languages', () => {
    const { ar: _, ...eleven } = text(u.clubs[0]!.name);
    expect(pairClubs(listsOf(u), [{ ...stored[0]!, label: eleven }, ...stored.slice(1)]).some((c) => c.key === u.clubs[0]!.key)).toBe(false);
  });

  it('keeps only pairs with footballers people know, easiest first', () => {
    expect(options.length).toBeGreaterThan(100);
    for (const o of options) {
      const [f1, f2, f3] = o.best.map((p) => fame.get(p)!);
      expect(o.best.length).toBeGreaterThanOrEqual(4);
      expect(f1! + f2! + f3!).toBeGreaterThanOrEqual(65);
      expect(o.best.every((p) => o.a.players.has(p) && o.b.players.has(p))).toBe(true);
    }
    expect(options.map((o) => o.ease)).toEqual(options.map((o) => o.ease).sort((x, y) => y - x));
  });

  it('picks ten pairs with no club and none of the best answers twice, never a room pair', () => {
    const rooms = new Set(options.slice(0, 30).map((o) => o.key));
    const day = pickPairs('2027-03-01', options, [], rooms, 11)!;
    expect(day).toHaveLength(10);
    expect(new Set(day.flatMap((o) => [o.a.key, o.b.key])).size).toBe(20);
    const stars = day.flatMap((o) => o.best.slice(0, 3));
    expect(new Set(stars).size).toBe(stars.length);
    expect(day.some((o) => rooms.has(o.key))).toBe(false);
    expect(day[0]!.ease).toBeGreaterThan(day[9]!.ease);
    expect(pickPairs('2027-03-01', options, [], rooms, 11)!.map((o) => o.key)).toEqual(day.map((o) => o.key));
  });

  it('rests a pair, also when the day fills a gap before a stored one, and gives up when too few are left', () => {
    const used = options.slice(0, 40).map((o) => ({ day: '2027-03-01', a: o.b.key, b: o.a.key, stars: [] }));
    const keys = new Set(used.map((s) => clubPairKey(s.a, s.b)));
    for (const day of ['2027-02-20', '2027-03-10', '2027-08-27']) {
      expect(pickPairs(day, options, used, new Set(), 3)!.some((o) => keys.has(o.key))).toBe(false);
    }
    const few = options.slice(0, 40);
    expect(pickPairs('2027-08-27', few, used, new Set(), 3)).toBeNull();
    expect(new Date(Date.UTC(2027, 2, 1 + PAIR_REST_DAYS)).toISOString().slice(0, 10)).toBe('2027-08-28');
    expect(pickPairs('2027-08-28', few, used, new Set(), 3)).not.toBeNull();
  });

  it('keeps the pairs a day has already, and fills the other places around them', () => {
    const first = pickPairs('2027-03-01', options, [], new Set(), 11)!;
    const kept = first.filter((_, i) => i !== 0 && i !== 6);
    const out = new Set(first.filter((o) => !kept.includes(o)).map((o) => o.key));
    const next = pickPairs('2027-03-01', options.filter((o) => !out.has(o.key)), kept.map((o) => ({ day: '2027-03-01', a: o.a.key, b: o.b.key, stars: o.best.slice(0, 2) })), new Set(), 12, kept)!;
    expect(next).toHaveLength(10);
    expect(kept.every((o) => next.includes(o))).toBe(true);
    expect(next.some((o) => out.has(o.key))).toBe(false);
    expect(new Set(next.flatMap((o) => [o.a.key, o.b.key])).size).toBe(20);
    expect(next.map((o) => o.ease)).toEqual(next.map((o) => o.ease).sort((x, y) => y - x));
  });

  it('stores what the game reads: the best known first as the examples, everyone else after them', () => {
    const picked = pickPairs('2027-03-01', options, [], new Set(), 5)!;
    const extra = 'q99';
    const counts = new Map(picked.map((o) => [o.key, new Map([...o.best.map((p) => [p, fame.get(p)!] as const), [extra, 99] as const])]));
    const row = pairsDay('2027-03-01', RELEASE, picked, counts);
    expect(sharedPlayerPackSchema.safeParse(row.content).success).toBe(true);
    expect(row.contentVersion).toBeGreaterThan(0);
    for (const [i, p] of row.content.pairs.entries()) {
      expect(p.accepted.slice(0, p.examples)).toEqual(picked[i]!.best.slice(0, p.examples));
      expect(p.accepted).toContain(extra);
      expect(p.accepted.indexOf(extra)).toBeGreaterThanOrEqual(p.examples);
    }
    // Both clubs get the left side, and a pair keeps its side when the day is made again.
    expect(new Set(row.content.pairs.map((p, i) => p.a.key === picked[i]!.a.key)).size).toBe(2);
    const [first] = pairsDay('2027-03-01', RELEASE, [...picked.slice(3, 4), ...picked.filter((_, i) => i !== 3)], counts).content.pairs;
    expect(first).toEqual(row.content.pairs[3]);
  });
});
