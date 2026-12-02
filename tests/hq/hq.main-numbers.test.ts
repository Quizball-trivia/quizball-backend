import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/hq/hq.analytics.service.js', () => ({ hqAnalyticsService: { analytics: vi.fn(async () => ({})) } }));

const { buildMainNumbers, computeMainNumbers, TOP_COUNTRIES } = await import('../../src/modules/hq/hq.main-numbers.js');
const posthog = await import('../../src/modules/hq/hq.posthog.js');

const country = (code: string, registered: number, played = 0, active30 = 0) => ({ country: code, registered, played, active30 });
const row = {
  registered: 900, played: 2400, d30: 1500, d7: 400, since: '2026-05-01',
  countries: [country('AR', 100, 80, 30), country('unknown', 120, 60, 60), country('GE', 300, 280, 90), country('BR', 100, 90, 40), ...Array.from({ length: 12 }, (_, i) => country(`X${String.fromCharCode(65 + i)}`, 12 - i))],
};
const now = new Date('2026-12-02T10:00:00Z');

describe('HQ main numbers', () => {
  it('keeps the ten countries with the most registered players, and counts accounts without one apart', () => {
    const m = buildMainNumbers({ row, last24Hours: 77, visitors: { total: 9000, since: '2026-02-01', source: 'posthog' }, now });
    expect(m).toMatchObject({
      generatedAt: '2026-12-02T10:00:00.000Z',
      visitors: { total: 9000, since: '2026-02-01', source: 'posthog' },
      played: { total: 2400, since: '2026-05-01' },
      registered: 900,
      active: { last30Days: 1500, last7Days: 400, last24Hours: 77 },
      countriesCount: 15,
      noCountry: 120,
    });
    expect(m.countries).toHaveLength(TOP_COUNTRIES);
    // Most registered first; equal counts by who played more.
    expect(m.countries.slice(0, 4)).toEqual([country('GE', 300, 280, 90), country('BR', 100, 90, 40), country('AR', 100, 80, 30), country('XA', 12)]);
    expect(m.countries.some((c) => c.country === 'unknown')).toBe(false);
  });

  it('takes visitors from PostHog, and from our own events when PostHog has nothing', async () => {
    const repo = { totals: vi.fn(async () => row), last24Hours: vi.fn(async () => 5), ownVisitors: vi.fn(async () => ({ total: 300, since: '2026-11-29', source: 'own' as const })) };
    const refresh = vi.fn(async () => undefined);
    const withPosthog = await computeMainNumbers(() => now.getTime(), { repo, refresh, posthogVisitors: async () => ({ total: 9000, since: '2026-02-01' }) });
    expect(withPosthog.visitors).toEqual({ total: 9000, since: '2026-02-01', source: 'posthog' });
    expect(repo.ownVisitors).not.toHaveBeenCalled();
    // The activity rollup is brought up to date before it is read.
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(repo.totals.mock.invocationCallOrder[0]!);

    const without = await computeMainNumbers(() => now.getTime(), { repo, refresh, posthogVisitors: async () => null });
    expect(without.visitors).toEqual({ total: 300, since: '2026-11-29', source: 'own' });
    repo.ownVisitors.mockResolvedValueOnce(null as never);
    expect((await computeMainNumbers(() => now.getTime(), { repo, refresh, posthogVisitors: async () => null })).visitors).toBeNull();
  });
});

describe('PostHog visitors ever', () => {
  const settings = { apiKey: 'phx_secret', projectId: '123', host: 'https://us.posthog.com' };
  beforeEach(() => posthog.clearPosthogCache());

  it('is null when PostHog is not connected or holds no pageviews', async () => {
    await expect(posthog.fetchPosthogVisitorsEver({ settings: null })).resolves.toBeNull();
    const empty = vi.fn(async () => new Response(JSON.stringify({ results: [[0, '1970-01-01']] }), { status: 200 }));
    await expect(posthog.fetchPosthogVisitorsEver({ settings, fetchImpl: empty as never })).resolves.toBeNull();
  });

  it('counts every pageview it holds, for an hour at a time, and keeps the last count when PostHog fails', async () => {
    let fail = false;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      if (fail) return new Response('{"detail":"phx_secret"}', { status: 500 });
      const q = JSON.parse(String(init.body)).query.query as string;
      expect(q).toContain("event = '$pageview'");
      expect(q).not.toContain('INTERVAL'); // no window: everything
      return new Response(JSON.stringify({ results: [[41234, '2026-02-03']] }), { status: 200 });
    });
    let t = 0;
    const opts = { settings, fetchImpl: fetchImpl as never, now: () => t };
    await expect(posthog.fetchPosthogVisitorsEver(opts)).resolves.toEqual({ total: 41234, since: '2026-02-03' });
    t = 59 * 60_000;
    await posthog.fetchPosthogVisitorsEver(opts);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fail = true;
    t = 2 * 60 * 60_000;
    await expect(posthog.fetchPosthogVisitorsEver(opts)).resolves.toEqual({ total: 41234, since: '2026-02-03' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    t = 26 * 60 * 60_000;
    await expect(posthog.fetchPosthogVisitorsEver(opts)).resolves.toBeNull();
  });
});
