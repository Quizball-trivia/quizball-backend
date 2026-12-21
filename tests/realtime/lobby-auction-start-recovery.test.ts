import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const repo = vi.hoisted(() => ({
  listMembersWithUser: vi.fn(),
  getById: vi.fn(),
  claimWaitingRoomForStart: vi.fn(),
  setLobbyStatus: vi.fn(),
  setAllReady: vi.fn(),
}));
const start = vi.hoisted(() => ({ startAuction2MatchForHumans: vi.fn() }));
const store = vi.hoisted(() => ({ getActiveMatchIdForUser: vi.fn(), load: vi.fn() }));
const emitLobbyState = vi.hoisted(() => vi.fn());

vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({ lobbiesRepo: repo }));
vi.mock('../../src/realtime/services/auction2-realtime.service.js', () => start);
vi.mock('../../src/modules/auction/v2/auction2-state.store.js', () => ({ auction2StateStore: store }));
vi.mock('../../src/realtime/lobby-utils.js', () => ({ emitLobbyState }));
vi.mock('../../src/realtime/services/warmup-realtime.service.js', () => ({ warmupRealtimeService: { cleanupLobby: vi.fn() } }));
const legacyRoom = vi.hoisted(() => ({ on: false }));
const legacyStart = vi.hoisted(() => vi.fn());
vi.mock('../../src/realtime/services/auction-realtime.service.js', () => ({ startAuctionMatchForHumans: legacyStart }));
vi.mock('../../src/modules/auction/auction-match-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/auction/auction-match-state.js')>()),
  toPublicAuctionMatchState: () => ({}),
}));
vi.mock('../../src/realtime/services/auction-mode.js', () => ({
  isAuction2Enabled: () => true,
  anyLegacyAuctionClient: async () => legacyRoom.on,
  activeAuctionMatchIdForUser: vi.fn(async () => null),
  isUserInLiveAuctionMatchAnyMode: vi.fn(async () => false),
}));
vi.mock('../../src/modules/auction/v2/auction2.pack-access.js', () => ({ usableAuctionPacks: vi.fn(async () => () => true) }));

const { config } = await import('../../src/core/config.js');
const { startAuctionMatchFromLobby } = await import('../../src/realtime/services/lobby-auction-start.service.js');

/** Invented room. */
const MEMBERS = [
  { user_id: 'host', nickname: 'Host', is_ready: true, is_guest: false, avatar_customization: null },
  { user_id: 'guest', nickname: 'Guest', is_ready: true, is_guest: false, avatar_customization: null },
];
const io = { to: vi.fn(() => ({ emit: vi.fn() })) } as never;
const socket = () => ({ emit: vi.fn(), data: { user: { id: 'host' } } }) as never;

describe('Auction 2.0 start from a room: recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    legacyRoom.on = false;
    config.AUCTION_ENABLED = true;
    repo.listMembersWithUser.mockResolvedValue(MEMBERS);
    repo.getById.mockResolvedValue({ id: 'room', host_user_id: 'host', status: 'waiting' });
    repo.claimWaitingRoomForStart.mockResolvedValue(true);
  });

  it('the room changed before the claim: nothing is dealt', async () => {
    repo.claimWaitingRoomForStart.mockResolvedValue(false);
    const s = socket();
    await startAuctionMatchFromLobby(io, s, { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(start.startAuction2MatchForHumans).not.toHaveBeenCalled();
    expect((s as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_NOT_WAITING' }));
  });

  it('the deal fails before the table is saved: the room reopens and Ready is cleared', async () => {
    start.startAuction2MatchForHumans.mockRejectedValue(new Error('content unavailable'));
    store.getActiveMatchIdForUser.mockResolvedValue(null);
    await startAuctionMatchFromLobby(io, socket(), { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(start.startAuction2MatchForHumans).toHaveBeenCalledWith(io, expect.objectContaining({
      sourceLobbyId: 'room', friendly: expect.objectContaining({ lobbyLockToken: 'lease' }),
    }));
    expect(repo.setLobbyStatus).toHaveBeenCalledWith('room', 'waiting');
    expect(repo.setAllReady).toHaveBeenCalledWith('room', false);
  });

  it('does not reopen a potentially live game when Redis cannot confirm the save', async () => {
    start.startAuction2MatchForHumans.mockRejectedValue(new Error('lost connection after save'));
    store.getActiveMatchIdForUser.mockRejectedValueOnce(new Error('Redis unavailable'));
    await startAuctionMatchFromLobby(io, socket(), { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(repo.setLobbyStatus).not.toHaveBeenCalled();
    expect(repo.setAllReady).not.toHaveBeenCalled();
  });

  it('the deal fails after the table was saved (a timer): the room stays started', async () => {
    start.startAuction2MatchForHumans.mockRejectedValue(new Error('timer failed'));
    store.getActiveMatchIdForUser.mockResolvedValue('match-1');
    store.load.mockResolvedValue({ sourceLobbyId: 'room', phase: 'tactics' });
    await startAuctionMatchFromLobby(io, socket(), { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(repo.setLobbyStatus).not.toHaveBeenCalledWith('room', 'waiting');
    expect(repo.setAllReady).not.toHaveBeenCalled();
    expect(emitLobbyState).toHaveBeenCalledWith(io, 'room');
  });

  it('a member on the store app: the room plays the legacy auction that app can draw, at most three people', async () => {
    legacyRoom.on = true;
    legacyStart.mockResolvedValue({ matchId: 'legacy-1', version: 1, seats: [] });
    await startAuctionMatchFromLobby(io, socket(), { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(start.startAuction2MatchForHumans).not.toHaveBeenCalled();
    expect(legacyStart).toHaveBeenCalledWith(io, expect.objectContaining({ origin: 'lobby', sourceLobbyId: 'room' }));
    expect(repo.setLobbyStatus).toHaveBeenCalledWith('room', 'active');

    legacyStart.mockClear();
    repo.listMembersWithUser.mockResolvedValue([...MEMBERS, { ...MEMBERS[1], user_id: 'c' }, { ...MEMBERS[1], user_id: 'd' }]);
    const s = socket();
    await startAuctionMatchFromLobby(io, s, { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(legacyStart).not.toHaveBeenCalled();
    expect((s as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_NOT_READY' }));
  });

  it('Auction 2.0 needs two people: a host alone is told so', async () => {
    repo.listMembersWithUser.mockResolvedValue([MEMBERS[0]]);
    const s = socket();
    await startAuctionMatchFromLobby(io, s, { lobbyId: 'room', lobbyLockToken: 'lease', hostUserId: 'host', roomOptions: null });
    expect(start.startAuction2MatchForHumans).not.toHaveBeenCalled();
    expect((s as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenCalledWith('error', expect.objectContaining({ code: 'LOBBY_NOT_READY' }));
  });
});
