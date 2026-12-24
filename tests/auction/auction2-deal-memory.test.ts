import { beforeEach, describe, expect, it, vi } from 'vitest';

const lists = new Map<string, string[]>();
const expiries = new Map<string, number>();
const redis = vi.hoisted(() => ({ isOpen: true, isReady: true, lRange: vi.fn(), multi: vi.fn(), exec: vi.fn() }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));

import { AUCTION2_DEAL_MEMORY_MATCHES, AUCTION2_DEAL_MEMORY_MAX_KEYS, AUCTION2_DEAL_MEMORY_READ_MS, recentAuction2Deals, rememberAuction2Deal } from '../../src/realtime/services/auction2-deal-memory.js';
import { dealKeyOf } from '../../src/modules/auction/v2/auction2.packs.js';
import type { Auction2CardPool } from '../../src/modules/auction/v2/auction2.types.js';

const card = (id: string) => ({ id, name: id, positionGroup: 'FWD' as const, trueValue: 0, startingPrice: 0 });
const poolOf = (...ids: string[]): Auction2CardPool => ({ FWD: ids.map(card) });

describe('auction 2.0: what a player was dealt lately', () => {
  beforeEach(() => {
    lists.clear();
    redis.isOpen = true;
    redis.isReady = true;
    redis.lRange.mockReset().mockImplementation(async (key: string, from: number, to: number) => (lists.get(key) ?? []).slice(from, to + 1));
    expiries.clear();
    redis.exec.mockReset().mockResolvedValue([]);
    // One transaction per player: the write, the trim and the expiry go together or not at all.
    redis.multi.mockReset().mockImplementation(() => {
      const steps: (() => void)[] = [];
      const chain = {
        lPush: (key: string, value: string) => { steps.push(() => { lists.set(key, [value, ...(lists.get(key) ?? [])]); }); return chain; },
        lTrim: (key: string, from: number, to: number) => { steps.push(() => { lists.set(key, (lists.get(key) ?? []).slice(from, to + 1)); }); return chain; },
        expire: (key: string, seconds: number) => { steps.push(() => { expiries.set(key, seconds); }); return chain; },
        exec: async () => { await redis.exec(); for (const step of steps) step(); return []; },
      };
      return chain;
    });
  });

  it('remembers the last matches of each player: their cards, and the pack played last', async () => {
    await rememberAuction2Deal(['u1', 'u2'], 'pack-a', poolOf('aaaaaaaa-1', 'bbbbbbbb-1'));
    await rememberAuction2Deal(['u1'], 'pack-b', poolOf('cccccccc-1'));
    const table = await recentAuction2Deals(['u1', 'u2']);
    expect(new Set(table.avoidCardKeys)).toEqual(new Set(['aaaaaaaa', 'bbbbbbbb', 'cccccccc']));
    expect(new Set(table.lastPackIds)).toEqual(new Set(['pack-b', 'pack-a']));
    expect((await recentAuction2Deals(['u2'])).lastPackIds).toEqual(['pack-a']);
    expect(dealKeyOf('aaaaaaaa-1')).toBe('aaaaaaaa');
  });

  it('forgets the matches before the last few', async () => {
    for (let match = 0; match <= AUCTION2_DEAL_MEMORY_MATCHES; match++) await rememberAuction2Deal(['u1'], `pack-${match}`, poolOf(`${String(match).padStart(8, '0')}-x`));
    const table = await recentAuction2Deals(['u1']);
    expect(table.avoidCardKeys).toHaveLength(AUCTION2_DEAL_MEMORY_MATCHES);
    expect(table.avoidCardKeys).not.toContain('00000000');
    expect(table.lastPackIds).toEqual([`pack-${AUCTION2_DEAL_MEMORY_MATCHES}`]);
  });

  it('never deals around more cards than a match can carry, and keeps the latest ones', async () => {
    const many = (prefix: string) => Array.from({ length: AUCTION2_DEAL_MEMORY_MAX_KEYS }, (_, i) => `${prefix}${String(i).padStart(7, '0')}-x`);
    await rememberAuction2Deal(['u1'], 'old', poolOf(...many('a')));
    await rememberAuction2Deal(['u1'], 'new', poolOf(...many('b')));
    const table = await recentAuction2Deals(['u1']);
    expect(table.avoidCardKeys).toHaveLength(AUCTION2_DEAL_MEMORY_MAX_KEYS);
    expect(table.avoidCardKeys.every((key) => key.startsWith('b'))).toBe(true);
  });

  it('never holds a table up: a client that is reconnecting is not asked, and a read that hangs is given up on', async () => {
    await rememberAuction2Deal(['u1'], 'pack-a', poolOf('aaaaaaaa-1'));
    // Reconnecting: node-redis keeps isOpen true and would queue the read.
    redis.isReady = false;
    redis.lRange.mockClear();
    expect(await recentAuction2Deals(['u1'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
    expect(redis.lRange).not.toHaveBeenCalled();
    redis.multi.mockClear();
    await rememberAuction2Deal(['u1'], 'pack-b', poolOf('bbbbbbbb-1'));
    expect(redis.multi).not.toHaveBeenCalled();
    // A silently dead socket: ready by its own account, and no answer.
    redis.isReady = true;
    vi.useFakeTimers();
    try {
      let fail: (error: Error) => void = () => undefined;
      redis.lRange.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const asked = recentAuction2Deals(['u1']);
      await vi.advanceTimersByTimeAsync(AUCTION2_DEAL_MEMORY_READ_MS + 1);
      expect(await asked).toEqual({ avoidCardKeys: [], lastPackIds: [] });
      // The watchdog recycles the client later and the abandoned read fails: nothing is left unhandled.
      fail(new Error('socket closed'));
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    expect((await recentAuction2Deals(['u1'])).lastPackIds).toEqual(['pack-a']);
  });

  it('is only a preference: with Redis away or broken, a table has no past and nothing throws', async () => {
    await rememberAuction2Deal(['u1'], 'pack-a', poolOf('aaaaaaaa-1'));
    redis.lRange.mockRejectedValueOnce(new Error('redis down'));
    expect(await recentAuction2Deals(['u1'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
    redis.exec.mockRejectedValueOnce(new Error('redis down'));
    await expect(rememberAuction2Deal(['u1'], 'pack-b', poolOf('bbbbbbbb-1'))).resolves.toBeUndefined();
    // Nothing of the failed write stayed behind, and what is kept always carries its expiry.
    expect(lists.get('auction2:dealt:u1')).toHaveLength(1);
    expect(expiries.get('auction2:dealt:u1')).toBe(14 * 24 * 60 * 60);
    redis.isOpen = false;
    expect(await recentAuction2Deals(['u1'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
    lists.set('auction2:dealt:u9', ['not json', JSON.stringify({ pack: 7 })]);
    redis.isOpen = true;
    expect(await recentAuction2Deals(['u9'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
  });
});
