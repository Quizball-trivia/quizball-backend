import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
          topCountries: [],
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
      derby: [
        {
          day: today,
          total_users: 3,
          new_users: 1,
          active_users: 1,
          active_7d: 1,
          active_30d: 1,
          matches: 2,
          synced_at: '2026-12-12 17:00',
        },
      ],
      countries: [],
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

it('shares a single validated download across HQ pages and keeps the old timestamp on failures', async () => {
  const { hqAnalyticsService: hq } = await import('../../src/modules/hq/hq.analytics.service.js');
  const { hqMainNumbers: home } = await import('../../src/modules/hq/hq.main-numbers.js');
  const { analyticsBoardService: board } = await import('../../src/modules/analytics-board/analytics-board.service.js');
  download
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementationOnce(() => Promise.resolve(Response.json(payload())));
  await expect(hq.posthog(30)).rejects.toThrow('temporarily unavailable');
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
  expect(m.registered).toBe(105);
  expect(m.active.last24Hours).toBe(p.actives.dau);
  expect(w).toMatchObject({ engine: 'clickhouse', generatedAt: at });
  expect(await hq.warmPlayers(30)).toBe('skipped');
  expect(await hq.warmWebsite(30)).toBe('skipped');
  expect(await home.warm()).toBe('skipped');
  vi.advanceTimersByTime(130000);
  download.mockRejectedValueOnce(Error('offline'));
  expect((await hq.analytics(30)).generatedAt).toBe(at);
});
