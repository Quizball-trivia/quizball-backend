import { logger } from '../../core/logger.js';
import { config } from '../../core/config.js';
import {
  auctionBidSchema,
  auctionFoldSchema,
  auctionForfeitSchema,
  auctionRejoinSchema,
  auctionSearchCancelSchema,
  auctionSearchStartSchema,
  auctionSoloPickSelectSchema,
  auctionStartAiMatchSchema,
  auctionPracticeBotStartSchema,
  auctionUiReadySchema,
  auction2BidSchema,
  auction2BanPackSchema,
  auction2DealSchema,
  auction2FormationSchema,
  auction2LineupSchema,
  auction2TacticSchema,
  auction2TransferSchema,
  auction2LotActionSchema,
  auction2MatchRefSchema,
  auction2SyncSchema,
  auction2ReactSchema,
  auction2SpeedSchema,
} from '../schemas/auction.schemas.js';
import {
  handleAuction2Bid,
  handleAuction2Forfeit,
  handleAuction2Out,
  handleAuction2Sync,
  returnToAuction2,
  handleAuction2BanPack,
  handleAuction2Deal,
  handleAuction2Formation,
  handleAuction2Lineup,
  handleAuction2Tactic,
  handleAuction2Transfer,
  handleAuction2React,
  handleAuction2Speed,
} from '../services/auction2-realtime.service.js';
import { handleAuctionForfeit, handleAuctionRejoin } from '../services/auction-disconnect.service.js';
import { auctionMatchmakingService } from '../services/auction-matchmaking.service.js';
import { auctionRealtimeService } from '../services/auction-realtime.service.js';
import { countCancel, isSameSearch, rememberCancelledSearch } from '../services/cancelled-search.js';
import { cancelPracticeStart, practiceSearchId } from '../services/practice-start-delay.js';
import {
  handleAuctionBid,
  handleAuctionFold,
  handleAuctionSoloPickSelect,
} from '../services/auction-turn.service.js';
import { acknowledgeAuctionUiReady } from '../services/auction-ui-ready.service.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { AppError, ErrorCode } from '../../core/errors.js';

/** A guest hitting a member-only entry: forward the typed code so the web opens sign-up instead of "search failed". */
function emitCapabilityError(socket: QuizballSocket, error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== ErrorCode.CAPABILITY_REQUIRED) return false;
  socket.emit('auction:error', { code: error.code, message: error.message, meta: (error.details ?? {}) as Record<string, unknown> });
  return true;
}

export function registerAuctionHandlers(io: QuizballServer, socket: QuizballSocket): void {
  // ── Auction 2.0 ────────────────────────────────────────────────────────────
  // Not gated on the cutover flag: a match that started before the flag was
  // turned off must still be playable to its end. The services reject anyone
  // who is not seated in the match they name.
  const invalid = (event: string, error: { flatten: () => unknown }) => {
    logger.warn({ errors: error.flatten(), userId: socket.data.user?.id }, `Invalid ${event} payload`);
    socket.emit('auction2:error', { code: 'VALIDATION_ERROR', message: 'Invalid auction payload' });
  };
  socket.on('auction2:bid', async (payload) => {
    const parsed = auction2BidSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:bid', parsed.error);
    await handleAuction2Bid(io, socket, parsed.data);
  });
  socket.on('auction2:out', async (payload) => {
    const parsed = auction2LotActionSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:out', parsed.error);
    await handleAuction2Out(io, socket, parsed.data);
  });
  socket.on('auction2:deal', async (payload) => {
    const parsed = auction2DealSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:deal', parsed.error);
    await handleAuction2Deal(io, socket, parsed.data);
  });
  socket.on('auction2:ban_pack', async (payload) => {
    const parsed = auction2BanPackSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:ban_pack', parsed.error);
    await handleAuction2BanPack(io, socket, parsed.data);
  });
  socket.on('auction2:formation', async (payload) => {
    const parsed = auction2FormationSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:formation', parsed.error);
    await handleAuction2Formation(io, socket, parsed.data);
  });
  socket.on('auction2:lineup', async (payload) => {
    const parsed = auction2LineupSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:lineup', parsed.error);
    await handleAuction2Lineup(io, socket, parsed.data);
  });
  socket.on('auction2:tactic', async (payload) => {
    const parsed = auction2TacticSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:tactic', parsed.error);
    await handleAuction2Tactic(io, socket, parsed.data);
  });
  socket.on('auction2:transfer', async (payload) => {
    const parsed = auction2TransferSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:transfer', parsed.error);
    await handleAuction2Transfer(io, socket, parsed.data);
  });
  socket.on('auction2:react', async (payload) => {
    const parsed = auction2ReactSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:react', parsed.error);
    await handleAuction2React(io, socket, parsed.data);
  });
  socket.on('auction2:speed', async (payload) => {
    const parsed = auction2SpeedSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:speed', parsed.error);
    await handleAuction2Speed(io, socket, parsed.data);
  });
  socket.on('auction2:sync', async (payload) => {
    const parsed = auction2SyncSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:sync', parsed.error);
    await handleAuction2Sync(io, socket, parsed.data.matchId, parsed.data.patches);
  });
  socket.on('auction2:forfeit', async (payload) => {
    const parsed = auction2MatchRefSchema.safeParse(payload);
    if (!parsed.success) return invalid('auction2:forfeit', parsed.error);
    await handleAuction2Forfeit(io, socket, parsed.data.matchId);
  });

  socket.on('auction:start_ai_match', async (payload) => {
    if (!config.AUCTION_ENABLED) {
      socket.emit('auction:error', { code: 'AUCTION_DISABLED', message: 'Auction is temporarily unavailable' });
      return;
    }
    const parsed = auctionStartAiMatchSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:start_ai_match payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction start payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    try {
      await auctionRealtimeService.handleStartAiMatch(io, socket, parsed.data);
    } catch (error) {
      if (emitCapabilityError(socket, error)) return;
      logger.error({ error, userId: socket.data.user?.id }, 'auction:start_ai_match handler failed');
      socket.emit('auction:error', {
        code: 'auction_content_unavailable',
        message: 'Failed to start auction match',
      });
    }
  });

  socket.on('auction:practice_bot_start', async (payload) => {
    if (!config.AUCTION_ENABLED) {
      socket.emit('auction:error', { code: 'AUCTION_DISABLED', message: 'Auction is temporarily unavailable' });
      return;
    }
    const parsed = auctionPracticeBotStartSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:practice_bot_start payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction start payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    try {
      await auctionRealtimeService.handleStartPracticeMatch(io, socket, parsed.data);
    } catch (error) {
      if (emitCapabilityError(socket, error)) return;
      logger.error({ error, userId: socket.data.user?.id }, 'auction:practice_bot_start handler failed');
      socket.emit('auction:error', {
        code: 'auction_content_unavailable',
        message: 'Failed to start auction match',
      });
    }
  });

  socket.on('auction:bid', async (payload) => {
    const parsed = auctionBidSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:bid payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction bid payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    try {
      await handleAuctionBid(io, socket, parsed.data);
    } catch (error) {
      logger.error({ error, userId: socket.data.user?.id }, 'auction:bid handler failed');
      socket.emit('auction:error', {
        code: 'auction_action_failed',
        message: 'Failed to submit auction bid',
      });
    }
  });

  socket.on('auction:fold', async (payload) => {
    const parsed = auctionFoldSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:fold payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction fold payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    try {
      await handleAuctionFold(io, socket, parsed.data);
    } catch (error) {
      logger.error({ error, userId: socket.data.user?.id }, 'auction:fold handler failed');
      socket.emit('auction:error', {
        code: 'auction_action_failed',
        message: 'Failed to submit auction fold',
      });
    }
  });

  socket.on('auction:solo_pick_select', async (payload) => {
    const parsed = auctionSoloPickSelectSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:solo_pick_select payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction solo pick payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    try {
      await handleAuctionSoloPickSelect(io, socket, parsed.data);
    } catch (error) {
      logger.error({ error, userId: socket.data.user?.id }, 'auction:solo_pick_select handler failed');
      socket.emit('auction:error', {
        code: 'auction_action_failed',
        message: 'Failed to submit auction solo pick',
      });
    }
  });

  socket.on('auction:ui_ready', async (payload) => {
    const parsed = auctionUiReadySchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:ui_ready payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction ui-ready payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    const userId = socket.data.user?.id;
    if (!userId) return;
    const acknowledged = await acknowledgeAuctionUiReady(io, userId, parsed.data);
    if (!acknowledged) {
      logger.debug(
        {
          eventName: 'auction:ui_ready',
          matchId: parsed.data.matchId,
          phase: parsed.data.phase,
          roundId: parsed.data.roundId,
          stateVersion: parsed.data.stateVersion,
          userId,
        },
        'Auction UI-ready ack ignored'
      );
    }
  });

  socket.on('auction:search_start', async (payload) => {
    if (!config.AUCTION_ENABLED) {
      socket.emit('auction:error', { code: 'AUCTION_DISABLED', message: 'Auction is temporarily unavailable' });
      return;
    }
    const parsed = auctionSearchStartSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:search_start payload');
      socket.emit('auction:error', {
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction search payload',
        meta: parsed.error.flatten() as Record<string, unknown>,
      });
      return;
    }

    try {
      await auctionMatchmakingService.handleSearchStart(io, socket, parsed.data);
    } catch (error) {
      if (emitCapabilityError(socket, error)) return;
      logger.error({ error, userId: socket.data.user?.id }, 'auction:search_start handler failed');
      socket.emit('auction:error', {
        code: 'auction_search_failed',
        message: 'Failed to start auction search',
      });
    }
  });

  socket.on('auction:forfeit', async (payload) => {
    const parsed = auctionForfeitSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:forfeit payload');
      return;
    }

    try {
      await handleAuctionForfeit(io, socket);
    } catch (error) {
      logger.error({ error, userId: socket.data.user?.id }, 'auction:forfeit handler failed');
      socket.emit('auction:error', {
        code: 'auction_action_failed',
        message: 'Failed to leave auction match',
      });
    }
  });

  socket.on('auction:rejoin', async (payload) => {
    const parsed = auctionRejoinSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn({ errors: parsed.error.flatten(), userId: socket.data.user?.id }, 'Invalid auction:rejoin payload');
      return;
    }

    try {
      // The "still in an auction" banner does not know which mode the match is: an Auction 2.0
      // table answers on its own events.
      if (await returnToAuction2(io, socket, parsed.data.matchId, { quietIfUnknown: true })) return;
      const rejoined = await handleAuctionRejoin(io, socket, parsed.data.matchId);
      if (!rejoined) {
        // Neither mode knows it: the Auction 2.0 screen hears so on its own events.
        await returnToAuction2(io, socket, parsed.data.matchId);
        // Match gone / finished / seat already forfeited (grace expired before
        // the tap). Tell the client so it can drop the rejoin prompt instead
        // of hanging on it.
        socket.emit('auction:error', {
          code: 'auction_rejoin_unavailable',
          message: 'This match can no longer be rejoined',
        });
      }
    } catch (error) {
      logger.error({ error, userId: socket.data.user?.id }, 'auction:rejoin handler failed');
      socket.emit('auction:error', {
        code: 'auction_action_failed',
        message: 'Failed to rejoin auction match',
      });
    }
  });

  socket.on('auction:search_cancel', async (payload) => {
    try {
      const shown = auctionSearchCancelSchema.parse(payload)?.searchId;
      const practiceKey = `auction:${socket.data.user?.id}`;
      const waiting = practiceSearchId(practiceKey);
      const newer = shown && waiting && !await isSameSearch(shown, waiting).catch(() => true);
      // A guest practice table still waiting for its seats is not a queued search.
      if (waiting && !newer && cancelPracticeStart(practiceKey, waiting) === 'cancelled') {
        await countCancel('auction', socket.data.user!.id, Boolean(shown)).catch(() => {});
        if (shown) await rememberCancelledSearch(shown).catch(() => {});
        // Another tab may show it under the id it has now; one whose start is not answered yet knows none.
        for (const searchId of new Set([waiting, shown ?? null])) {
          io.to(`user:${socket.data.user!.id}`).emit('auction:search_cancelled', { searchId, reason: 'cancelled' });
        }
        return;
      }
      await auctionMatchmakingService.handleSearchCancel(io, socket, shown);
    } catch (error) {
      logger.error({ error, userId: socket.data.user?.id }, 'auction:search_cancel handler failed');
      socket.emit('auction:error', {
        code: 'auction_search_cancel_failed',
        message: 'Failed to cancel auction search',
      });
    }
  });
}
