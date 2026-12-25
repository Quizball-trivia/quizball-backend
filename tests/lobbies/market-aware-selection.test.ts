import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

const forPlayersMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: {
    listAllRankedEligibleCategories: vi.fn(),
    listAllValidCategories: vi.fn(),
  },
}));

vi.mock('../../src/modules/user-recent-categories/user-recent-categories.repo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/user-recent-categories/user-recent-categories.repo.js')>();
  return {
    ...actual,
    userRecentCategoriesRepo: {
      listRecentCategoriesForUsers: vi.fn().mockResolvedValue([]),
      recordPlayedCategoryForUsers: vi.fn(),
    },
  };
});

vi.mock('../../src/modules/ranked/ranked.service.js', () => ({
  rankedService: { ensureProfile: vi.fn() },
}));

vi.mock('../../src/modules/markets/markets.service.js', () => ({
  marketsService: { forPlayers: forPlayersMock, forCountry: vi.fn(), list: vi.fn() },
  invalidateMarketsCache: vi.fn(),
}));

import { lobbiesRepo } from '../../src/modules/lobbies/lobbies.repo.js';
import { invalidateCategoryCache, lobbiesService } from '../../src/modules/lobbies/lobbies.service.js';

function row(id: string, market: string | null = null, marketOnly = false) {
  return { id, name: { en: id }, icon: null, image_url: null, market, market_only: marketOnly };
}

// Three categories for everyone, one that is only for Georgia.
const POOL = [row('all-1'), row('all-2'), row('all-3'), row('ge-only', 'ge', true)];

describe('category selection follows the players\' markets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateCategoryCache();
    (lobbiesRepo.listAllRankedEligibleCategories as ReturnType<typeof vi.fn>).mockResolvedValue(POOL);
    (lobbiesRepo.listAllValidCategories as ReturnType<typeof vi.fn>).mockResolvedValue(POOL);
  });

  it('ranked draft: a market-only category is offered when every player is in the market', async () => {
    forPlayersMock.mockResolvedValue(['ge', 'ge']);

    const { categories } = await lobbiesService.selectRankedCategoriesForDraft({ count: 4, userIds: ['a', 'b'] });

    expect(forPlayersMock).toHaveBeenCalledWith(['a', 'b'], expect.any(Function));
    expect(categories.map((category) => category.id).sort()).toEqual(['all-1', 'all-2', 'all-3', 'ge-only']);
  });

  it('ranked draft: it is never offered when one player is outside the market', async () => {
    forPlayersMock.mockResolvedValue(['ge', 'tr']);

    for (let round = 0; round < 50; round++) {
      const { categories } = await lobbiesService.selectRankedCategoriesForDraft({ count: 3, userIds: ['a', 'b'] });
      expect(categories).toHaveLength(3);
      expect(categories.map((category) => category.id)).not.toContain('ge-only');
    }
  });

  it('every other selector leaves market-only categories out for players outside the market', async () => {
    forPlayersMock.mockResolvedValue(['uk']);

    const ids = (categories: Array<{ id: string }>) => categories.map((category) => category.id);
    expect(ids(await lobbiesService.selectRandomCategories(10, 5, 'possession', ['a']))).not.toContain('ge-only');
    expect(ids(await lobbiesService.selectRandomCategoriesExcluding(10, [], 'possession', ['a']))).not.toContain('ge-only');
    expect(ids(await lobbiesService.selectRandomRankedCategories(10, ['a']))).not.toContain('ge-only');
    expect(ids(await lobbiesService.selectRandomRankedCategoriesExcluding(10, [], ['a']))).not.toContain('ge-only');
  });

  it('does not cache a pool that was read before an invalidation', async () => {
    const list = lobbiesRepo.listAllRankedEligibleCategories as ReturnType<typeof vi.fn>;
    let release: (rows: typeof POOL) => void = () => {};
    // The first read is still in flight (with the old rows) when the category changes.
    list.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = lobbiesService.listRankedCategoryIdsForAllMarkets();
    invalidateCategoryCache();
    release([row('all-1'), row('ge-only')]);
    await expect(first).resolves.toEqual(['all-1', 'ge-only']);

    // The next reader gets the current rows, not the stale ones.
    await expect(lobbiesService.listRankedCategoryIdsForAllMarkets()).resolves.toEqual(['all-1', 'all-2', 'all-3']);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('the pool for everyone leaves market-only categories out', async () => {
    await expect(lobbiesService.listRankedCategoryIdsForAllMarkets()).resolves.toEqual(['all-1', 'all-2', 'all-3']);
  });
});
