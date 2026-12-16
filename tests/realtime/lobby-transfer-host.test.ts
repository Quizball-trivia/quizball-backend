/** Handing the host role over (lobby:transfer_host) through the real service, with the lobby store mocked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const lobbiesRepo = { getById: vi.fn(), transferHost: vi.fn(), listMembersWithUser: vi.fn(), setFootballGridOptions: vi.fn() };
const emitLobbyState = vi.fn();
const releaseLock = vi.fn();
const roomEmit = vi.fn();
const state = { acquired: true, allowed: true, usable: (_slug: string) => true };
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({ lobbiesRepo }));
vi.mock('../../src/realtime/services/lobby-lifecycle.helpers.js', () => ({
  acquireLobbyLockWithRetry: vi.fn(async () => (state.acquired ? { acquired: true, token: 't' } : { acquired: false })),
  resolveLobbyId: (socket: { data: { lobbyId?: string } }, override?: string) => override ?? socket.data.lobbyId ?? undefined,
}));
vi.mock('../../src/realtime/services/duel-rate-limit.service.js', () => ({ allowDuelOperation: vi.fn(async () => state.allowed) }));
vi.mock('../../src/realtime/locks.js', () => ({ releaseLock: (...a: unknown[]) => releaseLock(...a) }));
vi.mock('../../src/realtime/lobby-utils.js', () => ({
  emitLobbyStateSettled: (...a: unknown[]) => Promise.resolve(emitLobbyState(...a)).then(() => true, () => false),
}));
vi.mock('../../src/modules/auction/v2/auction2.pack-access.js', () => ({ usableAuctionPacks: vi.fn(async () => state.usable) }));

const { transferLobbyHost } = await import('../../src/realtime/services/lobby-host.service.js');

const HOST = '11111111-1111-4111-8111-111111111111';
const FRIEND = '22222222-2222-4222-8222-222222222222';
const io = { to: vi.fn(() => ({ emit: roomEmit })) } as never;
const socketOf = (userId = HOST) => ({ data: { user: { id: userId }, lobbyId: 'lobby-1' } }) as never;
const lobby = (extra: Record<string, unknown> = {}) => ({ id: 'lobby-1', mode: 'friendly', host_user_id: HOST, status: 'waiting', game_mode: 'room_game', room_options: null, ...extra });

describe('lobby:transfer_host', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(state, { acquired: true, allowed: true, usable: () => true });
    lobbiesRepo.getById.mockResolvedValue(lobby());
    lobbiesRepo.transferHost.mockResolvedValue('ok');
    lobbiesRepo.listMembersWithUser.mockResolvedValue([{ user_id: HOST, nickname: 'Ana', is_guest: false }, { user_id: FRIEND, nickname: 'Beto', is_guest: false }]);
    lobbiesRepo.setFootballGridOptions.mockResolvedValue(true);
  });

  it('hands the room over, answers at once, then tells the room who hosts now; releases the lock', async () => {
    let finishBroadcast = () => undefined as void;
    emitLobbyState.mockImplementationOnce(() => new Promise<void>((resolve) => { finishBroadcast = resolve; }));
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toEqual({ ok: true });
    expect(lobbiesRepo.transferHost).toHaveBeenCalledWith('lobby-1', HOST, FRIEND, expect.any(Function), undefined);
    expect(releaseLock).toHaveBeenCalledWith('lock:lobby:lobby-1', 't');
    expect(roomEmit).not.toHaveBeenCalled();
    lobbiesRepo.getById.mockResolvedValue(lobby({ host_user_id: FRIEND }));
    finishBroadcast();
    await vi.waitFor(() => expect(roomEmit).toHaveBeenCalledWith('lobby:host_changed', { lobbyId: 'lobby-1', fromUserId: HOST, toUserId: FRIEND, username: 'Beto' }));
    expect(emitLobbyState).toHaveBeenCalledWith(io, 'lobby-1', { operation: 'lobby:transfer_host' });
  });

  it('a lock release failure does not undo a committed transfer', async () => {
    releaseLock.mockRejectedValueOnce(new Error('Redis unavailable'));
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toEqual({ ok: true });
  });

  it('a hand-over delivered after the page stopped waiting is refused, nothing written', async () => {
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND, deadlineAt: Date.now() - 1 })).toMatchObject({ ok: false, code: 'EXPIRED' });
    expect(lobbiesRepo.transferHost).not.toHaveBeenCalled();
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND, deadlineAt: Date.now() + 5_000 })).toEqual({ ok: true });
  });

  it('a host change already superseded by another hand-over is not announced', async () => {
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toEqual({ ok: true });
    await vi.waitFor(() => expect(emitLobbyState).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(roomEmit).not.toHaveBeenCalledWith('lobby:host_changed', expect.anything());
  });

  it('only the host, only a waiting friend room, never to yourself; refusals change nothing', async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{}, FRIEND, 'NOT_HOST'],
      [{ status: 'active' }, HOST, 'LOBBY_NOT_WAITING'],
      [{ mode: 'ranked' }, HOST, 'NOT_FRIENDLY'],
    ];
    for (const [extra, caller, code] of cases) {
      lobbiesRepo.getById.mockResolvedValue(lobby(extra));
      expect(await transferLobbyHost(io, socketOf(caller), { toUserId: caller === HOST ? FRIEND : HOST })).toMatchObject({ ok: false, code });
    }
    expect(await transferLobbyHost(io, socketOf(), { toUserId: HOST })).toMatchObject({ ok: false, code: 'SAME_USER' });
    expect(lobbiesRepo.transferHost).not.toHaveBeenCalled();
    expect(emitLobbyState).not.toHaveBeenCalled();
  });

  it('reports what the database refused (gone, away, raced) and a busy room or too many changes', async () => {
    for (const [outcome, code] of [['not_member', 'NOT_MEMBER'], ['away', 'MEMBER_AWAY'], ['not_host', 'NOT_HOST'], ['not_waiting', 'LOBBY_NOT_WAITING']] as const) {
      lobbiesRepo.transferHost.mockResolvedValueOnce(outcome);
      expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toMatchObject({ ok: false, code });
    }
    expect(emitLobbyState).not.toHaveBeenCalled();
    state.acquired = false;
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toMatchObject({ ok: false, code: 'LOBBY_BUSY' });
    state.allowed = false;
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    expect(await transferLobbyHost(io, { data: { user: { id: HOST } } } as never, { toUserId: FRIEND })).toMatchObject({ ok: false, code: 'NOT_IN_LOBBY' });
  });

  it('Auction rooms: a pack the new host may not play is dropped in the same write, the rest of the table kept; a playable one stays', async () => {
    const table = { pack: 'georgians', budget: 500, clock: 10, managers: true };
    lobbiesRepo.getById.mockResolvedValue(lobby({ game_mode: 'auction', room_options: table }));
    state.usable = (slug) => slug === 'all-stars';
    await transferLobbyHost(io, socketOf(), { toUserId: FRIEND });
    const optionsFor = lobbiesRepo.transferHost.mock.calls[0]![3] as (mode: string, options: unknown) => unknown;
    expect(optionsFor('auction', table)).toEqual({ budget: 500, clock: 10, managers: true });
    expect(optionsFor('auction', { ...table, pack: 'all-stars' })).toBeUndefined();
    expect(optionsFor('room_game', table)).toBeUndefined();
    expect(lobbiesRepo.setFootballGridOptions).not.toHaveBeenCalled();

    vi.clearAllMocks();
    state.usable = () => true;
    await transferLobbyHost(io, socketOf(), { toUserId: FRIEND });
    expect((lobbiesRepo.transferHost.mock.calls[0]![3] as (mode: string, options: unknown) => unknown)('auction', table)).toBeUndefined();
  });

  it('a member who left before the write is refused without a write; a failed broadcast still reports the committed hand-over', async () => {
    lobbiesRepo.listMembersWithUser.mockResolvedValueOnce([{ user_id: HOST, nickname: 'Ana', is_guest: false }]);
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toMatchObject({ ok: false, code: 'NOT_MEMBER' });
    expect(lobbiesRepo.transferHost).not.toHaveBeenCalled();

    emitLobbyState.mockRejectedValueOnce(new Error('redis down'));
    expect(await transferLobbyHost(io, socketOf(), { toUserId: FRIEND })).toEqual({ ok: true });
    expect(releaseLock).toHaveBeenCalledWith('lock:lobby:lobby-1', 't');
  });
});
