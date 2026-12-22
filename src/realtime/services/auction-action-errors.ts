import { ErrorCode } from '../../core/errors.js';
import { AuctionContentError } from '../../modules/auction/index.js';
import { AuctionInvalidActionError } from '../../modules/auction/auction-engine.js';
import { AuctionStateUnavailableError } from '../../modules/auction/auction-state.store.js';
import type { QuizballSocket } from '../socket-server.js';
import type { AuctionErrorPayload } from '../socket.types.js';
import { userSessionGuardService } from './user-session-guard.service.js';

export class AuctionActionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly meta?: Record<string, unknown>
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export interface AuctionErrorPayloadOptions {
  fallbackCode?: string;
  fallbackMessage?: string;
}

export function emitAuctionError(socket: QuizballSocket, payload: AuctionErrorPayload): void {
  socket.emit('auction:error', payload);
}

export function toAuctionErrorPayload(
  error: unknown,
  options: AuctionErrorPayloadOptions = {}
): AuctionErrorPayload {
  if (error instanceof AuctionActionError) {
    return {
      code: error.code,
      message: error.message,
      meta: error.meta,
    };
  }
  if (error instanceof AuctionInvalidActionError) {
    return {
      code: 'auction_invalid_action',
      message: error.message,
    };
  }
  if (error instanceof AuctionContentError) {
    return {
      code: error.auctionCode,
      message: error.message,
      meta: error.details && typeof error.details === 'object'
        ? error.details as Record<string, unknown>
        : undefined,
    };
  }

  return {
    code: options.fallbackCode ?? 'auction_action_failed',
    message: error instanceof Error
      ? error.message
      : options.fallbackMessage ?? 'Auction action failed',
  };
}

export function authenticationRequiredError(): AuctionActionError {
  return new AuctionActionError(ErrorCode.AUTHENTICATION_ERROR, 'Authentication required');
}

/** A search or practice start the session guard turned away. Clients from before `session:blocked` was read here only act on `auction:error`. */
export function refuseAuctionSearch(
  socket: QuizballSocket,
  prepared: Awaited<ReturnType<typeof userSessionGuardService.prepareForQueueJoin>>,
  operation: 'auction:search_start' | 'auction:practice_bot_start',
): void {
  const { snapshot } = prepared;
  const reason = prepared.reason ?? 'ACTIVE_MATCH';
  const message = prepared.message ?? 'You are already in an active session';
  const inRoom = snapshot.waitingLobbyId && snapshot.primaryLobbyStatus !== 'active' && !snapshot.activeMatchId;
  if (reason === 'ACTIVE_MATCH') {
    // No reason while the player's own match is being set up: the screen then waits for it instead of leaving.
    emitAuctionError(socket, { code: 'auction_search_blocked', message, ...(prepared.matchStarting ? {} : { meta: { reason: inRoom ? 'lobby' : 'match' } }) });
  } else {
    emitAuctionError(socket, { code: 'auction_queue_unavailable', message });
  }
  userSessionGuardService.emitBlocked(socket, { reason, message, operation, ...(prepared.matchStarting ? { matchStarting: true } : {}), stateSnapshot: snapshot });
}

/** A server with no Redis holds no tables. Any other failed read stays an error: "none" would cost a player their seat. */
export function noMatchWithoutRedis(error: unknown): null {
  if (error instanceof AuctionStateUnavailableError) return null;
  throw error;
}
