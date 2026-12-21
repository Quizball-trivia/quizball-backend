import { beforeEach, describe, expect, it, vi } from 'vitest';

const getById = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: { getById },
  isUserAccountInactive: (u: { is_deleted?: boolean; deleted_at?: unknown; pending_deletion_at?: unknown }) => Boolean(u.is_deleted || u.deleted_at || u.pending_deletion_at),
}));
vi.mock('../../src/modules/stats/stats.service.js', () => ({ statsService: { getRecentMatchesForUser: vi.fn(async () => []) } }));
vi.mock('../../src/modules/stats/party-rewards.service.js', () => ({ getPartyRewards: vi.fn() }));

import { statsController } from '../../src/modules/stats/stats.controller.js';

const ask = (userId: string) => statsController.recentMatches({ validated: { query: { limit: 10, userId } }, user: { id: 'me' } } as never, { json: vi.fn() } as never);

describe('whose recent matches another player may read', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([['a guest', { is_guest: true }], ['a deleted account', { is_deleted: true }], ['an account being deleted', { pending_deletion_at: new Date() }]])('hides %s', async (_name, user) => {
    getById.mockResolvedValue({ id: 'them', ...user });
    await expect(ask('them')).rejects.toThrow('User not found');
  });

  it('shows a member, and always the caller\'s own', async () => {
    getById.mockResolvedValue({ id: 'them', is_guest: false });
    await expect(ask('them')).resolves.toBeUndefined();
    getById.mockClear();
    await expect(ask('me')).resolves.toBeUndefined();
    expect(getById).not.toHaveBeenCalled();
  });
});
