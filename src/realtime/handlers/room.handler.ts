import { rankPreview } from '../../modules/rank/rank.preview.js';
import { MAX_DECLARED } from '../client-games.js';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { allowDuelOperation, type DuelOperation } from '../services/duel-rate-limit.service.js';
import { roomSignalsService } from '../services/room-signals.service.js';
import { roomRealtimeService } from '../services/room-realtime.service.js';
import { ALL_FREE_WORDS, EMOTES } from '../../modules/emotes/emotes.constants.js';
import { matchEmotesRealtimeService } from '../services/match-emotes-realtime.service.js';
import { karmaRealtimeService } from '../services/karma-realtime.service.js';
import { onlineQueueService } from '../services/online-queue.service.js';

const matchId = z.string().uuid();
const ratedSource = z.enum(['room', 'grid', 'auction']);
const emoteSource = z.enum(['room', 'grid']);
const locale = z.string().max(8).optional();
/** The room games this client can draw. */
// (The same bound as the handshake's declaration: a list one entry longer than this refuses every room event.)
const games = z.array(z.string().max(32)).max(MAX_DECLARED).optional();
const readySchema = z.object({ matchId, locale, games });
const resyncSchema = z.object({ matchId, locale, games });
const commandSchema = z.object({ matchId, commandId: z.string().uuid(), command: z.unknown() }) as z.ZodType<{ matchId: string; commandId: string; command: unknown }>;
const leaveSchema = z.object({ matchId, commandId: z.string().uuid() });
const reportSchema = z.object({ matchId, round: z.number().int().min(0).max(63), text: z.string().max(60).regex(/[\p{L}\p{N}]/u) });

export function registerRoomHandlers(io: QuizballServer, socket: QuizballSocket): void {
  const on = <T>(event: string, schema: z.ZodType<T>, operation: DuelOperation, task: (data: T, receivedAt: number) => Promise<void>) => {
    socket.on(event as never, ((payload: unknown) => {
      const receivedAt = performance.now();
      void (async () => {
        if (!(await allowDuelOperation(socket.data.user.id, operation, 'room'))) {
          socket.emit('room:error', { code: 'rate_limited', message: 'rate_limited' });
          return;
        }
        const parsed = schema.safeParse(payload);
        if (!parsed.success) {
          logger.warn({ event, userId: socket.data.user.id }, 'Invalid room payload');
          socket.emit('room:error', { code: 'invalid_request', message: 'invalid_request' });
          return;
        }
        // room:pointer carries no payload (parsed.data is undefined).
        const id = (parsed.data as { matchId?: string } | undefined)?.matchId;
        // The gameplay DB limiter wraps only the service's writes (not reads or the broadcast after them).
        await task(parsed.data, receivedAt).catch((error) => roomRealtimeService.emitError(socket, error, id));
      })().catch((error) => roomRealtimeService.emitError(socket, error));
    }) as never);
  };

  on('room:ready', readySchema, 'command', (data) => roomRealtimeService.handleReady(io, socket, data));
  on('room:command', commandSchema, 'command', (data, receivedAt) => roomRealtimeService.handleCommand(io, socket, data, receivedAt));
  // (Not through `on`: signals have their own pace, and must not use up the player's commands.)
  socket.on('room:signal', (payload: unknown) => roomSignalsService.handle(io, socket, payload));
  on('room:resync', resyncSchema, 'sync', (data) => roomRealtimeService.handleResync(io, socket, data));
  on('room:leave', leaveSchema, 'command', (data) => roomRealtimeService.handleLeave(io, socket, data));
  on('room:report', reportSchema, 'report', (data) => roomRealtimeService.handleReport(socket, data));
  on('room:search_start', z.object({ game: z.string().max(32), searchId: z.string().uuid(), locale, resume: z.boolean().optional() }), 'command', (data) => onlineQueueService.handleStart(io, socket, data));
  on('room:search_cancel', z.object({ searchId: z.string().uuid().nullable() }), 'command', (data) => onlineQueueService.handleCancel(io, socket, data));
  on('room:search_sync', z.object({}).strict().optional() as z.ZodType<unknown>, 'sync', () => onlineQueueService.handleSync(io, socket));
  on('rank:me_get', z.object({ game: z.string().max(32) }), 'sync', (data) => onlineQueueService.handleMeGet(socket, data));
  on('rank:preview_get', z.object({ source: z.enum(['room', 'grid']), matchId }), 'sync', async ({ source, matchId }) => {
    try {
      const preview = await rankPreview(socket.data.user.id, source, matchId);
      if (preview) socket.emit('rank:preview', preview);
    } catch (error) {
      logger.warn({ error, source, matchId }, 'Rank preview unavailable');
    }
  });
  on('rank:result_get', z.object({ source: ratedSource, matchId }), 'sync', (data) => onlineQueueService.handleResultGet(socket, data));
  on('rank:stakes_get', z.object({ source: ratedSource, matchId }), 'sync', (data) => onlineQueueService.handleStakesGet(socket, data));
  on('karma:get', z.object({ source: ratedSource, matchId }), 'sync', (data) => karmaRealtimeService.handleGet(socket, data));
  on('karma:vote_start', z.object({ source: ratedSource, matchId }), 'command', (data) => karmaRealtimeService.handleAnswer(io, socket, data, { start: true }));
  on('karma:vote', z.object({ source: ratedSource, matchId, yes: z.boolean() }), 'command', (data) => karmaRealtimeService.handleAnswer(io, socket, data, { yes: data.yes }));
  on('match:emotes_get', z.object({ source: emoteSource, matchId }), 'sync', (data) => matchEmotesRealtimeService.handleGet(socket, data));
  on('match:emote_send', z.object({ source: emoteSource, matchId, kind: z.enum([...ALL_FREE_WORDS, ...EMOTES]) }), 'command', (data) => matchEmotesRealtimeService.handleSend(io, socket, data));
  on('room:pointer', z.object({}).strict().optional() as z.ZodType<unknown>, 'sync', () => roomRealtimeService.handlePointer(socket));
}
