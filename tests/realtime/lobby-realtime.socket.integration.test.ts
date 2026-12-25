import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuizballServer, QuizballSocket } from '../../src/realtime/socket-server.js';
import type {
  LobbyCreateResult,
  LobbyJoinByCodeResult,
  LobbyLeaveResult,
} from '../../src/realtime/socket.types.js';
import { registerLobbyHandlers } from '../../src/realtime/handlers/lobby.handler.js';
import { clearKicked } from '../../src/realtime/lobby-kicks.js';
import { removeUserFromLobbySockets } from '../../src/realtime/services/lobby-membership.helpers.js';
import '../setup.js';
import { config } from '../../src/core/config.js';

type LobbyMode = 'friendly' | 'ranked';
type LobbyStatus = 'waiting' | 'active' | 'closed';
type LobbyRow = {
  id: string;
  invite_code: string | null;
  mode: LobbyMode;
  game_mode: 'friendly_possession' | 'friendly_party_quiz' | 'ranked_sim';
  friendly_random: boolean;
  friendly_category_a_id: string | null;
  friendly_category_b_id: string | null;
  is_public: boolean;
  display_name: string;
  host_user_id: string;
  status: LobbyStatus;
  created_at: string;
  updated_at: string;
};

type LobbyMember = {
  user_id: string;
  is_ready: boolean;
  joined_at: string;
};

type ChallengeInvite = {
  id: string;
  lobby_id: string;
  from_user_id: string;
  to_user_id: string;
  status: 'pending' | 'accepted' | 'declined' | 'canceled' | 'expired';
  expires_at: string;
  created_at: string;
  updated_at: string;
};

const store = {
  lobbies: new Map<string, LobbyRow>(),
  members: new Map<string, LobbyMember[]>(),
  challengeInvites: new Map<string, ChallengeInvite>(),
  activeMatchByUser: new Map<string, { id: string; lobby_id: string; started_at: string }>(),
  idCounter: 0,
  inviteCounter: 0,
};

function nowIso(): string {
  return new Date().toISOString();
}

function nextLobbyId(): string {
  store.idCounter += 1;
  return `00000000-0000-4000-8000-${String(store.idCounter).padStart(12, '0')}`;
}

function nextInviteId(): string {
  store.inviteCounter += 1;
  return `aaaaaaaa-aaaa-4aaa-8aaa-${String(store.inviteCounter).padStart(12, '0')}`;
}

function listMembers(lobbyId: string): LobbyMember[] {
  return [...(store.members.get(lobbyId) ?? [])].sort((a, b) => a.joined_at.localeCompare(b.joined_at));
}

function listOpenLobbiesForUser(userId: string): Array<LobbyRow & { joined_at: string }> {
  const rows: Array<LobbyRow & { joined_at: string }> = [];
  for (const [lobbyId, members] of store.members.entries()) {
    const member = members.find((entry) => entry.user_id === userId);
    if (!member) continue;
    const lobby = store.lobbies.get(lobbyId);
    if (!lobby) continue;
    if (lobby.status !== 'waiting' && lobby.status !== 'active') continue;
    rows.push({ ...lobby, joined_at: member.joined_at });
  }
  return rows.sort((a, b) => b.joined_at.localeCompare(a.joined_at));
}

let socketSeq = 0;

class TestSocket {
  readonly id = `test-socket-${++socketSeq}`;
  public data: QuizballSocket['data'];
  public emitted: Array<{ event: string; payload: unknown }> = [];
  private readonly inbound = new Map<string, ((payload?: unknown, ack?: (result: unknown) => void) => void | Promise<void>)[]>();
  private readonly outbound = new Map<string, ((payload?: unknown) => void)[]>();
  private readonly rooms = new Set<string>();

  constructor(
    private readonly io: TestIo,
    userId: string
  ) {
    this.data = {
      user: {
        id: userId,
        role: 'user',
        nickname: userId,
        avatar_url: null,
        avatar_customization: null,
      },
    } as QuizballSocket['data'];
  }

  on(event: string, handler: (payload?: unknown, ack?: (result: unknown) => void) => void | Promise<void>): this {
    const handlers = this.inbound.get(event) ?? [];
    handlers.push(handler);
    this.inbound.set(event, handlers);
    return this;
  }

  emit(event: string, payload?: unknown): boolean {
    this.emitted.push({ event, payload });
    const handlers = this.outbound.get(event) ?? [];
    handlers.forEach((handler) => { handler(payload); });
    return true;
  }

  onceOutbound(event: string, handler: (payload?: unknown) => void): void {
    const wrapped = (payload?: unknown) => {
      this.offOutbound(event, wrapped);
      handler(payload);
    };
    const handlers = this.outbound.get(event) ?? [];
    handlers.push(wrapped);
    this.outbound.set(event, handlers);
  }

  offOutbound(event: string, handler: (payload?: unknown) => void): void {
    const handlers = this.outbound.get(event) ?? [];
    this.outbound.set(
      event,
      handlers.filter((entry) => entry !== handler)
    );
  }

  async trigger(event: string, payload?: unknown): Promise<void> {
    const handlers = this.inbound.get(event) ?? [];
    for (const handler of handlers) {
      await handler(payload);
    }
  }

  async triggerWithAck<T = unknown>(event: string, payload?: unknown): Promise<T | undefined> {
    const handlers = this.inbound.get(event) ?? [];
    let ackPayload: T | undefined;
    const ack = (result: T) => {
      ackPayload = result;
    };
    for (const handler of handlers) {
      await handler(payload, ack);
    }
    return ackPayload;
  }

  join(room: string): this {
    this.rooms.add(room);
    this.io.joinRoom(room, this);
    return this;
  }

  leave(room: string): this {
    this.rooms.delete(room);
    this.io.leaveRoom(room, this);
    return this;
  }
}

class TestIo {
  private readonly roomMap = new Map<string, Set<TestSocket>>();
  // Every socket is owned by this one replica; createSocket registers each as it is made (io.sockets.sockets).
  readonly sockets: { sockets: Map<string, TestSocket> } = { sockets: new Map() };

  to(room: string): { emit: (event: string, payload?: unknown) => void } {
    return {
      emit: (event: string, payload?: unknown) => {
        const sockets = this.roomMap.get(room) ?? new Set<TestSocket>();
        sockets.forEach((socket) => {
          socket.emit(event, payload);
        });
      },
    };
  }

  in(room: string): {
    socketsJoin: (targetRoom: string) => Promise<void>;
    fetchSockets: () => Promise<TestSocket[]>;
  } {
    return {
      socketsJoin: async (targetRoom: string) => {
        const sockets = this.roomMap.get(room) ?? new Set<TestSocket>();
        sockets.forEach((socket) => socket.join(targetRoom));
      },
      fetchSockets: async () => {
        return [...(this.roomMap.get(room) ?? new Set<TestSocket>())];
      },
    };
  }

  joinRoom(room: string, socket: TestSocket): void {
    const sockets = this.roomMap.get(room) ?? new Set<TestSocket>();
    sockets.add(socket);
    this.roomMap.set(room, sockets);
  }

  leaveRoom(room: string, socket: TestSocket): void {
    const sockets = this.roomMap.get(room);
    if (!sockets) return;
    sockets.delete(socket);
    if (sockets.size === 0) this.roomMap.delete(room);
  }
}

const cleanupLobbyMock = vi.fn(async () => undefined);
const lockStore = new Map<string, string>();

vi.mock('../../src/core/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => null,
}));

vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: vi.fn(async (key: string) => {
    if (lockStore.has(key)) {
      return { acquired: false, token: null };
    }
    const token = `${key}:token`;
    lockStore.set(key, token);
    return { acquired: true, token };
  }),
  releaseLock: vi.fn(async (key: string, token: string) => {
    if (lockStore.get(key) === token) {
      lockStore.delete(key);
    }
  }),
  startLockHeartbeat: vi.fn(() => ({ stop: vi.fn() })),
}));

vi.mock('../../src/realtime/services/warmup-realtime.service.js', () => ({
  warmupRealtimeService: {
    cleanupLobby: (...args: unknown[]) => cleanupLobbyMock(...args),
  },
}));

vi.mock('../../src/modules/categories/categories.repo.js', () => ({
  categoriesRepo: {
    listByIds: vi.fn(async () => []),
  },
}));

vi.mock('../../src/modules/matches/matches.service.js', () => ({
  PARTY_QUIZ_TOTAL_QUESTIONS: 10,
  matchesService: {
    createMatchFromLobby: vi.fn(),
  },
}));

vi.mock('../../src/realtime/services/match-realtime.service.js', () => ({
  beginMatchForLobby: vi.fn(),
}));

vi.mock('../../src/modules/users/users.repo.js', () => {
  const getById = vi.fn(async (id: string) => ({
    id,
    nickname: id,
    avatar_url: null,
    avatar_customization: null,
    is_deleted: false,
    deleted_at: null,
    pending_deletion_at: null,
  }));
  return {
  isUserAccountInactive: () => false,
  usersRepo: {
    getById,
    getByIds: vi.fn(async (ids: string[]) => {
      const usersById = new Map<string, Awaited<ReturnType<typeof getById>>>();
      for (const id of [...new Set(ids)]) {
        const user = await getById(id);
        if (user) usersById.set(id, user);
      }
      return usersById;
    }),
    create: vi.fn(async ({ nickname, avatarUrl }: { nickname: string; avatarUrl: string | null }) => ({
      id: `ai-${nickname}`,
      nickname,
      avatar_url: avatarUrl,
    })),
  },
  };
});

vi.mock('../../src/modules/friends/friends.repo.js', () => ({
  friendsRepo: {
    friendshipExists: vi.fn(async (userAId: string, userBId: string) =>
      userAId !== '44444444-4444-4444-8444-444444444444' &&
      userBId !== '44444444-4444-4444-8444-444444444444'
    ),
  },
}));

vi.mock('../../src/modules/lobbies/lobby-challenge-invitations.repo.js', () => ({
  lobbyChallengeInvitationsRepo: {
    cancelPendingToLobby: vi.fn(async () => []),
    create: vi.fn(async (data: {
      lobbyId: string;
      fromUserId: string;
      toUserId: string;
      expiresAt: Date;
    }) => {
      const row: ChallengeInvite = {
        id: nextInviteId(),
        lobby_id: data.lobbyId,
        from_user_id: data.fromUserId,
        to_user_id: data.toUserId,
        status: 'pending',
        expires_at: data.expiresAt.toISOString(),
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      store.challengeInvites.set(row.id, row);
      return row;
    }),
    getById: vi.fn(async (id: string) => store.challengeInvites.get(id) ?? null),
    findPendingBetween: vi.fn(async (fromUserId: string, toUserId: string) => {
      return [...store.challengeInvites.values()].find((invite) =>
        invite.status === 'pending' &&
        (
          (invite.from_user_id === fromUserId && invite.to_user_id === toUserId) ||
          (invite.from_user_id === toUserId && invite.to_user_id === fromUserId)
        ) &&
        new Date(invite.expires_at).getTime() > Date.now()
      ) ?? null;
    }),
    listPendingForUser: vi.fn(async (userId: string) => {
      return [...store.challengeInvites.values()]
        .filter((invite) =>
          invite.to_user_id === userId &&
          invite.status === 'pending' &&
          new Date(invite.expires_at).getTime() > Date.now()
        )
        .map((invite) => {
          const lobby = store.lobbies.get(invite.lobby_id);
          return {
            ...invite,
            from_nickname: invite.from_user_id,
            from_avatar_url: null,
            from_avatar_customization: null,
            lobby_invite_code: lobby?.invite_code ?? null,
          };
        });
    }),
    expireStalePendingForUser: vi.fn(async () => undefined),
    expireStalePendingBetween: vi.fn(async () => undefined),
    updateStatus: vi.fn(async (id: string, status: ChallengeInvite['status']) => {
      const invite = store.challengeInvites.get(id);
      if (!invite) return null;
      invite.status = status;
      invite.updated_at = nowIso();
      return invite;
    }),
  },
}));

// No live room seats in these lobby scenarios (the session guard checks for one on entry and queue join).
vi.mock('../../src/modules/room/room.repo.js', () => ({ roomRepo: { liveMatchForUser: async () => null } }));

vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({
  lobbiesRepo: {
    clearWaitingDisconnect: vi.fn(async () => undefined),
    createLobby: vi.fn(async (data: {
      mode: LobbyMode;
      hostUserId: string;
      inviteCode: string | null;
      isPublic?: boolean;
      displayName?: string;
      gameMode?: 'friendly_possession' | 'friendly_party_quiz' | 'ranked_sim';
      friendlyRandom?: boolean;
      friendlyCategoryAId?: string | null;
      friendlyCategoryBId?: string | null;
    }) => {
      const id = nextLobbyId();
      const row: LobbyRow = {
        id,
        invite_code: data.inviteCode,
        mode: data.mode,
        game_mode: data.gameMode ?? (data.mode === 'ranked' ? 'ranked_sim' : 'friendly_possession'),
        friendly_random: data.friendlyRandom ?? true,
        friendly_category_a_id: data.friendlyCategoryAId ?? null,
        friendly_category_b_id: data.friendlyCategoryBId ?? null,
        is_public: data.isPublic ?? false,
        display_name: data.displayName ?? '',
        host_user_id: data.hostUserId,
        status: 'waiting',
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      store.lobbies.set(id, row);
      return row;
    }),

    getById: vi.fn(async (id: string) => store.lobbies.get(id) ?? null),

    findFriendlyRoomByInviteCode: vi.fn(async (inviteCode: string) => {
      for (const lobby of store.lobbies.values()) {
        if (lobby.invite_code === inviteCode && lobby.mode === 'friendly') {
          return { status: lobby.status, game_mode: lobby.game_mode ?? null, duel_game: null, host_nickname: lobby.host_user_id };
        }
      }
      return null;
    }),

    getByInviteCode: vi.fn(async (inviteCode: string) => {
      for (const lobby of store.lobbies.values()) {
        if (
          lobby.invite_code === inviteCode &&
          lobby.status === 'waiting' &&
          lobby.mode === 'friendly'
        ) {
          return lobby;
        }
      }
      return null;
    }),

    findWaitingLobbyForUser: vi.fn(async (userId: string) => {
      const open = listOpenLobbiesForUser(userId).filter((lobby) => lobby.status === 'waiting');
      return open[0] ?? null;
    }),

    findOpenLobbyForUser: vi.fn(async (userId: string) => {
      const open = listOpenLobbiesForUser(userId);
      return open[0] ?? null;
    }),

    listOpenLobbiesForUser: vi.fn(async (userId: string) => listOpenLobbiesForUser(userId)),

    setLobbyStatus: vi.fn(async (lobbyId: string, status: LobbyStatus) => {
      const lobby = store.lobbies.get(lobbyId);
      if (!lobby) return;
      lobby.status = status;
      lobby.updated_at = nowIso();
    }),

    electHostIfAbsent: vi.fn(async (lobbyId: string) => {
      const lobby = store.lobbies.get(lobbyId);
      const members = listMembers(lobbyId);
      if (!lobby || members.length === 0 || members.some((member) => member.user_id === lobby.host_user_id)) return null;
      lobby.host_user_id = members[0]!.user_id;
      lobby.updated_at = nowIso();
      return lobby.host_user_id;
    }),

    setHostUser: vi.fn(async (lobbyId: string, userId: string) => {
      const lobby = store.lobbies.get(lobbyId);
      if (!lobby) return;
      lobby.host_user_id = userId;
      lobby.updated_at = nowIso();
    }),

    deleteLobby: vi.fn(async (lobbyId: string) => {
      store.lobbies.delete(lobbyId);
      store.members.delete(lobbyId);
    }),

    updateLobbySettings: vi.fn(async (lobbyId: string, settings: {
      gameMode: 'friendly_possession' | 'friendly_party_quiz' | 'ranked_sim';
      friendlyRandom: boolean;
      friendlyCategoryAId: string | null;
      friendlyCategoryBId: string | null;
    }) => {
      const lobby = store.lobbies.get(lobbyId);
      if (!lobby) return null;
      lobby.game_mode = settings.gameMode;
      lobby.friendly_random = settings.friendlyRandom;
      lobby.friendly_category_a_id = settings.friendlyCategoryAId;
      lobby.friendly_category_b_id = settings.friendlyCategoryBId;
      lobby.updated_at = nowIso();
      return lobby;
    }),

    removeMemberAsHost: vi.fn(async (lobbyId: string, hostUserId: string, targetUserId: string, _newInviteCode: string) => {
      const lobby = store.lobbies.get(lobbyId);
      if (!lobby || lobby.status !== 'waiting') return 'not_waiting';
      if (lobby.host_user_id !== hostUserId) return 'not_host';
      const members = listMembers(lobbyId);
      if (!members.some((member) => member.user_id === targetUserId)) return 'not_member';
      store.members.set(lobbyId, members.filter((member) => member.user_id !== targetUserId));
      return 'removed';
    }),

    setVisibility: vi.fn(async (lobbyId: string, isPublic: boolean, newInviteCode: string | null = null) => {
      const lobby = store.lobbies.get(lobbyId);
      if (!lobby) return;
      lobby.is_public = isPublic;
      if (newInviteCode) lobby.invite_code = newInviteCode;
      lobby.updated_at = nowIso();
    }),

    addMember: vi.fn(async (lobbyId: string, userId: string, isReady: boolean) => {
      const members = listMembers(lobbyId);
      const existing = members.find((member) => member.user_id === userId);
      if (existing) {
        existing.is_ready = isReady;
      } else {
        members.push({ user_id: userId, is_ready: isReady, joined_at: nowIso() });
      }
      store.members.set(lobbyId, members);
      return { lobby_id: lobbyId, user_id: userId, is_ready: isReady, joined_at: nowIso() };
    }),

    leaveWaitingHost: vi.fn(async (lobbyId: string, userId: string) => {
      store.members.set(lobbyId, listMembers(lobbyId).filter(m => m.user_id !== userId));
      return [...store.challengeInvites.values()].flatMap(invite => {
        if (invite.lobby_id !== lobbyId || invite.from_user_id !== userId || invite.status !== 'pending') return [];
        if (listMembers(lobbyId).some(member => member.user_id === invite.to_user_id)) return [];
        invite.status = 'canceled';
        return [{ id: invite.id, toUserId: invite.to_user_id }];
      });
    }),
    removeMemberIfRoomStatus: vi.fn(async (lobbyId: string, userId: string, expected: string) => {
      const members = listMembers(lobbyId);
      if (!members.some((member) => member.user_id === userId)) return 'gone';
      if (store.lobbies.get(lobbyId)?.status !== expected) return 'kept';
      store.members.set(lobbyId, members.filter((member) => member.user_id !== userId));
      return 'removed';
    }),
    removeMember: vi.fn(async (lobbyId: string, userId: string) => {
      const members = listMembers(lobbyId).filter((member) => member.user_id !== userId);
      store.members.set(lobbyId, members);
    }),

    updateMemberReady: vi.fn(async (lobbyId: string, userId: string, isReady: boolean) => {
      const members = listMembers(lobbyId);
      const existing = members.find((member) => member.user_id === userId);
      if (!existing) return false;
      existing.is_ready = isReady;
      store.members.set(lobbyId, members);
      return true;
    }),

    listMembersWithUser: vi.fn(async (lobbyId: string) => {
      return listMembers(lobbyId).map((member) => ({
        lobby_id: lobbyId,
        user_id: member.user_id,
        is_ready: member.is_ready,
        joined_at: member.joined_at,
        nickname: member.user_id,
        avatar_url: null,
      }));
    }),

    countMembers: vi.fn(async (lobbyId: string) => listMembers(lobbyId).length),

    countReadyMembers: vi.fn(async (lobbyId: string) =>
      listMembers(lobbyId).filter((member) => member.is_ready).length
    ),

    setAllReady: vi.fn(async (lobbyId: string, isReady: boolean) => {
      const members = listMembers(lobbyId).map((member) => ({ ...member, is_ready: isReady }));
      store.members.set(lobbyId, members);
      return members.length;
    }),

    clearLobbyCategoryBans: vi.fn(async () => undefined),
    clearLobbyCategories: vi.fn(async () => undefined),
    insertLobbyCategories: vi.fn(async () => undefined),
    listValidCategoryIds: vi.fn(async (categoryIds: string[]) => categoryIds),
  },
}));

vi.mock('../../src/modules/lobbies/lobbies.service.js', () => ({
  MIN_QUESTIONS_PER_CATEGORY: 5,
  lobbiesService: {
    buildLobbyState: vi.fn(async (lobby: LobbyRow) => ({
      lobbyId: lobby.id,
      mode: lobby.mode,
      status: lobby.status,
      inviteCode: lobby.invite_code,
      displayName: lobby.display_name,
      isPublic: lobby.is_public,
      hostUserId: lobby.host_user_id,
      settings: {
        gameMode: lobby.game_mode,
        friendlyRandom: lobby.friendly_random,
        friendlyCategoryAId: lobby.friendly_category_a_id,
        friendlyCategoryBId: lobby.friendly_category_b_id,
      },
      members: listMembers(lobby.id).map((member) => ({
        userId: member.user_id,
        isReady: member.is_ready,
        isHost: member.user_id === lobby.host_user_id,
        user: {
          id: member.user_id,
          username: member.user_id,
          avatarUrl: null,
        },
      })),
    })),
    selectRandomCategories: vi.fn(async () => []),
  },
}));

vi.mock('../../src/modules/matches/matches.repo.js', () => ({
  matchesRepo: {
    getActiveMatchForUser: vi.fn(async (userId: string) => store.activeMatchByUser.get(userId) ?? null),
    getActiveMatchForLobby: vi.fn(async (lobbyId: string) => {
      for (const [userId, match] of store.activeMatchByUser.entries()) {
        if (match.lobby_id === lobbyId) {
          return {
            ...match,
            user_id: userId,
            status: 'active',
          };
        }
      }
      return null;
    }),
    abandonMatch: vi.fn(async (matchId: string) => {
      let removed = false;
      for (const [userId, match] of store.activeMatchByUser.entries()) {
        if (match.id === matchId) {
          store.activeMatchByUser.delete(userId);
          removed = true;
        }
      }
      return removed;
    }),
  },
}));

function waitForEvent<T = unknown>(socket: TestSocket, eventName: string, timeoutMs = 2500): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${eventName}`));
    }, timeoutMs);

    socket.onceOutbound(eventName, (payload: T) => {
      clearTimeout(timeout);
      resolve(payload);
    });
  });
}

describe('lobby realtime socket integration', () => {
  let io: TestIo;
  const sockets: TestSocket[] = [];
  const CHALLENGER_ID = '11111111-1111-4111-8111-111111111111';
  const CHALLENGED_ID = '22222222-2222-4222-8222-222222222222';
  const FRIEND_ID = '33333333-3333-4333-8333-333333333333';
  const STRANGER_ID = '44444444-4444-4444-8444-444444444444';

  beforeEach(() => {
    vi.clearAllMocks();
    lockStore.clear();
    store.lobbies.clear();
    store.members.clear();
    store.challengeInvites.clear();
    store.activeMatchByUser.clear();
    store.idCounter = 0;
    store.inviteCounter = 0;
    io = new TestIo();
    // These cases cover the rooms opened without a game while Auction is off; the Auction default has its own case.
    config.AUCTION_ENABLED = false;
  });

  afterEach(() => {
    sockets.splice(0, sockets.length);
  });

  function createSocket(userId: string): TestSocket {
    const socket = new TestSocket(io, userId);
    sockets.push(socket);
    io.sockets.sockets.set(socket.id, socket);
    socket.join(`user:${userId}`);
    registerLobbyHandlers(io as unknown as QuizballServer, socket as unknown as QuizballSocket);
    return socket;
  }

  function lastEmittedPayload<T = unknown>(socket: TestSocket, event: string): T | undefined {
    const entries = socket.emitted.filter((entry) => entry.event === event);
    return entries.at(-1)?.payload as T | undefined;
  }

  it('refreshes Ready from the bound lobby and ignores an unbound caller', async () => {
    const host = createSocket('host-u');
    const stranger = createSocket('stranger-u');
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    await host.trigger('lobby:ready', { ready: true });
    host.emitted.length = 0;
    await stranger.trigger('lobby:resync', { lobbyId: host.data.lobbyId });
    expect(lastEmittedPayload(stranger, 'lobby:state')).toBeUndefined();
    expect(lastEmittedPayload(host, 'lobby:state')).toBeUndefined();
    await host.trigger('lobby:resync');
    expect(lastEmittedPayload(host, 'lobby:state')).toMatchObject({ members: [{ userId: 'host-u', isReady: true }] });
  });

  it('creates friendly lobby, joins by code, and transfers host when host leaves (S02/S09)', async () => {
    const host = createSocket('host-u');
    const guest = createSocket('guest-u');

    const hostStatePromise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    const hostState = await hostStatePromise;
    expect(hostState.inviteCode).toBeTruthy();

    const joinAck = await guest.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', {
      inviteCode: hostState.inviteCode,
    });
    expect(joinAck).toMatchObject({
      ok: true,
      inviteCode: hostState.inviteCode,
      alreadyMember: false,
    });

    const lobby = [...store.lobbies.values()][0];
    expect(lobby).toBeDefined();
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual(['host-u', 'guest-u']);

    const leaveAck = await host.triggerWithAck<LobbyLeaveResult>('lobby:leave', {
      correlationId: 'test-leave-host',
    });
    expect(leaveAck).toMatchObject({
      ok: true,
      lobbyId: lobby.id,
      closed: false,
      correlationId: 'test-leave-host',
    });
    expect(store.lobbies.get(lobby.id)?.host_user_id).toBe('guest-u');
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual(['guest-u']);

    const hostSession = lastEmittedPayload<{ waitingLobbyId: string | null }>(host, 'session:state');
    const guestLobbyState = lastEmittedPayload<{
      hostUserId: string;
      members: Array<{ userId: string; isHost: boolean }>;
    }>(guest, 'lobby:state');

    expect(hostSession?.waitingLobbyId).toBeNull();
    expect(guestLobbyState?.hostUserId).toBe('guest-u');
    expect(guestLobbyState?.members).toEqual([
      expect.objectContaining({ userId: 'guest-u', isHost: true }),
    ]);
  });

  it('a late leave that names its room never takes the player out of the next one', async () => {
    const host = createSocket('host-u');
    const player = createSocket('player-u');
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    const old = [...store.lobbies.values()][0]!;
    await player.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', { inviteCode: old.invite_code });
    await player.triggerWithAck<LobbyLeaveResult>('lobby:leave', { lobbyId: old.id });
    expect(listMembers(old.id).map((member) => member.user_id)).toEqual(['host-u']);

    await player.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    const next = [...store.lobbies.values()].find((lobby) => lobby.id !== old.id)!;
    expect(player.data.lobbyId).toBe(next.id);

    const late = await player.triggerWithAck<LobbyLeaveResult>('lobby:leave', { lobbyId: old.id });
    expect(late).toMatchObject({ ok: true, lobbyId: null, closed: false });
    expect(player.data.lobbyId).toBe(next.id);
    expect(listMembers(next.id).map((member) => member.user_id)).toEqual(['player-u']);

    const real = await player.triggerWithAck<LobbyLeaveResult>('lobby:leave', { lobbyId: next.id });
    expect(real).toMatchObject({ ok: true, lobbyId: next.id, closed: true });
  });

  it('a leave that names its room works on a connection that does not know the room yet', async () => {
    const player = createSocket('player-u');
    await player.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    const room = [...store.lobbies.values()][0]!;
    player.data.lobbyId = undefined;
    expect(await player.triggerWithAck<LobbyLeaveResult>('lobby:leave', { lobbyId: room.id })).toMatchObject({ ok: true, lobbyId: room.id, closed: true });
  });

  it("detaches every local tab of the leaving user from the lobby room and clears its binding, leaving the other member bound (CodeRabbit on #1033)", async () => {
    // Called directly: lobby:leave's own lobby-state emit would also sweep
    // non-member sockets out of the room and hide a detach that did not happen.
    const hostTab = createSocket('detach-host');
    const hostOtherTab = createSocket('detach-host');
    const guest = createSocket('detach-guest');
    const statePromise = waitForEvent<{ inviteCode: string }>(hostTab, 'lobby:state');
    await hostTab.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    const { inviteCode } = await statePromise;
    await guest.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', { inviteCode });
    const lobby = [...store.lobbies.values()][0]!;
    expect([hostTab.data.lobbyId, hostOtherTab.data.lobbyId, guest.data.lobbyId]).toEqual([lobby.id, lobby.id, lobby.id]);

    await removeUserFromLobbySockets(io as unknown as QuizballServer, lobby.id, 'detach-host');

    expect([hostTab.data.lobbyId, hostOtherTab.data.lobbyId]).toEqual([undefined, undefined]);
    expect((await io.in(`lobby:${lobby.id}`).fetchSockets()).map((socket) => socket.data.user.id)).toEqual(['detach-guest']);
    expect(guest.data.lobbyId).toBe(lobby.id);
  });

  it('moves a user from lobby A to lobby B once when they open a new invite', async () => {
    const hostA = createSocket('move-host-a');
    const hostB = createSocket('move-host-b');
    const movingUser = createSocket('move-user');

    const createA = await hostA.triggerWithAck<LobbyCreateResult>('lobby:create', {
      mode: 'friendly',
      correlationId: 'test-create-a',
    });
    const createB = await hostB.triggerWithAck<LobbyCreateResult>('lobby:create', {
      mode: 'friendly',
      correlationId: 'test-create-b',
    });
    if (!createA?.ok || !createB?.ok || !createA.inviteCode || !createB.inviteCode || !createA.lobbyId || !createB.lobbyId) {
      throw new Error('Expected both lobbies to be created');
    }

    const joinA = await movingUser.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', {
      inviteCode: createA.inviteCode,
      correlationId: 'test-join-a',
    });
    expect(joinA).toMatchObject({ ok: true, lobbyId: createA.lobbyId });
    expect(listMembers(createA.lobbyId).map((member) => member.user_id)).toEqual([
      'move-host-a',
      'move-user',
    ]);

    const emittedBeforeJoinB = movingUser.emitted.length;
    const joinB = await movingUser.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', {
      inviteCode: createB.inviteCode,
      correlationId: 'test-join-b',
    });

    expect(joinB).toMatchObject({
      ok: true,
      lobbyId: createB.lobbyId,
      correlationId: 'test-join-b',
    });
    expect(listMembers(createA.lobbyId).map((member) => member.user_id)).toEqual(['move-host-a']);
    expect(listMembers(createB.lobbyId).map((member) => member.user_id)).toEqual([
      'move-host-b',
      'move-user',
    ]);
    expect(listMembers(createB.lobbyId).filter((member) => member.user_id === 'move-user')).toHaveLength(1);
    expect(movingUser.emitted.some((entry) => entry.event === 'session:blocked')).toBe(false);

    const emittedAfterJoinB = movingUser.emitted.slice(emittedBeforeJoinB);
    const staleLobbyAState = emittedAfterJoinB.find((entry) => {
      if (entry.event !== 'lobby:state') return false;
      const payload = entry.payload as { lobbyId?: string; members?: Array<{ userId: string }> };
      return payload.lobbyId === createA.lobbyId &&
        Boolean(payload.members?.some((member) => member.userId === 'move-user'));
    });
    expect(staleLobbyAState).toBeUndefined();

    const session = lastEmittedPayload<{ waitingLobbyId: string | null }>(movingUser, 'session:state');
    expect(session?.waitingLobbyId).toBe(createB.lobbyId);
  });

  it('creates a private friend challenge lobby and emits invite to challenged user', async () => {
    const challenger = createSocket(CHALLENGER_ID);
    const challenged = createSocket(CHALLENGED_ID);

    const createdPromise = waitForEvent<{ invitationId: string; inviteCode: string; toUserId: string }>(
      challenger,
      'lobby:challenge_created'
    );
    const receivedPromise = waitForEvent<{ invitationId: string; inviteCode: string; fromUser: { id: string } }>(
      challenged,
      'lobby:challenge_received'
    );

    await challenger.trigger('lobby:challenge', { toUserId: CHALLENGED_ID });

    const created = await createdPromise;
    const received = await receivedPromise;
    expect(created.toUserId).toBe(CHALLENGED_ID);
    expect(received.invitationId).toBe(created.invitationId);
    expect(received.inviteCode).toBe(created.inviteCode);
    expect(received.fromUser.id).toBe(CHALLENGER_ID);

    const lobby = [...store.lobbies.values()][0];
    expect(lobby.mode).toBe('friendly');
    expect(lobby.game_mode).toBe('friendly_possession');
    expect(lobby.is_public).toBe(false);
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual([CHALLENGER_ID]);
  });

  it('with Auction on, a challenge or a room opened without a game starts on Auction', async () => {
    config.AUCTION_ENABLED = true;
    const challenger = createSocket(CHALLENGER_ID);
    createSocket(CHALLENGED_ID);
    const created = waitForEvent<{ toUserId: string }>(challenger, 'lobby:challenge_created');
    await challenger.trigger('lobby:challenge', { toUserId: CHALLENGED_ID });
    await created;
    expect([...store.lobbies.values()][0].game_mode).toBe('auction');
    store.lobbies.clear();
    store.members.clear();
    const host = createSocket(FRIEND_ID);
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    expect([...store.lobbies.values()][0].game_mode).toBe('auction');
  });

  it('cancels outstanding invitations when leaving and can invite the same friend again', async () => {
    const host = createSocket(CHALLENGER_ID);
    const friend = createSocket(CHALLENGED_ID);
    for (let round = 0; round < 2; round++) {
      const created = waitForEvent<{ invitationId: string; lobbyId: string }>(host, 'lobby:challenge_created');
      await host.trigger('lobby:challenge', { toUserId: CHALLENGED_ID, requireIdle: true });
      const { invitationId, lobbyId } = await created;
      expect(listMembers(lobbyId).map(member => member.user_id)).toEqual([CHALLENGER_ID]);
      const result = await host.triggerWithAck<LobbyLeaveResult>('lobby:leave', { correlationId: 'leave-' + round });
      expect(result).toMatchObject({ ok: true, closed: true, lobbyId });
      expect(lastEmittedPayload(friend, 'lobby:challenge_status')).toMatchObject({ invitationId, status: 'canceled', lobbyId });
      expect(host.data.lobbyId).toBeUndefined();
    }
  });

  it('accepts a friend challenge through normal join-by-code flow', async () => {
    const challenger = createSocket(CHALLENGER_ID);
    const challenged = createSocket(CHALLENGED_ID);

    const createdPromise = waitForEvent<{ invitationId: string; inviteCode: string }>(
      challenger,
      'lobby:challenge_created'
    );
    await challenger.trigger('lobby:challenge', { toUserId: CHALLENGED_ID });
    const created = await createdPromise;

    const statusPromise = waitForEvent<{ status: string; invitationId: string }>(
      challenger,
      'lobby:challenge_status'
    );
    await challenged.trigger('lobby:challenge_accept', { invitationId: created.invitationId });
    const status = await statusPromise;

    expect(status).toMatchObject({ invitationId: created.invitationId, status: 'accepted' });
    const lobby = [...store.lobbies.values()][0];
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual([CHALLENGER_ID, CHALLENGED_ID]);
    expect(store.challengeInvites.get(created.invitationId)?.status).toBe('accepted');
  });

  it('rejects self, non-friend, and duplicate challenges', async () => {
    const challenger = createSocket(CHALLENGER_ID);
    createSocket(FRIEND_ID);

    await challenger.trigger('lobby:challenge', { toUserId: CHALLENGER_ID });
    expect(challenger.emitted.some((entry) => entry.event === 'error' && (entry.payload as { code?: string }).code === 'LOBBY_CHALLENGE_INVALID')).toBe(true);

    await challenger.trigger('lobby:challenge', { toUserId: STRANGER_ID });
    expect(challenger.emitted.some((entry) => entry.event === 'error' && (entry.payload as { code?: string }).code === 'LOBBY_CHALLENGE_NOT_FRIENDS')).toBe(true);

    await challenger.trigger('lobby:challenge', { toUserId: FRIEND_ID });
    await challenger.trigger('lobby:challenge', { toUserId: FRIEND_ID });
    expect(challenger.emitted.some((entry) => entry.event === 'error' && (entry.payload as { code?: string }).code === 'LOBBY_CHALLENGE_DUPLICATE')).toBe(true);
  });

  it('deletes lobby when both members leave concurrently (S10)', async () => {
    const userA = createSocket('u-a');
    const userB = createSocket('u-b');

    const statePromise = waitForEvent<{ inviteCode: string }>(userA, 'lobby:state');
    await userA.trigger('lobby:create', { mode: 'friendly', isPublic: true });
    const state = await statePromise;
    await userB.trigger('lobby:join_by_code', { inviteCode: state.inviteCode });

    await Promise.all([userA.trigger('lobby:leave'), userB.trigger('lobby:leave')]);
    // One request can be blocked by transition lock; retry makes the path idempotent.
    await userA.trigger('lobby:leave');
    await userB.trigger('lobby:leave');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(store.lobbies.size).toBe(0);
    expect(store.members.size).toBe(0);
  });

  it('handles leave then immediate join-by-code safely under per-user lock (S05/S08)', async () => {
    const user = createSocket('race-u');
    const statePromise = waitForEvent<{ inviteCode: string }>(user, 'lobby:state');
    await user.trigger('lobby:create', { mode: 'friendly' });
    const state = await statePromise;

    const leavePromise = user.trigger('lobby:leave');
    const joinPromise = user.trigger('lobby:join_by_code', { inviteCode: state.inviteCode });
    await Promise.all([leavePromise, joinPromise]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(store.lobbies.size).toBe(0);
    const waiting = listOpenLobbiesForUser('race-u').filter((lobby) => lobby.status === 'waiting');
    expect(waiting).toHaveLength(0);
  });

  it('keeps only one waiting lobby when create is triggered twice quickly (S06)', async () => {
    const user = createSocket('double-create-u');

    await Promise.all([
      user.trigger('lobby:create', { mode: 'friendly' }),
      user.trigger('lobby:create', { mode: 'friendly' }),
    ]);

    const waiting = listOpenLobbiesForUser('double-create-u').filter((lobby) => lobby.status === 'waiting');
    expect(waiting).toHaveLength(1);
    expect(store.lobbies.size).toBe(1);
    expect(listMembers(waiting[0].id).map((member) => member.user_id)).toEqual(['double-create-u']);
  });

  it('a refused invite says why: the room ended (with its host), or no such room', async () => {
    const host = createSocket('ended-host-u');
    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();
    const lobby = [...store.lobbies.values()][0]!;
    lobby.status = 'closed';
    const friend = createSocket('late-friend-u');
    expect(await friend.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', { inviteCode: createdState.inviteCode })).toMatchObject({
      ok: false, code: 'LOBBY_ENDED', message: 'This room has ended. Ask your friend for a new invite.', room: { roomState: 'ended', hostNickname: 'ended-host-u' },
    });
    expect(friend.emitted.filter(e => e.event === 'error').at(-1)?.payload).toMatchObject({ code: 'LOBBY_ENDED', meta: { roomState: 'ended' } });
    expect(friend.emitted.some(e => e.event === 'error' && (e.payload as { code?: string }).code === 'LOBBY_NOT_FOUND')).toBe(false);
    lobby.status = 'active';
    expect(await friend.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', { inviteCode: createdState.inviteCode })).toMatchObject({
      ok: false, code: 'LOBBY_GAME_STARTED', message: 'This game has already started. Try again when it ends.', room: { roomState: 'in_progress' },
    });
    expect(friend.emitted.filter(e => e.event === 'error').at(-1)?.payload).toMatchObject({ code: 'LOBBY_GAME_STARTED', meta: { roomState: 'in_progress' } });
    expect(listMembers(lobby.id).map(m => m.user_id)).toEqual(['ended-host-u']);
    expect(await friend.triggerWithAck<LobbyJoinByCodeResult>('lobby:join_by_code', { inviteCode: 'ZZZ999' })).toMatchObject({
      ok: false, code: 'LOBBY_NOT_FOUND', room: { roomState: 'unknown', hostNickname: null },
    });
  });

  it('keeps settings updates working after invalid invite join attempt', async () => {
    const user = createSocket('invalid-then-update-u');
    await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(user, 'lobby:state');
      await user.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    const currentLobby = [...store.lobbies.values()][0];
    if (!currentLobby) {
      throw new Error('Expected lobby to exist after create');
    }

    await user.trigger('lobby:join_by_code', { inviteCode: 'BAD999' });
    await user.trigger('lobby:update_settings', {
      gameMode: 'friendly_possession',
      isPublic: true,
    });

    const notInLobbyError = user.emitted.find(
      (entry) =>
        entry.event === 'error' &&
        (entry.payload as { code?: string }).code === 'NOT_IN_LOBBY'
    );
    expect(notInLobbyError).toBeUndefined();
    expect(store.lobbies.get(currentLobby.id)?.is_public).toBe(true);
  });

  it('a public room that goes private takes a new code: the old one lets nobody in, members stay', async () => {
    const host = createSocket('private-host');
    const guest = createSocket('private-guest');
    const stranger = createSocket('private-stranger');
    const friend = createSocket('private-friend');
    const created = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: true });
    const oldCode = (await created).inviteCode;
    await guest.trigger('lobby:join_by_code', { inviteCode: oldCode });
    const lobby = [...store.lobbies.values()][0]!;

    await host.trigger('lobby:update_settings', { gameMode: 'friendly_possession', isPublic: false });

    const newCode = lobby.invite_code!;
    expect(newCode).not.toBe(oldCode);
    const guestState = guest.emitted.filter((entry) => entry.event === 'lobby:state').at(-1)!.payload;
    expect(guestState).toMatchObject({ lobbyId: lobby.id, inviteCode: newCode, isPublic: false });

    await stranger.trigger('lobby:join_by_code', { inviteCode: oldCode });
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual(['private-host', 'private-guest']);

    await friend.trigger('lobby:join_by_code', { inviteCode: newCode });
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual(['private-host', 'private-guest', 'private-friend']);
  });

  it('keeps the code when a room becomes public or a private room changes something else', async () => {
    const host = createSocket('same-code-host');
    const created = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
    const code = (await created).inviteCode;
    const lobby = [...store.lobbies.values()][0]!;

    await host.trigger('lobby:update_settings', { gameMode: 'ranked_sim', isPublic: false });
    expect(lobby).toMatchObject({ game_mode: 'ranked_sim', invite_code: code });
    await host.trigger('lobby:update_settings', { gameMode: 'ranked_sim', isPublic: true });
    expect(lobby).toMatchObject({ is_public: true, invite_code: code });
  });

  it('allows friendly lobbies to fill to 6 players and rejects the 7th join', async () => {
    const host = createSocket('host-six');
    const guests = ['guest-1', 'guest-2', 'guest-3', 'guest-4', 'guest-5', 'guest-6'].map((userId) => createSocket(userId));

    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    for (const guest of guests.slice(0, 5)) {
      await guest.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });
    }

    const lobby = [...store.lobbies.values()][0];
    expect(lobby).toBeDefined();
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual([
      'host-six',
      'guest-1',
      'guest-2',
      'guest-3',
      'guest-4',
      'guest-5',
    ]);
    expect(listMembers(lobby.id)).toHaveLength(6);

    await guests[5].trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });
    const fullError = guests[5].emitted.find(
      (entry) =>
        entry.event === 'error' &&
        (entry.payload as { code?: string }).code === 'LOBBY_FULL'
    );
    expect(fullError).toBeDefined();
    expect(listMembers(lobby.id)).toHaveLength(6);
  });

  it('forces party quiz and clears all ready states when a third player joins', async () => {
    const host = createSocket('party-host');
    const guest = createSocket('party-guest');
    const third = createSocket('party-third');

    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    await guest.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });
    const lobby = [...store.lobbies.values()][0];

    await host.trigger('lobby:ready', { ready: true });
    await guest.trigger('lobby:ready', { ready: true });
    expect(listMembers(lobby.id).every((member) => member.is_ready)).toBe(true);
    expect(store.lobbies.get(lobby.id)?.game_mode).toBe('friendly_possession');

    await third.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });

    expect(store.lobbies.get(lobby.id)?.game_mode).toBe('friendly_party_quiz');
    expect(listMembers(lobby.id).map((member) => member.is_ready)).toEqual([false, false, false]);
  });

  it('normalizes 3-player settings updates to party quiz even if host selects ranked sim', async () => {
    const host = createSocket('settings-host');
    const guest = createSocket('settings-guest');
    const third = createSocket('settings-third');

    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: true });
      return promise;
    })();

    await guest.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });
    await third.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });

    await host.trigger('lobby:update_settings', {
      gameMode: 'ranked_sim',
      isPublic: false,
    });

    const lobby = [...store.lobbies.values()][0];
    expect(store.lobbies.get(lobby.id)?.game_mode).toBe('friendly_party_quiz');
    expect(store.lobbies.get(lobby.id)?.is_public).toBe(false);
  });

  it('a public room that turns private stops letting in anyone who has its old code; members stay, the new code works', async () => {
    const [host, friend, stranger, invited] = ['vis-host', 'vis-friend', 'vis-stranger', 'vis-invited'].map((id) => createSocket(id));
    const created = await host.triggerWithAck<LobbyCreateResult>('lobby:create', { mode: 'friendly', isPublic: true });
    const listedCode = created?.ok ? created.inviteCode! : '';
    expect(await friend.triggerWithAck('lobby:join_by_code', { inviteCode: listedCode })).toMatchObject({ ok: true });

    await host.trigger('lobby:update_settings', { gameMode: 'friendly_possession', isPublic: false });
    const lobby = [...store.lobbies.values()][0];
    expect(lobby.is_public).toBe(false);
    expect(lobby.invite_code).toMatch(/^[A-Z2-9]{6}$/);
    expect(lobby.invite_code).not.toBe(listedCode);
    expect(lastEmittedPayload(friend, 'lobby:state')).toMatchObject({ inviteCode: lobby.invite_code, isPublic: false });

    expect(await stranger.triggerWithAck('lobby:join_by_code', { inviteCode: listedCode })).toMatchObject({ ok: false, code: 'LOBBY_NOT_FOUND' });
    expect(listMembers(lobby.id).map((member) => member.user_id)).toEqual(['vis-host', 'vis-friend']);
    expect(await invited.triggerWithAck('lobby:join_by_code', { inviteCode: lobby.invite_code! })).toMatchObject({ ok: true });
  });

  it('a settings change that cannot be read is refused out loud', async () => {
    const host = createSocket('invalid-host');
    await host.trigger('lobby:create', { mode: 'friendly', isPublic: true });
    await host.trigger('lobby:update_settings', { gameMode: 'no_such_game', isPublic: false });
    expect(lastEmittedPayload(host, 'error')).toMatchObject({ code: 'INVALID_SETTINGS' });
  });

  describe('removing a player', () => {
    const HOST = '10000000-0000-4000-8000-000000000001';
    const GUEST = '10000000-0000-4000-8000-000000000002';
    const OTHER = '10000000-0000-4000-8000-000000000003';
    async function roomOfThree() {
      const [host, guest, other] = [HOST, GUEST, OTHER].map((id) => createSocket(id));
      const created = await host.triggerWithAck<LobbyCreateResult>('lobby:create', { mode: 'friendly', isPublic: false });
      const code = created?.ok ? created.inviteCode! : '';
      await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code });
      await other.triggerWithAck('lobby:join_by_code', { inviteCode: code });
      return { host, guest, other, code, lobby: [...store.lobbies.values()][0] };
    }
    // Room ids repeat between tests here; without Redis the removals live in this process.
    afterEach(async () => { for (const id of store.lobbies.keys()) await clearKicked(id, GUEST); });
    const seated = (lobbyId: string) => listMembers(lobbyId).map((member) => member.user_id);

    it('the host removes a player, who is told, detached and cannot come back with the code', async () => {
      const { host, guest, other, code, lobby } = await roomOfThree();
      expect(guest.data.lobbyId).toBe(lobby.id);
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toEqual({ ok: true });
      expect(seated(lobby.id)).toEqual([HOST, OTHER]);
      expect(lastEmittedPayload(guest, 'lobby:kicked')).toEqual({ lobbyId: lobby.id });
      expect(guest.data.lobbyId).toBeUndefined();
      await vi.waitFor(() => expect(lastEmittedPayload(other, 'lobby:state')).toMatchObject({ members: [{ userId: HOST }, { userId: OTHER }] }));
      expect(await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code })).toMatchObject({ ok: false, code: 'LOBBY_KICKED', retryable: false });
      expect(seated(lobby.id)).toEqual([HOST, OTHER]);
      // Removed again (the host's other tab): refused, and it does not let the player back in.
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toMatchObject({ ok: false, code: 'NOT_MEMBER' });
      expect(await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code })).toMatchObject({ ok: false, code: 'LOBBY_KICKED' });
      // Only from this room; and trying the old link does not cost the player their own.
      expect(await guest.triggerWithAck('lobby:create', { mode: 'friendly', isPublic: false })).toMatchObject({ ok: true });
      const own = guest.data.lobbyId!;
      expect(own).not.toBe(lobby.id);
      expect(await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code })).toMatchObject({ ok: false, code: 'LOBBY_KICKED' });
      expect(seated(own)).toEqual([GUEST]);
    });

    it('removes the player for a client that asks for no answer too', async () => {
      const { host, lobby } = await roomOfThree();
      await host.trigger('lobby:kick', { userId: GUEST });
      expect(seated(lobby.id)).toEqual([HOST, OTHER]);
    });

    it('a failed clean-up step does not stop the others: the unanswered invitation is still called off', async () => {
      const { lobbyChallengeInvitationsRepo } = await import('../../src/modules/lobbies/lobby-challenge-invitations.repo.js');
      const { host, lobby } = await roomOfThree();
      const { lobbiesRepo } = await import('../../src/modules/lobbies/lobbies.repo.js');
      const cancel = vi.mocked(lobbyChallengeInvitationsRepo.cancelPendingToLobby);
      cancel.mockClear();
      vi.mocked(lobbiesRepo.removeMemberAsHost).mockImplementationOnce(async () => {
        store.members.set(lobby.id, listMembers(lobby.id).filter((member) => member.user_id !== GUEST));
        // Counting the members is the first read of the mode step, and nothing before it counts them.
        vi.mocked(lobbiesRepo.countMembers).mockClear().mockRejectedValueOnce(new Error('connection lost'));
        return 'removed';
      });
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toEqual({ ok: true });
      await expect(vi.mocked(lobbiesRepo.countMembers).mock.results[0]?.value).rejects.toThrow('connection lost');
      expect(cancel).toHaveBeenCalledWith(lobby.id, GUEST);
    });

    it('a removal that fails halfway bars only a player who really lost the seat', async () => {
      const { host, guest, code, lobby } = await roomOfThree();
      const { lobbiesRepo } = await import('../../src/modules/lobbies/lobbies.repo.js');
      const remove = vi.mocked(lobbiesRepo.removeMemberAsHost);
      remove.mockRejectedValueOnce(new Error('connection lost'));
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toMatchObject({ ok: false, code: 'KICK_FAILED' });
      await guest.triggerWithAck('lobby:leave', {});
      expect(await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code })).toMatchObject({ ok: true });
      // Saved, but the answer was lost.
      remove.mockImplementationOnce(async () => {
        store.members.set(lobby.id, listMembers(lobby.id).filter((member) => member.user_id !== GUEST));
        throw new Error('connection lost');
      });
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toMatchObject({ ok: false, code: 'KICK_FAILED' });
      expect(await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code })).toMatchObject({ ok: false, code: 'LOBBY_KICKED' });
    });

    it('only the host, only someone else who is in the room, only before the start', async () => {
      const { host, guest, code, lobby } = await roomOfThree();
      expect(await guest.triggerWithAck('lobby:kick', { userId: OTHER })).toMatchObject({ ok: false, code: 'NOT_HOST' });
      expect(await host.triggerWithAck('lobby:kick', { userId: HOST })).toMatchObject({ ok: false, code: 'SAME_USER' });
      expect(await host.triggerWithAck('lobby:kick', { userId: 'nobody' })).toMatchObject({ ok: false, code: 'NOT_MEMBER' });
      lobby.status = 'active';
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toMatchObject({ ok: false, code: 'LOBBY_NOT_WAITING' });
      lobby.status = 'waiting';
      expect(seated(lobby.id)).toEqual([HOST, GUEST, OTHER]);

      // Left a moment before the host pressed Remove: refused, and free to come back.
      await guest.triggerWithAck('lobby:leave', {});
      expect(await host.triggerWithAck('lobby:kick', { userId: GUEST })).toMatchObject({ ok: false, code: 'NOT_MEMBER' });
      expect(await guest.triggerWithAck('lobby:join_by_code', { inviteCode: code })).toMatchObject({ ok: true });
    });
  });

  it('stores the selected category when random is disabled for friendly settings', async () => {
    const host = createSocket('manual-host');
    const categoryId = '11111111-1111-4111-8111-111111111111';

    await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    await host.trigger('lobby:update_settings', {
      gameMode: 'friendly_possession',
      friendlyRandom: false,
      friendlyCategoryAId: categoryId,
    });

    const lobby = [...store.lobbies.values()][0];
    expect(store.lobbies.get(lobby.id)?.game_mode).toBe('friendly_possession');
    expect(store.lobbies.get(lobby.id)?.friendly_random).toBe(false);
    expect(store.lobbies.get(lobby.id)?.friendly_category_a_id).toBe(categoryId);
    expect(store.lobbies.get(lobby.id)?.friendly_category_b_id).toBeNull();
  });

  it('does not start party quiz until all lobby players are ready', async () => {
    const host = createSocket('start-host');
    const guestA = createSocket('start-a');
    const guestB = createSocket('start-b');
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    const { lobbiesService } = await import('../../src/modules/lobbies/lobbies.service.js');
    const { beginMatchForLobby } = await import('../../src/realtime/services/match-realtime.service.js');

    vi.mocked(lobbiesService.selectRandomCategories).mockResolvedValue([{ id: 'cat-party' }] as never);
    vi.mocked(matchesService.createMatchFromLobby).mockResolvedValue({
      match: { id: 'match-party' } as never,
      playerIds: ['start-host', 'start-a', 'start-b'],
      variant: 'friendly_party_quiz',
    });
    vi.mocked(beginMatchForLobby).mockResolvedValue(undefined);

    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    await guestA.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });
    await guestB.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });

    await host.trigger('lobby:ready', { ready: true });
    await guestA.trigger('lobby:ready', { ready: true });
    await host.trigger('lobby:start');

    const notReadyError = host.emitted.find(
      (entry) =>
        entry.event === 'error' &&
        (entry.payload as { code?: string }).code === 'LOBBY_NOT_READY'
    );
    expect(notReadyError).toBeDefined();
    expect(vi.mocked(matchesService.createMatchFromLobby)).not.toHaveBeenCalled();

    await guestB.trigger('lobby:ready', { ready: true });
    await host.trigger('lobby:start');

    expect(vi.mocked(matchesService.createMatchFromLobby)).toHaveBeenCalledWith({
      lobbyId: expect.any(String),
      mode: 'friendly',
      variant: 'friendly_party_quiz',
      hostUserId: 'start-host',
      categoryAId: expect.any(String),
      categoryBId: null,
    });
    expect(vi.mocked(lobbiesService.selectRandomCategories)).toHaveBeenCalledWith(1, 10, 'mcq', expect.any(Array));
    expect(vi.mocked(beginMatchForLobby)).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      'match-party'
    );
  });

  it('keeps 2-player friendly host start on the possession variant', async () => {
    const host = createSocket('duel-host');
    const guest = createSocket('duel-guest');
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    const { lobbiesService } = await import('../../src/modules/lobbies/lobbies.service.js');
    const { beginMatchForLobby } = await import('../../src/realtime/services/match-realtime.service.js');

    vi.mocked(lobbiesService.selectRandomCategories).mockResolvedValue([{ id: 'cat-duel' }] as never);
    vi.mocked(matchesService.createMatchFromLobby).mockResolvedValue({
      match: { id: 'match-duel' } as never,
      playerIds: ['duel-host', 'duel-guest'],
      variant: 'friendly_possession',
    });
    vi.mocked(beginMatchForLobby).mockResolvedValue(undefined);

    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    await guest.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });
    await host.trigger('lobby:ready', { ready: true });
    await guest.trigger('lobby:ready', { ready: true });
    await host.trigger('lobby:start');

    expect(vi.mocked(matchesService.createMatchFromLobby)).toHaveBeenCalledWith({
      lobbyId: expect.any(String),
      mode: 'friendly',
      variant: 'friendly_possession',
      hostUserId: 'duel-host',
      categoryAId: expect.any(String),
      categoryBId: null,
    });
    expect(vi.mocked(lobbiesService.selectRandomCategories)).toHaveBeenCalledWith(1, 5, 'possession', expect.any(Array));
    expect(vi.mocked(beginMatchForLobby)).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      'match-duel'
    );
  });

  it('revalidates readiness after a slow start-lock handoff', async () => {
    const host = createSocket('stale-ready-host');
    const guest = createSocket('stale-ready-guest');
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');
    const { lobbiesService } = await import('../../src/modules/lobbies/lobbies.service.js');

    vi.mocked(lobbiesService.selectRandomCategories).mockResolvedValue([{ id: 'cat-stale-ready' }] as never);
    const created = await host.triggerWithAck<LobbyCreateResult>('lobby:create', {
      mode: 'friendly',
    });
    if (!created?.ok || !created.inviteCode || !created.lobbyId) {
      throw new Error('Expected lobby creation to succeed');
    }
    await guest.trigger('lobby:join_by_code', { inviteCode: created.inviteCode });
    await host.trigger('lobby:ready', { ready: true });
    await guest.trigger('lobby:ready', { ready: true });

    const lockKey = `lock:lobby:${created.lobbyId}`;
    lockStore.set(lockKey, 'competing-ready-handler');
    const changeReadiness = setTimeout(() => {
      const members = store.members.get(created.lobbyId!) ?? [];
      const guestMember = members.find((member) => member.user_id === 'stale-ready-guest');
      if (guestMember) guestMember.is_ready = false;
      lockStore.delete(lockKey);
    }, 1_500);
    try {
      await host.trigger('lobby:start');
    } finally {
      clearTimeout(changeReadiness);
      lockStore.delete(lockKey);
    }

    expect(host.emitted.some((entry) =>
      entry.event === 'error' &&
      (entry.payload as { code?: string }).code === 'LOBBY_NOT_READY'
    )).toBe(true);
    expect(vi.mocked(matchesService.createMatchFromLobby)).not.toHaveBeenCalled();
  });

  it('blocks friendly start when selected categories are insufficient (manual mode)', async () => {
    const host = createSocket('host-sel');
    const guest = createSocket('guest-sel');
    const { categoriesRepo } = await import('../../src/modules/categories/categories.repo.js');
    const { lobbiesRepo } = await import('../../src/modules/lobbies/lobbies.repo.js');
    const { matchesService } = await import('../../src/modules/matches/matches.service.js');

    const createdState = await (async () => {
      const promise = waitForEvent<{ inviteCode: string }>(host, 'lobby:state');
      await host.trigger('lobby:create', { mode: 'friendly', isPublic: false });
      return promise;
    })();

    await guest.trigger('lobby:join_by_code', { inviteCode: createdState.inviteCode });

    const lobby = [...store.lobbies.values()][0];
    lobby.friendly_random = false;
    lobby.friendly_category_a_id = '11111111-1111-4111-8111-111111111111';
    lobby.game_mode = 'friendly_possession';
    store.lobbies.set(lobby.id, lobby);

    vi.mocked(categoriesRepo.listByIds).mockResolvedValueOnce([
      { id: lobby.friendly_category_a_id } as never,
    ]);
    vi.mocked(lobbiesRepo.listValidCategoryIds).mockResolvedValueOnce([]);

    await host.trigger('lobby:ready', { ready: true });
    await guest.trigger('lobby:ready', { ready: true });
    await host.trigger('lobby:start');

    const errorEvent = host.emitted.find(
      (entry) =>
        entry.event === 'error' &&
        (entry.payload as { code?: string }).code === 'INSUFFICIENT_CATEGORIES'
    );
    expect(errorEvent).toBeDefined();
    expect(vi.mocked(lobbiesRepo.listValidCategoryIds)).toHaveBeenCalledWith(
      [lobby.friendly_category_a_id],
      5,
      'possession'
    );
    expect(vi.mocked(matchesService.createMatchFromLobby)).not.toHaveBeenCalled();
  });
});
