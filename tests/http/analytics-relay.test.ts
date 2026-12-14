import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

import '../setup.js';
import { createApp } from '../../src/app.js';
import { config } from '../../src/core/config.js';
import { __test } from '../../src/core/analytics/first-party.js';
import { resetRelayRateLimit, takeRelayBudget } from '../../src/http/routes/analytics-relay.routes.js';

const SECRET = 'relay-secret-for-tests-0123456789';

const event = (overrides: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  event: '$pageview',
  ts: new Date().toISOString(),
  distinct_id: 'anon-1',
  props: { $pathname: '/en', $host: 'quizball.io' },
  ...overrides,
});

describe('POST /api/v1/e', () => {
  let app: Express;

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(() => {
    __test.reset();
    resetRelayRateLimit();
    config.ANALYTICS_RELAY_SECRET = SECRET;
    config.ANALYTICS_EVENTS_ENABLED = true;
  });

  afterEach(() => {
    __test.reset();
    config.ANALYTICS_RELAY_SECRET = undefined;
  });

  const post = (body: unknown, headers: Record<string, string> = { 'x-qb-relay-secret': SECRET }) =>
    request(app).post('/api/v1/e').set(headers).send(body as object);

  it('is 404 when no relay secret is configured', async () => {
    config.ANALYTICS_RELAY_SECRET = undefined;
    const res = await post({ events: [event()] });
    expect(res.status).toBe(404);
  });

  it('is 401 with a missing or wrong secret', async () => {
    expect((await post({ events: [event()] }, {})).status).toBe(401);
    expect((await post({ events: [event()] }, { 'x-qb-relay-secret': `${SECRET}x` })).status).toBe(401);
    expect((await post({ events: [event()] }, { 'x-qb-relay-secret': 'short' })).status).toBe(401);
    expect(__test.queueLength()).toBe(0);
  });

  it('accepts the trailer funnel and keeps its placement and watch percentage', async () => {
    const actions = ['impression', 'click', 'started', 'progress', 'completed', 'skip', 'close', 'error'];
    const events = actions.map(action => event({
      event: 'season3_trailer_' + action,
      props: { placement: 'banner', percent: 75 },
    }));
    const res = await post({ events: [...events, event({ event: 'season3_trailer_unknown' })] });
    expect(res.body).toEqual({ accepted: 8, dropped: 1 });
    expect(__test.peek()[3]).toMatchObject({
      event: 'season3_trailer_progress', props: { placement: 'banner', percent: 75 },
    });
  });

  it('accepts allowlisted events and drops the rest', async () => {
    const res = await post(
      {
        events: [
          event({ props: { $pathname: '/en/play', $session_id: 's1', email: 'x', mode: 'quiz' } }),
          event({ event: 'onboarding_completed' }),
          event({ event: 'lobby_joined' }),
          event({ event: 'partner_session_started' }),
          event({ event: '$autocapture' }),
          event({ id: 'not-a-uuid' }),
          event({ ts: 'yesterday' }),
        ],
      },
      { 'x-qb-relay-secret': SECRET, 'x-qb-country': 'GE', 'x-qb-client-key': 'k1', authorization: 'Bearer ignored' },
    );
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ accepted: 2, dropped: 5 });
    expect(__test.peek()).toEqual([
      expect.objectContaining({
        event: '$pageview', source: 'web', distinct_id: 'anon-1', user_id: null, session_id: 's1', path: '/en/play',
        country: 'GE', props: { mode: 'quiz' },
      }),
      expect.objectContaining({ event: 'onboarding_completed', source: 'web' }),
    ]);
  });

  it('ignores a malformed country header and clamps the timestamp', async () => {
    const res = await post(
      { events: [event({ ts: '2020-01-01T00:00:00Z' })] },
      { 'x-qb-relay-secret': SECRET, 'x-qb-country': 'georgia' },
    );
    expect(res.status).toBe(202);
    const [row] = __test.peek();
    expect(row.country).toBeNull();
    expect(Date.now() - Date.parse(row.ts)).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(Date.now() - Date.parse(row.ts)).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5_000);
  });

  it('rejects an empty or oversized batch', async () => {
    expect((await post({ events: [] })).status).toBe(422);
    expect((await post({ events: Array.from({ length: 51 }, () => event()) })).status).toBe(422);
    expect((await post({ nope: true })).status).toBe(422);
  });

  it('refuses bodies over 64 KB', async () => {
    const res = await post({ events: [event({ props: { pad: 'x'.repeat(70 * 1024) } })] });
    expect(res.status).toBe(413);
  });

  it('limits each client key to 600 events a minute', async () => {
    const batch = () => ({ events: Array.from({ length: 50 }, () => event()) });
    const headers = { 'x-qb-relay-secret': SECRET, 'x-qb-client-key': 'busy' };
    let accepted = 0;
    let dropped = 0;
    for (let i = 0; i < 13; i += 1) {
      const res = await post(batch(), headers);
      expect(res.status).toBe(202);
      accepted += res.body.accepted;
      dropped += res.body.dropped;
    }
    expect(accepted).toBe(600);
    expect(dropped).toBe(50);
    const other = await post(batch(), { 'x-qb-relay-secret': SECRET, 'x-qb-client-key': 'other' });
    expect(other.body).toEqual({ accepted: 50, dropped: 0 });
  });
});

describe('relay rate limit window', () => {
  beforeEach(() => resetRelayRateLimit());

  it('slides: the previous minute still counts in proportion', () => {
    const start = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
    expect(takeRelayBudget('k', 600, start)).toBe(600);
    expect(takeRelayBudget('k', 1, start + 59_000)).toBe(0);
    // Halfway through the next minute half of the previous minute's 600 still counts.
    expect(takeRelayBudget('k', 600, start + 90_000)).toBe(300);
    // Two minutes on, nothing counts.
    expect(takeRelayBudget('k', 600, start + 180_000)).toBe(600);
  });
});
