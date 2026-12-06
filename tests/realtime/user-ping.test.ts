import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory Redis stand-in.
const store = new Map<string, string>();
let redisAvailable = true;

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () =>
    redisAvailable
      ? {
          isOpen: true,
          set: (key: string, value: string) => {
            store.set(key, value);
            return Promise.resolve('OK');
          },
          get: (key: string) => Promise.resolve(store.get(key) ?? null),
        }
      : null,
}));

import { setUserPingMs, getUserPingMs } from '../../src/realtime/user-ping.js';

beforeEach(() => {
  store.clear();
  redisAvailable = true;
});

describe('user-ping store', () => {
  it('round-trips a reported RTT for a user', async () => {
    await setUserPingMs('user-1', 73);
    expect(await getUserPingMs('user-1')).toBe(73);
  });

  it('rounds and clamps absurd values (no 999999ms leaking to the opponent)', async () => {
    await setUserPingMs('user-1', 999999);
    expect(await getUserPingMs('user-1')).toBe(5000); // clamped to MAX
    await setUserPingMs('user-2', -20);
    expect(await getUserPingMs('user-2')).toBe(0); // clamped to MIN
    await setUserPingMs('user-3', 42.7);
    expect(await getUserPingMs('user-3')).toBe(43); // rounded
  });

  it('returns null (no throw) when Redis is unavailable', async () => {
    redisAvailable = false;
    await expect(setUserPingMs('user-1', 50)).resolves.toBeUndefined();
    expect(await getUserPingMs('user-1')).toBeNull();
  });
});
