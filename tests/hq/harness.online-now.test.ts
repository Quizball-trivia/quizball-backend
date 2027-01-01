import '../setup.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    count: vi.fn(),
    redis: {
      isReady: true,
      sCard: vi.fn(async () => 5),
      sMembers: vi.fn(async () => ['a', 'b', 'c', 'd', 'e']),
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => void store.set(k, v)),
    },
  };
});
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => h.redis }));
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

  it('never reports zero when it cannot count', async () => {
    const { onlineNow } = await load();
    h.redis.isReady = false;
    expect(await onlineNow.read()).toMatchObject({ online: null, activity: null });
  });
});
