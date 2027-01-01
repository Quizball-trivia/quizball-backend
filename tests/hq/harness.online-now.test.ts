import '../setup.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    count: vi.fn(),
    lockedElsewhere: false,
    locked: false,
    redis: {
      isReady: true,
      sCard: vi.fn(async () => 5),
      sMembers: vi.fn(async () => ['a', 'b', 'c', 'd', 'e']),
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      // The publish script: only the holder of the lock writes.
      eval: vi.fn(async (_script: string, o: { keys: string[]; arguments: string[] }) => {
        if (!h.locked) return 0;
        store.set(o.keys[1], o.arguments[1]);
        return 1;
      }),
    },
  };
});
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => h.redis }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: async () => (h.lockedElsewhere || h.locked ? { acquired: false } : ((h.locked = true), { acquired: true, token: 't' })),
  releaseLock: async () => { h.locked = false; },
}));
vi.mock('../../src/realtime/friend-presence.js', () => ({ ONLINE_USERS_KEY: 'presence:online_users', countActivities: h.count }));

const load = async () => {
  vi.resetModules();
  return import('../../src/modules/harness/harness.online-now.js');
};
const counts = { playing: 3, searching: 1, waiting: 0, games: { zone_match: 1, auction: 2 } };

describe('online now', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    h.store.clear();
    h.redis.isReady = true;
    h.locked = false;
    h.lockedElsewhere = false;
    h.count.mockResolvedValue(counts);
  });

  it('names games the way HQ does', async () => {
    const { liveGameName } = await load();
    expect(['zone_match', 'auction', 'football_grid', 'friendly_possession', 'friendly_party_quiz', 'darts501', 'aproximado'].map(liveGameName))
      .toEqual(['Kick Off', 'Auction', 'Football Tic Tac Toe', 'Friendly Kickoff', 'Party quiz', 'Football Darts 501', 'Closest Wins']);
    expect([liveGameName('career_path'), liveGameName('')]).toEqual(['Career path', 'Other']);
  });

  it('answers the total every time and works the split out once in 30 seconds', async () => {
    const { onlineNow } = await load();
    const [first] = await Promise.all([onlineNow.read(), onlineNow.read()]);
    expect(first).toMatchObject({ online: 5, activity: { playing: 3, searching: 1, games: [{ name: 'Auction', players: 2 }, { name: 'Kick Off', players: 1 }] } });
    h.redis.sCard.mockResolvedValueOnce(6);
    expect((await onlineNow.read()).online).toBe(6);
    expect(h.count).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] });
    await onlineNow.read();
    expect(h.count).toHaveBeenCalledTimes(2);
  });

  it('still gives the total when the split fails, and rests before it tries again', async () => {
    const { onlineNow } = await load();
    h.count.mockRejectedValue(new Error('database busy'));
    expect(await onlineNow.read()).toMatchObject({ online: 5, activity: null });
    await onlineNow.read();
    expect(h.count).toHaveBeenCalledTimes(1);
  });

  it('leaves the count to the server that is already on it and keeps the last split', async () => {
    const { onlineNow } = await load();
    await onlineNow.read();
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] });
    h.lockedElsewhere = true;
    expect(await onlineNow.read()).toMatchObject({ online: 5, activity: { playing: 3 } });
    expect(h.count).toHaveBeenCalledTimes(1);
  });

  it('does not hold the total back for a slow split', async () => {
    const { onlineNow } = await load();
    let done = (_: typeof counts) => {};
    h.count.mockReturnValue(new Promise((resolve) => { done = resolve; }));
    expect(await onlineNow.read()).toMatchObject({ online: 5, activity: null });
    done(counts);
    await vi.waitFor(async () => expect((await onlineNow.read()).activity).toMatchObject({ playing: 3 }));
    expect(h.count).toHaveBeenCalledTimes(1);
  });

  it('never publishes a count that outlived its lock', async () => {
    const { onlineNow } = await load();
    h.count.mockImplementation(async () => {
      h.locked = false;
      return counts;
    });
    expect(await onlineNow.read()).toMatchObject({ online: 5, activity: null });
    expect(h.store.size).toBe(0);
  });

  it('never reports zero when it cannot count', async () => {
    const { onlineNow } = await load();
    h.redis.isReady = false;
    expect(await onlineNow.read()).toMatchObject({ online: null, activity: null });
  });
});
