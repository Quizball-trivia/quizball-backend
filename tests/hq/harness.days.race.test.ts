import { describe, expect, it } from 'vitest';
import '../setup.js';

const { BIG_NATIONS, cutRace, foursomeKey, nextTo, raceDay, raceVersion } = await import('../../src/modules/harness/harness.days.race.js');
const { dayRaceSchema } = await import('../../src/modules/football-race/football-race.types.js');
const { raceTournamentDataSchema } = await import('../../src/modules/room/games/football-race/football-race.rules.js');
const { DRAWN_GAMES, insertOf, isDrawnGame } = await import('../../src/modules/harness/harness.days.drawn.js');
const { CONTENT_FACTS } = await import('../../src/modules/harness/harness.content-map.js');

// An invented tournament: 14 nations, 24 kinds of number in two eras. Values are arithmetic, not football.
const L = (en: string) => ({ en, es: en, ka: en, tr: en });
const nations = Array.from({ length: 14 }, (_, i) => ({ id: `N${i}`, code: `C${i}`, flag: 'xx', name: L(`Nation ${i}`), tier: i }));
const metrics = Array.from({ length: 24 }, (_, m) => ({ id: `m${m}`, family: `f${m % 5}`, dir: m % 3 === 0 ? 'low' as const : 'high' as const, unwanted: m % 4 === 3, decimals: 0, kind: 'count' as const, label: L(`Kind ${m}`), keywords: '' }));
const stats = metrics.flatMap((m, mi) => ['all', 'late'].map((scope, si) => ({
  id: `${scope}.${m.id}`, scope, metric: m.id,
  values: Object.fromEntries(nations.map((n, ni) => [n.id, (ni * (mi + 3) * 7 + mi * 11 + si * 5 + ni * ni * (mi % 4)) % 97])),
  ...(mi === 0 ? { details: Object.fromEntries(nations.map((n) => [n.id, { en: `detail ${n.id}`, es: `detalle ${n.id}` }])) } : {}),
})));
const tournament = (id: string) => raceTournamentDataSchema.parse({
  release: '2026-01-01-test', cutoff: '2026-01-01', source: L('Invented'), tournament: { id, label: L(`Cup ${id}`) },
  nations, scopes: [{ id: 'all', label: L('All') }, { id: 'late', label: L('Late') }, { id: 'unused', label: L('Unused') }],
  families: Array.from({ length: 6 }, (_, f) => ({ id: `f${f}`, label: L(`Family ${f}`) })), metrics, stats,
});

describe('Football Race days', () => {
  const data = tournament('WC');

  it('cuts the tournament to the four racers: their values only, the stats that split them, and what those use', () => {
    const racers = ['N3', 'N0', 'N7', 'N5'];
    const race = cutRace(data, racers);
    expect(dayRaceSchema.safeParse(race).success).toBe(true);
    expect(race.racers).toEqual(racers);
    // In seat order, numbered by seat.
    expect(race.data.nations.map((n) => [n.id, n.tier])).toEqual([['N3', 0], ['N0', 1], ['N7', 2], ['N5', 3]]);
    for (const s of race.data.stats) {
      expect(Object.keys(s.values).sort()).toEqual([...racers].sort());
      if (s.details) expect(Object.keys(s.details).every((k) => racers.includes(k))).toBe(true);
    }
    expect(race.data.stats.some((s) => s.details)).toBe(true);
    // Nothing a day's stats do not use is carried along.
    expect(race.data.scopes.map((x) => x.id)).not.toContain('unused');
    expect(race.data.families.map((f) => f.id)).not.toContain('f5');
    expect(new Set(race.data.metrics.map((m) => m.id))).toEqual(new Set(race.data.stats.map((s) => s.metric)));
    expect(race.data.stats.length).toBeLessThanOrEqual(data.stats.length);
  });

  it('deals a playable day, the same one for the same seed', async () => {
    const a = (await raceDay('2026-12-20', [data], new Set(), 42))!;
    expect(a).not.toBeNull();
    expect(dayRaceSchema.safeParse(a.content).success).toBe(true);
    expect(a.number).toBe(65);
    expect(a.contentVersion).toBe(raceVersion(a.content));
    expect(a.contentVersion).toBeGreaterThan(0);
    expect(await raceDay('2026-12-20', [data], new Set(), 42)).toEqual(a);
  });

  it('never races the same four twice, on stored days or within a round', async () => {
    const first = (await raceDay('2026-12-20', [data], new Set(), 42))!;
    const again = (await raceDay('2026-12-21', [data], new Set([foursomeKey(first.content.racers)]), 42))!;
    expect(foursomeKey(again.content.racers)).not.toBe(foursomeKey(first.content.racers));
    const days = Array.from({ length: 8 }, (_, i) => `2026-12-${20 + i}`);
    const used = new Set<string>();
    const rows: Array<NonNullable<Awaited<ReturnType<typeof raceDay>>>> = [];
    for (const [i, day] of days.entries()) {
      const row = (await raceDay(day, [data, tournament('EURO')], used, 7 + i))!;
      used.add(foursomeKey(row.content.racers));
      rows.push(row);
    }
    expect(rows.map((r) => r.day)).toEqual(days);
    expect(new Set(rows.map((r) => foursomeKey(r.content.racers))).size).toBe(8);
    // The order of the four does not make them another four.
    expect(foursomeKey(['b', 'a', 'd', 'c'])).toBe(foursomeKey(['a', 'b', 'c', 'd']));
  });

  it('has two nations most players follow, and one or none only when that is all there is', async () => {
    const named = (names: readonly string[]) => {
      const as = new Map(nations.map((n, i) => [n.id, names[i] ?? n.id]));
      const keys = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [as.get(k) ?? k, v]));
      return raceTournamentDataSchema.parse({ ...data, nations: nations.map((n) => ({ ...n, id: as.get(n.id)! })), stats: stats.map((s) => ({ ...s, values: keys(s.values), ...('details' in s && s.details ? { details: keys(s.details) } : {}) })) });
    };
    const big = (r: { content: { racers: string[] } }) => r.content.racers.filter((x) => BIG_NATIONS.has(x)).length;
    const many = named(['Brazil', 'Spain', 'Italy', 'Germany', 'Turkey', 'France']);
    let last: string[] = [];
    for (let seed = 1; seed <= 12; seed += 1) {
      const row = (await raceDay('2026-12-20', [many], new Set(), seed, [], new Set(last)))!;
      expect(big(row)).toBeGreaterThanOrEqual(2);
      last = row.content.racers;
    }
    expect(big((await raceDay('2026-12-20', [named(['Brazil'])], new Set(), 3))!)).toBe(1);
    expect(big((await raceDay('2026-12-20', [data], new Set(), 3))!)).toBe(0);
    expect([...nextTo('2026-12-20', [{ day: '2026-12-19', racers: ['a'] }, { day: '2026-12-21', racers: ['b'] }, { day: '2026-12-22', racers: ['c'] }])]).toEqual(['a', 'b']);
  });

  it('builds no day from a tournament in which a nation could not reach the finish line', async () => {
    // Four kinds of number only: no nation can lead five stats, so no four is a daily race.
    const thin = raceTournamentDataSchema.parse({ ...data, metrics: metrics.slice(0, 4), stats: stats.filter((s) => s.scope === 'all' && ['m0', 'm1', 'm2', 'm3'].includes(s.metric)) });
    expect(await raceDay('2026-12-20', [thin], new Set(), 5)).toBeNull();
  });

  it('is a game HQ draws, stored as an object in the race column', async () => {
    expect(isDrawnGame('football-race')).toBe(true);
    expect(CONTENT_FACTS['football-race']!.madeIn).toBe('hq');
    const row = (await raceDay('2026-12-20', [data], new Set(), 1))!;
    const q = insertOf(DRAWN_GAMES['football-race'].table, 'race', row);
    expect(q.text).toContain('INSERT INTO public.football_race_days (day, number, content_version, race)');
    expect(typeof q.params[3]).toBe('object');
  });
});
