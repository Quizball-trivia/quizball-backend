import { logger } from '../../core/logger.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../../realtime/locks.js';
import { getRedisClient } from '../../realtime/redis.js';
import type { AuctionMatchState } from './auction-match-state.js';

export const AUCTION_MATCH_STATE_TTL_SECONDS = 2 * 60 * 60;
export const AUCTION_MATCH_LOCK_TTL_MS = 5_000;
export const AUCTION_ACTIVE_MATCHES_KEY = 'auction:matches:active';

export class AuctionStateStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class AuctionStateUnavailableError extends AuctionStateStoreError {
  constructor() {
    super('Redis is unavailable for auction match state');
  }
}

export class AuctionMatchStateNotFoundError extends AuctionStateStoreError {
  constructor(matchId: string) {
    super(`Auction match state not found: ${matchId}`);
  }
}

export class AuctionMatchStateStaleError extends AuctionStateStoreError {
  constructor(matchId: string, expectedVersion: number, actualVersion: number | null) {
    super(`Auction match state stale: ${matchId} expected version ${expectedVersion}, got ${actualVersion ?? 'missing'}`);
  }
}

export class AuctionMatchLockUnavailableError extends AuctionStateStoreError {
  constructor(matchId: string) {
    super(`Auction match lock unavailable: ${matchId}`);
  }
}

export class AuctionPresenceChangedError extends AuctionStateStoreError {
  constructor(matchId: string) {
    super(`Auction presence changed before save: ${matchId}`);
  }
}

// The initial write must observe the claim and publish the state atomically.
// Recovery fences this writer before probing both stores and refunding a debit.
const CREATE_CLAIMED_MATCH = `
local claim = redis.call('HMGET', KEYS[1], 'status', 'matchId', 'recoveryToken', 'leaseUntil')
local now = redis.call('TIME')
if claim[1] ~= 'claimed' or claim[2] ~= ARGV[1] or claim[3]
  or (tonumber(claim[4]) or 0) <= now[1] * 1000 + math.floor(now[2] / 1000) then return 0 end
return redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3], 'NX')
`;

/** The per-match lock a writer took, and the version it read under it. */
export interface AuctionHeldLock {
  key: string;
  token: string;
  version: number;
}

/** Optional atomic check that a player's presence generation has not advanced since the decision was made. */
export interface AuctionPresenceFence {
  key: string;
  expected: number;
}

// A process that stands still for longer than the lock lives comes back to write over whatever was saved meanwhile.
// So the write itself checks atomically:
//   0             -> lock lost to another owner, match deleted, or lock expired and version moved on
//  {-1, actual}   -> held lock still ours, but stored version drifted unexpectedly (reports observed version)
//  -2             -> presence generation changed (or expired/missing) before save
//   1             -> saved
const SAVE_UNDER_LOCK = `
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
local raw = redis.call('GET', KEYS[2])
if not raw then return 0 end
local actual = cjson.decode(raw).version
if actual ~= tonumber(ARGV[2]) then
  if not owner then return 0 end
  return {-1, actual}
end
if #KEYS >= 3 then
  local cur = tonumber(redis.call('GET', KEYS[3]))
  if not cur or cur ~= tonumber(ARGV[5]) then return -2 end
end
redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
return 1
`;

export async function saveAuctionBlob(
  key: string,
  state: { matchId: string },
  ttl: number,
  options: { claimKey?: string; heldLock?: AuctionHeldLock; presenceFence?: AuctionPresenceFence } = {}
) {
  const redis = requireRedis();
  const body = JSON.stringify(state);
  const { claimKey, heldLock, presenceFence } = options;
  if (heldLock) {
    const keys = presenceFence ? [heldLock.key, key, presenceFence.key] : [heldLock.key, key];
    const args = presenceFence
      ? [heldLock.token, String(heldLock.version), body, String(ttl), String(presenceFence.expected)]
      : [heldLock.token, String(heldLock.version), body, String(ttl)];
    const written = await redis.eval(SAVE_UNDER_LOCK, {
      keys,
      arguments: args,
    });
    if (Array.isArray(written) && Number(written[0]) === -1) {
      const observed = typeof written[1] === 'number' && Number.isFinite(written[1]) ? written[1] : null;
      throw new AuctionMatchStateStaleError(state.matchId, heldLock.version, observed);
    }
    if (written === -2) throw new AuctionPresenceChangedError(state.matchId);
    if (written === -1) throw new AuctionMatchStateStaleError(state.matchId, heldLock.version, null);
    if (written !== 1) throw new AuctionMatchLockUnavailableError(state.matchId);
    return;
  }
  if (!claimKey) {
    await redis.set(key, body, { EX: ttl });
    return;
  }
  const created = await redis.eval(CREATE_CLAIMED_MATCH, {
    keys: [claimKey, key],
    arguments: [state.matchId, body, String(ttl)],
  });
  if (created !== 'OK') throw new AuctionStateStoreError('Auction claim no longer owns this match');
}

export interface SaveAuctionMatchStateOptions {
  claimKey?: string;
  heldLock?: AuctionHeldLock;
  presenceFence?: AuctionPresenceFence;
  expectedVersion?: number;
  now?: Date;
}

export interface MutateAuctionMatchStateOptions<T = never> {
  now?: Date | (() => Date);
  onMissingState?: () => T;
}

export type AuctionMatchMutation<T> =
  | AuctionMatchState
  | {
    kind: 'save';
    state: AuctionMatchState;
    map: (saved: AuctionMatchState) => T;
  }
  | {
    kind: 'skip';
    result: T;
  };

export type AuctionMatchStateMutator<T = AuctionMatchState> = (
  state: AuctionMatchState
) => AuctionMatchMutation<T> | Promise<AuctionMatchMutation<T>>;

export function auctionMatchStateKey(matchId: string): string {
  return `auction:match:${matchId}`;
}

export function auctionMatchLockKey(matchId: string): string {
  return `lock:auction:match:${matchId}`;
}

export function auctionUserMatchKey(userId: string): string {
  return `auction:user:${userId}:match`;
}

export async function loadAuctionMatchState(matchId: string): Promise<AuctionMatchState | null> {
  const redis = requireRedis();
  const raw = await redis.get(auctionMatchStateKey(matchId));
  if (!raw) return null;

  try {
    return JSON.parse(raw) as AuctionMatchState;
  } catch (error) {
    logger.error({ error, matchId }, 'Failed to parse auction match state');
    return null;
  }
}

export async function saveAuctionMatchState(
  state: AuctionMatchState,
  options: SaveAuctionMatchStateOptions = {}
): Promise<AuctionMatchState> {
  if (options.expectedVersion !== undefined) {
    const existing = await loadAuctionMatchState(state.matchId);
    const actualVersion = existing?.version ?? null;
    if (actualVersion !== options.expectedVersion) {
      throw new AuctionMatchStateStaleError(state.matchId, options.expectedVersion, actualVersion);
    }
  }

  const saved = {
    ...state,
    updatedAt: (options.now ?? new Date()).toISOString(),
  };

  await saveAuctionBlob(auctionMatchStateKey(saved.matchId), saved, AUCTION_MATCH_STATE_TTL_SECONDS, options);
  if (saved.phase === 'finished') {
    await clearAuctionMatchIndexes(saved);
  } else {
    await indexAuctionMatchState(saved);
  }

  return saved;
}

export function saveAuctionMatchMutation<T>(
  state: AuctionMatchState,
  map: (saved: AuctionMatchState) => T
): Extract<AuctionMatchMutation<T>, { kind: 'save' }> {
  return { kind: 'save', state, map };
}

export function skipAuctionMatchMutation<T>(result: T): Extract<AuctionMatchMutation<T>, { kind: 'skip' }> {
  return { kind: 'skip', result };
}

export async function mutateAuctionMatchState<T = AuctionMatchState>(
  matchId: string,
  mutator: AuctionMatchStateMutator<T>,
  options: MutateAuctionMatchStateOptions<T> = {}
): Promise<T> {
  return withAuctionMatchLock(matchId, async () => {
    const current = await loadAuctionMatchState(matchId);
    if (!current) {
      if (options.onMissingState) return options.onMissingState();
      throw new AuctionMatchStateNotFoundError(matchId);
    }

    const draft = cloneAuctionMatchState(current);
    const mutation = await mutator(draft);

    if (isSkipMutation(mutation)) {
      return mutation.result;
    }

    const mutated = isSaveMutation(mutation) ? mutation.state : mutation;
    const now = resolveMutationNow(options.now);
    const next = {
      ...mutated,
      matchId,
      version: current.version + 1,
      updatedAt: now.toISOString(),
    };

    const saved = await saveAuctionMatchState(next, {
      expectedVersion: current.version,
      now,
    });
    return isSaveMutation(mutation) ? mutation.map(saved) : saved as T;
  });
}

// Concurrent timers for the same match (bot action + turn timeout + clue
// reveal land in one scheduler poll) race for this lock; a single-attempt
// acquire makes the losers fail and reschedule into the same collision next
// poll. A short bounded wait serializes them instead.
const AUCTION_MATCH_LOCK_ACQUIRE_WAIT_MS = 3_000;
const AUCTION_MATCH_LOCK_ACQUIRE_STEP_MS = 50;

export async function withAuctionMatchLock<T>(
  matchId: string,
  fn: () => Promise<T>
): Promise<T> {
  const lockKey = auctionMatchLockKey(matchId);
  const deadline = Date.now() + AUCTION_MATCH_LOCK_ACQUIRE_WAIT_MS;
  let lock = await acquireLock(lockKey, AUCTION_MATCH_LOCK_TTL_MS);
  while ((!lock.acquired || !lock.token) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, AUCTION_MATCH_LOCK_ACQUIRE_STEP_MS));
    lock = await acquireLock(lockKey, AUCTION_MATCH_LOCK_TTL_MS);
  }
  if (!lock.acquired || !lock.token) throw new AuctionMatchLockUnavailableError(matchId);
  const heartbeat = startLockHeartbeat(lockKey, lock.token, AUCTION_MATCH_LOCK_TTL_MS);
  try {
    return await fn();
  } finally {
    heartbeat.stop();
    await releaseLock(lockKey, lock.token);
  }
}

export async function deleteAuctionMatchState(matchId: string): Promise<void> {
  const redis = requireRedis();
  const existing = await loadAuctionMatchState(matchId);
  await redis.del(auctionMatchStateKey(matchId));
  await clearAuctionMatchIndexes(existing ?? matchId);
}

export async function indexAuctionMatchState(state: AuctionMatchState): Promise<void> {
  const redis = requireRedis();
  // Forfeiters are out of the match for good — never (re-)index them as active
  // participants, or a later state save would re-point auction:user:{id}:match
  // at the match they quit and block/steer their next search back into it.
  // (clearAuctionMatchIndexes still clears ALL human ids, forfeited included.)
  const humanUserIds = getHumanUserIds(state, { excludeForfeited: true });
  await redis.sAdd(AUCTION_ACTIVE_MATCHES_KEY, state.matchId);
  await Promise.all(humanUserIds.map((userId) => (
    redis.set(auctionUserMatchKey(userId), state.matchId, {
      EX: AUCTION_MATCH_STATE_TTL_SECONDS,
    })
  )));
}

export async function clearAuctionMatchIndexes(stateOrMatchId: AuctionMatchState | string): Promise<void> {
  const redis = requireRedis();
  const matchId = typeof stateOrMatchId === 'string' ? stateOrMatchId : stateOrMatchId.matchId;
  const state = typeof stateOrMatchId === 'string'
    ? await loadAuctionMatchState(matchId)
    : stateOrMatchId;
  const userKeys = state ? getHumanUserIds(state).map(auctionUserMatchKey) : [];

  await Promise.all([
    redis.sRem(AUCTION_ACTIVE_MATCHES_KEY, matchId),
    userKeys.length > 0 ? redis.del(userKeys) : Promise.resolve(0),
  ]);
}

export async function getActiveAuctionMatchIdForUser(userId: string): Promise<string | null> {
  const redis = requireRedis();
  return redis.get(auctionUserMatchKey(userId));
}

export async function clearAuctionUserMatchIndex(userId: string, expectedMatchId?: string): Promise<void> {
  const redis = requireRedis();
  const key = auctionUserMatchKey(userId);
  if (expectedMatchId) {
    const currentMatchId = await redis.get(key);
    if (currentMatchId !== expectedMatchId) return;
  }
  await redis.del(key);
}

export async function listActiveAuctionMatchIds(): Promise<string[]> {
  const redis = requireRedis();
  return redis.sMembers(AUCTION_ACTIVE_MATCHES_KEY);
}

export const auctionStateStore = {
  load: loadAuctionMatchState,
  save: saveAuctionMatchState,
  mutate: mutateAuctionMatchState,
  withLock: withAuctionMatchLock,
  delete: deleteAuctionMatchState,
  index: indexAuctionMatchState,
  clearIndexes: clearAuctionMatchIndexes,
  getActiveMatchIdForUser: getActiveAuctionMatchIdForUser,
  clearUserMatchIndex: clearAuctionUserMatchIndex,
  listActiveMatchIds: listActiveAuctionMatchIds,
};

function requireRedis() {
  const redis = getRedisClient();
  if (!redis?.isOpen) throw new AuctionStateUnavailableError();
  return redis;
}

function cloneAuctionMatchState(state: AuctionMatchState): AuctionMatchState {
  return JSON.parse(JSON.stringify(state)) as AuctionMatchState;
}

function isSaveMutation<T>(
  mutation: AuctionMatchMutation<T>
): mutation is Extract<AuctionMatchMutation<T>, { kind: 'save' }> {
  return (
    typeof mutation === 'object'
    && mutation !== null
    && 'kind' in mutation
    && mutation.kind === 'save'
  );
}

function isSkipMutation<T>(
  mutation: AuctionMatchMutation<T>
): mutation is Extract<AuctionMatchMutation<T>, { kind: 'skip' }> {
  return (
    typeof mutation === 'object'
    && mutation !== null
    && 'kind' in mutation
    && mutation.kind === 'skip'
  );
}

function resolveMutationNow(now?: Date | (() => Date)): Date {
  return typeof now === 'function' ? now() : now ?? new Date();
}

function getHumanUserIds(
  state: AuctionMatchState,
  options: { excludeForfeited?: boolean } = {}
): string[] {
  return state.seats
    .filter((seat) => !seat.isBot && seat.userId)
    .filter((seat) => !options.excludeForfeited || !seat.forfeited)
    .map((seat) => seat.userId as string);
}
