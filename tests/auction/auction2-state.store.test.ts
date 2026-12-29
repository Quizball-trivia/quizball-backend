import { beforeEach, expect, it, vi } from 'vitest';
import '../setup.js';

const redis = vi.hoisted(() => ({
  isOpen: true,
  ttl: new Map<string, number>(),
  set: vi.fn(async (key: string, _value: string, options?: { EX?: number }) => { redis.ttl.set(key, options?.EX ?? 0); return 'OK'; }),
  expire: vi.fn(async (key: string, seconds: number) => { redis.ttl.set(key, seconds); return true; }),
  get: vi.fn(async () => null), sAdd: vi.fn(), sRem: vi.fn(), zAdd: vi.fn(), zRem: vi.fn(), eval: vi.fn(),
}));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));

import { AUCTION2_MATCH_STATE_TTL_SECONDS, auction2MatchStateKey, auction2StateStore } from '../../src/modules/auction/v2/auction2-state.store.js';

beforeEach(() => { redis.ttl.clear(); });

it('a finished match outlives a long database outage, until its result is saved', async () => {
  const key = auction2MatchStateKey('m1');
  await auction2StateStore.save({ matchId: 'm1', phase: 'bidding', version: 1, seats: [] } as never);
  expect(redis.ttl.get(key)).toBe(AUCTION2_MATCH_STATE_TTL_SECONDS);
  await auction2StateStore.save({ matchId: 'm1', phase: 'finished', version: 2, seats: [] } as never);
  expect(redis.ttl.get(key)).toBeGreaterThanOrEqual(24 * 60 * 60);
  await auction2StateStore.markSaved('m1');
  expect(redis.ttl.get(key)).toBe(AUCTION2_MATCH_STATE_TTL_SECONDS);
});

it('a finished match stays listed for the sweep until its match lists are cleared', async () => {
  redis.zRem.mockClear();
  redis.sRem.mockRejectedValueOnce(new Error('Redis went away'));
  await expect(auction2StateStore.markSaved('m1')).rejects.toThrow('Redis went away');
  expect(redis.zRem).not.toHaveBeenCalled();
  await auction2StateStore.markSaved('m1');
  expect(redis.zRem).toHaveBeenCalledTimes(1);
});
