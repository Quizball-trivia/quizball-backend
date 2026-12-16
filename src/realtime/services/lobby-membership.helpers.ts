import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { logger } from '../../core/logger.js';
import { auction2FriendlyOptionsSchema } from '../../modules/auction/v2/auction2.friendly.js';
import { usableAuctionPacks } from '../../modules/auction/v2/auction2.pack-access.js';
import type { QuizballServer } from '../socket-server.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../locks.js';

const LEAVE_LOCK_TTL_MS = 3000;
const LEAVE_LOCK_WAIT_MS = 8000;
const LEAVE_LOCK_RETRY_MS = 50;

/**
 * A leave that does not come through the room's own commands (session guard, auto-leave) still waits for the room's
 * lock, so it lands wholly before or after a start, a hand-over or a settings change. Still held after the wait (a
 * stuck holder): the leave goes ahead unlocked (logged) rather than stranding the player.
 */
export async function withLobbyLeaveLock<T>(lobbyId: string, work: (locked: boolean) => Promise<T>): Promise<T> {
  const key = `lock:lobby:${lobbyId}`;
  const deadline = Date.now() + LEAVE_LOCK_WAIT_MS;
  // Redis unreachable: the leave still happens (as before this lock existed).
  const tryLock = () => acquireLock(key, LEAVE_LOCK_TTL_MS).catch((error: unknown) => {
    logger.warn({ err: error, lobbyId }, 'Room lock unavailable for a leave');
    return null;
  });
  let lock = await tryLock();
  while (lock && !(lock.acquired && lock.token) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LEAVE_LOCK_RETRY_MS));
    lock = await tryLock();
  }
  if (!lock?.acquired || !lock.token) {
    if (lock) logger.warn({ lobbyId }, 'Leave went ahead without the room lock (still held after the wait)');
    return work(false);
  }
  const token = lock.token;
  const heartbeat = startLockHeartbeat(key, token, LEAVE_LOCK_TTL_MS);
  try {
    return await work(true);
  } finally {
    heartbeat.stop();
    await releaseLock(key, token).catch(() => undefined);
  }
}

/**
 * After a member leaves: a room whose host is gone gets a seated member as host, chosen under the room's locks (the
 * caller's view of who hosts may be stale, e.g. a hand-over landed meanwhile). An Auction pack the new host may not
 * play is dropped, as on a hand-over.
 */
export async function transferHostIfNeeded(lobbyId: string, previousHostId?: string): Promise<void> {
  const nextHostId = await lobbiesRepo.electHostIfAbsent(lobbyId, auctionOptionsForHost(lobbyId));
  if (!nextHostId) return;
  logger.info({ lobbyId, previousHostId, nextHostId }, 'Lobby host replaced after the host left');
}

/** The room's Auction options for a new host: without a pick they may not play, or undefined when nothing changes. */
function auctionOptionsForHost(lobbyId: string) {
  return async (hostUserId: string, gameMode: string | null, roomOptions: unknown): Promise<Record<string, unknown> | undefined> => {
    if (gameMode !== 'auction') return undefined;
    const parsed = auction2FriendlyOptionsSchema.safeParse(roomOptions ?? {});
    if (!parsed.success || !parsed.data.pack) return undefined;
    try {
      const isGuest = (await lobbiesRepo.listMembersWithUser(lobbyId)).find((member) => member.user_id === hostUserId)?.is_guest === true;
      if ((await usableAuctionPacks(hostUserId, isGuest))(parsed.data.pack)) return undefined;
    } catch (error) {
      // Not knowing their packs, the pick stays (the start deals only packs the host can play).
      logger.warn({ err: error, lobbyId, hostUserId }, 'New host packs unreadable; room pick kept');
      return undefined;
    }
    const { pack: _dropped, ...rest } = parsed.data;
    return rest;
  };
}

export async function dropAuctionPackTheHostCannotPlay(lobbyId: string, hostUserId: string): Promise<void> {
  const lobby = await lobbiesRepo.getById(lobbyId);
  if (!lobby || lobby.status !== 'waiting' || lobby.game_mode !== 'auction') return;
  const parsed = auction2FriendlyOptionsSchema.safeParse(lobby.room_options ?? {});
  if (!parsed.success || !parsed.data.pack) return;
  const members = await lobbiesRepo.listMembersWithUser(lobbyId);
  const isGuest = members.find((member) => member.user_id === hostUserId)?.is_guest === true;
  if ((await usableAuctionPacks(hostUserId, isGuest))(parsed.data.pack)) return;
  const { pack: _dropped, ...rest } = parsed.data;
  await lobbiesRepo.setFootballGridOptions(lobbyId, rest, 'auction', { hostId: hostUserId, previous: lobby.room_options as Record<string, unknown> });
}

export interface LobbySocketsLeftPayload {
  lobbyId: string;
  userId: string;
  /** Sockets the sender found in the lobby room but does not own. */
  socketIds: string[];
  /**
   * joined_at (ms) of the membership the sender saw as it detached, null when
   * there was none. Both sides read it from the database, so a rejoin is a
   * membership whose joined_at differs: no app clock is compared with the
   * database clock, and a rejoin in the same millisecond still differs.
   * Absent (never undefined-valued, which the wire would turn into null) when
   * the sender could not read it, and from replicas that predate this field:
   * the identity is then unknown and the leave stands.
   */
  membershipJoinedAtMs?: number | null;
}

// postgres.js hands timestamptz back as a Date although the row types say
// string. Date.parse() would stringify a Date and drop its milliseconds.
function joinedAtMs(value: string | Date): number {
  return new Date(value).getTime();
}

async function readMembershipJoinedAtMs(lobbyId: string, userId: string): Promise<number | null> {
  const member = (await lobbiesRepo.listMembersWithUser(lobbyId)).find((row) => row.user_id === userId);
  return member ? joinedAtMs(member.joined_at) : null;
}

/**
 * Detach the sockets this replica owns from a lobby the player left (the
 * replica-side half of removeUserFromLobbySockets, which leaves the room to
 * this function so the binding and the room move together). The message can
 * land after the player re-joined the lobby; a membership other than the one
 * the sender saw is a new one, and its binding and room are left alone.
 */
export async function applyLocalLobbySocketsLeft(io: QuizballServer, payload: LobbySocketsLeftPayload): Promise<void> {
  const room = `lobby:${payload.lobbyId}`;
  const owned = () => payload.socketIds
    .map((socketId) => io.sockets.sockets.get(socketId))
    .filter((socket): socket is NonNullable<typeof socket> => Boolean(socket));
  // A leave that cannot be checked stands: a socket left bound to, and in the
  // room of, a lobby its player is not in misleads ranked disconnect cleanup,
  // while losing a rejoin to a failing database is the rarer harm.
  const rejoined = async () => {
    if (payload.membershipJoinedAtMs === undefined) return false;
    try {
      return (await lobbiesRepo.listMembersWithUser(payload.lobbyId))
        .some((member) => member.user_id === payload.userId && joinedAtMs(member.joined_at) !== payload.membershipJoinedAtMs);
    } catch (error) {
      logger.warn({ error, lobbyId: payload.lobbyId }, 'Lobby rejoin check failed; the leave stands');
      return false;
    }
  };
  if (owned().length === 0 || await rejoined()) return;
  // Re-read the sockets after the await: one may have moved or gone meanwhile.
  const sockets = owned();
  const cleared = sockets.filter((socket) => socket.data.lobbyId === payload.lobbyId);
  cleared.forEach((socket) => { socket.data.lobbyId = undefined; });
  // A re-join of this lobby that raced the membership read wins: put it back.
  if (await rejoined()) {
    cleared.forEach((socket) => { if (socket.data.lobbyId === undefined) socket.data.lobbyId = payload.lobbyId; });
    return;
  }
  // Checked synchronously as the leaves are issued: a socket re-bound to this
  // lobby while the read was in flight keeps the room it just joined. One bound
  // elsewhere still leaves this room (its binding is not ours to touch).
  await Promise.all(sockets
    .filter((socket) => socket.data.lobbyId !== payload.lobbyId)
    .map((socket) => socket.leave(room)));
}

export async function removeUserFromLobbySockets(io: QuizballServer, lobbyId: string, userId: string): Promise<void> {
  // Read the membership the player is detaching from before the slow
  // fetchSockets round trip, so a rejoin that lands during it reads as a new
  // membership. Only awaited when another replica owns a socket to detach.
  const membershipJoinedAtMs = readMembershipJoinedAtMs(lobbyId, userId);
  membershipJoinedAtMs.catch(() => undefined);
  const sockets = (await io.in(`lobby:${lobbyId}`).fetchSockets()).filter((socket) => socket.data.user.id === userId);
  const remote = sockets.filter((socket) => !io.sockets.sockets.has(socket.id));
  sockets.filter((socket) => !remote.includes(socket)).forEach((socket) => {
    socket.leave(`lobby:${lobbyId}`);
    socket.data.lobbyId = undefined;
  });
  // A RemoteSocket's data is a snapshot and its leave() is unconditional, so a
  // socket on another replica cannot be detached from here: it may have
  // re-joined this lobby since the snapshot. The owning replica clears its
  // binding and leaves the room together, unless the player rejoined (Codex on
  // #1006: a stale lobbyId made ranked disconnect cleanup cancel a live search).
  try {
    if (remote.length > 0) {
      const payload: LobbySocketsLeftPayload = { lobbyId, userId, socketIds: remote.map((socket) => socket.id) };
      try {
        payload.membershipJoinedAtMs = await membershipJoinedAtMs;
      } catch (error) {
        logger.warn({ error, lobbyId, userId }, 'Failed to read the membership being detached; the leave stands unchecked');
      }
      io.serverSideEmit('lobby:sockets_left', payload);
    }
  } catch (error) {
    logger.warn({ error, lobbyId, userId }, 'Failed to forward lobby leave to the owning replica');
  }
}

export async function emitClosedLobbyStateForMode(
  io: QuizballServer,
  lobbyId: string,
  mode: 'friendly' | 'ranked'
): Promise<void> {
  io.to(`lobby:${lobbyId}`).emit('lobby:state', {
    lobbyId,
    mode,
    status: 'closed',
    inviteCode: null,
    displayName: 'Lobby closed',
    isPublic: false,
    hostUserId: '',
    settings: {
      gameMode: mode === 'ranked' ? 'ranked_sim' : 'friendly_possession',
      duelGame: null,
      roomGame: null,
      friendlyRandom: true,
      friendlyCategoryAId: null,
      friendlyCategoryBId: null,
    },
    members: [],
  });
}
