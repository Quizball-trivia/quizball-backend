import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { list, playerMarkets } = vi.hoisted(() => ({ list: vi.fn(), playerMarkets: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({ sql: (...args: unknown[]) => list(...args) }));
vi.mock('../../src/modules/markets/markets.service.js', () => ({ playerMarkets }));

const { chancesOf, weightedOrder, weightsFor } = await import('../../src/modules/markets/market-mix.logic.js');
const { marketMixService } = await import('../../src/modules/markets/market-mix.service.js');

const row = (market: string, key: string, level: string, scope = 'category') => ({ market, scope, key, level });
/** A small repeatable random source (mulberry32). */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('weights of a match', () => {
  const rows = [row('ar', 'pampas', 'most'), row('ge', 'pampas', 'never'), row('other', 'islands', 'less'), row('ar', 'pampas', 'never', 'tag')];

  it('is even until something is set, and for nobody known', () => {
    expect(weightsFor([], 'category', ['ar'])('pampas')).toBe(1);
    expect(weightsFor(rows, 'category', [])('pampas')).toBe(1);
    expect(weightsFor(rows, 'category', ['ar', 'tr'])('unset')).toBe(1);
  });

  it('counts both players the same, whichever seat they have', () => {
    expect(weightsFor(rows, 'category', ['ar'])('pampas')).toBe(8);
    expect(weightsFor(rows, 'category', ['ar', 'tr'])('pampas')).toBe(4.5);
    expect(weightsFor(rows, 'category', ['tr', 'ar'])('pampas')).toBe(4.5);
    expect(weightsFor(rows, 'category', ['ge', 'ge'])('pampas')).toBe(0);
    expect(weightsFor(rows, 'category', ['ar', 'ge'])('pampas')).toBe(4);
  });

  it('gives players of no market the settings for everywhere else, and keeps tags apart from categories', () => {
    expect(weightsFor(rows, 'category', [null])('islands')).toBeCloseTo(1 / 3);
    expect(weightsFor(rows, 'tag', ['ar'])('pampas')).toBe(0);
  });

  it('ignores a level it does not know', () => {
    expect(weightsFor([row('ar', 'pampas', 'huge')], 'category', ['ar'])('pampas')).toBe(1);
  });
});

describe('the order things are offered in', () => {
  const ids = Array.from({ length: 36 }, (_, i) => `c${i}`);
  const share = (weightOf: (id: string) => number, take: number, id: string) => {
    const random = seeded(7);
    let n = 0;
    for (let i = 0; i < 4000; i += 1) if (weightedOrder(ids, weightOf, random).slice(0, take).includes(id)) n += 1;
    return n / 4000;
  };

  it('keeps every item once, and uses one set to never only when nothing else is left', () => {
    const weightOf = (id: string) => (id === 'c3' || id === 'c4' ? 0 : 1);
    for (let i = 0; i < 50; i += 1) {
      const order = weightedOrder(ids, weightOf, Math.random);
      expect([...order].sort()).toEqual([...ids].sort());
      expect(order.slice(-2).sort()).toEqual(['c3', 'c4']);
    }
  });

  it('offers what is turned up more often, about as often as HQ says beforehand', () => {
    const weightOf = (id: string) => ({ c0: 8, c1: 3, c2: 1 / 3 })[id] ?? 1;
    const said = chancesOf(ids.map(weightOf), 13);
    for (const i of [0, 1, 2, 10]) expect(Math.abs(share(weightOf, 13, ids[i]) - said[i])).toBeLessThan(0.05);
    expect(said[0]).toBeGreaterThan(said[1]);
    expect(said[1]).toBeGreaterThan(said[10]);
    expect(said[10]).toBeGreaterThan(said[2]);
    expect(said.reduce((a, b) => a + b, 0)).toBeCloseTo(13, 3);
  });

  it('says how far the ones set to never are needed after all', () => {
    expect(chancesOf([1, 1, 0, 0], 3)).toEqual([1, 1, 0.5, 0.5]);
    expect(chancesOf([1, 1], 5)).toEqual([1, 1]);
    expect(chancesOf([0, 1, 1, 1], 2)[0]).toBe(0);
    expect(chancesOf([], 3)).toEqual([]);
  });
});

describe('the settings of a match', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    marketMixService.forget();
    playerMarkets.mockReset().mockResolvedValue(['ar']);
  });

  it('asks nothing about the players while nothing is set', async () => {
    list.mockResolvedValue([]);
    expect((await marketMixService.forMatch('zone_match', ['a', 'b'])).category('pampas')).toBe(1);
    expect(playerMarkets).not.toHaveBeenCalled();
  });

  it('says whether all are from one market, when that is wanted, and also while nothing is set', async () => {
    list.mockResolvedValue([]);
    const shared = async (markets: Array<string | null>, ids = ['a', 'b']) => { playerMarkets.mockReset().mockResolvedValue(markets); return (await marketMixService.forMatch('zone_match', ids, { shared: true })).shared; };
    expect(await shared(['ar', 'ar'])).toBe('ar');
    expect(playerMarkets).toHaveBeenCalledTimes(1);
    // Of two, one is from nowhere we know, or was not found at all.
    for (const markets of [['ar', 'tr'], ['ar', null], [null, null], ['ar'], []]) expect(await shared(markets)).toBeNull();
    expect(await shared(['ar'], ['a', 'a'])).toBe('ar');
    playerMarkets.mockReset().mockRejectedValue(new Error('connection lost'));
    expect((await marketMixService.forMatch('zone_match', ['a'], { shared: true })).shared).toBeNull();
  });

  it('reads them once for many matches', async () => {
    list.mockResolvedValue([row('ar', 'pampas', 'more')]);
    for (let i = 0; i < 3; i += 1) expect((await marketMixService.forMatch('zone_match', ['a'])).category('pampas')).toBe(3);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('shares one read between matches that start together', async () => {
    list.mockResolvedValue([row('ar', 'pampas', 'more')]);
    await Promise.all([1, 2, 3, 4].map(() => marketMixService.forMatch('zone_match', ['a'])));
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('never fails a match: unreadable settings change nothing', async () => {
    list.mockRejectedValue(new Error('down'));
    expect((await marketMixService.forMatch('zone_match', ['a'])).category('pampas')).toBe(1);
  });

  it('deals evenly when the countries cannot be read, not as if the players were from everywhere else', async () => {
    list.mockResolvedValue([row('other', 'pampas', 'never')]);
    playerMarkets.mockRejectedValue(new Error('down'));
    expect((await marketMixService.forMatch('zone_match', ['a'])).category('pampas')).toBe(1);
    playerMarkets.mockResolvedValue([null]);
    expect((await marketMixService.forMatch('zone_match', ['a'])).category('pampas')).toBe(0);
  });

  it('says which categories have a level for these players', async () => {
    list.mockResolvedValue([row('ar', 'pampas', 'more'), row('ge', 'hills', 'never'), row('ar', 'coins', 'less', 'tag')]);
    expect((await marketMixService.forMatch('free_kicks', ['a'])).leveled).toEqual(['pampas']);
  });

  it('takes markets that were looked up already, without asking about the players again', async () => {
    list.mockResolvedValue([row('ar', 'pampas', 'more')]);
    const weightOf = await marketMixService.forMarkets('quiz', ['ar', null]);
    expect([weightOf('pampas'), weightOf('islands')]).toEqual([2, 1]);
    expect((await marketMixService.forMarkets('quiz', []))('pampas')).toBe(1);
    expect(playerMarkets).not.toHaveBeenCalled();
  });

  it('lets one player decide what an average cannot', async () => {
    list.mockResolvedValue([row('ar', 'cup', 'less')]);
    playerMarkets.mockResolvedValue(['ar', 'tr']);
    const seen = new Set<number>();
    for (let i = 0; i < 60; i += 1) seen.add((await marketMixService.forMatch('zone_match', ['a', 'b'])).oneCategory('cup'));
    expect([...seen].sort()).toEqual([1 / 3, 1]);
  });

  describe('when the database is slow', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('does not hold up a match: the first is dealt evenly after a moment', async () => {
      list.mockReturnValue(new Promise(() => undefined));
      const mix = marketMixService.forMatch('zone_match', ['a']);
      await vi.advanceTimersByTimeAsync(900);
      expect((await mix).category('pampas')).toBe(1);
    });

    it('and is of no common market when that is not known by then', async () => {
      list.mockResolvedValue([]);
      playerMarkets.mockReset().mockReturnValue(new Promise(() => undefined));
      const mix = marketMixService.forMatch('zone_match', ['a'], { shared: true });
      await vi.advanceTimersByTimeAsync(900);
      expect((await mix).shared).toBeNull();
    });

    it('uses what is known while it is read again', async () => {
      list.mockResolvedValueOnce([row('ar', 'pampas', 'more')]);
      await marketMixService.forMatch('zone_match', ['a']);
      await vi.advanceTimersByTimeAsync(61_000);
      list.mockReturnValue(new Promise(() => undefined));
      expect((await marketMixService.forMatch('zone_match', ['a'])).category('pampas')).toBe(3);
      expect(list).toHaveBeenCalledTimes(2);
    });
  });
});
