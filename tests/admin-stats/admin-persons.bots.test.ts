import { beforeEach, describe, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({
  isPerson: vi.fn(),
  registeredActivity: vi.fn(),
  guestActivity: vi.fn(),
}));
vi.mock('../../src/modules/admin-stats/admin-stats.repo.js', () => ({ adminPersonsRepo: repo, adminStatsRepo: {} }));

const { adminPersonsService } = await import('../../src/modules/admin-stats/admin-stats.service.js');

const ID = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.clearAllMocks();
  repo.registeredActivity.mockResolvedValue([{ at: '2026-12-01T10:00:00Z', type: 'match', meta: {} }]);
  repo.guestActivity.mockResolvedValue([]);
});

describe('admin person timeline', () => {
  it('opening a bot (or seed filler) by id shows no journey and never reads its activity', async () => {
    repo.isPerson.mockResolvedValue(false);
    await expect(adminPersonsService.activity({ kind: 'registered', id: ID } as never)).resolves.toEqual({ activity: [] });
    expect(repo.registeredActivity).not.toHaveBeenCalled();
  });

  it('a person still gets their journey', async () => {
    repo.isPerson.mockResolvedValue(true);
    const res = await adminPersonsService.activity({ kind: 'registered', id: ID } as never);
    expect(res.activity).toHaveLength(1);
    expect(repo.isPerson).toHaveBeenCalledWith(ID);
  });

  it('guest timelines are keyed by guest id, not an account, and skip the account check', async () => {
    await adminPersonsService.activity({ kind: 'guest', id: ID } as never);
    expect(repo.isPerson).not.toHaveBeenCalled();
    expect(repo.guestActivity).toHaveBeenCalledWith(ID, 200);
  });
});
