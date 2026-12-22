import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ taken: [] as string[], live: [] as Array<{ match_id: string; user_id: string }>, inserted: [] as unknown[][] }));
vi.mock('../../src/db/index.js', () => ({
  sql: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (text.includes('lower(nickname)')) return (values[0] as string[]).filter((n) => db.taken.includes(n)).map((name) => ({ name }));
    if (text.includes('INSERT INTO users')) { db.inserted.push(values); return []; }
    if (text.includes('FROM room_matches m')) return db.live;
    return [];
  },
}));
const leases = vi.hoisted(() => new Map<string, string>());
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => ({ isOpen: true, exists: async (key: string) => (leases.has(key) ? 1 : 0) }) }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: async (key: string) => (leases.has(key) ? { acquired: false } : (leases.set(key, 'mine'), { acquired: true, token: 'mine' })),
  extendLock: async (key: string, token: string) => leases.get(key) === token,
  releaseLock: async (key: string, token: string) => (leases.get(key) === token ? leases.delete(key) : false),
}));

const { createZoneBotUser, recoverZoneMatchBots, startZoneMatchBot, releaseZoneMatchBots, zoneBotDrivers, zoneBotInternals, zoneBotNickname } = await import('../../src/modules/room/games/zone-match/zone-match.bot.js');

beforeEach(() => { db.taken = []; db.live = []; db.inserted = []; leases.clear(); vi.useFakeTimers(); });
afterEach(() => { for (const [id, d] of zoneBotDrivers) { if (d.timer) clearTimeout(d.timer); zoneBotDrivers.delete(id); } vi.useRealTimers(); });

describe('zone match bots look like players', () => {
  it('get a player-like handle, never a robot name, never a real player’s', async () => {
    for (let i = 0; i < 200; i += 1) {
      const name = await zoneBotNickname();
      expect(name).toMatch(/^[A-Za-z][A-Za-z0-9._]{1,19}$/);
      expect(name.toLowerCase()).not.toMatch(/robo|bot|auto|servo|circuit/);
    }
    await createZoneBotUser();
    expect(db.inserted[0][1]).not.toMatch(/robo|bot/i);
  });

  it('skips a handle a real player already has', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    db.taken = ['luka00'];
    const name = await zoneBotNickname();
    random.mockRestore();
    expect(name.toLowerCase()).not.toBe('luka00');
  });
});

describe('zone match bot seats survive a restart', () => {
  it('the sweep starts a driver for a live bot seat nobody drives, and leaves the ones driven here or elsewhere', async () => {
    db.live = [{ match_id: 'm-orphan', user_id: 'b1' }, { match_id: 'm-elsewhere', user_id: 'b2' }, { match_id: 'm-here', user_id: 'b3' }];
    leases.set('zone_match:bot:lease:m-elsewhere', 'other-replica');
    startZoneMatchBot({} as never, 'm-here', 'b3');
    expect(await recoverZoneMatchBots({} as never)).toBe(1);
    expect([...zoneBotDrivers.keys()].sort()).toEqual(['m-here', 'm-orphan']);
  });

  it('a second driver for the same seat (another replica) stops at its first step: one driver per seat', async () => {
    leases.set('zone_match:bot:lease:m1', 'other-replica');
    startZoneMatchBot({} as never, 'm1', 'b1');
    expect(zoneBotDrivers.has('m1')).toBe(true);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(zoneBotDrivers.has('m1')).toBe(false);
  });

  it('a stopping server lets its seats go at once, names them for the others, and takes no more', async () => {
    const io = { serverSideEmit: vi.fn() };
    startZoneMatchBot(io as never, 'm1', 'b1');
    await vi.advanceTimersByTimeAsync(1_200);
    expect(leases.has('zone_match:bot:lease:m1')).toBe(true);
    try {
      const announce = vi.fn();
      expect(await releaseZoneMatchBots(announce)).toBe(1);
      expect(announce).toHaveBeenCalledWith({ matchId: 'm1', botUserId: 'b1' });
      expect(leases.size).toBe(0);
      startZoneMatchBot(io as never, 'm2', 'b2');
      expect(io.serverSideEmit).toHaveBeenCalledWith('zone:bots_released', [{ matchId: 'm2', botUserId: 'b2' }]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(zoneBotDrivers.size).toBe(0);
      expect(leases.size).toBe(0);
    } finally {
      zoneBotInternals.takeSeatsAgain();
    }
  });
});
