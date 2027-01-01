import { randomUUID } from 'node:crypto';
import { config } from '../../core/config.js';
import { harnessDelayMs } from '../../core/harness-timing.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { lobbiesRepo } from '../../modules/lobbies/lobbies.repo.js';
import { isKickOffQueueOpen } from '../../modules/room/room.config.js';
import { clientCanPlay } from '../../modules/room/room.registry.js';
import { ZONE_MATCH_DRAFT_VERSION, ZONE_MATCH_ITEMS_VERSION, ZONE_MATCH_PAID_VERSION } from '../../modules/room/games/zone-match/zone-match.room.js';
import { isSeason3ItemsEnabled } from '../../modules/store/game-items.js';
import { roomService } from '../../modules/room/room.service.js';
import { RoomError } from '../../modules/room/room.types.js';
import { createZoneBotUser, deleteZoneBotUser, startZoneMatchBot } from '../../modules/room/games/zone-match/zone-match.bot.js';
import { loadSeatCards } from '../../modules/room/games/zone-match/zone-match.seat-cards.js';
import { admitZoneMatchTx, zoneRankedOn, ZONE_RANK_KEY } from '../../modules/room/games/zone-match/zone-match.rank.js';
import { bindZoneBotTx, releaseZoneBot, reservePartnerZoneBot, reserveZoneBot } from '../../modules/room/games/zone-match/zone-match.roster.js';
import { isPartnerRankedPool, rankedPoolForUser } from '../../modules/partners/games/ranked/ranked-pool.js';
import { PARTNER_SAME_OPPONENT_DAILY_CAP } from '../../modules/partners/games/ranked/ranked-policy.js';
import {
  attachPartnerRankedEntriesInTx, checkPartnerRankedAdmission, countPartnerMatchesBetweenToday, partnerRankedEngine, releasePartnerRankedSearch, reservePartnerRankedPlay,
} from '../../modules/partners/games/ranked/ranked-entries.js';
import { PartnerError } from '../../modules/partners/partner-errors.js';
import { nextPair, skillAtElo } from '../../modules/matchmaking/opponent-pick.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../locks.js';
import { toCapable } from '../client-games.js';
import { getRedisClient } from '../redis.js';
import { cancelRealtimeTimer, scheduleRealtimeTimer } from '../realtime-timer-scheduler.js';
import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import type { ZoneMatchSearchStatePayload } from '../socket.types.js';
import { roomRealtimeService } from './room-realtime.service.js';
import { userSessionGuardService } from './user-session-guard.service.js';

/**
 * Zone match (Ranked 2.0 beta) matchmaking: a 1v1 queue after football grid's shape. A search waits for another
 * human; at a per-search random 10–20 s (a fixed delay reads as scripted) the durable fallback timer seats the
 * server practice bot instead. Both outcomes start an ordinary zone-match room: the queue mints a synthetic lobby
 * (ranked 1.0's reservation-anchor trick), so the room runtime, the web handoff and the reconnect pointer all work
 * unchanged. No RP: the beta queue never touches live ranked.
 *
 * A partner's players (Freecroco) search in a queue of their own (`pool`): they only ever meet each other or a bot,
 * each search holds a play reserved from the day's quota, and their matches are worth the partner's points, no Elo.
 */

const QUEUE_KEY = 'zone_match:mm:queue';
const USER_MAP_KEY = 'zone_match:mm:user';
const SEARCH_PREFIX = 'zone_match:mm:search:';
/** Per user: the start attempts a screen cancelled (hash attemptId → 1); a start of one of them never queues. */
const FENCE_PREFIX = 'zone_match:mm:fence:';
/** Per user: when an old screen last cancelled '*' (it knows no attempt id): every start received before it is void. */
const FENCE_ALL_PREFIX = 'zone_match:mm:fence_all:';
/** Per user: the last search that became a match, so a screen that missed `matched` (a reconnect) still finds it. */
const MATCHED_PREFIX = 'zone_match:mm:matched:';
const FENCE_TTL_SEC = 600;
const MATCHED_TTL_SEC = 120;
const LOCK_KEY = 'lock:zone_match:mm';
const LOCK_TTL_MS = 12_000;
const SEARCH_TTL_SEC = 180;
const MAX_SEARCH_AGE_MS = SEARCH_TTL_SEC * 1_000;
const MATCH_SCAN_LIMIT = 50;
/** A rematch's searches live only while its match is being started. */
const REMATCH_SEARCH_TTL_SEC = 30;
const FALLBACK_TIMER_KIND = 'zone_match_matchmaking_fallback' as const;
const PARTNER_TIMER_KIND = 'partner_kick_off_fallback' as const;
const timerKind = (partner: boolean) => (partner ? PARTNER_TIMER_KIND : FALLBACK_TIMER_KIND);

interface QueuedZoneSearch {
  searchId: string;
  userId: string;
  isGuest: boolean;
  queuedAt: number;
  fallbackAt: number;
  /** The start attempt (the screen's own id) that queued it; absent for a screen from before attempt ids. */
  attemptId?: string;
  /** The tab that started it: the one whose capabilities the match is started for. */
  socketId?: string;
  /** When this server received its start (an older screen's '*' cancel removes only searches started before it). */
  receivedAt?: number;
  /** The partner queue it stands in, and the play reserved for it; absent on every Quizball search. */
  pool?: string;
  playId?: string;
}

/** What a start knows about itself: the screen's attempt id (if it sent one) and when this server received it. */
/** `resume`: a reloaded page starts by itself, nobody pressed play. It never takes the player out of a waiting room. */
export interface ZoneSearchStart { attemptId?: string; receivedAt: number; resume?: boolean }

const queueKey = (pool?: string) => (pool ? `${QUEUE_KEY}:${pool}` : QUEUE_KEY);
const searchKey = (searchId: string) => `${SEARCH_PREFIX}${searchId}`;
const searchExpiresAt = (search: QueuedZoneSearch) => search.queuedAt + MAX_SEARCH_AGE_MS;
const isSearchExpired = (search: QueuedZoneSearch, now = Date.now()) => now >= searchExpiresAt(search);

const PARTNER_FALLBACK_MS = [10_000, 12_000] as const;

/** When this search gives up on humans: 10–20 s drawn per search (1 s under the test harness). */
function nextFallbackAt(search: Pick<QueuedZoneSearch, 'queuedAt' | 'pool'>, now = Date.now()): number {
  // Ranked (Season 3): the shared search rule — people only for the first window, then the bot after a further random wait.
  // A partner's players were promised an opponent after about 10 seconds.
  const [min, max] = search.pool ? PARTNER_FALLBACK_MS : zoneRankedOn()
    ? [config.ONLINE_HUMAN_ONLY_MS, config.ONLINE_HUMAN_ONLY_MS + config.ONLINE_BOT_JOIN_MAX_MS]
    : [config.ZONE_MATCH_BOT_FALLBACK_MIN_MS, config.ZONE_MATCH_BOT_FALLBACK_MAX_MS];
  const span = Math.max(0, max - min);
  const delay = min + Math.floor(Math.random() * (span + 1));
  return Math.min(search.queuedAt + MAX_SEARCH_AGE_MS, now + harnessDelayMs(delay, 1_000));
}

async function withMatchmakingLock<T>(callback: () => Promise<T>, pool?: string): Promise<T | null> {
  const key = pool ? `${LOCK_KEY}:${pool}` : LOCK_KEY;
  const lock = await acquireLock(key, LOCK_TTL_MS);
  if (!lock.acquired || !lock.token) return null;
  const heartbeat = startLockHeartbeat(key, lock.token, LOCK_TTL_MS);
  try {
    return await callback();
  } finally {
    heartbeat.stop();
    await releaseLock(key, lock.token).catch(() => {});
  }
}

async function readSearch(searchId: string): Promise<QueuedZoneSearch | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return null;
  const raw = await redis.get(searchKey(searchId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as QueuedZoneSearch;
    return parsed.searchId === searchId && typeof parsed.userId === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Queues a search, checking its cancellation in the same atomic step: a start whose attempt was cancelled (or that an
 * old screen's '*' cancel came after) never queues. 'rewrite' (a fallback pushed out) only rewrites a search that is
 * still queued and still the user's: one removed meanwhile (a cancel, a disconnect) stays removed.
 */
const WRITE_SEARCH_SCRIPT = `
if ARGV[6] == 'rewrite' then
  if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('HGET', KEYS[2], ARGV[3]) ~= ARGV[4] then return 0 end
end
if ARGV[7] ~= '' and redis.call('HEXISTS', KEYS[4], ARGV[7]) == 1 then return -1 end
if ARGV[8] ~= '' then
  local all = redis.call('GET', KEYS[5])
  if all and tonumber(all) >= tonumber(ARGV[8]) then return -1 end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
redis.call('HSET', KEYS[2], ARGV[3], ARGV[4])
redis.call('ZADD', KEYS[3], tonumber(ARGV[5]), ARGV[4])
return 1
`;

/** Takes the user's mapping away only while it names this search. */
const UNMAP_SEARCH_SCRIPT = `if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then return redis.call('HDEL', KEYS[1], ARGV[1]) end return 0`;

type WriteOutcome = 'written' | 'gone' | 'cancelled';

async function writeSearch(search: QueuedZoneSearch, mode: 'new' | 'rewrite', receivedAt?: number): Promise<WriteOutcome> {
  const redis = getRedisClient();
  if (!redis?.isOpen) throw new Error('ZONE_QUEUE_UNAVAILABLE');
  const remainingMs = searchExpiresAt(search) - Date.now();
  if (remainingMs <= 0) throw new Error('ZONE_SEARCH_EXPIRED');
  const result = await redis.eval(WRITE_SEARCH_SCRIPT, {
    keys: [searchKey(search.searchId), USER_MAP_KEY, queueKey(search.pool), `${FENCE_PREFIX}${search.userId}`, `${FENCE_ALL_PREFIX}${search.userId}`],
    arguments: [
      JSON.stringify(search), String(Math.max(1, Math.ceil(remainingMs / 1_000))), search.userId, search.searchId, String(search.queuedAt),
      mode, search.attemptId ?? '', receivedAt === undefined ? '' : String(receivedAt),
    ],
  });
  return Number(result) === 1 ? 'written' : Number(result) === -1 ? 'cancelled' : 'gone';
}

/** The start was cancelled before it queued: its attempt fenced, or an older screen's '*' cancel came after it. */
async function startCancelled(userId: string, attemptId: string | undefined, receivedAt: number | undefined): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  if (attemptId && (await redis.hExists(`${FENCE_PREFIX}${userId}`, attemptId))) return true;
  const all = receivedAt === undefined ? null : await redis.get(`${FENCE_ALL_PREFIX}${userId}`);
  return all !== null && Number(all) >= (receivedAt as number);
}

/** A screen cancelled this start attempt: it never queues afterwards (whatever is still in flight for it). */
async function fenceAttempt(userId: string, attemptId: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  await redis.multi().hSet(`${FENCE_PREFIX}${userId}`, attemptId, '1').expire(`${FENCE_PREFIX}${userId}`, FENCE_TTL_SEC).exec();
}

async function removeSearch(search: QueuedZoneSearch): Promise<void> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return;
  const gone = redis.multi().zRem(queueKey(search.pool), search.searchId).del(searchKey(search.searchId));
  if (!search.pool) gone.hDel(USER_MAP_KEY, search.userId);
  await gone.exec();
  // A partner's search that a newer one replaced leaves the player marked as searching for that one.
  if (search.pool) await redis.eval(UNMAP_SEARCH_SCRIPT, { keys: [USER_MAP_KEY], arguments: [search.userId, search.searchId] });
  await cancelRealtimeTimer(timerKind(Boolean(search.pool)), search.searchId);
}

/** A partner search that ended without a match: its play goes back (nobody was shown). If this fails, the reconciler does it. */
async function returnPlay(search: Pick<QueuedZoneSearch, 'userId' | 'playId' | 'searchId'>, reason: string, recordGone = false): Promise<void> {
  if (!search.playId && !recordGone) return;
  await releasePartnerRankedSearch(search.userId, reason, search.playId, { engine: 'kick_off', searchId: search.searchId })
    .catch((error) => logger.warn({ err: error, userId: search.userId, reason }, 'Partner play not returned here; the reconciler returns it'));
}

const queueOpen = isKickOffQueueOpen;

function emitSearchState(io: QuizballServer, userId: string, payload: ZoneMatchSearchStatePayload): void {
  io.to(`user:${userId}`).emit('zone:search_state', payload);
}

const searchingPayload = (search: QueuedZoneSearch, attemptId: string | undefined, card?: { form: Array<'W' | 'D' | 'L'>; clubId: string | null }): ZoneMatchSearchStatePayload => ({
  state: 'searching', searchId: search.searchId,
  ...(attemptId ? { attemptId } : {}),
  queuedAt: new Date(search.queuedAt).toISOString(),
  fallbackAt: new Date(search.fallbackAt).toISOString(),
  ...(card ? { form: card.form, clubId: card.clubId } : {}),
});

async function expireSearch(io: QuizballServer, search: QueuedZoneSearch): Promise<void> {
  await removeSearch(search);
  await returnPlay(search, 'search_ended');
  emitSearchState(io, search.userId, { state: 'idle', searchId: search.searchId });
  await userSessionGuardService.emitState(io, search.userId).catch(() => {});
}

async function listSearches(io: QuizballServer, pool?: string): Promise<QueuedZoneSearch[]> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return [];
  const ids = await redis.zRange(queueKey(pool), 0, MATCH_SCAN_LIMIT - 1);
  const searches = await Promise.all(ids.map(readSearch));
  // (Never a search of another queue, whatever a queue's list says.)
  const valid = searches.filter((entry): entry is QueuedZoneSearch => entry !== null && entry.pool === pool);
  const staleIds = ids.filter((id) => !valid.some((entry) => entry.searchId === id));
  if (staleIds.length > 0) await redis.zRem(queueKey(pool), staleIds);
  const live: QueuedZoneSearch[] = [];
  for (const search of valid) {
    if (isSearchExpired(search)) await expireSearch(io, search);
    else live.push(search);
  }
  return live.sort((a, b) => a.queuedAt - b.queuedAt);
}

/**
 * A search whose record is gone (it expired, or was removed elsewhere): its queue entry and the user's mapping go too —
 * the mapping only while it still names this search (a newer search keeps its own) — and its screens hear idle. False
 * when the player's session was busy (the caller tries again shortly).
 */
async function forgetSearch(io: QuizballServer, searchId: string, owner: string | null, partner = false): Promise<boolean> {
  const redis = getRedisClient();
  if (redis?.isOpen) {
    await redis.zRem(QUEUE_KEY, searchId);
    if (owner) {
      const cleaned = await userSessionGuardService.withUserSessionLock(owner, async () => {
        if ((await redis.hGet(USER_MAP_KEY, owner)) === searchId) await redis.hDel(USER_MAP_KEY, owner);
        return true;
      }, { waitMs: 1_200 });
      if (cleaned === null) return false;
    }
  }
  await cancelRealtimeTimer(timerKind(partner), searchId);
  if (owner && partner) await returnPlay({ userId: owner, searchId, playId: undefined }, 'search_expired', true);
  // (Gone because it just became a match: the screen was told that.)
  if (owner && !(partner && await matchedFor(owner, searchId, undefined))) {
    emitSearchState(io, owner, { state: 'idle', searchId });
    await userSessionGuardService.emitState(io, owner).catch(() => {});
  }
  return true;
}

/** The search's fallback pushed out (another try later), unless the search was removed meanwhile. */
async function rearmFallback(search: QueuedZoneSearch): Promise<void> {
  const rearmed = { ...search, fallbackAt: nextFallbackAt(search) };
  if ((await writeSearch(rearmed, 'rewrite')) === 'written') await scheduleFallback(rearmed);
}

async function scheduleFallback(search: QueuedZoneSearch): Promise<void> {
  const kind = timerKind(Boolean(search.pool));
  await scheduleRealtimeTimer(kind, search.searchId, new Date(search.fallbackAt), { kind, searchId: search.searchId, userId: search.userId });
}

/** The tab can play a queue match (zone_match@2) / can draw the ban-only category draft (zone_match@6). */
const declaresVersion = (games: readonly string[] | undefined, version: number): boolean => clientCanPlay('zone_match', games, version);
const canDrawQueueMatch = (games: readonly string[] | undefined): boolean => declaresVersion(games, ZONE_MATCH_PAID_VERSION);
/** Season 3 items (version 7): the server switch on and the tab declares `zone_match@7`. */
const itemsOn = (games: readonly string[] | undefined): boolean => isSeason3ItemsEnabled() && declaresVersion(games, ZONE_MATCH_ITEMS_VERSION);

/**
 * Whether the searcher can play the match now, and whether it can draw the draft: judged on the tab that started the
 * search while it is still connected, else on every tab of the user's that can play. Null when the lookup fails (twice):
 * the start waits for the next try instead of guessing.
 */
async function searchCapability(io: QuizballServer, search: QueuedZoneSearch): Promise<{ capable: boolean; draft: boolean; items: boolean } | null> {
  const lookup = () => io.in(`user:${search.userId}`).fetchSockets();
  const sockets = await lookup().catch(() => lookup()).catch(() => null);
  if (sockets === null) return null;
  const starter = search.socketId ? sockets.filter((s) => s.id === search.socketId) : [];
  const games = (starter.length > 0 ? starter : sockets).map((s) => (s.data as { games?: readonly string[] }).games);
  const playable = games.filter(canDrawQueueMatch);
  return {
    capable: playable.length > 0,
    draft: playable.length > 0 && playable.every((g) => declaresVersion(g, ZONE_MATCH_DRAFT_VERSION)),
    // Items only where every one of the user's tabs that plays zone matches draws them — a tab that follows the search
    // must be able to open its match (a stale tab beside a new one: version 6).
    items: sockets.map((s) => (s.data as { games?: readonly string[] }).games).filter(canDrawQueueMatch).every(itemsOn) && playable.length > 0,
  };
}

/** What a start leaves to do once every lock is released: tell the players, start the bot driver. */
type Delivery = () => Promise<void>;
async function runDeliveries(deliveries: readonly Delivery[]): Promise<void> {
  for (const deliver of deliveries) await deliver().catch((error) => logger.warn({ error }, 'Zone queue match delivery hiccup (resync repairs)'));
}

/** A rematch names its computer player (never another one in their place) and hears which match it became. */
interface RematchStart { botUserId: string | null; onMatch: (matchId: string) => void }

/**
 * The queue's match start: both participants reserved under their session locks, the searches re-read (a cancel, a
 * disconnect or another flow may have removed one since the sweep listed it), then a synthetic lobby (every player a
 * ready member) + the ordinary room-from-lobby path. The announcement is returned, to run after the locks: a slow
 * broadcast must not hold the queue.
 */
async function startQueueMatch(io: QuizballServer, searches: QueuedZoneSearch[], withBot: boolean, rematch: RematchStart | null = null): Promise<Delivery | null> {
  const started = await userSessionGuardService.withUserSessionLocks(searches.map((s) => s.userId), async (): Promise<Delivery | null> => {
    let draft = true;
    let items = true;
    for (const search of searches) {
      const fresh = await readSearch(search.searchId);
      if (!fresh || fresh.userId !== search.userId) return null;
      // Cancelled by its screen, though the removal hasn't run (yet): it never pairs.
      if (fresh.attemptId && (await startCancelled(fresh.userId, fresh.attemptId, undefined))) {
        await expireSearch(io, fresh);
        return null;
      }
      const capability = await searchCapability(io, fresh);
      // Unknown (the lookup failed): the search stays queued and its fallback timer tries again.
      if (!capability) return null;
      if (!capability.capable) {
        await expireSearch(io, fresh);
        return null;
      }
      draft &&= capability.draft;
      items &&= capability.items;
    }
    const [first, second] = searches;
    const pool = first.pool;
    if (pool) {
      // The partner went back to its old game while they waited.
      const at = pool.lastIndexOf('-');
      if ((await partnerRankedEngine({ slug: pool.slice(0, at), environment: pool.slice(at + 1) })) !== 'kick_off') {
        for (const search of searches) await expireSearch(io, search);
        return null;
      }
      // Every player still holds a started play, is not blocked and has a live partner session.
      const admission = await checkPartnerRankedAdmission(searches.map((s) => s.userId));
      if (!admission.ok) {
        logger.info({ userId: admission.userId, reason: admission.reason }, 'Partner search not admitted to a match');
        const refused = searches.find((s) => s.userId === admission.userId);
        if (refused) await expireSearch(io, refused);
        return null;
      }
    }
    let lobbyId: string | null = null;
    let effects: Awaited<ReturnType<typeof roomService.createFromLobby>> | null = null;
    let botUserId: string | null = null;
    try {
      // Mode 'ranked': the one lobby shape with no invite code (lobbies_invite_code_mode_check) — nobody can join a
      // queue lobby by code. Ranked 1.0's bot-anchor lobby is the same trick; legacy draft recovery skips
      // room_game ranked lobbies, and roomRepo.finish closes them instead of reopening.
      const lobby = withBot
        ? await lobbiesRepo.createLobby({ mode: 'ranked', gameMode: 'room_game', roomGame: 'zone_match', hostUserId: first.userId, inviteCode: null })
        : await lobbiesRepo.createLobbyWithMembers(
            { mode: 'ranked', gameMode: 'room_game', roomGame: 'zone_match', hostUserId: first.userId, inviteCode: null },
            [{ userId: first.userId, isReady: true }, { userId: second.userId, isReady: true }],
          );
      lobbyId = lobby.id;
      if (withBot) await lobbiesRepo.addMember(lobby.id, first.userId, true);
      const roster = !withBot ? null
        : pool ? await reservePartnerZoneBot(first.userId, lobby.id)
          : zoneRankedOn() ? await reserveZoneBot(first.userId, lobby.id, rematch?.botUserId ?? undefined) : null;
      if (withBot && rematch && !roster) throw new Error('ZONE_REMATCH_RIVAL_GONE');
      botUserId = roster?.userId ?? (withBot ? await createZoneBotUser() : null);
      const players = [
        ...searches.map((s) => ({ userId: s.userId, isGuest: s.isGuest })),
        ...(botUserId ? [{ userId: botUserId, isGuest: false, isBot: true, ...(roster && !pool ? { elo: roster.elo, skill: skillAtElo(roster.strength) } : {}) }] : []),
      ];
      effects = await roomService.createFromLobby({
        lobbyId: lobby.id, game: 'zone_match', options: null, players, origin: 'queue', ...(pool ? { partnerPool: pool } : {}),
        // The draft only when every searcher's screen can draw it; otherwise today's random deal (version 2). Season 3
        // items (version 7: celebrations and tifos) only when every searcher's screens draw them too.
        maxVersion: draft ? (items ? ZONE_MATCH_ITEMS_VERSION : ZONE_MATCH_DRAFT_VERSION) : ZONE_MATCH_PAID_VERSION,
        // Season 3 rank layer: the rated admission is written with the match (nothing unless Quiz Match's ranked switch is on).
        onCreatedTx: async (tx, matchId) => {
          if (roster) await bindZoneBotTx(tx, roster.userId, lobby.id, matchId);
          // A partner's match takes its players' plays instead of a rated admission: no Elo, coins or streak follow from it.
          if (pool) await attachPartnerRankedEntriesInTx(tx, { matchId, lobbyId: lobby.id, userIds: searches.map((s) => s.userId), searchIds: searches.map((s) => s.searchId), engine: 'kick_off' });
          else await admitZoneMatchTx(tx, matchId, players);
        },
      });
    } catch (error) {
      // room_pool_short, a user who slipped into another session, a lost race: the searches stay queued; their
      // fallback timers try again (and the next join sweeps too). The half-built lobby must not linger as 'waiting' —
      // but only while no match exists: createFromLobby can reject AFTER its commit (its post-commit clock read), so
      // the lobby row goes only when no live match claims it.
      if (lobbyId) {
        try {
          const [live] = await sql<Array<{ id: string }>>`
            SELECT id FROM room_matches WHERE lobby_id = ${lobbyId} AND status IN ('ready', 'active') LIMIT 1
          `;
          if (!live) {
            await lobbiesRepo.deleteLobby(lobbyId).catch(() => {});
            if (botUserId) await Promise.all([deleteZoneBotUser(botUserId), releaseZoneBot(lobbyId)]).catch(() => {});
          }
        } catch {
          // Can't verify → don't delete: a live match's lobby must never go; an orphan lobby is the lesser harm.
        }
      }
      logger.warn({ error: error instanceof RoomError ? error.message : error, users: searches.map((s) => s.userId) }, 'Zone queue match start failed');
      return null;
    }
    // The match exists from here on: cleanup/delivery hiccups are logged, never unwound (resync repairs delivery).
    const match = effects;
    const matchLobbyId = lobbyId;
    // A screen that misses `matched` (it was reconnecting) asks for its search again and is pointed here: written
    // first, so a cleanup hiccup below can't leave a real match unfindable.
    const redis = getRedisClient();
    for (const search of searches) {
      try {
        await redis?.set(`${MATCHED_PREFIX}${search.userId}`, JSON.stringify({
          searchId: search.searchId, attemptId: search.attemptId ?? null, matchId: match.matchId, lobbyId: matchLobbyId, engineVersion: match.engineVersion,
        }), { EX: MATCHED_TTL_SEC });
      } catch (error) {
        logger.warn({ error, matchId: match.matchId }, 'Zone queue match record hiccup');
      }
    }
    for (const search of searches) {
      await removeSearch(search).catch((error) => logger.warn({ error, matchId: match.matchId }, 'Zone queue search cleanup hiccup (its TTL covers it)'));
    }
    rematch?.onMatch(match.matchId);
    logger.info({ matchId: match.matchId, rematch: rematch !== null, users: searches.map((s) => s.userId), vsBot: withBot, engineVersion: match.engineVersion }, 'Zone queue match started');
    return async () => {
      if (botUserId) startZoneMatchBot(io, match.matchId, botUserId);
      // Only to tabs that can draw this match; each screen also checks the search id is its own. Never says whether
      // the opponent is a bot.
      for (const search of searches) {
        toCapable(io, `user:${search.userId}`, 'zone_match', match.engineVersion).emit('zone:search_state', {
          state: 'matched', searchId: search.searchId, ...(search.attemptId ? { attemptId: search.attemptId } : {}), matchId: match.matchId, lobbyId: matchLobbyId,
        });
      }
      roomRealtimeService.markChanged(match.userIds);
      await roomRealtimeService.announce(io, match, 'zone_match', match.engineVersion);
    };
  }, { waitMs: 1_200 });
  return started ?? null;
}

/** Two players of a partner meet only so often a day; a pair at its limit is passed over and each gets somebody else. */
const PARTNER_PAIR_CHECKS = 30;
async function partnerPair(searches: readonly QueuedZoneSearch[]): Promise<QueuedZoneSearch[] | null> {
  let checks = 0;
  for (const [i, first] of searches.entries()) {
    for (const second of searches.slice(i + 1)) {
      if (checks++ >= PARTNER_PAIR_CHECKS) return null;
      if (await countPartnerMatchesBetweenToday(first.userId, second.userId) < PARTNER_SAME_OPPONENT_DAILY_CAP) return [first, second];
    }
  }
  return null;
}

/** Pairs the oldest search with the one closest to it in Elo while two are queued. Returns false when the lock was busy. */
async function runHumanPairSweep(io: QuizballServer, pool?: string): Promise<boolean> {
  // The global lock covers one pairing at a time; each match is announced as soon as it exists (its ready gate runs).
  for (let i = 0; i < 5; i += 1) {
    let delivery: Delivery | null = null;
    const locked = await withMatchmakingLock(async () => {
      const waiting = await listSearches(io, pool);
      const pair = pool ? await partnerPair(waiting) : await nextPair(waiting, ZONE_RANK_KEY);
      if (pair) delivery = await startQueueMatch(io, pair, false);
    }, pool);
    if (locked === null) return i > 0;
    if (!delivery) return true;
    await runDeliveries([delivery]);
  }
  return true;
}

/** The match a search (or its start attempt) became a moment ago, if it did. */
async function matchedFor(userId: string, searchId: string | null, attemptId: string | undefined): Promise<ZoneMatchSearchStatePayload | null> {
  const raw = await getRedisClient()?.get(`${MATCHED_PREFIX}${userId}`);
  if (!raw) return null;
  try {
    const matched = JSON.parse(raw) as { searchId: string; attemptId: string | null; matchId: string; lobbyId: string | null };
    if (matched.searchId !== searchId && (!attemptId || matched.attemptId !== attemptId)) return null;
    return { state: 'matched', searchId: matched.searchId, ...(attemptId ? { attemptId } : {}), matchId: matched.matchId, ...(matched.lobbyId ? { lobbyId: matched.lobbyId } : {}) };
  } catch {
    return null;
  }
}

/** A player of a rematch: the tab they asked from is the one the match is started for. */
export interface RematchPlayer { userId: string; isGuest: boolean; socketId: string }

/**
 * The same two again, both having asked: an ordinary queue match (rated, announced and cleaned up like any other) whose
 * searches exist only for the moment it takes to start it, and never stand in the queue. Null when one of them can't
 * play now (gone, in another match, searching again).
 */
async function startRematch(io: QuizballServer, players: RematchPlayer[], botUserId: string | null): Promise<string | null> {
  const redis = getRedisClient();
  if (!redis?.isOpen || !queueOpen()) return null;
  let matchId: string | null = null;
  let delivery: Delivery | null = null;
  const searches: QueuedZoneSearch[] = [];
  try {
    await withMatchmakingLock(async () => {
      for (const player of players) {
        const ready = await userSessionGuardService.withUserSessionLock(player.userId, async () => {
          const existing = await redis.hGet(USER_MAP_KEY, player.userId);
          if (existing && (await readSearch(existing))) return false;
          const prepared = await userSessionGuardService.prepareForQueueJoin(io, player.userId, 'zone', { explicitJoin: true, preserveWaitingLobbies: false });
          if (!prepared.ok) return false;
          const now = Date.now();
          const search: QueuedZoneSearch = { searchId: randomUUID(), ...player, queuedAt: now, fallbackAt: now, receivedAt: now };
          // (Noted first: a write that failed halfway is cleaned up too.)
          searches.push(search);
          await redis.multi().set(searchKey(search.searchId), JSON.stringify(search), { EX: REMATCH_SEARCH_TTL_SEC }).hSet(USER_MAP_KEY, player.userId, search.searchId).exec();
          return true;
        }, { waitMs: 1_200 });
        if (!ready) return;
      }
      delivery = await startQueueMatch(io, searches, botUserId !== null, { botUserId, onMatch: (id) => { matchId = id; } });
    });
  } finally {
    // Nothing started, or something failed on the way: the players are free again. By the map, which has no lifetime of
    // its own (a search that started the match, or that something else replaced, is no longer in it).
    if (!matchId) {
      for (const search of searches) {
        // Under the session's lock: a new search started meanwhile must keep its own entry. (Never got the lock: the
        // entry stops counting when its search runs out, see the session guard's liveZoneSearchId.)
        const tidy = () => userSessionGuardService.withUserSessionLock(search.userId, async () => {
          if ((await redis.hGet(USER_MAP_KEY, search.userId)) === search.searchId) await expireSearch(io, search);
          return true;
        }, { waitMs: 1_200 });
        try {
          if (!(await tidy())) await tidy();
        } catch (error) {
          logger.warn({ error, userId: search.userId }, 'Kickoff rematch search cleanup failed');
        }
      }
    }
  }
  if (delivery) await runDeliveries([delivery]);
  return matchId;
}

export const zoneMatchMatchmakingService = {
  startRematch,

  /** What this server's queue deals: 7 (Season 3 cosmetics) only with the Season 3 items switch on. */
  queueInfo(): { versions: number[] } {
    return { versions: [ZONE_MATCH_PAID_VERSION, ZONE_MATCH_DRAFT_VERSION, ...(isSeason3ItemsEnabled() ? [ZONE_MATCH_ITEMS_VERSION] : [])] };
  },

  /**
   * An older screen's '*' cancel (no attempt id): every start of the user's received before `at` is void (checked where
   * the search is queued, on any replica).
   */
  async fenceEveryEarlierStart(userId: string, at: number): Promise<void> {
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    await redis.set(`${FENCE_ALL_PREFIX}${userId}`, String(at), { EX: FENCE_TTL_SEC });
  },

  async handleSearchStart(io: QuizballServer, socket: QuizballSocket, start: ZoneSearchStart = { receivedAt: Date.now() }): Promise<void> {
    const userId = socket.data.user.id;
    const { attemptId } = start;
    const isGuest = socket.data.user.is_guest === true;
    if (!queueOpen()) {
      socket.emit('error', { code: 'ZONE_QUEUE_UNAVAILABLE', message: 'Ranked 2.0 search is not available right now' });
      return;
    }
    if (!canDrawQueueMatch(socket.data.games)) {
      socket.emit('error', { code: 'ZONE_CLIENT_OUTDATED', message: 'Reload the page to play Ranked 2.0' });
      return;
    }
    const redis = getRedisClient();
    if (!redis?.isOpen) {
      socket.emit('error', { code: 'ZONE_QUEUE_UNAVAILABLE', message: 'Matchmaking is temporarily unavailable' });
      return;
    }
    // A partner's player never stands in Quizball's queue, and only plays Kick Off once the partner's switch is on.
    const { partner } = socket.data;
    const home = rankedPoolForUser(socket.data.user);
    const pool = home !== null && isPartnerRankedPool(home) ? home : undefined;
    if (home === null || Boolean(partner) !== Boolean(pool) || (partner && (await partnerRankedEngine(partner)) !== 'kick_off')) {
      socket.emit('error', { code: 'ZONE_QUEUE_UNAVAILABLE', message: 'Kick Off is not available right now' });
      return;
    }
    const idle = () => socket.emit('zone:search_state', { state: 'idle', searchId: null, ...(attemptId ? { attemptId } : {}) });
    // Answers go to this tab only: other tabs did not ask (and a screen there checks the ids it holds anyway).
    const transitioned = await userSessionGuardService.withUserSessionLock(userId, async (): Promise<QueuedZoneSearch | false> => {
      // Cancelled while it waited: nothing else happens (preparing would leave a lobby the player is in now).
      if (await startCancelled(userId, attemptId, start.receivedAt)) {
        socket.emit('zone:search_state', { state: 'idle', searchId: null, ...(attemptId ? { attemptId } : {}) });
        return false;
      }
      const prepared = await userSessionGuardService.prepareForQueueJoin(io, userId, 'zone', { explicitJoin: !start.resume, preserveWaitingLobbies: start.resume === true });
      if (!prepared.ok) {
        userSessionGuardService.emitBlocked(socket, {
          reason: prepared.reason ?? 'ACTIVE_MATCH',
          message: prepared.message ?? 'You are already in an active session',
          operation: 'zone:search_start',
          stateSnapshot: prepared.snapshot,
        });
        return false;
      }
      const existingId = await redis.hGet(USER_MAP_KEY, userId);
      if (existingId) {
        const existing = await readSearch(existingId);
        if (existing && !isSearchExpired(existing)) {
          // Already searching (another tab, or a repeated tap): this screen follows that search.
          socket.emit('zone:search_state', searchingPayload(existing, attemptId));
          await scheduleFallback(existing);
          return existing;
        }
        if (existing) await removeSearch(existing);
        else await redis.hDel(USER_MAP_KEY, userId);
      }
      const searchId = randomUUID();
      let playId: string | undefined;
      if (partner) {
        try {
          const { entry } = await reservePartnerRankedPlay(partner, { engine: 'kick_off', searchId });
          // Its play is already on a match: the room pointer brings the screen there.
          if (entry.state !== 'searching') {
            idle();
            await userSessionGuardService.emitState(io, userId);
            return false;
          }
          playId = entry.playId;
        } catch (error) {
          if (!(error instanceof PartnerError)) throw error;
          logger.info({ userId, code: error.code }, 'Partner Kick Off search refused');
          // (The reason first: on idle alone the screen goes home.)
          socket.emit('error', {
            code: error.code === 'quota_exhausted' ? 'PARTNER_QUOTA_EXHAUSTED' : 'PARTNER_PLAY_UNAVAILABLE', message: error.message, meta: { partnerCode: error.code },
          });
          idle();
          return false;
        }
      }
      const now = Date.now();
      const search: QueuedZoneSearch = {
        searchId,
        userId,
        isGuest,
        ...(pool ? { pool, playId } : {}),
        queuedAt: now,
        fallbackAt: nextFallbackAt({ queuedAt: now, pool }, now),
        ...(attemptId ? { attemptId } : {}),
        socketId: socket.id,
        receivedAt: start.receivedAt,
      };
      // The cancellation check and the insert are one atomic step: a cancel that came in while this start waited
      // (rate limits, the session lock) is never undone by it.
      if ((await writeSearch(search, 'new', start.receivedAt)) !== 'written') {
        await returnPlay(search, 'cancelled');
        socket.emit('zone:search_state', { state: 'idle', searchId: null, ...(attemptId ? { attemptId } : {}) });
        return false;
      }
      await scheduleFallback(search);
      socket.emit('zone:search_state', searchingPayload(search, attemptId));
      return search;
    }, { waitMs: 1_200 });
    if (transitioned === null) {
      socket.emit('error', { code: 'ZONE_SEARCH_BUSY', message: 'Your search is already changing. Please retry.' });
      return;
    }
    if (!transitioned) return;
    // The searcher's card (form, club) for the search screen follows when read: never before the search is queued.
    void loadSeatCards([userId], null)
      .then(async (cards) => {
        const card = cards.get(userId);
        if (card && (await redis.hGet(USER_MAP_KEY, userId)) === transitioned.searchId) {
          socket.emit('zone:search_state', searchingPayload(transitioned, attemptId, card));
        }
      })
      .catch(() => {});
    await runHumanPairSweep(io, pool);
  },

  /**
   * A screen leaves its search. `attemptId` (newer screens): only that attempt's search goes, and the attempt is fenced
   * first, so a start of it still in flight never queues. Without one ('*' from an older screen: the handler fenced
   * every start received before), whatever search the user has goes; with a search id, only that one.
   */
  async handleSearchCancel(io: QuizballServer, socket: QuizballSocket, expectedSearchId: string, attemptId?: string, at = Date.now()): Promise<void> {
    const userId = socket.data.user.id;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    if (attemptId) await fenceAttempt(userId, attemptId);
    let removed: string | null = null;
    let confirmed = false;
    // Removal needs only the user's session lock: startQueueMatch holds both participants' session locks and
    // re-reads the searches before creating anything, so this can never race a pairing into a double start.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const ran = await userSessionGuardService.withUserSessionLock(userId, async () => {
        const searchId = await redis.hGet(USER_MAP_KEY, userId);
        if (!searchId) return;
        const search = await readSearch(searchId);
        // '*' from an older screen: only a search started before that cancel (a newer start is the player's next one).
        const ours = expectedSearchId !== '*'
          ? searchId === expectedSearchId
          : attemptId ? search?.attemptId === attemptId : !search || (search.receivedAt ?? search.queuedAt) < at;
        if (!ours) return;
        if (search) {
          await removeSearch(search);
          await returnPlay(search, 'cancelled');
        } else await redis.multi().zRem(QUEUE_KEY, searchId).hDel(USER_MAP_KEY, userId).exec();
        removed = searchId;
        await userSessionGuardService.emitState(io, userId).catch(() => {});
      }, { waitMs: 1_200 });
      if (ran !== null) { confirmed = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    if (attemptId) {
      // Never confirmed (the session stayed busy): no idle. The attempt is fenced, so the search can't pair; the
      // screen keeps its search until a later cancel or sync is confirmed.
      if (!confirmed) {
        socket.emit('error', { code: 'ZONE_SEARCH_BUSY', message: 'Your search is already changing. Please retry.' });
        return;
      }
      // The match came first: a partner's player has a play on it, so this screen goes there instead of hearing idle.
      const won = socket.data.partner && !removed ? await matchedFor(userId, expectedSearchId === '*' ? null : expectedSearchId, attemptId) : null;
      if (won) {
        socket.emit('zone:search_state', won);
        return;
      }
      // This screen hears it confirmed (or that its search was already gone / already matched — `matched` wins); tabs
      // that followed the removed search hear it by its id.
      socket.emit('zone:search_state', { state: 'idle', searchId: expectedSearchId === '*' ? removed : expectedSearchId, attemptId });
      if (removed) emitSearchState(io, userId, { state: 'idle', searchId: removed });
      return;
    }
    const won = socket.data.partner && !removed ? await matchedFor(userId, expectedSearchId, undefined) : null;
    if (won) {
      socket.emit('zone:search_state', won);
      return;
    }
    // Confirmed (or the search was already gone / already matched — room:found wins over this).
    const remaining = await redis.hGet(USER_MAP_KEY, userId);
    if (!remaining || (expectedSearchId !== '*' && remaining !== expectedSearchId)) {
      emitSearchState(io, userId, { state: 'idle', searchId: expectedSearchId });
    }
  },

  /**
   * A screen that was searching came back (a reconnect): the authoritative state of its search, to this tab only — the
   * match it became, the search still queued, or idle. Idle fences the attempt first, under the session lock a start
   * queues under: a start of it still in flight can't queue after this answer.
   */
  async handleSearchSync(_io: QuizballServer, socket: QuizballSocket, ids: { searchId?: string | null; attemptId?: string }): Promise<void> {
    const userId = socket.data.user.id;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    const mine = (searchId: string | null | undefined, attemptId: string | null | undefined) =>
      (!!ids.searchId && searchId === ids.searchId) || (!!ids.attemptId && attemptId === ids.attemptId);
    const answerOnce = () => userSessionGuardService.withUserSessionLock(userId, async (): Promise<ZoneMatchSearchStatePayload> => {
      const matchedRaw = await redis.get(`${MATCHED_PREFIX}${userId}`);
      if (matchedRaw) {
        try {
          const matched = JSON.parse(matchedRaw) as { searchId: string; attemptId: string | null; matchId: string; lobbyId: string | null; engineVersion?: number };
          // A tab that can't draw the match is told nothing of it (the user's newer tabs are pointed at it).
          if (mine(matched.searchId, matched.attemptId) && declaresVersion(socket.data.games, matched.engineVersion ?? ZONE_MATCH_PAID_VERSION)) {
            return { state: 'matched', searchId: matched.searchId, ...(ids.attemptId ? { attemptId: ids.attemptId } : {}), matchId: matched.matchId, ...(matched.lobbyId ? { lobbyId: matched.lobbyId } : {}) };
          }
        } catch {
          // An unreadable record is no match.
        }
      }
      const mapped = await redis.hGet(USER_MAP_KEY, userId);
      const search = mapped ? await readSearch(mapped) : null;
      if (search && !isSearchExpired(search) && mine(search.searchId, search.attemptId)) return searchingPayload(search, ids.attemptId);
      if (ids.attemptId) await fenceAttempt(userId, ids.attemptId);
      return { state: 'idle', searchId: ids.searchId ?? null, ...(ids.attemptId ? { attemptId: ids.attemptId } : {}) };
    }, { waitMs: 1_200 });
    // A busy session is waited out (like a cancel): the screen needs one authoritative answer.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const answer = await answerOnce();
      if (answer) {
        socket.emit('zone:search_state', answer);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    socket.emit('error', { code: 'ZONE_SEARCH_BUSY', message: 'Your search is already changing. Please retry.' });
  },

  /** The durable fallback fired: humans get first refusal, then the search seats the bot. */
  async handleFallbackTimer(io: QuizballServer, searchId: string, userId?: string, partner = false): Promise<void> {
    const kind = timerKind(partner);
    // A timer armed before the switch went off ends its search instead of seating anyone.
    if (!queueOpen()) {
      const search = await readSearch(searchId);
      if (search) return expireSearch(io, search);
      // The search record may have expired on its own: its queue entry and the user's mapping still go.
      const owner = userId ?? null;
      // The player's session is busy: try again shortly rather than leave them marked as searching.
      if (!(await forgetSearch(io, searchId, owner, partner)) && owner) {
        await scheduleRealtimeTimer(kind, searchId, new Date(Date.now() + 250), { kind, searchId, userId: owner });
      }
      return;
    }
    const pool = (await readSearch(searchId))?.pool;
    const swept = await runHumanPairSweep(io, pool);
    const rearmShortRetry = async () => {
      const retryUserId = userId ?? (await readSearch(searchId))?.userId;
      if (!retryUserId) return;
      await scheduleRealtimeTimer(kind, searchId, new Date(Date.now() + 250), { kind, searchId, userId: retryUserId });
    };
    if (!swept) return rearmShortRetry();
    let delivery: Delivery | null = null;
    let forget = false;
    const locked = await withMatchmakingLock(async () => {
      const search = await readSearch(searchId);
      if (!search) { forget = true; return; }
      if (isSearchExpired(search)) return expireSearch(io, search);
      // Two queued searches can still pair as humans: push this fallback out instead of seating a bot.
      const waiting = await listSearches(io, pool);
      if (pool ? await partnerPair(waiting) : waiting.length >= 2) return rearmFallback(search);
      delivery = await startQueueMatch(io, [search], true);
      if (!delivery) {
        const remaining = await readSearch(searchId);
        if (remaining) await rearmFallback(remaining);
      }
    }, pool);
    if (delivery) await runDeliveries([delivery]);
    // Its record expired (or went) without the mapping: the player must not stay marked as searching.
    if (forget && !(await forgetSearch(io, searchId, userId ?? null, partner))) {
      await scheduleRealtimeTimer(kind, searchId, new Date(Date.now() + 250), { kind, searchId, userId: userId ?? '' });
    }
    if (locked === null) await rearmShortRetry();
  },

  /** The user's last socket left: an unmatched search does not sit in the queue for a player who is gone. */
  async handleSocketDisconnect(io: QuizballServer, socket: QuizballSocket): Promise<void> {
    const userId = socket.data.user.id;
    const redis = getRedisClient();
    if (!redis?.isOpen) return;
    const searchId = await redis.hGet(USER_MAP_KEY, userId);
    if (!searchId) return;
    // Another tab (or a replacement connection) still here, or unknown: the search stays (its TTL covers the rest).
    const elsewhere = async () => {
      const others = await io.in(`user:${userId}`).fetchSockets().catch(() => null);
      return others === null || others.some((candidate) => candidate.id !== socket.id);
    };
    if (await elsewhere()) return;
    // Same session-lock-only removal as cancel (safe against pairings by startQueueMatch's revalidation), re-checked
    // under the lock: a tab that reconnected meanwhile (and synced its search) keeps it.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let removed = false;
      const ran = await userSessionGuardService.withUserSessionLock(userId, async () => {
        if ((await redis.hGet(USER_MAP_KEY, userId)) !== searchId || (await elsewhere())) return;
        const search = await readSearch(searchId);
        if (search) {
          await removeSearch(search);
          await returnPlay(search, 'disconnected');
        }
        // The search record has a TTL, the user map does not: an expired record must not leave the map entry
        // behind (it would read as IN_QUEUE forever and block every other queue).
        else await redis.multi().zRem(QUEUE_KEY, searchId).hDel(USER_MAP_KEY, userId).exec();
        removed = true;
      }, { waitMs: 1_200 });
      if (ran !== null) {
        if (removed) emitSearchState(io, userId, { state: 'idle', searchId });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    logger.warn({ userId }, 'Zone queue disconnect cleanup could not take the session lock; the search TTL covers it');
  },
};

/** Tests only. */
export const zoneQueueInternals = { writeSearch, WRITE_SEARCH_SCRIPT };
