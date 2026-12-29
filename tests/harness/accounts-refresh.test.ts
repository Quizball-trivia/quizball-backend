import { beforeEach, describe, expect, it, vi } from 'vitest';

const { actingMemberMock, requestAccountRefreshMock } = vi.hoisted(() => ({
  actingMemberMock: vi.fn(),
  requestAccountRefreshMock: vi.fn(),
}));

vi.mock('../../src/modules/hq/hq.service.js', () => ({
  hqService: { actingMember: actingMemberMock },
}));

vi.mock('../../src/modules/harness/harness.repo.js', async (orig) => {
  const actual = await orig<typeof import('../../src/modules/harness/harness.repo.js')>();
  return {
    ...actual,
    harnessRepo: {
      ...actual.harnessRepo,
      requestAccountRefresh: requestAccountRefreshMock,
    },
  };
});

import { harnessService } from '../../src/modules/harness/harness.service.js';

describe('harnessService.refreshAccounts', () => {
  beforeEach(() => {
    actingMemberMock.mockReset();
    requestAccountRefreshMock.mockReset();
  });

  it('allows a steering team member to request an immediate account limit refresh', async () => {
    actingMemberMock.mockResolvedValue({ id: 'm1', name: 'Nika', kind: 'human', status: 'active' });
    requestAccountRefreshMock.mockResolvedValue({ requestedAt: '2026-12-29T08:15:00.000Z', accepted: true, cooldownSeconds: 60 });

    const res = await harnessService.refreshAccounts('user-1');
    expect(res).toEqual({ requestedAt: '2026-12-29T08:15:00.000Z', accepted: true, cooldownSeconds: 60 });
    expect(requestAccountRefreshMock).toHaveBeenCalledWith('Nika');
  });

  it('returns accepted=false when a refresh was already requested within the cooldown window', async () => {
    actingMemberMock.mockResolvedValue({ id: 'm1', name: 'Nika', kind: 'human', status: 'active' });
    requestAccountRefreshMock.mockResolvedValue({ requestedAt: '2026-12-29T08:15:00.000Z', accepted: false, cooldownSeconds: 42 });

    const res = await harnessService.refreshAccounts('user-1');
    expect(res).toEqual({ requestedAt: '2026-12-29T08:15:00.000Z', accepted: false, cooldownSeconds: 42 });
  });

  it('rejects non-steering viewers', async () => {
    actingMemberMock.mockResolvedValue({ id: 'm2', name: 'Bot', kind: 'agent', status: 'active' });
    await expect(harnessService.refreshAccounts('user-2')).rejects.toThrow();
    expect(requestAccountRefreshMock).not.toHaveBeenCalled();
  });
});
