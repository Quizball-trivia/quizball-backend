import { logger } from '../../core/logger.js';
import { auction2FriendlyOptionsSchema } from '../../modules/auction/v2/auction2.friendly.js';
import { usableAuctionPacks } from '../../modules/auction/v2/auction2.pack-access.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { emitLobbyState } from '../lobby-utils.js';
import { releaseLock } from '../locks.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { LobbyTransferHostResult } from '../socket.types.js';
import { allowDuelOperation } from './duel-rate-limit.service.js';
import { acquireLobbyLockWithRetry, resolveLobbyId } from './lobby-lifecycle.helpers.js';

const LOCK_WAIT_MS = 3500;

type Failure = Extract<LobbyTransferHostResult, { ok: false }>;
const fail = (code: Failure['code'], message: string): Failure => ({ ok: false, code, message });

const REFUSED: Record<'not_member' | 'away' | 'not_host' | 'not_waiting', Failure> = {
  not_member: fail('NOT_MEMBER', 'That player is not in the room'),
  away: fail('MEMBER_AWAY', 'That player is not connected right now'),
  not_host: fail('NOT_HOST', 'Only the host can choose a new host'),
  not_waiting: fail('LOBBY_NOT_WAITING', 'The host can change only before the match starts'),
};

/**
 * The host of a waiting friend room makes another member the host. The room's game and options stay; an Auction pack
 * the new host may not play is dropped from the options (the room then plays a pack the new host can), so the room
 * never shows a pick that the start would swap.
 */
export async function transferLobbyHost(io: QuizballServer, socket: QuizballSocket, payload: { lobbyId?: string; toUserId: string }): Promise<LobbyTransferHostResult> {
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

    const outcome = await lobbiesRepo.transferHost(lobbyId, userId, payload.toUserId);
    if (outcome !== 'ok') return REFUSED[outcome];

    const members = await lobbiesRepo.listMembersWithUser(lobbyId);
    const newHost = members.find((member) => member.user_id === payload.toUserId);
    if (lobby.game_mode === 'auction') {
      const parsed = auction2FriendlyOptionsSchema.safeParse(lobby.room_options ?? {});
      const pack = parsed.success ? parsed.data.pack : undefined;
      if (parsed.success && pack && !(await usableAuctionPacks(payload.toUserId, newHost?.is_guest === true))(pack)) {
        const { pack: _dropped, ...rest } = parsed.data;
        await lobbiesRepo.setFootballGridOptions(lobbyId, rest, 'auction');
      }
    }

    logger.info({ lobbyId, fromUserId: userId, toUserId: payload.toUserId }, 'Lobby host handed over');
    await emitLobbyState(io, lobbyId, { operation: 'lobby:transfer_host' });
    io.to(`lobby:${lobbyId}`).emit('lobby:host_changed', {
      lobbyId,
      fromUserId: userId,
      toUserId: payload.toUserId,
      username: newHost?.nickname ?? 'Player',
    });
    return { ok: true };
  } finally {
    await releaseLock(`lock:lobby:${lobbyId}`, lock.token);
  }
}
