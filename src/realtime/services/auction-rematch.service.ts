import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '../../core/logger.js';
import { auction2FriendlyOptionsSchema } from '../../modules/auction/v2/auction2.friendly.js';
import { usableAuctionPacks } from '../../modules/auction/v2/auction2.pack-access.js';
import { auction2StateStore } from '../../modules/auction/v2/auction2-state.store.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { emitLobbyState } from '../lobby-utils.js';
import { acquireLock, releaseLock } from '../locks.js';
import { getRedisClient } from '../redis.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { createLobby, joinByCode } from './lobby-commands.service.js';

/**
 * The new room is set as the one the match was played from: the rules its host chose, and his pack unless the new host
 * may not play it. Best effort: a room with the default rules is better than no rematch.
 */
async function carryTableOver(io: QuizballServer, fromLobbyId: string | undefined, toLobbyId: string, host: { id: string; is_guest?: boolean | null }): Promise<void> {
  if (!fromLobbyId) return;
  try {
    const from = await lobbiesRepo.getById(fromLobbyId);
    const parsed = from?.game_mode === 'auction' && from.room_options ? auction2FriendlyOptionsSchema.safeParse(from.room_options) : null;
    if (!parsed?.success) return;
    const { pack, ...rules } = parsed.data;
    const options = pack && (await usableAuctionPacks(host.id, host.is_guest === true))(pack) ? { pack, ...rules } : rules;
    if (Object.keys(options).length === 0) return;
    if (await lobbiesRepo.setFootballGridOptions(toLobbyId, options, 'auction', { hostId: host.id, previous: null })) await emitLobbyState(io, toLobbyId);
  } catch (error) {
    logger.warn({ err: error, fromLobbyId, toLobbyId }, 'Auction rematch: the settings of the last room were not carried over');
  }
}

/** Only players opting in move to the new table. Use normal room commands for all entry checks. */
export async function auctionRematch(io: QuizballServer, socket: QuizballSocket, matchId: string): Promise<string | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return null;
  const match = await auction2StateStore.load(matchId);
  if (match?.origin !== 'lobby' || match.phase !== 'finished' ||
      !match.seats.some(seat => !seat.isBot && seat.userId === socket.data.user.id)) return null;

  const key = `auction2:rematch:${matchId}`;
  const lockKey = `lock:${key}`;
  const waitingCode = async (id: string | null) => {
    if (!id) return null;
    const room = await lobbiesRepo.getById(id);
    return room?.status === 'waiting' && room.game_mode === 'auction' ? room.invite_code : null;
  };

  // A previous rematch may already have started or closed. Recheck the pointer under
  // the same lock as initial creation so late players still get a single table.
  // Reserve part of the client's 10-second acknowledgement window for the lobby join.
  const started = Date.now();
  for (let attempt = 0; attempt <= 50 && Date.now() - started < 5_000; attempt++) {
    let code = await waitingCode(await redis.get(key));
    if (!code) {
      const lock = await acquireLock(lockKey, 15000);
      if (!lock.acquired || !lock.token) {
        if (attempt < 50) await delay(100);
        continue;
      }
      try {
        code = await waitingCode(await redis.get(key));
        if (!code) {
          // The final state reaches clients before rewards persist and the old lobby closes.
          // Only the creator waits here. Other players follow the published room pointer.
          if (match.sourceLobbyId) {
            for (let poll = 0; ; poll++) {
              const source = await lobbiesRepo.getById(match.sourceLobbyId);
              if (!source || source.status === 'closed') break;
              if (poll >= 30 || Date.now() - started >= 3_000) return null;
              await delay(100);
            }
          }
          const created = await createLobby(io, socket, {
            mode: 'friendly', gameMode: 'auction', isPublic: false, correlationId: randomUUID(),
          });
          if (!created.ok || !created.lobbyId) return null;
          await carryTableOver(io, match.sourceLobbyId, created.lobbyId, socket.data.user);
          await redis.set(key, created.lobbyId, { EX: 1800 });
          return created.inviteCode;
        }
      } finally {
        await releaseLock(lockKey, lock.token);
      }
    }
    const correlationId = randomUUID();
    let joined = await joinByCode(io, socket, code, correlationId);
    if (!joined.ok && joined.retryable && joined.code === 'TRANSITION_IN_PROGRESS' && Date.now() - started < 5_000) {
      await delay(100);
      joined = await joinByCode(io, socket, code, correlationId);
    }
    return joined.ok ? joined.inviteCode : null;
  }
  return null;
}
