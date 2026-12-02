import { z } from 'zod';
import { logger } from '../../core/logger.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { zoneMatchMatchmakingService } from '../services/zone-match-matchmaking.service.js';
import { allowDuelOperation, type DuelOperation } from '../services/duel-rate-limit.service.js';
import { socketIpBucket } from '../socket-auth.js';
import { ZONE_MATCH_HELPLINE_IDS } from '../../modules/store/store.types.js';

/** Zone match (Ranked 2.0 beta) queue events; the match itself runs on the ordinary room:* pipeline. */

const id = z.string().min(1).max(64);
/** A newer screen names each start attempt (its own id); an older one sends nothing. */
/** Season 3: up to three distinct helpline ids picked before the search (only from a screen the server advertised 5 to). */
const helplinePicksSchema = z.array(z.enum(ZONE_MATCH_HELPLINE_IDS)).max(3).refine((ids) => new Set(ids).size === ids.length, 'helplines must differ');
const searchStartSchema = z.object({ attemptId: id, helplines: helplinePicksSchema.optional() }).strict().optional();
/**
 * '*' cancels whatever search the user has (a screen that left before its searching ack knows no search id). A newer
 * screen also names its attempt: then only that attempt is cancelled, and fenced so a start still in flight never queues.
 */
const searchCancelSchema = z.object({ searchId: id, attemptId: id.optional() }).strict();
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
    if (!parsed.success) {
      // A malformed pick list is refused out loud (a screen that sent one must not sit waiting for an ack).
      const raw = payload as { attemptId?: unknown; helplines?: unknown } | undefined;
      if (raw && typeof raw === 'object' && raw.helplines !== undefined) {
        socket.emit('error', { code: 'ZONE_PICKS_INVALID', message: 'Pick up to three different helplines' });
        if (typeof raw.attemptId === 'string' && raw.attemptId.length <= 64) socket.emit('zone:search_state', { state: 'idle', searchId: null, attemptId: raw.attemptId });
      }
      return;
    }
    const attemptId = parsed.data?.attemptId;
    const helplines = parsed.data?.helplines;
    // 'start' per user plus the per-IP start budget: fresh guest identities share the IP bucket, so a join/leave
    // loop cannot mint bot users faster than an ordinary room start could.
    runLimited(socket, 'zone:search_start', 'start', async () => {
      if (!(await allowDuelOperation(socketIpBucket(socket), 'start_ip', 'room'))) {
        socket.emit('error', { code: 'ZONE_RATE_LIMITED', message: 'Too many requests. Please slow down.' });
        return;
      }
      await zoneMatchMatchmakingService.handleSearchStart(io, socket, { receivedAt, ...(attemptId ? { attemptId } : {}), ...(helplines ? { helplines } : {}) });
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
  // What this server's queue deals: a screen sends its helpline picks only when 5 is listed.
  socket.on('zone:queue_info', () => {
    runLimited(socket, 'zone:queue_info', 'sync', async () => {
      socket.emit('zone:queue_info', zoneMatchMatchmakingService.queueInfo());
    });
  });
  // A searching screen that reconnected asks where its search stands.
  socket.on('zone:search_sync', (payload) => {
    const parsed = searchSyncSchema.safeParse(payload);
    if (!parsed.success || (!parsed.data.searchId && !parsed.data.attemptId)) return;
    runLimited(socket, 'zone:search_sync', 'sync', () => zoneMatchMatchmakingService.handleSearchSync(io, socket, parsed.data));
  });
}
