import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The reset stands on its own; copying its RP changes to the archive comes after it, in small batches. */
const sqlMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/index.js', () => ({ sql: sqlMock }));

const { rankedRepo } = await import('../../src/modules/ranked/ranked.repo.js');
const { rankedService } = await import('../../src/modules/ranked/ranked.service.js');
const { storeRepo } = await import('../../src/modules/store/store.repo.js');

const reset = { batchId: 'b1', profilesArchived: 3, profilesReset: 3, boardTrophies: 0 };

describe('leaderboard reset', () => {
  beforeEach(() => { vi.restoreAllMocks(); sqlMock.mockReset(); });

  it('copies page by page from the last id seen, until a page is empty', async () => {
    sqlMock.mockResolvedValueOnce([{ last: 'id-2', n: 2 }]).mockResolvedValueOnce([{ last: 'id-4', n: 0 }]).mockResolvedValueOnce([{ last: null, n: 0 }]);
    expect(await rankedRepo.archiveRpChanges('b1', 2)).toBe(2);
    expect(sqlMock.mock.calls.map((call) => call[1])).toEqual(['00000000-0000-0000-0000-000000000000', 'id-2', 'id-4']);
  });

  it('a failed copy never reads as a failed reset, and the reset is still logged', async () => {
    vi.spyOn(rankedRepo, 'resetLeaderboard').mockResolvedValue(reset);
    vi.spyOn(rankedRepo, 'archiveRpChanges').mockRejectedValue(new Error('statement timeout'));
    const log = vi.spyOn(storeRepo, 'insertTransactionLog').mockResolvedValue(undefined as never);
    await expect(rankedService.resetLeaderboard({ actorId: 'a1', seasonNumber: 2 })).resolves.toMatchObject({ ...reset, rpChangesArchived: null });
    expect(log).toHaveBeenCalledOnce();
  });
});
