import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { readLevels, players } = vi.hoisted(() => ({ readLevels: vi.fn(), players: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({ sql: (...args: unknown[]) => readLevels(...args) }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({ lobbiesRepo: { listAllRankedEligibleCategories: vi.fn(), listAllValidCategories: vi.fn() } }));
vi.mock('../../src/modules/user-recent-categories/user-recent-categories.repo.js', async (original) => ({
  ...(await original<object>()), userRecentCategoriesRepo: { listRecentCategoriesForUsers: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../src/modules/ranked/ranked.service.js', () => ({ rankedService: { ensureProfile: vi.fn() } }));
vi.mock('../../src/modules/markets/markets.service.js', () => ({ marketsService: { forPlayers: players }, playerMarkets: () => { throw new Error('the players were looked up already'); }, invalidateMarketsCache: vi.fn() }));

import { withSeed } from '../../src/core/rng.js';
import { lobbiesRepo } from '../../src/modules/lobbies/lobbies.repo.js';
import { invalidateCategoryCache, lobbiesService } from '../../src/modules/lobbies/lobbies.service.js';
import { HOME_MARKET_WEIGHT, marketMixService, pickForMarkets } from '../../src/modules/markets/index.js';

const row = (id: string, market: string | null = null) => ({ id, name: { en: id }, icon: null, image_url: null, market, market_only: false });
const POOL = [row('zorb', 'moon'), ...Array.from({ length: 19 }, (_, i) => row(`c${i}`))];
const level = (key: string, value: string, market = 'moon') => ({ market, scope: 'category', key, level: value });

/** The draw as it was before HQ had levels. */
function before(count: number, markets: string[], random: () => number): string[] {
  return POOL.map((r) => ({ id: r.id, key: Math.pow(1 - random(), 1 / (r.market && markets.includes(r.market) ? HOME_MARKET_WEIGHT : 1)) })).sort((a, b) => b.key - a.key).slice(0, count).map((r) => r.id);
}

describe('levels in the old quiz games', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    marketMixService.forget();
    invalidateCategoryCache();
    readLevels.mockResolvedValue([]);
    players.mockResolvedValue(['moon', 'mars']);
    vi.mocked(lobbiesRepo.listAllRankedEligibleCategories).mockResolvedValue(POOL);
    vi.mocked(lobbiesRepo.listAllValidCategories).mockResolvedValue(POOL);
  });
  const ids = (categories: Array<{ id: string }>) => categories.map((c) => c.id);
  const draft = async () => ids((await lobbiesService.selectRankedCategoriesForDraft({ count: 3, userIds: ['a', 'b'] })).categories);
  const share = async (id: string, rounds = 600) => { let n = 0; for (let i = 0; i < rounds; i += 1) if ((await draft()).includes(id)) n += 1; return n / rounds; };

  it('an empty table changes nothing: the same draw as before, and one read for any number of matches', async () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const was = withSeed(seed, async () => { const { getRandom } = await import('../../src/core/rng.js'); return before(3, ['moon', 'mars'], getRandom); });
      expect(await withSeed(seed, draft)).toEqual(await was);
      expect(ids(await withSeed(seed, () => lobbiesService.selectRandomCategories(3, 5, 'mcq', ['a', 'b'])))).toEqual(await was);
    }
    expect(readLevels).toHaveBeenCalledTimes(1);
  });

  it('shows a category more often on top of its home market, and never one set to never while others are left', async () => {
    const usual = [await share('zorb'), await share('c1')];
    marketMixService.forget();
    readLevels.mockResolvedValue([level('c1', 'most'), level('zorb', 'never', 'moon'), level('zorb', 'never', 'mars')]);
    expect(await share('c1')).toBeGreaterThan(usual[1] * 1.8);
    expect(usual[0]).toBeGreaterThan(0.1);
    expect(await share('zorb')).toBe(0);
    // Everything else is gone: better that than no match.
    vi.mocked(lobbiesRepo.listAllValidCategories).mockResolvedValue(POOL.slice(0, 3));
    invalidateCategoryCache();
    expect(ids(await lobbiesService.selectRandomCategories(3, 5, 'mcq', ['a', 'b'])).at(-1)).toBe('zorb');
  });

  it("leaves a host's own pick alone, and deals evenly when the levels cannot be read", async () => {
    readLevels.mockResolvedValue([level('c1', 'never'), level('c1', 'never', 'mars')]);
    expect(ids(await lobbiesService.getDraftCategoriesByIds(['c1', 'zorb']))).toEqual(['c1', 'zorb']);
    marketMixService.forget();
    readLevels.mockRejectedValue(new Error('down'));
    expect(await draft()).toHaveLength(3);
  });

  it('does not offer what is set to never because the rest was played lately', async () => {
    const never = ['c0', 'c1', 'c2'];
    readLevels.mockResolvedValue(never.flatMap((key) => [level(key, 'never'), level(key, 'never', 'mars')]));
    const { userRecentCategoriesRepo } = await import('../../src/modules/user-recent-categories/user-recent-categories.repo.js');
    vi.mocked(userRecentCategoriesRepo.listRecentCategoriesForUsers).mockResolvedValue(POOL.filter((r) => !never.includes(r.id)).map((r, i) => ({ category_id: r.id, played_at: new Date(1_900_000_000_000 - i * 1000).toISOString() })) as never);
    for (let i = 0; i < 40; i += 1) for (const id of await draft()) expect(never).not.toContain(id);
    vi.mocked(userRecentCategoriesRepo.listRecentCategoriesForUsers).mockResolvedValue([]);
  });

  it('does not take a failed lookup of the players for "everywhere else"', async () => {
    readLevels.mockResolvedValue(POOL.slice(1).map((r) => level(r.id, 'never', 'other')));
    players.mockImplementation(async (_ids: string[], onUnknown?: () => void) => { onUnknown?.(); return [null, null]; });
    expect(await share('zorb', 200)).toBeLessThan(0.6);
    marketMixService.forget();
    players.mockImplementation(async () => [null, null]);
    expect(await share('zorb', 40)).toBe(1);
  });

  it('puts what is set to never last, in any order of weights', () => {
    for (let i = 0; i < 30; i += 1) expect(pickForMarkets(POOL, 20, ['moon'], Math.random, (r) => (r.id === 'zorb' || r.id === 'c3' ? 0 : 1 / 3)).slice(-2).map((r) => r.id).sort()).toEqual(['c3', 'zorb']);
  });
});
