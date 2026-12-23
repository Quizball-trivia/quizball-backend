import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The reset stands on its own; copying its RP changes to the archive comes after it, in small batches. */
const unsafe = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/index.js', () => ({ sql: { begin: (run: (tx: unknown) => unknown) => run({ unsafe }) } }));

const { rankedRepo } = await import('../../src/modules/ranked/ranked.repo.js');
const { rankedService } = await import('../../src/modules/ranked/ranked.service.js');
const { storeRepo } = await import('../../src/modules/store/store.repo.js');

const reset = { batchId: 'b1', profilesArchived: 3, profilesReset: 3, boardTrophies: 0 };

describe('leaderboard reset', () => {
  beforeEach(() => { vi.restoreAllMocks(); unsafe.mockReset(); });

  it('copies page by page from the last id seen, until a page is empty', async () => {
    const pages = [{ last: 'id-2', copied: 2 }, { last: 'id-4', copied: 0 }, { last: null, copied: 0 }];
    let page = 0;
    unsafe.mockImplementation(async (query: string) => {
      if (query.includes('INSERT INTO')) return { count: pages[page++]!.copied };
      return query.includes('WITH page') ? [{ last: pages[page]!.last }] : [];
    });
    expect(await rankedRepo.archiveRpChanges('b1', 2, 0)).toBe(2);
    expect(unsafe.mock.calls.filter(([query]) => query.includes('INSERT INTO')).map(([, values]) => values)).toEqual([
      ['00000000-0000-0000-0000-000000000000', 'id-2', 'b1'], ['id-2', 'id-4', 'b1'],
    ]);
  });

  it('a failed copy never reads as a failed reset, and the reset is still logged', async () => {
    vi.spyOn(rankedRepo, 'resetLeaderboard').mockResolvedValue(reset);
    vi.spyOn(rankedRepo, 'archiveRpChanges').mockRejectedValue(new Error('statement timeout'));
    const log = vi.spyOn(storeRepo, 'insertTransactionLog').mockResolvedValue(undefined as never);
    await expect(rankedService.resetLeaderboard({ actorId: 'a1', seasonNumber: 2 })).resolves.toMatchObject({ ...reset, rpChangesArchived: null });
    expect(log).toHaveBeenCalledOnce();
  });

  it('a failed audit row does not stop the copy', async () => {
    vi.spyOn(rankedRepo, 'resetLeaderboard').mockResolvedValue(reset);
    vi.spyOn(rankedRepo, 'archiveRpChanges').mockResolvedValue(7);
    vi.spyOn(storeRepo, 'insertTransactionLog').mockRejectedValue(new Error('statement timeout'));
    await expect(rankedService.resetLeaderboard({ actorId: 'a1' })).resolves.toMatchObject({ rpChangesArchived: 7 });
  });
});
