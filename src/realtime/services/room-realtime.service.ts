import { draftFree } from '../../modules/draft/draft-play.service.js';
import { karmaService } from '../../modules/karma/karma.service.js';
import { recoverZoneMatchBots, wakeZoneMatchBot } from '../../modules/room/games/zone-match/zone-match.bot.js';
import { declaresMatch, toCapable } from '../client-games.js';
import { gameplayDbTaskLimiter, SocketDbTaskOverloadedError } from '../socket-db-task-limiter.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { settledIn } from '../../core/sweep-interval.js';
import { anyRoomGameEnabled } from '../../modules/room/room.config.js';
import { rankSettleService } from '../../modules/rank/rank.settle.js';
import { onlineQueueRepo } from '../../modules/online/online-queue.repo.js';
import { afterPartnerSettle } from '../../modules/partners/games/kit.js';
import { roomService, type RoomEffects } from '../../modules/room/room.service.js';
import { waitingAnswers } from '../../modules/room/room.waiting-answers.js';
import type { PresenceFence } from '../../modules/room/room.repo.js';
import { asRoomLocale, RoomError, type RoomGameId, type RoomLocale } from '../../modules/room/room.types.js';
import { wordgameReportsService } from '../../modules/wordgame-reports/wordgame-reports.service.js';
import { roomSignalsService } from './room-signals.service.js';
import { travelMs } from '../socket-travel.js';
import { emitLobbyState } from '../lobby-utils.js';
import { scheduleRealtimeTimer, type RealtimeTimerPayload } from '../realtime-timer-scheduler.js';
import { getRedisClient } from '../redis.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { RoomStatePayload } from '../socket.types.js';
import { KeyedTaskCoalescer } from '../keyed-task-coalescer.js';

// Broadcast reads use two workflows, leaving the DB budget for committed
// commands. Coalesce by match instead of reading identical data six times.
const stateDeliveries = new KeyedTaskCoalescer(2, 512, 5_000);

const RECOVERY_MS = 1_000;
/** A socket gone for less than this (a reload, a blip) never marks a seat away. */
const DISCONNECT_DEBOUNCE_MS = 2_000;
const pendingAbsence = new Map<string, NodeJS.Timeout>();
const LAST_DISCONNECT_TTL_SEC = 60;
const MAX_STALE_RECHECKS = 3;
/** A failed presence probe (Redis adapter, database) is tried again this often, this many times. */
const PROBE_RETRY_MS = 1_000;
const MAX_PROBE_RETRIES = 5;
/** Seats the database still calls connected are compared with the live sockets this often (lost timers, restarts). */
const PRESENCE_SWEEP_MS = 10_000;
const TIMER_ARM_TIMEOUT_MS = 1_500;
const MAINTENANCE_MS = 60_000;
const PURGE_EVERY_MS = 60 * 60 * 1000;

/**
 * Per user, bumped before anything about their room matches is delivered (a start, any committed change, the end). A
 * connect/pointer lookup that saw it move reads again, so it never sends a pointer older than what was delivered.
 * This process only: another replica's change is caught by the client's own pointer request on the room screen.
 */
const userRev = new Map<string, { rev: number; at: number }>();
// One counter for everyone: a user's next revision is always a number never handed out before, so an entry can be
// forgotten (see pruneMemory) without a later bump ever repeating the value a read in flight started from.
let revSeq = 0;
const bumpUsers = (userIds: readonly string[]) => { const at = Date.now(); for (const id of userIds) userRev.set(id, { rev: ++revSeq, at }); };
const revisionOf = (userId: string): number => userRev.get(userId)?.rev ?? 0;
const REV_TTL_MS = 10 * 60_000;
/** Bumped by every prune: a pointer read that spans one reads again (a pruned entry reads as 0, like "never changed"). */
let pruneEpoch = 0;

const localLastDisconnect = new Map<string, number>();
async function markDisconnect(userId: string): Promise<void> {
  const now = Date.now();
  localLastDisconnect.set(userId, now);
  const redis = getRedisClient();
  if (redis?.isOpen) await redis.set(`room:lastdc:${userId}`, String(now), { EX: LAST_DISCONNECT_TTL_SEC }).catch(() => {});
}
/** Drops revisions and local disconnect stamps nothing can still need (run on the maintenance tick). */
function pruneMemory(nowMs = Date.now()): void {
  pruneEpoch += 1;
  for (const [id, entry] of userRev) if (nowMs - entry.at > REV_TTL_MS) userRev.delete(id);
  for (const [id, at] of localLastDisconnect) if (nowMs - at > LAST_DISCONNECT_TTL_SEC * 1_000) localLastDisconnect.delete(id);
}

async function lastDisconnect(userId: string): Promise<number> {
  const redis = getRedisClient();
  const shared = redis?.isOpen ? Number(await redis.get(`room:lastdc:${userId}`).catch(() => null)) : 0;
  return Math.max(shared || 0, localLastDisconnect.get(userId) ?? 0);
}

/**
 * Same debounce as duels: away only when no socket is left on any replica, fenced by the presence generation. A probe
 * or database failure is retried (a lost check would leave a gone player "connected" for the rest of the match); the
 * presence sweep also catches checks lost to a restart.
 */
function scheduleAbsenceCheck(io: QuizballServer, userId: string, fence: PresenceFence, delayMs: number, recheck: number, retry = 0): void {
  clearTimeout(pendingAbsence.get(userId));
  const again = () => { if (retry < MAX_PROBE_RETRIES) scheduleAbsenceCheck(io, userId, fence, PROBE_RETRY_MS, recheck, retry + 1); };
  const timer = setTimeout(() => {
    pendingAbsence.delete(userId);
    void (async () => {
      const waitMs = (await lastDisconnect(userId)) + DISCONNECT_DEBOUNCE_MS - Date.now();
      if (waitMs > 50) return scheduleAbsenceCheck(io, userId, fence, waitMs, recheck, retry);
      const sockets = await io.in(`user:${userId}`).fetchSockets().catch(() => null);
      if (sockets === null) return again();
      // Only a tab that can draw the match keeps the seat present (an older tab of the same player cannot play it).
      const live = sockets.length > 0 ? (await roomService.livePointerFor(userId)).live : null;
      if (sockets.some((s) => declaresMatch(s.data, live))) return;
      const effects = await roomService.absent(userId, fence);
      if (effects) return deliver(io, effects);
      const current = await roomService.presenceGeneration(userId);
      if (current && current.matchId === fence.matchId && current.gen !== fence.gen && recheck < MAX_STALE_RECHECKS) {
        scheduleAbsenceCheck(io, userId, current, 500, recheck + 1);
      }
    })().catch((error) => {
      logger.warn({ error, userId }, 'Room absence handling failed; retrying');
      again();
    });
  }, delayMs);
  timer.unref?.();
  pendingAbsence.set(userId, timer);
}

/**
 * The sweep judges every connected seat in the database against the sockets this process's Redis adapter can see. A
 * local backend pointed at a shared database (staging's .env) is on another Redis, sees no player's socket, and marks
 * every connected seat away each sweep (staging, 2026-12-21: players forfeited while playing). Only a deployed replica,
 * or a local backend on a local database, sweeps.
 */
export function sweepsPresence(nodeEnv: string, databaseUrl: string | undefined): boolean {
  if (nodeEnv !== 'local') return true;
  try {
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(databaseUrl ?? '').hostname);
  } catch {
    return false;
  }
}

const PRESENCE_PAGE = 500;
let presenceCursor: { userId: string; matchId: string } | null = null;

/**
 * Seats marked connected whose player has no socket anywhere and no check pending get one (after a restart, a lost
 * timer). One page per sweep, continuing where the last one stopped, so above a page of seats every seat is still
 * checked within a few sweeps.
 */
async function sweepPresence(io: QuizballServer): Promise<void> {
  const page = await roomService.connectedLiveSeats(PRESENCE_PAGE, presenceCursor);
  const last = page.at(-1);
  presenceCursor = page.length === PRESENCE_PAGE && last ? { userId: last.user_id, matchId: last.match_id } : null;
  for (const seat of page) {
    if (pendingAbsence.has(seat.user_id)) continue;
    const sockets = await io.in(`user:${seat.user_id}`).fetchSockets().catch(() => null);
    if (sockets === null || sockets.some((s) => declaresMatch(s.data, seat))) continue;
    await markDisconnect(seat.user_id);
    scheduleAbsenceCheck(io, seat.user_id, { matchId: seat.match_id, gen: seat.presence_gen }, DISCONNECT_DEBOUNCE_MS, 0);
  }
}

/** Zone match bot seats left without a driver (a restart), and completed matches whose category counts weren't written. */
async function recoverBotsAndStats(io: QuizballServer): Promise<void> {
  const bots = await recoverZoneMatchBots(io).catch((error) => { logger.warn({ error }, 'Zone bot recovery failed'); return 0; });
  if (bots > 0) logger.info({ bots }, 'Zone bot drivers recovered');
  const stats = await roomService.retryCategoryStats().catch((error) => { logger.warn({ error }, 'Category stats retry failed'); return 0; });
  await roomService.retryBadgeFacts().catch((error) => { logger.warn({ error }, 'Badge facts retry failed'); return 0; });
  if (stats > 0) logger.info({ matches: stats }, 'Category stats retried');
  const tables = await roomService.retryTablePayouts().catch((error) => { logger.warn({ error }, 'Online table payout sweep failed'); return 0; });
  if (tables > 0) logger.info({ tables }, 'Online table payouts retried');
}

let recoveryTimer: NodeJS.Timeout | null = null;
let maintenanceTimer: NodeJS.Timeout | null = null;
let presenceTimer: NodeJS.Timeout | null = null;
let presenceRunning = false;
let recoveryRunning = false;
let liveRoomsMayExist = true;
const roomsMayBeLive = (): boolean => anyRoomGameEnabled() || liveRoomsMayExist;

async function emitSnapshot(io: QuizballServer, matchId: string, userId: string, locale?: RoomLocale): Promise<void> {
  const snapshot = await roomService.snapshot(matchId, userId, locale);
  if (snapshot) toCapable(io, `user:${userId}`, snapshot.game, snapshot.engineVersion).emit('room:state', snapshot as unknown as RoomStatePayload);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Broadcasts the new state and arms the next deadline, neither waiting for the other: what one player did reaches the
 * other's screen first. `detach`: return once the timer is armed and broadcast in the background, for callers on the
 * shared timer workers (a slow snapshot read must not hold up other games' timers).
 */
async function deliver(io: QuizballServer, effects: RoomEffects | null, { detach = false }: { detach?: boolean } = {}): Promise<void> {
  if (!effects) return;
  bumpUsers(effects.userIds);
  roomSignalsService.remember(effects.matchId, effects.userIds);
  // Nobody to tell: a delivery to no one would take the place of this match's one still waiting its turn.
  const broadcast = effects.userIds.length > 0 ? broadcastState(io, effects) : null;
  if (effects.timer) {
    await withTimeout(scheduleRealtimeTimer('room_phase', effects.matchId, effects.timer.dueAt, {
      kind: 'room_phase', matchId: effects.matchId, phaseToken: effects.timer.token,
    }), TIMER_ARM_TIMEOUT_MS).catch((error) => logger.warn({ error, matchId: effects.matchId }, 'Room timer arm failed; the recovery poll covers it'));
  }
  if (!broadcast) return;
  // A rated table that just ended is settled now (nothing to do for any other match; the reconciler is the safety net).
  if (effects.finished && effects.partner) afterPartnerSettle();
  else if (effects.finished) void rankSettleService.settle('room', effects.matchId);
  if (!detach) await broadcast;
}

async function broadcastState(io: QuizballServer, effects: RoomEffects): Promise<void> {
  await stateDeliveries.run(effects.matchId, async () => {
    const snapshots = await roomService.snapshots(effects.matchId, effects.userIds);
    for (const [userId, snapshot] of snapshots) {
      toCapable(io, `user:${userId}`, snapshot.game, snapshot.engineVersion).emit('room:state', snapshot as unknown as RoomStatePayload);
    }
  }).catch((error) => {
    logger.warn({ error, matchId: effects.matchId }, 'Room state delivery failed; the client resyncs');
  });
  if (effects.finished && effects.lobbyId) {
    await emitLobbyState(io, effects.lobbyId).catch((error) => logger.warn({ error, lobbyId: effects.lobbyId }, 'Room lobby state delivery failed'));
  }
}

/**
 * Reads the user's live seat (or the match they sit out) and sends room:active + room:sitting_out. A delivery to the
 * user during the read (userRev moved) makes it read again; still moving after three reads, it tries again shortly
 * instead of sending an answer it knows is stale (undefined = not sent).
 */
type LiveRoomMatch = Awaited<ReturnType<typeof roomService.liveMatchFor>>;
/** `then` runs after the answer was sent, also when a deferred retry is the one that sends it. */
async function emitPointer(socket: QuizballSocket, attempt = 0, then?: (live: LiveRoomMatch) => Promise<void>): Promise<LiveRoomMatch | undefined> {
  const userId = socket.data.user.id;
  for (let i = 0; i < 3; i += 1) {
    const rev = revisionOf(userId);
    const epoch = pruneEpoch;
    const { asOf, live } = await roomService.livePointerFor(userId);
    const out = live ? null : await roomService.sittingOutFor(userId);
    if (revisionOf(userId) !== rev || pruneEpoch !== epoch) continue;
    socket.data.roomChecked = true;
    socket.data.roomMatchId = live?.id;
    // A tab that cannot draw the live match's game is told there is none (the user's newer tabs get it).
    const drawable = live && declaresMatch(socket.data, live) ? live : null;
    socket.emit('room:active', drawable ? { matchId: drawable.id, game: drawable.game, lobbyId: drawable.lobby_id } : null, { asOf });
    const outDrawable = out?.lobby_id && declaresMatch(socket.data, out) ? out : null;
    socket.emit('room:sitting_out', outDrawable ? { matchId: outDrawable.id, lobbyId: outDrawable.lobby_id!, reason: outDrawable.left ? 'left' : 'out' } : null, { asOf });
    if (then) await then(live);
    return live;
  }
  if (attempt < 3) setTimeout(() => { if (socket.connected) void emitPointer(socket, attempt + 1, then).catch(() => {}); }, 300).unref?.();
  return undefined;
}

/** Binds the socket to a match it holds a live seat in (disconnect bookkeeping, the connect-time fence). */
function bindIfLive(socket: QuizballSocket, snapshot: { matchId: string; status: string; me: { active: boolean } }): void {
  if (snapshot.me.active && (snapshot.status === 'ready' || snapshot.status === 'active')) socket.data.roomMatchId = snapshot.matchId;
}

function emitError(socket: QuizballSocket, error: unknown, matchId?: string): void {
  if (error instanceof RoomError) {
    socket.emit('room:error', { code: error.code, message: error.code, ...(matchId ? { matchId } : {}) });
    return;
  }
  // A busy gameplay limiter is load, not a fault: warn without a stack per rejected command.
  if (error instanceof SocketDbTaskOverloadedError) {
    logger.warn({ reason: error.reason, matchId, userId: socket.data.user.id }, 'Room command rejected: gameplay DB busy');
  } else {
    // Error objects serialize to {} in the JSON logger: keep the message and stack.
    const detail = error instanceof Error ? { message: error.message, stack: error.stack } : { message: String(error) };
    logger.error({ error: detail, matchId, userId: socket.data.user.id }, 'Room handler failed');
  }
  socket.emit('room:error', { code: 'room_unavailable', message: 'room_unavailable', ...(matchId ? { matchId } : {}) });
}

export const roomRealtimeService = {
  deliver,
  emitError,
  /** A committed change about these users' room matches, before anything about it is broadcast (a lobby start). */
  markChanged: bumpUsers,
  revisionOf,
  pruneMemory,
  memoryStats: () => ({ revisions: userRev.size, disconnects: localLastDisconnect.size }),

  async announce(io: QuizballServer, effects: RoomEffects, game: RoomGameId, engineVersion?: number): Promise<void> {
    bumpUsers(effects.userIds);
    for (const userId of effects.userIds) {
      toCapable(io, `user:${userId}`, game, engineVersion).emit('room:found', { matchId: effects.matchId, game, lobbyId: effects.lobbyId, startedAt: effects.startedAtMs });
    }
    await deliver(io, effects);
  },

  async handleReady(io: QuizballServer, socket: QuizballSocket, data: { matchId: string; locale?: string; games?: string[] }): Promise<void> {
    const effects = await gameplayDbTaskLimiter.run(() => roomService.ready(data.matchId, socket.data.user.id, asRoomLocale(data.locale) ?? 'es', data.games, { deferPostCommit: true }));
    await deliver(io, effects);
  },

  async handleCommand(io: QuizballServer, socket: QuizballSocket, data: { matchId: string; commandId: string; command: unknown }, receivedAt?: number): Promise<void> {
    // The slot covers the commit only: the broadcast below waits for its own budget without holding a gameplay slot.
    const type = (data.command as { type?: unknown } | null)?.type;
    const answers = type === 'answer' || type === 'guess';
    if (answers) waitingAnswers.add(data.matchId, data.commandId);
    // Judged by when it was tapped, not by how far away the player lives (the game decides what that changes).
    if (answers && receivedAt !== undefined) receivedAt -= travelMs(socket);
    const { result, effects, told } = await gameplayDbTaskLimiter.run(() => roomService.command(data.matchId, socket.data.user.id, data.commandId, data.command, receivedAt, { deferPostCommit: true }))
      .finally(() => { if (answers) waitingAnswers.done(data.matchId, data.commandId); });
    socket.emit('room:command_result', { matchId: data.matchId, commandId: data.commandId, ...result });
    if (answers && result.ok) roomSignalsService.taken(io, data.matchId, socket.data.user.id, data.command, told);
    if (type === 'skip' && result.ok) wakeZoneMatchBot(data.matchId);
    if (effects) await deliver(io, effects);
    else if (!result.ok) await emitSnapshot(io, data.matchId, socket.data.user.id);
  },

  async handleResync(io: QuizballServer, socket: QuizballSocket, data: { matchId: string; locale?: string; games?: string[] }): Promise<void> {
    const pointer = await roomService.livePointerFor(socket.data.user.id);
    if (pointer.live?.id === data.matchId && !declaresMatch(socket.data, pointer.live)) throw new RoomError('room_not_found', 404);
    const locale = asRoomLocale(data.locale);
    if (locale) await roomService.setLocale(data.matchId, socket.data.user.id, locale);
    // A screen asking for the state is a player who is here: a missed connect must not leave the seat away.
    await deliver(io, await roomService.present(socket.data.user.id, data.games ?? socket.data.games));
    const snapshot = await roomService.snapshot(data.matchId, socket.data.user.id, locale);
    if (!snapshot || !declaresMatch(socket.data, { game: snapshot.game, engine_version: snapshot.engineVersion })) throw new RoomError('room_not_found', 404);
    bindIfLive(socket, snapshot);
    socket.emit('room:state', snapshot as unknown as RoomStatePayload);
  },

  async handleLeave(io: QuizballServer, socket: QuizballSocket, data: { matchId: string }): Promise<void> {
    if (!socket.data.partner) await karmaService.markQuit('room', data.matchId, socket.data.user.id);
    const effects = await gameplayDbTaskLimiter.run(() => roomService.leave(data.matchId, socket.data.user.id, { deferPostCommit: true }));
    await deliver(io, effects);
    // The leaver's own screen always learns the outcome, even when the seat was already gone.
    if (!effects) await emitSnapshot(io, data.matchId, socket.data.user.id);
  },

  /** "That was right": stored for the weekly review when the text really was refused in a match the player sat in. No answer either way. */
  async handleReport(socket: QuizballSocket, data: { matchId: string; round: number; text: string }): Promise<void> {
    const userId = socket.data.user.id;
    const refusal = await roomService.refusal(data.matchId, userId, data.round, data.text);
    if (!refusal || (refusal.game !== 'shared_player' && refusal.game !== 'name_chain' && refusal.game !== 'tenable' && refusal.game !== 'darts501')) return;
    await wordgameReportsService.file({ game: refusal.game, source: 'room', contextId: data.matchId, round: data.round, reporter: { userId } }, refusal, data.text);
  },

  async handlePhaseTimer(io: QuizballServer, payload: RealtimeTimerPayload): Promise<void> {
    if (payload.kind !== 'room_phase') return;
    await deliver(io, await roomService.expire(payload.matchId, payload.phaseToken, { deferPostCommit: true }), { detach: true });
  },

  /** Postgres holds every room deadline: overdue rows are handled whether or not Redis still holds a timer. */
  startRecovery(io: QuizballServer): void {
    if (recoveryTimer) return;
    recoveryTimer = setInterval(() => {
      if (recoveryRunning || !roomsMayBeLive()) return;
      recoveryRunning = true;
      void (async () => {
        try {
          for (const due of await roomService.dueMatches()) {
            try {
              const effects = await roomService.expire(due.id, due.phase_token, { deferPostCommit: true });
              void deliver(io, effects).catch((error) => logger.warn({ error, matchId: due.id }, 'Room recovery delivery failed'));
            } catch (error) {
              const loading = (error as { code?: unknown } | null)?.code === 'room_content_unavailable';
              logger[loading ? 'debug' : 'warn']({ error, matchId: due.id }, 'Room recovery expiry failed');
            }
          }
        } catch (error) {
          logger.warn({ error }, 'Room recovery poll failed');
        } finally {
          recoveryRunning = false;
        }
      })();
    }, RECOVERY_MS);
    recoveryTimer.unref?.();
    if (!sweepsPresence(config.NODE_ENV, config.DATABASE_URL)) {
      logger.warn('Room presence sweep off: a local backend on a shared database cannot see its players\' sockets');
      return;
    }
    presenceTimer = setInterval(() => {
      if (presenceRunning || !roomsMayBeLive()) return;
      presenceRunning = true;
      void sweepPresence(io).catch((error) => logger.warn({ error }, 'Room presence sweep failed')).finally(() => { presenceRunning = false; });
    }, PRESENCE_SWEEP_MS);
    presenceTimer.unref?.();
  },

  /** Overdue deadlines are left to the other servers; this one still watches over the players it has. */
  stopDeadlinePoll(): void {
    if (recoveryTimer) clearInterval(recoveryTimer);
    recoveryTimer = null;
  },

  stopRecovery(): void {
    this.stopDeadlinePoll();
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    if (presenceTimer) clearInterval(presenceTimer);
    maintenanceTimer = null;
    presenceTimer = null;
  },

  startMaintenance(io: QuizballServer): void {
    if (maintenanceTimer) return;
    let nextPurge = Date.now() + settledIn(5, 11);
    // A restart: bot seats of live zone matches get a driver again without waiting a whole maintenance period.
    setTimeout(() => void recoverBotsAndStats(io), 5_000).unref?.();
    void roomService.anyLive().then((live) => { liveRoomsMayExist = live; }).catch(() => {});
    maintenanceTimer = setInterval(() => {
      pruneMemory();
      void (async () => {
        liveRoomsMayExist = await roomService.anyLive();
        for (const id of await roomService.staleLiveMatches()) {
          const effects = await roomService.cancelStale(id).catch((error) => { logger.warn({ error, matchId: id }, 'Room age-cap cancel failed'); return null; });
          void deliver(io, effects).catch(() => {});
        }
        await recoverBotsAndStats(io);
        if (Date.now() > nextPurge) {
          nextPurge = Date.now() + PURGE_EVERY_MS;
          const purged = await roomService.purgeEnded();
          // Ended searches of the online queue (kept a week for support questions).
          await onlineQueueRepo.purge(7).catch((error) => logger.warn({ error }, 'Room search purge failed'));
          if (purged.commands + purged.contents > 0) logger.info(purged, 'Room retention purge');
          const reports = await wordgameReportsService.purge();
          if (reports > 0) logger.info({ reports }, 'Word game reports retention purge');
          const draftRows = await draftFree.purgeAbandoned();
          if (draftRows > 0) logger.info({ draftRows }, 'Football Draft retention purge');
        }
      })().catch((error) => logger.warn({ error }, 'Room maintenance failed'));
    }, MAINTENANCE_MS);
    maintenanceTimer.unref?.();
  },

  /**
   * On connect: the player's live seat (pointer + presence), or — with none — the live match of their room they are
   * sitting out (left it, withdrawn, or left out at the gate), so the room screen shows the room and its Leave.
   * Both are always answered (a client may remember a match that has since ended).
   */
  async onConnect(io: QuizballServer, socket: QuizballSocket): Promise<boolean> {
    if (!roomsMayBeLive()) {
      socket.data.roomChecked = true;
      socket.data.roomMatchId = undefined;
      socket.emit('room:active', null);
      socket.emit('room:sitting_out', null);
      return false;
    }
    const live = await emitPointer(socket).catch((error) => {
      logger.warn({ error, userId: socket.data.user.id }, 'Room pointer lookup failed on connect; the room screen asks again');
      return undefined;
    });
    // No room:found here: the room:active just sent (stamped with its read time) already points at the live seat,
    // and an unstamped duplicate could override a newer start the client heard meanwhile.
    // Presence does not depend on the pointer read (it finds the live seat itself, and does nothing without one): a
    // read deferred by concurrent deliveries must not leave a connected player marked away.
    if (socket.connected) await deliver(io, await roomService.present(socket.data.user.id, socket.data.games));
    return Boolean(live);
  },

  /** The room screen asks where its player stands (on mount, after its state changed): the same answer as on connect. */
  async handlePointer(socket: QuizballSocket): Promise<void> {
    await emitPointer(socket);
  },

  mayHoldRoomSeat(socket: QuizballSocket): boolean {
    if (socket.data.roomMatchId) return true;
    if (!roomsMayBeLive()) return false;
    return Boolean(socket.data.lobbyId) || !socket.data.roomChecked;
  },

  async handleSocketDisconnect(io: QuizballServer, userId: string): Promise<void> {
    const fence = await roomService.presenceGeneration(userId);
    if (!fence) return;
    await markDisconnect(userId);
    scheduleAbsenceCheck(io, userId, fence, DISCONNECT_DEBOUNCE_MS, 0);
  },
};
