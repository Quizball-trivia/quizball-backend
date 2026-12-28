import { describe, expect, it } from 'vitest';
import '../setup.js';

const { betterOrder, clash, fromTopic, mostShared, nearOf, pickList, standingOf, topDay, topListSchema, unrest, waitingListSchema } = await import('../../src/modules/harness/harness.days.top10.js');
const { TENABLE_LOCALES, tenableListSchema } = await import('../../src/modules/tenable/tenable.content.js');
type TopList = Parameters<typeof pickList>[1][number];

const text = (s: string) => Object.fromEntries(TENABLE_LOCALES.map((l) => [l, `${s} (${l})`])) as never;
let next = 0;
/** An invented list; `from`: the number its first name has, so that two lists can share names. */
const listOf = (over: { kind?: 'player' | 'club' | 'manager' | 'nation'; tier?: 'easy' | 'medium' | 'hard'; family?: string; about?: string[]; from?: number } = {}): TopList => {
  next += 100;
  const from = over.from ?? next;
  return {
    key: `invented-${next}`, family: over.family ?? `family-${next}`, about: over.about ?? [],
    list: { kind: over.kind ?? 'player', tier: over.tier ?? 'medium', title: text(`Moon list ${next}`), note: null, asOf: null, slots: Array.from({ length: 10 }, (_, i) => ({ eid: `moon:${from + i}`, figure: { value: 30 - i, unit: 'goals' as const } })) },
  };
};

describe('Top 10 days', () => {
  it('takes only a list written in every language, with ten different names', () => {
    const { list } = listOf();
    expect(topListSchema.safeParse(list).success).toBe(true);
    expect(topListSchema.safeParse({ ...list, title: { ...list.title, ar: undefined } }).success).toBe(false);
    expect(topListSchema.safeParse({ ...list, note: { en: 'Only English' } }).success).toBe(false);
    expect(topListSchema.safeParse({ ...list, title: { ...list.title, ru: 'Лунaра' } }).success).toBe(false);
    // An undo only takes it out: it reads the list as it is.
    expect(waitingListSchema.safeParse({ ...list, title: { ...list.title, ru: 'Лунaра' } }).success).toBe(true);
    expect(topListSchema.safeParse({ ...list, slots: [...list.slots.slice(0, 9), list.slots[0]] }).success).toBe(false);
    // A second name for an answer must not be another answer: the game would refuse to store the day.
    const also = (eid: string) => ({ ...list, slots: [{ ...list.slots[0]!, also: [eid] }, ...list.slots.slice(1)] });
    expect(topListSchema.safeParse(also('moon:other')).success).toBe(true);
    expect(topListSchema.safeParse(also(list.slots[4]!.eid)).success).toBe(false);
  });

  it('knows a topic used before, a list a room could give away and one that is nearly another day', () => {
    const [used, room, open, twin, fine] = [listOf(), listOf(), listOf(), listOf(), listOf()] as [TopList, TopList, TopList, TopList, TopList];
    const eids = (o: TopList, n = 10) => o.list.slots.slice(0, n).map((s) => s.eid);
    const stands = standingOf([
      { side: 'day', topic: used.key, eids: [] }, { side: 'room', topic: 'a', eids: eids(room, 4) }, { side: 'reserved', topic: 'b', eids: eids(open, 4) },
      { side: 'day', topic: 'c', eids: eids(twin, 8) }, { side: 'room', topic: 'd', eids: eids(fine, 3) }, { side: 'day', topic: 'e', eids: eids(fine, 7) },
    ]);
    expect([used, room, open, twin, fine].map((o) => stands(o.key, eids(o)))).toEqual(['used', 'in a room', 'in a room', 'like a day', 'free']);
  });

  it('counts the names two lists share, each once', () => {
    const shared = mostShared([['a', 'b', 'c'], ['c', 'd', 'd']]);
    expect([shared(['a', 'c']), shared(['d', 'd']), shared(['x'])]).toEqual([2, 1, 0]);
  });

  it('sees every reason a list does not fit beside the days around it', () => {
    const day = '2027-03-10';
    const o = listOf({ kind: 'club', tier: 'hard', family: 'table', about: ['league:moon'] });
    const near = (over: Parameters<typeof listOf>[0], on: string) => clash(day, o, [nearOf(on, listOf(over))]);
    expect(near({ kind: 'player' }, '2027-03-09')).toBe(0);
    expect(near({ kind: 'club' }, '2027-03-09')).toBeGreaterThan(near({ kind: 'club' }, '2027-03-07'));
    expect(near({ family: 'table' }, '2027-03-12')).toBeGreaterThan(0);
    expect(near({ about: ['league:moon'] }, '2027-03-11')).toBeGreaterThan(near({ about: ['league:moon'] }, '2027-03-15'));
    expect(near({ tier: 'hard' }, '2027-03-11')).toBeGreaterThan(near({ tier: 'medium' }, '2027-03-11'));
    expect(clash(day, o, [{ ...nearOf('2027-03-05', o), kind: 'player', family: 'x', about: [], tier: 'easy' }])).toBeGreaterThan(20);
    expect(near({ kind: 'club', family: 'table', about: ['league:moon'] }, '2027-04-20')).toBe(0);
  });

  it('reads from its topic how a list a person loaded is counted and what it is about', () => {
    expect(fromTopic('fifa-moonrank-dec-2006').family).toBe(fromTopic('fifa-moonrank-dec-2018').family);
    expect(fromTopic('english-moon-fees').family).toBe(fromTopic('french-moon-fees').family);
    expect(fromTopic('english-moon-fees').about).not.toEqual(fromTopic('french-moon-fees').about);
    expect(fromTopic('laliga-moon-goals').about).toEqual(['league:es1']);
    expect(fromTopic('laliga-moon-goals').family).not.toBe(fromTopic('laliga-moon-assists').family);
    expect(fromTopic('2006')).toEqual({ family: '2006', about: [] });
  });

  it('puts stored lists in a better order: no two tables of countries in a row, one series rests two weeks', () => {
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2027, 2, 1 + i)).toISOString().slice(0, 10));
    // As a person loaded them: all the countries first, one series after the other.
    const lists = days.map((day, i) => nearOf(day, listOf({ kind: i < 6 ? 'nation' : 'player', tier: (['easy', 'medium', 'hard'] as const)[i % 3]!, family: i < 2 ? 'ranking' : i > 25 ? 'prize' : `family-${i}`, about: i < 6 ? ['cup:moon'] : [] })));
    const before = nearOf('2027-02-28', listOf({ kind: 'nation', family: 'ranking' }));
    const order = betterOrder(days, [before, ...lists], 5);
    expect([...order.keys()].sort()).toEqual([...order.values()].sort());
    const now = days.map((day) => ({ ...lists.find((l) => l.day === (order.get(day) ?? day))!, day }));
    expect(new Set(now.map((l) => l.eids)).size).toBe(30);
    const nations = [before, ...now].flatMap((l, i) => (l.kind === 'nation' ? [i] : []));
    expect(Math.min(...nations.slice(1).map((n, i) => n - nations[i]!))).toBeGreaterThanOrEqual(2);
    const ranking = [before, ...now].flatMap((l, i) => (l.family === 'ranking' ? [i] : []));
    expect(Math.min(...ranking.slice(1).map((n, i) => n - ranking[i]!))).toBeGreaterThanOrEqual(10);
    expect(unrest(days, [before, ...now])).toBeLessThan(unrest(days, [before, ...lists]) / 3);
  });

  it('gives a month in which no kind, league or way of counting comes twice in a row while others are left', () => {
    const leagues = ['moon', 'mars', 'venus', 'pluto', 'saturn', 'io'];
    const options = leagues.flatMap((l) => [
      ...Array.from({ length: 8 }, (_, i) => listOf({ family: ['scorers', 'matches'][i % 2]!, tier: (['easy', 'medium', 'hard'] as const)[i % 3]!, about: [`league:${l}`, `club:${l}-${i}`] })),
      ...Array.from({ length: 4 }, () => listOf({ kind: 'club', family: 'table', about: [`league:${l}`] })),
      listOf({ kind: 'manager', family: 'coaches', about: [`league:${l}`] }),
      listOf({ kind: 'nation', family: 'countries', about: [`league:${l}`] }),
    ]);
    const around: ReturnType<typeof nearOf>[] = [];
    let left = options;
    for (let i = 0; i < 30; i += 1) {
      const day = new Date(Date.UTC(2027, 2, 1 + i)).toISOString().slice(0, 10);
      const o = pickList(day, left, around, 7 + i)!;
      left = left.filter((x) => x !== o);
      around.push(nearOf(day, o));
    }
    const pairs = around.slice(1).map((b, i) => [around[i]!, b] as const);
    expect(pairs.filter(([a, b]) => a.about[0] === b.about[0])).toHaveLength(0);
    expect(pairs.filter(([a, b]) => a.family === b.family)).toHaveLength(0);
    expect(pairs.filter(([a, b]) => a.tier === 'hard' && b.tier === 'hard')).toHaveLength(0);
    expect(new Set(around.map((a) => a.kind)).size).toBe(4);
    expect(pickList('2027-04-01', [], around, 1)).toBeNull();
  });

  it('stores a list the game accepts, under the release it is judged by', () => {
    const o = listOf();
    const row = topDay('2027-03-01', 'release-1', o);
    expect(tenableListSchema.parse(row.content)).toMatchObject({ id: o.key, topicKey: o.key, release: 'release-1' });
    expect(row.number).toBeGreaterThan(100);
    expect(topDay('2027-03-01', 'release-1', o).contentVersion).toBe(row.contentVersion);
  });
});
