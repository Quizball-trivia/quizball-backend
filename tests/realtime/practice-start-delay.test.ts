import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/config.js', () => ({
  config: { GUEST_BOT_MATCH_DELAY_MIN_MS: 5_000, GUEST_BOT_MATCH_DELAY_MAX_MS: 25_000 },
}));

const shared = vi.hoisted(() => ({ keys: new Map<string, string>(), down: false, closed: false }));
vi.mock('../../src/core/logger.js', () => ({ logger: { warn: vi.fn() } }));
vi.mock('../../src/realtime/redis.js', () => {
  const answer = async <T>(value: () => T): Promise<T> => { if (shared.down) throw new Error('redis blip'); return value(); };
  return { getRedisClient: () => ({
    get isOpen() { return !shared.closed; },
    set: (key: string, value: string) => answer(() => shared.keys.set(key, value)),
    get: (key: string) => answer(() => shared.keys.get(key) ?? null),
    exists: (keys: string[]) => answer(() => keys.filter((key) => shared.keys.has(key)).length),
  }) };
});
vi.mock('../../src/realtime/locks.js', () => ({
  releaseLock: async (key: string, token: string) => shared.keys.get(key) === token && shared.keys.delete(key),
}));

import {
  announcePracticeStart, isStartingPracticeAnywhere, practiceStartedElsewhere, withdrawPracticeStart,
  attachPracticeSearchId, beginPracticeStart, cancelPracticeStart, claimPracticeSeating, finishPracticeStart,
  isPracticeStartCurrent, waitForPracticeStart,
} from '../../src/realtime/services/practice-start-delay.js';

describe('practice start delay', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('resolves after the wait and stays current until finished, so a late cancel still invalidates it', async () => {
    const token = beginPracticeStart('grid:u1');
    const wait = waitForPracticeStart('grid:u1', token, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(wait).resolves.toBe(true);
    expect(isPracticeStartCurrent('grid:u1', token)).toBe(true);
    expect(cancelPracticeStart('grid:u1')).toBe('cancelled');
    expect(isPracticeStartCurrent('grid:u1', token)).toBe(false);
    finishPracticeStart('grid:u1', token);
  });

  it('a newer start supersedes the older one, even before the older one started waiting', async () => {
    const older = beginPracticeStart('auction:u1');
    const newer = beginPracticeStart('auction:u1');
    await expect(waitForPracticeStart('auction:u1', older, 10_000)).resolves.toBe(false);
    expect(isPracticeStartCurrent('auction:u1', older)).toBe(false);
    const wait = waitForPracticeStart('auction:u1', newer, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(wait).resolves.toBe(true);
    finishPracticeStart('auction:u1', newer);
    expect(isPracticeStartCurrent('auction:u1', newer)).toBe(false);
  });

  it('cancels only the matching search id; a stale cancel leaves the newer search alone', async () => {
    const token = beginPracticeStart('grid:u2');
    // Before the search id is announced, a cancel naming a search can only be stale.
    expect(cancelPracticeStart('grid:u2', 'search-old')).toBe('mismatch');
    expect(isPracticeStartCurrent('grid:u2', token)).toBe(true);
    attachPracticeSearchId('grid:u2', token, 'search-b');
    const wait = waitForPracticeStart('grid:u2', token, 10_000);
    expect(cancelPracticeStart('grid:u2', 'search-a')).toBe('mismatch');
    expect(isPracticeStartCurrent('grid:u2', token)).toBe(true);
    expect(cancelPracticeStart('grid:u2', 'search-b')).toBe('cancelled');
    await expect(wait).resolves.toBe(false);
    expect(cancelPracticeStart('grid:u2')).toBe('none');
  });

  it('a start that claimed its seating can no longer be cancelled', () => {
    const token = beginPracticeStart('grid:u3');
    expect(claimPracticeSeating('grid:u3', token)).toBe(true);
    expect(cancelPracticeStart('grid:u3')).toBe('committed');
    expect(isPracticeStartCurrent('grid:u3', token)).toBe(true);
    finishPracticeStart('grid:u3', token);
    expect(claimPracticeSeating('grid:u3', token)).toBe(false);
  });

  it('a search on one server is known to the others until it ends, and an older one never ends a newer one', async () => {
    await announcePracticeStart('grid', 'u7', 'first', 5_000);
    expect(await isStartingPracticeAnywhere('u7')).toBe(true);
    expect(await practiceStartedElsewhere('grid', 'u7', 'first')).toBe(false);
    await announcePracticeStart('grid', 'u7', 'second', 5_000);
    expect(await practiceStartedElsewhere('grid', 'u7', 'first')).toBe(true);
    await withdrawPracticeStart('grid', 'u7', 'first');
    expect(await isStartingPracticeAnywhere('u7')).toBe(true);
    await withdrawPracticeStart('grid', 'u7', 'second');
    expect(await isStartingPracticeAnywhere('u7')).toBe(false);
  });

  it('a check that fails keeps a request that can wait waiting, and tells a waiting tab that its search is over', async () => {
    shared.down = true;
    try {
      await announcePracticeStart('auction', 'u8', 'mine', 5_000);
      expect(await isStartingPracticeAnywhere('u8')).toBe(true);
      expect(await practiceStartedElsewhere('auction', 'u8', 'mine')).toBe(false);
      // A server cut off from Redis cannot know either.
      shared.closed = true;
      expect(await isStartingPracticeAnywhere('u8')).toBe(true);
    } finally { shared.down = false; shared.closed = false; }
  });
});
