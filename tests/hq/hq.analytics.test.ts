import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const unified = vi.hoisted(() => ({ unifiedAnalyticsSnapshot: vi.fn(), unifiedRetentionCohorts: vi.fn() }));
const stats = vi.hoisted(() => ({ gamesPerDay: vi.fn(), actives: vi.fn(), dauSeries: vi.fn() }));

// Table Derby's part is tested on its own (tests/hq/hq.partner.test.ts).
vi.mock('../../src/modules/partner-stats/partner-totals.js', () => ({ readPartnerSnapshot: vi.fn(async () => null) }));
vi.mock('../../src/modules/hq/hq.analytics-unified.repo.js', async (original) => ({
  ...(await original<typeof import('../../src/modules/hq/hq.analytics-unified.repo.js')>()),
  ...unified,
}));
vi.mock('../../src/modules/admin-stats/admin-stats.repo.js', () => ({ adminStatsRepo: stats }));

const { buildAnalytics, hqAnalyticsService } = await import('../../src/modules/hq/hq.analytics.service.js');
const posthog = await import('../../src/modules/hq/hq.posthog.js');

const NOW = new Date('2026-11-04T08:00:00Z'); // Wednesday, 12:00 Tbilisi
const TODAY = '2026-11-04';

beforeEach(() => vi.clearAllMocks());

describe('buildAnalytics', () => {
  const snapshot = {
    generated_at: '2026-11-04T08:00:00+00:00', timezone: 'Asia/Tbilisi', days: 3, total_registered_users: 120,
    series: [
      { date: '2026-11-02', new_users: 1, active_players: 4, active_all: 8, matches: 2 },
      { date: '2026-11-03', new_users: 0, active_players: 0, active_all: 0, matches: 0 },
      { date: '2026-11-04', new_users: 2, active_players: 5, active_all: 11, matches: 1 },
    ],
    actives: { dau: 5, wau: 9, mau: 20 }, actives_all: { dau: 11, wau: 30, mau: 70 }, modes: [], modes_by_day: [],
    countries: [
      { country: 'GE', players: 3, registered: 50 }, { country: 'unknown', players: 0, registered: 60 },
      { country: 'TR', players: 7, registered: 10 },
    ],
  };
  const games = [
    { day: '2026-11-01', mode: 'ranked', games: 100 }, // outside the window
    ...['ranked', 'friendly', 'grid', 'daily', 'auction', 'party_quiz', 'squad_spin', 'trivia_mines'].map((mode, i) => ({
      day: '2026-11-02', mode, games: 10 - i,
    })),
    { day: '2026-11-04', mode: 'ranked', games: 5 },
  ];

  it('merges sources into the API shape', () => {
    const a = buildAnalytics({
      days: 3, snapshot: snapshot as never, games,
      retention: [{ cohort_start: '2026-10-26', size: 4, d1: '0.25', d7: null, d30: null }],
    });
    expect(a.series).toEqual([
      { date: '2026-11-02', newUsers: 1, activePlayers: 8, matches: 52 },
      { date: '2026-11-03', newUsers: 0, activePlayers: 0, matches: 0 },
      { date: '2026-11-04', newUsers: 2, activePlayers: 11, matches: 5 },
    ]);
    expect(a.actives).toEqual({ dau: 11, wau: 30, mau: 70 });
    expect(a.totals).toEqual({ registeredUsers: 120, tableDerbyUsers: 0, usersInclPartners: 120 });
    expect(a.tableDerby).toBeNull();
    expect(a.modes[0]).toEqual({ mode: 'ranked', matches: 15, share: 0.263 });
    expect(a.modes).toHaveLength(8);
    // top 6 + other, zero-filled for every day
    expect(Object.keys(a.modesByDay[0]).sort()).toEqual(
      ['date', 'ranked', 'friendly', 'grid', 'daily', 'auction', 'party_quiz', 'other'].sort()
    );
    expect(a.modesByDay[0].other).toBe(3 + 4);
    expect(a.modesByDay[1]).toMatchObject({ ranked: 0, other: 0 });
    expect(a.modesByDay[2].ranked).toBe(5);
    expect(a.modeLabels).toMatchObject({ ranked: 'Kickoff', grid: 'Football Grid', other: 'Other' });
    expect(a.countries.map((c) => c.country)).toEqual(['TR', 'GE', 'unknown']);
    expect(a.retention).toEqual([{ cohortStart: '2026-10-26', size: 4, d1: 0.25, d7: null, d30: null }]);
    expect(a.generatedAt).toBe('2026-11-04T08:00:00.000Z');
  });

  it('counts Freecroco and Table Derby players in the totals and the breakdown', () => {
    const period = (quizball: number, members: number, guests: number, freecroco: number) => ({ quizball, members, guests, freecroco });
    const breakdown = { dau: period(9, 5, 4, 2), wau: period(25, 9, 16, 5), mau: period(60, 20, 40, 10) };
    const a = buildAnalytics({
      days: 3, games, retention: [],
      snapshot: { ...snapshot, freecroco_users: 30, actives_breakdown: breakdown } as never,
      partner: { day: TODAY, updatedAt: NOW.toISOString(), totalUsers: 7, newUsers: 1, matches: 4, dau: 2, wau: 3, mau: 6, days: [] },
    });
    expect(a.totals).toEqual({ registeredUsers: 120, freecrocoUsers: 30, tableDerbyUsers: 7, usersInclPartners: 157 });
    expect(a.actives).toEqual({
      dau: 13, wau: 33, mau: 76,
      breakdown: {
        dau: { ...breakdown.dau, tableDerby: 2 },
        wau: { ...breakdown.wau, tableDerby: 3 },
        mau: { ...breakdown.mau, tableDerby: 6 },
      },
    });
  });
});

describe('PostHog client', () => {
  const settings = { apiKey: 'phx_secret', projectId: '123', host: 'https://us.posthog.com' };
  beforeEach(() => posthog.clearPosthogCache());

  it('runs HogQL queries, shapes results and caches for 10 minutes', async () => {
    const answers: Record<string, unknown[][]> = {
      day: [['2026-11-03', 40, 120], ['2026-11-04', 55, 150]],
      geoip: [['GE', 30], [null, 5]],
      referring: [['google.com', 20]],
      pathname: [['/', 300]],
      first_match: [[95, 12, 7]],
    };
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      const q = JSON.parse(String(init.body)).query;
      expect(q.kind).toBe('HogQLQuery');
      expect(url).toBe('https://us.posthog.com/api/projects/123/query/');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer phx_secret');
      const key = Object.keys(answers).find((k) => q.query.includes(k))!;
      return new Response(JSON.stringify({ results: answers[key] }), { status: 200 });
    });
    let t = 0;
    const res = await posthog.fetchPosthogAnalytics(30, { settings, fetchImpl: fetchImpl as never, now: () => t });
    expect(res).toEqual({
      connected: true,
      visitorsByDay: [{ date: '2026-11-03', visitors: 40, pageviews: 120 }, { date: '2026-11-04', visitors: 55, pageviews: 150 }],
      topCountries: [{ country: 'GE', visitors: 30 }, { country: 'unknown', visitors: 5 }],
      topReferrers: [{ source: 'google.com', visitors: 20 }],
      topPages: [{ path: '/', views: 300 }],
      funnel: { visitors: 95, signups: 12, firstMatch: 7 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    const funnelQuery = fetchImpl.mock.calls.map((c) => JSON.parse(String(c[1].body)).query.query).find((q: string) => q.includes('first_match'));
    expect(funnelQuery).toContain("'account_created'");
    expect(funnelQuery).toContain("'match_started'");
    t = 9 * 60_000;
    await posthog.fetchPosthogAnalytics(30, { settings, fetchImpl: fetchImpl as never, now: () => t });
    expect(fetchImpl).toHaveBeenCalledTimes(5); // cached
    t = 11 * 60_000;
    await posthog.fetchPosthogAnalytics(30, { settings, fetchImpl: fetchImpl as never, now: () => t });
    expect(fetchImpl).toHaveBeenCalledTimes(10);
  });

  it('turns failures into { connected: true, error } without leaking the key', async () => {
    const unauthorized = vi.fn(async () => new Response('{"detail":"bad key phx_secret"}', { status: 401 }));
    const r1 = await posthog.fetchPosthogAnalytics(7, { settings, fetchImpl: unauthorized as never });
    expect(r1).toEqual({ connected: true, error: expect.stringContaining('rejected the API key') });
    expect(JSON.stringify(r1)).not.toContain('phx_secret');
    const down = vi.fn(async () => { throw new TypeError('fetch failed'); });
    expect(await posthog.fetchPosthogAnalytics(7, { settings, fetchImpl: down as never })).toEqual({
      connected: true, error: 'Could not reach PostHog',
    });
    // errors are not cached
    const ok = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    const r3 = await posthog.fetchPosthogAnalytics(7, { settings, fetchImpl: ok as never });
    expect(r3).toMatchObject({ connected: true, funnel: { visitors: 0 } });
  });
});

describe('analytics single-flight', () => {
  const snapshot = {
    generated_at: NOW.toISOString(), timezone: 'Asia/Tbilisi', days: 30, total_registered_users: 0,
    series: [{ date: TODAY, new_users: 0, active_players: 0, matches: 0 }], actives: { dau: 0, wau: 0, mau: 0 },
    modes: [], modes_by_day: [], countries: [],
  };
  beforeEach(() => {
    hqAnalyticsService.clearCache();
    stats.actives.mockResolvedValue({ dau: 0, wau: 0, mau: 0 });
    stats.dauSeries.mockResolvedValue([]);
    stats.gamesPerDay.mockResolvedValue([]);
    unified.unifiedRetentionCohorts.mockResolvedValue([]);
  });

  it('runs the queries sequentially and shares one computation between concurrent requests', async () => {
    // Games first (it refreshes the hq.games_days rollup the snapshot reads), then the snapshot, one at a time.
    let release!: () => void;
    unified.unifiedAnalyticsSnapshot.mockResolvedValue(snapshot);
    stats.gamesPerDay.mockImplementationOnce(() => new Promise((r) => { release = () => r([]); }));
    const a = hqAnalyticsService.analytics(30);
    const b = hqAnalyticsService.analytics(30);
    await Promise.resolve();
    expect(unified.unifiedAnalyticsSnapshot).not.toHaveBeenCalled(); // waits for the games query
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(unified.unifiedAnalyticsSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe('analytics actives', () => {
  const snapshot = {
    generated_at: NOW.toISOString(), timezone: 'Asia/Tbilisi', days: 30, total_registered_users: 0,
    series: [{ date: TODAY, new_users: 0, active_players: 2, active_all: 3, matches: 0 }],
    actives: { dau: 2, wau: 2, mau: 2 }, actives_all: { dau: 3, wau: 4, mau: 5 }, modes: [], modes_by_day: [], countries: [],
  };
  beforeEach(() => {
    hqAnalyticsService.clearCache();
    unified.unifiedAnalyticsSnapshot.mockResolvedValue(snapshot);
    stats.gamesPerDay.mockResolvedValue([]);
    unified.unifiedRetentionCohorts.mockResolvedValue([]);
  });

  it('analytics no longer runs the raw-table admin-stats actives/DAU scans', async () => {
    const a = await hqAnalyticsService.analytics(30);
    expect(stats.actives).not.toHaveBeenCalled();
    expect(stats.dauSeries).not.toHaveBeenCalled();
    expect(a.actives).toEqual({ dau: 3, wau: 4, mau: 5 }); // guests included, from the rollup
    expect(a.series[0].activePlayers).toBe(3);
  });
});
