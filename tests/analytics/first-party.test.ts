import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inserts: unknown[][] = [];
let insertShouldFail = false;
vi.mock('../../src/db/index.js', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join('').includes('INSERT INTO analytics.events')) return Promise.resolve([]);
    if (insertShouldFail) return Promise.reject(new Error('db down'));
    const json = values.find((v): v is { __json: unknown[] } => typeof v === 'object' && v !== null && '__json' in v);
    inserts.push(json?.__json ?? []);
    return Promise.resolve([]);
  };
  sql.json = (value: unknown) => ({ __json: value });
  return { sql, withStatementTimeout: (fn: (tx: unknown) => unknown) => fn(sql) };
});

const warn = vi.fn();
vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: (...a: unknown[]) => warn(...a), error: vi.fn(), debug: vi.fn() },
}));

import { config } from '../../src/core/config.js';
import {
  __test,
  buildServerEventRow,
  buildWebEventRow,
  clampWebTimestamp,
  enqueueAnalyticsEvent,
  isFirstPartyEvent,
  isServerOnlyEvent,
  sanitizeEventProperties,
  stopAnalyticsEvents,
} from '../../src/core/analytics/first-party.js';

const row = (n: number) => buildServerEventRow({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  event: 'match_started',
  distinctId: 'd',
  userId: null,
  occurredAt: new Date('2026-11-30T10:00:00Z'),
  properties: { n },
});

beforeEach(() => {
  __test.reset();
  inserts.length = 0;
  insertShouldFail = false;
  warn.mockClear();
  config.ANALYTICS_EVENTS_ENABLED = true;
});

afterEach(() => {
  __test.reset();
});

describe('allowlist', () => {
  it('keeps only allowlisted events', () => {
    expect(isFirstPartyEvent('$pageview')).toBe(true);
    expect(isFirstPartyEvent('partner_play_started')).toBe(true);
    expect(isFirstPartyEvent('draft_started')).toBe(false);
    expect(isFirstPartyEvent('$autocapture')).toBe(false);
  });

  it('marks server-only events, including every partner_* event', () => {
    for (const e of ['account_created', 'match_completed', 'lobby_created', 'lobby_joined',
      'ranked_queue_join_ignored', 'partner_session_started', 'partner_anything_new']) {
      expect(isServerOnlyEvent(e)).toBe(true);
    }
    for (const e of ['$pageview', 'signup_click', 'game_start', 'api_error', 'onboarding_completed', 'game_view',
      'game_complete', 'match_started', 'match_forfeit', 'matchmaking_started']) {
      expect(isServerOnlyEvent(e)).toBe(false);
      expect(isFirstPartyEvent(e)).toBe(true);
    }
  });
});

describe('sanitizeEventProperties', () => {
  it('moves PostHog columns out of props', () => {
    const { columns, props } = sanitizeEventProperties({
      $pathname: '/en/play', $host: 'quizball.io', $referring_domain: '$direct', $browser: 'Chrome', $os: 'iOS',
      $device_type: 'Mobile', $session_id: 'sess-1', mode: 'ranked',
    });
    expect(columns).toEqual({
      path: '/en/play', host: 'quizball.io', referring_domain: '$direct', browser: 'Chrome', os: 'iOS',
      device_type: 'Mobile', session_id: 'sess-1',
    });
    expect(props).toEqual({ mode: 'ranked' });
  });

  it('drops personal and PostHog bookkeeping keys, keeps URL parts and custom props', () => {
    const { props } = sanitizeEventProperties({
      email: 'x', $email: 'x', user_phone: 'x', password: 'x', access_token: 'x', token: 'x', nickname: 'x',
      $name: 'x', name: 'x', $set: { a: 1 }, $set_once: { a: 1 }, $active_feature_flags: ['a'],
      '$feature/new-play': true, $elements_chain: 'x', $elements: [], $sent_at: 'x', $lib_version: '1',
      $insert_id: 'x', $window_id: 'x', $pageview_id: 'x', $time: 1, distinct_id: 'x',
      $lib_rate_limit_remaining_tokens: 5,
      $current_url: 'https://quizball.io/en', $referrer: '$direct', $search_engine: 'google',
      $initial_pathname: '/en', $session_entry_pathname: '/en', utm_source: 'tiktok', $lib: 'web',
      $web_vitals_LCP_value: 1234.5, quiz_slug: 'q', is_guest: false, score: 3,
    });
    expect(props).toEqual({
      $current_url: 'https://quizball.io/en', $referrer: '$direct', $search_engine: 'google',
      $initial_pathname: '/en', $session_entry_pathname: '/en', utm_source: 'tiktok', $lib: 'web',
      $web_vitals_LCP_value: 1234.5, quiz_slug: 'q', is_guest: false, score: 3,
    });
  });

  it('masks nicknames, ids and tokens in URLs and keeps only campaign query parameters', () => {
    const { columns, props } = sanitizeEventProperties({
      $pathname: '/en/profile/SomePlayer',
      $current_url: 'https://quizball.io/football-quiz/liverpool-2024?preview=abc&utm_source=tiktok#x',
      $referrer: 'https://www.google.com/search?q=private',
      $initial_current_url: 'https://quizball.io/join/7f1c2a9e-1b2c-4d5e-8f90-123456789abc',
      $session_entry_url: 'https://quizball.io/reset/Ab3dEf6hIj9kLm2nOp5qRs8t',
      $ip: '203.0.113.7',
      endpoint: '/api/v1/matches/123/state?x=1',
    });
    expect(props.endpoint).toBe('/api/v1/matches/:id/state');
    expect(columns.path).toBe('/en/profile/:id');
    expect(props.$current_url).toBe('https://quizball.io/football-quiz/liverpool-2024?utm_source=tiktok');
    expect(props.$referrer).toBe('https://www.google.com');
    expect(props.$initial_current_url).toBe('https://quizball.io/join/:id');
    expect(props.$session_entry_url).toBe('https://quizball.io/reset/:id');
    expect(props.$ip).toBeUndefined();
  });

  it('drops property keys Postgres would reject in jsonb', () => {
    const { props } = sanitizeEventProperties({ 'bad\u0000key': 1, ['lone\uD800']: 2, good: 3 });
    expect(props).toEqual({ good: 3 });
  });

  it('keeps primitives only and bounds strings', () => {
    const { props } = sanitizeEventProperties({
      obj: { a: 1 }, arr: [1], nil: null, undef: undefined, nan: Number.NaN, inf: Infinity,
      long: 'a'.repeat(500), nul: 'a\u0000b', split: `${'a'.repeat(299)}😀`, ok: 1,
    });
    expect(Object.keys(props).sort()).toEqual(['long', 'nul', 'ok', 'split']);
    expect(props.long).toHaveLength(300);
    expect(props.nul).toBe('ab');
    expect(props.split).toBe(`${'a'.repeat(299)}�`);
  });

  it('keeps at most 40 keys, chart-relevant ones first, within 4 KB', () => {
    const input: Record<string, unknown> = {};
    for (let i = 0; i < 30; i += 1) input[`$noise_${i}`] = 'x';
    for (let i = 0; i < 30; i += 1) input[`custom_${i}`] = 'y';
    input.$current_url = 'https://quizball.io';
    const { props } = sanitizeEventProperties(input);
    const keys = Object.keys(props);
    expect(keys).toHaveLength(40);
    expect(keys[0]).toBe('$current_url');
    expect(keys.filter((k) => k.startsWith('custom_'))).toHaveLength(30);

    const big: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) big[`k${i}`] = 'z'.repeat(300);
    const bounded = sanitizeEventProperties(big).props;
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(4096);
    expect(Object.keys(bounded).length).toBeGreaterThan(0);
  });

  it('ignores non-object input', () => {
    expect(sanitizeEventProperties(null).props).toEqual({});
    expect(sanitizeEventProperties([1, 2]).props).toEqual({});
    expect(sanitizeEventProperties('x').props).toEqual({});
  });
});

describe('web rows', () => {
  const receivedAt = new Date('2026-11-30T12:00:00Z');

  it('clamps the client timestamp to [received - 1 day, received + 5 min]', () => {
    expect(clampWebTimestamp('2026-11-27T12:00:00Z', receivedAt).toISOString()).toBe('2026-11-29T12:00:00.000Z');
    expect(clampWebTimestamp('2026-11-30T13:00:00Z', receivedAt).toISOString()).toBe('2026-11-30T12:05:00.000Z');
    expect(clampWebTimestamp('2026-11-30T11:59:00Z', receivedAt).toISOString()).toBe('2026-11-30T11:59:00.000Z');
  });

  it('maps columns, user id and country', () => {
    const user = 'AAAAAAAA-1111-4111-8111-111111111111';
    const r = buildWebEventRow(
      { id: '11111111-1111-4111-8111-111111111111', event: '$pageview', ts: '2026-11-30T11:00:00Z', distinct_id: user,
        props: { $pathname: '/en', $session_id: 'from-props', email: 'x' } },
      { receivedAt, country: 'GE' },
    );
    expect(r).toMatchObject({
      source: 'web', distinct_id: user, user_id: user.toLowerCase(), session_id: 'from-props', path: '/en',
      country: 'GE', ts: '2026-11-30T11:00:00.000Z', props: {},
    });
    const anon = buildWebEventRow(
      { id: '11111111-1111-4111-8111-111111111111', event: '$pageview', ts: '2026-11-30T11:00:00Z',
        distinct_id: 'anon-1', session_id: 'body-session', props: { $session_id: 'from-props' } },
      { receivedAt, country: 'ge' },
    );
    expect(anon).toMatchObject({ user_id: null, session_id: 'body-session', country: null });
  });
});

describe('buffer', () => {
  it('flushes everything queued in one INSERT', async () => {
    for (let i = 0; i < 3; i += 1) expect(enqueueAnalyticsEvent(row(i))).toBe(true);
    await __test.flush();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toHaveLength(3);
    expect(__test.queueLength()).toBe(0);
    expect(__test.totals().inserted).toBe(3);
  });

  it('splits a large backlog into bounded inserts', async () => {
    const n = __test.limits.MAX_ROWS_PER_INSERT * 2 + 5;
    for (let i = 0; i < n; i += 1) enqueueAnalyticsEvent(row(i));
    await __test.flush();
    expect(inserts.map((b) => b.length)).toEqual([1000, 1000, 5]);
  });

  it('counts overflow past 5,000 and warns at most once a minute', () => {
    const { MAX_QUEUE } = __test.limits;
    for (let i = 0; i < MAX_QUEUE; i += 1) expect(enqueueAnalyticsEvent(row(i))).toBe(true);
    expect(enqueueAnalyticsEvent(row(1))).toBe(false);
    expect(enqueueAnalyticsEvent(row(2))).toBe(false);
    expect(enqueueAnalyticsEvent(row(3))).toBe(false);
    expect(__test.queueLength()).toBe(MAX_QUEUE);
    expect(__test.totals().overflow).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('retries a failed batch once, then drops it without throwing', async () => {
    enqueueAnalyticsEvent(row(1));
    enqueueAnalyticsEvent(row(2));
    insertShouldFail = true;
    await expect(__test.flush()).resolves.toBeUndefined();
    expect(__test.queueLength()).toBe(2);
    expect(__test.totals().failed).toBe(0);
    await __test.flush();
    expect(__test.queueLength()).toBe(0);
    expect(__test.totals().failed).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a retried batch still lands when the database recovers', async () => {
    enqueueAnalyticsEvent(row(1));
    insertShouldFail = true;
    await __test.flush();
    insertShouldFail = false;
    enqueueAnalyticsEvent(row(2));
    await __test.flush();
    expect(inserts).toEqual([[expect.objectContaining({ props: { n: 1 } }), expect.objectContaining({ props: { n: 2 } })]]);
  });

  it('takes nothing when disabled', () => {
    config.ANALYTICS_EVENTS_ENABLED = false;
    expect(enqueueAnalyticsEvent(row(1))).toBe(false);
    expect(__test.queueLength()).toBe(0);
  });

  it('flushes on its own timer', async () => {
    vi.useFakeTimers();
    try {
      enqueueAnalyticsEvent(row(1));
      await vi.advanceTimersByTimeAsync(__test.limits.FLUSH_MS);
      expect(inserts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains on shutdown and refuses later events', async () => {
    enqueueAnalyticsEvent(row(1));
    await stopAnalyticsEvents();
    expect(inserts).toHaveLength(1);
    expect(enqueueAnalyticsEvent(row(2))).toBe(false);
  });
});
