import crypto from 'crypto';
import { emitLobbyState } from '../lobby-utils.js';
import { auctionRematch } from '../services/auction-rematch.service.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import {
  lobbyCreateSchema,
  lobbyChallengeDecisionSchema,
  lobbyChallengeSchema,
  existingLobbyInviteSchema,
  lobbyJoinByCodeSchema,
  lobbyLeaveSchema,
  lobbyReadySchema,
  lobbyStartSchema,
  lobbyUpdateSettingsSchema, lobbyRoomOptionsSchema, lobbyTransferHostSchema, lobbyKickSchema } from '../schemas/lobby.schemas.js';
import { setRoomOptions } from '../services/lobby-room-options.service.js';
import { askHostForAuctionPack, auctionPackAskSchema } from '../services/auction-packs-realtime.service.js';
import { transferLobbyHost } from '../services/lobby-host.service.js';
import { kickLobbyMember } from '../services/lobby-kick.service.js';
import { allowDuelOperation } from '../services/duel-rate-limit.service.js';
import { logger } from '../../core/logger.js';
import { trackLobbyCreated, trackLobbyJoined, trackLobbyLeft } from '../../core/analytics/game-events.js';
import { lobbyRealtimeService } from '../services/lobby-realtime.service.js';

function readCorrelationId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const value = (payload as { correlationId?: unknown }).correlationId;
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}

function normalizeCorrelationId(payload: unknown): string {
  return readCorrelationId(payload) ?? `srv_${crypto.randomUUID()}`;
}

export function registerLobbyHandlers(io: QuizballServer, socket: QuizballSocket): void {
  socket.on('lobby:resync', async () => {
    const lobbyId = socket.data.lobbyId;
    if (!lobbyId) return;
    try {
      if (await allowDuelOperation(socket.data.user.id + ':lobby-resync', 'sync', 'friends')) {
        await emitLobbyState(io, lobbyId, { operation: 'resync' });
      }
    } catch (error) {
      logger.warn({ error, lobbyId }, 'Lobby refresh failed');
    }
  });

  socket.on('lobby:auction_rematch', async (matchId, ack) => {
    if (typeof ack !== 'function') return;
    try {
      if (typeof matchId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(matchId)
        || !await allowDuelOperation(socket.data.user.id + ':auction-rematch', 'sync', 'friends')) return ack(null);
      ack(await auctionRematch(io, socket, matchId));
    } catch (error) {
      logger.warn({ error, userId: socket.data.user.id }, 'Could not rejoin auction table');
      ack(null);
    }
  });

  socket.on('lobby:create', async (payload, ack) => {
    const correlationId = normalizeCorrelationId(payload);
    const parsed = lobbyCreateSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ correlationId, errors: parsed.error.flatten() }, 'Invalid lobby:create payload');
      ack?.({
        ok: false,
        code: 'INVALID_LOBBY_CREATE',
        message: 'Invalid lobby create payload',
        retryable: false,
        correlationId,
      });
      return;
    }

    try {
      const result = await lobbyRealtimeService.createLobby(io, socket, {
        ...parsed.data,
        correlationId,
      });
      ack?.(result);
      if (result.ok && result.lobbyId) {
        trackLobbyCreated(socket.data.user.id, result.lobbyId, parsed.data.mode);
      }
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id, correlationId }, 'Error handling lobby:create');
      socket.emit('error', { code: 'LOBBY_CREATE_ERROR', message: 'Failed to create lobby' });
      ack?.({
        ok: false,
        code: 'LOBBY_CREATE_ERROR',
        message: 'Failed to create lobby',
        retryable: true,
        correlationId,
      });
    }
  });

  // A separate event keeps older servers from silently creating a replacement lobby.
  socket.on('lobby:invite_friend', payload => sendChallenge(existingLobbyInviteSchema.safeParse(payload)));
  socket.on('lobby:challenge', payload => sendChallenge(lobbyChallengeSchema.safeParse(payload)));
  async function sendChallenge(parsed: ReturnType<typeof lobbyChallengeSchema.safeParse> | ReturnType<typeof existingLobbyInviteSchema.safeParse>) {
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:challenge payload');
      return;
    }

    try {
      if (!await allowDuelOperation(socket.data.user.id + ':invite', 'sync', 'friends')) {
        socket.emit('error', { code: 'LOBBY_CHALLENGE_LIMITED', message: 'Please wait before inviting again' });
        return;
      }
      await lobbyRealtimeService.challengeFriend(io, socket, parsed.data);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:challenge');
      socket.emit('error', { code: 'LOBBY_CHALLENGE_ERROR', message: 'Failed to create challenge' });
    }
  }

  socket.on('lobby:challenge_accept', async (payload) => {
    const parsed = lobbyChallengeDecisionSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:challenge_accept payload');
      return;
    }

    try {
      await lobbyRealtimeService.acceptChallenge(io, socket, parsed.data);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:challenge_accept');
      socket.emit('error', { code: 'LOBBY_CHALLENGE_ACCEPT_ERROR', message: 'Failed to accept challenge' });
    }
  });

  socket.on('lobby:challenge_decline', async (payload) => {
    const parsed = lobbyChallengeDecisionSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:challenge_decline payload');
      return;
    }

    try {
      await lobbyRealtimeService.declineChallenge(io, socket, parsed.data);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:challenge_decline');
      socket.emit('error', { code: 'LOBBY_CHALLENGE_DECLINE_ERROR', message: 'Failed to decline challenge' });
    }
  });

  socket.on('lobby:join_by_code', async (payload, ack) => {
    const correlationId = normalizeCorrelationId(payload);
    const parsed = lobbyJoinByCodeSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ correlationId, errors: parsed.error.flatten() }, 'Invalid lobby:join_by_code payload');
      ack?.({
        ok: false,
        code: 'INVALID_INVITE',
        message: 'Invalid invite code',
        retryable: false,
        correlationId,
      });
      return;
    }

    try {
      const result = await lobbyRealtimeService.joinByCode(
        io,
        socket,
        parsed.data.inviteCode,
        correlationId,
        undefined,
        parsed.data.automatic
      );
      ack?.(result);
      if (result.ok) {
        trackLobbyJoined(socket.data.user.id, result.lobbyId, result.inviteCode);
      }
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id, correlationId }, 'Error handling lobby:join_by_code');
      socket.emit('error', { code: 'LOBBY_JOIN_ERROR', message: 'Failed to join lobby', meta: { inviteCode: parsed.data.inviteCode.toUpperCase() } });
      ack?.({
        ok: false,
        code: 'LOBBY_JOIN_ERROR',
        message: 'Failed to join lobby',
        retryable: true,
        correlationId,
      });
    }
  });

  socket.on('lobby:ready', async (payload) => {
    const parsed = lobbyReadySchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:ready payload');
      return;
    }

    try {
      await lobbyRealtimeService.setReady(io, socket, parsed.data.ready, parsed.data.seen, parsed.data.locale);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:ready');
      socket.emit('error', { code: 'LOBBY_READY_ERROR', message: 'Failed to update ready state' });
    }
  });

  socket.on('lobby:update_settings', async (payload) => {
    const parsed = lobbyUpdateSettingsSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:update_settings payload');
      // Said out loud: a silent drop left the host's screen on "Private" while the room was still public.
      socket.emit('error', { code: 'INVALID_SETTINGS', message: 'These settings are not valid' });
      return;
    }

    try {
      await lobbyRealtimeService.updateSettings(io, socket, parsed.data);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:update_settings');
      socket.emit('error', { code: 'LOBBY_SETTINGS_ERROR', message: 'Failed to update settings' });
    }
  });

  socket.on('lobby:room_options', async (payload) => {
    const parsed = lobbyRoomOptionsSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:room_options payload');
      return;
    }

    try {
      if (!(await allowDuelOperation(socket.data.user.id, 'sync', 'room'))) {
        socket.emit('error', { code: 'RATE_LIMITED', message: 'Too many changes. Please slow down.' });
        return;
      }
      await setRoomOptions(io, socket, parsed.data);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:room_options');
      socket.emit('error', { code: 'LOBBY_SETTINGS_ERROR', message: 'Failed to update settings' });
    }
  });

  socket.on('lobby:transfer_host', async (payload, ack) => {
    const parsed = lobbyTransferHostSchema.safeParse(payload);
    if (!parsed.success) {
      ack?.({ ok: false, code: 'NOT_MEMBER', message: 'Invalid player' });
      return;
    }
    try {
      const result = await transferLobbyHost(io, socket, parsed.data);
      ack?.(result);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:transfer_host');
      ack?.({ ok: false, code: 'TRANSFER_FAILED', message: 'Could not change the host' });
    }
  });

  socket.on('lobby:kick', async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : undefined;
    const parsed = lobbyKickSchema.safeParse(payload);
    if (!parsed.success) {
      reply?.({ ok: false, code: 'NOT_MEMBER', message: 'Invalid player' });
      return;
    }
    try {
      // Awaited on its own: inside reply?.(...) it would not run at all for a client that asks for no answer.
      const result = await kickLobbyMember(io, socket, parsed.data);
      reply?.(result);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:kick');
      reply?.({ ok: false, code: 'KICK_FAILED', message: 'Could not remove the player' });
    }
  });

  socket.on('lobby:auction_pack_ask', async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : undefined;
    const parsed = auctionPackAskSchema.safeParse(payload);
    if (!parsed.success) {
      reply?.({ result: 'refused' });
      return;
    }
    try {
      // Run whether or not the caller waits for an answer (older pages send no callback).
      const result = await askHostForAuctionPack(io, socket, parsed.data);
      reply?.({ result });
    } catch (error) {
      logger.warn({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:auction_pack_ask');
      reply?.({ result: 'refused' });
    }
  });

  socket.on('lobby:start', async (payload) => {
    const parsed = lobbyStartSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten() }, 'Invalid lobby:start payload');
      return;
    }

    try {
      await lobbyRealtimeService.startFriendlyMatch(io, socket, parsed.data.lobbyId, parsed.data.seen, parsed.data.locale);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id }, 'Error handling lobby:start');
      socket.emit('error', { code: 'LOBBY_START_ERROR', message: 'Failed to start match' });
    }
  });

  socket.on('lobby:leave', async (payload, ack) => {
    const correlationId = normalizeCorrelationId(payload);
    const parsed = lobbyLeaveSchema.safeParse(payload ?? {});
    if (!parsed.success) {
      logger.warn({ correlationId, errors: parsed.error.flatten() }, 'Invalid lobby:leave payload');
      ack?.({
        ok: false,
        code: 'LOBBY_LEAVE_ERROR',
        message: 'Invalid lobby leave payload',
        retryable: false,
        correlationId,
      });
      return;
    }

    try {
      const result = await lobbyRealtimeService.leaveLobby(io, socket, correlationId, parsed.data.lobbyId);
      if (result.ok && result.lobbyId) {
        trackLobbyLeft(socket.data.user.id, result.lobbyId, result.closed ? 'closed' : 'left');
      }
      ack?.(result);
    } catch (error) {
      logger.error({ err: error, userId: socket.data.user?.id, correlationId }, 'Error handling lobby:leave');
      socket.emit('error', { code: 'LOBBY_LEAVE_ERROR', message: 'Failed to leave lobby' });
      ack?.({
        ok: false,
        code: 'LOBBY_LEAVE_ERROR',
        message: 'Failed to leave lobby',
        retryable: true,
        correlationId,
      });
    }
  });
}
