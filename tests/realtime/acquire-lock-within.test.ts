import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

let redis: { isOpen: boolean; set: () => Promise<null> } | null = null;
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
const { acquireLock, acquireLockWithin, releaseLock } = await import('../../src/realtime/locks.js');

/** The process stands still: nothing runs, the clock goes on. */
const freeze = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };

describe('acquireLockWithin', () => {
  const held: Array<[string, string]> = [];
  afterEach(async () => { for (const [key, token] of held.splice(0)) await releaseLock(key, token); });

  it('gets a lock let go after a freeze longer than the whole wait', async () => {
    const holder = await acquireLock('freeze', 60_000);
    const waiting = acquireLockWithin('freeze', 60_000, 300, 10);
    await new Promise((resolve) => setTimeout(resolve, 25));
    freeze(1_100);
    setTimeout(() => void releaseLock('freeze', holder.token!), 20);
    const lock = await waiting;
    expect(lock.acquired).toBe(true);
    held.push(['freeze', lock.token!]);
  });

  it('gives up after about the wait when the lock stays taken', async () => {
    const holder = await acquireLock('taken', 60_000);
    held.push(['taken', holder.token!]);
    const from = performance.now();
    expect((await acquireLockWithin('taken', 60_000, 200, 10)).acquired).toBe(false);
    const took = performance.now() - from;
    expect(took).toBeGreaterThanOrEqual(190);
    expect(took).toBeLessThan(2_000);
  });

  it('gives slow Redis answers no more time', async () => {
    const set = vi.fn(async () => { await new Promise((resolve) => setTimeout(resolve, 1_500)); return null; });
    redis = { isOpen: true, set };
    try {
      expect((await acquireLockWithin('slow', 5_000, 300, 10)).acquired).toBe(false);
      expect(set).toHaveBeenCalledTimes(1);
    } finally { redis = null; }
  });
});
