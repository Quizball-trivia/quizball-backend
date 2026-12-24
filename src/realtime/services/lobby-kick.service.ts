import { logger } from '../../core/logger.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { clearKicked, markKicked } from '../lobby-kicks.js';
import { emitLobbyStateSettled, syncFriendlyLobbyModeForMemberCountLocked } from '../lobby-utils.js';
import { releaseLock } from '../locks.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { LobbyKickResult } from '../socket.types.js';
import { allowDuelOperation } from './duel-rate-limit.service.js';
import { acquireLobbyLockWithRetry, resolveLobbyId } from './lobby-lifecycle.helpers.js';
import { removeUserFromLobbySockets } from './lobby-membership.helpers.js';
import { userSessionGuardService } from './user-session-guard.service.js';

const LOCK_WAIT_MS = 3500;

type Failure = Extract<LobbyKickResult, { ok: false }>;
const fail = (code: Failure['code'], message: string): Failure => ({ ok: false, code, message });

const REFUSED: Record<'not_member' | 'not_host' | 'not_waiting', Failure> = {
  not_member: fail('NOT_MEMBER', 'That player is not in the room'),
  not_host: fail('NOT_HOST', 'Only the host can remove a player'),
  not_waiting: fail('LOBBY_NOT_WAITING', 'Players can be removed only before the match starts'),
};

/**
 * The host of a waiting friend room removes another member. The player cannot come back to this room by its code or
 * link; a new invitation from the host lets them in again.
 */
export async function kickLobbyMember(io: QuizballServer, socket: QuizballSocket, payload: { lobbyId?: string; userId: string }): Promise<LobbyKickResult> {
  const lobbyId = resolveLobbyId(socket, payload.lobbyId);
  const hostId = socket.data.user.id;
  const targetId = payload.userId;
  if (!lobbyId) return fail('NOT_IN_LOBBY', 'You are not in a lobby');
  if (targetId === hostId) return fail('SAME_USER', 'You cannot remove yourself');
  if (!(await allowDuelOperation(hostId, 'sync', 'room'))) return fail('RATE_LIMITED', 'Too many changes. Please slow down.');

  const lock = await acquireLobbyLockWithRetry(lobbyId, 3000, LOCK_WAIT_MS);
  if (!lock.acquired || !lock.token) return fail('LOBBY_BUSY', 'The room is busy. Please retry.');
  try {
    const lobby = await lobbiesRepo.getById(lobbyId);
    if (!lobby) return fail('NOT_IN_LOBBY', 'Lobby not found');
    if (lobby.mode !== 'friendly') return fail('NOT_FRIENDLY', 'Players can be removed only from friend rooms');
    if (lobby.host_user_id !== hostId) return REFUSED.not_host;
    if (lobby.status !== 'waiting') return REFUSED.not_waiting;

    // Barred first: the player's page asks for the room again the moment it loses its seat.
    await markKicked(lobbyId, targetId);
    let outcome: Awaited<ReturnType<typeof lobbiesRepo.removeMemberAsHost>>;
    try {
      outcome = await lobbiesRepo.removeMemberAsHost(lobbyId, hostId, targetId);
    } catch (error) {
      await clearKicked(lobbyId, targetId).catch(() => undefined);
      throw error;
    }
    if (outcome !== 'removed') {
      // Someone who left on their own is not barred by a removal that did not happen.
      await clearKicked(lobbyId, targetId);
      return REFUSED[outcome];
    }
    logger.info({ lobbyId, hostId, targetId }, 'Lobby member removed by the host');

    // Removed for good from here on: what follows only tells the screens, and must not turn into a failure.
    try {
      // Ahead of the session update, so the player's page knows why its room went away.
      io.to(`user:${targetId}`).emit('lobby:kicked', { lobbyId });
      await removeUserFromLobbySockets(io, lobbyId, targetId);
      await syncFriendlyLobbyModeForMemberCountLocked(lobbyId);
    } catch (error) {
      logger.warn({ err: error, lobbyId, targetId }, 'Lobby kick: room clean-up failed');
    }
    void emitLobbyStateSettled(io, lobbyId, { operation: 'lobby:kick' });
    void userSessionGuardService.emitState(io, targetId).catch((error: unknown) => {
      logger.warn({ err: error, lobbyId, targetId }, 'Lobby kick: session state not delivered');
    });
    return { ok: true };
  } finally {
    try {
      await releaseLock(`lock:lobby:${lobbyId}`, lock.token);
    } catch (error) {
      logger.warn({ err: error, lobbyId }, 'Lobby kick lock release failed');
    }
  }
}
