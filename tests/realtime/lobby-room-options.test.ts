/** The host's room-game options (lobby:room_options) through the real service, with the lobby store mocked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const lobbiesRepo = { getById: vi.fn(), setRoomOptions: vi.fn(), setAllReady: vi.fn(), setFootballGridOptions: vi.fn(), listMembersWithUser: vi.fn() };
const packAccess = { usable: (_slug: string) => true, hostSeen: [] as Array<[string, boolean]> };
const emitLobbyState = vi.fn();
const releaseLock = vi.fn();
const lockState = { acquired: true };
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({ lobbiesRepo }));
vi.mock('../../src/realtime/services/lobby-lifecycle.helpers.js', () => ({
  acquireLobbyLockWithRetry: vi.fn(async () => (lockState.acquired ? { acquired: true, token: 't' } : { acquired: false })),
  resolveLobbyId: (socket: { data: { lobbyId?: string } }, override?: string) => override ?? socket.data.lobbyId ?? undefined,
}));
vi.mock('../../src/realtime/locks.js', () => ({ releaseLock: (...a: unknown[]) => releaseLock(...a) }));
vi.mock('../../src/modules/auction/v2/auction2.pack-access.js', () => ({
  usableAuctionPacks: vi.fn(async (hostUserId: string, isGuest: boolean) => {
    packAccess.hostSeen.push([hostUserId, isGuest]);
    return packAccess.usable;
  }),
}));
vi.mock('../../src/realtime/lobby-utils.js', () => ({ emitLobbyState: (...a: unknown[]) => emitLobbyState(...a) }));

const { setRoomOptions } = await import('../../src/realtime/services/lobby-room-options.service.js');
const { config } = await import('../../src/core/config.js');

const io = {} as never;
const socketOf = (userId = 'host') => {
  const emit = vi.fn();
  return { socket: { emit, data: { user: { id: userId }, lobbyId: 'lobby-1' } } as never, emit };
};
const lobby = (extra: Record<string, unknown> = {}) => ({ id: 'lobby-1', host_user_id: 'host', status: 'waiting', game_mode: 'room_game', room_game: 'shared_player', room_options: null, ...extra });
const errorCode = (emit: ReturnType<typeof vi.fn>) => emit.mock.calls.find(([event]) => event === 'error')?.[1]?.code;

describe('lobby:room_options', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lockState.acquired = true;
    lobbiesRepo.getById.mockResolvedValue(lobby());
    lobbiesRepo.setRoomOptions.mockResolvedValue(true);
  });

  it('stores what the game validated, un-readies everyone and tells the room', async () => {
    const { socket, emit } = socketOf();
    await setRoomOptions(io, socket, { options: { scope: 'ESP', difficulty: 'easy' } });
    expect(lobbiesRepo.setRoomOptions).toHaveBeenCalledWith('lobby-1', 'shared_player', { scope: 'ESP', difficulty: 'easy' });
    // Readiness is cleared by the same statement that stores the options (lobbies.repo setRoomOptions).
    expect(emitLobbyState).toHaveBeenCalledWith(io, 'lobby-1');
    expect(errorCode(emit)).toBeUndefined();
    expect(releaseLock).toHaveBeenCalledWith('lock:lobby:lobby-1', 't');
  });

  it('refuses options the game does not offer, and leaves the room as it was', async () => {
    for (const options of [{ scope: 'TR', difficulty: 'hard' }, { scope: 'MARS' }, { scope: 'ESP', extra: true }]) {
      const { socket, emit } = socketOf();
      await setRoomOptions(io, socket, { options });
      expect(errorCode(emit)).toBe('INVALID_SETTINGS');
    }
    expect(lobbiesRepo.setRoomOptions).not.toHaveBeenCalled();
    expect(lobbiesRepo.setAllReady).not.toHaveBeenCalled();
  });

  it('only the host, only while the room waits, only for a room game', async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{}, 'guest', 'NOT_HOST'], [{ status: 'active' }, 'host', 'LOBBY_NOT_WAITING'], [{ game_mode: 'auction', room_game: null }, 'host', 'INVALID_SETTINGS'],
    ];
    for (const [extra, userId, code] of cases) {
      lobbiesRepo.getById.mockResolvedValue(lobby(extra));
      const { socket, emit } = socketOf(userId);
      await setRoomOptions(io, socket, { options: { scope: 'ESP' } });
      expect(errorCode(emit)).toBe(code);
    }
    lobbiesRepo.getById.mockResolvedValue(null);
    const gone = socketOf();
    await setRoomOptions(io, gone.socket, { options: { scope: 'ESP' } });
    expect(errorCode(gone.emit)).toBe('LOBBY_NOT_FOUND');
    expect(lobbiesRepo.setRoomOptions).not.toHaveBeenCalled();
  });

  it('a room that started while the command waited is told so, and a busy lock is a retry', async () => {
    lobbiesRepo.setRoomOptions.mockResolvedValue(false);
    const raced = socketOf();
    await setRoomOptions(io, raced.socket, { options: { scope: 'ESP' } });
    expect(errorCode(raced.emit)).toBe('LOBBY_NOT_WAITING');
    expect(lobbiesRepo.setAllReady).not.toHaveBeenCalled();
    lockState.acquired = false;
    const busy = socketOf();
    await setRoomOptions(io, busy.socket, { options: { scope: 'ESP' } });
    expect(errorCode(busy.emit)).toBe('LOBBY_SETTINGS_LOCKED');
  });

  it('Auction rooms: the host may choose only a pack the host may play (free, or held); settings alone are fine', async () => {
    const v2Before = config.AUCTION_V2_ENABLED;
    config.AUCTION_V2_ENABLED = true;
    try {
      lobbiesRepo.getById.mockResolvedValue(lobby({ game_mode: 'auction', room_game: null }));
      lobbiesRepo.setFootballGridOptions.mockResolvedValue(true);
      lobbiesRepo.listMembersWithUser.mockResolvedValue([{ user_id: 'host', is_guest: true }]);
      packAccess.usable = (slug) => slug === 'all-stars';
      packAccess.hostSeen = [];

      const locked = socketOf();
      await setRoomOptions(io, locked.socket, { options: { pack: 'georgians' } });
      expect(errorCode(locked.emit)).toBe('AUCTION_PACK_LOCKED');
      expect(packAccess.hostSeen).toEqual([['host', true]]);
      expect(lobbiesRepo.setFootballGridOptions).not.toHaveBeenCalled();

      const free = socketOf();
      await setRoomOptions(io, free.socket, { options: { pack: 'all-stars', budget: 300 } });
      expect(errorCode(free.emit)).toBeUndefined();
      expect(lobbiesRepo.setFootballGridOptions).toHaveBeenCalledWith('lobby-1', { pack: 'all-stars', budget: 300 }, 'auction', { hostId: 'host' });

      const settingsOnly = socketOf();
      await setRoomOptions(io, settingsOnly.socket, { options: { clock: 10 } });
      expect(errorCode(settingsOnly.emit)).toBeUndefined();
    } finally {
      config.AUCTION_V2_ENABLED = v2Before;
      packAccess.usable = () => true;
    }
  });
});
