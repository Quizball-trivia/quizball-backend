import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

// Runs the real script. Opt-in: AUCTION_TEST_REDIS_URL must point at a throwaway local Redis.
const url = process.env.AUCTION_TEST_REDIS_URL;
const redis = createClient({ url: url ?? 'redis://127.0.0.1:1', disableOfflineQueue: true });
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
const { auction2MatchLockKey, auction2MatchStateKey, auction2StateStore, saveAuction2 } = await import('../../src/modules/auction/v2/auction2-state.store.js');
const { AuctionMatchLockUnavailableError, saveAuctionBlob } = await import('../../src/modules/auction/auction-state.store.js');

describe.skipIf(!url || !/^redis:\/\/127\.0\.0\.1:/.test(url))('saving an auction under its lock', () => {
  const matchId = randomUUID();
  const [state, lock] = [`test:auction:${matchId}`, `test:lock:${matchId}`];
  const save = (from: number) => saveAuctionBlob(state, { matchId, version: from + 1 } as { matchId: string }, 60, { heldLock: { key: lock, token: 'mine', version: from } });
  const version = async () => (JSON.parse((await redis.get(state))!) as { version: number }).version;

  beforeAll(async () => { await redis.connect(); });
  beforeEach(async () => { await redis.del(lock); await redis.set(state, JSON.stringify({ matchId, version: 4 }), { EX: 60 }); });
  afterAll(async () => { await redis.del([state, lock]); await redis.quit(); });

  it('writes while the lock is ours', async () => {
    await redis.set(lock, 'mine');
    await save(4);
    expect(await version()).toBe(5);
    expect(await redis.ttl(state)).toBeGreaterThan(0);
  });

  it('refuses when someone else holds the lock', async () => {
    await redis.set(lock, 'theirs');
    await expect(save(4)).rejects.toBeInstanceOf(AuctionMatchLockUnavailableError);
    expect(await version()).toBe(4);
  });

  it('does not bring back a match deleted meanwhile', async () => {
    await redis.set(lock, 'mine');
    await redis.del(state);
    await expect(save(4)).rejects.toBeInstanceOf(AuctionMatchLockUnavailableError);
    expect(await redis.exists(state)).toBe(0);
  });

  it('stops a mutation of Auction 2.0 whose lock went to another writer', async () => {
    const id = randomUUID();
    const [key, lockKey] = [auction2MatchStateKey(id), auction2MatchLockKey(id)];
    const table = { matchId: id, version: 4, phase: 'lot', seats: [] } as unknown as Auction2MatchState;
    await redis.set(key, JSON.stringify(table), { EX: 60 });
    const mutate = (during: () => Promise<unknown>) => auction2StateStore.mutate(id, async (current) => { await during(); return saveAuction2(current, (saved) => saved.version); });
    await expect(mutate(() => redis.set(lockKey, 'theirs', { EX: 60 }))).rejects.toBeInstanceOf(AuctionMatchLockUnavailableError);
    expect((JSON.parse((await redis.get(key))!) as { version: number }).version).toBe(4);
    await redis.del(lockKey);
    expect(await mutate(() => redis.del(lockKey))).toBe(5);
    await auction2StateStore.delete(id);
  });

  it('writes when the lock ran out and the match is unchanged, and refuses when it moved on or is gone', async () => {
    await save(4);
    expect(await version()).toBe(5);
    await expect(save(4)).rejects.toBeInstanceOf(AuctionMatchLockUnavailableError);
    await redis.del(state);
    await expect(save(4)).rejects.toBeInstanceOf(AuctionMatchLockUnavailableError);
  });
});
