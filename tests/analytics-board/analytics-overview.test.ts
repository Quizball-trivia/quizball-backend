import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { logger } from '../../src/core/logger.js';
import { config } from '../../src/core/config.js';
import { overviewIds } from '../../src/modules/analytics-board/overview-ids.js';
import { snapshotIds } from '../../src/modules/analytics-board/analytics-board.snapshot-ids.js';
import { addDays } from '../../src/modules/analytics-board/analytics-board.days.js';

const original = { ...config };
const at = '2026-12-12T13:00:00.000Z';
const today = '2026-12-12';
const dates = Array.from({ length: 90 }, (_, i) => addDays(today, i - 89));
const download = vi.fn();

function payload() {
  const tiles: Record<string, unknown[]> = Object.fromEntries(
    [...overviewIds, ...snapshotIds.filter((id) => id.startsWith('td-'))].map((id) => [id, []]),
  );
  tiles['12142642'] = Array.from({ length: 3 }, () => ({ including_guests: 10 }));
  tiles['11916540'] = [{ registered_members: 105 }];
  return {
    version: 2,
    source: 'clickhouse-prod',
    fromDay: dates[0],
    computedAt: at,
    tiles,
    website: Object.fromEntries(
      [7, 30, 90].map((n) => [
        n,
        {
          connected: true,
          source: 'own',
          visitorsByDay: dates.slice(-n).map((date) => ({ date, visitors: 4, pageviews: 7 })),
          topCountries: [{ country: 'TR', visitors: 2 }, { country: 'unknown', visitors: 1 }, { country: 'BR', visitors: 3 }],
          topReferrers: [],
          topPages: [],
          funnel: { visitors: 4, signups: 1, firstMatch: 1 },
        },
      ]),
    ),
    core: {
      totals: { qb: 100, fcUsers: 2, played: 22, since: '2026-02-05' },
      visitors: { total: 400, since: '2026-02-07' },
      daily: dates.map((day) => ({ day, total: 9, members: 4, guests: 3, partners: 2, signups: 2, newfc: 1 })),
      games: [{ day: today, mode: 'ranked', games: 10 }],
      derby: dates.slice().reverse().map((day) => ({
        day,
        total_users: 3,
        new_users: 1,
        active_users: 1,
        active_7d: 1,
        active_30d: 1,
        matches: 2,
        synced_at: '2026-12-12 17:00',
      })),
      countries: [
        { country: 'AR', registered: 30, played: 9, active7: 2, active30: 4, active90: 8 },
        { country: 'unknown', registered: 5, played: 1, active7: 0, active30: 1, active90: 1 },
        { country: 'GE', registered: 60, played: 12, active7: 3, active30: 6, active90: 9 },
      ],
      retention: Array.from({ length: 16 }, (_, i) => ({
        cohort_start: addDays(today, -5 - i * 7),
        size: 4,
        d1: null,
        d7: null,
        d30: null,
      })),
      periods: Array.from({ length: 3 }, () => ({ total: 9, members: 4, guests: 3, freecroco: 2 })),
    },
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(at));
  Object.assign(config, {
    NODE_ENV: 'prod',
    ANALYTICS_BOARD_SNAPSHOTS: 'clickhouse-prod-v2',
    SUPABASE_URL: 'https://example.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'test',
  });
  vi.stubGlobal('fetch', download);
});
afterEach(() => {
  Object.assign(config, original);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('requires full history, every routed chart and consistent platform totals', async () => {
  const { parseOverview } = await import('../../src/modules/analytics-board/overview-contract.js');
  expect(() => parseOverview(payload())).not.toThrow();
  const broken = payload();
  delete broken.tiles[overviewIds[0]];
  expect(() => parseOverview(broken)).toThrow();
  expect(() => parseOverview({ ...payload(), source: 'staging' })).toThrow();
  expect(() => parseOverview({ ...payload(), fromDay: today })).toThrow();
  const wrong = payload();
  wrong.core.periods[0].guests++;
  expect(() => parseOverview(wrong)).toThrow();
  const short = payload();
  short.website[90].visitorsByDay.pop();
  expect(() => parseOverview(short)).toThrow();
});

it('accepts exact decimal count strings and rejects invalid or inconsistent counts', async () => {
  const { parseOverview } = await import('../../src/modules/analytics-board/overview-contract.js');
  const data = payload();
  data.tiles['12142642'] = Array.from({ length: 3 }, () => ({ including_guests: '10' }));
  data.tiles['11916540'] = [{ registered_members: '105' }];
  expect(() => parseOverview(data)).not.toThrow();
  for (const invalid of [null, '', ' ', 'not a number', '104', '105.0', '1.05e2']) {
    data.tiles['11916540'] = [{ registered_members: invalid }];
    expect(() => parseOverview(data)).toThrow();
  }
  data.core.totals.qb = data.core.totals.fcUsers = data.core.derby[0].total_users = 0;
  for (const invalid of [null, '', ' ']) {
    data.tiles['11916540'] = [{ registered_members: invalid }];
    expect(() => parseOverview(data)).toThrow();
  }
  data.tiles['11916540'] = [{ registered_members: '0' }];
  expect(() => parseOverview(data)).not.toThrow();
  data.tiles['12142642'][1] = { including_guests: '11' };
  expect(() => parseOverview(data)).toThrow();
});

it('requires Table Derby coverage for every day of the longest Players window', async () => {
  const { parseOverview } = await import('../../src/modules/analytics-board/overview-contract.js');
  const data = payload();
  data.core.derby[30].day = data.core.derby[31].day;
  expect(() => parseOverview(data)).toThrow();
  for (const length of [1, 7, 30, 89]) {
    const partial = payload();
    partial.core.derby.length = length;
    expect(() => parseOverview(partial)).toThrow();
  }
});

it('shares a single validated download across HQ pages and keeps the old timestamp on failures', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const { hqAnalyticsService: hq } = await import('../../src/modules/hq/hq.analytics.service.js');
  const { hqMainNumbers: home } = await import('../../src/modules/hq/hq.main-numbers.js');
  const { analyticsBoardService: board } = await import('../../src/modules/analytics-board/analytics-board.service.js');
  download
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementationOnce(() => Promise.resolve(Response.json(payload())));
  await expect(hq.posthog(30)).rejects.toThrow('temporarily unavailable');
  expect(warn).toHaveBeenCalledWith({ reason: 'storage', retained: false }, 'HQ overview refresh failed');
  vi.advanceTimersByTime(6000);
  const [p, w, m, b] = await Promise.all([
    hq.analytics(7, { fresh: true }),
    hq.posthog(90),
    home.get(),
    board.tilesBatch(overviewIds, { cachedOnly: true }),
  ]);
  expect(download).toHaveBeenCalledTimes(2);
  expect(Object.keys(b.tiles)).toHaveLength(77);
  expect(p.actives.dau).toBe(10);
  expect(p.series).toHaveLength(7);
  expect(p.series.at(-1)).toMatchObject({ matches: 10, activePlayers: 10, newUsers: 4 });
  expect((await hq.analytics(90)).series[0]).toMatchObject({ date: dates[0], activePlayers: 10, newUsers: 4 });
  expect(m.registered).toBe(105);
  // Each number by country, biggest first; accounts and visitors without one are in the totals only.
  expect(m.countries).toEqual([
    { country: 'GE', registered: 60, played: 12, active30: 6, active7: 3 },
    { country: 'AR', registered: 30, played: 9, active30: 4, active7: 2 },
  ]);
  expect(m.visitorCountries).toEqual([{ country: 'BR', visitors: 3 }, { country: 'TR', visitors: 2 }]);
  expect(m.active.last24Hours).toBe(p.actives.dau);
  expect(w).toMatchObject({ engine: 'clickhouse', generatedAt: at });
  expect(await hq.warmPlayers(30)).toBe('skipped');
  expect(await hq.warmWebsite(30)).toBe('skipped');
  expect(await home.warm()).toBe('skipped');
  vi.advanceTimersByTime(130000);
  const partial = payload();
  partial.core.derby.pop();
  download.mockRejectedValueOnce(Error('private transport details'))
    .mockResolvedValueOnce(new Response('private invalid JSON'))
    .mockResolvedValueOnce(Response.json(partial))
    .mockResolvedValueOnce(Response.json({ ...payload(), computedAt: '2026-12-12T12:59:00.000Z' }))
    .mockResolvedValueOnce(Response.json({ ...payload(), computedAt: '2026-12-12T15:00:00.000Z' }));
  for (const reason of ['storage', 'json', 'contract', 'timestamp', 'timestamp']) {
    expect((await hq.analytics(30)).generatedAt).toBe(at);
    expect(warn).toHaveBeenLastCalledWith({ reason, retained: true }, 'HQ overview refresh failed');
    vi.advanceTimersByTime(6000);
  }
});
