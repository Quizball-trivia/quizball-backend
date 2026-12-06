import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the PostHog client so we can assert capture/identify calls.
const captureMock = vi.fn();
const identifyMock = vi.fn();
const aliasMock = vi.fn();
const shutdownMock = vi.fn(() => Promise.resolve());
vi.mock('posthog-node', () => ({
  PostHog: vi.fn().mockImplementation(() => ({
    capture: (...a: unknown[]) => captureMock(...a),
    identify: (...a: unknown[]) => identifyMock(...a),
    alias: (...a: unknown[]) => aliasMock(...a),
    shutdown: (...a: unknown[]) => shutdownMock(...a),
  })),
}));

// Mock the DB. `sql\`...\`` is a tagged template: first arg is the strings
// array, rest are interpolated values. We resolve based on the queried user id
// and count calls so tests can assert when a lookup did/didn't happen.
const sqlResultByUserId = new Map<string, { is_ai: boolean; is_guest?: boolean }[]>();
let sqlShouldThrow = false;
let sqlThrowsLeft = 0;
let sqlOverloaded = false;
const sqlCallSpy = vi.fn();
// When set, the is_ai lookup does NOT resolve until the test calls the captured
// release fn — lets us hold a capture in-flight while shutdown is requested.
let sqlGate: { release: () => void } | null = null;
vi.mock('../../src/db/index.js', () => ({
  sql: (_strings: TemplateStringsArray, ...values: unknown[]) => {
    sqlCallSpy(String(values[0]));
    if (sqlOverloaded) {
      return import('../../src/db/admission.js').then((m) => Promise.reject(new m.DbOverloadedError('queue_full')));
    }
    if (sqlShouldThrow || sqlThrowsLeft > 0) {
      sqlThrowsLeft = Math.max(0, sqlThrowsLeft - 1);
      return Promise.reject(new Error('db down'));
    }
    const userId = String(values[0]);
    const rows = sqlResultByUserId.get(userId) ?? [];
    if (sqlGate) {
      return new Promise((resolve) => {
        sqlGate = { release: () => resolve(rows) };
      });
    }
    return Promise.resolve(rows);
  },
}));

vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const REAL_USER = '11111111-1111-4111-8111-111111111111';
const AI_USER = '22222222-2222-4222-8222-222222222222';
const ANON_WEB_ID = 'anon-session-abc123'; // NOT a user UUID — must skip the DB lookup entirely

let trackEvent: typeof import('../../src/core/analytics.js').trackEvent;
let identifyUser: typeof import('../../src/core/analytics.js').identifyUser;
let identifyUserProfile: typeof import('../../src/core/analytics.js').identifyUserProfile;
let trackAccountCreated: typeof import('../../src/core/analytics.js').trackAccountCreated;
let registerAiUserId: typeof import('../../src/core/analytics.js').registerAiUserId;
let maybeIdentifyUserProfile: typeof import('../../src/core/analytics.js').maybeIdentifyUserProfile;
let shutdownPostHog: typeof import('../../src/core/analytics.js').shutdownPostHog;

beforeEach(async () => {
  vi.resetModules();
  captureMock.mockClear();
  identifyMock.mockClear();
  aliasMock.mockClear();
  shutdownMock.mockClear();
  sqlResultByUserId.clear();
  sqlCallSpy.mockClear();
  sqlShouldThrow = false;
  sqlThrowsLeft = 0;
  sqlOverloaded = false;
  sqlGate = null;
  sqlResultByUserId.set(REAL_USER, [{ is_ai: false, is_guest: false }]);
  sqlResultByUserId.set(AI_USER, [{ is_ai: true }]);
  process.env.POSTHOG_API_KEY = 'test-key';
  const mod = await import('../../src/core/analytics.js');
  trackEvent = mod.trackEvent;
  identifyUser = mod.identifyUser;
  identifyUserProfile = mod.identifyUserProfile;
  trackAccountCreated = mod.trackAccountCreated;
  registerAiUserId = mod.registerAiUserId;
  maybeIdentifyUserProfile = mod.maybeIdentifyUserProfile;
  shutdownPostHog = mod.shutdownPostHog;
});

afterEach(() => {
  delete process.env.POSTHOG_API_KEY;
});

// trackEvent/identifyUser are fire-and-forget; let the internal async guard settle.
const flush = () => new Promise((r) => setTimeout(r, 0));
// Long enough for the one retry after a failed AI lookup.
const flushRetry = () => new Promise((r) => setTimeout(r, 300));

describe('disabled analytics events', () => {
  it('never captures a disabled event and skips the AI lookup for it', async () => {
    trackEvent('draft_ui_ready', REAL_USER);
    trackEvent('ranked_match_found', REAL_USER);
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
    expect(sqlCallSpy).not.toHaveBeenCalled();
  });

  it('still captures events that have readers', async () => {
    trackEvent('match_started', REAL_USER);
    trackEvent('guest_play_started', REAL_USER);
    trackEvent('ranked_queue_left', REAL_USER, { source: 'server_abort' });
    await flush();
    expect(captureMock.mock.calls.map(([event]) => event.event)).toEqual([
      'match_started', 'guest_play_started', 'ranked_queue_left',
    ]);
  });
});

describe('analytics AI-user suppression', () => {
  it('classifies human guest and member events using the existing cached lookup', async () => {
    const guest = '33333333-3333-4333-8333-333333333333';
    sqlResultByUserId.set(guest, [{ is_ai: false, is_guest: true }]);
    trackEvent('match_started', guest);
    trackEvent('match_started', guest);
    trackEvent('match_started', REAL_USER);
    await flush();
    expect(captureMock.mock.calls.map(([event]) => [event.distinctId, event.properties.access_type, event.properties.event_source])).toEqual([
      [guest, 'guest', 'server'], [guest, 'guest', 'server'], [REAL_USER, 'member', 'server'],
    ]);
    expect(captureMock.mock.calls.map(([event]) => event.properties.$process_person_profile)).toEqual([
      false, false, undefined,
    ]);
    expect(sqlCallSpy).toHaveBeenCalledTimes(2);
  });

  it('drops the event when the AI lookup fails twice, and does not remember the failure', async () => {
    sqlShouldThrow = true;
    trackEvent('match_started', REAL_USER);
    await flushRetry();
    expect(captureMock).not.toHaveBeenCalled();
    expect(sqlCallSpy).toHaveBeenCalledTimes(2);
    sqlShouldThrow = false;
    trackEvent('match_started', REAL_USER);
    await flush();
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0].properties.access_type).toBe('member');
  });

  it('captures the event when the retried AI lookup succeeds', async () => {
    sqlThrowsLeft = 1;
    trackEvent('match_started', REAL_USER);
    await flushRetry();
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0].properties.access_type).toBe('member');
  });

  it('an account id with no users row yet is retried once, then dropped (never counted as a person)', async () => {
    const lateBot = '44444444-4444-4444-8444-444444444444';
    trackEvent('match_started', lateBot);
    await flushRetry();
    expect(captureMock).not.toHaveBeenCalled();
    expect(sqlCallSpy).toHaveBeenCalledTimes(2);
    // Its row commits as a bot: still never captured.
    sqlResultByUserId.set(lateBot, [{ is_ai: true }]);
    trackEvent('match_started', lateBot);
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('a person whose row commits during the retry wait is captured', async () => {
    const lateUser = '55555555-5555-4555-8555-555555555555';
    trackEvent('account_created', lateUser);
    await flush();
    sqlResultByUserId.set(lateUser, [{ is_ai: false, is_guest: false }]);
    await flushRetry();
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0].properties.access_type).toBe('member');
  });

  it('a bot registered while its lookup is in flight stays suppressed', async () => {
    const racingBot = '66666666-6666-4666-8666-666666666666';
    sqlResultByUserId.set(racingBot, [{ is_ai: false, is_guest: false }]);
    sqlGate = { release: () => {} };
    trackEvent('match_started', racingBot);
    await flush();
    registerAiUserId(racingBot);
    sqlGate.release();
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
    trackEvent('match_started', racingBot);
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('never reuses an expired member label: a failing refresh drops the event', async () => {
    trackEvent('match_started', REAL_USER);
    await flush();
    expect(captureMock.mock.calls[0][0].properties.access_type).toBe('member');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60 * 1000);
    try {
      sqlShouldThrow = true;
      trackEvent('match_started', REAL_USER);
      await flushRetry();
      expect(captureMock).toHaveBeenCalledTimes(1);
      expect(sqlCallSpy).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });
  it('captures events for real (is_ai=false) users', async () => {
    trackEvent('match_started', REAL_USER, { mode: 'possession' });
    await flush();
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0].distinctId).toBe(REAL_USER);
  });

  it('suppresses events for AI (is_ai=true) users', async () => {
    trackEvent('match_started', AI_USER, { mode: 'possession' });
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('suppresses identify for AI users but allows real users', async () => {
    identifyUser(AI_USER, { email: 'x' });
    identifyUser(REAL_USER, { email: 'real@example.com' });
    await flush();
    expect(identifyMock).toHaveBeenCalledTimes(1);
    expect(identifyMock.mock.calls[0][0].distinctId).toBe(REAL_USER);
  });

  it('never identifies guests or unknown users as PostHog people', async () => {
    const guest = '33333333-3333-4333-8333-333333333333';
    sqlResultByUserId.set(guest, [{ is_ai: false, is_guest: true }]);
    identifyUser(guest, { nickname: 'Guest' });
    await flush();
    expect(identifyMock).not.toHaveBeenCalled();

    sqlShouldThrow = true;
    identifyUser('44444444-4444-4444-8444-444444444444', { nickname: 'Unknown' });
    await flush();
    expect(identifyMock).not.toHaveBeenCalled();
  });

  it('identifies user profiles with PostHog display properties', async () => {
    identifyUserProfile({
      id: REAL_USER,
      email: 'real@example.com',
      nickname: null,
      created_at: '2026-06-07T00:00:00.000Z',
    });
    await flush();

    expect(identifyMock).toHaveBeenCalledWith({
      distinctId: REAL_USER,
      properties: expect.objectContaining({
        $email: 'real@example.com',
        $name: 'real@example.com',
        email: 'real@example.com',
        name: 'real@example.com',
        created_at: '2026-06-07T00:00:00.000Z',
      }),
    });
  });

  it('captures account creation with a cross-browser-safe conversion ID', async () => {
    trackAccountCreated({ id: REAL_USER, email: 'real@example.com' }, 'google', {
      source: 'campaign_quiz',
      quiz_slug: 'liverpool',
      cta_placement: 'score',
      captured_at: '2026-08-10T10:00:00.000Z',
      campaign_conversion_id: '33333333-3333-4333-8333-333333333333',
      quiz_score: 12,
      quiz_total_questions: 15,
    });
    await flush();

    expect(aliasMock).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(expect.objectContaining({
      distinctId: REAL_USER,
      event: 'account_created',
      properties: expect.objectContaining({
        method: 'google',
        source: 'campaign_quiz',
        quiz_slug: 'liverpool',
        cta_placement: 'score',
        quiz_score: 12,
        quiz_total_questions: 15,
        quiz_score_percent: 80,
        campaign_conversion_id: '33333333-3333-4333-8333-333333333333',
      }),
    }));
  });

  it('treats non-user-UUID distinct ids (anon web sessions) as non-AI without a DB lookup', async () => {
    trackEvent('$pageview', ANON_WEB_ID);
    await flush();
    expect(captureMock).toHaveBeenCalledTimes(1);
    // The key assertion: a non-UUID distinctId must NOT trigger a DB lookup.
    expect(sqlCallSpy).not.toHaveBeenCalled();
  });

  it('uses the captured occurredAt timestamp, not the post-lookup time', async () => {
    trackEvent('match_started', REAL_USER);
    await flush();
    const ts = captureMock.mock.calls[0][0].properties.$timestamp;
    // Stamped at call time; within a couple seconds of now (not skewed by lookup latency).
    expect(Math.abs(Date.now() - new Date(ts).getTime())).toBeLessThan(2000);
  });

  it('fails CLOSED: a bot event never reaches PostHog when the lookup keeps failing', async () => {
    sqlShouldThrow = true;
    trackEvent('match_started', AI_USER);
    await flushRetry();
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('account_created survives a DB outage: the freshly inserted row answers the check', async () => {
    sqlShouldThrow = true;
    trackAccountCreated({ id: REAL_USER, email: 'real@example.com', is_ai: false, is_seed: false, is_guest: false, partner_slug: null, role: 'user' }, 'google');
    await flush();
    expect(sqlCallSpy).not.toHaveBeenCalled();
    expect(captureMock).toHaveBeenCalledWith(expect.objectContaining({
      distinctId: REAL_USER,
      event: 'account_created',
      properties: expect.objectContaining({ access_type: 'member' }),
    }));
  });

  it('a bot row handed to identify stays suppressed, with no DB lookup', async () => {
    const freshAi = '44444444-4444-4444-8444-444444444444';
    identifyUserProfile({ id: freshAi, nickname: 'bot', is_ai: true, is_seed: false, is_guest: false });
    trackEvent('match_started', freshAi);
    await flush();
    expect(identifyMock).not.toHaveBeenCalled();
    expect(captureMock).not.toHaveBeenCalled();
    expect(sqlCallSpy).not.toHaveBeenCalled();
  });

  it('seed filler accounts are suppressed like bots', async () => {
    const seed = '66666666-6666-4666-8666-666666666666';
    sqlResultByUserId.set(seed, [{ is_ai: false, is_seed: true, is_guest: false } as never]);
    trackEvent('match_started', seed);
    identifyUser(seed, { name: 'seed' });
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
    expect(identifyMock).not.toHaveBeenCalled();
  });

  it('a person who signs in while their failing lookup waits to retry keeps the event', async () => {
    sqlShouldThrow = true;
    trackEvent('match_started', REAL_USER);
    await flush();
    identifyUserProfile({ id: REAL_USER, nickname: 'real', is_ai: false, is_seed: false, is_guest: false });
    await flushRetry();
    const events = captureMock.mock.calls.map((c) => c[0].event);
    expect(events).toContain('match_started');
  });

  it('a daily-deduped /me still re-warms the cache, so a later DB outage keeps the person', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-06T12:00:00.000Z'), toFake: ['Date'] });
    try {
      const row = { id: REAL_USER, nickname: 'real', is_ai: false, is_seed: false, is_guest: false };
      await maybeIdentifyUserProfile(row);
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      await maybeIdentifyUserProfile(row);
      expect(identifyMock).toHaveBeenCalledTimes(1);
      sqlShouldThrow = true;
      captureMock.mockClear();
      trackEvent('match_started', REAL_USER);
      await flush();
      expect(captureMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an overloaded DB is not queried a second time; the event is dropped', async () => {
    sqlOverloaded = true;
    trackEvent('match_started', REAL_USER);
    await flushRetry();
    expect(sqlCallSpy).toHaveBeenCalledTimes(1);
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('an outage logs one summary line, not one per dropped event', async () => {
    const { logger } = await import('../../src/core/logger.js');
    vi.mocked(logger.warn).mockClear();
    sqlShouldThrow = true;
    trackEvent('match_started', REAL_USER);
    trackEvent('match_started', '55555555-5555-4555-8555-555555555555');
    await flushRetry();
    trackEvent('match_started', REAL_USER);
    await flushRetry();
    expect(captureMock).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
  });

  it('registerAiUserId warms the cache so a later event is suppressed with no DB row', async () => {
    // No DB row for this id; registration alone must suppress it.
    const freshAi = '33333333-3333-4333-8333-333333333333';
    registerAiUserId(freshAi);
    trackEvent('match_started', freshAi);
    await flush();
    expect(captureMock).not.toHaveBeenCalled();
  });
});

describe('analytics shutdown drains pending captures', () => {
  it('shutdownPostHog waits for an in-flight capture (behind a slow is_ai lookup) before closing the client', async () => {
    // Arm the gate so the is_ai lookup hangs until we release it. This simulates
    // an event fired moments before shutdown whose AI check is still running.
    sqlGate = { release: () => {} };
    trackEvent('match_started', REAL_USER, { mode: 'possession' });

    // The lookup is started but blocked: nothing captured yet.
    await flush();
    expect(sqlCallSpy).toHaveBeenCalledTimes(1);
    expect(captureMock).not.toHaveBeenCalled();

    // Request shutdown WITHOUT awaiting. It must NOT resolve while the deferred
    // capture is still pending — otherwise the event is lost.
    let shutdownResolved = false;
    const shutdownPromise = shutdownPostHog().then(() => {
      shutdownResolved = true;
    });
    await flush();
    expect(shutdownResolved, 'shutdown must block on the pending capture').toBe(false);
    expect(shutdownMock, 'client.shutdown must not be called while a capture is pending').not.toHaveBeenCalled();

    // Release the lookup → the deferred capture runs, THEN shutdown completes.
    sqlGate!.release();
    await shutdownPromise;

    expect(shutdownResolved).toBe(true);
    expect(captureMock, 'the event must be captured before the client closes').toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0].distinctId).toBe(REAL_USER);
    // Ordering: the capture happened, and only then did the client shut down.
    const captureOrder = captureMock.mock.invocationCallOrder[0];
    const shutdownOrder = shutdownMock.mock.invocationCallOrder[0];
    expect(captureOrder).toBeLessThan(shutdownOrder);
  });

  it('shutdownPostHog resolves cleanly when all captures have already settled', async () => {
    // Initialize the client and let the (ungated) capture fully settle first.
    trackEvent('match_started', REAL_USER);
    await flush();
    expect(captureMock).toHaveBeenCalledTimes(1);

    await shutdownPostHog();
    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });
});
