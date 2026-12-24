import { assertCapability } from '../../modules/users/capabilities.js';
import { karmaRealtimeService } from './karma-realtime.service.js';
import { randomUUID } from 'crypto';
import { emitAuctionMatchFound, botPlayerSummaries } from './auction-prematch.js';
import { ErrorCode } from '../../core/errors.js';
import { harnessDelayMs } from '../../core/harness-timing.js';
import { logger } from '../../core/logger.js';
import { appMetrics, setAuctionMatchmakingQueueDepth } from '../../core/metrics.js';
import { acquireLock, releaseLock } from '../locks.js';
import { getRedisClient } from '../redis.js';
import { config } from '../../core/config.js';
import { cancelRealtimeTimer, scheduleRealtimeTimer } from '../realtime-timer-scheduler.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import {
  auctionContentService,
  type AuctionContentLocale,
} from '../../modules/auction/index.js';
import { AuctionContentUnavailableError, AuctionStartingPriceUnavailableError } from '../../modules/auction/auction.errors.js';
import type { FormationName } from '../../modules/auction/auction.types.js';
import { FORMATION_BY_NAME } from '../../modules/auction/auction.constants.js';
import {
  parseStoredAvatarCustomization,
  type AvatarCustomization,
} from '../../modules/users/avatar-customization.js';
import {
  AUCTION_QUEUE_MAX_SEATS,
  activeAuctionMatchIdForUser,
  auctionMatchExists,
  auctionQueueSeatCount,
  clearAuctionUserMatchIndexAnyMode,
  isAuction2Enabled,
  isUserInLiveAuctionMatchAnyMode,
  rejoinAuctionMatchAnyMode,
  startAuctionMatchInCurrentMode,
} from './auction-mode.js';
import { countCancel, isSameSearch, isSearchCancelled, rememberCancelledSearch, rememberResumedSearch, watchCancels } from './cancelled-search.js';
import { userSessionGuardService } from './user-session-guard.service.js';
import { AUCTION_RANK_KEY, auctionRankedOn, withAuctionRank } from '../../modules/auction/v2/auction2.rank.js';
import { roomRepo } from '../../modules/room/room.repo.js';
import { closestTable } from '../../modules/matchmaking/opponent-pick.js';
import { auction2ContentService } from '../../modules/auction/v2/auction2-content.service.js';
import { isRetired } from '../serving-servers.js';
import { resolveHumanAvatars } from './auction-realtime.service.js';
import type {
  AuctionQueuedPlayerSummary,
  AuctionSearchCancelledPayload,
  AuctionSearchStartedPayload,
  AuctionSearchStatusPayload,
} from '../socket.types.js';
import {
  emitAuctionError,
  refuseAuctionSearch,
  toAuctionErrorPayload,
} from './auction-action-errors.js';

const AUCTION_MM_QUEUE_KEY = 'auction:mm:queue';
const AUCTION_MM_USER_MAP_KEY = 'auction:mm:user';
const AUCTION_MM_SEARCH_KEY_PREFIX = 'auction:mm:search:';
const AUCTION_MM_CLAIM_KEY_PREFIX = 'auction:mm:claim:';
const AUCTION_MM_CLAIMS_KEY = 'auction:mm:claims';
const AUCTION_MM_CLAIM_USER_MAP_KEY = 'auction:mm:claim:user';
const SHARED_PAIRING_USER_KEY_PREFIX = 'session:pairing:user:';
const AUCTION_MM_LOCK_KEY = 'lock:auction:mm';
const AUCTION_MM_LOCK_TTL_MS = 30_000;
const AUCTION_MM_CLAIM_LEASE_MS = 60_000;
const AUCTION_MM_CLAIM_HEARTBEAT_MS = 15_000;
const AUCTION_MM_CLAIM_TTL_SEC = 10 * 60;
const AUCTION_MM_DRAIN_INTERVAL_MS = 250;
const AUCTION_MM_RECOVERY_INTERVAL_MS = 5_000;
const AUCTION_MM_MAX_CONCURRENT_STARTS = 4;
const AUCTION_MM_MAX_GROUPS_PER_DRAIN = 12;
const AUCTION_MM_HUMAN_JOIN_WINDOW_MS = 5_000;
const AUCTION_MM_HUMAN_WAIT_EXTENSION_MS = 4_000;
// A claimed search whose match failed to start is requeued this soon; after
// this many consecutive failures it is dropped with a client-visible error.
const AUCTION_MM_START_RETRY_MS = 3_000;
const AUCTION_MM_MAX_START_FAILURES = 3;
const AUCTION_MM_SEARCH_TTL_SEC = 120;
// Ranked-style fallback begins after this wait: any empty seats are filled by
// selected smart-bot profiles. The wait is RANDOMIZED per search — a fixed
// 10s meant every solo queue popped at the same instant, which read as
// scripted (owner feedback 2026-08-26): sometimes the lobby fills fast,
// sometimes it drags, like a real queue.
const AUCTION_FALLBACK_MIN_MS = 5_000;
const AUCTION_FALLBACK_MAX_MS = 18_000;
function randomFallbackDelayMs(): number {
  return harnessDelayMs(
    AUCTION_FALLBACK_MIN_MS + Math.random() * (AUCTION_FALLBACK_MAX_MS - AUCTION_FALLBACK_MIN_MS),
    1_000
  );
}
/** How long joining the queue waits for the card's stats beyond its own checks. */
const QUEUED_CARD_WAIT_MS = 150;
const AUCTION_SEARCH_CANCEL_TIMER_KEY_PREFIX = 'auction:mm:fill:';

type QueuedCard = Pick<AuctionQueuedPlayerSummary, 'country' | 'favoriteClub' | 'tier' | 'rp' | 'ballId'>;

interface QueuedAuctionSearch {
  searchId: string;
  userId: string;
  displayName: string;
  /** Database-backed layered avatar shown to every player in the waiting room. */
  avatarCustomization?: AvatarCustomization | null;
  /** Auction 2.0: the stats shown over his head while the table fills. */
  card?: QueuedCard;
  locale: AuctionContentLocale;
  formation?: FormationName;
  queuedAt: number;
  fallbackAt: number;
  /** Transient match-start failures while this search was claimed — the search
   *  is requeued (not dropped) until AUCTION_MM_MAX_START_FAILURES. */
  startFailures?: number;
  /** A near-deadline human arrival can extend this search once, never more. */
  humanWaitExtended?: boolean;
  /** Searched from a client that can only draw the legacy auction: seated with others like it, at a legacy table. */
  legacyClient?: boolean;
}

interface ClaimedAuctionGroup {
  recoveryToken?: string;
  claimToken: string;
  matchId: string;
  claimedAt: number;
  leaseUntil: number;
  searches: QueuedAuctionSearch[];
}

interface ClaimStartJob {
  io: QuizballServer;
  claim: ClaimedAuctionGroup;
  generation: number;
  heartbeat: { stop: () => void };
  resolve: () => void;
}

let matchmakingIo: QuizballServer | null = null;
let drainTimer: NodeJS.Timeout | null = null;
let recoveryTimer: NodeJS.Timeout | null = null;
let drainRunning = false;
let recoveryRunning = false;
let activeClaimStarts = 0;
let claimStartGeneration = 0;
const pendingClaimStarts: ClaimStartJob[] = [];

export interface AuctionSearchStartServiceInput {
  formation?: FormationName;
  locale: AuctionContentLocale;
  resume?: boolean;
  searchId?: string;
}

export type AuctionMatchmakingFillPayload = {
  kind: 'auction_matchmaking_fill';
  searchId: string;
};

export const auctionMatchmakingService = {
  start(io: QuizballServer): void {
    matchmakingIo = io;
    if (!drainTimer) {
      drainTimer = setInterval(() => {
        void runPeriodicDrain().catch((error) => {
          logger.error({ error }, 'Auction matchmaking drain failed');
        });
      }, AUCTION_MM_DRAIN_INTERVAL_MS);
      drainTimer.unref();
    }
    if (!recoveryTimer) {
      recoveryTimer = setInterval(() => {
        void recoverAbandonedClaims().catch((error) => {
          logger.error({ error }, 'Auction matchmaking claim recovery failed');
        });
      }, AUCTION_MM_RECOVERY_INTERVAL_MS);
      recoveryTimer.unref();
    }
    void recoverAbandonedClaims().catch((error) => {
      logger.error({ error }, 'Auction matchmaking boot claim recovery failed');
    });
    logger.info({ concurrency: AUCTION_MM_MAX_CONCURRENT_STARTS }, 'Auction matchmaking drain started');
  },

  /** Takes no more groups from the shared queue, and waits for the ones already taken to start. */
  async stopTaking(): Promise<void> {
    if (drainTimer) clearInterval(drainTimer);
    if (recoveryTimer) clearInterval(recoveryTimer);
    drainTimer = null;
    recoveryTimer = null;
    while (drainRunning || activeClaimStarts + pendingClaimStarts.length > 0) {
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
  },

  stop(): void {
    if (drainTimer) clearInterval(drainTimer);
    if (recoveryTimer) clearInterval(recoveryTimer);
    drainTimer = null;
    recoveryTimer = null;
    matchmakingIo = null;
    drainRunning = false;
    recoveryRunning = false;
    claimStartGeneration += 1;
    for (const job of pendingClaimStarts.splice(0)) {
      job.heartbeat.stop();
      job.resolve();
    }
  },

  async handleSearchStart(
    io: QuizballServer,
    socket: QuizballSocket,
    rawInput: AuctionSearchStartServiceInput
  ): Promise<void> {
    const input = { ...rawInput };
    const legacyClient = socket.data.legacyClient === true;
    if (socket.data.user) assertCapability(socket.data.user, 'queueEntry');
    const user = socket.data.user;
    if (!user?.id) {
      emitAuctionError(socket, {
        code: ErrorCode.AUTHENTICATION_ERROR,
        message: 'Authentication required',
      });
      return;
    }

    const stoppedByCancel = await watchCancels('auction', user.id, rawInput);
    /** The queued search whose cancel gave up waiting for this player's lock: it leaves the queue here. */
    const dropCalledOff = async (client: NonNullable<ReturnType<typeof getRedisClient>>): Promise<string | null> => {
      const queuedId = await client.hGet(AUCTION_MM_USER_MAP_KEY, user.id);
      if (!queuedId || !await isSearchCancelled(queuedId)) return null;
      await removeQueuedSearchForUser(client, user.id);
      return queuedId;
    };
    const tellStopped = (droppedId: string | null): void => {
      if (droppedId) io.to(`user:${user.id}`).emit('auction:search_cancelled', { searchId: droppedId, reason: 'cancelled' });
      socket.emit('auction:search_cancelled', { searchId: rawInput.searchId ?? null, reason: 'cancelled' });
    };

    // Block only if the user is GENUINELY still in a live match/lobby. The
    // `socket.data.matchId` flag can go stale (match finished, user forfeited/
    // left, or a reconnect re-set it) — so we self-heal like ranked does:
    // verify the match in Redis and clear the flag if it's dead, instead of
    // dead-ending the user on "already in a match".
    if (socket.data.lobbyId) {
      const playing = await roomRepo.liveMatchForUser(user.id).catch(() => null);
      emitAuctionError(socket, {
        code: 'auction_search_blocked',
        message: 'You are already in a match or lobby',
        meta: { reason: playing ? 'match' : 'lobby' },
      });
      return;
    }
    if (socket.data.matchId) {
      const staleMatchId = socket.data.matchId;
      const stillInLiveMatch = await isUserInLiveAuctionMatch(staleMatchId, user.id);
      if (stillInLiveMatch) {
        // The player is still in that match: put this screen back in it, whatever made it ask for a new one.
        if (await rejoinAuctionMatchAnyMode(io, socket, staleMatchId).catch(() => false)) return;
        emitAuctionError(socket, {
          code: 'auction_search_blocked',
          message: 'You are already in a match or lobby',
        });
        return;
      }
      // Stale flag — clear it (and the user→match index) and let the search run.
      socket.data.matchId = undefined;
      await clearAuctionUserMatchIndexAnyMode(user.id, staleMatchId).catch(() => {});
    }

    // Reload guard (keyed by USER, not the socket): a fresh socket after a page
    // reload has no socket.data.matchId, so the check above can't see an active
    // match. Look it up by userId and, if the user is still seated in a live
    // match, RE-JOIN them to it instead of starting a second match (which would
    // leave two matches both gating on this one client → the user can't bid).
    const activeMatchId = await activeAuctionMatchIdForUser(user.id);
    if (activeMatchId && (await isUserInLiveAuctionMatch(activeMatchId, user.id))) {
      const rejoined = await rejoinAuctionMatchAnyMode(io, socket, activeMatchId);
      if (rejoined) return;
      // Match vanished between the two reads — fall through to a fresh search.
      await clearAuctionUserMatchIndexAnyMode(user.id, activeMatchId).catch(() => {});
    }

    try {
      // Resolved only once the guards pass: a refused request reads nothing, and a failure answers as a content error.
      input.locale = await auctionContentService.resolveContentLocale(rawInput.locale);
      // Auction 2.0 plays from packs: clue cards and prices in the player's language are not needed, a playable pack is.
      if (isAuction2Enabled() && !legacyClient) await auction2ContentService.pickRankedPool();
      else try {
        await auctionContentService.assertPublishedAuctionContentAvailable(input.locale);
      } catch (error) {
        // Optional-language cards went away since availability was cached: read it again; English stands in when they are gone.
        const wanted = input.locale;
        if (!auctionContentService.isOptionalContentLocale(wanted) || !(error instanceof AuctionContentUnavailableError || error instanceof AuctionStartingPriceUnavailableError)) throw error;
        auctionContentService.forgetContentLocale();
        input.locale = await auctionContentService.resolveContentLocale(wanted);
        if (input.locale === wanted) throw error;
        await auctionContentService.assertPublishedAuctionContentAvailable(input.locale);
      }
    } catch (error) {
      emitAuctionError(socket, toAuctionErrorPayload(error, {
        fallbackCode: ErrorCode.AUCTION_CONTENT_UNAVAILABLE,
        fallbackMessage: 'Auction matchmaking failed',
      }));
      return;
    }

    const redis = getRedisClient();
    if (!redis?.isOpen) {
      emitAuctionError(socket, {
        code: 'auction_queue_unavailable',
        message: 'Matchmaking is temporarily unavailable',
      });
      return;
    }

    if (!input.resume && await karmaRealtimeService.refuseSearch(socket)) {
      tellStopped(null);
      return;
    }

    // It only dresses the waiting room: read alongside the queue checks, and dropped if it is not ready with them.
    const cardRead = isAuction2Enabled() && !legacyClient ? loadQueuedCard(user.id, user.nickname ?? 'Player') : Promise.resolve(undefined);

    const completed = await userSessionGuardService.runWithUserTransitionLock(
      io,
      socket,
      async () => {
        // Under the lock, as the cancel is: one that comes later finds the search.
        if (await stoppedByCancel()) {
          tellStopped(await withAuctionMatchmakingLock(() => dropCalledOff(redis)));
          return;
        }
        const prepared = await userSessionGuardService.prepareForQueueJoin(io, user.id, 'auction', { preserveWaitingLobbies: input.resume === true });
        const snapshot = prepared.snapshot;
        if (!prepared.ok || snapshot.activeMatchId || snapshot.waitingLobbyId || snapshot.state === 'CORRUPT_MULTI_STATE') {
          refuseAuctionSearch(socket, prepared, 'auction:search_start');
          return;
        }

        const card = await Promise.race([
          cardRead,
          new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), QUEUED_CARD_WAIT_MS); }),
        ]);
        // Read before the lock every search shares: a slow read here holds up nobody else.
        const karmaWait = input.resume ? await karmaRealtimeService.waitOf(socket) : null;
        const lockOutcome = await withAuctionMatchmakingLock(async () => {
          // The pre-lock guards are STALE by now (the bounded wait can be
          // seconds; a previous search may have committed into a match in the
          // meantime) — recheck both the pairing fence and live-match index
          // inside the lock or a duplicate search can sneak in behind the
          // user's own claim/match.
          const pairingFence = await redis.get(sharedPairingUserKey(user.id));
          if (pairingFence) {
            return {
              claims: [] as ClaimedAuctionGroup[], search: null, group: [], reattached: false,
              queueDepth: 0, pairingBlocked: true,
            };
          }
          const activeNow = await activeAuctionMatchIdForUser(user.id);
          if (activeNow && (await isUserInLiveAuctionMatch(activeNow, user.id))) {
            const rejoined = await rejoinAuctionMatchAnyMode(io, socket, activeNow);
            if (rejoined) {
              return {
                claims: [] as ClaimedAuctionGroup[], search: null, group: [], reattached: false,
                queueDepth: 0, pairingBlocked: false,
              };
            }
            await clearAuctionUserMatchIndexAnyMode(user.id, activeNow).catch(() => {});
          }
          const droppedId = await dropCalledOff(redis);
          // Once more: the wait for this lock can outlast the cancel's own wait for the player's.
          if (await stoppedByCancel() || (droppedId && input.resume)) {
            tellStopped(droppedId);
            if (droppedId) emitAllQueueStatuses(io, await listQueuedSearches(redis));
            return { claims: [] as ClaimedAuctionGroup[], search: null, group: [], reattached: false, queueDepth: 0, pairingBlocked: false };
          }
          const existingSearchId = await redis.hGet(AUCTION_MM_USER_MAP_KEY, user.id);
          if (existingSearchId) {
            const existing = await readSearch(redis, existingSearchId);
            if (existing) {
              // Re-attaching to an in-flight search (e.g. a page reload). Make
              // sure the ranked-style fallback timer is still armed — otherwise
              // the search could wait forever. Re-arm it relative to now.
              const rearmed: QueuedAuctionSearch = {
                ...existing,
                // Searching on two devices: the auction both of them can draw.
                legacyClient: existing.legacyClient || legacyClient,
                fallbackAt: Date.now() + randomFallbackDelayMs(),
              };
              await writeSearch(redis, rearmed);
              const queued = await listLiveSearchesLocked(redis, io);
              const claims = await claimFullHumanMatchesLocked(redis);
              const group = await lineUpToShow(redis, queued, rearmed, claims);
              return {
                claims, search: rearmed, group, reattached: true,
                queueDepth: queued.length, pairingBlocked: false,
              };
            }
            await redis.hDel(AUCTION_MM_USER_MAP_KEY, user.id);
          }
          // A page that resumes (a reload, the Back button) with nothing to follow would start a new search.
          if (karmaWait) {
            socket.emit('karma:blocked', karmaWait);
            tellStopped(null);
            return { claims: [] as ClaimedAuctionGroup[], search: null, group: [], reattached: false, queueDepth: 0, pairingBlocked: false };
          }

          const now = Date.now();
          const search: QueuedAuctionSearch = {
            searchId: randomUUID(),
            userId: user.id,
            displayName: user.nickname ?? 'Player',
            avatarCustomization: parseStoredAvatarCustomization(user.avatar_customization),
            ...(card ? { card } : {}),
            locale: input.locale,
            formation: input.formation,
            queuedAt: now,
            fallbackAt: now + randomFallbackDelayMs(),
            ...(legacyClient ? { legacyClient } : {}),
          };
          await rememberResumedSearch(rawInput, search.searchId).catch(() => {});
          await writeSearch(redis, search);
          // A cancel that came between the look above and this write found nothing queued to mark: it is ours to see.
          if (await stoppedByCancel()) {
            await removeQueuedSearchForUser(redis, user.id);
            tellStopped(null);
            return { claims: [] as ClaimedAuctionGroup[], search: null, group: [], reattached: false, queueDepth: 0, pairingBlocked: false };
          }
          const queued = await listLiveSearchesLocked(redis, io);
          const claims = await claimFullHumanMatchesLocked(redis);
          const group = await lineUpToShow(redis, queued, search, claims);
          return {
            claims, search, group, reattached: false,
            queueDepth: queued.length, pairingBlocked: false,
          };
        });
        // Lock still busy after the bounded wait: the client got NOTHING —
        // surface a retryable error instead of a silent non-search.
        if (lockOutcome === null) {
          emitAuctionError(socket, {
            code: 'AUCTION_SEARCH_BUSY',
            message: 'Auction matchmaking is busy. Please retry.',
          });
          return;
        }
        if (lockOutcome.pairingBlocked) {
          userSessionGuardService.emitBlocked(socket, {
            reason: 'ACTIVE_MATCH',
            message: 'Your match is starting',
            operation: 'auction:search_start',
            matchStarting: true,
            stateSnapshot: snapshot,
          });
          return;
        }
        if (lockOutcome.search) {
          const claimed = lockOutcome.claims.some((claim) => (
            claim.searches.some((entry) => entry.searchId === lockOutcome.search?.searchId)
          ));
          if (!claimed) {
            try {
              await scheduleAuctionMatchmakingFill(lockOutcome.search);
            } catch (error) {
              await withAuctionMatchmakingLock(() => (
                removeQueuedSearchForUser(redis, lockOutcome.search!.userId)
              )).catch(() => null);
              emitAuctionError(socket, toAuctionErrorPayload(error, {
                fallbackCode: ErrorCode.AUCTION_CONTENT_UNAVAILABLE,
                fallbackMessage: 'Auction matchmaking failed',
              }));
              return;
            }
          }
          // Queue I/O and socket fan-out are intentionally outside the global
          // lock; only the shared queue mutation and seat claim are fenced.
          emitSearchStarted(io, lockOutcome.search, lockOutcome.group);
          if (!lockOutcome.reattached) emitSearchStatuses(io, lockOutcome.group);
          logger.info(
            {
              userId: user.id,
              searchId: lockOutcome.search.searchId,
              locale: lockOutcome.search.locale,
              queueDepth: lockOutcome.queueDepth,
            },
            lockOutcome.reattached
              ? 'Auction matchmaking search reattached'
              : 'Auction matchmaking search joined',
          );
        }
        // Claim ownership is durable. Do not hold the per-user transition lock
        // while the bounded worker pool creates and hands off the match.
        for (const claim of lockOutcome.claims) void enqueueClaimStart(io, claim);
      },
      {
        code: 'AUCTION_SEARCH_BUSY',
        message: 'Auction search is already changing. Please retry.',
        operation: 'auction:search_start',
      }
    );

    if (!completed) {
      logger.warn({ userId: user.id }, 'Auction search start skipped: user transition lock busy');
      emitAuctionError(socket, { code: 'auction_queue_unavailable', message: 'Auction search is already changing. Please retry.' });
    }
  },

  /** `shownSearchId`: the search on the player's screen, which may be lost here and about to be resumed. */
  async handleSearchCancel(io: QuizballServer, socket: QuizballSocket, shownSearchId?: string): Promise<void> {
    const user = socket.data.user;
    if (!user?.id) return;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    // Before anything waits: a search pressed after this cancel must not be taken for one before it.
    // Marked, it makes no table even if this cancel gives up waiting for a lock below.
    await countCancel('auction', user.id, Boolean(shownSearchId)).catch(() => {});
    const cancelledId = shownSearchId ?? await redis.hGet(AUCTION_MM_USER_MAP_KEY, user.id).catch(() => null);
    if (cancelledId) await rememberCancelledSearch(cancelledId).catch(() => {});

    await userSessionGuardService.runWithUserTransitionLock(
      io,
      socket,
      async () => {
        const result = await withAuctionMatchmakingLock(async () => {
          const claimToken = await redis.hGet(AUCTION_MM_CLAIM_USER_MAP_KEY, user.id);
          if (claimToken) {
            emitAuctionError(socket, {
              code: 'auction_search_cancel_rejected',
              message: 'Auction match is starting',
            });
            return;
          }
          const activeMatchId = await activeAuctionMatchIdForUser(user.id);
          if (activeMatchId && await isUserInLiveAuctionMatch(activeMatchId, user.id)) {
            emitAuctionError(socket, {
              code: 'auction_search_cancel_rejected',
              message: 'Auction match already started',
            });
            return;
          }
          const queuedId = await redis.hGet(AUCTION_MM_USER_MAP_KEY, user.id);
          // Pressed since (an old page leaving its old search, or this cancel waited): not what it cancels.
          const newer = queuedId && !(cancelledId && await isSameSearch(cancelledId, queuedId));
          const removed = newer ? null : await removeQueuedSearchForUser(redis, user.id);
          // Every tab that shows the search hears it; one that is offline now is told when it asks to resume.
          if (removed) await rememberCancelledSearch(removed.searchId).catch(() => {});
          const cancelled = { searchId: removed?.searchId ?? shownSearchId ?? null, reason: 'cancelled' } satisfies AuctionSearchCancelledPayload;
          if (removed) io.to(`user:${user.id}`).emit('auction:search_cancelled', cancelled);
          else socket.emit('auction:search_cancelled', cancelled);
          if (removed) {
            emitAllQueueStatuses(io, await listQueuedSearches(redis));
          }
        });
        if (result === null) {
          emitAuctionError(socket, {
            code: 'auction_search_cancel_busy',
            message: 'Auction search is already changing. Please retry.',
          });
        }
      },
      {
        code: 'AUCTION_SEARCH_BUSY',
        message: 'Auction search is already changing. Please retry.',
        operation: 'auction:search_cancel',
      }
    );
  },

  async handleSocketDisconnect(io: QuizballServer, socket: QuizballSocket): Promise<void> {
    const user = socket.data.user;
    if (!user?.id || socket.data.matchId || socket.data.lobbyId) return;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;

    const otherSockets = await io.in(`user:${user.id}`).fetchSockets().catch(() => []);
    if (otherSockets.some((entry) => entry.id !== socket.id)) return;

    const cleaned = await withAuctionMatchmakingLock(async () => {
      const removed = await removeQueuedSearchForUser(redis, user.id);
      if (!removed) return true;
      io.to(`user:${user.id}`).emit('auction:search_cancelled', {
        searchId: removed.searchId,
        reason: 'disconnect',
      } satisfies AuctionSearchCancelledPayload);
      emitAllQueueStatuses(io, await listQueuedSearches(redis));
      return true;
    });
    // Lock busy through the whole bounded wait: retry once shortly after —
    // an unremoved search would otherwise match a user who is gone.
    if (cleaned === null) {
      setTimeout(() => {
        void withAuctionMatchmakingLock(async () => {
          const removed = await removeQueuedSearchForUser(redis, user.id);
          if (removed) {
            emitAllQueueStatuses(io, await listQueuedSearches(redis));
          }
        }).catch(() => {});
      }, 3_000);
    }
  },

  async runFillTimer(io: QuizballServer, payload: AuctionMatchmakingFillPayload): Promise<void> {
    const redis = getRedisClient();
    if (!redis?.isOpen) return;

    // Kill-switch: a search queued before AUCTION_ENABLED was flipped off (or
    // re-armed across a redeploy) must never fill into a NEW match while the
    // mode is disabled. Cancel it cleanly instead of leaving it queued forever.
    if (!config.AUCTION_ENABLED) {
      await withAuctionMatchmakingLock(async () => {
        const anchor = await readSearch(redis, payload.searchId);
        if (!anchor) return;
        const removed = await removeQueuedSearchForUser(redis, anchor.userId).catch(() => null);
        if (removed) {
          io.to(`user:${anchor.userId}`).emit('auction:search_cancelled', {
            searchId: removed.searchId,
            reason: 'cancelled',
          } satisfies AuctionSearchCancelledPayload);
        }
        emitAllQueueStatuses(io, await listQueuedSearches(redis));
      });
      return;
    }

    const outcome = await withAuctionMatchmakingLock(async (): Promise<
      | { kind: 'none' }
      | { kind: 'extended'; searches: QueuedAuctionSearch[] }
      | { kind: 'claimed'; claim: ClaimedAuctionGroup }
      | null
    > => {
      const anchor = await readSearch(redis, payload.searchId);
      if (!anchor) return { kind: 'none' };
      // A concurrent handler already requeued/re-armed this search (its
      // fallbackAt moved into the future) — this stale firing must not retry
      // the same group again in the same wave.
      if (anchor.fallbackAt > Date.now() + 500) return { kind: 'none' };

      let queued = await listQueuedSearches(redis);
      let own = queued.find((entry) => entry.searchId === anchor.searchId);
      if (!own) return { kind: 'none' };
      let fillGroup = await tableOf(queued, own);
      for (;;) {
        const changed = await dropGoneLocked(redis, io, fillGroup);
        if (changed === null) return null;
        // Read again either way: a friend room or another game takes a player out of the queue without this lock.
        queued = await listQueuedSearches(redis);
        own = queued.find((entry) => entry.searchId === anchor.searchId);
        if (!own) return { kind: 'none' };
        if (!changed && fillGroup.every((search) => queued.some((entry) => entry.searchId === search.searchId))) break;
        fillGroup = await tableOf(queued, own);
      }
      if (fillGroup.length === 0) return { kind: 'none' };

      // Enough real humans to run a pure-human match — start it now.
      if (fillGroup.length >= seatsFor(own)) {
        const claim = await claimSearchGroupLocked(redis, fillGroup.slice(0, seatsFor(own)));
        return claim ? { kind: 'claimed', claim } : null;
      }

      // If another human arrived in the last five seconds, give this group one
      // short, shared grace window before filling the remaining seats with
      // bots. Mark every member now so overlapping durable timers cannot stack
      // extensions for the same searches.
      const now = Date.now();
      const anotherRecentHuman = fillGroup.some((entry) => (
        entry.searchId !== anchor.searchId
        && now - entry.queuedAt <= AUCTION_MM_HUMAN_JOIN_WINDOW_MS
      ));
      if (
        fillGroup.every((search) => !search.humanWaitExtended)
        && anotherRecentHuman
      ) {
        const extended = fillGroup.map((search) => ({
          ...search,
          humanWaitExtended: true,
          fallbackAt: now + AUCTION_MM_HUMAN_WAIT_EXTENSION_MS,
        }));
        // Only these two fields: a search cancelled meanwhile must not be written back into the queue.
        for (const search of extended) {
          await redis.hSet(searchKey(search.searchId), { humanWaitExtended: '1', fallbackAt: String(search.fallbackAt) });
          await redis.expire(searchKey(search.searchId), AUCTION_MM_SEARCH_TTL_SEC);
        }
        const stillQueued = new Set((await listQueuedSearches(redis)).map((search) => search.searchId));
        return { kind: 'extended', searches: extended.filter((search) => stillQueued.has(search.searchId)) };
      }

      // Ranked-style bot fallback: once the human wait expires, select and
      // reserve the real smart-bot profiles, then start. We never expose a
      // synthetic "bot joined" count without the corresponding username.
      const claim = await claimSearchGroupLocked(redis, fillGroup);
      return claim ? { kind: 'claimed', claim } : null;
    });

    // The lock now contains queue mutation only, but a consumed durable timer
    // must still re-arm if another replica briefly owns it or the claim failed.
    if (outcome === null) {
      const stillQueued = await readSearch(redis, payload.searchId).catch(() => null);
      if (!stillQueued) return;
      await redis.expire(searchKey(payload.searchId), AUCTION_MM_SEARCH_TTL_SEC).catch(() => false);
      logger.warn(
        { searchId: payload.searchId },
        'Auction fill timer could not decide now; rescheduling'
      );
      await scheduleRealtimeTimer(
        'auction_matchmaking_fill',
        fillTimerKey(payload.searchId),
        new Date(Math.max(Date.now() + 2_000, stillQueued.fallbackAt)),
        { kind: 'auction_matchmaking_fill', searchId: payload.searchId }
      );
      return;
    }

    if (outcome.kind === 'extended') {
      await Promise.all(outcome.searches.map(scheduleAuctionMatchmakingFill));
      emitSearchStatuses(io, outcome.searches);
      return;
    }
    if (outcome.kind === 'claimed') {
      await enqueueClaimStart(io, outcome.claim);
    }
  },
};

/** Table size of the auction this search plays. */
const seatsFor = (search: QueuedAuctionSearch | undefined): number => auctionQueueSeatCount(search?.legacyClient);

/** Both searches can share a table: with Auction 2.0 on, legacy clients only meet each other. */
const sameAuction = (a: QueuedAuctionSearch, b: QueuedAuctionSearch): boolean =>
  !isAuction2Enabled() || Boolean(a.legacyClient) === Boolean(b.legacyClient);

/** The queue split by the auction each search plays (one group while everyone plays the same). */
const byAuction = (searches: readonly QueuedAuctionSearch[]): QueuedAuctionSearch[][] =>
  (isAuction2Enabled()
    ? [searches.filter((search) => !search.legacyClient), searches.filter((search) => search.legacyClient)]
    : [[...searches]]).filter((group) => group.length > 0);

/** Who sits together when more people wait than one table seats: the anchor and those closest in Elo (unrated: the queue's order). */
async function tableOf(waiting: readonly QueuedAuctionSearch[], anchor: QueuedAuctionSearch): Promise<QueuedAuctionSearch[]> {
  const seats = seatsFor(anchor);
  const queued = waiting.filter((search) => sameAuction(search, anchor));
  if (auctionRankedOn() && !anchor.legacyClient) return closestTable(queued, seats, AUCTION_RANK_KEY, anchor);
  return [anchor, ...queued.filter((search) => search !== anchor)].slice(0, seats);
}

/**
 * Someone whose match went on while they waited (the next board of a Tic Tac Toe series) leaves the queue: that match
 * is theirs to play. So does a search its player cancelled, when the cancel could not get the queue. True: the queue changed, look again. Null: nobody can say, so no table is made of them now.
 */
async function dropGoneLocked(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  io: QuizballServer | null,
  searches: readonly QueuedAuctionSearch[],
): Promise<boolean | null> {
  const sessions = await userSessionGuardService.resolveStates(searches.map((search) => search.userId)).catch((error) => {
    logger.warn({ error }, 'Auction table waits: the running match check failed');
    return null;
  });
  if (!sessions) return null;
  const cancelled = await Promise.all(searches.map(({ searchId }) => isSearchCancelled(searchId).catch(() => false)));
  let dropped = false;
  if (cancelled.includes(true)) {
    await dropCancelledLocked(redis, io, searches.filter((_, index) => cancelled[index]));
    dropped = true;
  }
  for (const [index, { userId, searchId }] of searches.entries()) {
    if (cancelled[index]) continue;
    const session = sessions.get(userId);
    if (!session?.activeMatchId) continue;
    await removeQueuedSearchForUser(redis, userId);
    dropped = true;
    if (io) userSessionGuardService.emitAuctionSearchEnded(io, userId, searchId, session);
  }
  return dropped;
}

/** Takes them out of the queue, and shows the others who is left. */
async function dropCancelledLocked(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  io: QuizballServer | null,
  searches: readonly QueuedAuctionSearch[],
): Promise<void> {
  for (const { userId, searchId } of searches) {
    await removeQueuedSearchForUser(redis, userId);
    io?.to(`user:${userId}`).emit('auction:search_cancelled', { searchId, reason: 'cancelled' });
  }
  if (io) emitAllQueueStatuses(io, await listQueuedSearches(redis));
}

/** The queue without the searches whose cancel could not get it. */
async function listLiveSearchesLocked(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  io: QuizballServer | null,
): Promise<QueuedAuctionSearch[]> {
  const queued = await listQueuedSearches(redis);
  const cancelled = await Promise.all(queued.map(({ searchId }) => isSearchCancelled(searchId).catch(() => false)));
  if (!cancelled.includes(true)) return queued;
  await dropCancelledLocked(redis, io, queued.filter((_, index) => cancelled[index]));
  return queued.filter((_, index) => !cancelled[index]);
}

async function claimFullHumanMatchesLocked(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  maxGroups = Math.min(AUCTION_MM_MAX_GROUPS_PER_DRAIN, availableClaimStartSlots()),
): Promise<ClaimedAuctionGroup[]> {
  const claims: ClaimedAuctionGroup[] = [];
  // A new table's first round waits in this process: a server that is stopping leaves the queue to the others.
  if (isRetired()) return claims;
  while (claims.length < maxGroups) {
    const queued = byAuction(await listQueuedSearches(redis)).find((group) => group.length >= seatsFor(group[0]));
    if (!queued) break;
    const table = await tableOf(queued, queued[0]);
    const changed = await dropGoneLocked(redis, matchmakingIo, table);
    // Each of these searches has its own timer, which looks again.
    if (changed === null) break;
    if (changed) continue;
    const claim = await claimSearchGroupLocked(redis, table);
    if (!claim) break;
    claims.push(claim);
  }
  return claims;
}

async function startClaimedGroup(
  io: QuizballServer,
  claim: ClaimedAuctionGroup,
  heartbeat: { stop: () => void },
  generation: number,
): Promise<void> {
  // Production kill switch: claims can already be queued in this replica's
  // bounded worker pool when AUCTION_ENABLED flips off. Cancel those claims
  // before any new match state is created.
  if (!config.AUCTION_ENABLED) {
    try {
      await cancelClaimForDisabledMode(io, claim);
    } finally {
      heartbeat.stop();
    }
    return;
  }

  // Pending jobs renew their lease while waiting for a worker slot. Recheck
  // the durable claim and both ownership fences immediately before creating
  // any match state so a recovered/stale job cannot start a duplicate match.
  let ownership: ClaimLeaseRenewalResult = 'contended';
  while (ownership === 'contended') {
    if (generation !== claimStartGeneration) {
      heartbeat.stop();
      return;
    }
    try {
      ownership = await renewClaimLease(claim);
    } catch (error) {
      heartbeat.stop();
      throw error;
    }
    if (ownership === 'contended') {
      logger.warn(
        { claimToken: claim.claimToken, matchId: claim.matchId },
        'Auction claimed match ownership check contended; retrying',
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (generation !== claimStartGeneration) {
    heartbeat.stop();
    return;
  }
  if (ownership === 'lost') {
    logger.warn(
      { claimToken: claim.claimToken, matchId: claim.matchId },
      'Auction claimed match start skipped because claim ownership was lost',
    );
    heartbeat.stop();
    return;
  }

  // The ownership check can wait through lock contention. Auction may be
  // disabled during that wait, so recheck the production kill switch at the
  // final boundary before creating any match state.
  if (!config.AUCTION_ENABLED) {
    try {
      await cancelClaimForDisabledMode(io, claim);
    } finally {
      heartbeat.stop();
    }
    return;
  }

  const oldest = claim.searches[0];
  const humans = claim.searches.map((search) => ({
    userId: search.userId,
    displayName: search.displayName,
    ...(search.avatarCustomization
      ? { avatarCustomization: search.avatarCustomization }
      : {}),
  }));

  // Resolved again at the start, not when queued: optional-language cards unpublished meanwhile mean English cards, retries included.
  let locale: AuctionContentLocale = oldest.locale;
  try {
    locale = await auctionContentService.playableContentLocale(oldest.locale);
    // Match humans from one shared queue, regardless of their UI language,
    // just like ranked matchmaking. Auction state currently has one shared
    // content locale, so the oldest search deterministically chooses the card
    // language while each client keeps its own locale for interface copy.
    const match = await startAuctionMatchInCurrentMode(io, {
      humanPlayers: humans,
      formation: oldest.formation,
      locale,
    }, {
      claimKey: claimKey(claim.claimToken),
      context: {
        createId: (kind) => kind === 'match' ? claim.matchId : randomUUID(),
      },
      beforeStartEvents: (prepared) => {
        return emitAuctionMatchFound(
          io,
          prepared.matchId,
          humans,
          botPlayerSummaries(prepared.seats),
          locale,
          prepared.formation,
          'queue',
          prepared.roomIntro,
        );
      },
    }, oldest.legacyClient);
    await completeClaim(claim, 'completed');
    const botPlayers = botPlayerSummaries(match.seats);
    const humanSeatShare = humans.length / Math.max(1, match.seats.length);
    for (const search of claim.searches) {
      appMetrics.auctionMatchmakingQueueWaitDuration.record(
        Math.max(0, Date.now() - search.queuedAt),
        { human_seats: String(humans.length) },
      );
    }
    appMetrics.auctionMatchmakingHumanSeatShare.record(humanSeatShare, {
      human_seats: String(humans.length),
    });
    logger.info(
      {
        matchId: match.matchId,
        claimToken: claim.claimToken,
        humanUserIds: humans.map((human) => human.userId),
        botCount: botPlayers.length,
        locale,
      },
      'Auction matchmaking started match'
    );
  } catch (error) {
    // The state save is the commit point. A later socket/timer failure must not
    // requeue these users into a second match; reconnect and boot recovery can
    // redeliver the already-indexed match.
    const committed = await auctionMatchExists(claim.matchId);
    if (committed) {
      await completeClaim(claim, 'completed');
      logger.warn(
        { error, claimToken: claim.claimToken, matchId: claim.matchId },
        'Auction match committed; handoff deferred to reconnect recovery',
      );
      return;
    }

    // Transient start failures (DB admission shed under a burst, content
    // retries exhausted) must NOT eject users from the queue — the searches
    // were already claimed, so REQUEUE them with a fresh fill timer and only
    // give up (with a client-visible error) after repeated failures.
    if (auctionContentService.isOptionalContentLocale(locale) && (error instanceof AuctionContentUnavailableError || error instanceof AuctionStartingPriceUnavailableError)) {
      auctionContentService.forgetContentLocale();
    }
    const { requeued, dropped } = await requeueFailedClaim(claim, null);

    const payload = toAuctionErrorPayload(error, {
      fallbackCode: ErrorCode.AUCTION_CONTENT_UNAVAILABLE,
      fallbackMessage: 'Auction matchmaking failed',
    });
    for (const search of dropped) {
      io.to(`user:${search.userId}`).emit('auction:error', payload);
    }
    logger.warn(
      {
        error,
        claimToken: claim.claimToken,
        humanUserIds: humans.map((human) => human.userId),
        requeuedCount: requeued.length,
        droppedCount: dropped.length,
        code: payload.code,
      },
      'Auction matchmaking failed to start match'
    );
  } finally {
    heartbeat.stop();
  }
}

function availableClaimStartSlots(): number {
  return Math.max(0, AUCTION_MM_MAX_CONCURRENT_STARTS - activeClaimStarts - pendingClaimStarts.length);
}

function enqueueClaimStart(io: QuizballServer, claim: ClaimedAuctionGroup): Promise<void> {
  return new Promise((resolve) => {
    pendingClaimStarts.push({
      io,
      claim,
      generation: claimStartGeneration,
      heartbeat: startClaimHeartbeat(claim),
      resolve,
    });
    pumpClaimStarts();
  });
}

function pumpClaimStarts(): void {
  while (activeClaimStarts < AUCTION_MM_MAX_CONCURRENT_STARTS) {
    const job = pendingClaimStarts.shift();
    if (!job) return;
    if (job.generation !== claimStartGeneration) {
      job.heartbeat.stop();
      job.resolve();
      continue;
    }
    activeClaimStarts += 1;
    void startClaimedGroup(job.io, job.claim, job.heartbeat, job.generation)
      .catch((error) => {
        logger.error(
          { error, claimToken: job.claim.claimToken },
          'Auction claimed match start rejected unexpectedly',
        );
      })
      .finally(() => {
        activeClaimStarts = Math.max(0, activeClaimStarts - 1);
        job.resolve();
        pumpClaimStarts();
      });
  }
}

async function runPeriodicDrain(): Promise<void> {
  if (drainRunning) return;
  if (!config.AUCTION_ENABLED) return;
  const io = matchmakingIo;
  const redis = getRedisClient();
  const available = availableClaimStartSlots();
  if (!io || !redis?.isOpen || available <= 0) return;
  drainRunning = true;
  try {
    // Every replica polls this shared queue. Avoid serializing on the global
    // claim lock when there are not enough humans to form a match.
    const depth = await redis.zCard(AUCTION_MM_QUEUE_KEY).catch(() => 0);
    setAuctionMatchmakingQueueDepth(depth);
    if (depth < auctionQueueSeatCount()) return;
    const claims = await withAuctionMatchmakingLock(() => (
      claimFullHumanMatchesLocked(redis, available)
    ));
    if (!claims) return;
    for (const claim of claims) void enqueueClaimStart(io, claim);
  } finally {
    drainRunning = false;
  }
}

async function recoverAbandonedClaims(): Promise<void> {
  if (recoveryRunning) return;
  const io = matchmakingIo;
  const redis = getRedisClient();
  if (!io || !redis?.isOpen) return;
  recoveryRunning = true;
  try {
    const dueTokens = await redis.zRangeByScore(AUCTION_MM_CLAIMS_KEY, 0, Date.now(), {
      LIMIT: { offset: 0, count: 50 },
    });
    for (const claimToken of dueTokens) {
      // Re-read under the same lock as renewal. Assign ownership before the
      // probe so a delayed starter can no longer publish a match in either store.
      // If this worker dies, a later sweep can take over after the new lease.
      const claim = await withAuctionMatchmakingLock(async () => {
        const current = await readClaim(redis, claimToken);
        if (!current) {
          await redis.zRem(AUCTION_MM_CLAIMS_KEY, claimToken);
          return null;
        }
        if (current.leaseUntil > Date.now()) return null;
        const recoveryToken = randomUUID();
        const leaseUntil = Date.now() + AUCTION_MM_CLAIM_LEASE_MS;
        await redis.multi()
          .hSet(claimKey(claimToken), { recoveryToken, leaseUntil: String(leaseUntil) })
          .expire(claimKey(claimToken), AUCTION_MM_CLAIM_TTL_SEC)
          .zAdd(AUCTION_MM_CLAIMS_KEY, { score: leaseUntil, value: claimToken })
          .exec();
        return { ...current, recoveryToken, leaseUntil };
      });
      if (!claim) continue;
      const committed = await auctionMatchExists(claim.matchId);
      if (committed) {
        await completeClaim(claim, 'recovered_committed');
        continue;
      }
      if (!config.AUCTION_ENABLED) {
        await cancelClaimForDisabledMode(io, claim);
        continue;
      }
      const result = await requeueFailedClaim(claim, io);
      logger.warn(
        {
          claimToken,
          requeuedCount: result.requeued.length,
          droppedCount: result.dropped.length,
        },
        'Recovered abandoned Auction matchmaking claim',
      );
    }
  } finally {
    recoveryRunning = false;
  }
}

async function claimSearchGroupLocked(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  searches: readonly QueuedAuctionSearch[],
): Promise<ClaimedAuctionGroup | null> {
  if (!config.AUCTION_ENABLED) return null;
  if (searches.length < 1 || searches.length > AUCTION_QUEUE_MAX_SEATS) return null;
  const current = await Promise.all(searches.map((search) => readSearch(redis, search.searchId)));
  if (current.some((search, index) => (
    !search || search.userId !== searches[index].userId
  ))) return null;
  const currentIds = await Promise.all(
    searches.map((search) => redis.hGet(AUCTION_MM_USER_MAP_KEY, search.userId)),
  );
  if (currentIds.some((searchId, index) => searchId !== searches[index].searchId)) return null;

  const claimToken = randomUUID();
  const claimedUserIds: string[] = [];
  for (const search of searches) {
    const claimed = await redis.set(sharedPairingUserKey(search.userId), claimToken, {
      NX: true,
      PX: AUCTION_MM_CLAIM_LEASE_MS,
    });
    if (claimed !== 'OK') {
      await userSessionGuardService.releaseActivityFences(claimedUserIds, claimToken);
      return null;
    }
    claimedUserIds.push(search.userId);
  }
  // A friend room or another game may have taken someone out of the queue before his lock was held; from here on it waits for us.
  const stillQueued = await Promise.all(searches.map((search) => redis.hGet(AUCTION_MM_USER_MAP_KEY, search.userId)))
    .catch(() => [] as Array<string | null>);
  if (searches.some((search, index) => stillQueued[index] !== search.searchId)) {
    await userSessionGuardService.releaseActivityFences(claimedUserIds, claimToken);
    return null;
  }

  const claimedAt = Date.now();
  const claim: ClaimedAuctionGroup = {
    claimToken,
    matchId: claimToken,
    claimedAt,
    leaseUntil: claimedAt + AUCTION_MM_CLAIM_LEASE_MS,
    searches: searches.map((search) => ({ ...search })),
  };
  try {
    const searchIds = claim.searches.map((search) => search.searchId);
    const userIds = claim.searches.map((search) => search.userId);
    const transaction = redis
      .multi()
      .hSet(claimKey(claimToken), claimHashFields(claim, 'claimed'))
      .expire(claimKey(claimToken), AUCTION_MM_CLAIM_TTL_SEC)
      .zAdd(AUCTION_MM_CLAIMS_KEY, { score: claim.leaseUntil, value: claimToken })
      .zRem(AUCTION_MM_QUEUE_KEY, searchIds)
      .hDel(AUCTION_MM_USER_MAP_KEY, userIds)
      .hSet(AUCTION_MM_CLAIM_USER_MAP_KEY, Object.fromEntries(
        userIds.map((userId) => [userId, claimToken]),
      ));
    for (const search of claim.searches) {
      transaction.hSet(searchKey(search.searchId), {
        status: 'claimed',
        claimToken,
      });
    }
    await transaction.exec();
    setAuctionMatchmakingQueueDepth(Math.max(0, await redis.zCard(AUCTION_MM_QUEUE_KEY)));
  } catch (error) {
    // EXEC can have an uncertain outcome if the connection drops after Redis
    // commits but before the reply reaches this process. If the durable claim
    // is visible, keep its fences and continue; recovery owns any later crash.
    try {
      const committedClaim = await readClaim(redis, claimToken);
      if (committedClaim) return committedClaim;
    } catch (readError) {
      // Do not release an uncertain fence. Its bounded TTL is safer than
      // allowing the same users into another mode while a committed claim may
      // be recovered on a different replica.
      logger.warn({ error: readError, claimToken }, 'Auction claim outcome could not be verified');
      throw error;
    }
    await userSessionGuardService.releaseActivityFences(claimedUserIds, claimToken);
    throw error;
  }

  // Durable timer cancellation is best-effort and deliberately outside the
  // global lock. A late timer is harmless because claimed searches no longer
  // read as queued.
  void Promise.all(claim.searches.map((search) => (
    cancelAuctionMatchmakingFill(search.searchId)
  ))).catch((error) => {
    logger.warn({ error, claimToken }, 'Auction claim timer cancellation failed');
  });
  return claim;
}

function startClaimHeartbeat(claim: ClaimedAuctionGroup): { stop: () => void } {
  const timer = setInterval(() => {
    void renewClaimLease(claim).catch((error) => {
      logger.warn({ error, claimToken: claim.claimToken }, 'Auction claim heartbeat failed');
    });
  }, AUCTION_MM_CLAIM_HEARTBEAT_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

type ClaimLeaseRenewalResult = 'renewed' | 'lost' | 'contended';

async function renewClaimLease(claim: ClaimedAuctionGroup): Promise<ClaimLeaseRenewalResult> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return 'lost';
  const renewed = await withAuctionMatchmakingLock(async () => {
    const row = await redis.hGetAll(claimKey(claim.claimToken));
    if (row.status !== 'claimed' || row.recoveryToken || row.matchId !== claim.matchId) return false;
    for (const search of claim.searches) {
      const [claimOwner, pairingOwner] = await Promise.all([
        redis.hGet(AUCTION_MM_CLAIM_USER_MAP_KEY, search.userId),
        redis.get(sharedPairingUserKey(search.userId)),
      ]);
      if (claimOwner !== claim.claimToken || pairingOwner !== claim.claimToken) return false;
    }
    const leaseUntil = Date.now() + AUCTION_MM_CLAIM_LEASE_MS;
    await redis
      .multi()
      .hSet(claimKey(claim.claimToken), { leaseUntil: String(leaseUntil) })
      .expire(claimKey(claim.claimToken), AUCTION_MM_CLAIM_TTL_SEC)
      .zAdd(AUCTION_MM_CLAIMS_KEY, { score: leaseUntil, value: claim.claimToken })
      .exec();
    return true;
  });
  if (renewed === null) return 'contended';
  if (renewed) {
    const fencesRenewed = await userSessionGuardService.renewActivityFences(
      claim.searches.map((search) => search.userId),
      claim.claimToken,
      AUCTION_MM_CLAIM_LEASE_MS,
    );
    return fencesRenewed ? 'renewed' : 'lost';
  }
  return 'lost';
}

async function completeClaim(
  claim: ClaimedAuctionGroup,
  status: 'completed' | 'recovered_committed',
): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  const completed = await withAuctionMatchmakingLock(async () => {
    const row = await redis.hGetAll(claimKey(claim.claimToken));
    if (row.status !== 'claimed' || row.recoveryToken !== claim.recoveryToken) return false;
    await redis
      .multi()
      .hSet(claimKey(claim.claimToken), {
        status,
        completedAt: String(Date.now()),
      })
      .expire(claimKey(claim.claimToken), AUCTION_MM_CLAIM_TTL_SEC)
      .zRem(AUCTION_MM_CLAIMS_KEY, claim.claimToken)
      .hDel(
        AUCTION_MM_CLAIM_USER_MAP_KEY,
        claim.searches.map((search) => search.userId),
      )
      .exec();
    return true;
  });
  if (completed) {
    await userSessionGuardService.releaseActivityFences(
      claim.searches.map((search) => search.userId),
      claim.claimToken,
    );
  }
}

async function cancelClaimForDisabledMode(
  io: QuizballServer,
  claim: ClaimedAuctionGroup,
): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  const cancelled = await withAuctionMatchmakingLock(async () => {
    const row = await redis.hGetAll(claimKey(claim.claimToken));
    if (row.status !== 'claimed' || row.recoveryToken !== claim.recoveryToken) return false;
    const transaction = redis
      .multi()
      .hSet(claimKey(claim.claimToken), {
        status: 'cancelled_disabled',
        completedAt: String(Date.now()),
      })
      .expire(claimKey(claim.claimToken), AUCTION_MM_CLAIM_TTL_SEC)
      .zRem(AUCTION_MM_CLAIMS_KEY, claim.claimToken)
      .hDel(
        AUCTION_MM_CLAIM_USER_MAP_KEY,
        claim.searches.map((search) => search.userId),
      );
    for (const search of claim.searches) {
      transaction.hSet(searchKey(search.searchId), { status: 'cancelled' });
    }
    await transaction.exec();
    return true;
  });
  if (!cancelled) return;

  await userSessionGuardService.releaseActivityFences(
    claim.searches.map((search) => search.userId),
    claim.claimToken,
  );
  for (const search of claim.searches) {
    io.to(`user:${search.userId}`).emit('auction:search_cancelled', {
      searchId: search.searchId,
      reason: 'cancelled',
    } satisfies AuctionSearchCancelledPayload);
  }
}

async function requeueFailedClaim(
  claim: ClaimedAuctionGroup,
  io: QuizballServer | null = matchmakingIo,
): Promise<{ requeued: QueuedAuctionSearch[]; dropped: QueuedAuctionSearch[] }> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return { requeued: [], dropped: [...claim.searches] };
  const result = await withAuctionMatchmakingLock(async () => {
    const row = await redis.hGetAll(claimKey(claim.claimToken));
    if (row.status !== 'claimed' || row.recoveryToken !== claim.recoveryToken) return null;

    const fencesOwned = await ensureClaimFences(redis, claim);
    const states = fencesOwned
      ? await userSessionGuardService.resolveStates(claim.searches.map((search) => search.userId))
      : new Map();

    const requeued: QueuedAuctionSearch[] = [];
    const dropped: QueuedAuctionSearch[] = [];
    for (const search of claim.searches) {
      const startFailures = (search.startFailures ?? 0) + 1;
      const state = states.get(search.userId);
      const hasConflictingSession = !fencesOwned
        || !state
        || Boolean(state.activeMatchId)
        || Boolean(state.queueSearchId)
        || state.openLobbyIds.length > 0;
      if (hasConflictingSession || startFailures >= AUCTION_MM_MAX_START_FAILURES) {
        dropped.push(search);
      } else {
        requeued.push({
          ...search,
          startFailures,
          fallbackAt: Date.now() + harnessDelayMs(AUCTION_MM_START_RETRY_MS, 1_000),
        });
      }
    }

    const transaction = redis
      .multi()
      .hSet(claimKey(claim.claimToken), {
        status: 'requeued',
        completedAt: String(Date.now()),
      })
      .expire(claimKey(claim.claimToken), AUCTION_MM_CLAIM_TTL_SEC)
      .zRem(AUCTION_MM_CLAIMS_KEY, claim.claimToken)
      .hDel(
        AUCTION_MM_CLAIM_USER_MAP_KEY,
        claim.searches.map((search) => search.userId),
      );
    for (const search of requeued) {
      transaction
        .hSet(searchKey(search.searchId), searchHashFields(search, 'queued'))
        .expire(searchKey(search.searchId), AUCTION_MM_SEARCH_TTL_SEC)
        .zAdd(AUCTION_MM_QUEUE_KEY, { score: search.queuedAt, value: search.searchId })
        .hSet(AUCTION_MM_USER_MAP_KEY, search.userId, search.searchId);
    }
    for (const search of dropped) {
      transaction.hSet(searchKey(search.searchId), { status: 'failed' });
    }
    await transaction.exec();
    setAuctionMatchmakingQueueDepth(Math.max(0, await redis.zCard(AUCTION_MM_QUEUE_KEY)));
    return { requeued, dropped };
  });

  if (!result) return { requeued: [], dropped: [] };
  await userSessionGuardService.releaseActivityFences(
    claim.searches.map((search) => search.userId),
    claim.claimToken,
  );

  const scheduled: QueuedAuctionSearch[] = [];
  const scheduleDropped = [...result.dropped];
  for (const search of result.requeued) {
    try {
      await scheduleAuctionMatchmakingFill(search);
      scheduled.push(search);
    } catch {
      await removeQueuedSearchForUser(redis, search.userId).catch(() => {});
      scheduleDropped.push(search);
    }
  }
  if (io && scheduled.length > 0) {
    emitAllQueueStatuses(io, await listQueuedSearches(redis));
  }
  if (io) {
    for (const search of scheduleDropped) {
      io.to(`user:${search.userId}`).emit('auction:search_cancelled', {
        searchId: search.searchId,
        reason: 'cancelled',
      } satisfies AuctionSearchCancelledPayload);
    }
  }
  return { requeued: scheduled, dropped: scheduleDropped };
}

async function ensureClaimFences(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  claim: ClaimedAuctionGroup,
): Promise<boolean> {
  for (const search of claim.searches) {
    const key = sharedPairingUserKey(search.userId);
    const current = await redis.get(key);
    if (current === claim.claimToken) continue;
    if (current !== null) return false;
    const acquired = await redis.set(key, claim.claimToken, {
      NX: true,
      PX: AUCTION_MM_CLAIM_LEASE_MS,
    });
    if (acquired !== 'OK') return false;
  }
  return true;
}

async function readClaim(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  claimToken: string,
): Promise<ClaimedAuctionGroup | null> {
  const row = await redis.hGetAll(claimKey(claimToken));
  if (row.status !== 'claimed' || !row.snapshot) return null;
  try {
    const searches = JSON.parse(row.snapshot) as QueuedAuctionSearch[];
    const claimedAt = Number(row.claimedAt);
    const leaseUntil = Number(row.leaseUntil);
    if (!Array.isArray(searches) || searches.length < 1 || searches.length > AUCTION_QUEUE_MAX_SEATS) return null;
    if (!Number.isFinite(claimedAt) || !Number.isFinite(leaseUntil)) return null;
    return {
      claimToken,
      matchId: row.matchId || claimToken,
      claimedAt,
      leaseUntil,
      searches,
    };
  } catch {
    return null;
  }
}

function claimHashFields(
  claim: ClaimedAuctionGroup,
  status: string,
): Record<string, string> {
  return {
    claimToken: claim.claimToken,
    matchId: claim.matchId,
    status,
    claimedAt: String(claim.claimedAt),
    leaseUntil: String(claim.leaseUntil),
    snapshot: JSON.stringify(claim.searches),
  };
}

function claimKey(claimToken: string): string {
  return `${AUCTION_MM_CLAIM_KEY_PREFIX}${claimToken}`;
}

function sharedPairingUserKey(userId: string): string {
  return `${SHARED_PAIRING_USER_KEY_PREFIX}${userId}`;
}

/**
 * True only if the user is genuinely still seated in a live (non-finished)
 * auction match. Used to self-heal a stale `socket.data.matchId` so a user who
 * left/forfeited/finished isn't wrongly blocked from searching again.
 */
async function isUserInLiveAuctionMatch(matchId: string, userId: string): Promise<boolean> {
  return isUserInLiveAuctionMatchAnyMode(matchId, userId);
}

function emitSearchStarted(
  io: QuizballServer,
  search: QueuedAuctionSearch,
  group: readonly QueuedAuctionSearch[]
): void {
  const botCount = 0;
  const queuedUserCount = Math.min(seatsFor(search), group.length);
  const queuedPlayers = queuePlayerSummaries(group);
  io.to(`user:${search.userId}`).emit('auction:search_start', {
    searchId: search.searchId,
    locale: search.locale,
    queuedUserCount,
    seatsNeeded: Math.max(0, seatsFor(search) - queuedUserCount),
    fallbackAt: new Date(search.fallbackAt).toISOString(),
    queuedPlayers,
    botCount,
  } satisfies AuctionSearchStartedPayload);
}

/** Emit the current three-seat lobby snapshot to every human in the group. */
function emitSearchStatuses(
  io: QuizballServer,
  group: readonly QueuedAuctionSearch[]
): void {
  if (group.length === 0) return;
  const queuedPlayers = queuePlayerSummaries(group);
  const botCount = 0;
  const queuedUserCount = Math.min(seatsFor(group[0]), group.length);
  for (const search of group) {
    io.to(`user:${search.userId}`).emit('auction:search_status', {
      searchId: search.searchId,
      locale: search.locale,
      queuedUserCount,
      seatsNeeded: Math.max(0, seatsFor(search) - queuedUserCount),
      fallbackAt: new Date(search.fallbackAt).toISOString(),
      queuedPlayers,
      botCount,
    } satisfies AuctionSearchStatusPayload);
  }
}

function emitAllQueueStatuses(
  io: QuizballServer,
  searches: readonly QueuedAuctionSearch[]
): void {
  for (const group of byAuction(searches)) {
    const size = seatsFor(group[0]);
    for (let index = 0; index < group.length; index += size) {
      emitSearchStatuses(io, group.slice(index, index + size));
    }
  }
}

/** The search's table as it is now: one that was full and still was not made has just lost somebody. */
async function lineUpToShow(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  queued: readonly QueuedAuctionSearch[],
  search: QueuedAuctionSearch,
  claims: readonly ClaimedAuctionGroup[],
): Promise<QueuedAuctionSearch[]> {
  const group = queueGroupForSearch(queued, search.searchId);
  const seated = claims.some((claim) => claim.searches.some(({ searchId }) => searchId === search.searchId));
  if (seated || queued.length < seatsFor(search)) return group;
  return queueGroupForSearch(await listQueuedSearches(redis), search.searchId);
}

function queueGroupForSearch(
  waiting: readonly QueuedAuctionSearch[],
  searchId: string
): QueuedAuctionSearch[] {
  const own = waiting.find((search) => search.searchId === searchId);
  if (!own) return [];
  const searches = waiting.filter((search) => sameAuction(search, own));
  const index = searches.indexOf(own);
  const size = seatsFor(own);
  const start = Math.floor(index / size) * size;
  return searches.slice(start, start + size);
}

async function loadQueuedCard(userId: string, displayName: string): Promise<QueuedCard | undefined> {
  try {
    // The rank shown is their Auction Elo, as at the table: none while it is hidden or ranked is off, never the old ladder's.
    const [player] = await withAuctionRank(await resolveHumanAvatars([{ userId, displayName }]));
    return {
      country: player.country ?? null,
      favoriteClub: player.favoriteClub ?? null,
      tier: player.tier ?? null,
      rp: player.rp ?? null,
      ballId: player.ballId ?? null,
    };
  } catch (error) {
    logger.warn({ error, userId }, 'Auction search: failed to load the manager card');
    return undefined;
  }
}

function queuePlayerSummaries(group: readonly QueuedAuctionSearch[]): AuctionQueuedPlayerSummary[] {
  return group.map((search) => ({
    ...search.card,
    userId: search.userId,
    displayName: search.displayName,
    ...(search.avatarCustomization
      ? { avatarCustomization: search.avatarCustomization }
      : {}),
  }));
}

async function scheduleAuctionMatchmakingFill(search: QueuedAuctionSearch): Promise<void> {
  await scheduleRealtimeTimer(
    'auction_matchmaking_fill',
    fillTimerKey(search.searchId),
    new Date(search.fallbackAt),
    { kind: 'auction_matchmaking_fill', searchId: search.searchId }
  );
}

async function cancelAuctionMatchmakingFill(searchId: string): Promise<void> {
  await cancelRealtimeTimer('auction_matchmaking_fill', fillTimerKey(searchId));
}

function fillTimerKey(searchId: string): string {
  return `${AUCTION_SEARCH_CANCEL_TIMER_KEY_PREFIX}${searchId}`;
}

async function writeSearch(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  search: QueuedAuctionSearch
): Promise<void> {
  await redis
    .multi()
    .hSet(searchKey(search.searchId), searchHashFields(search, 'queued'))
    .expire(searchKey(search.searchId), AUCTION_MM_SEARCH_TTL_SEC)
    .zAdd(AUCTION_MM_QUEUE_KEY, { score: search.queuedAt, value: search.searchId })
    .hSet(AUCTION_MM_USER_MAP_KEY, search.userId, search.searchId)
    .exec();
}

async function readSearch(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  searchId: string
): Promise<QueuedAuctionSearch | null> {
  const row = await redis.hGetAll(searchKey(searchId));
  if (!row || row.status !== 'queued') return null;
  const queuedAt = Number(row.queuedAt);
  const fallbackAt = Number(row.fallbackAt);
  if (!row.userId || !row.displayName || !isAuctionLocale(row.locale) || !Number.isFinite(queuedAt) || !Number.isFinite(fallbackAt)) {
    return null;
  }
  return {
    searchId,
    userId: row.userId,
    displayName: row.displayName,
    avatarCustomization: parseQueuedAvatarCustomization(row.avatarCustomization),
    card: parseQueuedCard(row.card),
    locale: row.locale,
    formation: isFormationName(row.formation) ? row.formation : undefined,
    queuedAt,
    fallbackAt,
    startFailures: Number.isFinite(Number(row.startFailures)) ? Number(row.startFailures) : 0,
    humanWaitExtended: row.humanWaitExtended === '1',
    ...(row.legacyClient === '1' ? { legacyClient: true } : {}),
  };
}

function searchHashFields(
  search: QueuedAuctionSearch,
  status: 'queued' | 'claimed' | 'cancelled' | 'failed',
): Record<string, string> {
  return {
    searchId: search.searchId,
    userId: search.userId,
    displayName: search.displayName,
    avatarCustomization: search.avatarCustomization
      ? JSON.stringify(search.avatarCustomization)
      : '',
    card: search.card ? JSON.stringify(search.card) : '',
    locale: search.locale,
    formation: search.formation ?? '',
    status,
    queuedAt: String(search.queuedAt),
    fallbackAt: String(search.fallbackAt),
    startFailures: String(search.startFailures ?? 0),
    humanWaitExtended: search.humanWaitExtended ? '1' : '0',
    legacyClient: search.legacyClient ? '1' : '0',
  };
}

function parseQueuedCard(value: string | undefined): QueuedCard | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as QueuedCard;
  } catch {
    return undefined;
  }
}

function parseQueuedAvatarCustomization(value: string | undefined): AvatarCustomization | null {
  if (!value) return null;
  try {
    return parseStoredAvatarCustomization(JSON.parse(value));
  } catch {
    return null;
  }
}

async function listQueuedSearches(
  redis: NonNullable<ReturnType<typeof getRedisClient>>
): Promise<QueuedAuctionSearch[]> {
  const searchIds = await redis.zRange(AUCTION_MM_QUEUE_KEY, 0, -1);
  const searches = await Promise.all(searchIds.map((searchId) => readSearch(redis, searchId)));
  // writeSearch lands the hash and the ZSET member in one MULTI, so a null
  // read means the search is expired/corrupt/claimed — prune it instead of
  // letting dead members grow the set (and this O(n) scan) forever.
  const deadIds = searchIds.filter((_, index) => searches[index] === null);
  if (deadIds.length > 0) {
    await redis.zRem(AUCTION_MM_QUEUE_KEY, deadIds).catch(() => {});
  }
  const queued = searches
    .filter((search): search is QueuedAuctionSearch => search !== null)
    .sort((a, b) => a.queuedAt - b.queuedAt);
  setAuctionMatchmakingQueueDepth(queued.length);
  return queued;
}

async function removeQueuedSearchForUser(
  redis: NonNullable<ReturnType<typeof getRedisClient>>,
  userId: string
): Promise<QueuedAuctionSearch | null> {
  const searchId = await redis.hGet(AUCTION_MM_USER_MAP_KEY, userId);
  if (!searchId) return null;
  const search = await readSearch(redis, searchId);
  await cancelAuctionMatchmakingFill(searchId).catch((error) => {
    logger.warn(
      { error, searchId, userId },
      'Auction fill timer cancellation failed during queue removal',
    );
  });
  await redis
    .multi()
    .zRem(AUCTION_MM_QUEUE_KEY, searchId)
    .hDel(AUCTION_MM_USER_MAP_KEY, userId)
    .hSet(searchKey(searchId), { status: 'cancelled' })
    .exec();
  return search;
}

/**
 * Bounded-WAIT lock (not a bare try-lock): under a queue burst the lock is held
 * for seconds at a time by match starts, and a caller that silently no-ops on
 * busy loses its one shot (a consumed fill timer = a stranded searcher). Waits
 * up to ~AUCTION_MM_LOCK_TTL_MS in short retries before giving up; callers that
 * still get null must reschedule themselves, never drop.
 */
async function withAuctionMatchmakingLock<T>(work: () => Promise<T>): Promise<T | null> {
  const attempts = 12;
  const delayMs = 400;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const lock = await acquireLock(AUCTION_MM_LOCK_KEY, AUCTION_MM_LOCK_TTL_MS);
    if (lock.acquired && lock.token) {
      try {
        return await work();
      } finally {
        await releaseLock(AUCTION_MM_LOCK_KEY, lock.token).catch(() => {});
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
  }
  return null;
}

function searchKey(searchId: string): string {
  return `${AUCTION_MM_SEARCH_KEY_PREFIX}${searchId}`;
}

function isAuctionLocale(value: string | undefined): value is AuctionContentLocale {
  return value === 'en' || value === 'ka' || value === 'es' || value === 'tr' || value === 'ru' || value === 'pt' || value === 'de' || value === 'it' || value === 'id' || value === 'ar' || value === 'fr' || value === 'el';
}

function isFormationName(value: string | undefined): value is FormationName {
  return value !== undefined && Object.hasOwn(FORMATION_BY_NAME, value);
}
