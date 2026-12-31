import { afterEach, describe, expect, it, vi } from 'vitest';

const hash = new Map<string, string>();
let ready = true;
const redis = {
  isReady: true,
  hSet: vi.fn(async (_key: string, id: string, at: string) => { hash.set(id, at); return 1; }),
  hDel: vi.fn(async (_key: string, ids: string | string[]) => { for (const id of [ids].flat()) hash.delete(id); return 1; }),
  hGetAll: vi.fn(async () => Object.fromEntries(hash)),
};
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
vi.mock('../../src/core/readiness.js', () => ({ readinessState: () => ({ ready, waiting: [] }) }));

import { anotherServerIsServing, retireServer, serverId, servingServers, startServingHeartbeat } from '../../src/realtime/serving-servers.js';

describe('which servers take players', () => {
  afterEach(async () => { await retireServer(); hash.clear(); ready = true; redis.isReady = true; vi.useRealTimers(); });

  it('lists this server only while it is warm and not stopping', async () => {
    vi.useFakeTimers();
    ready = false;
    startServingHeartbeat();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(hash.size).toBe(0);
    ready = true;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(hash.size).toBe(1);
    await retireServer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(hash.size).toBe(0);
  });

  it('counts neither itself nor a server that went quiet, and an unreachable Redis says nothing', async () => {
    startServingHeartbeat();
    await vi.waitFor(() => expect(hash.size).toBe(1));
    expect(await anotherServerIsServing()).toBe(false);
    hash.set('crashed', String(Date.now() - 60_000));
    hash.set('long-gone', String(Date.now() - 7_200_000));
    expect(await anotherServerIsServing()).toBe(false);
    expect(hash.has('long-gone')).toBe(false);
    hash.set('new', String(Date.now()));
    expect(await anotherServerIsServing()).toBe(true);
    redis.isReady = false;
    expect(await anotherServerIsServing()).toBeNull();
  });

  it('names all that take players, itself too, of whatever version, and says when it cannot know', async () => {
    startServingHeartbeat();
    await vi.waitFor(() => expect(hash.size).toBe(1));
    hash.set('older', String(Date.now())); hash.set('crashed', String(Date.now() - 60_000));
    expect((await servingServers())!.sort()).toEqual([serverId, 'older'].sort());
    redis.isReady = false;
    expect(await servingServers()).toBeNull();
  });
});
