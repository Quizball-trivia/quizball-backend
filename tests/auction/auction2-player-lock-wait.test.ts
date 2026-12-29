import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../setup.js';

/** One table in a stand-in Redis whose lock somebody else holds until `freeAt`. */
const redis = vi.hoisted(() => {
  const values = new Map<string, string>();
  const isLock = (key: string) => key.startsWith('lock:');
  return {
    isOpen: true,
    values,
    freeAt: 0,
    async set(key: string, value: string, options?: { NX?: boolean }) {
      if (isLock(key) && options?.NX && (performance.now() < redis.freeAt || values.has(key))) return null;
      values.set(key, value);
      return 'OK';
    },
    async get(key: string) { return values.get(key) ?? null; },
    async eval(script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) {
      if (script.includes("redis.call('SET', KEYS[2]")) { values.set(keys[1], args[2]); return 1; }
      if (script.includes('"DEL"')) return values.delete(keys[0]) ? 1 : 0;
      return 1;
    },
    sAdd: async () => 1, sRem: async () => 1, zAdd: async () => 1, zRem: async () => 1, expire: async () => true,
  };
});
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));

const { AUCTION2_PLAYER_LOCK_WAIT_MS, auction2MatchStateKey, auction2StateStore, saveAuction2 } = await import('../../src/modules/auction/v2/auction2-state.store.js');

const bid = (options: { lockWaitMs?: number } = {}) => auction2StateStore
  .mutate('m1', (state) => saveAuction2(state, (saved) => saved.version), options)
  .then((version) => ({ version }), (error: Error) => ({ refused: error.name }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  redis.values.clear();
  redis.values.set(auction2MatchStateKey('m1'), JSON.stringify({ matchId: 'm1', phase: 'bidding', version: 1, seats: [] }));
});
afterEach(() => { vi.useRealTimers(); });

it('a player\'s action outlasts a lock kept for longer than a timer would wait', async () => {
  redis.freeAt = performance.now() + 4_000;
  const player = bid({ lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS });
  await vi.advanceTimersByTimeAsync(4_200);
  expect(await player).toEqual({ version: 2 });
});

it('a timer still gives up after three seconds', async () => {
  redis.freeAt = performance.now() + 4_000;
  const timer = bid();
  await vi.advanceTimersByTimeAsync(3_100);
  expect(await timer).toEqual({ refused: 'AuctionMatchLockUnavailableError' });
});

it('a player\'s action outlasts the lock of a server that died holding it', async () => {
  redis.freeAt = performance.now() + 5_000;
  const player = bid({ lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS });
  await vi.advanceTimersByTimeAsync(5_200);
  expect(await player).toEqual({ version: 2 });
});

it('a player is told no in the end when the lock is never let go', async () => {
  redis.freeAt = Infinity;
  const player = bid({ lockWaitMs: AUCTION2_PLAYER_LOCK_WAIT_MS });
  await vi.advanceTimersByTimeAsync(AUCTION2_PLAYER_LOCK_WAIT_MS + 100);
  expect(await player).toEqual({ refused: 'AuctionMatchLockUnavailableError' });
});

it('a saved change still counts when the match lists cannot be written', async () => {
  redis.freeAt = 0;
  const sAdd = vi.spyOn(redis, 'sAdd').mockRejectedValueOnce(new Error('Redis went away'));
  const done = bid();
  await vi.advanceTimersByTimeAsync(100);
  expect(await done).toEqual({ version: 2 });
  sAdd.mockRestore();
});
