import { beforeEach, describe, expect, it, vi } from 'vitest';

const lists = new Map<string, string[]>();
const redis = vi.hoisted(() => ({ isOpen: true, lRange: vi.fn(), lPush: vi.fn(), lTrim: vi.fn(), expire: vi.fn() }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));

import { AUCTION2_DEAL_MEMORY_MATCHES, AUCTION2_DEAL_MEMORY_MAX_KEYS, recentAuction2Deals, rememberAuction2Deal } from '../../src/realtime/services/auction2-deal-memory.js';
import { dealKeyOf } from '../../src/modules/auction/v2/auction2.packs.js';
import type { Auction2CardPool } from '../../src/modules/auction/v2/auction2.types.js';

const card = (id: string) => ({ id, name: id, positionGroup: 'FWD' as const, trueValue: 0, startingPrice: 0 });
const poolOf = (...ids: string[]): Auction2CardPool => ({ FWD: ids.map(card) });

describe('auction 2.0: what a player was dealt lately', () => {
  beforeEach(() => {
    lists.clear();
    redis.isOpen = true;
    redis.lRange.mockReset().mockImplementation(async (key: string, from: number, to: number) => (lists.get(key) ?? []).slice(from, to + 1));
    redis.lPush.mockReset().mockImplementation(async (key: string, value: string) => { lists.set(key, [value, ...(lists.get(key) ?? [])]); });
    redis.lTrim.mockReset().mockImplementation(async (key: string, from: number, to: number) => { lists.set(key, (lists.get(key) ?? []).slice(from, to + 1)); });
    redis.expire.mockReset().mockResolvedValue(true);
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

  it('is only a preference: with Redis away or broken, a table has no past and nothing throws', async () => {
    await rememberAuction2Deal(['u1'], 'pack-a', poolOf('aaaaaaaa-1'));
    redis.lRange.mockRejectedValueOnce(new Error('redis down'));
    expect(await recentAuction2Deals(['u1'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
    redis.lPush.mockRejectedValueOnce(new Error('redis down'));
    await expect(rememberAuction2Deal(['u1'], 'pack-b', poolOf('bbbbbbbb-1'))).resolves.toBeUndefined();
    redis.isOpen = false;
    expect(await recentAuction2Deals(['u1'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
    lists.set('auction2:dealt:u9', ['not json', JSON.stringify({ pack: 7 })]);
    redis.isOpen = true;
    expect(await recentAuction2Deals(['u9'])).toEqual({ avoidCardKeys: [], lastPackIds: [] });
  });
});
