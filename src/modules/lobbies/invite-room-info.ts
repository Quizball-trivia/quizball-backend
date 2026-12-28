import { logger } from '../../core/logger.js';
import type { LobbyJoinRoomInfo } from '../../realtime/socket.types.js';
import { lobbiesRepo } from './lobbies.repo.js';

export const UNKNOWN_ROOM: LobbyJoinRoomInfo = { roomState: 'unknown', gameMode: null, duelGame: null, roomGame: null, hostNickname: null };

/** The room behind an invite code, for the invite page and for a refused join; a failed lookup is an unknown room. */
export async function describeInviteRoom(inviteCode: string): Promise<LobbyJoinRoomInfo> {
  try {
    const row = await lobbiesRepo.findFriendlyRoomByInviteCode(inviteCode);
    if (!row) return UNKNOWN_ROOM;
    // Classic closes its waiting lobby on handoff, while its linked match is still playing.
    const roomState = row.status === 'active' || row.has_active_match ? 'in_progress' : row.status === 'waiting' ? 'open' : 'ended';
    return { roomState, gameMode: row.game_mode, duelGame: row.duel_game, roomGame: row.room_game ?? null, hostNickname: row.host_nickname };
  } catch (error) {
    logger.warn({ error, inviteCode: `${inviteCode.slice(0, 2)}***` }, 'Invite room lookup failed');
    return UNKNOWN_ROOM;
  }
}
