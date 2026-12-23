import { afterEach, describe, expect, it, vi } from 'vitest';
import { STALE_CONTENT_MS, contentFreshness, createContentFreshness, startContentFreshnessCheck } from '../../src/core/content-freshness.js';
import { logger } from '../../src/core/logger.js';
import { createDailyContentStore } from '../../src/modules/daily/daily.content.js';

const MINUTE = 60_000;

function setup() {
  let at = 0;
  const now = () => at;
  const freshness = createContentFreshness(now);
  const source = { fingerprint: vi.fn(async () => 'v1'), load: vi.fn(async () => [{ day: '2026-01-01' }]) };
  const store = createDailyContentStore(source, (row) => row, {
    refreshMs: MINUTE, now, log: { warn: () => {}, error: () => {} }, label: 'Test game', freshness,
  });
  return {
    source, store,
    outOfDate: () => freshness.outOfDate(),
    pass: (ms: number) => { at += ms; },
  };
}

const TEN_MINUTES = [{ content: 'Test game', minutes: 10 }];

describe('the alert for saved game content that cannot be refreshed', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('stays quiet while refreshes work, and when nobody asks for the content', async () => {
    const t = setup();
    for (let i = 0; i < 15; i++) { await t.store.get(); t.pass(MINUTE); expect(t.outOfDate()).toEqual([]); }
    t.pass(5 * STALE_CONTENT_MS);
    expect(t.outOfDate()).toEqual([]);
  });

  it('names a copy whose refreshes have failed for ten minutes, until one works', async () => {
    const t = setup();
    await t.store.get();
    t.source.fingerprint.mockRejectedValue(new Error('no answer'));
    for (let i = 0; i < 10; i++) { t.pass(MINUTE); expect((await t.store.get()).size).toBe(1); expect(t.outOfDate()).toEqual([]); }
    t.pass(MINUTE);
    await t.store.get();
    expect(t.outOfDate()).toEqual(TEN_MINUTES);

    t.source.fingerprint.mockResolvedValue('v2');
    t.pass(MINUTE);
    await t.store.get();
    expect(t.outOfDate()).toEqual([]);
  });

  it('names a refresh that never answers', () => {
    const t = setup();
    t.source.fingerprint.mockReturnValue(new Promise(() => {}));
    void t.store.get();
    t.pass(STALE_CONTENT_MS - 1);
    expect(t.outOfDate()).toEqual([]);
    t.pass(1);
    expect(t.outOfDate()).toEqual(TEN_MINUTES);
  });

  it('does not name a game that failed once and was not opened again', async () => {
    const t = setup();
    await t.store.get();
    t.source.fingerprint.mockRejectedValueOnce(new Error('no answer'));
    t.pass(MINUTE);
    await t.store.get();
    t.pass(5 * STALE_CONTENT_MS);
    expect(t.outOfDate()).toEqual([]);
  });

  it('does not add up two failures with hours in between', async () => {
    const t = setup();
    await t.store.get();
    t.source.fingerprint.mockRejectedValue(new Error('no answer'));
    t.pass(MINUTE);
    await t.store.get();
    t.pass(180 * MINUTE);
    const second = t.store.get();
    expect(t.outOfDate()).toEqual([]);
    await second;
    expect(t.outOfDate()).toEqual([]);
  });

  it('stops naming a failing copy once nobody has asked for it for ten minutes', async () => {
    const t = setup();
    await t.store.get();
    t.source.fingerprint.mockRejectedValue(new Error('no answer'));
    for (let i = 0; i < 12; i++) { t.pass(MINUTE); await t.store.get(); }
    expect(t.outOfDate()).toHaveLength(1);
    t.pass(STALE_CONTENT_MS);
    expect(t.outOfDate()).toEqual([]);
  });

  it('logs an error every minute, often enough for the monitor to alert', () => {
    vi.useFakeTimers();
    const error = vi.spyOn(logger, 'error').mockReturnValue(undefined as never);
    contentFreshness.started('Stuck game');
    startContentFreshnessCheck();
    vi.advanceTimersByTime(STALE_CONTENT_MS - 1);
    expect(error).not.toHaveBeenCalled();
    vi.advanceTimersByTime(STALE_CONTENT_MS);
    contentFreshness.succeeded('Stuck game');
    expect(error.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(error).toHaveBeenCalledWith({ content: 'Stuck game', minutes: 10 }, 'Saved game content is out of date');
  });
});
