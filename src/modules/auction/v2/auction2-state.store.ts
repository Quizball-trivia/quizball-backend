import { logger } from '../../../core/logger.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../../../realtime/locks.js';
import { getRedisClient } from '../../../realtime/redis.js';
import {
  AuctionMatchLockUnavailableError,
  AuctionMatchStateNotFoundError,
  AuctionMatchStateStaleError,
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
const LOCK_ACQUIRE_STEP_MS = 40;
export const AUCTION2_ACTIVE_MATCHES_KEY = 'auction2:matches:active';

export const auction2MatchStateKey = (matchId: string) => `auction2:match:${matchId}`;
export const auction2MatchLockKey = (matchId: string) => `lock:auction2:match:${matchId}`;
export const auction2UserMatchKey = (userId: string) => `auction2:user:${userId}:match`;

export type Auction2Mutation<T> =
  | { kind: 'save'; state: Auction2MatchState; map: (saved: Auction2MatchState) => T }
  | { kind: 'skip'; result: T };

export const saveAuction2 = <T>(
  state: Auction2MatchState,
  map: (saved: Auction2MatchState) => T
): Auction2Mutation<T> => ({ kind: 'save', state, map });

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

async function load(matchId: string): Promise<Auction2MatchState | null> {
  const raw = await requireRedis().get(auction2MatchStateKey(matchId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Auction2MatchState;
  } catch (error) {
    logger.error({ error, matchId }, 'Failed to parse auction 2.0 match state');
    return null;
  }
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
  if (options.expectedVersion !== undefined) {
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
  await saveAuctionBlob(auction2MatchStateKey(saved.matchId), saved, AUCTION2_MATCH_STATE_TTL_SECONDS, options.claimKey);
  if (saved.phase === 'finished') await clearIndexes(saved);
  else await index(saved);
  return saved;
}

async function withLock<T>(matchId: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = auction2MatchLockKey(matchId);
  const deadline = Date.now() + LOCK_ACQUIRE_WAIT_MS;
  let lock = await acquireLock(lockKey, LOCK_TTL_MS);
  while ((!lock.acquired || !lock.token) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LOCK_ACQUIRE_STEP_MS));
    lock = await acquireLock(lockKey, LOCK_TTL_MS);
  }
  if (!lock.acquired || !lock.token) throw new AuctionMatchLockUnavailableError(matchId);
  const heartbeat = startLockHeartbeat(lockKey, lock.token, LOCK_TTL_MS);
  try {
    return await fn();
  } finally {
    heartbeat.stop();
    await releaseLock(lockKey, lock.token);
  }
}

async function mutate<T>(
  matchId: string,
  mutator: (state: Auction2MatchState) => Auction2Mutation<T> | Promise<Auction2Mutation<T>>,
  options: { now?: () => Date; onMissingState?: () => T | Promise<T> } = {}
): Promise<T> {
  return withLock(matchId, async () => {
    const current = await load(matchId);
    if (!current) {
      if (options.onMissingState) return options.onMissingState();
      throw new AuctionMatchStateNotFoundError(matchId);
    }
    const mutation = await mutator(JSON.parse(JSON.stringify(current)) as Auction2MatchState);
    if (mutation.kind === 'skip') return mutation.result;
    const now = options.now?.() ?? new Date();
    const saved = await save(
      { ...mutation.state, matchId, version: current.version + 1 },
      { expectedVersion: current.version, now }
    );
    return mutation.map(saved);
  });
}

export const auction2StateStore = {
  load,
  save,
  mutate,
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
  async listActiveMatchIds(): Promise<string[]> {
    return requireRedis().sMembers(AUCTION2_ACTIVE_MATCHES_KEY);
  },
};
