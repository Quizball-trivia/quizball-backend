import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { auctionPacksPaidOn, hostUnlockedAuctionPacks, isFreeAuctionPack, setAuctionPacksChangedListener } from '../../modules/auction/v2/auction2.pack-access.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { emitLobbyStateSettled } from '../lobby-utils.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { resolveLobbyId } from './lobby-lifecycle.helpers.js';
import { dropAuctionPackTheHostCannotPlay } from './lobby-membership.helpers.js';

/** A buyer's own screens learn their packs changed; any waiting Auction room they host re-sends its state. */
export function setAuctionPacksRealtimeServer(io: QuizballServer): void {
  setAuctionPacksChangedListener((userId) => {
    void (async () => {
      const packs = await hostUnlockedAuctionPacks(userId);
      io.to(`user:${userId}`).emit('auction:packs_changed', { packs });
      const hosted = (await lobbiesRepo.listOpenLobbiesForUser(userId))
        .filter((lobby) => lobby.host_user_id === userId && lobby.status === 'waiting' && lobby.game_mode === 'auction');
      // A pack taken back (refund) leaves the room's pick: dropped, so nobody readies or starts on it.
      await Promise.all(hosted.map(async (lobby) => {
        await dropAuctionPackTheHostCannotPlay(lobby.id, userId);
        await emitLobbyStateSettled(io, lobby.id, { operation: 'auction:packs_changed' });
      }));
    })().catch((error: unknown) => logger.warn({ err: error, userId }, 'Auction packs change not pushed'));
  });
}

export const auctionPackAskSchema = z.object({
  lobbyId: z.string().uuid().optional(),
  pack: z.string().regex(/^[a-z0-9-]{1,32}$/),
}).strict();

const ASK_GAP_MS = 10_000;
const lastAsk = new Map<string, number>();

export type AuctionPackAskResult = 'sent' | 'wait' | 'refused';

/** A member who is not the host asks the host to unlock a pack: everyone in the room sees the ask. */
export async function askHostForAuctionPack(io: QuizballServer, socket: QuizballSocket, payload: z.infer<typeof auctionPackAskSchema>): Promise<AuctionPackAskResult> {
  const lobbyId = resolveLobbyId(socket, payload.lobbyId);
  if (!lobbyId || !auctionPacksPaidOn() || isFreeAuctionPack(payload.pack)) return 'refused';
  const userId = socket.data.user.id;
  const now = Date.now();
  const previous = lastAsk.get(userId);
  if (now - (previous ?? 0) < ASK_GAP_MS) return 'wait';
  // Reserved before the reads, so two asks at once send one; given back if this one is refused.
  lastAsk.set(userId, now);
  if (lastAsk.size > 5_000) for (const [id, at] of lastAsk) if (now - at >= ASK_GAP_MS) lastAsk.delete(id);
  const refuse = (): AuctionPackAskResult => {
    if (lastAsk.get(userId) === now) {
      if (previous === undefined) lastAsk.delete(userId);
      else lastAsk.set(userId, previous);
    }
    return 'refused';
  };

  let member: { nickname: string | null } | undefined;
  try {
    const lobby = await lobbiesRepo.getById(lobbyId);
    if (!lobby || lobby.status !== 'waiting' || lobby.game_mode !== 'auction' || lobby.host_user_id === userId) return refuse();
    member = (await lobbiesRepo.listMembersWithUser(lobbyId)).find((row) => row.user_id === userId);
  } catch (error) {
    refuse();
    throw error;
  }
  if (!member) return refuse();
  io.to(`lobby:${lobbyId}`).emit('lobby:auction_pack_asked', { lobbyId, pack: payload.pack, userId, username: member.nickname ?? 'Player' });
  return 'sent';
}
