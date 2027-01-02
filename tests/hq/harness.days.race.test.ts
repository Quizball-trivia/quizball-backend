import os from 'node:os';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { metrics, nations, stats, tournament } from './race.fixtures.js';

const { BIG_NATIONS, cutRace, foursomeKey, nextTo, raceDay, raceMistakes, raceVersion, raceWrongRows } = await import('../../src/modules/harness/harness.days.race.js');
const { pacer } = await import('../../src/modules/harness/harness.days.facts.js');
const { dayRaceSchema } = await import('../../src/modules/football-race/football-race.types.js');
const { raceTournamentDataSchema } = await import('../../src/modules/room/games/football-race/football-race.rules.js');
const { DRAWN_GAMES, insertOf, isDrawnGame } = await import('../../src/modules/harness/harness.days.drawn.js');
const { CONTENT_FACTS } = await import('../../src/modules/harness/harness.content-map.js');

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

  it('says which numbers were corrected, and leaves alone what later matches changed', () => {
    const matches = { id: 'all.matches', scope: 'all', metric: 'matches', values: Object.fromEntries(nations.map((n, i) => [n.id, 20 + i])) };
    const was = raceTournamentDataSchema.parse({ ...data, metrics: [...data.metrics, { ...data.metrics[0]!, id: 'matches', dir: 'high' }], stats: [...data.stats, matches] });
    const racers = ['N3', 'N0', 'N7', 'N5'];
    const race = cutRace(was, racers);
    const stat = race.data.stats.find((s) => s.scope === 'all' && s.metric !== 'matches')!;
    const next = (over: object, change: (id: string, values: Record<string, number>) => object) => ({ ...was, ...over, stats: was.stats.map((s) => ({ ...s, values: change(s.id, s.values) as Record<string, number> })) });
    const more = (id: string, values: Record<string, number>) => (id === stat.id ? { ...values, N7: values.N7! + 1 } : values);
    const later = { release: '2026-06-01-test', cutoff: '2026-06-01' };
    expect(raceMistakes(race, was.stats, was)).toEqual({ wrong: [], whole: true });
    const { wrong: said, whole } = raceMistakes(race, was.stats, next({}, more));
    expect(whole).toBe(true);
    expect(said).toEqual([expect.stringContaining(`Nation 7 has ${stat.values.N7} for`)]);
    expect(said[0]).toContain(`say ${stat.values.N7! + 1}`);
    // Numbers of a later day: with as many matches as before it was a correction, with one more it was that match.
    expect(raceMistakes(race, was.stats, next(later, more))).toEqual({ wrong: said, whole: true });
    expect(raceMistakes(race, was.stats, next(later, (id, v) => (id === 'all.matches' ? { ...v, N7: v.N7! + 1 } : more(id, v))))).toEqual({ wrong: [], whole: false });
    // Nobody can tell without the numbers it was cut from.
    expect(raceMistakes(race, [], next(later, more))).toEqual({ wrong: [], whole: false });
    // A number taken back is said; a stat asked no more is not.
    expect(raceMistakes(race, was.stats, next({}, (id, { N7, ...v }) => (id === stat.id ? v : { ...v, N7 })))).toEqual({ wrong: [expect.stringContaining('it is not known')], whole: true });
    expect(raceMistakes(race, was.stats, { ...was, stats: was.stats.filter((s) => s.id !== stat.id) })).toEqual({ wrong: [], whole: false });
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

  it('slices parsing and comparing 60 cached 144-stat race days in short slices (the best of five rounds)', async () => {
    // Expand fixture to 144 stats (matching train-5a.md benchmark) and 60 stored days with cached tournament data.
    const bigMetrics = Array.from({ length: 18 }, (_, i) => ({ ...metrics[i % metrics.length]!, id: `m${i}` }));
    const baseLabel = data.scopes[0]!.label;
    const bigScopes = Array.from({ length: 8 }, (_, i) => ({
      id: i === 0 ? 'all' : `s${i}`,
      label: { ...baseLabel, en: `Scope ${i}` },
    }));
    const bigStats = bigScopes.flatMap((sc, si) => bigMetrics.map((m, mi) => ({
      id: `${sc.id}.${m.id}`,
      scope: sc.id,
      metric: m.id,
      values: Object.fromEntries(nations.map((n, ni) => [n.id, ((si * 19 + mi * 7 + ni * 11) % 97) + 1])),
    })));
    const bigTourney = raceTournamentDataSchema.parse({
      ...data,
      metrics: bigMetrics,
      scopes: bigScopes,
      stats: bigStats,
    });
    expect(bigTourney.stats).toHaveLength(144);
    const rows = Array.from({ length: 60 }, (_, d) => {
      const racers = [0, 1, 2, 3].map((k) => nations[(d + k * 3) % nations.length]!.id);
      return { day: `2031-01-${String((d % 28) + 1).padStart(2, '0')}`, content: cutRace(bigTourney, racers) };
    });
    const newest = new Map([[bigTourney.tournament.id, bigTourney.release]]);

    // The longest the process was held, per round. Another job on the machine lengthens some rounds; work done in one go lengthens all.
    const rounds: Array<{ slices: number; maxMs: number }> = [];
    for (let round = 0; round < 5; round += 1) {
      const slices: number[] = [];
      let running = true;
      let lastTick = performance.now();
      const canary = (async () => {
        while (running) {
          await new Promise<void>((r) => setImmediate(r));
          const now = performance.now();
          slices.push(now - lastTick);
          lastTick = now;
        }
      })();
      const res = await raceWrongRows(rows, newest, async () => ({ now: bigTourney, prev: [] }), pacer(4));
      running = false;
      await canary;
      expect(res).toEqual({ wrong: new Map(), unseen: 0 });
      rounds.push({ slices: slices.length, maxMs: Math.max(...slices) });
    }

    const best = Math.min(...rounds.map((r) => r.maxMs));
    const load = os.loadavg().map((x) => x.toFixed(2)).join('/');
    console.log(`[race.60d] days=${rows.length} stats=${bigTourney.stats.length} slices=${rounds.map((r) => r.slices).join(',')} maxMs=${rounds.map((r) => r.maxMs.toFixed(1)).join(',')} load=${load}`);
    expect(best).toBeLessThan(15);
  });
});
