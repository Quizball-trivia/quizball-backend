import { toxicOnSale } from '../modules/emotes/bot-emotes.js';
import { NATIVE_ORIGIN } from '../http/native-origin.js';
import { joinLegacyRooms } from './client-games.js';
import { registerFootballGridHandlers } from './handlers/football-grid.handler.js';
import { registerZoneMatchHandlers } from './handlers/zone-match.handler.js';
import { zoneMatchMatchmakingService } from './services/zone-match-matchmaking.service.js';
import { measureTravel } from './socket-travel.js';
import { LATE_ANSWER_MS } from '../modules/room/games/zone-match/engine/zoneMatch.machine.js';
import { onZoneCategoriesChanged, zoneCategoryCatalog } from '../modules/room/games/zone-match/zone-match.categories.js';
import { releaseZoneMatchBots, takeOverZoneMatchBots } from '../modules/room/games/zone-match/zone-match.bot.js';
import { partyCompletionDbTaskLimiter } from './party-completion-work.js';
import { isRetired } from './serving-servers.js';
import { registerDuelHandlers } from './handlers/duel.handler.js';
import { registerRoomHandlers } from './handlers/room.handler.js';
import { roomRealtimeService } from './services/room-realtime.service.js';
import { onlineQueueService } from './services/online-queue.service.js';
import { duelRealtimeService } from './services/duel-realtime.service.js';
import { footballGridRealtimeService, wireFootballGridLiveChecks } from './services/football-grid-realtime.service.js';
import { footballGridSettlementService } from '../modules/football-grid/football-grid-settlement.service.js';
import { footballGridMaintenanceService } from '../modules/football-grid/football-grid-maintenance.service.js';
import { footballGridDifficultyService } from '../modules/football-grid/football-grid-difficulty.service.js';
import { expireWaitingLobbyDisconnect, startWaitingLobbyDisconnectRecovery, stopWaitingLobbyDisconnectRecovery } from './services/lobby-disconnect.service.js';
import { lobbyJanitorService } from './services/lobby-janitor.service.js';
import { footballGridMatchmakingService } from './services/football-grid-matchmaking.service.js';
import { footballGridRematchService } from './services/football-grid-rematch.service.js';
import { footballGridPresenceService } from './services/football-grid-presence.service.js';
import { handleFootballGridSocketTransition } from './football-grid-socket-transition.js';
import { applyLocalLobbySocketsLeft } from './services/lobby-membership.helpers.js';
import type { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { config } from '../core/config.js';
import { PREVIEW_ORIGINS } from '../core/preview-origin.js';
import { logger } from '../core/logger.js';
import { initRedisClients } from './redis.js';
import { socketAuthMiddleware, type SocketAuthData } from './socket-auth.js';
import {
  connectPartnerSocket,
  partnerSocketAdmitted,
  registerPartnerRankedBlockHandler,
  startPartnerRankedReconciler,
  stopPartnerRankedReconciler,
} from '../modules/partners/games/ranked/ranked-realtime.js';
import { registerFriendsHandlers } from './handlers/friends.handler.js';
import { ONLINE_USERS_KEY, recordLastSeen } from './friend-presence.js';
import { ONLINE_SWEEP_MS, sweepOnlineUsers } from './online-users-sweep.js';
import { registerLobbyHandlers } from './handlers/lobby.handler.js';
import { registerDraftHandlers } from './handlers/draft.handler.js';
import { registerMatchHandlers } from './handlers/match.handler.js';
import { registerWlHandlers } from './handlers/wl.handler.js';
import { registerRankedHandlers } from './handlers/ranked.handler.js';
import { registerWarmupHandlers } from './handlers/warmup.handler.js';
import { registerDevHandlers } from './handlers/dev.handler.js';
import { registerAuctionHandlers } from './handlers/auction.handler.js';
import { runAuctionBotActionTimer } from './services/auction-bot.service.js';
import { runAuctionClueRevealTimer, runAuctionClueStudyTimer } from './services/auction-clue-timer.service.js';
import {
  runAuctionDisconnectDebounceTimer,
  runAuctionDisconnectGraceTimer,
  runAuctionResumeCountdownTimer,
} from './services/auction-disconnect.service.js';
import { runAuctionSoloPickTimeoutTimer } from './services/auction-match-flow.service.js';
import { runAuctionAdvanceRetryTimer } from './services/auction-advance-retry.service.js';
import {
  auctionLifecycleService,
  cancelBootAuctionTimerRearm,
  scheduleBootAuctionTimerRearm,
} from './services/auction-lifecycle.service.js';
import { auctionMatchmakingService } from './services/auction-matchmaking.service.js';
import { runAuctionTurnTimeoutTimer } from './services/auction-turn.service.js';
import {
  auction2LifecycleService,
  runAuction2AdvanceTimer,
  runAuction2BotTimer,
  runAuction2ClockTimer,
  runAuction2DisconnectTimer,
} from './services/auction2-realtime.service.js';
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
} from './socket.types.js';
import { lobbyRealtimeService } from './services/lobby-realtime.service.js';
import { matchRealtimeService } from './services/match-realtime.service.js';
import { rankedMatchmakingService } from './services/ranked-matchmaking.service.js';
import { warmupRealtimeService } from './services/warmup-realtime.service.js';
import { userSessionGuardService } from './services/user-session-guard.service.js';
import { setAuthRealtimeServer } from './services/auth-realtime.service.js';
import { setNotificationsRealtimeServer } from './services/notifications-realtime.service.js';
import { setAuctionPacksRealtimeServer } from './services/auction-packs-realtime.service.js';
import { setLobbyChallengeRealtimeServer } from './services/lobby-challenge-realtime.service.js';
import { trackSocketConnected, trackSocketDisconnected } from '../core/analytics/game-events.js';
import { getRedisClient } from './redis.js';
import { setUserPingMs } from './user-ping.js';
import { acquireLock, releaseLock } from './locks.js';
import {
  resolvePartyQuizRound,
  runPartyQuizRoundTransition,
} from './party-quiz-match-flow.js';
import { finalizeHalftime, resolvePossessionRound, runPossessionAiAnswer } from './possession-match-flow.js';
import { acknowledgeLocalPossessionReady } from './possession-question-dispatch.js';
import {
  drainRealtimeTimerScheduler,
  startRealtimeTimerScheduler,
  type RealtimeTimerPayload,
  type RealtimeTimerHandlers,
} from './realtime-timer-scheduler.js';
import { startStaleMatchSweeper, stopStaleMatchSweeper } from './services/stale-match-sweeper.service.js';
import { buildFinalResultsPayload, emitFinalResultsToMatchParticipants } from './services/match-final-results.service.js';
import { startReservationSweeper, stopReservationSweeper } from './services/synthetic-bot-reservation-sweeper.service.js';
import { cancelBootMatchTimerRearm, scheduleBootMatchTimerRearm } from './services/boot-timer-rearm.service.js';
import { startWlOrchestrator, stopWlOrchestrator } from '../modules/weekend-league/wl-orchestrator.js';
import { startWlRewardsWorker } from '../modules/weekend-league/wl-rewards.js';
import { completeResumeCountdown, resolveExpiredGraceWindow } from './services/match-disconnect.service.js';
import { runRankedDraftStart } from './services/ranked-matchmaking.service.js';
import {
  runDraftAutoBan,
  runDraftGraceExpiry,
  runRankedAiDraftBan,
} from './services/draft-realtime.service.js';
import {
  recordMatchStagePresenceHeartbeat,
  recordMatchStageReady,
} from './services/match-stage-presence.service.js';
import { rankedDebug, rankedDebugUser } from './ranked-debug.js';
import {
  postConnectDbTaskLimiter,
  gameplayDbTaskLimiter,
  socketDbTaskLimiter,
  telemetryDbTaskLimiter,
} from './socket-db-task-limiter.js';
import { ConnectStateBatcher } from './connect-state-batcher.js';
import type { SessionStatePayload } from './socket.types.js';
import { acknowledgeLocalMatchUiReady } from './match-ui-ready-gate.js';
import { socketRuntimeTracker } from './socket-runtime-stats.js';

export type QuizballSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketAuthData
>;
export type QuizballServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketAuthData
>;

const PRESENCE_LOCK_TTL_MS = 3000;
const ONLINE_COUNT_DEBOUNCE_MS = 250;
const ONLINE_COUNT_REFRESH_MS = 10000;
const POST_CONNECT_RETRY_MS = 150;
const POST_CONNECT_MAX_ATTEMPTS = 10;
// pingTimeout sizing: the previous 3s timeout declared a socket dead after any
// ~5s network hiccup — mobile radio wake-ups, wifi roaming and GC pauses
// routinely take 3-8s, so production saw constant false disconnects (mass
// socket-drop bursts pausing 7+ matches at once, diagnosed 2026-06-10).
// 10s absorbs those; worst-case disconnect detection is
// pingInterval + pingTimeout, which the 30s grace flow comfortably covers.
// Intentional exits stay instant (the client emits match:leave).
// pingInterval sizing: every connected socket exchanges a ping/pong pair on
// this cadence for its whole lifetime, whether or not it is in a match, so the
// interval sets a per-socket traffic floor that scales with concurrency, not
// with play. At 2500ms that floor is ~34.6k round-trips per socket per day.
// Each engine.io
// ping is only ~5 payload bytes (~57B on the wire with TCP/IP headers), so at
// today's few-hundred concurrent sockets this is worth ~1-2% of Railway TX, not
// the bulk of it — the compression below is what moves the number. 4000ms keeps
// most of the heartbeat saving while leaving 1s of margin under the 15s ceiling:
// engine.io clears pingTimeoutTimer only on a real pong (ordinary data traffic
// does NOT reset it), so pingInterval + pingTimeout is a hard disconnect budget.
export const SOCKET_HEARTBEAT_CONFIG = {
  pingInterval: 4000,
  pingTimeout: 10000,
} as const;

// Socket.IO v4 leaves permessage-deflate OFF by default, so every frame went
// out as raw JSON. Match/lobby state payloads are repetitive JSON objects that
// compress well.
//
// Context takeover (the default) is what makes this worth doing: the per-socket
// LZ77 window carries across frames, so repeated JSON keys cost almost nothing.
// Measured 2026-09-04 (20 clients, 300 varied broadcasts, real wire bytes):
// 95-96% smaller with takeover vs 34-44% with serverNoContextTakeover. Do NOT
// set serverNoContextTakeover — it throws away most of the win.
//
// windowBits/memLevel are the memory guard, and they are required: ws holds a
// zlib context per connection, and at the default 15-bit window that is
// hundreds of KB per socket against a container that peaks at 1.25 GB.
//
// serverMaxWindowBits/clientMaxWindowBits are NOT redundant with
// zlibDeflateOptions.windowBits. ws builds the context as
// `createDeflateRaw({ ...zlibDeflateOptions, windowBits })` where windowBits
// comes from the NEGOTIATED `<endpoint>_max_window_bits` and falls back to
// zlib's 15-bit default (ws 8.18.3, permessage-deflate.js `_compress`) — so it
// overrides the option and the bound silently does not apply. Measured
// 2026-09-04 at 300 sockets: 793 KB/socket without the negotiated limits vs
// 254 KB/socket with them, at the same 96% compression. A client that cannot
// negotiate the window simply declines the extension (RFC 7692) and falls back
// to uncompressed frames, which is safe.
//
// `threshold` is intentionally NOT relied on: ws only honours it when
// no_context_takeover was negotiated (see ws/lib/sender.js `_firstFragment`
// branch), so with takeover on EVERY frame is deflated regardless. It is kept
// for documentation and forward-compat only.
//
// concurrencyLimit is a process-global cap on simultaneous zlib jobs; it keeps
// a broadcast storm from starving the libuv threadpool. Leave it at 10.
export const SOCKET_COMPRESSION_CONFIG = {
  threshold: 1024,
  concurrencyLimit: 10,
  zlibDeflateOptions: { level: 6, memLevel: 6, windowBits: 13 },
  zlibInflateOptions: { windowBits: 13 },
  serverMaxWindowBits: 13,
  clientMaxWindowBits: 13,
} as const;

let onlineCountDebounceTimer: NodeJS.Timeout | null = null;
let onlineCountRefreshTimer: NodeJS.Timeout | null = null;
let onlineSweepTimer: NodeJS.Timeout | null = null;
let onlineCountInFlight = false;
let lastBroadcastOnlineCount: number | null = null;
const connectStateBatcher = new ConnectStateBatcher(
  (userIds) => userSessionGuardService.resolveStates(userIds)
);

function runSocketDbTask(
  operation: string,
  userId: string,
  task: () => Promise<unknown>
): void {
  void socketDbTaskLimiter.run(task).catch((error) => {
    logger.warn({ error, operation, userId }, 'Socket DB task failed');
  });
}

type DisconnectDbTask = 'lobby_disconnect' | 'match_disconnect';

/**
 * Route a disconnect through the state it was actually bound to. A known
 * match socket cannot also need the lobby DB fallback (and vice versa), while
 * an unbound socket still needs both defensive recovery lookups.
 */
function selectDisconnectDbTasks(binding: {
  lobbyId?: string;
  matchId?: string;
}): DisconnectDbTask[] {
  const hasLobby = Boolean(binding.lobbyId);
  const hasMatch = Boolean(binding.matchId);
  if (hasLobby && !hasMatch) return ['lobby_disconnect'];
  if (hasMatch && !hasLobby) return ['match_disconnect'];
  return ['lobby_disconnect', 'match_disconnect'];
}

async function trackUserOnline(userId: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;
  try {
    await redis.sAdd(ONLINE_USERS_KEY, userId);
  } catch (error) {
    logger.warn({ error, userId }, 'Failed to track user online in Redis');
  }
}

export async function trackUserOffline(io: Pick<QuizballServer, 'in'>, userId: string, member: boolean): Promise<void> {
  const redis = getRedisClient();
  if (!redis) return;

  const lockKey = `presence:user:${userId}`;
  // Another tab's disconnect may hold the lock and have counted this socket as still connected, so wait for it
  // to be released (it expires after PRESENCE_LOCK_TTL_MS at the latest) and check again.
  const giveUpAt = Date.now() + PRESENCE_LOCK_TTL_MS + 1000;
  let lockResult;
  for (;;) {
    try {
      lockResult = await acquireLock(lockKey, PRESENCE_LOCK_TTL_MS);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to acquire presence lock');
      return;
    }
    if (lockResult.acquired) break;
    if (Date.now() >= giveUpAt) {
      logger.warn({ userId }, 'Presence lock still held; offline update skipped');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  try {
    // Only remove if user has no other connected sockets
    const userSockets = await io.in(`user:${userId}`).fetchSockets();
    if (userSockets.length === 0) {
      await Promise.all([redis.sRem(ONLINE_USERS_KEY, userId), member ? recordLastSeen(userId) : undefined]);
    }
  } catch (error) {
    logger.warn({ error, userId }, 'Failed to track user offline in Redis');
  } finally {
    await releaseLock(lockKey, lockResult.token!).catch(() => {});
  }
}

async function getOnlineUserCount(): Promise<number> {
  const redis = getRedisClient();
  if (!redis) return 0;
  try {
    return await redis.sCard(ONLINE_USERS_KEY);
  } catch (error) {
    logger.warn({ error }, 'Failed to get online user count from Redis');
    return 0;
  }
}

async function emitOnlineCount(io: QuizballServer, socket?: QuizballSocket): Promise<void> {
  if (onlineCountInFlight) return;
  onlineCountInFlight = true;
  try {
    const onlineUsers = await getOnlineUserCount();
    if (socket) {
      // A single socket that just connected always needs the current value,
      // even if it matches what everyone else was last told.
      socket.emit('presence:online_count', { onlineUsers });
      return;
    }
    // The refresh timer fires every 10s regardless of whether the count moved,
    // and this is a global fan-out to every connected socket. Re-broadcasting
    // an unchanged number cost 185 MB/day at 200 sockets and would be 4.6 GB/day
    // at 5,000 (measured 2026-09-04), for zero client-visible change.
    if (onlineUsers === lastBroadcastOnlineCount) return;
    lastBroadcastOnlineCount = onlineUsers;
    io.emit('presence:online_count', { onlineUsers });
  } catch (error) {
    logger.warn({ error }, 'Failed to emit online user count');
  } finally {
    onlineCountInFlight = false;
  }
}

function scheduleOnlineCountBroadcast(io: QuizballServer): void {
  if (onlineCountDebounceTimer) {
    clearTimeout(onlineCountDebounceTimer);
  }
  onlineCountDebounceTimer = setTimeout(() => {
    onlineCountDebounceTimer = null;
    void emitOnlineCount(io);
  }, ONLINE_COUNT_DEBOUNCE_MS);
}

async function runPostConnectHydration(
  io: QuizballServer,
  socket: QuizballSocket,
  initialSnapshot: SessionStatePayload,
  attempt = 0
): Promise<void> {
  if (!socket.connected) return;

  const userId = socket.data.user.id;
  let lockAcquired = false;
  let preparedSnapshot: SessionStatePayload | null = null;
  try {
    if (initialSnapshot.state === 'IDLE') {
      // The common path is read-only. Avoid taking the transition lock so an
      // immediate lobby:create/search command cannot race and lose to optional
      // connection hydration.
      preparedSnapshot = initialSnapshot;
      lockAcquired = true;
    } else {
      const lockResult = await userSessionGuardService.withUserSessionLock(
        userId,
        async () => userSessionGuardService.prepareForConnect(io, userId),
        { waitMs: POST_CONNECT_RETRY_MS }
      );
      if (lockResult) preparedSnapshot = lockResult;
      lockAcquired = lockResult !== null;
    }
  } catch (error) {
    logger.warn({ error, userId, attempt }, 'Failed to prepare session state on connect');
  }

  if (!lockAcquired) {
    if (attempt === 0) {
      logger.warn({ userId, socketId: socket.id }, 'Session lock busy on connect, scheduling rejoin retry');
      try {
        const snapshot = await userSessionGuardService.resolveState(userId);
        userSessionGuardService.emitBlocked(socket, {
          reason: 'TRANSITION_IN_PROGRESS',
          message: 'Session transition in progress. State will update when ready.',
          operation: 'connect',
          stateSnapshot: snapshot,
        });
        await matchRealtimeService.emitPendingForfeitIfAny(socket);
        await matchRealtimeService.emitPendingPartyDropoutIfAny(socket);
      } catch (error) {
        logger.warn({ error, userId }, 'Failed to emit blocked state on connect');
      }
    }

    if (attempt < POST_CONNECT_MAX_ATTEMPTS) {
      const delayMs = POST_CONNECT_RETRY_MS * (attempt + 1);
      setTimeout(() => {
        runLimitedPostConnectHydration(io, socket, attempt + 1);
      }, delayMs);
    } else {
      logger.warn(
        { userId, socketId: socket.id, attempts: attempt + 1 },
        'Post-connect hydration exhausted retries'
      );
    }
    return;
  }

  if (preparedSnapshot?.activeMatchId) {
    try {
      await matchRealtimeService.rejoinActiveMatchOnConnect(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to rejoin active match on connect');
    }
  }

  if (!socket.data.matchId && preparedSnapshot?.waitingLobbyId) {
    try {
      await lobbyRealtimeService.rejoinWaitingLobbyOnConnect(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to rejoin waiting lobby on connect');
    }
  }

  if (!socket.data.matchId && !socket.data.lobbyId && preparedSnapshot?.waitingLobbyId) {
    try {
      await lobbyRealtimeService.rejoinActiveDraftLobbyOnConnect(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to rejoin active draft lobby on connect');
    }
  }

  if (!socket.data.matchId && !socket.data.lobbyId) {
    try {
      await auctionLifecycleService.rejoinActiveAuctionMatchOnConnect(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to rejoin active auction match on connect');
    }
  }

  if (!socket.data.matchId && !socket.data.lobbyId) {
    try {
      await auction2LifecycleService.rejoinOnConnect(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to rejoin active auction 2.0 match on connect');
    }
  }

  // Results only — live-match rejoin already happened above via
  // rejoinActiveMatchOnConnect. This no-ops unless the user has a terminalized
  // grid match whose result never reached them.
  //
  // Flag-gated so mature modes pay nothing for it: with Grid off this costs
  // ranked/auction connects zero queries, and every connect is on the hot path
  // that reconnect storms hammer.
  // Skipped when hydration already bound this socket to a live match of any
  // mode: an old grid result must not land on top of a ranked/auction rejoin.
  await duelRealtimeService.onConnect(io, socket).catch((error) => {
    logger.warn({ error, userId }, 'Failed to point a reconnecting player at their duel');
  });
  // A live duel is live gameplay too: no older result may replay over it (even when its presence update failed).
  // A failed lookup counts as "maybe": pending results wait for a later connect.
  await roomRealtimeService.onConnect(io, socket).catch((error) => {
    logger.warn({ error, userId }, 'Failed to point a reconnecting player at their room game');
  });
  const inDuel = Boolean(socket.data.duelMatchId) || !socket.data.duelChecked
    || Boolean(socket.data.roomMatchId) || !socket.data.roomChecked;
  if (config.FOOTBALL_GRID_QUEUE_ENABLED && !socket.data.matchId && !inDuel) {
    try {
      await footballGridRealtimeService.flushPendingGridResultsOnConnect(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to flush pending grid results on connect');
    }
  }

  if (!socket.data.matchId) {
    try {
      await lobbyRealtimeService.emitPendingChallengeInvitesOnConnect(socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to emit pending challenge invites on connect');
    }
  }

  if (!socket.data.matchId && !inDuel) {
    try {
      await matchRealtimeService.emitPendingForfeitIfAny(socket);
      await matchRealtimeService.emitPendingPartyDropoutIfAny(socket);
      await matchRealtimeService.emitLastMatchResultIfAny(io, socket);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to emit last match results on connect');
    }
  }

  if (preparedSnapshot?.state === 'IDLE') {
    userSessionGuardService.emitSnapshot(io, userId, preparedSnapshot);
  } else {
    try {
      await userSessionGuardService.emitState(io, userId);
    } catch (error) {
      logger.warn({ error, userId }, 'Failed to emit session state on connect');
    }
  }
}

function runLimitedPostConnectHydration(
  io: QuizballServer,
  socket: QuizballSocket,
  attempt = 0
): void {
  void (async () => {
    // Resolve connection state before entering the four-task follow-up limiter.
    // Keeping this lookup inside the limiter prevented the 250-user batcher
    // from ever collecting more than four users during a connection wave.
    const initialSnapshot = await connectStateBatcher.resolve(socket.data.user.id);
    if (!socket.connected) return;
    const hydrate = () =>
      runPostConnectHydration(io, socket, initialSnapshot, attempt);
    if (initialSnapshot.state === 'IDLE') {
      await postConnectDbTaskLimiter.run(hydrate);
    } else {
      await postConnectDbTaskLimiter.runPriority(hydrate);
    }
  })().catch((error) => {
    logger.warn(
      {
        error,
        userId: socket.data.user.id,
        socketId: socket.id,
        attempt,
      },
      'Post-connect hydration task failed'
    );
  });
}

/**
 * The durable realtime-timer handler map. Exported so the regression harness can
 * drive the exact same timer wiring the production server uses (avoids drift
 * between what the harness exercises and what actually runs).
 */
export function buildRealtimeTimerHandlers(): RealtimeTimerHandlers {
  return {
    lobby_waiting_disconnect: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind === 'lobby_waiting_disconnect') await expireWaitingLobbyDisconnect(server, payload);
    },
    wl_tick: async (io, payload) => {
      if (payload.kind !== 'wl_tick') return;
      // Hint only: the scoped advance verifies Redis time + CAS state itself,
      // and the reconciler re-arms anything a lost hint missed.
      const { wlAdvanceOneTournament } = await import('../modules/weekend-league/wl-orchestrator.js');
      await wlAdvanceOneTournament(io, payload.tournamentId);
    },
    auction_advance_retry: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_advance_retry') return;
      await runAuctionAdvanceRetryTimer(server, payload);
    },
    auction_bot_action: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_bot_action') return;
      await runAuctionBotActionTimer(server, payload);
    },
    auction_clue_reveal: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_clue_reveal') return;
      await runAuctionClueRevealTimer(server, payload);
    },
    auction_clue_study: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_clue_study') return;
      await runAuctionClueStudyTimer(server, payload);
    },
    auction_disconnect_debounce: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_disconnect_debounce') return;
      await runAuctionDisconnectDebounceTimer(server, payload);
    },
    auction_disconnect_grace: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_disconnect_grace') return;
      await runAuctionDisconnectGraceTimer(server, payload);
    },
    auction_matchmaking_fill: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_matchmaking_fill') return;
      await auctionMatchmakingService.runFillTimer(server, payload);
    },
    auction_resume_countdown: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_resume_countdown') return;
      await runAuctionResumeCountdownTimer(server, payload);
    },
    auction_solo_pick_timeout: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_solo_pick_timeout') return;
      await runAuctionSoloPickTimeoutTimer(server, payload);
    },
    auction_turn_timeout: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction_turn_timeout') return;
      await runAuctionTurnTimeoutTimer(server, payload);
    },
    auction2_advance: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction2_advance') return;
      await runAuction2AdvanceTimer(server, payload);
    },
    auction2_bot: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction2_bot') return;
      await runAuction2BotTimer(server, payload);
    },
    auction2_clock: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction2_clock') return;
      await runAuction2ClockTimer(server, payload);
    },
    auction2_disconnect: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'auction2_disconnect') return;
      await runAuction2DisconnectTimer(server, payload);
    },
    draft_ai_ban: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'draft_ai_ban') return;
      await runRankedAiDraftBan(server, payload.lobbyId, payload.aiUserId);
    },
    draft_auto_ban: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'draft_auto_ban') return;
      await runDraftAutoBan(server, payload.lobbyId, {
        requireUiReady: payload.requireUiReady,
        forceAtMs: payload.forceAtMs,
      });
    },
    draft_grace_expiry: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'draft_grace_expiry') return;
      await runDraftGraceExpiry(server, payload.lobbyId, payload.disconnectedUserId);
    },
    football_grid_phase: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'football_grid_phase') return;
      await footballGridRealtimeService.handlePhaseTimer(server, payload);
    },
    duel_phase: async (server, payload: RealtimeTimerPayload) => {
      await duelRealtimeService.handlePhaseTimer(server, payload);
    },
    room_phase: async (server, payload: RealtimeTimerPayload) => {
      await roomRealtimeService.handlePhaseTimer(server, payload);
    },
    football_grid_matchmaking_fallback: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'football_grid_matchmaking_fallback') return;
      await footballGridMatchmakingService.handleFallbackTimer(server, payload.searchId, payload.userId);
    },
    zone_match_matchmaking_fallback: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'zone_match_matchmaking_fallback') return;
      await zoneMatchMatchmakingService.handleFallbackTimer(server, payload.searchId, payload.userId);
    },
    // (Its own kind: a server from before partners' Kick Off must never seat such a search in a Quizball match.)
    partner_kick_off_fallback: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'partner_kick_off_fallback') return;
      await zoneMatchMatchmakingService.handleFallbackTimer(server, payload.searchId, payload.userId, true);
    },
    football_grid_bot_action: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'football_grid_bot_action') return;
      await footballGridRealtimeService.handleBotActionTimer(server, payload);
    },
    football_grid_rematch_expiry: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'football_grid_rematch_expiry') return;
      await footballGridRematchService.expire(server, payload.seriesId, payload.expectedSeriesVersion);
    },
    football_grid_presence_expiry: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'football_grid_presence_expiry') return;
      await footballGridRealtimeService.handlePresenceExpiryTimer(server, payload);
    },
    party_question: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'party_question') return;
      await resolvePartyQuizRound(server, payload.matchId, payload.qIndex, true);
    },
    party_round_transition: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'party_round_transition') return;
      await runPartyQuizRoundTransition(
        server,
        payload.matchId,
        payload.resolvedQIndex,
        payload.nextQIndex
      );
    },
    possession_ai_answer: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'possession_ai_answer') return;
      await runPossessionAiAnswer(
        server,
        payload.matchId,
        payload.qIndex,
        payload.plannedAnswerTimeMs,
        payload.plannedClueIndex,
        payload.plannedIsCorrect,
        payload.plannedFoundCount,
        payload.plannedPutInOrderCount,
        payload.plannedClueSolved,
      );
    },
    possession_halftime: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'possession_halftime') return;
      await finalizeHalftime(server, payload.matchId);
    },
    possession_question: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'possession_question') return;
      await resolvePossessionRound(server, payload.matchId, payload.qIndex, true);
    },
    match_final_results: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'match_final_results') return;
      const results = await buildFinalResultsPayload(payload.matchId, payload.resultVersion);
      // Throwing keeps this dedicated timer retryable even after the match
      // is terminal and its question timers have been cleared.
      if (!results) throw new Error(`Final results unavailable for ${payload.matchId}`);
      await emitFinalResultsToMatchParticipants(server, payload.matchId, results);
    },
    match_disconnect_forfeit: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'match_disconnect_forfeit') return;
      await resolveExpiredGraceWindow(server, payload.matchId, payload.disconnectedUserId);
    },
    match_resume_countdown: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'match_resume_countdown') return;
      await completeResumeCountdown(server, payload.matchId, payload.pauseStartedAtMs);
    },
    ranked_draft_start: async (server, payload: RealtimeTimerPayload) => {
      if (payload.kind !== 'ranked_draft_start') return;
      await runRankedDraftStart(server, payload.lobbyId, payload.userAId, payload.userBId);
    },
  };
}

let unregisterPartnerRankedBlock: (() => void) | null = null;

/** Stops the Freecroco ranked block handler and reconciler (shutdown, or before re-initialising). */
export function stopPartnerRankedRealtime(): Promise<void> {
  unregisterPartnerRankedBlock?.();
  unregisterPartnerRankedBlock = null;
  return stopPartnerRankedReconciler();
}

/** Sent by an open page on its own; everything else is the player doing something. */
const BACKGROUND_EVENTS: ReadonlySet<string> = new Set(['connection:ping', 'connection:rtt', 'match:presence_heartbeat', 'grid:presence_heartbeat']);

/** Another server plays this one's Kick Off bot seats from here on. */
export async function handOverZoneMatchBots(io: QuizballServer): Promise<number> {
  return releaseZoneMatchBots((seat) => io.serverSideEmit('zone:bots_released', [seat]));
}

/**
 * Leaves the work all servers share (due timers, matchmaking, sweeps) to the others. A stopping server must not start
 * anything new that would live only in its memory, and must not judge new searches by its old settings. Its own
 * players notice nothing: every deadline they set goes to Redis or Postgres, where the others pick it up.
 */
export async function stopSharedWork(): Promise<void> {
  rankedMatchmakingService.stop();
  const auctionStarts = auctionMatchmakingService.stopTaking();
  footballGridMatchmakingService.stopSweep();
  footballGridMatchmakingService.stopRecovery();
  onlineQueueService.stopTaking();
  cancelBootAuctionTimerRearm();
  cancelBootMatchTimerRearm();
  stopStaleMatchSweeper();
  stopReservationSweeper();
  lobbyJanitorService.stop();
  stopWlOrchestrator();
  roomRealtimeService.stopDeadlinePoll();
  await Promise.all([drainRealtimeTimerScheduler(), auctionStarts, auction2LifecycleService.stopUnsavedSweep()]);
}

/** Stops every realtime loop this server still runs, once its players are gone. */
export async function stopRealtimeLoops(): Promise<void> {
  if (onlineCountRefreshTimer) clearInterval(onlineCountRefreshTimer);
  if (onlineSweepTimer) clearInterval(onlineSweepTimer);
  if (onlineCountDebounceTimer) clearTimeout(onlineCountDebounceTimer);
  footballGridSettlementService.stop();
  footballGridMaintenanceService.stop();
  footballGridDifficultyService.stopNightly();
  stopWaitingLobbyDisconnectRecovery();
  footballGridRematchService.stopRecovery();
  footballGridRealtimeService.stopCommandRecovery();
  duelRealtimeService.stopRecovery();
  roomRealtimeService.stopRecovery();
  onlineQueueService.stop();
  await stopSharedWork();
}

/** Whether socket work (disconnects, connects, party endings) is still running or waiting. */
export function socketWorkPending(): boolean {
  return [socketDbTaskLimiter, postConnectDbTaskLimiter, gameplayDbTaskLimiter, partyCompletionDbTaskLimiter, telemetryDbTaskLimiter]
    .some((limiter) => limiter.stats().active + limiter.stats().queued > 0);
}

export async function initSocketServer(httpServer: HttpServer): Promise<QuizballServer> {
  const io: QuizballServer = new Server(httpServer, {
    cors: {
      origin: [NATIVE_ORIGIN, ...(config.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean), ...PREVIEW_ORIGINS],
      credentials: true,
      // Only matters for the HTTP polling fallback (clients are websocket-only
      // today): cache preflight verdicts instead of the 5s browser default.
      maxAge: 7200,
    },
    // Balance: disconnect feedback within ~14s worst case (opponent then
    // sees the grace overlay) vs. NOT killing sockets on routine mobile
    // network hiccups — see SOCKET_HEARTBEAT_CONFIG for the sizing rationale.
    pingInterval: SOCKET_HEARTBEAT_CONFIG.pingInterval,
    pingTimeout: SOCKET_HEARTBEAT_CONFIG.pingTimeout,
    // INCIDENT 2026-09-04/05: compression negotiation with fixed 13-bit
    // windows breaks WebKit — Safari/iOS does not offer client_max_window_bits,
    // and RFC 7692 obliges a client to FAIL the connection when the server
    // responds with a parameter it never offered. Result: every iOS player
    // (~124 users, ~9K failures in 12h) got "websocket error" on connect while
    // Chrome-engine clients negotiated fine. Compression stays OFF until a
    // WebKit-safe config is proven on staging against a real iOS client.
    perMessageDeflate: false,
  });

  const { pubClient, subClient } = await initRedisClients();

  pubClient.on('error', (err) => {
    logger.error({ err }, 'Redis pub client error');
  });
  subClient.on('error', (err) => {
    logger.error({ err }, 'Redis sub client error');
  });

  io.adapter(createAdapter(pubClient, subClient));

  // A match's kickoff gate lives on the replica that started it, while each
  // player's sticky websocket may live on either replica. Forward an ack that
  // misses locally to every peer; only the replica owning the gate consumes it.
  io.on('match:ui_ready_ack', (userId, matchId, phase) => {
    acknowledgeLocalMatchUiReady(io, userId, matchId, phase);
  });

  io.on('match:next_question_ack', (userId, matchId, qIndex) => {
    acknowledgeLocalPossessionReady(userId, matchId, qIndex);
  });

  io.on('grid:socket_transition', (payload) => {
    handleFootballGridSocketTransition(io, payload);
  });

  io.on('lobby:sockets_left', (payload) => {
    void applyLocalLobbySocketsLeft(io, payload).catch((error) => {
      logger.warn({ error, lobbyId: payload.lobbyId }, 'Lobby leave failed on the owning replica');
    });
  });

  onZoneCategoriesChanged(() => { io.serverSideEmit('zone:categories_changed'); });
  io.on('zone:categories_changed', () => { zoneCategoryCatalog.forget(); });
  io.on('zone:bots_released', (seats) => {
    if (!isRetired()) takeOverZoneMatchBots(io, seats);
  });

  // Lets services force-disconnect a user's sockets without importing socket-server
  // (which would create a cycle through socket-auth → users.service).
  setAuthRealtimeServer(io);
  // Lets the notifications service push to a user's room without importing socket-server.
  setNotificationsRealtimeServer(io);
  // Lets the store (a payment landing, a refund) refresh the buyer's Auction rooms.
  setAuctionPacksRealtimeServer(io);
  // Lets the bot challenge responder (a background worker with no socket of its
  // own) deliver a decline to the challenger's room.
  setLobbyChallengeRealtimeServer(io);

  startRealtimeTimerScheduler(io, buildRealtimeTimerHandlers());

  startStaleMatchSweeper(io);
  // Reconciliation sweeper for stranded persistent-bot reservations. NOT flag-
  // gated (kill-switch safety): it must keep reconciling reservations created
  // while PERSISTENT_BOTS_ENABLED was on even after the flag is turned off. Its
  // work list is expired reservations, so with an empty table it is effectively
  // idle regardless.
  startReservationSweeper();
  footballGridSettlementService.start();
  footballGridMaintenanceService.start();
  footballGridDifficultyService.startNightly();
  lobbyJanitorService.start(io);
  startWaitingLobbyDisconnectRecovery(io);
  footballGridPresenceService.startNodeHeartbeat();
  footballGridRematchService.startRecovery(io);
  footballGridRealtimeService.startCommandRecovery(io);
  duelRealtimeService.startRecovery(io);
  duelRealtimeService.startMaintenance(io);
  roomRealtimeService.startRecovery(io);
  roomRealtimeService.startMaintenance(io);
  onlineQueueService.start(io);
  footballGridMatchmakingService.startRecovery(io);
  footballGridMatchmakingService.startSweep(io);

  // A deploy can land inside an in-process round-transition window (ready-ack
  // gates, inter-question delay) — re-arm timers for every active match so no
  // match silently freezes until the 15-minute sweeper.
  scheduleBootMatchTimerRearm(io);
  startWlOrchestrator(io);
  startWlRewardsWorker();
  scheduleBootAuctionTimerRearm(io);
  auction2LifecycleService.startUnsavedSweep(io);
  // Known before the first match asks: that one is dealt while others wait.
  void toxicOnSale();
  void auction2LifecycleService.rearmOnBoot(io).catch((error) => {
    logger.warn({ error }, 'Auction 2.0 boot timer re-arm failed');
  });
  void footballGridRealtimeService.rearmActiveMatches().catch((error) => {
    logger.warn({ error }, 'Football Grid boot timer re-arm failed');
  });

  rankedMatchmakingService.start(io);
  auctionMatchmakingService.start(io);
  // A re-initialised server must not keep reconciling or handling blocks through the previous one.
  await stopPartnerRankedRealtime();
  unregisterPartnerRankedBlock = registerPartnerRankedBlockHandler(io);
  startPartnerRankedReconciler(io);

  if (onlineCountRefreshTimer) {
    clearInterval(onlineCountRefreshTimer);
  }
  onlineCountRefreshTimer = setInterval(() => {
    void emitOnlineCount(io);
  }, ONLINE_COUNT_REFRESH_MS);
  onlineCountRefreshTimer.unref();
  if (onlineSweepTimer) clearInterval(onlineSweepTimer);
  onlineSweepTimer = setInterval(() => {
    void sweepOnlineUsers(io, (userId) => trackUserOffline(io, userId, false)).catch((error) => {
      logger.warn({ error }, 'Online users sweep failed');
    });
  }, ONLINE_SWEEP_MS);
  onlineSweepTimer.unref();

  io.use(socketAuthMiddleware);

  wireFootballGridLiveChecks(io);
  io.on('connection', async (socket: QuizballSocket) => {
    socketRuntimeTracker.connected();
    const user = socket.data.user;
    socket.join(`user:${user.id}`);
    // Before any lobby or match is bound: a tab that cannot draw a gated game never hears of one.
    joinLegacyRooms(socket);
    // First of all: the partner check after it can take a while, and an action counts from when it arrived.
    socket.use(([event], next) => {
      if (!BACKGROUND_EVENTS.has(event)) socket.data.lastActionAt = Date.now();
      next();
    });
    // Before any handler: a partner socket may send only the ranked events, and nothing until it is admitted.
    const partnerAdmission = socket.data.partner ? connectPartnerSocket(io, socket) : null;

    // Store connection time for session duration tracking
    const connectedAt = Date.now();
    socket.data.connectedAt = connectedAt;
    trackSocketConnected(user.id);

    // Register handlers immediately so early buffered client events are not dropped.
    registerLobbyHandlers(io, socket);
    registerFriendsHandlers(io, socket);
    registerRankedHandlers(io, socket);
    registerDraftHandlers(io, socket);
    registerMatchHandlers(io, socket);
    registerWarmupHandlers(io, socket);
    registerAuctionHandlers(io, socket);
    registerFootballGridHandlers(io, socket);
    registerZoneMatchHandlers(io, socket);
    registerDuelHandlers(io, socket);
    registerRoomHandlers(io, socket);
    registerDevHandlers(io, socket);
    registerWlHandlers(io, socket);

    measureTravel(socket);
    socket.on('connection:ping', (payload, ack) => {
      ack?.({
        sentAt: Number(payload?.sentAt ?? Date.now()),
        serverNow: new Date().toISOString(),
        // This server judges this socket's answers; the match itself may have been moved on by a newer or older one.
        zoneLateMs: LATE_ANSWER_MS,
      });
    });

    socket.on('connection:rtt', (payload) => {
      const rttMs = Number(payload?.rttMs);
      if (!Number.isFinite(rttMs)) return;
      // Best-effort: never let a ping report break the socket pipeline.
      void setUserPingMs(user.id, rttMs).catch((error) => {
        logger.warn({ error, userId: user.id }, 'Failed to store user RTT');
      });
    });

    socket.on('match:presence_heartbeat', (payload) => {
      const matchId = typeof payload?.matchId === 'string' ? payload.matchId : '';
      const stageKey = typeof payload?.stageKey === 'string' ? payload.stageKey : '';
      if (!matchId || !socket.rooms.has(`match:${matchId}`)) return;
      void recordMatchStagePresenceHeartbeat({ matchId, stageKey, userId: user.id, socketId: socket.id }).catch((error) => {
        logger.warn({ error, matchId, stageKey, userId: user.id }, 'Failed to record match stage heartbeat');
      });
    });

    socket.on('match:stage_ready', (payload) => {
      const matchId = typeof payload?.matchId === 'string' ? payload.matchId : '';
      const stageKey = typeof payload?.stageKey === 'string' ? payload.stageKey : '';
      if (!matchId || !socket.rooms.has(`match:${matchId}`)) return;
      void recordMatchStageReady({ matchId, stageKey, userId: user.id }).catch((error) => {
        logger.warn({ error, matchId, stageKey, userId: user.id }, 'Failed to record match stage ready');
      });
    });

    socket.on('disconnecting', () => { socket.data.roomsLeft = [...socket.rooms]; });

    socket.on('disconnect', (reason) => {
      socketRuntimeTracker.disconnected();
      // matchId/lobbyId included so a silent handleMatchDisconnect early-return
      // (socket missing its matchId while a match is live) is diagnosable from
      // logs — observed once on staging (reconnect_smoke 2026-06-10) where a
      // mid-match disconnect produced no pause and no skip.
      logger.info(
        {
          userId: user.id,
          socketId: socket.id,
          reason,
          matchId: socket.data.matchId ?? null,
          lobbyId: socket.data.lobbyId ?? null,
        },
        'Socket disconnected'
      );
      rankedDebug('socket_disconnected', {
        user: rankedDebugUser(user.id),
        socket: socket.id,
        reason,
      });
      // Calculate actual session duration from connection time
      const durationMs = Date.now() - (socket.data.connectedAt ?? connectedAt);
      trackSocketDisconnected(user.id, reason, durationMs);
      // A refused partner socket (a stale handshake) handled nothing: its disconnect must not end the live session's
      // search or match.
      if (!partnerSocketAdmitted(socket.data)) return;
      warmupRealtimeService.handleSocketDisconnect(socket.id);
      if (duelRealtimeService.mayHoldDuelSeat(socket)) {
        runSocketDbTask('duel_disconnect', user.id, () => duelRealtimeService.handleSocketDisconnect(io, user.id));
      }
      if (roomRealtimeService.mayHoldRoomSeat(socket)) {
        runSocketDbTask('room_disconnect', user.id, () => roomRealtimeService.handleSocketDisconnect(io, user.id));
      }
      const disconnectDbTasks = selectDisconnectDbTasks(socket.data);
      if (disconnectDbTasks.includes('lobby_disconnect')) {
        runSocketDbTask('lobby_disconnect', user.id, () =>
          lobbyRealtimeService.handleLobbyDisconnect(io, socket)
        );
      }
      if (socket.data.gridMatchId) {
        runSocketDbTask('football_grid_disconnect', user.id, () => footballGridRealtimeService.handleSocketDisconnect(io, socket));
      } else if (disconnectDbTasks.includes('match_disconnect')) {
        runSocketDbTask('match_disconnect', user.id, () =>
          matchRealtimeService.handleMatchDisconnect(io, socket)
        );
      }
      runSocketDbTask('ranked_disconnect', user.id, () => rankedMatchmakingService.handleSocketDisconnect(io, socket));
      runSocketDbTask('football_grid_matchmaking_disconnect', user.id, () => footballGridMatchmakingService.handleSocketDisconnect(io, socket));
      runSocketDbTask('zone_match_matchmaking_disconnect', user.id, () => zoneMatchMatchmakingService.handleSocketDisconnect(io, socket));
      runSocketDbTask('auction_matchmaking_disconnect', user.id, () => auctionMatchmakingService.handleSocketDisconnect(io, socket));
      runSocketDbTask('auction_match_disconnect', user.id, () => auctionLifecycleService.handleAuctionSocketDisconnect(io, socket));
      runSocketDbTask('auction2_match_disconnect', user.id, () => auction2LifecycleService.handleSocketDisconnect(io, socket));
      runSocketDbTask('presence_offline', user.id, () => trackUserOffline(io, user.id, !user.is_guest && !socket.data.partner));
      scheduleOnlineCountBroadcast(io);
    });

    logger.debug(
      { userId: user.id, socketId: socket.id, transport: socket.conn.transport.name },
      'Socket connected'
    );
    rankedDebug('socket_connected', {
      user: rankedDebugUser(user.id),
      socket: socket.id,
      transport: socket.conn.transport.name,
    });
    // Partner players are not part of Quizball's online presence.
    if (!socket.data.partner) void trackUserOnline(user.id);
    void emitOnlineCount(io, socket);
    scheduleOnlineCountBroadcast(io);
    if (partnerAdmission) {
      void partnerAdmission.then((admitted) => {
        if (admitted) runLimitedPostConnectHydration(io, socket);
      });
    } else {
      runLimitedPostConnectHydration(io, socket);
    }
  });

  return io;
}

export const __socketServerInternals = {
  selectDisconnectDbTasks,
};
