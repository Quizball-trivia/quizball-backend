import { checkOnlineTables } from '../../modules/online/online-boot.js';
import { flairForMatch } from '../../modules/badges/badges.flair.js';
import { createHash } from 'node:crypto';
import { config } from '../../core/config.js';
import { socketIpBucket } from '../socket-auth.js';
import { logger } from '../../core/logger.js';
import { allowGuestOperation } from '../../modules/guest/guest-rate-limit.js';
import { dealFor, seatTable } from '../../modules/online/online-formation.js';
import { seatOnlineTable } from '../../modules/online/online-tables.js';
import { onlineQueueRepo, type Bucket, type RoomSearchRow } from '../../modules/online/online-queue.repo.js';
import { BOT_RETRY_MS, humanOnlyMs, onlineGame, onlineTable, sampleBotJoinMs, SEARCH_OFFLINE_GRACE_MS, TABLE_QUEUE, type OnlineGame, type OnlineTable } from '../../modules/online/online.registry.js';
import { closestTo, elosOf } from '../../modules/matchmaking/opponent-pick.js';
import { START_MMR } from '../../modules/rank/rank.formula.js';
import type { RatedSource } from '../../modules/rank/rank.types.js';
import { isRankedAdmissionOn } from '../../modules/rank/rank.games.js';
import { rankLayerKnown, rankLayerReady } from '../../modules/rank/rank.db.js';
import { rankRepo } from '../../modules/rank/rank.repo.js';
import { rankService } from '../../modules/rank/rank.service.js';
import { rankSettleService } from '../../modules/rank/rank.settle.js';
import { isRoomGameEnabled } from '../../modules/room/room.config.js';
import { roomService } from '../../modules/room/room.service.js';
import { asRoomLocale, RoomError, type RoomGameId } from '../../modules/room/room.types.js';
import { acquireLock, releaseLock } from '../locks.js';
import { getRedisClient } from '../redis.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { RoomSearchStatePayload } from '../socket.types.js';
import { roomRealtimeService } from './room-realtime.service.js';
import { ROOM_QUEUE_USER_MAP_KEY, userSessionGuardService } from './user-session-guard.service.js';

/**
 * The ranked 1v1 queue of every room game with an entry in ONLINE_GAMES. A search is a Postgres row; a pass (every
 * second, and on every start) pairs the two oldest searches of a queue, and gives a lone search a roster bot once its
 * human-only window (10 s) and its own random further wait (0–30 s, fixed when it started) are over. Who gets a seat is
 * decided in one transaction (see seatTable); this service finds candidates, deals content, and tells the players.
 */
const QUEUE = 'ranked';
const FORM_LOCK_MS = 10_000;
const PASS_MS = 1_000;
/** One pass works this long at most (inside the formation lock's lease); what is left waits for the next pass. */
const PASS_BUDGET_MS = 5_000;
/** Two searches with no content both can play are not tried again together for this long. */
const INCOMPATIBLE_MS = 30_000;
/** With admission off on this replica, a waiting search is ended only once it is older than any wait for an opponent (and a few bot retries) could be. */
const closedGraceMs = (): number => humanOnlyMs() + config.ONLINE_BOT_JOIN_MAX_MS + 30_000;

const iso = (d: Date) => d.toISOString();
/** The search's address bucket, hashed (a review signal for two seats sharing it; the address itself is not kept). */
function ipHashOf(socket: QuizballSocket): string | null {
  try {
    const bucket = socketIpBucket(socket);
    return bucket && bucket !== 'unknown' ? createHash('sha256').update(`room-queue:${bucket}`).digest('hex').slice(0, 32) : null;
  } catch {
    return null;
  }
}
const HINT_CLEAR_SCRIPT = `if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then return redis.call('HDEL', KEYS[1], ARGV[1]) end return 0`;
const bucketOf = (cfg: OnlineGame, engineVersion: number): Bucket => ({ game: cfg.game, queue: QUEUE, engineVersion, optionsKey: cfg.optionsKey });
const tableBucketOf = (cfg: OnlineTable, engineVersion: number): Bucket => ({ game: cfg.game, queue: TABLE_QUEUE, engineVersion, optionsKey: cfg.optionsKey });
const engineVersionOf = (cfg: Pick<OnlineGame, 'engine' | 'options'>): number => cfg.engine.versionFor?.(cfg.engine.parseOptions(cfg.options ?? null) as never) ?? cfg.engine.version;

/** The session guard reads a player's open search from this Redis hint (one hash read on its hot path, like every
 *  other queue); Postgres stays the truth, so a lost entry only means the guard sees one search less. */
async function hintSet(userId: string, searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isOpen) await redis.hSet(ROOM_QUEUE_USER_MAP_KEY, userId, searchId).catch(() => undefined);
}
async function hintClear(userId: string, searchId: string | null): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  try {
    // Compare and delete in one step: a newer search's hint written in between is never removed.
    if (searchId === null) await redis.hDel(ROOM_QUEUE_USER_MAP_KEY, userId);
    else await redis.eval(HINT_CLEAR_SCRIPT, { keys: [ROOM_QUEUE_USER_MAP_KEY], arguments: [userId, searchId] });
  } catch { /* best effort: the guard only reads it */ }
}

/** A cancel of a search that is not there (yet): a start of that id still in flight must not queue after it. */
const cancelFenceKey = (userId: string, searchId: string) => `room_queue:cancelled:${userId}:${searchId}`;
async function fenceCancelled(userId: string, searchId: string): Promise<void> {
  const redis = getRedisClient();
  if (redis?.isOpen) await redis.set(cancelFenceKey(userId, searchId), '1', { EX: 60 }).catch(() => undefined);
}
async function wasCancelled(userId: string, searchId: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  return (await redis.exists(cancelFenceKey(userId, searchId)).catch(() => 0)) === 1;
}

function stateOf(row: RoomSearchRow, now: Date): RoomSearchStatePayload {
  return {
    state: row.status === 'seated' ? 'found' : row.status === 'searching' ? 'searching' : 'idle',
    searchId: row.id, game: row.game, createdAt: iso(row.created_at), serverNow: iso(now),
    ...(row.match_id ? { matchId: row.match_id } : {}),
    ...(row.status === 'expired' || row.status === 'cancelled' ? { reason: (row.reason ?? row.status) as RoomSearchStatePayload['reason'] } : {}),
  };
}

const emit = (io: QuizballServer, userId: string, payload: RoomSearchStatePayload) => io.to(`user:${userId}`).emit('room:search_state', payload);

/**
 * The other seat for the found moment, and (Season 3) both seats' flair. Read for the match's member seats, the same
 * set (and so the same cached read) as the match's first snapshot; a slow or failed read shows none.
 */
async function foundSeats(matchId: string, self: Pick<RoomSearchRow, 'user_id' | 'is_guest' | 'queue'>): Promise<Pick<RoomSearchStatePayload, 'opponent' | 'opponents' | 'selfFlair'>> {
  const table = self.queue === TABLE_QUEUE;
  const others = table
    ? await onlineQueueRepo.opponentsOf(matchId, self.user_id).catch(() => [])
    : await onlineQueueRepo.opponentOf(matchId, self.user_id).then((o) => (o ? [o] : []), () => []);
  if (others.length === 0) return {};
  const members = [...(self.is_guest ? [] : [self.user_id]), ...others.filter((o) => !o.isGuest).map((o) => o.userId)];
  const flair = await flairForMatch(matchId, members).catch(() => null);
  // No pins here (the VS draws frame and title only): computer seats never have any, so they would set one apart.
  const shown = (userId: string) => ({ ...flair!.get(userId)!, pins: [] });
  const withFlair = others.map((o) => (flair?.has(o.userId) ? { ...o, flair: shown(o.userId) } : o));
  return {
    opponent: withFlair[0],
    ...(table ? { opponents: withFlair } : {}),
    ...(flair?.has(self.user_id) ? { selfFlair: shown(self.user_id) } : {}),
  };
}

async function emitFound(io: QuizballServer, row: Pick<RoomSearchRow, 'id' | 'user_id' | 'game' | 'is_guest' | 'queue'>, matchId: string): Promise<void> {
  const seats = await foundSeats(matchId, row);
  emit(io, row.user_id, { state: 'found', searchId: row.id, game: row.game, matchId, serverNow: iso(new Date()), ...seats });
}

/** Whether the player still has a socket. A slow or failing adapter answers "yes" after a second (never drops a search). */
async function hasLiveSocket(io: QuizballServer, userId: string): Promise<boolean> {
  try {
    const sockets = await Promise.race([
      io.in(`user:${userId}`).fetchSockets(),
      new Promise<null>((resolve) => { setTimeout(() => resolve(null), 1_000).unref?.(); }),
    ]);
    return sockets === null || sockets.length > 0;
  } catch {
    return true;
  }
}

const incompatible = new Map<string, number>();
const pairKey = (a: string, b: string) => [a, b].sort().join(':');
const areIncompatible = (a: string, b: string) => (incompatible.get(pairKey(a, b)) ?? 0) > Date.now();
function markIncompatible(a: string, b: string): void {
  incompatible.set(pairKey(a, b), Date.now() + INCOMPATIBLE_MS);
  if (incompatible.size > 2_000) for (const [key, until] of incompatible) if (until <= Date.now()) incompatible.delete(key);
}

type Formed = 'formed' | 'retry' | 'failed' | 'no_content';

/**
 * One table: the people re-checked under their session locks (nothing else since the search: another queue, a match, a
 * lobby that went live), the content dealt, then the seating transaction. Told after the locks are released.
 */
async function form(io: QuizballServer, cfg: OnlineGame, bucket: Bucket, searches: RoomSearchRow[], withBot: boolean, held: ReadonlySet<string>): Promise<Formed> {
  const users = searches.map((s) => s.user_id);
  let announce: (() => Promise<void>) | null = null;
  const outcome = await userSessionGuardService.withUserSessionLocks(users, async (): Promise<Formed> => {
    for (const s of searches) {
      const st = await userSessionGuardService.resolveState(s.user_id);
      const elsewhere = st.state === 'CORRUPT_MULTI_STATE' || st.activeMatchId || st.activeDuel || st.primaryLobbyStatus === 'active' || (st.queueSearchId !== null && st.queueSearchId !== s.id);
      if (elsewhere || (await userSessionGuardService.pairingInFlight(s.user_id))) {
        for (const ended of await onlineQueueRepo.expire([s.id], 'unavailable')) {
          await hintClear(ended.user_id, ended.id);
          emit(io, ended.user_id, { state: 'idle', searchId: ended.id, game: cfg.game, reason: 'unavailable', serverNow: iso(new Date()) });
        }
        return 'retry';
      }
    }
    try {
      const dealt = await dealFor(cfg, searches.map((s) => ({ userId: s.user_id, isGuest: s.is_guest, locale: s.locale })), 2);
      const seated = await seatTable({ cfg, bucket, searches, withBot, dealt, engineVersion: dealt.engineVersion, incompatible: held });
      if ('refused' in seated) {
        if (seated.refused === 'no_bot') await onlineQueueRepo.deferBot(searches[0].id, BOT_RETRY_MS);
        if (seated.refused === 'closed') {
          for (const ended of await onlineQueueRepo.expire(searches.map((s) => s.id), 'unavailable')) {
            await hintClear(ended.user_id, ended.id);
            emit(io, ended.user_id, { state: 'idle', searchId: ended.id, game: cfg.game, reason: 'unavailable', serverNow: iso(new Date()) });
          }
        }
        return 'retry';
      }
      for (const s of searches) await hintClear(s.user_id, s.id);
      logger.info({ game: cfg.game, matchId: seated.effects.matchId, humans: users.length, bot: withBot }, 'Online table formed');
      const effects = seated.effects;
      announce = async () => {
        try {
          await Promise.all(searches.map((s) => emitFound(io, s, effects.matchId)));
          roomRealtimeService.markChanged(effects.userIds);
          await roomRealtimeService.announce(io, effects, cfg.game, effects.engineVersion);
          // The opponent's "ready" reaches the player when its moment comes, as a person's would.
          // When the computer seat's ready moment comes the gate is looked at again: the match starts if the player is
          // ready too, otherwise the player sees the opponent ready, as with a person. (Lost with a restart: the gate's
          // own deadline then starts the match.)
          if (seated.botReadyInMs !== null) {
            setTimeout(() => {
              void roomService.recheckGate(effects.matchId)
                .then((next) => roomRealtimeService.deliver(io, next ?? { ...effects, timer: null }))
                .catch(() => undefined);
            }, seated.botReadyInMs + 60).unref?.();
          }
        } catch (error) {
          logger.warn({ err: error, matchId: effects.matchId }, 'Online table delivery hiccup (resync and sync repair it)');
        }
      };
      return 'formed';
    } catch (error) {
      if (error instanceof RoomError && error.code === 'room_pool_short') return 'no_content';
      for (const ended of await onlineQueueRepo.strike(searches.map((s) => s.id))) {
        if (ended.status !== 'expired') continue;
        await hintClear(ended.user_id, ended.id);
        emit(io, ended.user_id, { state: 'idle', searchId: ended.id, game: cfg.game, reason: 'unavailable', serverNow: iso(new Date()) });
      }
      logger.warn({ err: error instanceof RoomError ? error.message : error, game: cfg.game, users }, 'Online table could not form');
      return 'failed';
    }
  }, { waitMs: 1_200 });
  if (announce) await (announce as () => Promise<void>)();
  return outcome ?? 'retry';
}

/** A queue's searches still waiting with a screen open; those past their time or long without a screen end here. */
async function sweepBucket(io: QuizballServer, game: string, bucket: Bucket): Promise<{ live: RoomSearchRow[]; now: Date }> {
  const { rows, now } = await onlineQueueRepo.bucket(bucket);
  const live: RoomSearchRow[] = [];
  const expired: string[] = [];
  const offline: string[] = [];
  // Every player's presence is asked at once (a slow adapter costs the pass one second in all, not one per player).
  const current = rows.filter((r) => r.expires_at > now);
  const present = await Promise.all(current.map((r) => hasLiveSocket(io, r.user_id)));
  for (const r of rows) if (r.expires_at <= now) expired.push(r.id);
  current.forEach((r, i) => {
    if (present[i]) live.push(r);
    else if (now.getTime() - r.seen_at.getTime() > SEARCH_OFFLINE_GRACE_MS) offline.push(r.id);
  });
  await onlineQueueRepo.touch(live.map((r) => r.id));
  for (const [ids, reason] of [[expired, 'no_opponent'], [offline, 'offline']] as const) {
    for (const e of await onlineQueueRepo.expire(ids, reason)) {
      await hintClear(e.user_id, e.id);
      emit(io, e.user_id, { state: 'idle', searchId: e.id, game, reason, serverNow: iso(now) });
    }
  }
  return { live, now };
}

/** Switched off with people waiting: searches older than any wait for an opponent end instead of waiting for nothing. */
async function endStale(io: QuizballServer, game: string, live: RoomSearchRow[], now: Date): Promise<void> {
  // Only searches older than the longest wait: while a switch is rolling out, a replica that already has it off leaves
  // fresh searches to the replicas that still serve them.
  const stale = live.filter((r) => now.getTime() - r.created_at.getTime() > closedGraceMs()).map((r) => r.id);
  for (const e of await onlineQueueRepo.expire(stale, 'unavailable')) {
    await hintClear(e.user_id, e.id);
    emit(io, e.user_id, { state: 'idle', searchId: e.id, game, reason: 'unavailable', serverNow: iso(now) });
  }
}

/** One queue: end what ran out or whose player left, pair people oldest first, then a bot for whoever is due one. */
async function formBucket(io: QuizballServer, cfg: OnlineGame, bucket: Bucket): Promise<void> {
  const startedAt = Date.now();
  const inBudget = () => Date.now() - startedAt < PASS_BUDGET_MS;
  const { live, now } = await sweepBucket(io, cfg.game, bucket);
  const open = !(await rankRepo.openSeason()) || !isRankedAdmissionOn(cfg.rankKey) || !isRoomGameEnabled(cfg.game) ? [] : live;
  if (open.length === 0 && live.length > 0) {
    // Switched off (or the season closed) with people waiting.
    await endStale(io, cfg.game, live, now);
    return;
  }
  const done = new Set<string>();
  const waiting = () => open.filter((r) => !done.has(r.id));
  // People first: whoever waited longest gets the closest Elo among those waiting. A pair with no content both can play
  // is left for other partners (or their bots).
  const elos = open.length > 2 ? await elosOf(open.map((r) => r.user_id), cfg.rankKey).catch(() => new Map<string, number>()) : new Map<string, number>();
  const eloOf = (r: RoomSearchRow) => elos.get(r.user_id) ?? START_MMR;
  for (let guard = 0; guard < 40 && inBudget(); guard += 1) {
    const queue = waiting();
    let pair: [RoomSearchRow, RoomSearchRow] | null = null;
    for (let i = 0; i < queue.length && !pair; i += 1) {
      const partners = queue.slice(i + 1).filter((r) => !areIncompatible(queue[i].id, r.id));
      const closest = closestTo(eloOf(queue[i]), partners.map((row) => ({ row, elo: eloOf(row) })));
      if (closest) pair = [queue[i], closest.row];
    }
    if (!pair) break;
    const result = await form(io, cfg, bucket, pair, false, new Set());
    if (result === 'no_content') markIncompatible(pair[0].id, pair[1].id);
    else pair.forEach((s) => done.add(s.id));
  }
  for (const lone of waiting()) {
    if (!inBudget()) break;
    if (now < lone.bot_join_at) continue;
    // Searches this one cannot share content with do not hold its bot back.
    const held = new Set(open.filter((o) => o.id !== lone.id && areIncompatible(o.id, lone.id)).map((o) => o.id));
    const result = await form(io, cfg, bucket, [lone], true, held);
    done.add(lone.id);
    if (result === 'no_content') {
      // Nothing in the pool for this player at all: the search ends rather than waiting for its TTL.
      for (const e of await onlineQueueRepo.expire([lone.id], 'unavailable')) {
        await hintClear(e.user_id, e.id);
        emit(io, e.user_id, { state: 'idle', searchId: e.id, game: cfg.game, reason: 'unavailable', serverNow: iso(now) });
      }
    }
  }
}

const endSearches = async (io: QuizballServer, game: string, ids: string[], reason: 'unavailable'): Promise<void> => {
  for (const ended of await onlineQueueRepo.expire(ids, reason)) {
    await hintClear(ended.user_id, ended.id);
    emit(io, ended.user_id, { state: 'idle', searchId: ended.id, game, reason, serverNow: iso(new Date()) });
  }
};

/**
 * One table of several seats: the group re-checked under its people's session locks (someone busy elsewhere drops out
 * and the rest sit down), the content dealt, then the seating transaction (see seatOnlineTable). `fill`: the oldest
 * search's wait is over, so computer players take the empty seats.
 */
async function formTable(io: QuizballServer, cfg: OnlineTable, bucket: Bucket, group: RoomSearchRow[], fill: boolean): Promise<Formed> {
  let announce: (() => Promise<void>) | null = null;
  const outcome = await userSessionGuardService.withUserSessionLocks(group.map((s) => s.user_id), async (): Promise<Formed> => {
    const free: RoomSearchRow[] = [];
    for (const s of group) {
      const st = await userSessionGuardService.resolveState(s.user_id);
      const elsewhere = st.state === 'CORRUPT_MULTI_STATE' || st.activeMatchId || st.activeDuel || st.primaryLobbyStatus === 'active' || (st.queueSearchId !== null && st.queueSearchId !== s.id);
      if (elsewhere || (await userSessionGuardService.pairingInFlight(s.user_id))) await endSearches(io, cfg.game, [s.id], 'unavailable');
      else free.push(s);
    }
    if (free.length === 0 || (free.length < cfg.seats && !fill)) return 'retry';
    try {
      const engineVersion = engineVersionOf(cfg);
      const dealt = await dealFor(cfg, free.map((s) => ({ userId: s.user_id, isGuest: s.is_guest, locale: s.locale })), cfg.seats, false);
      const seated = await seatOnlineTable({ cfg, bucket, searchIds: free.map((s) => s.id), fill, dealt, engineVersion: dealt.engineVersion ?? engineVersion });
      if ('refused' in seated) {
        if (seated.refused === 'no_bot') await onlineQueueRepo.deferBot(free[0].id, BOT_RETRY_MS);
        if (seated.refused === 'closed') await endSearches(io, cfg.game, free.map((s) => s.id), 'unavailable');
        return 'retry';
      }
      const sat = free.filter((s) => seated.seatedIds.includes(s.id));
      for (const s of sat) await hintClear(s.user_id, s.id);
      logger.info({ game: cfg.game, matchId: seated.effects.matchId, humans: sat.length, seats: cfg.seats }, 'Online table formed');
      const effects = seated.effects;
      announce = async () => {
        try {
          await Promise.all(sat.map((s) => emitFound(io, s, effects.matchId)));
          roomRealtimeService.markChanged(effects.userIds);
          await roomRealtimeService.announce(io, effects, cfg.game, effects.engineVersion);
          // Once the last computer seat is ready the gate is looked at again (lost with a restart: the gate's own
          // deadline then starts the match).
          if (seated.botReadyInMs !== null) {
            setTimeout(() => {
              void roomService.recheckGate(effects.matchId)
                .then((next) => roomRealtimeService.deliver(io, next ?? { ...effects, timer: null }))
                .catch(() => undefined);
            }, seated.botReadyInMs + 60).unref?.();
          }
        } catch (error) {
          logger.warn({ err: error, matchId: effects.matchId }, 'Online table delivery hiccup (resync and sync repair it)');
        }
      };
      return 'formed';
    } catch (error) {
      if (error instanceof RoomError && error.code === 'room_pool_short') return 'no_content';
      for (const ended of await onlineQueueRepo.strike(free.map((s) => s.id))) {
        if (ended.status !== 'expired') continue;
        await hintClear(ended.user_id, ended.id);
        emit(io, ended.user_id, { state: 'idle', searchId: ended.id, game: cfg.game, reason: 'unavailable', serverNow: iso(new Date()) });
      }
      logger.warn({ err: error instanceof RoomError ? error.message : error, game: cfg.game }, 'Online table could not form');
      return 'failed';
    }
  }, { waitMs: 1_200 });
  if (announce) await (announce as () => Promise<void>)();
  return outcome ?? 'retry';
}

/**
 * A table queue: people oldest first, a table at a time. A full table of people sits down at once; otherwise, once the
 * oldest search's wait is over (its human-only window and its own random further wait), whoever is waiting sits down
 * with computer players in the empty seats.
 */
async function formTableBucket(io: QuizballServer, cfg: OnlineTable, bucket: Bucket): Promise<void> {
  const startedAt = Date.now();
  const { live, now } = await sweepBucket(io, cfg.game, bucket);
  if (!isRoomGameEnabled(cfg.game)) {
    await endStale(io, cfg.game, live, now);
    return;
  }
  let queue = live;
  for (let guard = 0; guard < 20 && queue.length > 0 && Date.now() - startedAt < PASS_BUDGET_MS; guard += 1) {
    const group = queue.slice(0, cfg.seats);
    const fill = now >= group[0].bot_join_at;
    if (group.length < cfg.seats && !fill) break;
    const result = await formTable(io, cfg, bucket, group, fill);
    if (result === 'no_content') {
      // Nothing in the pool for these players: their searches end rather than waiting for their time limit.
      await endSearches(io, cfg.game, group.map((s) => s.id), 'unavailable');
    }
    if (result === 'retry' || result === 'failed') break;
    queue = queue.slice(group.length);
  }
  announceSeated(io, bucket, queue, cfg.seats, now);
}

/**
 * Searches still waiting, told how many people their table would seat now (theirs, in arrival order, `seats` at a
 * time): the screen fills its chairs as people join. A count only, sent when it changes; a computer seat never counts.
 * Kept per bucket and replaced every pass, so ended searches drop out.
 */
const lastSeated = new Map<string, Map<string, number>>();
function announceSeated(io: QuizballServer, bucket: Bucket, waiting: RoomSearchRow[], seats: number, now: Date): void {
  const key = `${bucket.game}:${bucket.queue}:${bucket.engineVersion}:${bucket.optionsKey}`;
  const before = lastSeated.get(key);
  const after = new Map<string, number>();
  waiting.forEach((row, i) => {
    const seated = Math.min(seats, waiting.length - Math.floor(i / seats) * seats);
    after.set(row.id, seated);
    if (before?.get(row.id) !== seated) emit(io, row.user_id, { ...stateOf(row, now), seated });
  });
  if (after.size > 0) lastSeated.set(key, after);
  else lastSeated.delete(key);
}
const seatedOf = (searchId: string): number | undefined => {
  for (const seated of lastSeated.values()) if (seated.has(searchId)) return seated.get(searchId);
  return undefined;
};

/**
 * Queues the player's search in `spec`'s queue (a reload re-attaches to its own search; a search of another queue is
 * replaced) and tells the screen where it stands. True when a search is waiting or seated: the caller runs a pass.
 */
async function queueSearch(io: QuizballServer, socket: QuizballSocket, data: { searchId: string; locale?: string; resume?: boolean }, spec: { bucket: Bucket; optionsKey: string; ttlMs: number }): Promise<boolean> {
  const userId = socket.data.user.id;
  const isGuest = socket.data.user.is_guest === true;
  const refuse = (code: string) => socket.emit('room:error', { code, message: code });
  const result = await userSessionGuardService.withUserSessionLock(userId, async () => {
    // A table this player was seated at and that is still live: the screen is told where it is (reload, race).
    const seated = await onlineQueueRepo.liveSeated(userId);
    if (seated) return { row: seated };
    if (await roomService.liveMatchFor(userId)) return { blocked: 'room_already_playing' as const };
    const existing = await onlineQueueRepo.openSearch(userId);
    // A reload re-attaches to its own search; a search of another game is replaced.
    if (existing && existing.game === spec.bucket.game && existing.options_key === spec.optionsKey && existing.engine_version === spec.bucket.engineVersion && existing.queue === spec.bucket.queue) {
      await hintSet(userId, existing.id);
      return { row: existing };
    }
    const prepared = await userSessionGuardService.prepareForQueueJoin(io, userId, 'room', { explicitJoin: !data.resume, preserveWaitingLobbies: data.resume === true });
    if (!prepared.ok) {
      userSessionGuardService.emitBlocked(socket, { reason: prepared.reason ?? 'ACTIVE_MATCH', message: prepared.message ?? 'You are already in an active session', operation: 'room:search_start', stateSnapshot: prepared.snapshot });
      return { blocked: 'session' as const };
    }
    if (existing && data.resume) {
      // Searched in another tab since: only a press replaces it.
      userSessionGuardService.emitBlocked(socket, { reason: 'QUEUE_UNAVAILABLE', message: 'You are already searching for another game', operation: 'room:search_start', stateSnapshot: prepared.snapshot });
      return { blocked: 'session' as const };
    }
    if (existing) { await onlineQueueRepo.cancel(userId, existing.id, 'cancelled'); await hintClear(userId, existing.id); }
    // Cancelled while it waited for the lock (the screen is gone): it never queues.
    if (await wasCancelled(userId, data.searchId)) return { blocked: 'cancelled' as const };
    // Budgets on rated starts: a guest's are counted per guest (session minting is limited per IP elsewhere).
    if (isGuest && !(await allowGuestOperation(userId, 'rated_search'))) return { blocked: 'room_queue_rate_limited' as const };
    const row = await onlineQueueRepo.insert({
      id: data.searchId, userId, bucket: spec.bucket, isGuest, locale: asRoomLocale(data.locale) ?? null, ipHash: ipHashOf(socket),
      humanOnlyMs: humanOnlyMs(), botJoinMs: sampleBotJoinMs(), ttlMs: spec.ttlMs,
    });
    // Cancelled while it was being queued (the cancel could not see the row yet): it ends here, before anyone is seated with it.
    if (row && (await wasCancelled(userId, data.searchId))) {
      await onlineQueueRepo.cancel(userId, row.id);
      return { blocked: 'cancelled' as const };
    }
    if (row) await hintSet(userId, row.id);
    return row ? { row } : { blocked: 'search_id_taken' as const };
  }, { waitMs: 1_200 });
  if (result === null) { refuse('room_search_busy'); return false; }
  if (!('row' in result) || !result.row) {
    if (result.blocked === 'cancelled') emit(io, userId, { state: 'idle', searchId: data.searchId, game: spec.bucket.game, reason: 'cancelled', serverNow: iso(new Date()) });
    else if (result.blocked !== 'session') refuse(result.blocked);
    return false;
  }
  const now = await onlineQueueRepo.dbNow();
  if (result.row.status === 'seated' && result.row.match_id) await emitFound(io, result.row, result.row.match_id);
  else emit(io, userId, stateOf(result.row, now));
  await userSessionGuardService.emitState(io, userId).catch(() => undefined);
  return true;
}

let passTimer: NodeJS.Timeout | null = null;
let passRunning = false;
let unsubscribe: (() => void) | null = null;

export const onlineQueueService = {
  async handleStart(io: QuizballServer, socket: QuizballSocket, data: { game: string; searchId: string; locale?: string; resume?: boolean }): Promise<void> {
    const userId = socket.data.user.id;
    const isGuest = socket.data.user.is_guest === true;
    const refuse = (code: string) => socket.emit('room:error', { code, message: code });
    const table = onlineTable(data.game);
    if (table) {
      // An unranked table needs the queue's tables (the rank layer's migrations), not an open season or ranked admission.
      if (!isRoomGameEnabled(table.game) || !(await rankLayerReady())) return void refuse('room_queue_unavailable');
      if (isGuest && !table.guests) return void refuse('room_queue_members_only');
      const engineVersion = engineVersionOf(table);
      const bucket = tableBucketOf(table, engineVersion);
      if (await queueSearch(io, socket, data, { bucket, optionsKey: table.optionsKey, ttlMs: table.searchTtlMs })) await this.formTableGame(io, table, bucket);
      return;
    }
    const cfg = onlineGame(data.game);
    if (!cfg || !isRoomGameEnabled(cfg.game) || !isRankedAdmissionOn(cfg.rankKey) || !(await rankLayerReady()) || !(await rankRepo.openSeason())) return void refuse('room_queue_unavailable');
    if (isGuest && !cfg.guests) return void refuse('room_queue_members_only');
    // A guest whose rank an account has claimed plays on as that account, not as the guest.
    if (isGuest && (await rankRepo.claimState(undefined, userId))) return void refuse('room_queue_signed_up');
    const engineVersion = engineVersionOf(cfg);
    const bucket = bucketOf(cfg, engineVersion);
    if (await queueSearch(io, socket, data, { bucket, optionsKey: cfg.optionsKey, ttlMs: cfg.searchTtlMs })) await this.formGame(io, cfg, bucket);
  },

  async handleCancel(io: QuizballServer, socket: QuizballSocket, data: { searchId: string | null }): Promise<void> {
    const userId = socket.data.user.id;
    if (!rankLayerKnown()) return;
    // Fenced first, then under the player's lock (the one a start holds while it queues): a start of this id still on
    // its way sees the fence or has already queued (and is cancelled here). Against a seating in flight, the cancel is an
    // update of the search's row and the row's lock decides.
    if (data.searchId) await fenceCancelled(userId, data.searchId);
    let done = false;
    for (let attempt = 0; attempt < 5 && !done; attempt += 1) {
      done = (await userSessionGuardService.withUserSessionLock(userId, async () => { await onlineQueueRepo.cancel(userId, data.searchId); return true; }, { waitMs: 1_200 })) === true;
    }
    // The player's session stayed busy (a start still queueing): the row, if it is already there, is cancelled, the
    // fence ends the start when it lands, and nothing is confirmed (the screen keeps its search and asks again).
    if (!done) {
      await onlineQueueRepo.cancel(userId, data.searchId);
      socket.emit('room:error', { code: 'room_search_busy', message: 'room_search_busy' });
      return;
    }
    const [open, seated, now] = await Promise.all([onlineQueueRepo.openSearch(userId), onlineQueueRepo.liveSeated(userId), onlineQueueRepo.dbNow()]);
    if (!open && data.searchId) await hintClear(userId, data.searchId);
    else if (!open) await hintClear(userId, null);
    // A table that formed a moment before the cancel stays formed: the player is told where it is.
    if (seated?.match_id) await emitFound(io, seated, seated.match_id);
    else if (open) emit(io, userId, stateOf(open, now)); // an older id: the newer search stands
    else emit(io, userId, { state: 'idle', searchId: data.searchId, reason: 'cancelled', serverNow: iso(now) });
    await userSessionGuardService.emitState(io, userId).catch(() => undefined);
  },

  /** A screen asks where its search stands (after a reload or a reconnect): answered to this socket only. */
  async handleSync(_io: QuizballServer, socket: QuizballSocket): Promise<void> {
    const userId = socket.data.user.id;
    if (!rankLayerKnown()) { socket.emit('room:search_state', { state: 'idle', searchId: null, serverNow: iso(new Date()) }); return; }
    const row = (await onlineQueueRepo.openSearch(userId)) ?? (await onlineQueueRepo.liveSeated(userId));
    const now = await onlineQueueRepo.dbNow();
    if (!row) { socket.emit('room:search_state', { state: 'idle', searchId: null, serverNow: iso(now) }); return; }
    if (row.status === 'searching') await onlineQueueRepo.touch([row.id]);
    const seats = row.status === 'seated' && row.match_id ? await foundSeats(row.match_id, row) : {};
    const seated = row.status === 'searching' && row.queue === TABLE_QUEUE ? seatedOf(row.id) : undefined;
    socket.emit('room:search_state', { ...stateOf(row, now), ...seats, ...(seated !== undefined ? { seated } : {}) });
  },

  /** The asker's own standing in a game (a guest's provisional one too: guests have no HTTP identity for it). */
  async handleMeGet(socket: QuizballSocket, data: { game: string }): Promise<void> {
    const cfg = onlineGame(data.game);
    if (!cfg) return;
    socket.emit('rank:me', { game: cfg.game, standing: await rankService.me(socket.data.user.id, cfg.rankKey) });
  },

  /** The asker's own result of a rated match (pending until settled). */
  async handleResultGet(socket: QuizballSocket, data: { source: RatedSource; matchId: string }): Promise<void> {
    socket.emit('rank:result', await rankService.resultFor(socket.data.user.id, data.source, data.matchId));
  },

  /** What a rated match is worth to the asker (fixed when it formed), for the versus screen. */
  async handleStakesGet(socket: QuizballSocket, data: { source: RatedSource; matchId: string }): Promise<void> {
    socket.emit('rank:stakes', await rankService.stakesFor(socket.data.user.id, data.source, data.matchId));
  },

  async formGame(io: QuizballServer, cfg: OnlineGame, bucket: Bucket): Promise<void> {
    const key = `room:mm:form:${bucket.game}:${bucket.queue}`;
    const lock = await acquireLock(key, FORM_LOCK_MS);
    if (!lock.acquired || !lock.token) return; // another replica (or pass) is forming this queue right now
    try {
      await formBucket(io, cfg, bucket);
    } catch (error) {
      logger.warn({ err: error, game: bucket.game }, 'Online queue pass failed');
    } finally {
      await releaseLock(key, lock.token).catch(() => undefined);
    }
  },

  async formTableGame(io: QuizballServer, cfg: OnlineTable, bucket: Bucket): Promise<void> {
    const key = `room:mm:form:${bucket.game}:${bucket.queue}`;
    const lock = await acquireLock(key, FORM_LOCK_MS);
    if (!lock.acquired || !lock.token) return;
    try {
      await formTableBucket(io, cfg, bucket);
    } catch (error) {
      logger.warn({ err: error, game: bucket.game }, 'Online table pass failed');
    } finally {
      await releaseLock(key, lock.token).catch(() => undefined);
    }
  },

  /** Every queue with someone waiting (a restart rebuilds everything from Postgres). */
  async pass(io: QuizballServer): Promise<void> {
    if (passRunning) return;
    passRunning = true;
    try {
      // Searches long past their time limit that nobody ended (their queue's last worker went away): ended here, whatever
      // the game or version, so no search stays open for ever.
      for (const e of await onlineQueueRepo.expireOverdue()) {
        await hintClear(e.user_id, e.id);
        emit(io, e.user_id, { state: 'idle', searchId: e.id, game: e.game, reason: 'no_opponent', serverNow: iso(new Date()) });
      }
      for (const b of await onlineQueueRepo.busyBuckets()) {
        if (b.queue === TABLE_QUEUE) {
          const table = onlineTable(b.game);
          if (table && engineVersionOf(table) === b.engineVersion && b.optionsKey === table.optionsKey) await this.formTableGame(io, table, b);
          continue;
        }
        const cfg = onlineGame(b.game);
        // A replica that cannot run this engine version leaves the queue to one that can.
        // (Nor a table this replica is not configured for: a queue's options can change with a deploy.)
        if (!cfg || engineVersionOf(cfg) !== b.engineVersion || b.queue !== QUEUE || b.optionsKey !== cfg.optionsKey) continue;
        await this.formGame(io, cfg, b);
      }
    } catch (error) {
      logger.warn({ err: error }, 'Online queue pass failed');
    } finally {
      passRunning = false;
    }
  },

  /** A rated room match ended: settle it now (the reconciler is the safety net) and tell its players. */
  onRoomFinished(matchId: string): void {
    void rankSettleService.settle('room', matchId);
  },

  start(io: QuizballServer): void {
    if (passTimer) return;
    void rankLayerReady();
    // Configured tables are checked once the content can be read (tried again each minute until then).
    // Checked again every ten minutes: the active pack can change while the server runs.
    const check = () => void checkOnlineTables().then((state) => { setTimeout(check, state === 'unknown' ? 60_000 : 600_000).unref?.(); }, () => undefined);
    check();
    passTimer = setInterval(() => { if (rankLayerKnown()) void this.pass(io); else void rankLayerReady(); }, PASS_MS);
    passTimer.unref?.();
    rankSettleService.start();
    unsubscribe = rankSettleService.onSettled((settled) => {
      for (const userId of settled.userIds) {
        void rankService.resultFor(userId, settled.source, settled.matchId)
          .then((result) => { io.to(`user:${userId}`).emit('rank:result', result); })
          .catch((error) => logger.warn({ err: error, matchId: settled.matchId }, 'Rank result could not be delivered (the screen asks again)'));
      }
    });
  },

  /** Seats no more players from the shared queue; rank results of games that end here still go out. */
  stopTaking(): void {
    if (passTimer) clearInterval(passTimer);
    passTimer = null;
  },

  stop(): void {
    if (passTimer) clearInterval(passTimer);
    passTimer = null;
    unsubscribe?.();
    unsubscribe = null;
    rankSettleService.stop();
  },
};

export type { RoomGameId };
