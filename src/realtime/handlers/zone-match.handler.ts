import { z } from 'zod';
import { logger } from '../../core/logger.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { zoneMatchMatchmakingService } from '../services/zone-match-matchmaking.service.js';
import { zoneMatchRematchService } from '../services/zone-match-rematch.service.js';
import { allowDuelOperation, type DuelOperation } from '../services/duel-rate-limit.service.js';
import { socketIpBucket } from '../socket-auth.js';

/** Zone match (Ranked 2.0 beta) queue events; the match itself runs on the ordinary room:* pipeline. */

const id = z.string().min(1).max(64);
/** A newer screen names each start attempt (its own id); an older one sends nothing. */
/** A tab from before helplines were removed may still send its picks: accepted and ignored. */
const searchStartSchema = z.object({ attemptId: id, resume: z.boolean().optional(), helplines: z.array(z.string().max(32)).max(8).optional() }).strict().optional();
/**
 * '*' cancels whatever search the user has (a screen that left before its searching ack knows no search id). A newer
 * screen also names its attempt: then only that attempt is cancelled, and fenced so a start still in flight never queues.
 */
const searchCancelSchema = z.object({ searchId: id, attemptId: id.optional() }).strict();
const rematchSchema = z.object({ matchId: z.string().uuid(), action: z.enum(['look', 'ask', 'leave']) }).strict();
const searchSyncSchema = z.object({ searchId: id.nullable().optional(), attemptId: id.optional() }).strict();

function run(socket: QuizballSocket, event: string, operation: () => Promise<void>): void {
  void operation().catch((error) => {
    logger.error({ error, event, userId: socket.data.user.id }, 'Zone match socket handler failed');
    socket.emit('error', { code: 'ZONE_QUEUE_ERROR', message: 'Ranked 2.0 search failed. Please retry.' });
  });
}

function runLimited(socket: QuizballSocket, event: string, operation: DuelOperation, task: () => Promise<void>): void {
  run(socket, event, async () => {
    if (!(await allowDuelOperation(socket.data.user.id, operation, 'room'))) {
      socket.emit('error', { code: 'ZONE_RATE_LIMITED', message: 'Too many requests. Please slow down.' });
      return;
    }
    await task();
  });
}

export function registerZoneMatchHandlers(io: QuizballServer, socket: QuizballSocket): void {
  socket.on('zone:search_start', (payload?: unknown) => {
    // When this server heard it: an older screen's '*' cancel voids every start heard before it.
    const receivedAt = Date.now();
    const parsed = searchStartSchema.safeParse(payload ?? undefined);
    if (!parsed.success) return;
    const attemptId = parsed.data?.attemptId;
    // 'start' per user plus the per-IP start budget: fresh guest identities share the IP bucket, so a join/leave
    // loop cannot mint bot users faster than an ordinary room start could.
    runLimited(socket, 'zone:search_start', 'start', async () => {
      // (A partner's players are limited by their daily plays, and whole audiences of them share a carrier's address.)
      if (!socket.data.partner && !(await allowDuelOperation(socketIpBucket(socket), 'start_ip', 'room'))) {
        socket.emit('error', { code: 'ZONE_RATE_LIMITED', message: 'Too many requests. Please slow down.' });
        return;
      }
      await zoneMatchMatchmakingService.handleSearchStart(io, socket, { receivedAt, resume: parsed.data?.resume, ...(attemptId ? { attemptId } : {}) });
    });
  });
  socket.on('zone:search_cancel', (payload) => {
    const parsed = searchCancelSchema.safeParse(payload);
    if (!parsed.success) return;
    const { searchId, attemptId } = parsed.data;
    const at = Date.now();
    run(socket, 'zone:search_cancel', async () => {
      if (searchId === '*' && !attemptId) await zoneMatchMatchmakingService.fenceEveryEarlierStart(socket.data.user.id, at);
      // Cancel rides the cheap sync bucket: it must never be starved by the start budget it does not consume.
      if (!(await allowDuelOperation(socket.data.user.id, 'sync', 'room'))) {
        socket.emit('error', { code: 'ZONE_RATE_LIMITED', message: 'Too many requests. Please slow down.' });
        return;
      }
      await zoneMatchMatchmakingService.handleSearchCancel(io, socket, searchId, attemptId, at);
    });
  });
  // What this server's queue deals (the versions its screens may be dealt).
  socket.on('zone:queue_info', () => {
    runLimited(socket, 'zone:queue_info', 'sync', async () => {
      socket.emit('zone:queue_info', zoneMatchMatchmakingService.queueInfo());
    });
  });
  // Full time: the same two again.
  socket.on('zone:rematch', (payload) => {
    const parsed = rematchSchema.safeParse(payload);
    if (!parsed.success) return;
    const { matchId, action } = parsed.data;
    // Asking may start a match, so it spends what a search start spends.
    runLimited(socket, 'zone:rematch', action === 'ask' ? 'start' : 'sync', async () => {
      if (action === 'ask' && !(await allowDuelOperation(socketIpBucket(socket), 'start_ip', 'room'))) {
        socket.emit('error', { code: 'ZONE_RATE_LIMITED', message: 'Too many requests. Please slow down.' });
        return;
      }
      await zoneMatchRematchService.handle(io, socket, matchId, action);
    });
  });
  // A searching screen that reconnected asks where its search stands.
  socket.on('zone:search_sync', (payload) => {
    const parsed = searchSyncSchema.safeParse(payload);
    if (!parsed.success || (!parsed.data.searchId && !parsed.data.attemptId)) return;
    runLimited(socket, 'zone:search_sync', 'sync', () => zoneMatchMatchmakingService.handleSearchSync(io, socket, parsed.data));
  });
}
