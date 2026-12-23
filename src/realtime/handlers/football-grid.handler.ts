import { logger } from '../../core/logger.js';
import {
  footballGridReportMissingAnswerSchema,
  footballGridCompletedAckSchema,
  footballGridSearchCancelSchema,
  footballGridRematchAcceptSchema,
  footballGridRematchDeclineSchema,
  footballGridChallengeAnswerSchema,
  footballGridChallengePickSchema,
  footballGridDrawRespondSchema,
  footballGridAnswersRequestSchema,
  footballGridOptionsRequestSchema,
  footballGridReviewRequestSchema,
  footballGridResyncSchema,
  footballGridSearchStartSchema,
  footballGridPracticeBotStartSchema,
  footballGridSubmitAnswerSchema,
  footballGridForfeitSchema,
  footballGridVersionedCommandSchema,
} from '../schemas/football-grid.schemas.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { footballGridMatchmakingService } from '../services/football-grid-matchmaking.service.js';
import { footballGridRealtimeService } from '../services/football-grid-realtime.service.js';
import { footballGridRematchService } from '../services/football-grid-rematch.service.js';
import { allowFootballGridOperation } from '../services/football-grid-rate-limit.service.js';

function invalid(socket: QuizballSocket, event: string, details: unknown, commandId?: unknown): void {
  logger.warn({ event, details, userId: socket.data.user.id }, 'Invalid Football Grid payload');
  socket.emit('grid:error', { code: 'VALIDATION_ERROR', message: 'Invalid Football Tic Tac Toe request', ...(typeof commandId === 'string' ? { meta: { commandId } } : {}) });
}

function run(
  socket: QuizballSocket,
  event: string,
  operation: () => Promise<void>,
  commandId?: string,
): void {
  void operation().catch((error) => {
    logger.error({ error, event, userId: socket.data.user.id }, 'Football Grid socket handler failed');
    footballGridRealtimeService.emitError(socket, error, commandId);
  });
}

function runLimited(
  socket: QuizballSocket,
  event: string,
  operation: Parameters<typeof allowFootballGridOperation>[1],
  task: () => Promise<void>,
  commandId?: string,
): void {
  run(socket, event, async () => {
    if (!await allowFootballGridOperation(socket.data.user.id, operation)) {
      socket.emit('grid:error', { code: 'GRID_RATE_LIMITED', message: 'Too many Tic Tac Toe requests. Please slow down.', ...(commandId ? { meta: { commandId } } : {}) });
      return;
    }
    await task();
  }, commandId);
}

export function registerFootballGridHandlers(io: QuizballServer, socket: QuizballSocket): void {
  socket.on('grid:search_start', (payload) => {
    const parsed = footballGridSearchStartSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:search_start', parsed.error.flatten());
    runLimited(socket, 'grid:search_start', 'search', () => footballGridMatchmakingService.handleSearchStart(io, socket, parsed.data));
  });
  socket.on('grid:practice_bot_start', (payload) => {
    const parsed = footballGridPracticeBotStartSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:practice_bot_start', parsed.error.flatten());
    runLimited(socket, 'grid:practice_bot_start', 'search', () => (
      footballGridMatchmakingService.handlePracticeBotStart(io, socket, parsed.data)
    ));
  });
  socket.on('grid:search_cancel', (payload) => {
    const parsed = footballGridSearchCancelSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:search_cancel', parsed.error.flatten());
    runLimited(socket, 'grid:search_cancel', 'search', () => (
      footballGridMatchmakingService.handleSearchCancel(io, socket, parsed.data.searchId)
    ));
  });
  socket.on('grid:match_found_ack', (payload) => {
    const parsed = footballGridVersionedCommandSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:match_found_ack', parsed.error.flatten());
    runLimited(socket, 'grid:match_found_ack', 'command', () => footballGridRealtimeService.handleHandoffAck(io, socket, parsed.data));
  });
  socket.on('grid:client_ready', (payload) => {
    const parsed = footballGridVersionedCommandSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:client_ready', parsed.error.flatten());
    runLimited(socket, 'grid:client_ready', 'command', () => footballGridRealtimeService.handleReady(io, socket, parsed.data));
  });
  socket.on('grid:submit_answer', (payload) => {
    const parsed = footballGridSubmitAnswerSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:submit_answer', parsed.error.flatten(), (payload as { commandId?: unknown } | null)?.commandId);
    runLimited(socket, 'grid:submit_answer', 'command', () => footballGridRealtimeService.handleAnswer(io, socket, parsed.data), parsed.data.commandId);
  });
  socket.on('grid:options_request', (payload) => {
    const parsed = footballGridOptionsRequestSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:options_request', parsed.error.flatten());
    runLimited(socket, 'grid:options_request', 'command', () => footballGridRealtimeService.handleOptionsRequest(socket, parsed.data));
  });
  socket.on('grid:answers_request', (payload) => {
    const parsed = footballGridAnswersRequestSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:answers_request', parsed.error.flatten());
    runLimited(socket, 'grid:answers_request', 'command', () => footballGridRealtimeService.handleAnswersRequest(socket, parsed.data));
  });
  socket.on('grid:review_request', (payload) => {
    const parsed = footballGridReviewRequestSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:review_request', parsed.error.flatten());
    runLimited(socket, 'grid:review_request', 'command', () => footballGridRealtimeService.handleReviewRequest(socket, parsed.data.matchId));
  });
  socket.on('grid:pass', (payload) => {
    const parsed = footballGridVersionedCommandSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:pass', parsed.error.flatten());
    runLimited(socket, 'grid:pass', 'command', () => footballGridRealtimeService.handlePass(io, socket, parsed.data));
  });
  socket.on('grid:draw_offer', (payload) => {
    const parsed = footballGridVersionedCommandSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:draw_offer', parsed.error.flatten());
    runLimited(socket, 'grid:draw_offer', 'command', () => footballGridRealtimeService.handleDrawOffer(io, socket, parsed.data));
  });
  socket.on('grid:draw_respond', (payload) => {
    const parsed = footballGridDrawRespondSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:draw_respond', parsed.error.flatten());
    runLimited(socket, 'grid:draw_respond', 'command', () => footballGridRealtimeService.handleDrawRespond(io, socket, parsed.data));
  });
  socket.on('grid:challenge_call', (payload) => {
    const parsed = footballGridVersionedCommandSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:challenge_call', parsed.error.flatten());
    runLimited(socket, 'grid:challenge_call', 'command', () => footballGridRealtimeService.handleChallengeCall(io, socket, parsed.data));
  });
  socket.on('grid:challenge_answer', (payload) => {
    const parsed = footballGridChallengeAnswerSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:challenge_answer', parsed.error.flatten());
    runLimited(socket, 'grid:challenge_answer', 'command', () => footballGridRealtimeService.handleChallengeAnswer(io, socket, parsed.data));
  });
  socket.on('grid:challenge_pick', (payload) => {
    const parsed = footballGridChallengePickSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:challenge_pick', parsed.error.flatten());
    runLimited(socket, 'grid:challenge_pick', 'command', () => footballGridRealtimeService.handleChallengePick(io, socket, parsed.data));
  });
  socket.on('grid:challenge_waive', (payload) => {
    const parsed = footballGridVersionedCommandSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:challenge_waive', parsed.error.flatten());
    runLimited(socket, 'grid:challenge_waive', 'command', () => footballGridRealtimeService.handleChallengeWaive(io, socket, parsed.data));
  });
  socket.on('grid:resync', (payload) => {
    const parsed = footballGridResyncSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:resync', parsed.error.flatten());
    runLimited(socket, 'grid:resync', 'resync', () => footballGridRealtimeService.handleResync(io, socket, parsed.data.matchId));
  });
  socket.on('grid:completed_ack', (payload) => {
    const parsed = footballGridCompletedAckSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:completed_ack', parsed.error.flatten());
    runLimited(socket, 'grid:completed_ack', 'command', () => (
      footballGridRealtimeService.handleCompletedAck(socket, parsed.data)
    ));
  });
  socket.on('grid:forfeit', (payload) => {
    const parsed = footballGridForfeitSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:forfeit', parsed.error.flatten());
    runLimited(socket, 'grid:forfeit', 'command', () => footballGridRealtimeService.handleForfeit(io, socket, parsed.data));
  });
  socket.on('grid:report_missing_answer', (payload) => {
    const parsed = footballGridReportMissingAnswerSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:report_missing_answer', parsed.error.flatten());
    runLimited(socket, 'grid:report_missing_answer', 'report', () => footballGridRealtimeService.handleReport(socket, parsed.data.attemptId));
  });
  socket.on('grid:rematch_accept', (payload) => {
    const parsed = footballGridRematchAcceptSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:rematch_accept', parsed.error.flatten());
    runLimited(socket, 'grid:rematch_accept', 'rematch', () => footballGridRematchService.accept(io, socket, parsed.data));
  });
  socket.on('grid:rematch_decline', (payload) => {
    const parsed = footballGridRematchDeclineSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:rematch_decline', parsed.error.flatten());
    runLimited(socket, 'grid:rematch_decline', 'rematch', () => footballGridRematchService.decline(io, socket, parsed.data));
  });
  socket.on('grid:presence_heartbeat', (payload) => {
    const parsed = footballGridResyncSchema.safeParse(payload);
    if (!parsed.success) return invalid(socket, 'grid:presence_heartbeat', parsed.error.flatten());
    runLimited(socket, 'grid:presence_heartbeat', 'heartbeat', () => footballGridRealtimeService.handlePresenceHeartbeat(socket, parsed.data.matchId));
  });
}
