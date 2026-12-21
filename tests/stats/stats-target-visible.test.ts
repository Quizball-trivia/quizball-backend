import { beforeEach, describe, expect, it, vi } from 'vitest';

const getById = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: { getById },
  isUserAccountInactive: (u: { is_deleted?: boolean; deleted_at?: unknown; pending_deletion_at?: unknown }) => Boolean(u.is_deleted || u.deleted_at || u.pending_deletion_at),
}));
vi.mock('../../src/modules/stats/stats.service.js', () => ({ statsService: { getRecentMatchesForUser: vi.fn(async () => []), getHeadToHead: vi.fn(async () => ({})) } }));
vi.mock('../../src/modules/stats/party-rewards.service.js', () => ({ getPartyRewards: vi.fn() }));

import { statsController } from '../../src/modules/stats/stats.controller.js';
import { headToHeadQuerySchema } from '../../src/modules/stats/stats.schemas.js';

const ask = (userId: string) => statsController.recentMatches({ validated: { query: { limit: 10, userId } }, user: { id: 'me' } } as never, { json: vi.fn() } as never);
const headToHead = (userA: string, userB: string) => statsController.headToHead({ validated: { query: { userA, userB } }, user: { id: 'me' } } as never, { json: vi.fn() } as never);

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

describe('whose head-to-head a player may read', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the caller\'s own record against a guest, from either side', async () => {
    getById.mockResolvedValue({ id: 'them', is_guest: true });
    await expect(headToHead('me', 'them')).resolves.toBeUndefined();
    await expect(headToHead('them', 'me')).resolves.toBeUndefined();
  });

  it('hides a guest\'s record against somebody else, and a deleted opponent', async () => {
    getById.mockImplementation(async (id: string) => ({ id, is_guest: id === 'guest', is_deleted: id === 'deleted' }));
    await expect(headToHead('guest', 'other')).rejects.toThrow('User not found');
    await expect(headToHead('me', 'deleted')).rejects.toThrow('User not found');
  });

  it('reads ids in any letter case, so the caller is still recognised', () => {
    const a = 'ABCDEF00-0000-4000-8000-000000000001'; const b = 'abcdef00-0000-4000-8000-000000000002';
    expect(headToHeadQuerySchema.parse({ userA: a, userB: b })).toEqual({ userA: a.toLowerCase(), userB: b });
    expect(headToHeadQuerySchema.safeParse({ userA: a, userB: a.toLowerCase() }).success).toBe(false);
  });
});
