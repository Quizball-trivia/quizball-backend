import { describe, expect, it } from 'vitest';
import { category, coverage, directory } from './fixture.js';
import { buildDirectory, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { createDarts501DailyService, type D501CalendarReads } from '../../src/modules/darts501-daily/darts501-daily.service.js';
import { dayEndsAt } from '../../src/modules/daily/daily.calendar.js';
import type { D501Category } from '../../src/modules/darts501/darts501.content.js';

// Buenos Aires is UTC-3: 2026-11-25 runs 03:00Z → 03:00Z next day.
const TODAY = '2026-11-25';
const NOON = new Date('2026-11-25T15:00:00Z');

type Served = { day: string; number: number; contentVersion: number; category: D501Category; directory: typeof directory; coverage: typeof coverage };
const dayNumber = (day: string) => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse('2026-10-24T00:00:00Z')) / 86_400_000) + 1;
const served = (day: string, id = `cat-${day}`, tier: D501Category['tier'] = 'medium'): Served =>
  ({ day, number: dayNumber(day), contentVersion: 7, category: { ...category(id, tier) }, directory, coverage });

function service(opts: { days: string[]; hydrated?: string[]; now?: Date; dbNow?: Date | (() => Date); reads?: Partial<D501CalendarReads> }) {
  const index = new Map(opts.days.map((d) => [d, served(d)]));
  const boards: string[] = [];
  const content = new Map([...index].filter(([d]) => !opts.hydrated || opts.hydrated.includes(d)));
  const dbNow = typeof opts.dbNow === 'function' ? opts.dbNow : () => (opts.dbNow as Date | undefined) ?? opts.now ?? NOON;
  const now = opts.now ?? NOON;
  const reads: D501CalendarReads = {
    clock: async () => dbNow().getTime(),
    cards: async () => [
      { categoryId: 'cat-2026-11-24', card: { kind: 'apps', competition: 'XX1', subject: { en: 'Invented FC', es: 'Inventado FC' }, crest: 'Invented FC' } },
      { categoryId: `cat-${TODAY}`, card: { kind: 'nt', competition: 'NT', subject: { en: 'Secretland' }, flag: 'zz' } },
      { categoryId: 'cat-2026-11-23', card: { kind: 'nonsense' } },
    ],
    dayStats: async () => [{ day: '2026-11-24', players: 12, checkouts: 5, bestDarts: 4 }],
    myRuns: async () => [],
    ...opts.reads,
  };
  return Object.assign(createDarts501DailyService({
    repo: {
      leaderboard: async (day: string) => { boards.push(day); return { players: 1, top: [] }; },
      rankOf: async () => null,
    } as never,
    calendar: reads,
    index: async () => index,
    content: async () => content,
    contentStale: () => undefined,
    now: () => now,
    reports: { file: async () => undefined },
  }), { boards });
}

describe('the look back at a closed day', () => {
  it('names a footballer the board holds under two records once', async () => {
    const past = served('2026-11-24');
    const twins = ['p0', 'p8'];
    const rows = past.category.entries.map(({ eid }) => ({ ...directory.entity(eid)!, ...(twins.includes(eid) ? { records: twins } : {}) })) as TenableEntity[];
    const top = async (from: typeof directory) => (await createDarts501DailyService({
      repo: { isClosed: async () => true } as never, index: async () => new Map([[past.day, past]]), content: async () => new Map([[past.day, { ...past, directory: from }]]),
      contentStale: () => undefined, now: () => NOON, reports: { file: async () => undefined },
    }).review(past.day, 'en')).top.map((man) => man.name);
    const before = await top(directory);
    expect(before).toEqual(expect.arrayContaining(['Aro Bandel', 'Quin Rask']));
    const after = await top(buildDirectory('player', 'rel', rows));
    expect(after).toEqual(expect.arrayContaining(['Aro Bandel']));
    expect(after).not.toContain('Quin Rask');
    expect(after).toHaveLength(before.length);
  });
});

describe('GET /darts501/days', () => {
  it("lists seeded days up to today; today's category stays secret (number and tier only), no future day is listed", async () => {
    const res = (await service({ days: ['2026-11-23', '2026-11-24', TODAY, '2026-11-26', '2026-11-27', '2026-12-10'] }).days('es')).response;
    expect(res.days.map((d) => d.day)).toEqual(['2026-11-23', '2026-11-24', TODAY]);
    const today = res.days.at(-1)!;
    expect(Object.keys(today).sort()).toEqual(['closed', 'day', 'number', 'tier']);
    expect(JSON.stringify(res)).not.toContain('Secretland');
    expect(JSON.stringify(res)).not.toContain('cat-2026-11-26');
    expect(res).toMatchObject({ today: TODAY, todaySeeded: true, tomorrowSeeded: true, seededThrough: '2026-11-27', nextOpensAt: dayEndsAt(TODAY).toISOString() });
  });

  it("a replica whose clock is ahead of the database's never opens the next day early", async () => {
    const res = (await service({ days: ['2026-11-24', TODAY], now: new Date('2026-11-25T03:00:05Z'), dbNow: new Date('2026-11-25T02:59:58Z') }).days('en')).response;
    expect(res.today).toBe('2026-11-24');
    expect(res.days.map((d) => d.day)).toEqual(['2026-11-24']);
    expect(res.days[0]).toEqual({ day: '2026-11-24', number: 32, tier: 'medium', closed: false });
    expect(res).toMatchObject({ todaySeeded: true, tomorrowSeeded: true, seededThrough: TODAY });
  });
});

describe('GET /darts501/me/days', () => {
  it("returns the player's own results: checkout, gave up, in progress (darts thrown so far) and a run on replaced content", async () => {
    const svc = service({
      days: ['2026-11-22', '2026-11-23', '2026-11-24', TODAY],
      reads: {
        myRuns: async () => [
          { day: '2026-11-22', contentVersion: 7, done: true, darts: 5, thrown: 5, remaining: -2, end: 'checkout' },
          { day: '2026-11-23', contentVersion: 7, done: true, darts: 3, thrown: 3, remaining: 140, end: 'gaveUp' },
          { day: '2026-11-24', contentVersion: 6, done: true, darts: 10, thrown: 10, remaining: 40, end: 'darts' },
          { day: TODAY, contentVersion: 7, done: false, darts: null, thrown: 2, remaining: 300, end: null },
          { day: '2026-11-01', contentVersion: 7, done: true, darts: 4, thrown: 4, remaining: 0, end: 'checkout' },
        ],
      },
    });
    const res = await svc.myDays({ kind: 'member', userId: 'u1' });
    expect(res.days).toEqual({
      '2026-11-22': { done: true, checkedOut: true, gaveUp: false, darts: 5, remaining: -2, stale: false },
      '2026-11-23': { done: true, checkedOut: false, gaveUp: true, darts: 3, remaining: 140, stale: false },
      '2026-11-24': { done: true, checkedOut: false, gaveUp: false, darts: 10, remaining: 40, stale: true },
      [TODAY]: { done: false, checkedOut: false, gaveUp: false, darts: 2, remaining: 300, stale: false },
    });
  });
});

describe('GET /darts501/leaderboard default day', () => {
  it("is today's board when today is seeded", async () => {
    const svc = service({ days: ['2026-11-24', TODAY] });
    expect((await svc.leaderboard(undefined, null)).day).toBe(TODAY);
  });

  it('falls back to the newest readable day before today on a gap, never a future one', async () => {
    const svc = service({ days: ['2026-11-20', '2026-11-23', '2026-11-27'] });
    expect((await svc.leaderboard(undefined, null)).day).toBe('2026-11-23');
    // A board whose footballers failed to load cannot be read: the one before it is shown, with its players.
    const outage = service({ days: ['2026-11-20', '2026-11-23', '2026-11-27'], hydrated: ['2026-11-20', '2026-11-27'] });
    expect(await outage.leaderboard(undefined, null)).toMatchObject({ day: '2026-11-20', players: 1 });
  });
});
