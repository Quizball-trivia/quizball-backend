import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captureMock = vi.fn();
const postHogCtor = vi.fn();
vi.mock('posthog-node', () => ({
  PostHog: vi.fn().mockImplementation(() => {
    postHogCtor();
    return { capture: (...a: unknown[]) => captureMock(...a), shutdown: () => Promise.resolve() };
  }),
}));

const users = new Map<string, { is_ai: boolean; is_guest?: boolean; partner_slug?: string | null }[]>();
vi.mock('../../src/db/index.js', () => {
  const sql = (_strings: TemplateStringsArray, ...values: unknown[]) => Promise.resolve(users.get(String(values[0])) ?? []);
  sql.json = (value: unknown) => ({ __json: value });
  return { sql, withStatementTimeout: (fn: (tx: unknown) => unknown) => fn(sql) };
});

vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const MEMBER = '11111111-1111-4111-8111-111111111111';
const AI = '22222222-2222-4222-8222-222222222222';
const NO_ROW = '33333333-3333-4333-8333-333333333333';
const PARTNER = '44444444-4444-4444-8444-444444444444';

type Mod = typeof import('../../src/core/analytics.js');
type FirstParty = typeof import('../../src/core/analytics/first-party.js');
let analytics: Mod;
let firstParty: FirstParty;

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  vi.resetModules();
  captureMock.mockClear();
  postHogCtor.mockClear();
  users.clear();
  users.set(MEMBER, [{ is_ai: false, is_guest: false }]);
  users.set(AI, [{ is_ai: true, is_guest: false }]);
  users.set(PARTNER, [{ is_ai: false, is_guest: false, partner_slug: 'freecroco' }]);
  delete process.env.POSTHOG_API_KEY;
  analytics = await import('../../src/core/analytics.js');
  firstParty = await import('../../src/core/analytics/first-party.js');
  firstParty.__test.reset();
});

afterEach(() => {
  firstParty.__test.reset();
  delete process.env.POSTHOG_API_KEY;
});

describe('trackEvent first-party mirror', () => {
  it('mirrors allowlisted events without a PostHog key', async () => {
    analytics.trackEvent('match_started', MEMBER, { mode: 'ranked', email: 'x' });
    await settle();
    expect(postHogCtor).not.toHaveBeenCalled();
    const [row] = firstParty.__test.peek();
    expect(row).toMatchObject({
      event: 'match_started', source: 'server', distinct_id: MEMBER, user_id: MEMBER, country: null,
      props: { mode: 'ranked', access_type: 'member', event_source: 'server', environment: 'local' },
    });
    expect(row.props).not.toHaveProperty('email');
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps partner tags and the PostHog capture unchanged when a key is set', async () => {
    process.env.POSTHOG_API_KEY = 'test-key';
    analytics.trackEvent('partner_play_started', PARTNER, { game: 'ranked' });
    await settle();
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0].properties).toMatchObject({
      access_type: 'partner', partner_slug: 'freecroco', $process_person_profile: false, event_source: 'server',
    });
    expect(firstParty.__test.peek()[0]).toMatchObject({
      user_id: PARTNER, props: { access_type: 'partner', partner_slug: 'freecroco' },
    });
  });

  it('mirrors allowlisted events that PostHog no longer receives', async () => {
    process.env.POSTHOG_API_KEY = 'test-key';
    analytics.trackEvent('match_completed', MEMBER, { match_id: 'm' });
    await settle();
    expect(captureMock).not.toHaveBeenCalled();
    expect(firstParty.__test.peek().map((r) => r.event)).toEqual(['match_completed']);
  });

  it('does not mirror events outside the allowlist', async () => {
    process.env.POSTHOG_API_KEY = 'test-key';
    analytics.trackEvent('ranked_queue_left', MEMBER);
    analytics.trackEvent('draft_started', MEMBER);
    await settle();
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(firstParty.__test.peek()).toEqual([]);
  });

  it('skips AI users', async () => {
    analytics.trackEvent('match_started', AI);
    await settle();
    expect(firstParty.__test.peek()).toEqual([]);
  });

  it('leaves user_id empty when the id is not a known user', async () => {
    analytics.trackEvent('api_error', NO_ROW, { status: 500 });
    analytics.trackEvent('api_error', 'anon-web-id', { status: 500 });
    await settle();
    expect(firstParty.__test.peek().map((r) => [r.distinct_id, r.user_id])).toEqual(expect.arrayContaining([
      [NO_ROW, null], ['anon-web-id', null],
    ]));
    expect(firstParty.__test.peek()).toHaveLength(2);
  });

  it('uses the delivery uuid and occurrence time, falling back to a random id', async () => {
    const uuid = analytics.stableAnalyticsEventUuid('k');
    analytics.trackEvent('match_started', MEMBER, {}, { uuid, occurredAt: '2026-11-30T09:00:00.000Z' });
    analytics.trackEvent('match_started', MEMBER, {}, { uuid: 'not-a-uuid' });
    await settle();
    const [first, second] = firstParty.__test.peek();
    expect(first).toMatchObject({ id: uuid, ts: '2026-11-30T09:00:00.000Z' });
    expect(second.id).not.toBe('not-a-uuid');
    expect(second.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('shutdown waits for deferred events and drains them', async () => {
    analytics.trackEvent('match_started', MEMBER);
    await analytics.shutdownAnalyticsEvents();
    expect(firstParty.__test.queueLength()).toBe(0);
    expect(firstParty.__test.totals()).toMatchObject({ enqueued: 1, inserted: 1 });
  });
});
