import { logger } from '../../core/logger.js';
import { auction2FriendlyOptionsSchema } from '../../modules/auction/v2/auction2.friendly.js';
import { usableAuctionPacks } from '../../modules/auction/v2/auction2.pack-access.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { emitLobbyStateSettled } from '../lobby-utils.js';
import { releaseLock } from '../locks.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { LobbyTransferHostResult } from '../socket.types.js';
import { allowDuelOperation } from './duel-rate-limit.service.js';
import { acquireLobbyLockWithRetry, resolveLobbyId } from './lobby-lifecycle.helpers.js';

const LOCK_WAIT_MS = 3500;

type Failure = Extract<LobbyTransferHostResult, { ok: false }>;
const fail = (code: Failure['code'], message: string): Failure => ({ ok: false, code, message });

const REFUSED: Record<'not_member' | 'away' | 'not_host' | 'not_waiting' | 'expired', Failure> = {
  not_member: fail('NOT_MEMBER', 'That player is not in the room'),
  away: fail('MEMBER_AWAY', 'That player is not connected right now'),
  not_host: fail('NOT_HOST', 'Only the host can choose a new host'),
  not_waiting: fail('LOBBY_NOT_WAITING', 'The host can change only before the match starts'),
  expired: fail('EXPIRED', 'This request came too late'),
};

/**
 * The host of a waiting friend room makes another member the host. The room's game and options stay; an Auction pack
 * the new host may not play is dropped from the options (the room then plays a pack the new host can), so the room
 * never shows a pick that the start would swap.
 */
export async function transferLobbyHost(io: QuizballServer, socket: QuizballSocket, payload: { lobbyId?: string; toUserId: string; deadlineAt?: number }): Promise<LobbyTransferHostResult> {
  const lobbyId = resolveLobbyId(socket, payload.lobbyId);
  const userId = socket.data.user.id;
  if (!lobbyId) return fail('NOT_IN_LOBBY', 'You are not in a lobby');
  if (payload.toUserId === userId) return fail('SAME_USER', 'You are already the host');
  if (!(await allowDuelOperation(userId, 'sync', 'room'))) return fail('RATE_LIMITED', 'Too many changes. Please slow down.');

  const lock = await acquireLobbyLockWithRetry(lobbyId, 3000, LOCK_WAIT_MS);
  if (!lock.acquired || !lock.token) return fail('LOBBY_BUSY', 'The room is busy. Please retry.');
  try {
    const lobby = await lobbiesRepo.getById(lobbyId);
    if (!lobby) return fail('NOT_IN_LOBBY', 'Lobby not found');
    if (lobby.mode !== 'friendly') return fail('NOT_FRIENDLY', 'Only friend rooms can change host');
    if (lobby.host_user_id !== userId) return REFUSED.not_host;
    if (lobby.status !== 'waiting') return REFUSED.not_waiting;

    // Delivered after the page stopped waiting (a connection that queued it): the player was told it failed.
    if (payload.deadlineAt !== undefined && Date.now() > payload.deadlineAt) return fail('EXPIRED', 'This request came too late');
    const members = await lobbiesRepo.listMembersWithUser(lobbyId);
    const newHost = members.find((member) => member.user_id === payload.toUserId);
    if (!newHost) return REFUSED.not_member;
    // Resolved before the write so host, pack and Ready change in one transaction.
    const usable = lobby.game_mode === 'auction' ? await usableAuctionPacks(payload.toUserId, newHost.is_guest === true) : null;
    const outcome = await lobbiesRepo.transferHost(lobbyId, userId, payload.toUserId, (gameMode, roomOptions) => {
      if (gameMode !== 'auction' || !usable) return undefined;
      const parsed = auction2FriendlyOptionsSchema.safeParse(roomOptions ?? {});
      if (!parsed.success || !parsed.data.pack || usable(parsed.data.pack)) return undefined;
      const { pack: _dropped, ...rest } = parsed.data;
      return rest;
    }, payload.deadlineAt);
    if (outcome !== 'ok') return REFUSED[outcome];

    logger.info({ lobbyId, fromUserId: userId, toUserId: payload.toUserId }, 'Lobby host handed over');
    // Committed: answered now; the room is told after (a slow or retried broadcast must not outlast the caller's wait).
    void announceHostChange(io, lobbyId, userId, payload.toUserId, newHost.nickname ?? 'Player');
    return { ok: true };
  } finally {
    try {
      await releaseLock(`lock:lobby:${lobbyId}`, lock.token);
    } catch (error) {
      logger.warn({ err: error, lobbyId }, 'Host transfer lock release failed');
    }
  }
}

async function announceHostChange(io: QuizballServer, lobbyId: string, fromUserId: string, toUserId: string, username: string): Promise<void> {
  try {
    await emitLobbyStateSettled(io, lobbyId, { operation: 'lobby:transfer_host' });
    // Only while it is still true: a later hand-over announces itself.
    if ((await lobbiesRepo.getById(lobbyId))?.host_user_id !== toUserId) return;
    io.to(`lobby:${lobbyId}`).emit('lobby:host_changed', { lobbyId, fromUserId, toUserId, username });
  } catch (error) {
    logger.warn({ err: error, lobbyId }, 'Host change not announced');
  }
}
