import { logger } from '../core/logger.js';
import { harnessDelayMs } from '../core/harness-timing.js';
import { acquireLock, releaseLock } from './locks.js';
import { getRedisClient } from './redis.js';
import type { QuizballServer } from './socket-server.js';

const TIMER_ZSET_KEY = 'realtime:timers';
const TIMER_PAYLOAD_PREFIX = 'realtime:timer:payload:';
const TIMER_LOCK_PREFIX = 'lock:realtime_timer:';
const TIMER_PAYLOAD_TTL_SEC = 60 * 60 * 6;
const HANDLED_PAYLOAD_TTL_SEC = 120;
const TIMER_POLL_INTERVAL_MS = 500;
const TIMER_HARNESS_POLL_INTERVAL_MS = 25;
const TIMER_BATCH_SIZE = 100;
// Timer handlers frequently perform several database operations. Launching an
// entire 100-member Redis batch with Promise.all can instantly overflow the DB
// admission queue even when every query is fast. Keep each replica below the
// 12-slot DB bulkhead while still allowing independent replicas to share work.
const TIMER_HANDLER_CONCURRENCY = 4;
/**
 * Deadlines players watch tick down: the poll alone finds them up to half a second late, so the server that sets one
 * also waits for that very moment and takes it from Redis itself. The poll stays the safety net (a restart, too many at once).
 */
const PRECISE_KINDS: ReadonlySet<RealtimeTimerKind> = new Set<RealtimeTimerKind>(['room_phase']);
/** Handlers started this way at once, beside the poll's own; past it the poll picks them up. */
const PRECISE_HANDLER_CONCURRENCY = 4;
/** Just past the deadline: the database, whose clock decides, may be a few milliseconds behind this server. */
const PRECISE_MARGIN_MS = 20;
/** A deadline already past when it is set (the database said "not yet"): not asked again sooner than this. */
const PRECISE_AGAIN_MS = 50;
/** Further off than this is not worth a timer of its own yet. */
const PRECISE_AHEAD_MS = 5 * 60_000;

export type RealtimeTimerKind =
  | 'auction_advance_retry'
  | 'auction_bot_action'
  | 'auction_clue_study'
  | 'auction_disconnect_debounce'
  | 'auction_clue_reveal'
  | 'auction_disconnect_grace'
  | 'auction_matchmaking_fill'
  | 'auction_resume_countdown'
  | 'auction_solo_pick_timeout'
  | 'auction_turn_timeout'
  | 'auction2_advance'
  | 'auction2_bot'
  | 'auction2_clock'
  | 'auction2_disconnect'
  | 'lobby_waiting_disconnect'
  | 'draft_ai_ban'
  | 'draft_auto_ban'
  | 'draft_grace_expiry'
  | 'football_grid_phase'
  | 'duel_phase'
  | 'room_phase'
  | 'football_grid_matchmaking_fallback'
  | 'football_grid_bot_action'
  | 'zone_match_matchmaking_fallback'
  | 'partner_kick_off_fallback'
  | 'football_grid_rematch_expiry'
  | 'football_grid_presence_expiry'
  | 'match_disconnect_forfeit'
  | 'match_final_results'
  | 'match_resume_countdown'
  | 'party_question'
  | 'party_round_transition'
  | 'possession_ai_answer'
  | 'possession_halftime'
  | 'possession_question'
  | 'ranked_draft_start'
  | 'wl_tick';

export type RealtimeTimerPayload =
  | { kind: 'lobby_waiting_disconnect'; lobbyId: string; userId: string; disconnectToken: string }
  | { kind: 'auction_bot_action'; matchId: string; roundId: string; expectedTurnSeatId: string; stateVersion: number; turnEndsAt: string | null }
  | { kind: 'auction_clue_reveal'; matchId: string; roundId: string; expectedClueIndex: number; stateVersion: number }
  | { kind: 'auction_disconnect_grace'; matchId: string; userId: string; seatId: string; disconnectCount: number }
  | { kind: 'auction_matchmaking_fill'; searchId: string }
  | { kind: 'auction_resume_countdown'; matchId: string; userId: string }
  | { kind: 'auction_advance_retry'; matchId: string; phaseHint: 'round' | 'bidding' | 'reveal' }
  | { kind: 'auction_clue_study'; matchId: string; roundId: string; stateVersion: number }
  | { kind: 'auction_disconnect_debounce'; matchId: string; userId: string; seatId: string; disconnectedAt: string; serverMove?: boolean }
  | { kind: 'auction_solo_pick_timeout'; matchId: string; seatId: string; startedAt: string; nonce?: number }
  | { kind: 'auction_turn_timeout'; matchId: string; roundId: string; expectedTurnSeatId: string; stateVersion: number; turnEndsAt: string | null }
  | { kind: 'auction2_advance'; matchId: string }
  | { kind: 'auction2_bot'; matchId: string; lotId: string; seatId: string; stateVersion: number }
  | { kind: 'auction2_clock'; matchId: string; lotId: string; clockEndsAt: string }
  | { kind: 'auction2_disconnect'; matchId: string; userId: string; presenceGen?: number; expiresAtMs?: number }
  | { kind: 'draft_ai_ban'; lobbyId: string; aiUserId: string }
  | { kind: 'draft_auto_ban'; lobbyId: string; requireUiReady?: boolean; forceAtMs?: number | null }
  | { kind: 'draft_grace_expiry'; lobbyId: string; disconnectedUserId: string }
  | { kind: 'football_grid_phase'; matchId: string; expectedStateVersion: number }
  | { kind: 'duel_phase'; matchId: string; phaseToken: number }
  | { kind: 'room_phase'; matchId: string; phaseToken: number }
  | { kind: 'football_grid_matchmaking_fallback'; searchId: string; userId: string }
  | { kind: 'zone_match_matchmaking_fallback'; searchId: string; userId: string }
  | { kind: 'partner_kick_off_fallback'; searchId: string; userId: string }
  | { kind: 'football_grid_bot_action'; matchId: string; expectedStateVersion: number; turnNumber: number }
  | { kind: 'football_grid_rematch_expiry'; seriesId: string; expectedSeriesVersion: number }
  | { kind: 'football_grid_presence_expiry'; matchId: string; userId: string; expectedPresenceGeneration: number }
  | { kind: 'match_disconnect_forfeit'; matchId: string; disconnectedUserId: string; disconnectMarkerMs?: number }
  | { kind: 'match_final_results'; matchId: string; resultVersion: number }
  | { kind: 'match_resume_countdown'; matchId: string; pauseStartedAtMs: number | null }
  | { kind: 'party_question'; matchId: string; qIndex: number }
  | { kind: 'party_round_transition'; matchId: string; resolvedQIndex: number; nextQIndex: number }
  | {
      kind: 'possession_ai_answer';
      matchId: string;
      qIndex: number;
      plannedAnswerTimeMs: number;
      plannedClueIndex: number | null;
      plannedIsCorrect?: boolean;
      // Persistent-bot per-format outcomes PINNED at schedule time and carried
      // durably through the timer store (Redis) so commit reads them instead of
      // recomputing from live question_stats (replica/restart/refresh-safe).
      plannedFoundCount?: number | null;
      plannedPutInOrderCount?: number | null;
      plannedClueSolved?: boolean | null;
    }
  | { kind: 'possession_halftime'; matchId: string }
  | { kind: 'possession_question'; matchId: string; qIndex: number }
  | { kind: 'ranked_draft_start'; lobbyId: string; userAId: string; userBId: string }
  | { kind: 'wl_tick'; tournamentId: string };

export type RealtimeTimerHandler = (
  io: QuizballServer,
  payload: RealtimeTimerPayload
) => Promise<void>;

export type RealtimeTimerHandlers = Partial<Record<RealtimeTimerKind, RealtimeTimerHandler>>;

let activeIo: QuizballServer | null = null;
let activeHandlers: RealtimeTimerHandlers = {};
let pollTimer: NodeJS.Timeout | null = null;
let pollInFlight: Promise<void> | null = null;
let stopping = false;
/** Popped from Redis and not started yet: only this process knows of them. */
let unstarted: string[] = [];
const localFallbackTimers = new Map<string, NodeJS.Timeout>();
/** When each local fallback timer is due, for writers that may only bring a deadline forward. */
const localFallbackDueAt = new Map<string, number>();

/** This server's own alarm for a deadline it has written to Redis (PRECISE_KINDS). */
const preciseTimers = new Map<string, NodeJS.Timeout>();
const preciseRunning = new Set<Promise<void>>();

function timerMember(kind: RealtimeTimerKind, key: string): string {
  return `${kind}:${key}`;
}

function timerPayloadKey(member: string): string {
  return `${TIMER_PAYLOAD_PREFIX}${member}`;
}

function timerLockKey(member: string): string {
  return `${TIMER_LOCK_PREFIX}${member}`;
}

function parseTimerMember(member: string): { kind: RealtimeTimerKind; key: string } | null {
  const separator = member.indexOf(':');
  if (separator <= 0) return null;
  const kind = member.slice(0, separator) as RealtimeTimerKind;
  const key = member.slice(separator + 1);
  if (!key) return null;
  if (
    kind !== 'lobby_waiting_disconnect'
    && kind !== 'auction_advance_retry'
    && kind !== 'auction_bot_action'
    && kind !== 'auction_clue_study'
    && kind !== 'auction_disconnect_debounce'
    && kind !== 'auction_clue_reveal'
    && kind !== 'auction_disconnect_grace'
    && kind !== 'auction_matchmaking_fill'
    && kind !== 'auction_resume_countdown'
    && kind !== 'auction_solo_pick_timeout'
    && kind !== 'auction_turn_timeout'
    && kind !== 'auction2_advance'
    && kind !== 'auction2_bot'
    && kind !== 'auction2_clock'
    && kind !== 'auction2_disconnect'
    && kind !== 'draft_ai_ban'
    && kind !== 'draft_auto_ban'
    && kind !== 'draft_grace_expiry'
    && kind !== 'football_grid_phase'
    && kind !== 'duel_phase'
    && kind !== 'room_phase'
    && kind !== 'football_grid_matchmaking_fallback'
    && kind !== 'football_grid_bot_action'
    && kind !== 'zone_match_matchmaking_fallback'
    && kind !== 'partner_kick_off_fallback'
    && kind !== 'football_grid_rematch_expiry'
    && kind !== 'football_grid_presence_expiry'
    && kind !== 'match_disconnect_forfeit'
    && kind !== 'match_final_results'
    && kind !== 'match_resume_countdown'
    && kind !== 'party_question'
    && kind !== 'party_round_transition'
    && kind !== 'possession_ai_answer'
    && kind !== 'possession_halftime'
    && kind !== 'possession_question'
    && kind !== 'wl_tick'
    && kind !== 'ranked_draft_start'
  ) {
    return null;
  }
  return { kind, key };
}

function clearLocalFallbackTimer(member: string): void {
  const timer = localFallbackTimers.get(member);
  if (!timer) return;
  clearTimeout(timer);
  localFallbackTimers.delete(member);
  localFallbackDueAt.delete(member);
}

function scheduleLocalFallback(member: string, dueAtMs: number, payload: RealtimeTimerPayload): void {
  clearLocalFallbackTimer(member);
  if (!activeIo) return;
  const delayMs = Math.max(0, dueAtMs - Date.now());
  const timer = setTimeout(() => {
    localFallbackTimers.delete(member);
    localFallbackDueAt.delete(member);
    void handleTimerPayload(member, payload).catch((err) => {
      logger.error({ err, member }, 'Realtime fallback timer handler failed');
    });
  }, delayMs);
  timer.unref?.();
  localFallbackTimers.set(member, timer);
  localFallbackDueAt.set(member, dueAtMs);
}

function clearPreciseTimer(member: string): void {
  clearTimeout(preciseTimers.get(member));
  preciseTimers.delete(member);
}

function armPreciseTimer(kind: RealtimeTimerKind, member: string, dueAtMs: number): void {
  if (!PRECISE_KINDS.has(kind)) return;
  clearPreciseTimer(member);
  const delayMs = dueAtMs - Date.now() + PRECISE_MARGIN_MS;
  if (!activeIo || stopping || delayMs > PRECISE_AHEAD_MS) return;
  const timer = setTimeout(() => {
    preciseTimers.delete(member);
    if (stopping || preciseRunning.size >= PRECISE_HANDLER_CONCURRENCY) return;
    const run: Promise<void> = takeDueMember(member)
      .then((taken) => (taken ? runDueMember(member) : undefined))
      .catch((err) => { logger.warn({ err, member }, 'Failed to take a due realtime timer; the poll does'); })
      .finally(() => { preciseRunning.delete(run); });
    preciseRunning.add(run);
  }, Math.max(PRECISE_AGAIN_MS, delayMs));
  timer.unref?.();
  preciseTimers.set(member, timer);
}

/** Takes one deadline out of Redis if it is (still) due: false when another server had it first, or it was moved. */
async function takeDueMember(member: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  const taken = await redis.eval(TAKE_DUE_TIMER_SCRIPT, { keys: [TIMER_ZSET_KEY], arguments: [member, String(Date.now())] });
  if (Number(taken) !== 1) return false;
  if (!stopping) return true;
  unstarted.push(member);
  await handBackUnstarted();
  return false;
}

async function handleTimerPayload(member: string, payload: RealtimeTimerPayload): Promise<void> {
  if (!activeIo) return;
  const handler = activeHandlers[payload.kind];
  if (!handler) {
    logger.warn({ kind: payload.kind, member }, 'No realtime timer handler registered');
    return;
  }

  await handler(activeIo, payload);
}

async function readPayload(member: string): Promise<RealtimeTimerPayload | null> {
  const redis = getRedisClient();
  if (!redis || !redis.isOpen) return null;
  const raw = await redis.get(timerPayloadKey(member));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RealtimeTimerPayload;
    if (!parsed || typeof parsed !== 'object') return null;
    const memberParts = parseTimerMember(member);
    if (!memberParts || parsed.kind !== memberParts.kind) return null;
    return parsed;
  } catch {
    logger.warn({ member }, 'Invalid realtime timer payload JSON');
    return null;
  }
}

async function processDueMember(member: string): Promise<void> {
  const lock = await acquireLock(timerLockKey(member), 10_000);
  if (!lock.acquired || !lock.token) {
    await rescheduleRedisMember(member, Date.now() + 1000);
    return;
  }

  let handled = false;
  try {
    // Stale-pop guard: a concurrent scheduleRealtimeTimer for this same member
    // (e.g. a pause/resume re-arming a turn deadline) may have landed between
    // the ZSET pop and here, replacing the payload with a FUTURE deadline and
    // re-adding the member. Handling now would execute that future deadline
    // early (observed risk: insta-folding a just-paused auction turn). If the
    // member is scheduled again in the future, this pop is stale — skip it and
    // let the re-armed entry fire at its own time.
    const redis = getRedisClient();
    if (redis?.isOpen) {
      const rescheduledAt = await redis.zScore(TIMER_ZSET_KEY, member);
      if (typeof rescheduledAt === 'number' && rescheduledAt > Date.now() + 250) {
        logger.debug({ member, rescheduledAt }, 'Realtime timer pop superseded by re-arm; skipping');
        return;
      }
    }

    const payload = await readPayload(member);
    if (!payload) {
      // The member was already popped from the ZSET; without a payload it can
      // never be handled. This used to be a fully silent drop — log it so a
      // lost timer (e.g. payload deleted by a concurrent fire's cleanup while
      // a re-armed member was still pending) is at least visible in prod.
      logger.warn({ member }, 'Realtime timer payload missing; dropping due timer');
      return;
    }
    await handleTimerPayload(member, payload);
    handled = true;
  } catch (error) {
    await rescheduleRedisMember(member, Date.now() + 1000);
    throw error;
  } finally {
    await releaseLock(timerLockKey(member), lock.token).catch(() => {});
    const redis = getRedisClient();
    if (handled && redis?.isOpen) {
      // A handler may have re-armed this same member (e.g. a possession round
      // resolve that no-oped re-defers its question timeout, or the halftime
      // force-open rebasing its own deadline). In that case the member is back
      // in the ZSET with a fresh payload — deleting the payload here would
      // guarantee the re-armed fire gets silently dropped. The check and the
      // delete MUST be one atomic step: a non-atomic zScore→del lets a
      // concurrent re-arm land in between, leaving an armed member whose
      // payload we just destroyed (observed with the halftime re-arm).
      try {
        await redis.eval(CLEANUP_PAYLOAD_IF_UNSCHEDULED_SCRIPT, {
          keys: [TIMER_ZSET_KEY, timerPayloadKey(member)],
          arguments: [member, String(HANDLED_PAYLOAD_TTL_SEC)],
        });
      } catch (err) {
        logger.warn({ err, member }, 'Failed to clear realtime timer payload after processing');
      }
    }
  }
}

async function rescheduleRedisMember(member: string, dueAtMs: number): Promise<void> {
  const redis = getRedisClient();
  if (!redis || !redis.isOpen) return;
  // Never over a deadline set meanwhile (another server may have moved the game on).
  await redis.zAdd(TIMER_ZSET_KEY, [{ score: dueAtMs, value: member }], { NX: true }).catch((err) => {
    logger.warn({ err, member }, 'Failed to reschedule realtime timer');
  });
}

const POP_DUE_TIMERS_SCRIPT = `
  local items = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, ARGV[2])
  if #items > 0 then
    redis.call("ZREM", KEYS[1], unpack(items))
  end
  return items
`;

const TAKE_DUE_TIMER_SCRIPT = `
  local due = redis.call("ZSCORE", KEYS[1], ARGV[1])
  if due and tonumber(due) <= tonumber(ARGV[2]) then
    return redis.call("ZREM", KEYS[1], ARGV[1])
  end
  return 0
`;

// Not one that was cancelled meanwhile (no payload), nor over a newer deadline.
// One that another server is running right now (locked) may be the next deadline
// that run has just set: it comes back a little later.
const HAND_BACK_TIMERS_SCRIPT = `
  local back = 0
  for i = 2, #ARGV do
    local payloadKey = KEYS[(i - 1) * 2]
    if redis.call("EXISTS", payloadKey) == 1 then
      local due = tonumber(ARGV[1]) + redis.call("EXISTS", KEYS[(i - 1) * 2 + 1]) * 1500
      back = back + redis.call("ZADD", KEYS[1], "NX", due, ARGV[i])
    end
  end
  return back
`;

// Post-handling cleanup: let the payload go ONLY IF the member is not scheduled
// (anymore). Atomic on purpose — see the comment at the call site. It expires
// instead of being deleted: another server may have popped a re-armed deadline
// of the same member and still need the payload.
const CLEANUP_PAYLOAD_IF_UNSCHEDULED_SCRIPT = `
  if redis.call("ZSCORE", KEYS[1], ARGV[1]) then
    return 0
  end
  redis.call("EXPIRE", KEYS[2], ARGV[2])
  return 1
`;

const HAND_BACK_ATTEMPTS = 5;
const HAND_BACK_AGAIN_MS = 3_000;

/** Back to Redis for another server. */
async function handBackUnstarted(): Promise<void> {
  const members = unstarted.splice(0);
  if (members.length === 0) return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const redis = getRedisClient();
      if (!redis?.isOpen) throw new Error('Redis is not connected');
      await redis.eval(HAND_BACK_TIMERS_SCRIPT, {
        keys: [TIMER_ZSET_KEY, ...members.flatMap((member) => [timerPayloadKey(member), timerLockKey(member)])],
        arguments: [String(Date.now()), ...members],
      });
      return;
    } catch (err) {
      logger.warn({ err, members, attempt }, 'Failed to hand back realtime timers');
      if (attempt === HAND_BACK_ATTEMPTS) {
        // Kept, and tried again until it works or the process ends: a hand-over can last half an hour.
        unstarted.push(...members);
        setTimeout(() => { if (stopping) void handBackUnstarted(); }, HAND_BACK_AGAIN_MS).unref();
        return;
      }
      await new Promise((resolve) => { setTimeout(resolve, 1_000); });
    }
  }
}

/** Runs one deadline; a failure is logged, and the deadline tried again (processDueMember). */
async function runDueMember(member: string): Promise<void> {
  await processDueMember(member).catch((error) => {
    // The shared ready-ack fast path and the durable Redis ceiling are
    // intentionally allowed to race. The loser cannot take the per-match
    // transition lock, is rescheduled by processDueMember, and then
    // observes the winner's persisted state. At large match counts this is
    // routine contention, not a failed timer, and logging one error per
    // loser can exhaust Railway's bounded log stream during teardown.
    if (
      error instanceof Error
      && error.message.startsWith('Party transition lock unavailable for ')
    ) {
      logger.debug({ member }, 'Realtime timer transition contention; retry scheduled');
      return;
    }
    // Its content is still loading (a real failure is logged where it happens); tried again in a second.
    if ((error as { code?: unknown } | null)?.code === 'room_content_unavailable') {
      logger.debug({ member }, 'Room content is not ready; timer retry scheduled');
      return;
    }
    // Pino's Error serializer is attached to the conventional `err` key.
    // Logging this as `error` produced `{}` during the 1k staging run and
    // hid the exact database-admission failure we needed to diagnose.
    logger.error({ err: error, member }, 'Failed to process realtime timer');
  });
}

async function processDueMembers(members: string[]): Promise<void> {
  unstarted = [...members];
  if (stopping) return handBackUnstarted();
  const workerCount = Math.min(TIMER_HANDLER_CONCURRENCY, unstarted.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    // Once stopping, whatever is left waits for its hand-back.
    for (let member = unstarted.shift(); member !== undefined; member = stopping ? undefined : unstarted.shift()) {
      await runDueMember(member);
    }
  }));
}

async function pollDueTimersOnce(): Promise<void> {
  const redis = getRedisClient();
  if (!redis || !redis.isOpen) return;

  let dueMembers: unknown;
  try {
    dueMembers = await redis.eval(POP_DUE_TIMERS_SCRIPT, {
      keys: [TIMER_ZSET_KEY],
      arguments: [String(Date.now()), String(TIMER_BATCH_SIZE)],
    });
  } catch (err) {
    logger.warn({ err }, 'Failed to poll realtime timers from Redis');
    return;
  }

  if (!Array.isArray(dueMembers) || dueMembers.length === 0) return;
  await processDueMembers(
    dueMembers.filter((member): member is string => typeof member === 'string')
  );
}

async function pollDueTimers(): Promise<void> {
  // setInterval does not wait for an async callback. Without this guard, a slow
  // batch lets later polls overlap it and defeats the handler concurrency cap.
  if (pollInFlight || stopping) return;
  pollInFlight = pollDueTimersOnce();
  try {
    await pollInFlight;
  } finally {
    pollInFlight = null;
  }
}

export function startRealtimeTimerScheduler(
  io: QuizballServer,
  handlers: RealtimeTimerHandlers
): void {
  activeIo = io;
  activeHandlers = handlers;
  stopping = false;

  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    void pollDueTimers();
  }, harnessDelayMs(TIMER_POLL_INTERVAL_MS, TIMER_HARNESS_POLL_INTERVAL_MS));
  pollTimer.unref?.();

  void pollDueTimers();
}

/** Hands back what has not started, lets the timers already running finish, then stops. New deadlines still go to Redis. */
export async function drainRealtimeTimerScheduler(): Promise<void> {
  stopping = true;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  for (const member of [...preciseTimers.keys()]) clearPreciseTimer(member);
  await handBackUnstarted();
  await pollInFlight?.catch(() => {});
  await Promise.allSettled([...preciseRunning]);
  stopRealtimeTimerScheduler();
}

export function stopRealtimeTimerScheduler(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  for (const timer of localFallbackTimers.values()) {
    clearTimeout(timer);
  }
  localFallbackTimers.clear();
  localFallbackDueAt.clear();
  for (const member of [...preciseTimers.keys()]) clearPreciseTimer(member);
  activeIo = null;
  activeHandlers = {};
}

const SCHEDULE_FENCED_TIMER = `
if redis.call('GET', KEYS[3]) ~= ARGV[4] then return 0 end
redis.call('SET', KEYS[2], ARGV[3], 'EX', tonumber(ARGV[5]))
if ARGV[6] == 'NX' then
  redis.call('ZADD', KEYS[1], 'NX', tonumber(ARGV[1]), ARGV[2])
elseif ARGV[6] == 'LT' then
  redis.call('ZADD', KEYS[1], 'LT', tonumber(ARGV[1]), ARGV[2])
else
  redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), ARGV[2])
end
return 1
`;

export async function scheduleRealtimeTimer(
  kind: RealtimeTimerKind,
  key: string,
  dueAt: Date,
  payload: RealtimeTimerPayload,
  options: { requireDurable?: boolean; onlyIfAbsent?: boolean; onlyIfEarlier?: boolean; fence: { key: string; expected: string } }
): Promise<boolean>;
export async function scheduleRealtimeTimer(
  kind: RealtimeTimerKind,
  key: string,
  dueAt: Date,
  payload: RealtimeTimerPayload,
  options?: { requireDurable?: boolean; onlyIfAbsent?: boolean; onlyIfEarlier?: boolean; fence?: undefined }
): Promise<void>;
export async function scheduleRealtimeTimer(
  kind: RealtimeTimerKind,
  key: string,
  dueAt: Date,
  payload: RealtimeTimerPayload,
  /**
   * `onlyIfAbsent`: add the timer but never move an existing one with the same kind+key (a backup must not
   * overwrite a real deadline). Its payload is still written, so use it only where both payloads are identical.
   * `onlyIfEarlier`: add the timer, or bring an existing one forward, but never push it back: for a deadline
   * that only ever shortens, so that writers arriving out of order cannot restore the longer wait. Same
   * condition on the payload. `fence`: atomically abort scheduling if a Redis guard key no longer matches `expected`.
   */
  options?: { requireDurable?: boolean; onlyIfAbsent?: boolean; onlyIfEarlier?: boolean; fence?: { key: string; expected: string } }
): Promise<boolean | void> {
  const member = timerMember(kind, key);
  if (options?.onlyIfAbsent && localFallbackTimers.has(member)) return options.fence ? false : undefined;
  if (options?.onlyIfEarlier && (localFallbackDueAt.get(member) ?? Infinity) <= dueAt.getTime()) return options.fence ? false : undefined;
  clearLocalFallbackTimer(member);

  const redis = getRedisClient();
  if (!redis || !redis.isOpen) {
    if (options?.requireDurable) throw new Error('Durable realtime timer requires Redis');
    scheduleLocalFallback(member, dueAt.getTime(), payload);
    return options?.fence ? true : undefined;
  }

  if (options?.fence) {
    const mode = options.onlyIfAbsent ? 'NX' : options.onlyIfEarlier ? 'LT' : '';
    const scheduled = await redis.eval(SCHEDULE_FENCED_TIMER, {
      keys: [TIMER_ZSET_KEY, timerPayloadKey(member), options.fence.key],
      arguments: [
        String(dueAt.getTime()),
        member,
        JSON.stringify(payload),
        options.fence.expected,
        String(TIMER_PAYLOAD_TTL_SEC),
        mode,
      ],
    });
    if (Number(scheduled) === 1 && !mode) armPreciseTimer(kind, member, dueAt.getTime());
    return Number(scheduled) === 1;
  }

  // Payload + ZSET membership must become visible atomically. With two
  // separate roundtrips, processDueMember's post-handling cleanup (which
  // checks zScore before deleting the payload) can interleave between the
  // SET and the ZADD: it observes "member not scheduled", deletes the freshly
  // written payload, and the ZADD then arms a timer that can never be handled
  // (payload-missing drop at fire time). Observed with the halftime re-arm.
  await redis
    .multi()
    .set(timerPayloadKey(member), JSON.stringify(payload), { EX: TIMER_PAYLOAD_TTL_SEC })
    .zAdd(TIMER_ZSET_KEY, [{ score: dueAt.getTime(), value: member }], options?.onlyIfAbsent ? { NX: true } : options?.onlyIfEarlier ? { LT: true } : undefined)
    .exec();
  if (!options?.onlyIfAbsent && !options?.onlyIfEarlier) armPreciseTimer(kind, member, dueAt.getTime());
}

/** True if a timer for this kind+key is still scheduled (Redis or local fallback). */
export async function hasPendingRealtimeTimer(kind: RealtimeTimerKind, key: string): Promise<boolean> {
  const member = timerMember(kind, key);
  if (localFallbackTimers.has(member)) return true;
  const redis = getRedisClient();
  if (!redis || !redis.isOpen) return false;
  const score = await redis.zScore(TIMER_ZSET_KEY, member);
  return score !== null && !Number.isNaN(score) && score > Date.now();
}

export async function cancelRealtimeTimer(kind: RealtimeTimerKind, key: string): Promise<void> {
  const member = timerMember(kind, key);
  clearLocalFallbackTimer(member);
  clearPreciseTimer(member);

  const redis = getRedisClient();
  if (!redis || !redis.isOpen) return;
  await Promise.all([
    redis.zRem(TIMER_ZSET_KEY, member),
    redis.del(timerPayloadKey(member)),
  ]);
}

export const __realtimeTimerInternals = {
  TIMER_HANDLER_CONCURRENCY,
  TIMER_ZSET_KEY,
  pollDueTimers,
  timerMember,
  timerPayloadKey,
};
