import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

const getActiveMatchForUserMock = vi.fn();
const liveRoomSeatMock = vi.fn(async (): Promise<unknown> => null);
const getRedisClientMock = vi.fn(() => null);
const getActiveMatchesForUsersMock = vi.fn();
const listOpenLobbiesForUserMock = vi.fn();
const listOpenLobbiesForUsersMock = vi.fn();
const listMatchPlayersMock = vi.fn();
const abandonMatchMock = vi.fn();
const finalizeMatchAsForfeitMock = vi.fn();
const completePossessionMatchFromProgressMock = vi.fn();
const resolveMatchPresenceMock = vi.fn();
const buildFinalResultsPayloadMock = vi.fn();
const emitFinalResultsMock = vi.fn();
const abandonMatchWithCompleteLockMock = vi.fn();
const getActiveMatchForLobbyMock = vi.fn();
const removeMemberMock = vi.fn();
const deleteLobbyMock = vi.fn();
const abortLobbyMock = vi.fn();
const countMembersMock = vi.fn();
const listMembersWithUserMock = vi.fn();
const resolveMatchReplayEvidenceMock = vi.fn();
const listLiveDuelsForLobbiesMock = vi.fn();

vi.mock('../../src/core/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: (...args: unknown[]) => getRedisClientMock(...args),
}));

// Ranked pre-match lobby teardown + reservation release goes through the locked
// abort primitive.
vi.mock('../../src/modules/synthetic-bots/reservation.service.js', () => ({
  reservationService: {
    abortLobby: (...args: unknown[]) => abortLobbyMock(...args),
    releaseIfSettled: vi.fn().mockResolvedValue(undefined),
    releaseByMatch: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: {
    listOpenLobbiesForUser: (...args: unknown[]) => listOpenLobbiesForUserMock(...args),
    listOpenLobbiesForUsers: (...args: unknown[]) => listOpenLobbiesForUsersMock(...args),
    getById: vi.fn(),
    removeMemberIfRoomStatus: vi.fn(async (id: string, user: string, _status: string, reason: string) => {
      await removeMemberMock(id, user, reason);
      return 'removed';
    }),
    countMembers: (...args: unknown[]) => countMembersMock(...args),
    deleteLobby: (...args: unknown[]) => deleteLobbyMock(...args),
    listMembersWithUser: (...args: unknown[]) => listMembersWithUserMock(...args),
    listLiveDuelsForLobbies: (...args: unknown[]) => listLiveDuelsForLobbiesMock(...args),
    setHostUser: vi.fn(),
  },
}));

vi.mock('../../src/modules/room/room.repo.js', () => ({
  roomRepo: { liveMatchForUser: (...args: unknown[]) => liveRoomSeatMock(...(args as [])) },
}));
vi.mock('../../src/modules/room/room.config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/room/room.config.js')>()),
  anyRoomGameEnabled: () => true,
}));
vi.mock('../../src/modules/lobbies/lobbies.service.js', () => ({
  lobbiesService: {
    buildLobbyState: vi.fn(),
  },
}));

vi.mock('../../src/modules/matches/matches.repo.js', () => ({
  matchesRepo: {
    getActiveMatchForUser: (...args: unknown[]) => getActiveMatchForUserMock(...args),
    getActiveMatchesForUsers: (...args: unknown[]) => getActiveMatchesForUsersMock(...args),
    abandonMatch: (...args: unknown[]) => abandonMatchMock(...args),
    getActiveMatchForLobby: (...args: unknown[]) => getActiveMatchForLobbyMock(...args),
  },
}));

vi.mock('../../src/modules/matches/match-players.repo.js', () => ({
  matchPlayersRepo: {
    listMatchPlayers: (...args: unknown[]) => listMatchPlayersMock(...args),
  },
}));

vi.mock('../../src/realtime/services/match-forfeit.service.js', () => ({
  finalizeMatchAsForfeit: (...args: unknown[]) => finalizeMatchAsForfeitMock(...args),
}));

vi.mock('../../src/realtime/possession-completion.js', () => ({
  completePossessionMatchFromProgress: (...args: unknown[]) => completePossessionMatchFromProgressMock(...args),
}));

vi.mock('../../src/realtime/services/match-presence.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/realtime/services/match-presence.service.js')>();
  return { ...actual, resolveMatchPresence: (...args: unknown[]) => resolveMatchPresenceMock(...args) };
});

vi.mock('../../src/realtime/services/match-final-results.service.js', () => ({
  buildFinalResultsPayload: (...args: unknown[]) => buildFinalResultsPayloadMock(...args),
  emitFinalResultsToMatchParticipants: (...args: unknown[]) => emitFinalResultsMock(...args),
}));

vi.mock('../../src/realtime/services/match-terminal.service.js', () => ({
  abandonMatchWithCompleteLock: (...args: unknown[]) => abandonMatchWithCompleteLockMock(...args),
}));

vi.mock('../../src/realtime/services/match-entry.service.js', () => ({
  resolveMatchReplayEvidence: (...args: unknown[]) => resolveMatchReplayEvidenceMock(...args),
}));

// Build the playerStates the real resolver returns so the AI-forfeit guard
// (canForfeitToPresentPlayers) sees production-shaped data. aiUserIds marks bots.
function presenceFor(
  present: Array<{ user_id: string }>,
  absent: Array<{ user_id: string }>,
  aiUserIds: string[] = []
) {
  const ai = new Set(aiUserIds);
  return {
    playerStates: [
      ...present.map((p) => ({
        player: p, userId: p.user_id, present: true, absent: false,
        reasons: ai.has(p.user_id) ? ['ai'] : ['room_socket'],
      })),
      ...absent.map((p) => ({
        player: p, userId: p.user_id, present: false, absent: true, reasons: ['disconnect_key'],
      })),
    ],
    presentPlayers: present,
    absentPlayers: absent,
    roomSocketUserIds: present.filter((p) => !ai.has(p.user_id)).map((p) => p.user_id),
    presenceKeyUserIds: [],
    disconnectKeyUserIds: absent.map((p) => p.user_id),
    exitPendingUserIds: [],
    matchSocketCount: present.length,
  };
}

describe('user-session-guard.service', () => {
  beforeEach(() => {
    getRedisClientMock.mockReturnValue(null);
    vi.clearAllMocks();
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    listOpenLobbiesForUsersMock.mockResolvedValue(new Map());
    getActiveMatchesForUsersMock.mockResolvedValue(new Map());
    listMatchPlayersMock.mockResolvedValue([
      { user_id: 'u1' },
      { user_id: 'u2' },
    ]);
    abandonMatchMock.mockResolvedValue(false);
    getActiveMatchForLobbyMock.mockResolvedValue(null);
    removeMemberMock.mockResolvedValue(undefined);
    deleteLobbyMock.mockResolvedValue(undefined);
    abortLobbyMock.mockResolvedValue({ aborted: true, botReleased: null, lobbyDeleted: true, removedMemberIds: [] });
    countMembersMock.mockResolvedValue(0);
    listMembersWithUserMock.mockResolvedValue([
      { user_id: 'u1', is_ai: false },
      { user_id: 'u2', is_ai: false },
    ]);
    resolveMatchReplayEvidenceMock.mockResolvedValue({
      isParticipant: true,
      hasEnteredMarker: false,
      hasRecordedActivity: false,
      allowed: false,
    });
    finalizeMatchAsForfeitMock.mockResolvedValue({
      matchId: 'm1',
      winnerId: 'u2',
      resultVersion: 123,
      completed: true,
    });
    completePossessionMatchFromProgressMock.mockResolvedValue({
      matchId: 'm1',
      winnerId: null,
      resultVersion: 123,
      completed: false,
      reason: 'undecidable',
    });
    resolveMatchPresenceMock.mockResolvedValue(presenceFor([], []));
    buildFinalResultsPayloadMock.mockResolvedValue({ matchId: 'm1', resultVersion: 123 });
    emitFinalResultsMock.mockResolvedValue(undefined);
    abandonMatchWithCompleteLockMock.mockResolvedValue({ abandoned: true });
  });

  it('resolves multiple session states with one batched match query and one batched lobby query', async () => {
    getActiveMatchesForUsersMock.mockResolvedValue(new Map([['u2', {
      id: 'match-u2',
      mode: 'ranked',
      status: 'active',
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      lobby_id: 'active-lobby-u2',
      state_payload: { variant: 'ranked_sim' },
    }]]));
    listOpenLobbiesForUsersMock.mockResolvedValue(new Map([
      ['u1', [{ id: 'waiting-u1', status: 'waiting', joined_at: new Date().toISOString() }]],
      ['u2', []],
    ]));

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshots = await userSessionGuardService.resolveStates(['u1', 'u2', 'u1']);

    expect(getActiveMatchesForUsersMock).toHaveBeenCalledOnce();
    expect(getActiveMatchesForUsersMock).toHaveBeenCalledWith(['u1', 'u2']);
    expect(listOpenLobbiesForUsersMock).toHaveBeenCalledOnce();
    expect(listOpenLobbiesForUsersMock).toHaveBeenCalledWith(['u1', 'u2']);
    expect(getActiveMatchForUserMock).not.toHaveBeenCalled();
    expect(listOpenLobbiesForUserMock).not.toHaveBeenCalled();
    expect(snapshots.get('u1')).toMatchObject({
      state: 'IN_WAITING_LOBBY',
      waitingLobbyId: 'waiting-u1',
    });
    expect(snapshots.get('u2')).toMatchObject({
      state: 'IN_ACTIVE_MATCH',
      activeMatchId: 'match-u2',
    });
  });

  it('completes stale ranked orphan matches from progress before any forfeit', async () => {
    const staleStartedAt = new Date(Date.now() - 16 * 60_000).toISOString();
    getActiveMatchForUserMock
      .mockResolvedValueOnce({
        id: 'm1',
        mode: 'ranked',
        status: 'active',
        started_at: staleStartedAt,
        updated_at: staleStartedAt,
        lobby_id: 'l1',
        state_payload: { variant: 'ranked_sim', phase: 'NORMAL_PLAY' },
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValue(null);
    completePossessionMatchFromProgressMock.mockResolvedValue({
      matchId: 'm1',
      winnerId: 'u1',
      resultVersion: 123,
      completed: true,
      decisionBasis: 'goals',
    });

    const io = {
      in: vi.fn(() => ({
        fetchSockets: vi.fn(async () => []),
      })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(io, 'u1');

    expect(completePossessionMatchFromProgressMock).toHaveBeenCalledWith(io, 'm1', 'session_guard_orphan');
    expect(finalizeMatchAsForfeitMock).not.toHaveBeenCalled();
    expect(abandonMatchMock).not.toHaveBeenCalled();
    expect(abandonMatchWithCompleteLockMock).not.toHaveBeenCalled();
    expect(snapshot.state).toBe('IDLE');
  });

  it('forfeits the absent opponent, not the connecting user, when progress is undecidable', async () => {
    const staleStartedAt = new Date(Date.now() - 16 * 60_000).toISOString();
    getActiveMatchForUserMock
      .mockResolvedValueOnce({
        id: 'm1',
        mode: 'ranked',
        status: 'active',
        started_at: staleStartedAt,
        updated_at: staleStartedAt,
        lobby_id: 'l1',
        state_payload: { variant: 'ranked_sim', phase: 'NORMAL_PLAY' },
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValue(null);
    resolveMatchPresenceMock.mockResolvedValue(
      presenceFor([{ user_id: 'u1' }], [{ user_id: 'u2' }])
    );

    const io = {
      in: vi.fn(() => ({
        fetchSockets: vi.fn(async () => []),
      })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(io, 'u1');

    expect(resolveMatchPresenceMock).toHaveBeenCalledWith(
      io,
      'm1',
      expect.any(Array),
      expect.objectContaining({ connectingUserId: 'u1', staleCleanup: true })
    );
    expect(finalizeMatchAsForfeitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        matchId: 'm1',
        forfeitingUserId: 'u2',
        activeMatch: expect.objectContaining({ id: 'm1', mode: 'ranked' }),
      })
    );
    expect(finalizeMatchAsForfeitMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ forfeitingUserId: 'u1' })
    );
    expect(abandonMatchMock).not.toHaveBeenCalled();
    expect(abandonMatchWithCompleteLockMock).not.toHaveBeenCalled();
    expect(snapshot.state).toBe('IDLE');
  });

  it('does not forfeit an active ranked match while the user is reconnecting', async () => {
    const staleStartedAt = new Date(Date.now() - 91_000).toISOString();
    getActiveMatchForUserMock.mockResolvedValue({
      id: 'm1',
      mode: 'ranked',
      status: 'active',
      started_at: staleStartedAt,
      lobby_id: 'l1',
    });

    const reconnectingSocket = { data: { user: { id: 'u1' } } };
    const io = {
      in: vi.fn((room: string) => ({
        fetchSockets: vi.fn(async () => (room === 'user:u1' ? [reconnectingSocket] : [])),
      })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(io, 'u1');

    expect(finalizeMatchAsForfeitMock).not.toHaveBeenCalled();
    expect(abandonMatchMock).not.toHaveBeenCalled();
    expect(snapshot.state).toBe('IN_ACTIVE_MATCH');
    expect(snapshot.activeMatchId).toBe('m1');
  });

  it('a reconnect that ends an Auction search over a running match says so to the tab that shows it', async () => {
    getActiveMatchForUserMock.mockResolvedValue({ id: 'board-2', status: 'active', started_at: new Date().toISOString(), updated_at: new Date().toISOString(), lobby_id: null });
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    const map = new Map([['u1', 'search-9']]);
    getRedisClientMock.mockReturnValue({
      isOpen: true, get: vi.fn(async () => null), exists: vi.fn(async () => 0),
      hGet: vi.fn(async (key: string, field: string) => (key === 'auction:mm:user' ? map.get(field) ?? null : null)),
      eval: vi.fn(async (_script: string, input: { keys: string[] }) => { if (input.keys[1] === 'auction:mm:user') map.clear(); return 1; }),
    } as never);
    const said: unknown[][] = [];
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => [{ data: { user: { id: 'u1' } } }]) })),
      to: vi.fn((room: string) => ({ emit: (event: string, payload: { code?: string; reason?: string }) => { said.push([room, event, payload.code ?? payload.reason]); } })),
    } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    await userSessionGuardService.prepareForConnect(io, 'u1');
    expect(map.size).toBe(0);
    // The last one is all that pages from before the shared refusal act on; a cancelled search alone draws nothing there.
    expect(said).toEqual([['user:u1', 'auction:search_cancelled', 'cancelled'], ['user:u1', 'session:blocked', 'ACTIVE_MATCH'], ['user:u1', 'auction:error', 'auction_search_blocked']]);
    said.length = 0;
    await userSessionGuardService.prepareForConnect(io, 'u1');
    expect(said).toEqual([]);
  });

  it('preserves active draft lobbies on reconnect before a match row exists', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([
      {
        id: 'draft-lobby',
        mode: 'ranked',
        status: 'active',
        host_user_id: 'u1',
        joined_at: new Date().toISOString(),
      },
    ]);

    const io = {
      in: vi.fn(() => ({
        fetchSockets: vi.fn(async () => []),
      })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(io, 'u1');

    expect(getActiveMatchForLobbyMock).not.toHaveBeenCalled();
    expect(snapshot.state).toBe('IN_WAITING_LOBBY');
    expect(snapshot.waitingLobbyId).toBe('draft-lobby');
  });

  it.each([false, true])('heals a stranded active friendly auction before queue join (socket still attached: %s)', async (attached) => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const openLobbies = [{
      id: 'stranded-auction',
      mode: 'friendly' as const,
      game_mode: 'auction' as const,
      status: 'active' as const,
      host_user_id: 'u1',
      updated_at: new Date(Date.now() - 3 * 60_000).toISOString(),
      joined_at: new Date(Date.now() - 3 * 60_000).toISOString(),
    }];
    listOpenLobbiesForUserMock.mockImplementation(async () => [...openLobbies]);
    removeMemberMock.mockImplementation(async () => {
      openLobbies.splice(0, openLobbies.length);
    });
    getRedisClientMock.mockReturnValue({
      isOpen: true,
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
      hGet: vi.fn().mockResolvedValue(null),
      get: vi.fn().mockResolvedValue(null),
      exists: vi.fn().mockResolvedValue(0),
    });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => attached ? [{ data: { lobbyId: 'stranded-auction', user: { id: 'u2' } } }] : []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'u1');

    expect(result).toMatchObject({ ok: true, snapshot: { state: 'IDLE' } });
    expect(removeMemberMock).toHaveBeenCalledWith('stranded-auction', 'u1', expect.stringMatching(/^session_guard:/));
    expect(deleteLobbyMock).toHaveBeenCalledWith('stranded-auction', expect.stringMatching(/^session_guard:/));
  });

  it.each([
    ['the exact 2-minute Auction boundary', 'boundary'],
  ])('keeps an active lobby live at %s', async (_caseName, updatedAt) => {
    const nowMs = Date.parse('2026-08-28T12:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([{
      id: 'conservative-lobby',
      mode: 'friendly',
      game_mode: 'auction',
      status: 'active',
      host_user_id: 'u1',
      updated_at: updatedAt === 'boundary'
        ? new Date(nowMs - 2 * 60_000).toISOString()
        : updatedAt,
      joined_at: new Date(nowMs - 31 * 60_000).toISOString(),
    }]);
    getRedisClientMock.mockReturnValue({
      isOpen: true,
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
      hGet: vi.fn().mockResolvedValue(null),
      get: vi.fn().mockResolvedValue(null),
      exists: vi.fn().mockResolvedValue(0),
    });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'u1');

    expect(result).toMatchObject({
      ok: false,
      reason: 'ACTIVE_MATCH',
      snapshot: { waitingLobbyId: 'conservative-lobby', primaryLobbyStatus: 'active' },
    });
    expect(removeMemberMock).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it('preserves a lobby membership created while queue-join liveness is probed', async () => {
    const cleanupStartedAtMs = Date.parse('2026-08-28T12:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(cleanupStartedAtMs);
    const staleLobby = {
      id: 'stale-auction',
      mode: 'friendly',
      game_mode: 'auction',
      status: 'active',
      host_user_id: 'u1',
      updated_at: new Date(cleanupStartedAtMs - 31 * 60_000).toISOString(),
      joined_at: new Date(cleanupStartedAtMs - 31 * 60_000).toISOString(),
    };
    const freshLobby = {
      id: 'fresh-lobby',
      mode: 'friendly',
      game_mode: 'friendly_possession',
      status: 'waiting',
      host_user_id: 'other-user',
      updated_at: new Date(cleanupStartedAtMs + 1).toISOString(),
      joined_at: new Date(cleanupStartedAtMs + 1).toISOString(),
    };
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock
      .mockResolvedValueOnce([staleLobby])
      .mockResolvedValueOnce([staleLobby, freshLobby])
      .mockResolvedValueOnce([freshLobby])
      .mockResolvedValueOnce([freshLobby])
      .mockResolvedValueOnce([freshLobby]);
    getRedisClientMock.mockReturnValue({
      isOpen: true,
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
      hGet: vi.fn().mockResolvedValue(null),
      get: vi.fn().mockResolvedValue(null),
      exists: vi.fn().mockResolvedValue(0),
    });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'u1');

    expect(removeMemberMock).toHaveBeenCalledWith('stale-auction', 'u1', expect.stringMatching(/^session_guard:/));
    expect(removeMemberMock).not.toHaveBeenCalledWith('fresh-lobby', 'u1', expect.stringMatching(/^session_guard:/));
    expect(result).toMatchObject({ ok: false, snapshot: { waitingLobbyId: 'fresh-lobby' } });
    nowSpy.mockRestore();
  });

  it('a start that waited keeps the room its player joined during the wait', async () => {
    // As the database driver hands it over: a Date, whose milliseconds count (the press and the join share a second).
    const joinedAt = Math.floor(Date.now() / 1_000) * 1_000 - 1_150;
    listOpenLobbiesForUserMock.mockResolvedValue([{
      id: 'friends-room', mode: 'friendly', game_mode: 'football_grid', status: 'waiting', host_user_id: 'friend',
      updated_at: new Date(joinedAt).toISOString(), joined_at: new Date(joinedAt),
    }]);
    getActiveMatchForUserMock.mockResolvedValue(null);
    const io = { in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })), to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');

    const kept = await userSessionGuardService.prepareForQueueJoin(io, 'u1', 'auction', { pressedAtMs: joinedAt - 750 });
    expect(kept).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH', snapshot: { waitingLobbyId: 'friends-room' } });
    expect(removeMemberMock).not.toHaveBeenCalled();
    // One he was in when he pressed is given up, as before.
    await userSessionGuardService.prepareForQueueJoin(io, 'u1', 'auction', { pressedAtMs: joinedAt + 500 });
    expect(removeMemberMock).toHaveBeenCalledWith('friends-room', 'u1', expect.stringMatching(/^session_guard:/));
  });

  it('heals a stranded lobby whose member is auctioning from a different lobby', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const openLobbies = [{
      id: 'stranded-cross-lobby',
      mode: 'friendly' as const,
      game_mode: 'auction' as const,
      status: 'active' as const,
      host_user_id: 'u1',
      updated_at: new Date(Date.now() - 31 * 60_000).toISOString(),
      joined_at: new Date(Date.now() - 31 * 60_000).toISOString(),
    }];
    listOpenLobbiesForUserMock.mockImplementation(async () => [...openLobbies]);
    removeMemberMock.mockImplementation(async () => {
      openLobbies.splice(0, openLobbies.length);
    });
    getRedisClientMock.mockReturnValue({
      isOpen: true,
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
      hGet: vi.fn().mockResolvedValue(null),
      exists: vi.fn().mockResolvedValue(0),
      get: vi.fn(async (key: string) => {
        if (key === 'auction:user:u2:match') return 'auction-match';
        if (key === 'auction:match:auction-match') {
          return JSON.stringify({
            matchId: 'auction-match',
            origin: 'lobby',
            sourceLobbyId: 'a-different-lobby',
            phase: 'bidding',
            seats: [
              { userId: 'u3', isBot: false, forfeited: false },
              { userId: 'u2', isBot: false, forfeited: false },
            ],
          });
        }
        return null;
      }),
    });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'u1');

    expect(result).toMatchObject({ ok: true, snapshot: { state: 'IDLE' } });
    expect(removeMemberMock).toHaveBeenCalledWith('stranded-cross-lobby', 'u1', expect.stringMatching(/^session_guard:/));
  });

  it('keeps the seat when a slow Auction is saved as cleanup acquires the room lock', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const old = new Date(Date.now() - 180_000).toISOString();
    listOpenLobbiesForUserMock.mockResolvedValue([{ id: 'late', mode: 'friendly', status: 'active', game_mode: 'auction',
      host_user_id: 'u1', updated_at: old, joined_at: old }]);
    let saved = false;
    getRedisClientMock.mockReturnValue({
      isOpen: true, hGet: vi.fn().mockResolvedValue(null), eval: vi.fn().mockResolvedValue(1), exists: vi.fn().mockResolvedValue(0),
      set: async (key: string) => { if (key === 'lock:lobby:late') saved = true; return 'OK'; },
      get: async (key: string) => {
        if (saved && key === 'auction2:user:u1:match') return 'late-table';
        if (saved && key === 'auction2:match:late-table') return JSON.stringify({
          origin: 'lobby', sourceLobbyId: 'late', phase: 'bidding', seats: [{ userId: 'u1' }],
        });
        return null;
      },
    });
    const io = { in: () => ({ fetchSockets: async () => [] }) } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'u1');
    expect(saved).toBe(true);
    expect(removeMemberMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
  });

  it.each(['legacy', 'v2', 'v2 unavailable'])('keeps an active lobby when its own auction is live or unreadable (%s)', async (mode) => {
    const prefix = mode === 'legacy' ? 'auction' : 'auction2';
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([{
      id: 'own-lobby',
      mode: 'friendly',
      game_mode: 'auction',
      status: 'active',
      host_user_id: 'u1',
      updated_at: new Date(Date.now() - 31 * 60_000).toISOString(),
      joined_at: new Date(Date.now() - 31 * 60_000).toISOString(),
    }]);
    getRedisClientMock.mockReturnValue({
      isOpen: true,
      hGet: vi.fn().mockResolvedValue(null),
      exists: vi.fn().mockResolvedValue(0),
      get: vi.fn(async (key: string) => {
        if (key === prefix + ':user:u1:match') return 'auction-match';
        if (key === prefix + ':match:auction-match') {
          if (mode === 'v2 unavailable') throw new Error('temporary Redis failure');
          return JSON.stringify({
            matchId: 'auction-match',
            origin: 'lobby',
            sourceLobbyId: 'own-lobby',
            phase: 'bidding',
            seats: [
              { userId: 'u1', isBot: false, forfeited: false },
              { userId: 'u2', isBot: false, forfeited: false },
            ],
          });
        }
        return null;
      }),
    });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'u1');

    expect(result).toMatchObject({ ok: false, reason: mode === 'v2 unavailable' ? 'QUEUE_UNAVAILABLE' : 'ACTIVE_MATCH' });
    expect(removeMemberMock).not.toHaveBeenCalled();
  });

  it('review 2026-10-06 B4: a player holding a live room seat cannot join a queue, even with no room membership left', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    liveRoomSeatMock.mockResolvedValueOnce({ id: 'room-match', game: 'aproximado', lobby_id: 'room-lobby' });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'seated-user', 'auction');
    expect(result).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
  });

  describe('a live Auction, which only Redis knows', () => {
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;
    /** One Auction table with the player on it, under the keys the real stores use. */
    async function auctionTable(over: { phase?: string; seat?: Record<string, unknown>; sourceLobbyId?: string } = {}) {
      const { auction2UserMatchKey, auction2MatchStateKey } = await import('../../src/modules/auction/v2/auction2-state.store.js');
      const values = new Map<string, string>([
        [auction2UserMatchKey('bidder'), 'table-1'],
        [auction2MatchStateKey('table-1'), JSON.stringify({
          matchId: 'table-1', phase: over.phase ?? 'lot', origin: over.sourceLobbyId ? 'lobby' : 'queue', ...(over.sourceLobbyId ? { sourceLobbyId: over.sourceLobbyId } : {}),
          seats: [{ seatId: 's1', userId: 'bidder', isBot: false, forfeited: false, ...over.seat }, { seatId: 's2', isBot: true }],
        })],
      ]);
      getRedisClientMock.mockReturnValue({
        isOpen: true, hGet: vi.fn(async () => null), exists: vi.fn(async () => 0), eval: vi.fn(async () => 1), set: vi.fn(async () => 'OK'),
        get: vi.fn(async (key: string) => values.get(key) ?? null),
      } as never);
      getActiveMatchForUserMock.mockResolvedValue(null);
      const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
      return userSessionGuardService;
    }

    it.each(['grid', 'zone', 'room', 'ranked'] as const)('keeps its player out of the %s queue', async (queue) => {
      const guard = await auctionTable();
      expect(await guard.prepareForQueueJoin(io, 'bidder', queue)).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
    });

    it('and out of friend rooms, except the one it is played from', async () => {
      const guard = await auctionTable({ sourceLobbyId: 'our-room' });
      expect(await guard.prepareForLobbyEntry(io, 'bidder', { keepWaitingLobbyId: 'other-room' })).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
      expect(await guard.prepareForLobbyEntry(io, 'bidder')).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
      expect(await guard.prepareForLobbyEntry(io, 'bidder', { keepWaitingLobbyId: 'our-room' })).toMatchObject({ ok: true });
    });

    it('a check that could not be made refuses for now, rather than let a second game start', async () => {
      const guard = await auctionTable();
      const redis = getRedisClientMock() as unknown as { get: ReturnType<typeof vi.fn> };
      redis.get.mockRejectedValue(new Error('timeout'));
      expect(await guard.prepareForQueueJoin(io, 'bidder', 'grid')).toMatchObject({ ok: false, reason: 'QUEUE_UNAVAILABLE' });
      expect(await guard.prepareForLobbyEntry(io, 'bidder')).toMatchObject({ ok: false, reason: 'QUEUE_UNAVAILABLE' });
    });

    it('a match of the player being set up is not another game: the refusal says so', async () => {
      const guard = await auctionTable({ phase: 'finished' });
      const redis = getRedisClientMock() as unknown as { exists: ReturnType<typeof vi.fn> };
      redis.exists.mockResolvedValue(1);
      expect(await guard.prepareForQueueJoin(io, 'bidder', 'auction')).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH', matchStarting: true });
    });

    it('the Auction search itself is not refused: it puts the player back at the table', async () => {
      const guard = await auctionTable();
      expect(await guard.prepareForQueueJoin(io, 'bidder', 'auction')).toMatchObject({ ok: true });
    });

    it.each([
      ['finished', { phase: 'finished' }],
      ['given up', { seat: { forfeited: true } }],
      // Leaving the replay costs nothing, and its X tells the server nothing.
      ['down to its replay', { phase: 'tournament' }],
    ])('a table already %s stops nobody', async (_name, over) => {
      const guard = await auctionTable(over);
      expect(await guard.prepareForQueueJoin(io, 'bidder', 'grid')).toMatchObject({ ok: true });
      expect(await guard.prepareForLobbyEntry(io, 'bidder')).toMatchObject({ ok: true });
    });
  });

  it.each([
    ['auction', 'auction:mm:user', [['auction:search_cancelled', undefined], ['auction:error', 'lobby']]],
    ['Tic Tac Toe', 'football_grid:mm:user', [['grid:search_state', undefined], ['grid:error', undefined]]],
    ['Kick Off', 'zone_match:mm:user', [['zone:search_state', undefined]]],
    ['room game', 'room_queue:mm:user', [['room:search_state', undefined]]],
  ])('joining a room ends the %s search in every tab, so none of them starts it again', async (_game, map, told) => {
    const search = new Map([['searcher', 'search-1']]);
    const set = vi.fn(async (_key: string) => 'OK');
    getRedisClientMock.mockReturnValue({
      isOpen: true, get: vi.fn(async () => null), exists: vi.fn(async (key: string) => (key === 'zone_match:mm:search:search-1' ? 1 : 0)), set,
      hGet: vi.fn(async (key: string, field: string) => (key === map ? search.get(field) ?? null : null)),
      hGetAll: vi.fn(async () => ({ status: 'queued', userId: 'searcher' })),
      eval: vi.fn(async (_script: string, input: { keys: string[] }) => { if (input.keys[1] === map) search.clear(); return 1; }),
      hDel: vi.fn(async (key: string) => { if (key === map) search.clear(); return 1; }),
    } as never);
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    const emit = vi.fn();
    const to = vi.fn(() => ({ emit }));
    const io = { in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })), to } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const { onlineQueueRepo } = await import('../../src/modules/online/online-queue.repo.js');
    const spies = [vi.spyOn(onlineQueueRepo, 'isOpen').mockResolvedValue(true), vi.spyOn(onlineQueueRepo, 'cancel').mockResolvedValue(1)];
    expect(await userSessionGuardService.prepareForLobbyEntry(io, 'searcher')).toMatchObject({ ok: true });
    spies.forEach((spy) => spy.mockRestore());
    expect(to).toHaveBeenCalledWith('user:searcher');
    expect(emit.mock.calls.map(([event, payload]) => [event, payload.meta?.reason])).toEqual(told);
    expect(emit.mock.calls[0][1].searchId).toBe('search-1');
    // Remembered for a tab that is offline now: these two pages ask to resume their search by its id.
    expect(set.mock.calls.some(([key]) => key === 'search:cancelled:search-1')).toBe(/mm:user/.test(map) && /auction|football_grid/.test(map));
  });

  it.each([[1, 'zone'], [0, null]] as const)('a Kickoff queue entry counts only while its search exists (%i): a crash must not leave a player "in a queue"', async (exists, queueKind) => {
    const map = new Map([['player', 'search-1']]);
    getRedisClientMock.mockReturnValue({
      isOpen: true, get: vi.fn(async () => null), set: vi.fn(async () => 'OK'),
      exists: vi.fn(async (key: string) => (key === 'zone_match:mm:search:search-1' ? exists : 0)),
      hGet: vi.fn(async (key: string, field: string) => (key === 'zone_match:mm:user' ? map.get(field) ?? null : null)),
      eval: vi.fn(async (_script: string, input: { keys: string[] }) => { if (input.keys[0] === 'zone_match:mm:user') map.clear(); return 1; }),
    } as never);
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.resolveState('player');
    expect(snapshot.queueSearchId).toBe(queueKind ? 'search-1' : null);
    expect(map.size).toBe(exists);
  });

  it('cancels every stale queue before admitting a new queue search', async () => {
    const queueMaps = new Map<string, Map<string, string>>([
      ['ranked:mm:user', new Map([['multi-user', 'ranked-search']])],
      ['auction:mm:user', new Map([['multi-user', 'auction-search']])],
      ['football_grid:mm:user', new Map([['multi-user', 'grid-search']])],
    ]);
    const redis = {
      isOpen: true,
      hGet: vi.fn(async (key: string, field: string) => queueMaps.get(key)?.get(field) ?? null),
      exists: vi.fn(async () => 0),
      get: vi.fn(async () => null),
      eval: vi.fn(async (script: string, input: { keys: string[]; arguments: string[] }) => {
        if (script.includes('local expectedSearchId')) {
          const userMap = queueMaps.get(input.keys[1]);
          if (userMap?.get(input.arguments[0]) === input.arguments[1]) {
            userMap.delete(input.arguments[0]);
          }
        } else {
          queueMaps.get(input.keys[2])?.delete(input.arguments[1]);
        }
        return 1;
      }),
    };
    getRedisClientMock.mockReturnValue(redis);
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'multi-user', 'grid');

    expect(result).toMatchObject({ ok: true, snapshot: { state: 'IDLE', queueSearchId: null } });
    expect([...queueMaps.values()].every((map) => !map.has('multi-user'))).toBe(true);
  });

  it('preserves a replacement queue mapping that races stale cleanup', async () => {
    const queueMaps = new Map<string, Map<string, string>>([
      ['ranked:mm:user', new Map([['multi-user', 'ranked-search']])],
      ['auction:mm:user', new Map([['multi-user', 'auction-search-old']])],
      ['football_grid:mm:user', new Map()],
    ]);
    let auctionReads = 0;
    const redis = {
      isOpen: true,
      hGet: vi.fn(async (key: string, field: string) => {
        const current = queueMaps.get(key)?.get(field) ?? null;
        if (key === 'auction:mm:user') {
          auctionReads += 1;
          if (auctionReads === 2) {
            queueMaps.get(key)?.set(field, 'auction-search-new');
          }
        }
        return current;
      }),
      exists: vi.fn(async () => 0),
      eval: vi.fn(async (script: string, input: { keys: string[]; arguments: string[] }) => {
        if (script.includes('local expectedSearchId')) {
          const userMap = queueMaps.get(input.keys[1]);
          if (userMap?.get(input.arguments[0]) === input.arguments[1]) {
            userMap.delete(input.arguments[0]);
          }
        } else {
          queueMaps.get(input.keys[2])?.delete(input.arguments[1]);
        }
        return 1;
      }),
    };
    getRedisClientMock.mockReturnValue(redis);
    getActiveMatchForUserMock.mockResolvedValue(null);
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForQueueJoin(io, 'multi-user', 'grid');

    expect(queueMaps.get('auction:mm:user')?.get('multi-user')).toBe('auction-search-new');
    expect(result).toMatchObject({
      ok: false,
      reason: 'QUEUE_UNAVAILABLE',
      snapshot: { queueSearchId: 'auction-search-new' },
    });
  });

  it('preserves a lobby membership created during lobby-entry cleanup', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const oldLobby = {
      id: 'old-lobby',
      mode: 'friendly',
      status: 'waiting',
      host_user_id: 'other-host',
      joined_at: new Date(Date.now() - 10_000).toISOString(),
    };
    const lateJoinedLobby = {
      id: 'fresh-lobby',
      mode: 'friendly',
      status: 'waiting',
      host_user_id: 'fresh-host',
      joined_at: new Date(Date.now() + 10_000).toISOString(),
    };
    listOpenLobbiesForUserMock
      .mockResolvedValueOnce([oldLobby])
      .mockResolvedValueOnce([oldLobby, lateJoinedLobby])
      .mockResolvedValueOnce([lateJoinedLobby]);

    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForLobbyEntry(io, 'idle-user');

    expect(removeMemberMock).toHaveBeenCalledOnce();
    expect(removeMemberMock).toHaveBeenCalledWith('old-lobby', 'idle-user', expect.stringMatching(/^session_guard:/));
    expect(result).toMatchObject({
      ok: true,
      snapshot: { state: 'IN_WAITING_LOBBY', waitingLobbyId: 'fresh-lobby' },
    });
  });

  it('PR review (B1): a lobby whose room started during cleanup leaves a live seat; joining another lobby is refused', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const roomLobby = { id: 'room-lobby-A', mode: 'friendly', status: 'waiting', host_user_id: 'room-host', joined_at: new Date(Date.now() - 10_000).toISOString() };
    listOpenLobbiesForUserMock.mockResolvedValueOnce([roomLobby]).mockResolvedValueOnce([roomLobby]).mockResolvedValueOnce([]);
    // Room A committed its match while cleanup removed the (still "waiting") membership.
    liveRoomSeatMock.mockResolvedValueOnce({ id: 'room-match-A', game: 'aproximado', lobby_id: 'room-lobby-A' });
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const elsewhere = await userSessionGuardService.prepareForLobbyEntry(io, 'seated-user', { keepWaitingLobbyId: 'lobby-B' });
    expect(elsewhere).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
    // Going back to that same room (its own link while the match runs) stays allowed.
    listOpenLobbiesForUserMock.mockResolvedValueOnce([roomLobby]).mockResolvedValueOnce([roomLobby]).mockResolvedValueOnce([]);
    liveRoomSeatMock.mockResolvedValueOnce({ id: 'room-match-A', game: 'aproximado', lobby_id: 'room-lobby-A' });
    const own = await userSessionGuardService.prepareForLobbyEntry(io, 'seated-user', { keepWaitingLobbyId: 'room-lobby-A' });
    expect(own.ok).toBe(true);
    // Leave no queued one-shot values for the next tests.
    listOpenLobbiesForUserMock.mockReset();
    liveRoomSeatMock.mockReset();
    liveRoomSeatMock.mockImplementation(async () => null);
  });

  it('Codex re-check #3 P1: a waiting room that starts while the cleanup waits for its lock keeps the seat; entering elsewhere is refused', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const read = { id: 'auction-room', mode: 'friendly', status: 'waiting', host_user_id: 'room-host', joined_at: new Date(Date.now() - 10_000).toISOString() };
    const started = { ...read, status: 'active' };
    listOpenLobbiesForUserMock.mockResolvedValueOnce([read]).mockResolvedValueOnce([read]).mockResolvedValue([started]);
    const { lobbiesRepo } = await import('../../src/modules/lobbies/lobbies.repo.js');
    vi.mocked(lobbiesRepo.removeMemberIfRoomStatus).mockResolvedValueOnce('kept');
    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForLobbyEntry(io, 'seated-user', { keepWaitingLobbyId: 'other-room' });
    expect(removeMemberMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
    expect(lobbiesRepo.removeMemberIfRoomStatus).toHaveBeenCalledWith('auction-room', 'seated-user', 'waiting', expect.any(String));
    listOpenLobbiesForUserMock.mockReset();
    listOpenLobbiesForUserMock.mockResolvedValue([]);
  });

  it('re-reads once after clean connect preparation to observe a concurrent lobby join', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const joinedAfterCleanupStarted = {
      id: 'fresh-lobby',
      mode: 'friendly',
      status: 'waiting',
      host_user_id: 'host',
      joined_at: new Date(Date.now() + 10_000).toISOString(),
    };
    listOpenLobbiesForUserMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([joinedAfterCleanupStarted]);

    const io = {
      in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(io, 'idle-user');

    expect(getActiveMatchForUserMock).toHaveBeenCalledTimes(2);
    expect(listOpenLobbiesForUserMock).toHaveBeenCalledTimes(2);
    expect(removeMemberMock).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({
      state: 'IN_WAITING_LOBBY',
      waitingLobbyId: 'fresh-lobby',
    });
  });

  it('closes an active ranked pre-match lobby on queue leave when no match row exists', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const activeLobby = {
      id: 'draft-lobby',
      mode: 'ranked',
      status: 'active',
      host_user_id: 'u1',
      joined_at: new Date().toISOString(),
    };
    listOpenLobbiesForUserMock
      .mockResolvedValueOnce([activeLobby])
      .mockResolvedValue([]);
    getActiveMatchForLobbyMock.mockResolvedValue(null);
    const lobbySocket = {
      leave: vi.fn(),
      data: { lobbyId: 'draft-lobby', user: { id: 'u1' } },
    };
    const io = {
      in: vi.fn(() => ({
        fetchSockets: vi.fn(async () => [lobbySocket]),
      })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.cleanupRankedQueueArtifacts(io, 'u1');

    // The lobby teardown + reservation release now goes through the locked abort
    // primitive (which deletes the lobby inside its transaction).
    expect(abortLobbyMock).toHaveBeenCalledWith('draft-lobby', 'close_pre_match_lobby', { draftTeardown: true });
    expect(lobbySocket.leave).toHaveBeenCalledWith('lobby:draft-lobby');
    expect(abandonMatchWithCompleteLockMock).not.toHaveBeenCalled();
    expect(snapshot.state).toBe('IDLE');
  });

  it('does not close an active ranked lobby when its match has entered evidence', async () => {
    getActiveMatchForUserMock.mockResolvedValue(null);
    const activeLobby = {
      id: 'draft-lobby',
      mode: 'ranked',
      status: 'active',
      host_user_id: 'u1',
      joined_at: new Date().toISOString(),
    };
    listOpenLobbiesForUserMock.mockResolvedValue([activeLobby]);
    getActiveMatchForLobbyMock.mockResolvedValue({
      id: 'm-started',
      mode: 'ranked',
      status: 'active',
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    resolveMatchReplayEvidenceMock.mockResolvedValue({
      isParticipant: true,
      hasEnteredMarker: true,
      hasRecordedActivity: false,
      allowed: true,
    });
    const io = {
      in: vi.fn(() => ({
        fetchSockets: vi.fn(async () => []),
      })),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as QuizballServer;

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    await userSessionGuardService.cleanupRankedQueueArtifacts(io, 'u1');

    expect(abandonMatchWithCompleteLockMock).not.toHaveBeenCalled();
    expect(deleteLobbyMock).not.toHaveBeenCalled();
  });
});

describe('user-session-guard.service — friend duel rooms', () => {
  const duelRoom = (id: string, status: 'waiting' | 'active' = 'active') => ({
    id,
    mode: 'friendly' as const,
    game_mode: 'duel' as const,
    duel_game: 'pistas' as const,
    status,
    host_user_id: 'u1',
    updated_at: new Date().toISOString(),
    joined_at: new Date().toISOString(),
  });
  // A member of the room still has a socket bound to it: that must not keep a dead duel room alive.
  const ioWithRoomSocket = () => ({
    in: vi.fn(() => ({ fetchSockets: vi.fn(async () => [{ data: { lobbyId: 'duel-room', user: { id: 'u2' } } }]) })),
    to: vi.fn(() => ({ emit: vi.fn() })),
  } as unknown as QuizballServer);

  beforeEach(() => {
    vi.clearAllMocks();
    getRedisClientMock.mockReturnValue(null);
    getActiveMatchForUserMock.mockResolvedValue(null);
    getActiveMatchesForUsersMock.mockResolvedValue(new Map());
    getActiveMatchForLobbyMock.mockResolvedValue(null);
    listLiveDuelsForLobbiesMock.mockResolvedValue([]);
    removeMemberMock.mockResolvedValue(undefined);
    deleteLobbyMock.mockResolvedValue(undefined);
    countMembersMock.mockResolvedValue(0);
  });

  it('keeps an active duel room with a live duel on connect', async () => {
    listOpenLobbiesForUserMock.mockResolvedValue([duelRoom('duel-room')]);
    listLiveDuelsForLobbiesMock.mockResolvedValue([{ lobby_id: 'duel-room', match_id: 'duel-1', game: 'pistas' }]);

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(ioWithRoomSocket(), 'u1');

    expect(removeMemberMock).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({ waitingLobbyId: 'duel-room', activeDuel: { matchId: 'duel-1' } });
  });

  it('treats an active duel room without a live duel as abandoned, even with sockets in it', async () => {
    const lobbies = [duelRoom('duel-room')];
    listOpenLobbiesForUserMock.mockImplementation(async () => [...lobbies]);
    removeMemberMock.mockImplementation(async () => { lobbies.splice(0, lobbies.length); });

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const snapshot = await userSessionGuardService.prepareForConnect(ioWithRoomSocket(), 'u1');

    expect(removeMemberMock).toHaveBeenCalledWith('duel-room', 'u1', expect.stringMatching(/^session_guard:/));
    expect(deleteLobbyMock).toHaveBeenCalledWith('duel-room', expect.stringMatching(/^session_guard:/));
    expect(snapshot).toMatchObject({ state: 'IDLE', activeDuel: null });
  });

  it('does not evict someone from a waiting room when accepting a different challenge', async () => {
    listOpenLobbiesForUserMock.mockResolvedValue([duelRoom('already-waiting', 'waiting')]);
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForLobbyEntry(ioWithRoomSocket(), 'u1', {
      requireIdle: true, keepWaitingLobbyId: 'invited-room',
    });
    expect(result.ok).toBe(false);
    expect(removeMemberMock).not.toHaveBeenCalled();
    expect(deleteLobbyMock).not.toHaveBeenCalled();
  });

  it('a room asked for again by itself never ends what the player started since', async () => {
    listOpenLobbiesForUserMock.mockResolvedValue([duelRoom('newer-room', 'waiting')]);
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const ask = (automatic: boolean) => userSessionGuardService.prepareForLobbyEntry(ioWithRoomSocket(), 'u1', { keepWaitingLobbyId: 'invited-room', automatic });
    expect(await ask(true)).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
    expect(removeMemberMock).not.toHaveBeenCalled();
    // Asked for by hand: the newer room gives way, as before.
    await ask(false);
    expect(removeMemberMock).toHaveBeenCalled();
  });

  it('nor a practice game the guest is starting on another server', async () => {
    listOpenLobbiesForUserMock.mockResolvedValue([]);
    getActiveMatchForUserMock.mockResolvedValue(null);
    getRedisClientMock.mockReturnValue({
      isOpen: true, hGet: vi.fn(async () => null), get: vi.fn(async () => null), eval: vi.fn(async () => 1), set: vi.fn(async () => 'OK'),
      exists: vi.fn(async (keys: string | string[]) => [keys].flat().filter((key) => key === 'practice:starting:grid:u1').length),
    } as never);
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const ask = (automatic: boolean) => userSessionGuardService.prepareForLobbyEntry(ioWithRoomSocket(), 'u1', { automatic });
    expect(await ask(true)).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH' });
    expect(await ask(false)).toMatchObject({ ok: true });
  });

  it('blocks entering another room while the duel is live', async () => {
    listOpenLobbiesForUserMock.mockResolvedValue([duelRoom('duel-room')]);
    listLiveDuelsForLobbiesMock.mockResolvedValue([{ lobby_id: 'duel-room', match_id: 'duel-1', game: 'pistas' }]);

    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const result = await userSessionGuardService.prepareForLobbyEntry(ioWithRoomSocket(), 'u1');

    expect(result).toMatchObject({ ok: false, reason: 'ACTIVE_MATCH', message: 'You are already in a duel' });
    expect(removeMemberMock).not.toHaveBeenCalled();
  });
});
