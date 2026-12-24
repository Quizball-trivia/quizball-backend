import { assertCapability, isGuestUser } from '../../modules/users/capabilities.js';
import { karmaRealtimeService } from './karma-realtime.service.js';
import { allowGuestOperation } from '../../modules/guest/guest-rate-limit.js';
import { socketIpBucket } from '../socket-auth.js';
import {
  announcePracticeStart,
  attachPracticeSearchId,
  beginPracticeStart,
  cancelPracticeStart,
  claimPracticeSeating,
  finishPracticeStart,
  isPracticeStartCurrent,
  practiceStartDelayMs,
  practiceStartedElsewhere,
  waitForPracticeStart,
  withdrawPracticeStart,
} from './practice-start-delay.js';
import { randomInt, randomUUID } from 'node:crypto';
import { config } from '../../core/config.js';
import { harnessDelayMs } from '../../core/harness-timing.js';
import { logger } from '../../core/logger.js';
import { appMetrics } from '../../core/metrics.js';
import {
  trackFootballGridMatchFound,
  trackFootballGridQueueJoined,
  trackFootballGridQueueLeft,
} from '../../core/analytics/game-events.js';
import {
  footballGridRepo,
  footballGridService,
  FOOTBALL_GRID_HANDOFF_MS,
  type FootballGridState,
} from '../../modules/football-grid/index.js';
import { needsPlacement, rankedService, selectionTargetRpForHuman } from '../../modules/ranked/ranked.service.js';
import { tierFromRp } from '../../modules/ranked/season-rp-formula.js';
import {
  footballGridBotTargetRp,
} from '../../modules/football-grid/football-grid.settings.js';
import { GRID_RANK_KEY } from '../../modules/football-grid/football-grid.rank.js';
import { RATED_GRID_BOT } from '../../modules/football-grid/football-grid-bot.service.js';
import { loadBotTuning } from '../../modules/bots/tuning/tuning-config.service.js';
import { drawWish, nextPair, opponentCandidates, skillAtElo, standingOf } from '../../modules/matchmaking/opponent-pick.js';
import { rankLayerReady } from '../../modules/rank/rank.db.js';
import { tierOf } from '../../modules/rank/rank.formula.js';
import { isRankedAdmissionOn } from '../../modules/rank/rank.games.js';
import { rankRepo } from '../../modules/rank/rank.repo.js';
import { reservationService } from '../../modules/synthetic-bots/reservation.service.js';
import { syntheticBotSelectionService } from '../../modules/synthetic-bots/synthetic-bot-selection.service.js';
import { syntheticBotsRepo } from '../../modules/synthetic-bots/synthetic-bots.repo.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../locks.js';
import { getRedisClient } from '../redis.js';
import { cancelRealtimeTimer, scheduleRealtimeTimer } from '../realtime-timer-scheduler.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { FootballGridSearchStatePayload } from '../socket.types.js';
import { FOOTBALL_GRID_THEMES, type FootballGridTheme } from '../schemas/football-grid.schemas.js';
import { footballGridRealtimeService } from './football-grid-realtime.service.js';
import { countCancel, isSameSearch, isSearchCancelled, rememberCancelledSearch, rememberResumedSearch, resumesCancelledSearch, watchCancels } from './cancelled-search.js';
import { userSessionGuardService } from './user-session-guard.service.js';

const QUEUE_KEY = 'football_grid:mm:queue';
const USER_MAP_KEY = 'football_grid:mm:user';
const SEARCH_PREFIX = 'football_grid:mm:search:';
const PAIRING_USER_PREFIX = 'session:pairing:user:';
const LOCK_KEY = 'lock:football_grid:mm';
const LOCK_TTL_MS = 12_000;
const SEARCH_TTL_SEC = 180;
const MAX_SEARCH_AGE_MS = SEARCH_TTL_SEC * 1_000;
const MATCH_SCAN_LIMIT = 100;
const MAX_CONCURRENT_HUMAN_PAIR_STARTS = 12;
const MAX_PAIR_START_FAILURES_PER_SWEEP = 3;
// One committed batch per lock cycle lets another replica acquire the next
// cycle while this replica performs its post-commit handoff delivery.
const MAX_HUMAN_PAIR_BATCHES_PER_SWEEP = 1;
const REPEAT_SOFT_LIMIT = 3;
const PAIR_COUNT_CACHE_TTL_SEC = 60;
const FALLBACK_TIMER_KIND = 'football_grid_matchmaking_fallback' as const;
const PAIRING_RECOVERY_INTERVAL_MS = 10_000;
const PAIRING_CLAIM_LEASE_MS = 90_000;
const PAIRING_HEARTBEAT_INTERVAL_MS = 15_000;
let pairingRecoveryTimer: NodeJS.Timeout | null = null;
let pairingRecoveryRunning = false;
let matchmakingSweepTimer: NodeJS.Timeout | null = null;
let matchmakingSweepRunning = false;

interface QueuedGridSearch {
  searchId: string;
  userId: string;
  displayName: string;
  locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar';
  theme: FootballGridTheme;
  queuedAt: number;
  fallbackAt: number;
  /**
   * Guest "Play now": never queued, paired with a bot immediately. Persisted in
   * the pairing snapshot so recovery can never restore it into the human queue.
   */
  practice?: boolean;
}

interface HumanPairStart {
  pairingToken: string;
  state: FootballGridState;
  searches: [QueuedGridSearch, QueuedGridSearch];
}

interface HumanPairBatch {
  startedPairs: HumanPairStart[];
  attemptedPairs: number;
  failedSearchIds: string[];
  failures: number;
}

interface BotPairStart {
  pairingToken: string;
  state: FootballGridState;
  search: QueuedGridSearch;
  botUserId: string;
}

function searchKey(searchId: string): string {
  return `${SEARCH_PREFIX}${searchId}`;
}

function pairingUserKey(userId: string): string {
  return `${PAIRING_USER_PREFIX}${userId}`;
}

function pairCountCacheKey(userAId: string, userBId: string): string {
  return `football_grid:mm:pair_count:${[userAId, userBId].sort().join(':')}`;
}

function searchExpiresAt(search: QueuedGridSearch): number {
  return search.queuedAt + MAX_SEARCH_AGE_MS;
}

function isSearchExpired(search: QueuedGridSearch, now = Date.now()): boolean {
  return now >= searchExpiresAt(search);
}

function nextFallbackAt(search: QueuedGridSearch, now = Date.now()): number {
  return Math.min(
    searchExpiresAt(search),
    now + harnessDelayMs(config.FOOTBALL_GRID_BOT_FALLBACK_MS, 1_000),
  );
}

async function withMatchmakingLock<T>(callback: () => Promise<T>): Promise<T | null> {
  const lock = await acquireLock(LOCK_KEY, LOCK_TTL_MS);
  if (!lock.acquired || !lock.token) return null;
  const heartbeat = startLockHeartbeat(LOCK_KEY, lock.token, LOCK_TTL_MS);
  try {
    return await callback();
  } finally {
    heartbeat.stop();
    await releaseLock(LOCK_KEY, lock.token).catch(() => {});
  }
}

async function readSearch(searchId: string): Promise<QueuedGridSearch | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return null;
  const raw = await redis.get(searchKey(searchId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as QueuedGridSearch;
    if (parsed.searchId !== searchId || typeof parsed.userId !== 'string') return null;
    // Searches queued by a pre-themes replica during a rolling deploy carry no
    // theme; without a default they can never pair with a themed search and
    // keep deferring each other's bot fallback until the queue TTL.
    return { ...parsed, theme: normalizeTheme(parsed.theme) };
  } catch {
    return null;
  }
}

async function writeSearch(search: QueuedGridSearch): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) throw new Error('GRID_QUEUE_UNAVAILABLE');
  const remainingMs = searchExpiresAt(search) - Date.now();
  if (remainingMs <= 0) throw new Error('GRID_SEARCH_EXPIRED');
  await redis.multi()
    .set(searchKey(search.searchId), JSON.stringify(search), { EX: Math.max(1, Math.ceil(remainingMs / 1_000)) })
    .hSet(USER_MAP_KEY, search.userId, search.searchId)
    .zAdd(QUEUE_KEY, [{ score: search.queuedAt, value: search.searchId }])
    .exec();
}

async function removeSearch(search: QueuedGridSearch): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  await redis.multi()
    .zRem(QUEUE_KEY, search.searchId)
    .hDel(USER_MAP_KEY, search.userId)
    .del(searchKey(search.searchId))
    .exec();
  await cancelRealtimeTimer(FALLBACK_TIMER_KIND, search.searchId);
}

async function listSearches(io: QuizballServer): Promise<QueuedGridSearch[]> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return [];
  const ids = await redis.zRange(QUEUE_KEY, 0, MATCH_SCAN_LIMIT - 1);
  const searches = await Promise.all(ids.map(readSearch));
  const valid = searches.filter((entry): entry is QueuedGridSearch => entry !== null);
  const staleIds = ids.filter((id) => !valid.some((entry) => entry.searchId === id));
  if (staleIds.length > 0) await redis.zRem(QUEUE_KEY, staleIds);
  const expired = valid.filter((search) => isSearchExpired(search));
  for (const search of expired) {
    await expireSearch(io, search);
  }
  return valid
    .filter((search) => !isSearchExpired(search))
    .sort((a, b) => a.queuedAt - b.queuedAt);
}

async function scheduleFallback(search: QueuedGridSearch): Promise<void> {
  await scheduleRealtimeTimer(
    FALLBACK_TIMER_KIND,
    search.searchId,
    new Date(search.fallbackAt),
    { kind: FALLBACK_TIMER_KIND, searchId: search.searchId, userId: search.userId },
  );
}

function parseSearchSnapshot(value: Record<string, unknown> | null): QueuedGridSearch | null {
  if (
    !value
    || typeof value.searchId !== 'string'
    || typeof value.userId !== 'string'
    || typeof value.displayName !== 'string'
    || (value.locale !== 'en' && value.locale !== 'ka' && value.locale !== 'es' && value.locale !== 'tr' && value.locale !== 'ru' && value.locale !== 'pt' && value.locale !== 'de' && value.locale !== 'it' && value.locale !== 'id' && value.locale !== 'ar' && value.locale !== 'fr' && value.locale !== 'el')
    || typeof value.queuedAt !== 'number'
    || typeof value.fallbackAt !== 'number'
  ) return null;
  // Pre-themes snapshots (and any unknown theme) fall back to the default
  // pack rather than being dropped from recovery.
  return { ...(value as unknown as QueuedGridSearch), theme: normalizeTheme(value.theme) };
}

function normalizeTheme(value: unknown): FootballGridTheme {
  return FOOTBALL_GRID_THEMES.includes(value as FootballGridTheme) ? value as FootballGridTheme : 'european';
}

async function restoreSearch(io: QuizballServer, search: QueuedGridSearch): Promise<boolean> {
  if (isSearchExpired(search)) return false;
  // A practice search was never in the queue and must not enter it now.
  if (search.practice) return false;
  const session = await userSessionGuardService.resolveState(search.userId);
  if (
    session.activeMatchId
    || session.openLobbyIds.length > 0
    || (session.queueSearchId !== null && session.queueSearchId !== search.searchId)
    || await userSessionGuardService.mayBeInAuction(search.userId)
  ) return false;
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  const currentSearchId = await redis.hGet(USER_MAP_KEY, search.userId);
  if (currentSearchId && currentSearchId !== search.searchId) return false;
  const restored: QueuedGridSearch = {
    ...search,
    fallbackAt: nextFallbackAt(search),
  };
  await writeSearch(restored);
  await scheduleFallback(restored);
  emitSearchState(io, restored.userId, {
    state: 'searching',
    searchId: restored.searchId,
    queuedAt: new Date(restored.queuedAt).toISOString(),
    fallbackAt: new Date(restored.fallbackAt).toISOString(),
  });
  return true;
}

async function restoreSearchOrIdle(io: QuizballServer, search: QueuedGridSearch): Promise<boolean> {
  const restored = await restoreSearch(io, search).catch((error) => {
    logger.warn({ error, searchId: search.searchId }, 'Football Grid search restoration failed');
    return false;
  });
  if (restored) return true;
  await removeSearch(search).catch(() => {});
  emitSearchState(io, search.userId, { state: 'idle', searchId: search.searchId });
  await userSessionGuardService.emitState(io, search.userId).catch(() => {});
  return false;
}

function emitSearchState(
  io: QuizballServer,
  userId: string,
  payload: FootballGridSearchStatePayload,
): void {
  io.to(`user:${userId}`).emit('grid:search_state', payload);
}

/** Clients from before `session:blocked` was read here only leave "searching" on the grid's own events. */
type QueueAdmission = Awaited<ReturnType<typeof userSessionGuardService.prepareForQueueJoin>>;

function refuseSearch(
  socket: QuizballSocket,
  prepared: QueueAdmission,
  operation: 'grid:search_start' | 'grid:practice_bot_start',
): void {
  const reason = prepared.reason ?? 'ACTIVE_MATCH';
  const message = prepared.message ?? 'You are already in an active session';
  if (prepared.matchStarting) {
    // Still searching, as far as the screen goes: the match being set up arrives by itself, or the next try finds out why not.
    userSessionGuardService.emitBlocked(socket, { reason, message, operation, matchStarting: true, stateSnapshot: prepared.snapshot });
    return;
  }
  userSessionGuardService.emitBlocked(socket, { reason, message, operation, stateSnapshot: prepared.snapshot });
  socket.emit('grid:search_state', { state: 'idle', searchId: null });
  socket.emit('grid:error', { code: reason === 'ACTIVE_MATCH' ? 'GRID_SEARCH_REFUSED' : 'GRID_QUEUE_UNAVAILABLE', message });
}

async function expireSearch(io: QuizballServer, search: QueuedGridSearch): Promise<void> {
  await removeSearch(search);
  trackFootballGridQueueLeft({
    userId: search.userId,
    searchId: search.searchId,
    reason: 'expired',
    queuedAt: new Date(search.queuedAt),
  });
  emitSearchState(io, search.userId, { state: 'idle', searchId: search.searchId });
  await userSessionGuardService.emitState(io, search.userId);
}

async function claimPairingUsers(userIds: string[], pairingToken: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  const keys = [...new Set(userIds)].sort().map(pairingUserKey);
  const script = `
    for i = 1, #KEYS do
      if redis.call('EXISTS', KEYS[i]) == 1 then return 0 end
    end
    for i = 1, #KEYS do
      redis.call('SET', KEYS[i], ARGV[1], 'PX', ARGV[2])
    end
    return 1
  `;
  return await redis.eval(script, {
    keys,
    arguments: [pairingToken, String(PAIRING_CLAIM_LEASE_MS)],
  }) === 1;
}

async function releasePairingUsers(userIds: string[], pairingToken: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  const keys = [...new Set(userIds)].sort().map(pairingUserKey);
  const script = `
    for i = 1, #KEYS do
      if redis.call('GET', KEYS[i]) == ARGV[1] then redis.call('DEL', KEYS[i]) end
    end
    return 1
  `;
  await redis.eval(script, { keys, arguments: [pairingToken] });
}

async function withPairingHeartbeat<T>(pairingToken: string, work: () => Promise<T>): Promise<T> {
  if (!await footballGridRepo.heartbeatPairing(pairingToken)) {
    throw new Error('GRID_PAIRING_CLAIM_LOST');
  }
  let active = true;
  let heartbeatRunning = false;
  const timer = setInterval(() => {
    if (heartbeatRunning) return;
    heartbeatRunning = true;
    void footballGridRepo.heartbeatPairing(pairingToken)
      .then((renewed) => {
        if (!renewed && active) {
          logger.warn({ pairingToken }, 'Football Grid pairing heartbeat lost its claim');
        }
      })
      .catch((error) => {
        logger.warn({ error, pairingToken }, 'Football Grid pairing heartbeat failed');
      })
      .finally(() => {
        heartbeatRunning = false;
      });
  }, PAIRING_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  try {
    return await work();
  } finally {
    active = false;
    clearInterval(timer);
  }
}

async function chooseOpponent(anchor: QueuedGridSearch, candidates: QueuedGridSearch[]): Promise<QueuedGridSearch | null> {
  const eligible = candidates.filter((candidate) => (
    candidate.userId !== anchor.userId && candidate.theme === anchor.theme
  ));
  const oldestFallback = eligible[0] ?? null;
  if (!oldestFallback) return null;
  const redis = getRedisClient();
  const cacheKeys = eligible.map((candidate) => pairCountCacheKey(anchor.userId, candidate.userId));
  const cached = redis?.isOpen ? await redis.mGet(cacheKeys) : cacheKeys.map(() => null);
  const missing = eligible.filter((_, index) => cached[index] === null);
  const fresh = await footballGridRepo.countRecentPairingsForCandidates(
    anchor.userId,
    missing.map((candidate) => candidate.userId),
  );
  if (redis?.isOpen && missing.length > 0) {
    await Promise.all(missing.map((candidate) => redis.set(
      pairCountCacheKey(anchor.userId, candidate.userId),
      String(fresh.get(candidate.userId) ?? 0),
      { EX: PAIR_COUNT_CACHE_TTL_SEC },
    )));
  }
  const fairly = eligible.filter((candidate, index) => (
    (cached[index] === null ? fresh.get(candidate.userId) ?? 0 : Number(cached[index])) < REPEAT_SOFT_LIMIT
  ));
  return (await nextPair([anchor, ...fairly], GRID_RANK_KEY))?.[1] ?? oldestFallback;
}

interface GridBot { userId: string; rp: number; tier: string; fence: number | null; elo?: number; skill?: number }

/** The queue's computer player. Rated: from the shared picker, at its own strength. Practice and unrated: Grid's ladder. */
async function reserveGridBot(search: QueuedGridSearch, experience: { finished: number; wins: number; losses: number }): Promise<GridBot | null> {
  const season = !search.practice && isRankedAdmissionOn(GRID_RANK_KEY) && await rankLayerReady() ? await rankRepo.openSeason() : null;
  if (season) {
    const [{ elo, placed }, tuning] = await Promise.all([standingOf(undefined, search.userId, GRID_RANK_KEY, season.id), loadBotTuning()]);
    const candidates = await opponentCandidates(undefined, { gameKey: GRID_RANK_KEY, seasonId: season.id, humans: [search.userId], wish: drawWish(elo, placed), tuning });
    for (const bot of candidates) {
      const reservation = await reservationService.acquire({ botUserId: bot.userId, lobbyId: search.searchId, ttlSec: SEARCH_TTL_SEC });
      if (reservation) return { userId: bot.userId, rp: bot.elo, tier: tierOf(GRID_RANK_KEY, bot.strength), fence: reservation.fence, elo: bot.elo, skill: skillAtElo(bot.strength) };
    }
    return null;
  }
  // Guests get a synthetic unplaced profile here (no ranked row is created).
  const humanProfile = await rankedService.ensureProfile(search.userId);
  const targetRp = footballGridBotTargetRp({ rankedTargetRp: selectionTargetRpForHuman(humanProfile), placed: !needsPlacement(humanProfile), experience });
  const selected = await syntheticBotSelectionService.selectAndReserve({ humanUserId: search.userId, humanProfile, lobbyId: search.searchId, targetRp, nearestOutOfBand: true });
  // Grid's ladder sets how well this bot plays, not its ranked tier: it may be borrowed from outside the band.
  return selected && { userId: selected.bot.user_id, rp: selected.bot.rp, tier: tierFromRp(targetRp), fence: selected.reservation.fence };
}

async function searchesStillExclusivelyQueued(io: QuizballServer, searches: QueuedGridSearch[]): Promise<boolean> {
  if (searches.some((search) => isSearchExpired(search))) return false;
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  const currentIds = await Promise.all(searches.map((search) => redis.hGet(USER_MAP_KEY, search.userId)));
  if (searches.some((search, index) => currentIds[index] !== search.searchId)) return false;
  const currentSearches = await Promise.all(searches.map((search) => readSearch(search.searchId)));
  if (currentSearches.some((search, index) => search?.userId !== searches[index].userId)) return false;
  // Cancelled, though the cancel could not get the queue: it leaves now.
  const cancelled = await Promise.all(searches.map((search) => isSearchCancelled(search.searchId).catch(() => false)));
  if (cancelled.includes(true)) {
    for (const search of searches.filter((_, index) => cancelled[index])) {
      await removeSearch(search);
      emitSearchState(io, search.userId, { state: 'idle', searchId: search.searchId });
    }
    return false;
  }
  const snapshots = await userSessionGuardService.resolveStates(searches.map((search) => search.userId));
  return searches.every((search) => {
    const snapshot = snapshots.get(search.userId);
    return snapshot?.state === 'IN_QUEUE'
      && snapshot.queueSearchId === search.searchId
      && snapshot.activeMatchId === null
      && snapshot.openLobbyIds.length === 0;
  });
}

async function startHumanPair(io: QuizballServer, a: QueuedGridSearch, b: QueuedGridSearch): Promise<HumanPairStart | null> {
  const paired = await userSessionGuardService.withUserSessionLocks(
    [a.userId, b.userId],
    async () => {
      if (!await searchesStillExclusivelyQueued(io, [a, b])) return null;
      const pairingToken = randomUUID();
      if (!await claimPairingUsers([a.userId, b.userId], pairingToken)) return null;
      try {
        let state: FootballGridState;
        try {
          await footballGridRepo.createPairing({
            pairingToken,
            searchAId: a.searchId,
            searchBId: b.searchId,
            userAId: a.userId,
            userBId: b.userId,
            opponentType: 'human',
            searchASnapshot: { ...a },
            searchBSnapshot: { ...b },
          });
          emitSearchState(io, a.userId, { state: 'pairing', searchId: a.searchId });
          emitSearchState(io, b.userId, { state: 'pairing', searchId: b.searchId });
          await removeSearch(a);
          await removeSearch(b);
          const openerUserId = randomInt(2) === 0 ? a.userId : b.userId;
          state = (await withPairingHeartbeat(pairingToken, () => (
            footballGridService.createMatch({
              pairingToken,
              origin: 'random',
              theme: a.theme,
              players: [
                { userId: a.userId, seat: 1 },
                { userId: b.userId, seat: 2 },
              ],
              openerUserId,
            })
          ))).state;
        } catch (error) {
          logger.error({ error, pairingToken, userIds: [a.userId, b.userId] }, 'Football Grid human pairing failed');
          await footballGridRepo.markPairingFailed(pairingToken, error instanceof Error ? error.message : 'unknown').catch(() => {});
          await Promise.all([
            restoreSearchOrIdle(io, a),
            restoreSearchOrIdle(io, b),
          ]);
          return null;
        }
        return { pairingToken, state, searches: [a, b] as [QueuedGridSearch, QueuedGridSearch] };
      } finally {
        await releasePairingUsers([a.userId, b.userId], pairingToken).catch(() => {});
      }
    },
    { waitMs: 1_200 },
  );
  return paired ?? null;
}

/**
 * Cancelled after the last look at the queue, while its match was being made: nobody else may be waiting to end it.
 * Asked before the match is announced (another tab of theirs would open it by itself), and once more after.
 */
async function callOffIfCancelled(
  io: QuizballServer, searches: readonly { userId: string; searchId: string }[], calledOff: Set<string>,
): Promise<void> {
  for (const { userId, searchId } of searches) {
    if (calledOff.has(searchId)) continue;
    try {
      if (!await isSearchCancelled(searchId)) continue;
      calledOff.add(searchId);
      await footballGridRealtimeService.callOffCancelledSearch(io, userId, searchId);
    } catch (error) {
      logger.warn({ error, userId, searchId }, 'Football Grid match of a cancelled search not called off');
    }
  }
}

async function deliverHumanPair(io: QuizballServer, result: HumanPairStart): Promise<void> {
  const { pairingToken, state, searches } = result;
  const [a, b] = searches;
  const calledOff = new Set<string>();
  // This function is deliberately invoked only after the global matchmaking
  // lock has been released. The handoff recovery loop owns redelivery, so all
  // transport and analytics work is best-effort.
  try {
    emitSearchState(io, a.userId, { state: 'matched', searchId: a.searchId });
    emitSearchState(io, b.userId, { state: 'matched', searchId: b.searchId });
    await callOffIfCancelled(io, searches, calledOff);
    await footballGridRealtimeService.emitMatchFound(io, state);
    appMetrics.footballGridMatches.add(1, { opponent_type: 'human', origin: 'random' });
    appMetrics.footballGridQueueWaitDuration.record(
      Date.now() - Math.min(a.queuedAt, b.queuedAt),
      { opponent_type: 'human' },
    );
    void Promise.all([
      userSessionGuardService.emitState(io, a.userId),
      userSessionGuardService.emitState(io, b.userId),
    ]).catch((error) => {
      logger.warn({ error, pairingToken, matchId: state.matchId }, 'Football Grid session-state refresh deferred');
    });
  } catch (error) {
    logger.warn({ error, pairingToken, matchId: state.matchId }, 'Football Grid human handoff deferred to recovery');
  }
  await callOffIfCancelled(io, searches, calledOff);
  try {
    const deadlineMs = Date.parse(state.phaseDeadlineAt ?? '');
    const matchedAt = new Date(Number.isFinite(deadlineMs) ? deadlineMs - FOOTBALL_GRID_HANDOFF_MS : Date.now());
    for (const search of searches) {
      trackFootballGridQueueLeft({
        userId: search.userId,
        searchId: search.searchId,
        reason: 'matched',
        queuedAt: new Date(search.queuedAt),
        leftAt: matchedAt,
        opponentType: 'human',
      });
      trackFootballGridMatchFound({
        userId: search.userId,
        matchId: state.matchId,
        searchId: search.searchId,
        origin: 'random',
        opponentType: 'human',
        queueWaitMs: Math.max(0, matchedAt.getTime() - search.queuedAt),
        boardId: state.board.boardId,
        boardVersion: state.board.boardVersion,
        occurredAt: matchedAt,
      });
    }
  } catch (error) {
    logger.warn({ error, pairingToken, matchId: state.matchId }, 'Football Grid human pairing analytics failed');
  }
}

async function tryStartHumanPairBatchLocked(
  io: QuizballServer,
  excludedSearchIds: ReadonlySet<string>,
): Promise<HumanPairBatch> {
  const startedPairs: HumanPairStart[] = [];
  if (!config.FOOTBALL_GRID_QUEUE_ENABLED || !config.FOOTBALL_GRID_CONTENT_ENABLED) {
    return { startedPairs, attemptedPairs: 0, failedSearchIds: [], failures: 0 };
  }
  const searches = (await listSearches(io))
    .filter((search) => !excludedSearchIds.has(search.searchId));
  if (searches.length < 2) {
    return { startedPairs, attemptedPairs: 0, failedSearchIds: [], failures: 0 };
  }
  const remaining = [...searches];
  const pairs: Array<[QueuedGridSearch, QueuedGridSearch]> = [];
  while (remaining.length >= 2 && pairs.length < MAX_CONCURRENT_HUMAN_PAIR_STARTS) {
    const anchor = remaining.shift()!;
    const opponent = await chooseOpponent(anchor, remaining);
    // Opponents are theme-scoped, so an anchor with no same-theme partner is
    // unpairable THIS pass while later searches may still pair with each other.
    // Stopping the batch here would let one lone searcher on an unpopular pack
    // block every other pack's pairs (and their bot fallback, which defers
    // while >=2 same-theme searches are queued) until the searches expired.
    if (!opponent) continue;
    const opponentIndex = remaining.findIndex((candidate) => candidate.searchId === opponent.searchId);
    if (opponentIndex < 0) break;
    remaining.splice(opponentIndex, 1);
    pairs.push([anchor, opponent]);
  }
  if (pairs.length === 0) {
    return { startedPairs, attemptedPairs: 0, failedSearchIds: [], failures: 0 };
  }
  const outcomes = await Promise.all(pairs.map(([anchor, opponent]) => (
    startHumanPair(io, anchor, opponent)
  )));
  const failedSearchIds: string[] = [];
  let failures = 0;
  outcomes.forEach((outcome, index) => {
    if (outcome) {
      startedPairs.push(outcome);
      return;
    }
    failures += 1;
    failedSearchIds.push(pairs[index][0].searchId, pairs[index][1].searchId);
  });
  return { startedPairs, attemptedPairs: pairs.length, failedSearchIds, failures };
}

async function deliverHumanPairs(io: QuizballServer, pairs: HumanPairStart[]): Promise<void> {
  await Promise.allSettled(pairs.map((pair) => deliverHumanPair(io, pair)));
}

async function runHumanPairSweep(io: QuizballServer): Promise<boolean> {
  const failedSearchIds = new Set<string>();
  let failures = 0;
  let acquiredAtLeastOnce = false;
  for (let batchIndex = 0; batchIndex < MAX_HUMAN_PAIR_BATCHES_PER_SWEEP; batchIndex += 1) {
    const batch = await withMatchmakingLock(() => tryStartHumanPairBatchLocked(io, failedSearchIds));
    if (batch === null) return acquiredAtLeastOnce;
    acquiredAtLeastOnce = true;

    // Deliver every committed batch immediately after releasing the global
    // lock. Deferring all delivery until a multi-batch drain completed let the
    // 15-second handoff deadline expire before clients ever saw match_found.
    await deliverHumanPairs(io, batch.startedPairs);
    for (const searchId of batch.failedSearchIds) failedSearchIds.add(searchId);
    failures += batch.failures;
    if (batch.attemptedPairs === 0 || failures >= MAX_PAIR_START_FAILURES_PER_SWEEP) break;
  }
  return acquiredAtLeastOnce;
}

interface BotPairOptions {
  /**
   * Queue fallback (default): the search must still be exclusively queued.
   * Guest "Play now" pairs a search that never entered the Redis queue — no
   * human can ever be paired with it — so the membership check is skipped and
   * a failure leaves the guest idle instead of re-queueing them.
   */
  requireQueued?: boolean;
  /** Practice: re-checked under the lock before reserving a bot (a cancel may have landed meanwhile). */
  stillWanted?: () => boolean | Promise<boolean>;
  /** Practice: claims the non-cancellable seating step right before the match is created; false = abandon. */
  claimSeating?: () => boolean;
}

async function startBotPair(
  io: QuizballServer,
  search: QueuedGridSearch,
  options: BotPairOptions = {},
): Promise<BotPairStart | null> {
  const requireQueued = options.requireQueued !== false;
  if (isSearchExpired(search)) return null;
  if (!config.FOOTBALL_GRID_QUEUE_ENABLED || !config.FOOTBALL_GRID_CONTENT_ENABLED) return null;
  if (!config.FOOTBALL_GRID_BOTS_ENABLED || !reservationService.isEnabled()) return null;
  // A failed read must not cost the player their fallback match: they are then paired as someone with games
  // behind them (no newcomer help; their ranked level, or the ladder's start without one).
  const experience = await footballGridRepo.getPlayerExperience(search.userId).catch((error: unknown) => {
    logger.warn({ error, userId: search.userId }, 'Football Grid experience read failed; pairing a bot without it');
    return { finished: Number.POSITIVE_INFINITY, wins: 0, losses: 0 };
  });

  const paired = await userSessionGuardService.withUserSessionLocks([search.userId], async () => {
    if (requireQueued) {
      if (!await searchesStillExclusivelyQueued(io, [search])) return null;
    } else {
      // Not queued, so the queue check cannot vouch for exclusivity: re-read the
      // session under the lock so a duplicate start (second tab, repeated event)
      // cannot create a second match or reserve a second bot.
      const session = await userSessionGuardService.resolveState(search.userId);
      if (session.activeMatchId || session.openLobbyIds.length > 0 || session.queueSearchId !== null) return null;
      // An Auction the guest sat down at meanwhile is not in that snapshot.
      if (!(await userSessionGuardService.prepareForQueueJoin(io, search.userId, 'grid')).ok) return null;
      if (options.stillWanted && !await options.stillWanted()) return null;
    }
    const bot = await reserveGridBot(search, experience);
    if (!bot) return null;
    const pairingToken = randomUUID();
    if (!await claimPairingUsers([search.userId], pairingToken)) {
      await reservationService.abortLobby(search.searchId, 'match_found_cancel');
      return null;
    }
    try {
      let state: FootballGridState;
      try {
        await footballGridRepo.createPairing({
          pairingToken,
          searchAId: search.searchId,
          userAId: search.userId,
          userBId: bot.userId,
          opponentType: 'bot',
          searchASnapshot: { ...search },
        });
        emitSearchState(io, search.userId, { state: 'pairing', searchId: search.searchId });
        await removeSearch(search);
        const openerUserId = randomInt(2) === 0 ? search.userId : bot.userId;
        const seed = randomInt(1, 2_147_483_647);
        // Last look before the match exists: a practice cancel that landed during
        // reservation/pairing aborts here (reservation + pairing are compensated
        // below); from here on a cancel can no longer undo the seating.
        if (options.stillWanted && !await options.stillWanted()) throw new Error('GRID_PRACTICE_START_ABANDONED');
        if (options.claimSeating && !options.claimSeating()) throw new Error('GRID_PRACTICE_START_ABANDONED');
        state = (await withPairingHeartbeat(pairingToken, () => (
          footballGridService.createMatch({
            pairingToken,
            origin: 'random',
            theme: search.theme,
            players: [
              { userId: search.userId, seat: 1 },
              { userId: bot.userId, seat: 2, isBot: true, elo: bot.elo, skill: bot.skill },
            ],
            openerUserId,
            botReservationFence: bot.fence,
            botRp: bot.rp,
            botTier: bot.tier,
            ...(bot.elo === undefined
              ? { botModelVersion: config.FOOTBALL_GRID_BOT_MODEL_VERSION, botConfigVersion: 1 }
              : { botModelVersion: RATED_GRID_BOT.modelVersion, botConfigVersion: RATED_GRID_BOT.configVersion }),
            botRngSeed: seed,
            afterCreateInTx: async (tx, matchId) => {
              const transferred = await reservationService.transferInTx(tx, {
                botUserId: bot.userId,
                lobbyId: search.searchId,
                matchId,
              });
              if (!transferred) throw new Error('GRID_BOT_RESERVATION_LOST');
              await syntheticBotsRepo.bumpMatchesTodayAndSelectedAtTx(tx, bot.userId);
            },
          })
        ))).state;
      } catch (error) {
        logger.error({ error, pairingToken, userId: search.userId, botUserId: bot.userId }, 'Football Grid bot pairing failed');
        await footballGridRepo.markPairingFailed(pairingToken, error instanceof Error ? error.message : 'unknown').catch(() => {});
        await reservationService.abortLobby(search.searchId, 'match_found_cancel');
        if (requireQueued) {
          await restoreSearchOrIdle(io, search);
        } else {
          emitSearchState(io, search.userId, { state: 'idle', searchId: search.searchId });
          await userSessionGuardService.emitState(io, search.userId).catch(() => {});
        }
        return null;
      }
      return { pairingToken, state, search, botUserId: bot.userId };
    } finally {
      await releasePairingUsers([search.userId], pairingToken).catch(() => {});
    }
  }, { waitMs: 1_200 });
  return paired ?? null;
}

async function deliverBotPair(io: QuizballServer, result: BotPairStart): Promise<void> {
  const { pairingToken, state, search, botUserId } = result;
  const calledOff = new Set<string>();
  try {
    await syntheticBotSelectionService.recordRecentlyFaced(search.userId, botUserId);
    emitSearchState(io, search.userId, { state: 'matched', searchId: search.searchId });
    await callOffIfCancelled(io, [search], calledOff);
    await footballGridRealtimeService.emitMatchFound(io, state);
    appMetrics.footballGridMatches.add(1, { opponent_type: 'bot', origin: search.practice ? 'practice' : 'random' });
    // Practice never waited in the queue: keep it out of the wait-time series.
    if (!search.practice) {
      appMetrics.footballGridQueueWaitDuration.record(Date.now() - search.queuedAt, { opponent_type: 'bot' });
    }
    await userSessionGuardService.emitState(io, search.userId);
  } catch (error) {
    logger.warn({ error, pairingToken, matchId: state.matchId }, 'Football Grid bot handoff deferred to recovery');
  }
  await callOffIfCancelled(io, [search], calledOff);
  try {
    const deadlineMs = Date.parse(state.phaseDeadlineAt ?? '');
    const matchedAt = new Date(Number.isFinite(deadlineMs) ? deadlineMs - FOOTBALL_GRID_HANDOFF_MS : Date.now());
    // A practice search never queued: no queue funnel events for it.
    if (!search.practice) {
      trackFootballGridQueueLeft({
        userId: search.userId,
        searchId: search.searchId,
        reason: 'matched',
        queuedAt: new Date(search.queuedAt),
        leftAt: matchedAt,
        opponentType: 'bot',
      });
    }
    trackFootballGridMatchFound({
      userId: search.userId,
      matchId: state.matchId,
      searchId: search.searchId,
      origin: search.practice ? 'practice' : 'random',
      opponentType: 'bot',
      queueWaitMs: Math.max(0, matchedAt.getTime() - search.queuedAt),
      boardId: state.board.boardId,
      boardVersion: state.board.boardVersion,
      occurredAt: matchedAt,
    });
  } catch (error) {
    logger.warn({ error, pairingToken, matchId: state.matchId }, 'Football Grid bot pairing analytics failed');
  }
}

/**
 * A player who still owns a live match gets it re-delivered instead of a new
 * search. Returns true when the match was resumed; otherwise stale bindings
 * are cleared and the caller starts fresh.
 */
async function resumeActiveMatchOnStart(io: QuizballServer, userId: string, resume = false): Promise<boolean> {
  // Not asked for by the player: a first board still opening (maybe in another tab) is theirs, never called off.
  if (resume) return deliverMatchMadeMeanwhile(io, userId);
  const activeMatchId = await footballGridRepo.getActiveMatchIdForUser(userId);
  if (!activeMatchId) return false;
  const outcome = await footballGridService.resolveStaleMatchOnSearchStart({
    matchId: activeMatchId,
    userId,
  });
  if (outcome === 'resumable') {
    const state = await footballGridService.getState(activeMatchId, userId);
    // emitMatchFound re-reads authoritative state; when it reports the
    // match terminalized mid-flight we sweep and fall through to a fresh
    // search instead of leaving the player's request unanswered.
    const resumed = state.phase !== 'terminal'
      ? await footballGridRealtimeService.emitMatchFound(io, state)
      : false;
    if (resumed) return true;
  }
  // Clear local replicas' stale bindings for the dead match. Sockets on
  // other replicas keep their binding, but disconnect cleanup now
  // consults the DB instead of trusting it.
  const sockets = await io.in(`user:${userId}`).fetchSockets().catch(() => []);
  for (const s of sockets) {
    if (s.data.gridMatchId === activeMatchId) s.data.gridMatchId = undefined;
    if (s.data.matchId === activeMatchId) s.data.matchId = undefined;
  }
  // 'gone', cancelled, or resumable-but-terminalized: fresh search.
  return false;
}

/**
 * The match another start of this player made while this one waited: delivered as it is. Unlike the check above, one
 * still on its opening screens is not called off (its bot may only just have been found).
 */
async function deliverMatchMadeMeanwhile(io: QuizballServer, userId: string): Promise<boolean> {
  const matchId = await footballGridRepo.getActiveMatchIdForUser(userId);
  if (!matchId) return false;
  const state = await footballGridService.getState(matchId, userId);
  return state.phase !== 'terminal' && await footballGridRealtimeService.emitMatchFound(io, state);
}

/** The tab that searched is gone; one that only shows its search would do so for ever. */
async function endOrphanedPractice(io: QuizballServer, userId: string, searchId: string): Promise<void> {
  if (await practiceStartedElsewhere('grid', userId, searchId)) return;
  // The reloaded page may be on its board already.
  if (await footballGridRepo.getActiveMatchIdForUser(userId).catch(() => null)) return;
  emitSearchState(io, userId, { state: 'idle', searchId });
  io.to(`user:${userId}`).emit('grid:error', { code: 'GRID_QUEUE_UNAVAILABLE', message: 'Matchmaking is temporarily unavailable' });
}

export const footballGridMatchmakingService = {
  async reconcileStalePairings(io: QuizballServer): Promise<void> {
    await withMatchmakingLock(async () => {
      const pairings = await footballGridRepo.listStaleClaimedPairings();
      for (const pairing of pairings) {
        const searchA = parseSearchSnapshot(pairing.searchASnapshot);
        const searchB = parseSearchSnapshot(pairing.searchBSnapshot);
        const humanSearches = [searchA, pairing.opponentType === 'human' ? searchB : null]
          .filter((search): search is QueuedGridSearch => search !== null);
        const userIds = humanSearches.map((search) => search.userId);
        if (!searchA || (pairing.opponentType === 'human' && !searchB)) {
          const failed = await footballGridRepo.markPairingFailed(pairing.pairingToken, 'missing_recovery_snapshot');
          appMetrics.footballGridPairingRecovery.add(1, { outcome: failed ? 'missing_snapshot' : 'claim_already_resolved' });
          await releasePairingUsers([pairing.userAId, pairing.userBId], pairing.pairingToken).catch(() => {});
          continue;
        }
        const recovered = await userSessionGuardService.withUserSessionLocks(userIds, async () => {
          const failed = await footballGridRepo.markPairingFailed(
            pairing.pairingToken,
            'recovered_after_interrupted_pairing',
          );
          // Creation may have committed after the stale list snapshot. A
          // matched/failed claim must never have its users restored to queue.
          if (!failed) return false;
          if (pairing.opponentType === 'bot') {
            await reservationService.abortLobby(searchA.searchId, 'match_found_cancel').catch((error) => {
              logger.warn({ error, searchId: searchA.searchId }, 'Football Grid stale bot reservation cleanup failed');
            });
          }
          let restoredCount = 0;
          for (const search of humanSearches) {
            const restored = await restoreSearchOrIdle(io, search);
            if (restored) restoredCount += 1;
          }
          appMetrics.footballGridPairingRecovery.add(1, {
            outcome: restoredCount === humanSearches.length ? 'requeued' : restoredCount === 0 ? 'idle' : 'partial_requeue',
          });
          return true;
        }, { waitMs: 1_200 });
        if (recovered === null) continue;
        if (!recovered) {
          await releasePairingUsers([pairing.userAId, pairing.userBId], pairing.pairingToken).catch(() => {});
          continue;
        }
        await releasePairingUsers([pairing.userAId, pairing.userBId], pairing.pairingToken).catch(() => {});
      }
    });
  },

  startRecovery(io: QuizballServer): void {
    if (pairingRecoveryTimer) return;
    const run = async () => {
      if (pairingRecoveryRunning) return;
      pairingRecoveryRunning = true;
      try {
        await this.reconcileStalePairings(io);
      } finally {
        pairingRecoveryRunning = false;
      }
    };
    pairingRecoveryTimer = setInterval(() => void run().catch((error) => {
      logger.warn({ error }, 'Football Grid pairing recovery failed');
    }), PAIRING_RECOVERY_INTERVAL_MS);
    pairingRecoveryTimer.unref?.();
    void run().catch((error) => logger.warn({ error }, 'Football Grid initial pairing recovery failed'));
  },

  startSweep(io: QuizballServer): void {
    if (matchmakingSweepTimer || config.FOOTBALL_GRID_MM_SWEEP_MS === 0) return;
    const run = async () => {
      if (matchmakingSweepRunning) return;
      matchmakingSweepRunning = true;
      try {
        // A busy distributed lock means another replica is already draining.
        // That is the expected steady-state path and is intentionally silent.
        await runHumanPairSweep(io);
      } finally {
        matchmakingSweepRunning = false;
      }
    };
    matchmakingSweepTimer = setInterval(() => void run().catch((error) => {
      logger.warn({ error }, 'Football Grid matchmaking sweep failed');
    }), config.FOOTBALL_GRID_MM_SWEEP_MS);
    matchmakingSweepTimer.unref?.();
    void run().catch((error) => logger.warn({ error }, 'Football Grid initial matchmaking sweep failed'));
  },

  stopRecovery(): void {
    if (pairingRecoveryTimer) clearInterval(pairingRecoveryTimer);
    pairingRecoveryTimer = null;
  },

  stopSweep(): void {
    if (matchmakingSweepTimer) clearInterval(matchmakingSweepTimer);
    matchmakingSweepTimer = null;
    matchmakingSweepRunning = false;
  },

  /**
   * Guest "Play now" from the public Tic Tac Toe page: the real bot fallback,
   * started immediately and without the queue. Guests never earn rewards
   * (settlement rule) and see the bot under an anonymous guest-style name
   * (football-grid-realtime emitMatchFound).
   */
  async handlePracticeBotStart(io: QuizballServer, socket: QuizballSocket, input: { locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar'; theme: FootballGridTheme; resume?: boolean; searchId?: string }): Promise<void> {
    const user = socket.data.user;
    if (!isGuestUser(user)) {
      socket.emit('grid:error', { code: 'GRID_PRACTICE_GUEST_ONLY', message: 'Members play Football Tic Tac Toe through matchmaking' });
      return;
    }
    const userId = user.id;
    if (
      !config.GUEST_BOT_MATCHES_ENABLED
      || !config.FOOTBALL_GRID_QUEUE_ENABLED
      || !config.FOOTBALL_GRID_CONTENT_ENABLED
      || !config.FOOTBALL_GRID_BOTS_ENABLED
    ) {
      socket.emit('grid:error', { code: 'GRID_UNAVAILABLE', message: 'Football Tic Tac Toe is temporarily unavailable' });
      return;
    }
    // Before the claim below, which would stop the search started since.
    if (await resumesCancelledSearch(input)) {
      socket.emit('grid:search_state', { state: 'idle', searchId: input.searchId! });
      return;
    }
    // Claim the start before any async step: a newer start (second tab,
    // reconnect retry) supersedes this one at every await below.
    const key = `grid:${userId}`;
    const token = beginPracticeStart(key);
    const current = () => isPracticeStartCurrent(key, token);
    const searchId = randomUUID();
    // The cancel may have reached another server, which cannot see this wait.
    const stoppedByCancel = await watchCancels('grid', userId, input);
    const cancelledElsewhere = async () => await isSearchCancelled(searchId).catch(() => false) || await stoppedByCancel().catch(() => false);
    /** That cancel may have named the id this search was resumed from, which its page no longer shows. */
    const endedElsewhere = async () => {
      if (!await cancelledElsewhere()) return false;
      if (current()) emitSearchState(io, userId, { state: 'idle', searchId });
      return true;
    };
    try {
      if (await resumeActiveMatchOnStart(io, userId, input.resume)) return;
      if (!config.GUEST_LOBBIES_PROVISIONING_ENABLED || !config.GUEST_LOBBIES_RECONNECT_ENABLED) {
        socket.emit('grid:error', { code: 'GRID_UNAVAILABLE', message: 'New practice games are temporarily unavailable' });
        return;
      }
      if (!current()) return;
      // Per-IP throttle at entry (abuse); the per-guest seated budget is charged
      // only once the wait is over, so cancelled starts do not burn it.
      if (!await allowGuestOperation(`ip:${socketIpBucket(socket)}`, 'bot_match_ip')) {
        socket.emit('grid:error', { code: 'GRID_RATE_LIMITED', message: 'Too many matches started. Please try again later.' });
        return;
      }
      if (!current()) return;
      // The guest "searches" for a random while before the bot turns up; the
      // client shows the ordinary search screen with this fallback time.
      const queuedAt = Date.now();
      const delayMs = practiceStartDelayMs();
      await rememberResumedSearch(input, searchId).catch(() => {});
      await announcePracticeStart('grid', userId, searchId, delayMs);
      if (!current()) return;
      const search: QueuedGridSearch = {
        searchId,
        userId,
        displayName: user.nickname ?? 'Player',
        locale: input.locale,
        theme: input.theme,
        queuedAt,
        fallbackAt: queuedAt + delayMs,
        practice: true,
      };
      const busyWith = (snapshot: Awaited<ReturnType<typeof userSessionGuardService.resolveState>>) => {
        refuseSearch(socket, { ok: false, snapshot, reason: 'ACTIVE_MATCH' }, 'grid:practice_bot_start');
      };
      attachPracticeSearchId(key, token, search.searchId);
      emitSearchState(io, userId, {
        state: 'searching', searchId: search.searchId,
        queuedAt: new Date(search.queuedAt).toISOString(),
        fallbackAt: new Date(search.fallbackAt).toISOString(),
      });
      const proceed = await waitForPracticeStart(key, token, delayMs);
      // Cancelled or superseded: nothing to pair.
      if (!proceed || await endedElsewhere()) return;
      if (!socket.connected) {
        await endOrphanedPractice(io, userId, search.searchId);
        return;
      }
      // Anything the guest started meanwhile (a friend room in another tab, a
      // match) wins over this delayed start — never clean it up to make room.
      const session = await userSessionGuardService.resolveState(userId);
      if (!current()) return;
      if (session.activeMatchId || session.openLobbyIds.length > 0 || session.queueSearchId !== null) {
        if (!(session.activeMatchId && await deliverMatchMadeMeanwhile(io, userId))) {
          emitSearchState(io, userId, { state: 'idle', searchId: search.searchId });
          busyWith(session);
        }
        return;
      }
      if (!await allowGuestOperation(`user:${userId}`, 'bot_match')) {
        emitSearchState(io, userId, { state: 'idle', searchId: search.searchId });
        socket.emit('grid:error', { code: 'GRID_RATE_LIMITED', message: 'Too many matches started. Please try again later.' });
        return;
      }
      if (!current()) return;
      let cancelled = false;
      const admitted = await userSessionGuardService.withUserSessionLock(userId, async () => {
        cancelled = await cancelledElsewhere();
        if (cancelled || !current()) return null;
        // Re-read under the lock: prepareForQueueJoin cleans up open lobbies,
        // and a room the guest joined since the wait began must survive.
        const locked = await userSessionGuardService.resolveState(userId);
        if (locked.activeMatchId || locked.openLobbyIds.length > 0 || locked.queueSearchId !== null) {
          return { ok: false, snapshot: locked, reason: 'ACTIVE_MATCH' } satisfies QueueAdmission;
        }
        return userSessionGuardService.prepareForQueueJoin(io, userId, 'grid');
      }, { waitMs: 1_200 });
      if (cancelled || !current()) {
        emitSearchState(io, userId, { state: 'idle', searchId: search.searchId });
        return;
      }
      if (!socket.connected) {
        await endOrphanedPractice(io, userId, search.searchId);
        return;
      }
      if (!admitted?.ok) {
        // Its own match, made by a start that got there first (another tab), is no refusal.
        if (admitted?.snapshot.activeMatchId && await deliverMatchMadeMeanwhile(io, userId)) return;
        emitSearchState(io, userId, { state: 'idle', searchId: search.searchId });
        if (admitted) refuseSearch(socket, admitted, 'grid:practice_bot_start');
        else socket.emit('grid:error', { code: 'GRID_QUEUE_UNAVAILABLE', message: 'Matchmaking is temporarily unavailable' });
        return;
      }
      // Outside the per-user lock: startBotPair takes it itself.
      const paired = await startBotPair(io, search, {
        requireQueued: false,
        stillWanted: async () => !await cancelledElsewhere() && current() && socket.connected && config.GUEST_LOBBIES_PROVISIONING_ENABLED && config.GUEST_LOBBIES_RECONNECT_ENABLED,
        claimSeating: () => socket.connected && config.GUEST_LOBBIES_PROVISIONING_ENABLED && config.GUEST_LOBBIES_RECONNECT_ENABLED && claimPracticeSeating(key, token),
      });
      if (!paired) {
        // Cancelled while seating: the guest already got its idle state.
        if (!current() || await endedElsewhere()) return;
        // A concurrent start (second tab, repeated event) may have won the lock
        // and created the match: re-deliver it instead of reporting a failure.
        if (await deliverMatchMadeMeanwhile(io, userId)) return;
        if (!socket.connected) {
          await endOrphanedPractice(io, userId, search.searchId);
          return;
        }
        emitSearchState(io, userId, { state: 'idle', searchId: search.searchId });
        await userSessionGuardService.emitState(io, userId).catch(() => {});
        socket.emit('grid:error', { code: 'GRID_BOT_UNAVAILABLE', message: 'No opponent is available right now. Please try again.' });
        return;
      }
      await deliverBotPair(io, paired);
    } finally {
      finishPracticeStart(key, token);
      await withdrawPracticeStart('grid', userId, searchId);
    }
  },

  async handleSearchStart(io: QuizballServer, socket: QuizballSocket, input: { locale: 'en' | 'ka' | 'es' | 'tr' | 'ru' | 'pt' | 'de' | 'fr' | 'el' | 'it' | 'id' | 'ar'; theme: FootballGridTheme; resume?: boolean; searchId?: string }): Promise<void> {
    assertCapability(socket.data.user, 'queueEntry');
    const userId = socket.data.user.id;
    appMetrics.footballGridQueueJoins.add(1);
    if (!config.FOOTBALL_GRID_QUEUE_ENABLED || !config.FOOTBALL_GRID_CONTENT_ENABLED) {
      socket.emit('grid:error', { code: 'GRID_UNAVAILABLE', message: 'Football Tic Tac Toe is temporarily unavailable' });
      return;
    }
    const redis = getRedisClient();
    if (!redis?.isOpen) {
      socket.emit('grid:error', { code: 'GRID_QUEUE_UNAVAILABLE', message: 'Matchmaking is temporarily unavailable' });
      return;
    }
    const stoppedByCancel = await watchCancels('grid', userId, input);
    if (await resumeActiveMatchOnStart(io, userId, input.resume)) return;
    if (!input.resume && await karmaRealtimeService.refuseSearch(socket)) {
      emitSearchState(io, userId, { state: 'idle', searchId: input.searchId ?? null });
      return;
    }
    // Queue admission is per-user and does not need the global pairing lock.
    // Keeping it behind the global lock made a burst behave like a try-lock:
    // every caller except the current match creator was rejected instead of
    // being durably queued.
    let refused: QueueAdmission | null = null;
    let cancelled = false;
    const transitioned = await userSessionGuardService.withUserSessionLock(userId, async () => {
        // Under the lock, as the cancel is: one that comes later finds the search.
        // One whose cancel found the queue busy is still in it: it leaves here, whoever asks.
        const queuedId = await redis.hGet(USER_MAP_KEY, userId);
        const calledOff = queuedId && await isSearchCancelled(queuedId) ? queuedId : null;
        if (calledOff) {
          const queued = await readSearch(calledOff);
          if (queued) await removeSearch(queued);
          emitSearchState(io, userId, { state: 'idle', searchId: calledOff });
        }
        cancelled = Boolean(calledOff && input.resume) || await stoppedByCancel();
        if (cancelled) return false;
        const prepared = await userSessionGuardService.prepareForQueueJoin(io, userId, 'grid', { preserveWaitingLobbies: input.resume === true });
        if (!prepared.ok) {
          // No match to lead into: the page hears that its search ended, as every tab did when the room was joined.
          const inRoom = input.resume && prepared.snapshot.waitingLobbyId && !prepared.snapshot.activeMatchId && !prepared.matchStarting;
          refused = inRoom ? { ...prepared, reason: 'QUEUE_UNAVAILABLE' } : prepared;
          return false;
        }
        const existingId = await redis.hGet(USER_MAP_KEY, userId);
        if (existingId) {
          const existing = await readSearch(existingId);
          // A queued search for a DIFFERENT pack must not be resumed: the user
          // picked a new pack in the modal and would silently be served the old
          // one. Drop it and fall through to a fresh search. (A page that only resumes picked nothing: it follows.)
          if (existing && existing.theme !== input.theme && !input.resume) {
            await rememberCancelledSearch(existing.searchId).catch(() => {});
            await removeSearch(existing);
          } else if (existing && !isSearchExpired(existing)) {
            emitSearchState(io, userId, {
              state: 'searching', searchId: existing.searchId,
              queuedAt: new Date(existing.queuedAt).toISOString(),
              fallbackAt: new Date(existing.fallbackAt).toISOString(),
            });
            await scheduleFallback(existing);
            return true;
          }
          if (existing) await removeSearch(existing);
          else await redis.hDel(USER_MAP_KEY, userId);
        }
        // A page that resumes (a reload, the Back button) with nothing to follow would start a new search.
        if (input.resume && await karmaRealtimeService.refuseSearch(socket)) {
          cancelled = true;
          return false;
        }
        const now = Date.now();
        const search: QueuedGridSearch = {
          searchId: randomUUID(),
          userId,
          displayName: socket.data.user.nickname ?? 'Player',
          locale: input.locale,
          theme: input.theme,
          queuedAt: now,
          fallbackAt: Math.min(
            now + MAX_SEARCH_AGE_MS,
            now + harnessDelayMs(config.FOOTBALL_GRID_BOT_FALLBACK_MS, 1_000),
          ),
        };
        await rememberResumedSearch(input, search.searchId).catch(() => {});
        await writeSearch(search);
        // One that came since the look above (its cancel waits for no lock of ours).
        cancelled = await stoppedByCancel();
        if (cancelled) {
          await removeSearch(search);
          return false;
        }
        await scheduleFallback(search);
        trackFootballGridQueueJoined({
          userId,
          searchId: search.searchId,
          locale: search.locale,
          queuedAt: new Date(search.queuedAt),
        });
        emitSearchState(io, userId, {
          state: 'searching', searchId: search.searchId,
          queuedAt: new Date(search.queuedAt).toISOString(),
          fallbackAt: new Date(search.fallbackAt).toISOString(),
        });
        return true;
    }, { waitMs: 1_200 });
    if (transitioned === null) {
      socket.emit('grid:error', { code: 'GRID_SEARCH_BUSY', message: 'Tic Tac Toe search is already changing. Please retry.' });
      return;
    }
    if (cancelled) {
      socket.emit('grid:search_state', { state: 'idle', searchId: input.searchId ?? null });
      return;
    }
    if (refused) {
      // Paired while this start waited for the lock: that match is what the player is looking for.
      if ((refused as QueueAdmission).snapshot.activeMatchId && await deliverMatchMadeMeanwhile(io, userId)) return;
      refuseSearch(socket, refused, 'grid:search_start');
      return;
    }
    // A busy drainer is not an admission failure: this search is already in
    // Redis and its durable fallback timer will retry pairing.
    await runHumanPairSweep(io);
  },

  async handleSearchCancel(io: QuizballServer, socket: QuizballSocket, expectedSearchId: string): Promise<void> {
    const userId = socket.data.user.id;
    // A guest practice search waiting for its bot is process-local, not queued.
    // Only a cancel for THAT search counts; a stale id, or a start already
    // writing its seating, is ignored (the match_found that follows wins).
    await countCancel('grid', userId, true).catch(() => {});
    await rememberCancelledSearch(expectedSearchId).catch(() => {});
    const practiceCancel = cancelPracticeStart(`grid:${userId}`, expectedSearchId);
    if (practiceCancel === 'cancelled') {
      emitSearchState(io, userId, { state: 'idle', searchId: expectedSearchId });
      await userSessionGuardService.emitState(io, userId).catch(() => {});
      return;
    }
    if (practiceCancel !== 'none') return;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    let maybePaired = false;
    const locked = await withMatchmakingLock(async () => {
      const transitioned = await userSessionGuardService.withUserSessionLock(userId, async () => {
        const searchId = await redis.hGet(USER_MAP_KEY, userId);
        maybePaired = !searchId;
        if (searchId && searchId !== expectedSearchId && !await isSameSearch(searchId, expectedSearchId).catch(() => false)) {
          const current = await readSearch(searchId);
          if (current) {
            emitSearchState(io, userId, {
              state: 'searching',
              searchId: current.searchId,
              queuedAt: new Date(current.queuedAt).toISOString(),
              fallbackAt: new Date(current.fallbackAt).toISOString(),
            });
          }
          return true;
        }
        const search = searchId ? await readSearch(searchId) : null;
        if (search) {
          await removeSearch(search);
          trackFootballGridQueueLeft({
            userId,
            searchId: search.searchId,
            reason: 'cancelled',
            queuedAt: new Date(search.queuedAt),
          });
        }
        if (searchId && searchId !== expectedSearchId) emitSearchState(io, userId, { state: 'idle', searchId });
        emitSearchState(io, userId, { state: 'idle', searchId: expectedSearchId });
        await userSessionGuardService.emitState(io, userId);
        return true;
      }, { waitMs: 1_200 });
      if (transitioned === null) {
        maybePaired = true;
        socket.emit('grid:error', { code: 'GRID_SEARCH_BUSY', message: 'Tic Tac Toe search is already changing. Please retry.' });
      }
    });
    if (locked === null) {
      maybePaired = true;
      socket.emit('grid:error', { code: 'GRID_SEARCH_BUSY', message: 'Matchmaking is busy. Please retry.' });
    }
    // The search may just have been paired: its match is called off now, not left to time out on the other player.
    if (maybePaired) await footballGridRealtimeService.callOffCancelledSearch(io, userId, expectedSearchId);
  },

  async handleFallbackTimer(io: QuizballServer, searchId: string, userId?: string): Promise<void> {
    // Give the periodic human drainer first refusal. It releases the global
    // lock and delivers after every batch, so a fallback cannot sit behind a
    // long undelivered handoff backlog.
    const drained = await runHumanPairSweep(io);
    if (!drained) {
      const retryUserId = userId ?? (await readSearch(searchId))?.userId;
      if (!retryUserId) return;
      await scheduleRealtimeTimer(
        FALLBACK_TIMER_KIND,
        searchId,
        new Date(Date.now() + 250),
        { kind: FALLBACK_TIMER_KIND, searchId, userId: retryUserId },
      );
      return;
    }
    let botPair: BotPairStart | null = null;
    const locked = await withMatchmakingLock(async () => {
      const search = await readSearch(searchId);
      if (!search) {
        if (userId) {
          const redis = getRedisClient();
          if (redis?.isOpen && await redis.hGet(USER_MAP_KEY, userId) === searchId) {
            await redis.multi().zRem(QUEUE_KEY, searchId).hDel(USER_MAP_KEY, userId).exec();
            emitSearchState(io, userId, { state: 'idle', searchId });
            await userSessionGuardService.emitState(io, userId);
          }
        }
        return;
      }
      if (isSearchExpired(search)) {
        await expireSearch(io, search);
        return;
      }
      const remaining = await readSearch(searchId);
      if (!remaining) return;
      if (isSearchExpired(remaining)) {
        await expireSearch(io, remaining);
        return;
      }
      // Never substitute a bot while another human pair can still be formed.
      // A later periodic pass will drain those searches in a fresh batch.
      // Only SAME-THEME searches can pair (tryStartHumanPairBatchLocked
      // anchors on theme), so the deferral must count same-theme only — a
      // theme-blind count let two players on different packs starve each
      // other's bot fallback until their searches expired.
      if ((await listSearches(io)).filter((search) => search.theme === remaining.theme).length >= 2) {
        const rearmed = { ...remaining, fallbackAt: nextFallbackAt(remaining) };
        await writeSearch(rearmed);
        await scheduleFallback(rearmed);
        return;
      }
      botPair = await startBotPair(io, remaining);
      if (!botPair && await readSearch(searchId)) {
        if (isSearchExpired(remaining)) {
          await expireSearch(io, remaining);
          return;
        }
        const rearmed = { ...remaining, fallbackAt: nextFallbackAt(remaining) };
        await writeSearch(rearmed);
        await scheduleFallback(rearmed);
      }
    });
    if (locked !== null) {
      if (botPair) await deliverBotPair(io, botPair);
    }
    if (locked === null) {
      // The durable timer has fired and is now consumed. Re-arm a short retry
      // without rewriting queue state; if the search was paired meanwhile the
      // next callback simply observes that it is gone.
      const retryUserId = userId ?? (await readSearch(searchId))?.userId;
      if (!retryUserId) return;
      await scheduleRealtimeTimer(
        FALLBACK_TIMER_KIND,
        searchId,
        new Date(Date.now() + 250),
        { kind: FALLBACK_TIMER_KIND, searchId, userId: retryUserId },
      );
    }
  },

  async handleSocketDisconnect(io: QuizballServer, socket: QuizballSocket): Promise<void> {
    if (socket.data.lobbyId) return;
    // A stale gridMatchId (cancelled/gone match, possibly bound on another
    // replica we cannot mutate) must not skip search cleanup. Trust the
    // database, not the binding.
    if (socket.data.gridMatchId) {
      const bound = await footballGridRepo.loadState(socket.data.gridMatchId).catch(() => null);
      if (bound && bound.phase !== 'terminal') return;
    }
    const userId = socket.data.user.id;
    const others = await io.in(`user:${userId}`).fetchSockets().catch(() => []);
    if (others.some((candidate) => candidate.id !== socket.id)) return;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    await withMatchmakingLock(async () => {
      await userSessionGuardService.withUserSessionLock(userId, async () => {
        const searchId = await redis.hGet(USER_MAP_KEY, userId);
        const search = searchId ? await readSearch(searchId) : null;
        if (search) await removeSearch(search);
        if (searchId) emitSearchState(io, userId, { state: 'idle', searchId });
      }, { waitMs: 1_200 });
    });
  },
};
