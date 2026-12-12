import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

// A no-contest abandon (both players gone, progress undecidable) ends the match
// and cleans up; with ranked tickets removed it must never touch wallets.

const storeCallsMock = vi.fn();
const getByIdsMock = vi.fn();
const abandonMatchWithCompleteLockMock = vi.fn();
const releaseIfSettledMock = vi.fn();
const redisDelMock = vi.fn();
const cancelHalftimeMock = vi.fn();

vi.mock('../../src/modules/store/store.service.js', () => ({
  storeService: new Proxy({}, {
    get: (_target, prop) => (typeof prop === 'string' && prop !== 'then'
      ? (...args: unknown[]) => storeCallsMock(prop, ...args)
      : undefined),
  }),
}));
vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: { getByIds: (...a: unknown[]) => getByIdsMock(...a) },
}));
vi.mock('../../src/realtime/possession-match-flow.js', () => ({
  cancelPossessionHalftimeTimer: (...a: unknown[]) => cancelHalftimeMock(...a),
}));

vi.mock('../../src/modules/synthetic-bots/reservation.service.js', () => ({
  reservationService: { releaseIfSettled: (...a: unknown[]) => releaseIfSettledMock(...a) },
}));
vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => ({ isOpen: true, del: (...a: unknown[]) => redisDelMock(...a) }),
}));

vi.mock('../../src/realtime/services/match-terminal.service.js', () => ({
  abandonMatchWithCompleteLock: (...a: unknown[]) => abandonMatchWithCompleteLockMock(...a),
}));

function createIo() {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  return { io: { to } as unknown as QuizballServer, to, emit };
}

describe('abandonPossessionTerminalMatch — no-contest abandon', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    abandonMatchWithCompleteLockMock.mockResolvedValue({ abandoned: true });
    releaseIfSettledMock.mockResolvedValue(undefined);
    redisDelMock.mockResolvedValue(1);
  });

  it('abandons, cleans up and emits MATCH_ABANDONED for a ranked human-vs-human no-contest, without touching wallets', async () => {
    const { abandonPossessionTerminalMatch } = await import('../../src/realtime/services/match-disconnect.service.js');
    const { io, to, emit } = createIo();
    const match = { id: 'm1', mode: 'ranked', state_payload: { variant: 'ranked_sim' } } as never;
    const roster = [{ user_id: 'u1' }, { user_id: 'u2' }] as never;

    const ok = await abandonPossessionTerminalMatch(io, match, roster, 'disconnect_grace_expired');

    expect(ok).toBe(true);
    expect(abandonMatchWithCompleteLockMock).toHaveBeenCalledWith('m1');
    expect(cancelHalftimeMock).toHaveBeenCalledWith('m1');
    expect(releaseIfSettledMock).toHaveBeenCalledWith('m1', 'disconnect_terminal');
    expect(redisDelMock).toHaveBeenCalledWith(expect.arrayContaining(['ranked:ai:match:m1']));
    expect(to).toHaveBeenCalledWith('match:m1');
    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'MATCH_ABANDONED' }));
    expect(getByIdsMock).not.toHaveBeenCalled();
    expect(storeCallsMock).not.toHaveBeenCalled();
  });

  it('abandons a ranked match against an AI the same way, without touching wallets', async () => {
    const { abandonPossessionTerminalMatch } = await import('../../src/realtime/services/match-disconnect.service.js');
    const { io, emit } = createIo();
    const match = { id: 'm1', mode: 'ranked', state_payload: { variant: 'ranked_sim' } } as never;
    const roster = [{ user_id: 'u1' }, { user_id: 'ai-bot' }] as never;

    const ok = await abandonPossessionTerminalMatch(io, match, roster, 'reconnect_limit');

    expect(ok).toBe(true);
    expect(releaseIfSettledMock).toHaveBeenCalledWith('m1', 'disconnect_terminal');
    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'MATCH_ABANDONED' }));
    expect(storeCallsMock).not.toHaveBeenCalled();
  });

  it('settles a partner match abandon as both_dropped', async () => {
    const { abandonPossessionTerminalMatch } = await import('../../src/realtime/services/match-disconnect.service.js');
    const { io, emit } = createIo();
    const match = {
      id: 'm1',
      mode: 'ranked',
      partner_pool: 'freecroco',
      state_payload: { variant: 'ranked_sim' },
    } as never;
    const roster = [{ user_id: 'u1' }, { user_id: 'u2' }] as never;

    const ok = await abandonPossessionTerminalMatch(io, match, roster, 'disconnect_grace_expired');

    expect(ok).toBe(true);
    expect(abandonMatchWithCompleteLockMock).toHaveBeenCalledWith('m1', { kind: 'both_dropped' });
    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'MATCH_ABANDONED' }));
    expect(storeCallsMock).not.toHaveBeenCalled();
  });

  it('abandons a friendly match and emits MATCH_ABANDONED', async () => {
    const { abandonPossessionTerminalMatch } = await import('../../src/realtime/services/match-disconnect.service.js');
    const { io, emit } = createIo();
    const match = { id: 'm1', mode: 'friendly', state_payload: { variant: 'friendly_possession' } } as never;
    const roster = [{ user_id: 'u1' }, { user_id: 'u2' }] as never;

    const ok = await abandonPossessionTerminalMatch(io, match, roster, 'disconnect_grace_expired');

    expect(ok).toBe(true);
    expect(emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'MATCH_ABANDONED' }));
    expect(storeCallsMock).not.toHaveBeenCalled();
  });

  it('does nothing further when the abandon itself did not take (lock not acquired)', async () => {
    const { abandonPossessionTerminalMatch } = await import('../../src/realtime/services/match-disconnect.service.js');
    abandonMatchWithCompleteLockMock.mockResolvedValue({ abandoned: false });
    const { io, emit } = createIo();
    const match = { id: 'm1', mode: 'ranked', state_payload: { variant: 'ranked_sim' } } as never;
    const roster = [{ user_id: 'u1' }, { user_id: 'u2' }] as never;

    const ok = await abandonPossessionTerminalMatch(io, match, roster, 'reconnect_limit');

    expect(ok).toBe(false);
    expect(cancelHalftimeMock).not.toHaveBeenCalled();
    expect(releaseIfSettledMock).not.toHaveBeenCalled();
    expect(redisDelMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(storeCallsMock).not.toHaveBeenCalled();
  });
});
