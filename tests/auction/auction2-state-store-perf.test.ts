import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const redisState = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  ttls: new Map<string, number>(),
  getCount: 0,
  evalReturn: 1 as number | string | Array<number>,
  evalCalls: [] as Array<{ script: string; keys: string[]; args: string[] }>,
}));

const redis = vi.hoisted(() => ({
  isOpen: true,
  get: vi.fn(async (key: string) => {
    redisState.getCount += 1;
    return redisState.kv.get(key) ?? null;
  }),
  set: vi.fn(async (key: string, value: string, opts?: { EX?: number; PX?: number; NX?: boolean }) => {
    if (opts?.NX && redisState.kv.has(key)) return null;
    redisState.kv.set(key, value);
    if (opts?.EX) redisState.ttls.set(key, opts.EX);
    return 'OK';
  }),
  del: vi.fn(async (key: string) => { redisState.kv.delete(key); return 1; }),
  expire: vi.fn(async (key: string, seconds: number) => { redisState.ttls.set(key, seconds); return true; }),
  sAdd: vi.fn(async () => 1),
  sRem: vi.fn(async () => 1),
  sets: new Map<string, Set<string>>(),
  exists: vi.fn(async (key: string) => (redis.sets.get(key)?.size ? 1 : 0)),
  multi: vi.fn(() => {
    const tx = {
      sAdd: (key: string, ids: string[]) => { redis.sets.set(key, new Set([...redis.sets.get(key) ?? [], ...ids])); return tx; },
      expire: () => tx,
      exec: async () => [1, true],
    };
    return tx;
  }),
  zAdd: vi.fn(async () => 1),
  zRem: vi.fn(async () => 1),
  eval: vi.fn(async (script: string, opts: { keys: string[]; arguments: string[] }) => {
    redisState.evalCalls.push({ script, keys: opts.keys, args: opts.arguments });
    if (script.includes("redis.call('INCR'")) {
      const k = opts.keys[0];
      const next = Number(redisState.kv.get(k) ?? '0') + 1;
      redisState.kv.set(k, String(next));
      return next;
    }
    if (script.includes("redis.call('SET', KEYS[1], '1'")) {
      const k = opts.keys[0];
      const cur = Number(redisState.kv.get(k));
      if (Number.isInteger(cur) && cur > 0) return cur;
      redisState.kv.set(k, '1');
      return 1;
    }
    if (script.includes("redis.call('DEL', KEYS[1])")) {
      if (redisState.kv.get(opts.keys[0]) === opts.arguments[0]) {
        redisState.kv.delete(opts.keys[0]);
        return 1;
      }
      return 0;
    }
    if (redisState.evalReturn === 1 && opts.keys.length >= 2 && opts.arguments.length >= 3) {
      redisState.kv.set(opts.keys[1], opts.arguments[2]);
    }
    return redisState.evalReturn;
  }),
}));

vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));

import {
  AuctionMatchLockUnavailableError,
  AuctionMatchStateStaleError,
  AuctionPresenceChangedError,
  saveAuctionBlob,
} from '../../src/modules/auction/auction-state.store.js';
import {
  auction2MatchLockKey,
  auction2MatchStateKey,
  auction2PresenceKey,
  auction2StateStore,
  saveAuction2,
  skipAuction2,
} from '../../src/modules/auction/v2/auction2-state.store.js';
import { auction2ContentService } from '../../src/modules/auction/v2/auction2-content.service.js';
import { auction2ContentRepo } from '../../src/modules/auction/v2/auction2-content.repo.js';
import { buildMatchDeck, buildPackPool, primeCardPicker, type Auction2Pack, type Auction2PackCardRow } from '../../src/modules/auction/v2/auction2.packs.js';
import type { Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';

beforeEach(() => {
  redisState.kv.clear();
  redisState.ttls.clear();
  redisState.getCount = 0;
  redisState.evalReturn = 1;
  redisState.evalCalls.length = 0;
  vi.clearAllMocks();
  auction2ContentService.clearCache();
});

describe('Auction 2.0 state store performance & atomic fencing', () => {
  it('P1: impure mutator preserves original before() snapshot and base version without redundant Redis GET on save', async () => {
    const matchId = 'm-impure';
    const initial = { matchId, version: 7, phase: 'bidding', seats: [{ seatId: 's1', isBot: false, userId: 'u1', budget: 100 }] } as unknown as Auction2MatchState;
    redisState.kv.set(auction2MatchStateKey(matchId), JSON.stringify(initial));

    const saved = await auction2StateStore.mutate(matchId, (current) => {
      current.version = 999;
      (current.seats[0] as any).budget = 50;
      return saveAuction2(current, (s) => s);
    });

    expect(saved.version).toBe(8);
    const before = auction2StateStore.before(saved);
    expect(before?.version).toBe(7);
    expect((before?.seats[0] as any).budget).toBe(100);
    expect(redisState.getCount).toBe(1);
  });

  it('knows after each save whether a page at the table needs all of it', async () => {
    const matchId = 'm-whole';
    redis.sets.clear();
    redisState.kv.set(auction2MatchStateKey(matchId), JSON.stringify({ matchId, version: 1, phase: 'bidding', seats: [] }));
    const save = async () => {
      // (The stand-in for Redis never lets a lock go.)
      redisState.kv.delete(auction2MatchLockKey(matchId));
      return auction2StateStore.mutate(matchId, (current) => saveAuction2(current, (saved) => saved));
    };
    expect(auction2StateStore.needsWhole(await save())).toBe(false);

    // Listed by another server while the save was being written: found, since it is asked afterwards.
    const run = redis.eval.getMockImplementation()!;
    redis.eval.mockImplementation(async (script, opts) => {
      if (script.includes('cjson')) await auction2StateStore.addWholeReaders(matchId, ['phone']);
      return run(script, opts);
    });
    expect(auction2StateStore.needsWhole(await save())).toBe(true);
    redis.eval.mockImplementation(run);
    redis.sets.clear();
    redis.exists.mockRejectedValueOnce(new Error('Redis went away'));
    expect(auction2StateStore.needsWhole(await save())).toBe(true);
    // Any state this process did not save itself.
    expect(auction2StateStore.needsWhole({ matchId } as Auction2MatchState)).toBe(true);
  });

  it('P1: skipped mutation does zero extra JSON.stringify or extra Redis GETs', async () => {
    const matchId = 'm-skip';
    const initial = { matchId, version: 3, phase: 'bidding', seats: [] } as unknown as Auction2MatchState;
    redisState.kv.set(auction2MatchStateKey(matchId), JSON.stringify(initial));
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    const res = await auction2StateStore.mutate(matchId, () => skipAuction2('nope'));
    expect(res).toBe('nope');
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(redisState.getCount).toBe(1);
    stringifySpy.mockRestore();
  });

  it('P1: saveAuctionBlob distinguishes lost lock (0), stale version ([-1, actual]), and presence mismatch (-2)', async () => {
    const key = auction2MatchStateKey('m-codes');
    const heldLock = { key: 'lock:auction2:match:m-codes', token: 'tok', version: 4 };
    const presenceFence = { key: auction2PresenceKey('m-codes', 'u1'), expected: 2 };

    redisState.evalReturn = 0;
    await expect(saveAuctionBlob(key, { matchId: 'm-codes' }, 60, { heldLock })).rejects.toBeInstanceOf(AuctionMatchLockUnavailableError);

    redisState.evalReturn = [-1, 9];
    await expect(saveAuctionBlob(key, { matchId: 'm-codes' }, 60, { heldLock })).rejects.toThrow(/expected version 4, got 9/);
    await expect(saveAuctionBlob(key, { matchId: 'm-codes' }, 60, { heldLock })).rejects.toBeInstanceOf(AuctionMatchStateStaleError);

    redisState.evalReturn = -2;
    await expect(saveAuctionBlob(key, { matchId: 'm-codes' }, 60, { heldLock, presenceFence })).rejects.toBeInstanceOf(AuctionPresenceChangedError);
  });

  it('P1: deck cache equals uncached decks across rules/avoid/seatCount, refreshes on new pack, resists mutation, and bounds LRU size', async () => {
    const fakePack: Auction2Pack = {
      id: 'pack-1',
      slug: 'pack-1',
      title: { en: 'Pack 1' },
      status: 'active',
      ratingBasis: 'prime',
      inRankedRotation: true,
      sortOrder: 1,
      audienceCountries: [],
      audienceLanguages: [],
    };
    const posMap = { GK: 'GK', DEF: 'CB', MID: 'CM', FWD: 'ST' } as const;
    const makeRows = (prefix: string): Auction2PackCardRow[] =>
      (['GK', 'DEF', 'MID', 'FWD'] as const).flatMap((pos) =>
        Array.from({ length: 30 }, (_, i) => ({
          footballPlayerId: `${prefix}-${pos}-${i}`,
          name: `${prefix} ${pos} ${i}`,
          positionGroup: pos,
          position: posMap[pos],
          primeRating: 75 + (i % 20),
          todayRating: 72 + (i % 20),
          todayCard: true,
          imageUrl: `https://example.com/${prefix}-${pos}-${i}.png`,
          currentClub: 'Club X',
          nationality: 'Nation X',
        }))
      );

    let versionTag = 'v1';
    vi.spyOn(auction2ContentRepo, 'getPack').mockResolvedValue(fakePack);
    vi.spyOn(auction2ContentRepo, 'listPackCards').mockImplementation(async () => makeRows(versionTag));

    const t0 = new Date('2026-12-29T10:00:00Z');
    const v1Rows = makeRows('v1');
    const avoidIds = ['v1-FWD-0', 'v1-FWD-1', 'v1-FWD-2', 'v1-FWD-3'];

    const deck1 = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, 'match-a', 4, { rule: 2, avoid: avoidIds });
    const deck1Again = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, 'match-a', 4, { rule: 2, avoid: avoidIds });
    const expectedUncached = buildMatchDeck(
      buildPackPool(v1Rows, fakePack.ratingBasis, primeCardPicker('match-a')),
      'match-a',
      4,
      { rule: 2, avoid: new Set(avoidIds) }
    );
    expect(deck1Again).toBe(deck1);
    expect(deck1).toEqual(expectedUncached);
    expect(Object.isFrozen(deck1)).toBe(true);
    expect(Object.isFrozen(deck1.FWD)).toBe(true);

    // Distinct avoid list alone changes the cached deck and matches uncached calculation.
    const deckNoAvoid = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, 'match-a', 4, { rule: 2 });
    const expectedNoAvoid = buildMatchDeck(
      buildPackPool(v1Rows, fakePack.ratingBasis, primeCardPicker('match-a')),
      'match-a',
      4,
      { rule: 2 }
    );
    expect(deckNoAvoid).not.toBe(deck1);
    expect(deckNoAvoid).toEqual(expectedNoAvoid);

    // Different rule & seatCount match uncached output.
    const deckRule1 = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, 'match-a', 4, { rule: 1 });
    const deckSeats6 = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, 'match-a', 6, { rule: 2, avoid: avoidIds });
    expect(deckRule1).toEqual(buildMatchDeck(buildPackPool(v1Rows, fakePack.ratingBasis, primeCardPicker('match-a')), 'match-a', 4, { rule: 1 }));
    expect(deckSeats6).toEqual(buildMatchDeck(buildPackPool(v1Rows, fakePack.ratingBasis, primeCardPicker('match-a')), 'match-a', 6, { rule: 2, avoid: new Set(avoidIds) }));

    // Exercise LRU eviction (>128 distinct matchIds evicts match-a so next read rebuilds a new object equal to deck1).
    for (let i = 0; i < 130; i += 1) {
      await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, `evict-${i}`, 4, { rule: 2 });
    }
    const deck1Rebuilt = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', t0, 'match-a', 4, { rule: 2, avoid: avoidIds });
    expect(deck1Rebuilt).not.toBe(deck1);
    expect(deck1Rebuilt).toEqual(deck1);

    // Pack refresh (after TTL) produces new PackContent identity and invalidates cached deck automatically.
    versionTag = 'v2';
    const tLater = new Date(t0.getTime() + 10 * 60_000);
    const deckV2 = await auction2ContentService.getPlayerPoolByCategoryId('pack-1', tLater, 'match-a', 4, { rule: 2, avoid: avoidIds });
    expect(deckV2.FWD?.[0]?.id).toMatch(/^v2-/);
  });
});
