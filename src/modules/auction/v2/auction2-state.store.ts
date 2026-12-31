import { logger } from '../../../core/logger.js';
import { acquireLockWithin, releaseLock, startLockHeartbeat } from '../../../realtime/locks.js';
import { getRedisClient } from '../../../realtime/redis.js';
import {
  AuctionMatchLockUnavailableError,
  AuctionMatchStateNotFoundError,
  AuctionMatchStateStaleError,
  AuctionPresenceChangedError,
  AuctionStateUnavailableError,
  saveAuctionBlob,
  type SaveAuctionMatchStateOptions,
} from '../auction-state.store.js';
import type { Auction2MatchState } from './auction2.types.js';

/**
 * Redis home of a live Auction 2.0 match. Same contract as the legacy store
 * (one JSON blob per match, every change under a per-match lock with a
 * version bump) but its own keys, so both modes can run side by side until
 * the cutover.
 */

export const AUCTION2_MATCH_STATE_TTL_SECONDS = 2 * 60 * 60;
const LOCK_TTL_MS = 5_000;
// Bot bids, clock expiry and human bids for one match land together; a short
// bounded wait serialises them instead of failing the losers.
const LOCK_ACQUIRE_WAIT_MS = 3_000;
/**
 * For what a player does. Nobody repeats it for him, and a busy server can go seconds without letting the lock go;
 * past the lock's own life, so one left by a dead server is outlived too. Timers keep the short wait: they are tried
 * again by themselves, and a waiting one holds up the timers of every other table on its server.
 */
export const AUCTION2_PLAYER_LOCK_WAIT_MS = 6_000;
const LOCK_ACQUIRE_STEP_MS = 40;
const SLOW_LOCK_LOG_MS = 500;
export const AUCTION2_ACTIVE_MATCHES_KEY = 'auction2:matches:active';

/** Finished matches whose result and rewards are not in the database yet, scored by when to try (again). */
export const AUCTION2_UNSAVED_MATCHES_KEY = 'auction2:matches:unsaved';
/** The finish itself saves the match; the sweep only looks at one it left behind. */
const UNSAVED_FIRST_RETRY_MS = 20_000;
/** A finished match is all there is to save and pay it from: kept until that is done, well past a long database outage. */
export const AUCTION2_UNSAVED_STATE_TTL_SECONDS = 7 * 24 * 60 * 60;

export const auction2MatchStateKey = (matchId: string) => `auction2:match:${matchId}`;
export const auction2MatchLockKey = (matchId: string) => `lock:auction2:match:${matchId}`;
export const auction2UserMatchKey = (userId: string) => `auction2:user:${userId}:match`;
/** The pages at a table that need all of it after a change, by socket: the phone app and old pages, which do not read `auction2:patch`. */
export const auction2WholeReadersKey = (matchId: string) => `auction2:match:${matchId}:whole`;
export const auction2PresenceKey = (matchId: string, userId: string) => `auction2:presence:${matchId}:${userId}`;

export interface Auction2PresenceFence {
  matchId: string;
  userId: string;
  expected: number;
}

export type Auction2Mutation<T> =
  | {
    kind: 'save';
    state: Auction2MatchState;
    map: (saved: Auction2MatchState) => T;
    presenceFence?: Auction2PresenceFence;
    onPresenceChanged?: () => T;
  }
  | { kind: 'skip'; result: T };

export const saveAuction2 = <T>(
  state: Auction2MatchState,
  map: (saved: Auction2MatchState) => T,
  options?: { presenceFence?: Auction2PresenceFence; onPresenceChanged?: () => T }
): Auction2Mutation<T> => ({
  kind: 'save',
  state,
  map,
  ...(options?.presenceFence ? { presenceFence: options.presenceFence } : {}),
  ...(options?.onPresenceChanged ? { onPresenceChanged: options.onPresenceChanged } : {}),
});

export const skipAuction2 = <T>(result: T): Auction2Mutation<T> => ({ kind: 'skip', result });

function requireRedis() {
  const redis = getRedisClient();
  if (!redis?.isOpen) throw new AuctionStateUnavailableError();
  return redis;
}

function humanUserIds(state: Auction2MatchState, options: { excludeForfeited?: boolean } = {}): string[] {
  return state.seats
    .filter((seat) => !seat.isBot && seat.userId)
    // Someone who left the replay is gone in the same way: a later save must not point him back here.
    .filter((seat) => !options.excludeForfeited || (!seat.forfeited && !seat.leftReplay))
    .map((seat) => seat.userId as string);
}

/** Longer than any table is played: a list that ended early would leave its pages behind. */
const WHOLE_READERS_TTL_SECONDS = 8 * 60 * 60;

/** Before a page's first read of the table: a save it does not see in that read then finds it here. */
async function addWholeReaders(matchId: string, socketIds: readonly string[]): Promise<void> {
  if (socketIds.length === 0) return;
  const key = auction2WholeReadersKey(matchId);
  await requireRedis().multi().sAdd(key, [...socketIds]).expire(key, WHOLE_READERS_TTL_SECONDS).exec();
}

async function removeWholeReader(matchId: string, socketId: string): Promise<void> {
  await requireRedis().sRem(auction2WholeReadersKey(matchId), socketId);
}

/** Asked after the save, never before. Unknown counts as yes. */
async function hasWholeReaders(matchId: string): Promise<boolean> {
  try {
    return await requireRedis().exists(auction2WholeReadersKey(matchId)) !== 0;
  } catch {
    return true;
  }
}

/** States saved while no page at their table needed all of it. */
const patchesSuffice = new WeakSet<Auction2MatchState>();

/** Raw JSON of the state each save of this process replaced, lazily parsed and memoized on first `before()` read. */
const replacedRaw = new WeakMap<Auction2MatchState, string>();
const replacedParsed = new WeakMap<Auction2MatchState, Auction2MatchState>();

async function loadRaw(matchId: string): Promise<{ raw: string; state: Auction2MatchState } | null> {
  const raw = await requireRedis().get(auction2MatchStateKey(matchId));
  if (!raw) return null;
  try {
    return { raw, state: JSON.parse(raw) as Auction2MatchState };
  } catch (error) {
    logger.error({ error, matchId }, 'Failed to parse auction 2.0 match state');
    return null;
  }
}

async function load(matchId: string): Promise<Auction2MatchState | null> {
  return (await loadRaw(matchId))?.state ?? null;
}

const BUMP_PRESENCE_SCRIPT = `
local v = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
return v
`;

const ENSURE_PRESENCE_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if cur then
  local n = tonumber(cur)
  if n and n > 0 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
    return n
  end
end
redis.call('SET', KEYS[1], '1', 'EX', tonumber(ARGV[1]))
return 1
`;

async function bumpPresence(matchId: string, userId: string): Promise<number> {
  const next = await requireRedis().eval(BUMP_PRESENCE_SCRIPT, {
    keys: [auction2PresenceKey(matchId, userId)],
    arguments: [String(AUCTION2_MATCH_STATE_TTL_SECONDS)],
  });
  return Number(next);
}

/** Atomically ensures a positive presence generation exists (initializing to 1 when absent) without masking Redis errors. */
async function ensurePresence(matchId: string, userId: string): Promise<number> {
  const cur = await requireRedis().eval(ENSURE_PRESENCE_SCRIPT, {
    keys: [auction2PresenceKey(matchId, userId)],
    arguments: [String(AUCTION2_MATCH_STATE_TTL_SECONDS)],
  });
  return Number(cur);
}

async function getPresence(matchId: string, userId: string): Promise<number | null> {
  const raw = await requireRedis().get(auction2PresenceKey(matchId, userId));
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

async function index(state: Auction2MatchState): Promise<void> {
  const redis = requireRedis();
  // A manager who quit is never re-indexed, or a later save would steer his next search back into this match.
  await redis.sAdd(AUCTION2_ACTIVE_MATCHES_KEY, state.matchId);
  await Promise.all(humanUserIds(state, { excludeForfeited: true }).map((userId) => (
    redis.set(auction2UserMatchKey(userId), state.matchId, { EX: AUCTION2_MATCH_STATE_TTL_SECONDS })
  )));
}

const DELETE_IF_EQUALS_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

async function clearIndexes(stateOrMatchId: Auction2MatchState | string): Promise<void> {
  const redis = requireRedis();
  const matchId = typeof stateOrMatchId === 'string' ? stateOrMatchId : stateOrMatchId.matchId;
  const state = typeof stateOrMatchId === 'string' ? await load(matchId) : stateOrMatchId;
  await redis.sRem(AUCTION2_ACTIVE_MATCHES_KEY, matchId);
  if (!state) return;
  // Only drop a user's pointer while it still points here: he may already be in his next match.
  await Promise.all(humanUserIds(state).map((userId) => clearUserMatchIndex(userId, matchId)));
}

async function clearUserMatchIndex(userId: string, expectedMatchId?: string): Promise<void> {
  const redis = requireRedis();
  const key = auction2UserMatchKey(userId);
  if (!expectedMatchId) {
    await redis.del(key);
    return;
  }
  // Compare and delete in one step: between a read and a delete he could be seated in his next match.
  await redis.eval(DELETE_IF_EQUALS_SCRIPT, { keys: [key], arguments: [expectedMatchId] });
}

// A delayed start must still own the room when it publishes. All seat pointers become visible with
// the table, so cleanup taking the lock next can never mistake a saved table for an abandoned start.
const CREATE_LOBBY_TABLE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if not redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3], 'NX') then return 0 end
redis.call('SADD', KEYS[3], ARGV[4])
for i = 4, #KEYS do redis.call('SET', KEYS[i], ARGV[4], 'EX', ARGV[3]) end
return 1
`;

async function save(
  state: Auction2MatchState,
  options: SaveAuctionMatchStateOptions & { lobbyLockToken?: string } = {}
): Promise<Auction2MatchState> {
  // When saving under a held lock, SAVE_UNDER_LOCK checks version & ownership atomically in Redis Lua without a redundant GET.
  if (options.expectedVersion !== undefined && !options.heldLock) {
    const actual = (await load(state.matchId))?.version ?? null;
    if (actual !== options.expectedVersion) {
      throw new AuctionMatchStateStaleError(state.matchId, options.expectedVersion, actual);
    }
  }
  const saved: Auction2MatchState = { ...state, updatedAt: (options.now ?? new Date()).toISOString() };
  if (options.lobbyLockToken) {
    const created = await requireRedis().eval(CREATE_LOBBY_TABLE, {
      keys: [`lock:lobby:${saved.sourceLobbyId}`, auction2MatchStateKey(saved.matchId), AUCTION2_ACTIVE_MATCHES_KEY,
        ...humanUserIds(saved, { excludeForfeited: true }).map(auction2UserMatchKey)],
      arguments: [options.lobbyLockToken, JSON.stringify(saved), String(AUCTION2_MATCH_STATE_TTL_SECONDS), saved.matchId],
    });
    if (created !== 1) throw new AuctionMatchLockUnavailableError(saved.matchId);
    return saved;
  }
  // Listed before the match counts as over: a crash right after must not leave a finished match nobody saves.
  if (saved.phase === 'finished') await requireRedis().zAdd(AUCTION2_UNSAVED_MATCHES_KEY, { score: Date.now() + UNSAVED_FIRST_RETRY_MS, value: saved.matchId });
  await saveAuctionBlob(auction2MatchStateKey(saved.matchId), saved, saved.phase === 'finished' ? AUCTION2_UNSAVED_STATE_TTL_SECONDS : AUCTION2_MATCH_STATE_TTL_SECONDS, options);
  const wholeReaders = options.heldLock ? hasWholeReaders(saved.matchId) : Promise.resolve(true);
  try {
    if (saved.phase === 'finished') await clearIndexes(saved);
    else await index(saved);
  } catch (error) {
    // The change itself is saved: failing now would hide it from the table and leave its timers unplanned.
    // The next save writes the lists again; `markSaved` clears those of a finished match.
    if (!options.heldLock) throw error;
    logger.warn({ err: error, matchId: saved.matchId }, 'Auction 2.0: match lists not updated');
  }
  if (!await wholeReaders) patchesSuffice.add(saved);
  return saved;
}

async function withLock<T>(
  matchId: string,
  fn: (lock: { key: string; token: string }) => Promise<T>,
  op?: string,
  lockWaitMs = LOCK_ACQUIRE_WAIT_MS
): Promise<T> {
  const lockKey = auction2MatchLockKey(matchId);
  const startedAt = performance.now();
  let lock: Awaited<ReturnType<typeof acquireLockWithin>>;
  try {
    lock = await acquireLockWithin(lockKey, LOCK_TTL_MS, lockWaitMs, LOCK_ACQUIRE_STEP_MS);
  } catch (error) {
    const waitMs = Math.round(performance.now() - startedAt);
    logger.warn({ err: error, matchId, op, waitMs }, 'Auction 2.0 lock acquisition errored');
    throw error;
  }
  const waitMs = Math.round(performance.now() - startedAt);
  if (!lock.acquired || !lock.token) {
    logger.warn({ matchId, op, waitMs }, 'Auction 2.0 lock acquisition timed out');
    throw new AuctionMatchLockUnavailableError(matchId);
  }
  const acquiredAt = performance.now();
  const heartbeat = startLockHeartbeat(lockKey, lock.token, LOCK_TTL_MS);
  let failed = false;
  try {
    return await fn({ key: lockKey, token: lock.token });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const holdMs = Math.round(performance.now() - acquiredAt);
    heartbeat.stop();
    try {
      await releaseLock(lockKey, lock.token);
    } catch (releaseError) {
      logger.warn({ err: releaseError, matchId, op, waitMs, holdMs }, 'Auction 2.0 lock release failed');
    }
    if (waitMs >= SLOW_LOCK_LOG_MS || holdMs >= SLOW_LOCK_LOG_MS) {
      logger.warn({ matchId, op, waitMs, holdMs, failed }, 'Auction 2.0 slow match lock');
    }
  }
}

async function mutate<T>(
  matchId: string,
  mutator: (state: Auction2MatchState) => Auction2Mutation<T> | Promise<Auction2Mutation<T>>,
  options: { now?: () => Date; onMissingState?: () => T | Promise<T>; op?: string; lockWaitMs?: number } = {}
): Promise<T> {
  return withLock(matchId, async (lock) => {
    const loaded = await loadRaw(matchId);
    if (!loaded) {
      if (options.onMissingState) return options.onMissingState();
      throw new AuctionMatchStateNotFoundError(matchId);
    }
    const { raw, state: current } = loaded;
    const baseVersion = current.version;
    const mutation = await mutator(current);
    if (mutation.kind === 'skip') return mutation.result;
    const now = options.now?.() ?? new Date();
    const presenceFence = mutation.presenceFence
      ? { key: auction2PresenceKey(mutation.presenceFence.matchId, mutation.presenceFence.userId), expected: mutation.presenceFence.expected }
      : undefined;
    let saved: Auction2MatchState;
    try {
      saved = await save(
        { ...mutation.state, matchId, version: baseVersion + 1 },
        { expectedVersion: baseVersion, heldLock: { ...lock, version: baseVersion }, presenceFence, now }
      );
    } catch (error) {
      if (error instanceof AuctionPresenceChangedError) {
        return mutation.onPresenceChanged ? mutation.onPresenceChanged() : (null as T);
      }
      throw error;
    }
    replacedRaw.set(saved, raw);
    return mutation.map(saved);
  }, options.op, options.lockWaitMs);
}

function before(saved: Auction2MatchState): Auction2MatchState | undefined {
  const cached = replacedParsed.get(saved);
  if (cached) return cached;
  const raw = replacedRaw.get(saved);
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as Auction2MatchState;
  replacedParsed.set(saved, parsed);
  return parsed;
}

export const auction2StateStore = {
  load,
  save,
  mutate,
  /** What a state returned by `mutate` replaced; undefined for any other. */
  before,
  /** False when every page at the table reads patches: then nobody needs this saved state whole. */
  needsWhole: (saved: Auction2MatchState): boolean => !patchesSuffice.has(saved),
  addWholeReaders,
  removeWholeReader,
  bumpPresence,
  ensurePresence,
  getPresence,
  withLock,
  clearIndexes,
  clearUserMatchIndex,
  async delete(matchId: string): Promise<void> {
    const existing = await load(matchId);
    await requireRedis().del(auction2MatchStateKey(matchId));
    await clearIndexes(existing ?? matchId);
  },
  async getActiveMatchIdForUser(userId: string): Promise<string | null> {
    return requireRedis().get(auction2UserMatchKey(userId));
  },
  async markSaved(matchId: string): Promise<void> {
    const redis = requireRedis();
    // First, so that the sweep comes back for lists the finish itself could not clear.
    await clearIndexes(matchId);
    await redis.zRem(AUCTION2_UNSAVED_MATCHES_KEY, matchId);
    await redis.expire(auction2MatchStateKey(matchId), AUCTION2_MATCH_STATE_TTL_SECONDS);
  },
  async listDueUnsaved(nowMs: number, limit: number): Promise<string[]> {
    return requireRedis().zRangeByScore(AUCTION2_UNSAVED_MATCHES_KEY, 0, nowMs, { LIMIT: { offset: 0, count: limit } });
  },
  async retryUnsavedAt(matchId: string, atMs: number): Promise<void> {
    await requireRedis().zAdd(AUCTION2_UNSAVED_MATCHES_KEY, { score: atMs, value: matchId }, { XX: true });
  },
  async listActiveMatchIds(): Promise<string[]> {
    return requireRedis().sMembers(AUCTION2_ACTIVE_MATCHES_KEY);
  },
};
