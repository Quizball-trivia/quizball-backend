import { createHash } from 'node:crypto';
import { besideTx } from '../../db/beside.js';
import type { TransactionSql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import type { AnyRoomEngine, RoomEngineState, RoomRefusal, RoomSeatCard, RoomSeatChange } from './room.engine.js';
import { activeGreekVersion, greekIndex, heldGreekIndex, knownActiveGreekVersion } from '../footballers/footballers.greek.js';
import { activeArabicVersion, arabicIndex, heldArabicIndex, knownActiveArabicVersion } from '../footballers/footballers.arabic.js';
import { activeRussianVersion, heldRussianIndex, knownActiveRussianVersion, RoomContentUnavailable, russianIndex } from '../footballers/footballers.russian.js';
import { clientCanPlay, currentRoomEngine, roomEngineFor } from './room.registry.js';
import { isRoomGameEnabled } from './room.config.js';
import { roomRepo, type PresenceFence, type RoomMatchRow, type RoomSeatRow } from './room.repo.js';
import { contentGaps } from '../content-gaps/content-gaps.recorder.js';
import { categoryStatsRepo, recordCategoryStats } from './room.category-stats.js';
import { recordItemAnswers } from './room.item-crowd.js';
import { waitingAnswers } from './room.waiting-answers.js';
import { flairForMatch, stageItemsForMatch, type Flair, type StageItems } from '../badges/badges.flair.js';
import { freeZoneBotTx } from './games/zone-match/zone-match.roster.js';
import { ZONE_MATCH_GAME } from '../store/store.types.js';
import { profileCards } from './room.profile-cards.js';
import { badgeActivationTick, recordRoomBadgeFacts, unrecordedMatches as unrecordedBadgeMatches } from '../badges/badges.facts.js';
import { recordRoomOutcomeTx } from '../rank/rank.outcome.js';
import { finishOnlineTable, releaseTableBots, unpaidTables, type UnpaidCursor } from '../online/online-tables.js';
import { onlineStartContext } from '../online/online-start.js';
import { partnerDisplayNames, settlePartnerKickOffSafely, type PartnerRankedCause } from '../partners/games/ranked/ranked-entries.js';
import type { GapSeen } from '../content-gaps/content-gaps.buffer.js';
import { ROOM_GAMES, ROOM_LOCALES, RoomError, type RoomGameId, type RoomLocale, type RoomResult, type RoomStatus, roomGameSeats } from './room.types.js';

/** Everyone must say ready within this; whoever did is admitted (2+ needed), the rest wait in the room. */
export const ROOM_READY_MS = 20_000;
/** One disconnection may last this long before the seat is withdrawn... */
export const ROOM_AWAY_MS = 30_000;
/** ...and all of a seat's absences in a match together this long. */
export const ROOM_AWAY_BUDGET_MS = 60_000;
/** What Freecroco was promised for its matches: one disconnection is over after this, and the fourth at once. */
export const PARTNER_AWAY_MS = 20_000;
export const PARTNER_MAX_ABSENCES = 3;
/** After a server outage every away seat gets at least this long to come back (nobody is withdrawn by an outage). */
export const ROOM_OUTAGE_GRACE_MS = 5_000;
export const ROOM_MAX_AGE_MS = 3 * 60 * 60 * 1000;
export const ROOM_RETENTION_DAYS = 30;
export const ROOM_MAX_SEATS = 8;
/** A scheduler deadline missed by more than this is an outage (server or database stalled), not a slow timer. */
const ROOM_OUTAGE_MS = 5_000;
/** The timer lets an answer that is already here go first: it looks again after this... */
const ANSWER_FIRST_MS = 150;
/** ...until the deadline is this long past (less than Kick Off shows a result for: it is counted from the deadline). */
const ANSWER_FIRST_MAX_MS = 1_500;

export interface RoomEffects {
  matchId: string;
  lobbyId: string | null;
  /** Every user with a seat row (admitted or not): each gets its own snapshot. */
  userIds: string[];
  status: RoomStatus;
  timer: { token: number; dueAt: Date } | null;
  finished: boolean;
  /** A new match only: database time just before its creation committed (fences stale "no live seat" answers). */
  startedAtMs?: number;
  /** A new match only: its engine version (announced only to tabs that can draw it). */
  engineVersion?: number;
  /** A partner's match (Freecroco). */
  partner?: boolean;
}

/** An answer just taken, as the other player may hear it: right or wrong and how long it took. */
export type RoomAnswerTold = { right: boolean; ms: number };

export type RoomCommandResult = { ok: true } | { ok: false; code: string };

const stableHash = (value: unknown): string => {
  const canon = (v: unknown): unknown => (Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
      : v);
  return createHash('sha256').update(JSON.stringify(canon(value) ?? null)).digest('hex');
};

type EngineState = RoomEngineState;
type AfterCommit = Array<{ what: string; run: () => Promise<void> }>;

const POST_COMMIT_CONCURRENCY = 2;
let postCommitActive = 0;
const postCommitQueue: Array<() => void> = [];
const postCommitInFlight = new Set<Promise<void>>();

async function drainTasks(tasks: AfterCommit): Promise<void> {
  for (const task of tasks) {
    try {
      await task.run();
    } catch (error) {
      logger.warn({ err: error }, `${task.what} failed after room match commit`);
    }
  }
}

function enqueuePostCommit(tasks: AfterCommit): Promise<void> {
  if (tasks.length === 0) return Promise.resolve();
  const job = (async () => {
    if (postCommitActive >= POST_COMMIT_CONCURRENCY) {
      await new Promise<void>((resolve) => postCommitQueue.push(resolve));
    }
    postCommitActive += 1;
    try {
      await drainTasks(tasks);
    } finally {
      postCommitActive -= 1;
      const next = postCommitQueue.shift();
      if (next) next();
    }
  })();
  postCommitInFlight.add(job);
  void job.finally(() => { postCommitInFlight.delete(job); });
  return job;
}

/**
 * Runs a room transaction and drains registered best-effort post-commit projections sequentially in isolated
 * transactions AFTER the `room_matches` row lock is released. Never runs on rollback; projection failures never fail
 * the committed match. When `deferPostCommit` is true (realtime gameplay handlers), post-commit tasks run in a bounded
 * background queue so gameplay DB admission slots and command ACKs are released immediately on commit.
 */
async function withRoomTx<T>(
  fn: (tx: TransactionSql, afterCommit: AfterCommit) => Promise<T>,
  options: { deferPostCommit?: boolean } = {}
): Promise<T> {
  let tasks: AfterCommit = [];
  const out = await roomRepo.withTx(async (tx) => {
    tasks = [];
    return fn(tx, tasks);
  });
  const pending = enqueuePostCommit(tasks);
  if (!options.deferPostCommit) await pending;
  return out;
}

/** Where this replica's badge sweep is (in memory: a restart simply starts over). */
let badgeSweepCursor: { endedAt: Date; id: string } | null = null;
/** The same for the sweep of unpaid online tables. */
let payoutSweepCursor: UnpaidCursor = null;

const ENGINE_UNSUPPORTED = 'engine_unsupported';
/** For callers nobody is waiting on (a timer, a presence check): another replica owns a match this build cannot run. */
const unlessUnsupported = <T>(work: Promise<T | null>): Promise<T | null> => work.catch((error: unknown) => {
  if (error instanceof RoomError && error.code === ENGINE_UNSUPPORTED) return null;
  throw error;
});

const hydrated = async (engine: AnyRoomEngine, content: unknown, state: unknown, tx?: TransactionSql): Promise<unknown> =>
  (engine.hydrate ? engine.hydrate(content, (state ?? null) as EngineState | null, tx) : content);

/** A schema error can quote the content (an answer): callers and logs only ever get a code. */
function parseContent(engine: AnyRoomEngine, raw: unknown): unknown {
  return checked(engine.parseContent(raw));
}
const checked = (content: unknown): unknown => {
  if (content === null) throw new RoomError('room_content_invalid', 500);
  return content;
};
/** The same with pauses for other players' work: never under a lock, which would then be held through that work too. */
const parseContentInSlices = async (engine: AnyRoomEngine, raw: unknown): Promise<unknown> =>
  (engine.parseContentInSlices ? checked(await engine.parseContentInSlices(raw)) : parseContent(engine, raw));

/** Packs being parsed in slices, by match: whoever asks meanwhile shares the work. */
const parsing = new Map<string, Promise<unknown>>();
function parseOnce(id: string, engine: AnyRoomEngine, raw: unknown): Promise<unknown> {
  let work = parsing.get(id);
  if (!work) {
    work = parseContentInSlices(engine, raw).finally(() => { parsing.delete(id); });
    parsing.set(id, work);
  }
  return work;
}

/** Parsed content of the live matches this replica is serving, most recently used last. */
const contentCache = new Map<string, unknown>();
const CONTENT_CACHE_MAX = 300;
const isLive = (status: RoomStatus) => status === 'ready' || status === 'active';

/**
 * A match's content, parsed; null when its row is gone. The row is written once, with the match, and never changes,
 * so while the match is live each replica keeps it instead of reading it back (about 10 KB for a match of club pairs)
 * on every action and every delivery. Ended matches are read from the table.
 */
async function contentOf(tx: TransactionSql | undefined, row: Pick<RoomMatchRow, 'id' | 'status' | 'has_content'>, engine: AnyRoomEngine): Promise<unknown | null> {
  // The row is gone (deleted by hand, or a bug): the same answer whether or not this replica had it in memory.
  if (!row.has_content) {
    contentCache.delete(row.id);
    return null;
  }
  const live = isLive(row.status);
  const cached = live ? contentCache.get(row.id) : undefined;
  if (cached !== undefined) {
    contentCache.delete(row.id);
    contentCache.set(row.id, cached);
    return cached;
  }
  const raw = await roomRepo.getContent(tx, row.id);
  if (raw === null) return null;
  // Somebody else may have read and parsed it meanwhile.
  const meanwhile = live ? contentCache.get(row.id) : undefined;
  if (meanwhile !== undefined) return meanwhile;
  const content = tx ? parseContent(engine, raw) : await parseOnce(row.id, engine, raw);
  if (live) {
    contentCache.set(row.id, content);
    if (contentCache.size > CONTENT_CACHE_MAX) contentCache.delete(contentCache.keys().next().value!);
  } else {
    contentCache.delete(row.id);
  }
  return content;
}

/** Cache entries that are already hydrated (hydrate is idempotent; this only saves the call). */
const hydratedContent = new WeakSet<object>();
const markHydrated = (id: string, content: unknown): void => {
  if (!content || typeof content !== 'object' || !contentCache.has(id)) return;
  contentCache.set(id, content);
  hydratedContent.add(content);
};

/** The Russian and Greek names a match starting now would freeze, loaded before the lock; a failure only means it freezes none. */
async function warmOverlays(): Promise<void> {
  const warm = async (active: Promise<string | null>, load: (version: string) => Promise<unknown>) => {
    const version = await active.catch(() => null);
    if (version) await load(version).catch(() => undefined);
  };
  await Promise.all([warm(activeRussianVersion(), russianIndex), warm(activeGreekVersion(), greekIndex)]);
}

function isPrepared(matchId: string): boolean {
  const cached = contentCache.get(matchId);
  return Boolean(cached) && typeof cached === 'object' && hydratedContent.has(cached as object);
}

/**
 * Hydrates a live match's content before any transaction: a hydrate may read other tables (a footballer or Tenable
 * directory), and doing that under the match lock, with a transaction slot held, can starve the pool when many matches
 * load cold at once. Once per match per replica; the locked load then finds the content ready. A failure stops the
 * call before its transaction with a retryable error (every caller retries: commands, the timer and recovery poll,
 * presence), never falling back to the cold load under the lock.
 */
async function prepare(matchId: string, reading: <T>(read: () => Promise<T>) => Promise<T> = (read) => read()): Promise<void> {
  try {
    const found = await reading(async () => {
      await warmOverlays();
      if (isPrepared(matchId)) return null;
      const row = await roomRepo.getMatch(matchId);
      const engine = row && roomEngineFor(row.game, row.engine_version);
      if (!row || !engine) return null;
      return { row, engine, parsed: await contentOf(undefined, row, engine) };
    });
    if (!found || found.parsed === null) return;
    // With the match's state: a match that froze Russian or Greek names loads them here, outside the lock. An ended match is
    // loaded too (a replayed command reads it under the lock) but not kept.
    markHydrated(found.row.id, await hydrated(found.engine, found.parsed, found.row.state));
  } catch (error) {
    if (error instanceof RoomError) throw error;
    logger.warn({ err: error, matchId }, 'Room content could not be prepared before the lock');
    throw new RoomError('room_content_unavailable', 503);
  }
}

/**
 * A deadline waits this long for its content and is then tried again: after a restart a list takes up to minutes to
 * load, and the few timer workers serve every game. While one room is known to be stuck, the others wait only briefly.
 */
const EXPIRE_WAIT_MS = 500;
const EXPIRE_WAIT_CROWDED_MS = 50;
/** A preparation that has not ended by now may be a read that hangs: the next try starts its own (twice as patient). */
const PREPARE_AGAIN_MS = 3_000;
/**
 * Deadlines that read the database at once: as many as the timer workers and the recovery poll, which no longer wait for
 * a slow read. Without a limit, all rooms due meanwhile would read together and fill the database's queue. A read that
 * hangs gives up its place, but only so many do.
 */
const DEADLINE_READS = 5;
const DEADLINE_READS_WITH_HUNG = 7;
let deadlineReads = 0;
let hungDeadlineReads = 0;
async function deadlineRead<T>(read: () => Promise<T>): Promise<T> {
  if (deadlineReads - hungDeadlineReads >= DEADLINE_READS || deadlineReads >= DEADLINE_READS_WITH_HUNG) throw new RoomError('room_content_unavailable', 503);
  let hung = false;
  deadlineReads += 1;
  const timer = setTimeout(() => { hung = true; hungDeadlineReads += 1; }, PREPARE_AGAIN_MS);
  try {
    return await read();
  } finally {
    clearTimeout(timer);
    deadlineReads -= 1;
    if (hung) hungDeadlineReads -= 1;
  }
}

/** A preparation that ended after its deadline stopped waiting is kept this long for the next try. */
const PREPARED_KEPT_MS = 30_000;
interface Preparing { work: Promise<void>; since: number; patience: number; late: boolean; done: boolean }
const preparing = new Map<string, Preparing>();

async function prepareSoon(matchId: string): Promise<void> {
  const unavailable = () => new RoomError('room_content_unavailable', 503);
  const before = preparing.get(matchId);
  // What came too late for the last try is used now, not asked for again: each try could be as slow.
  if (before?.late && (before.done || isPrepared(matchId))) {
    preparing.delete(matchId);
    return;
  }
  if (before?.late && Date.now() - before.since < before.patience) throw unavailable();
  let mine = before;
  if (!mine || mine.late) {
    const started: Preparing = { work: prepare(matchId, deadlineRead), since: Date.now(), patience: before ? before.patience * 2 : PREPARE_AGAIN_MS, late: false, done: false };
    const forget = () => { if (preparing.get(matchId) === started) preparing.delete(matchId); };
    started.work.then(() => {
      started.done = true;
      if (started.late) setTimeout(forget, PREPARED_KEPT_MS).unref?.();
      else forget();
    }, forget);
    preparing.set(matchId, started);
    mine = started;
  }
  const crowded = [...preparing.values()].some((other) => other.late && !other.done);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { mine.late = true; reject(unavailable()); }, crowded ? EXPIRE_WAIT_CROWDED_MS : EXPIRE_WAIT_MS);
  });
  try {
    await Promise.race([mine.work, late]);
  } catch (error) {
    // Only the optional names could not be looked up (slow, or every place was taken): the match goes on without them.
    if (!isPrepared(matchId)) throw error;
  } finally {
    clearTimeout(timer);
  }
}

const effectsOf = (row: RoomMatchRow, seats: RoomSeatRow[], status: RoomStatus, timer: RoomEffects['timer']): RoomEffects => ({
  matchId: row.id, lobbyId: row.lobby_id, userIds: seats.map((s) => s.user_id), status, timer,
  finished: status === 'completed' || status === 'cancelled',
  ...(row.partner_pool ? { partner: true } : {}),
});

/**
 * Whether a seat's ready mark counts: judged by the database clock when the seat row was read (`ready_now`). An ordinary
 * mark is stamped before that read and always counts; one set ahead (a computer seat's) waits for its moment.
 */
const isReady = (s: Pick<RoomSeatRow, 'ready_at' | 'ready_now'>): boolean => s.ready_at !== null && s.ready_now !== false;

const admittedSeats = (seats: RoomSeatRow[]) => seats.filter((s) => s.admitted).sort((a, b) => a.seat! - b.seat!);

function resultOf(engine: AnyRoomEngine, state: EngineState, seats: RoomSeatRow[]): RoomResult {
  const userOf = new Map(admittedSeats(seats).map((s) => [s.seat!, s.user_id]));
  return {
    reason: 'score',
    standings: engine.standings(state).map((s) => ({
      seat: s.seat, userId: userOf.get(s.seat)!, points: s.points, roundWins: s.roundWins, place: s.place, withdrawn: state.status[s.seat] === 'withdrawn',
    })),
  };
}

const cancelledResult = (): RoomResult => ({ reason: 'cancelled', standings: [] });

/** A Season 3 write at a match's end: a failure is logged and never undoes or blocks the end of the match itself. */
const besideFinish = <T, F>(tx: TransactionSql, matchId: string, what: string, work: (sp: TransactionSql) => Promise<T>, fallback: F): Promise<T | F> =>
  besideTx(tx, work, (error) => {
    logger.error({ err: error, matchId }, `${what} failed at the end of a room match; the match ended without it`);
    return fallback;
  });

/**
 * Ends a match. `partnerCause`: how a partner's match ended where its final state cannot say (at the ready gate, or called
 * off by the server).
 */
async function finishMatch(tx: TransactionSql, row: Pick<RoomMatchRow, 'id' | 'lobby_id' | 'partner_pool'>, data: Parameters<typeof roomRepo.finish>[2], forfeited: readonly boolean[] | null = null, rewarded = true, partnerCause?: PartnerRankedCause): Promise<void> {
  // A partner's match is worth that partner's points and nothing of Quizball's.
  if (row.partner_pool) {
    await roomRepo.finish(tx, row, data);
    await besideFinish(tx, row.id, 'Partner match bot release', (sp) => freeZoneBotTx(sp, row.id), undefined);
    await settlePartnerKickOffSafely(tx, row.id, data.state, partnerCause);
    return;
  }
  // An online table frees its bots and pays its places here, in the transaction that ends it (its result carries the coins).
  // If that fails, its bots are freed on their own (not held for hours) and `retryTablePayouts` pays the table later: a
  // completed table whose standings carry no coins is one that was never paid.
  const result = await besideFinish(tx, row.id, 'Online table finish', (sp) => finishOnlineTable(sp, row.id, data.status, data.result, forfeited, rewarded), null);
  if (result === null) await besideFinish(tx, row.id, 'Online table bot release', (sp) => releaseTableBots(sp, row.id), undefined);
  data = { ...data, result: result ?? data.result };
  await roomRepo.finish(tx, row, data);
  // A rated table (one with an admission) gets its outcome here; if that fails, the rank reconciler writes it later.
  await besideFinish(tx, row.id, 'Rated outcome', (sp) => recordRoomOutcomeTx(sp, row.id, data), false);
}

/** Seats whose time to come back is running. A seat already given up has none, also when its game still calls it away. */
const awaySeats = (seats: RoomSeatRow[], state: EngineState) =>
  admittedSeats(seats).filter((s) => s.active && state.status[s.seat!] === 'away' && s.absence_deadline_at);

interface Loaded { row: RoomMatchRow; seats: RoomSeatRow[]; content: unknown; engine: AnyRoomEngine }

async function load(tx: TransactionSql, matchId: string): Promise<Loaded | null> {
  const row = await roomRepo.lockMatch(tx, matchId);
  if (!row) return null;
  const seats = await roomRepo.seats(tx, row.id);
  const engine = roomEngineFor(row.game, row.engine_version);
  // A game or engine version this build does not have (a newer replica started the match during a deploy): it is not
  // ours to touch. Interactive callers get a retryable refusal; timers and presence checks let it be.
  if (!engine) throw new RoomError(ENGINE_UNSUPPORTED, 503);
  const content = await contentOf(tx, row, engine);
  if (content === null) {
    // Content gone (retention or a bug): only a cancel can end it cleanly.
    if (isLive(row.status)) await finishMatch(tx, row, { status: 'cancelled', state: row.state, result: cancelledResult() }, null, true, { kind: 'server_failure' });
    return null;
  }
  let ready: unknown;
  try {
    ready = await hydrated(engine, content, row.state, tx);
  } catch (error) {
    // Something the match needs left memory (an evicted Russian or Greek version): the next call hydrates before the lock.
    contentCache.delete(row.id);
    if (error instanceof RoomContentUnavailable) throw new RoomError('room_content_unavailable', 503);
    throw error;
  }
  if (isLive(row.status)) markHydrated(row.id, ready);
  return { row, seats, content: ready, engine };
}

/**
 * Writes the state after any change, under the caller's lock. A terminal engine phase ends the match in the same
 * transaction. Non-critical post-match projections (category stats, item crowd, badge facts) are scheduled on
 * `afterCommit` so they run in isolated transactions AFTER the `room_matches` row lock is released.
 */
async function persist(tx: TransactionSql, l: Loaded, state: EngineState, started = false, afterCommit?: AfterCommit, partnerCause?: PartnerRankedCause): Promise<RoomEffects> {
  const seats = await roomRepo.seats(tx, l.row.id);
  const status = l.engine.terminal(state);
  if (status) {
    const contentSnapshot = l.content;
    const engine = l.engine;
    const matchId = l.row.id;
    const game = l.row.game;
    contentCache.delete(matchId);
    await finishMatch(tx, l.row, { status, state, result: status === 'completed' ? resultOf(engine, state, seats) : cancelledResult() }, engine.forfeited?.(state) ?? null, engine.rewarded?.(state) ?? true, partnerCause);
    if (status === 'completed') {
      if (afterCommit) {
        if (engine.categoryStats) {
          afterCommit.push({
            what: 'Category stats',
            run: async () => {
              const stats = engine.categoryStats!(state);
              await roomRepo.withTx((ptx) => recordCategoryStats(ptx, matchId, game, seats, stats));
            },
          });
        }
        // (What a prize player answers is no measure of a question.)
        if (engine.itemAnswers && !l.row.partner_pool) {
          afterCommit.push({
            what: 'Question crowd',
            run: async () => {
              const answers = engine.itemAnswers!(state, contentSnapshot);
              await roomRepo.withTx((ptx) => recordItemAnswers(ptx, matchId, game, seats, answers));
            },
          });
        }
        // Always schedule when the engine defines `badgeFacts`, even if it returns null: `recordRoomBadgeFacts` writes the receipt for null too.
        if (engine.badgeFacts) {
          afterCommit.push({
            what: 'Badge facts',
            run: async () => {
              const facts = engine.badgeFacts!(state);
              await roomRepo.withTx((ptx) => recordRoomBadgeFacts(ptx, matchId, seats, facts));
            },
          });
        }
      } else {
        if (engine.categoryStats) await recordCategoryStats(tx, matchId, game, seats, engine.categoryStats(state));
        if (engine.itemAnswers && !l.row.partner_pool) await recordItemAnswers(tx, matchId, game, seats, engine.itemAnswers(state, contentSnapshot));
        if (engine.badgeFacts) await recordRoomBadgeFacts(tx, matchId, seats, engine.badgeFacts(state));
      }
    }
    return effectsOf(l.row, seats, status, null);
  }
  // A seat the board took out (missed turns) at a queue match is given up at once, as a leave is: its player can search
  // again while the others finish, instead of being sent back to a game they no longer play.
  const out = l.row.lobby_id === null ? l.engine.takenOut?.(state) ?? null : null;
  if (out) {
    for (const s of admittedSeats(seats)) {
      if (s.active && out[s.seat!]) await roomRepo.deactivate(tx, l.row.id, s.user_id);
    }
  }
  const absences = awaySeats(seats, state).map((s) => s.absence_deadline_at!.getTime());
  const deadline = new Date(Math.min(state.deadline, ...absences));
  const saved = await roomRepo.saveState(tx, l.row.id, { status: 'active', state, deadlineAt: deadline, started });
  return effectsOf(l.row, seats, 'active', { token: saved.phase_token, dueAt: saved.phase_deadline_at });
}

/** The engine's clock up to `nowMs`: every boundary already due, and an early close once everyone eligible is in. */
function runClock(l: Loaded, state: EngineState, nowMs: number): EngineState {
  for (let i = 0; i < 4 && !l.engine.terminal(state); i += 1) {
    const next = l.engine.tick(state, l.content, nowMs);
    if (next === state) break;
    state = next;
  }
  return state;
}

/**
 * Brings an active match up to the database clock, before any action is applied. Due boundaries are settled in time
 * order: the engine's own deadlines (intro → question → reveal → next) and each away seat's absence deadline (seats
 * sharing a deadline are withdrawn as one batch; on a tie the engine goes first). So a match that was already over is
 * never reversed by a later absence, and an absence that came first can end the match before a later reveal.
 * A scheduler deadline missed by more than ROOM_OUTAGE_MS means the server was not running: every open absence window
 * is rebased (what it had left, at least ROOM_OUTAGE_GRACE_MS, from now; the outage is not charged) and the engine
 * gives its open phase a fresh window, whichever deadline revealed the outage.
 * `changed` also covers rebased absence rows, so the caller persists the new scheduler deadline (never rebasing twice).
 */
async function advance(tx: TransactionSql, l: Loaded, atMs = l.row.now.getTime()): Promise<{ state: EngineState; changed: boolean }> {
  const nowMs = l.row.now.getTime();
  const outageStart = l.row.phase_deadline_at;
  let state = l.row.state as EngineState;
  const before = state;
  if (wasDown(l)) {
    const rebased = l.seats.some((s) => s.active && !s.connected && s.absence_deadline_at);
    if (rebased) {
      await roomRepo.rebaseAbsences(tx, l.row.id, outageStart!, l.row.now, ROOM_OUTAGE_GRACE_MS);
      l.seats = await roomRepo.seats(tx, l.row.id);
    }
    state = runClock(l, l.engine.afterOutage(state, l.content, nowMs), nowMs);
    return { state, changed: rebased || state !== before };
  }
  state = await settleTo(tx, l, state, atMs);
  return { state, changed: state !== before };
}

/** Every due boundary up to `nowMs`, in time order (see `advance`), under the caller's lock. */
async function settleTo(tx: TransactionSql, l: Loaded, state: EngineState, nowMs: number): Promise<EngineState> {
  for (let i = 0; i < 40 && !l.engine.terminal(state); i += 1) {
    const current = state;
    const away = awaySeats(l.seats, current);
    const nextAbsence = Math.min(...away.map((s) => s.absence_deadline_at!.getTime()));
    const nextEngine = current.deadline;
    if (Math.min(nextAbsence, nextEngine) > nowMs) break;
    if (nextAbsence < nextEngine) {
      const batch = away.filter((s) => s.absence_deadline_at!.getTime() === nextAbsence);
      state = l.engine.seatsChanged(current, batch.map((s): RoomSeatChange => ({ seat: s.seat!, change: 'leave' })), nextAbsence);
      for (const s of batch) await roomRepo.deactivate(tx, l.row.id, s.user_id);
      l.seats = l.seats.map((s) => (batch.includes(s) ? { ...s, active: false } : s));
    } else {
      state = l.engine.tick(current, l.content, nextEngine);
      if (state === current) break;
    }
  }
  // Then the present moment: the early close, once everyone eligible is in.
  return runClock(l, state, nowMs);
}

const wasDown = ({ row }: Loaded): boolean => !!row.phase_deadline_at && row.now.getTime() - row.phase_deadline_at.getTime() > ROOM_OUTAGE_MS;

/** The open question is due, but an answer to it (not `except`) has reached a server and is still waiting to be handled. */
async function answerGoesFirst(l: Loaded, except?: string): Promise<boolean> {
  const overdueMs = l.row.phase_deadline_at ? l.row.now.getTime() - l.row.phase_deadline_at.getTime() : -1;
  if (overdueMs < 0 || overdueMs >= ANSWER_FIRST_MAX_MS || !l.engine.openToAnswers?.(l.row.state as EngineState)) return false;
  return waitingAnswers.any(l.row.id, except);
}

/** The database clock when a command reached this process (`receivedAt`, its `performance.now()`), never over ROOM_OUTAGE_MS ago. */
function arrivalMs({ row }: Loaded, receivedAt: number | undefined): number {
  const waited = receivedAt === undefined || row.clockAskedAt === undefined ? 0 : row.clockAskedAt - receivedAt;
  return row.now.getTime() - Math.round(Math.min(ROOM_OUTAGE_MS, Math.max(0, waited)));
}

/**
 * A partner's match that never got past its ready gate: the one player who did not come ended it. Against a computer
 * player nobody was made to wait, and the page may never have heard of the match: that one is nobody's fault.
 */
function gateCause(l: Loaded): PartnerRankedCause {
  if (wasDown(l) || !isRoomGameEnabled(l.row.game)) return { kind: 'server_failure' };
  const missing = l.seats.filter((s) => !s.active || !isReady(s));
  return missing.length === 1 && !l.seats.some((s) => s.is_ai) ? { kind: 'early_leave', leaverUserId: missing[0]!.user_id } : { kind: 'pre_match_abort' };
}

/** Closes the ready gate: ready seats are admitted (2+), the rest leave the match; fewer than 2 = cancelled. */
async function closeGate(tx: TransactionSql, l: Loaded, force: boolean, afterCommit?: AfterCommit): Promise<RoomEffects> {
  // A seat marked ready ahead of time (a queue table's computer seat: see seatTable) is not ready until then.
  const ready = l.seats.filter((s) => s.active && isReady(s));
  const allReady = l.seats.filter((s) => s.active).every(isReady);
  if (!force && !allReady) return effectsOf(l.row, l.seats, 'ready', null);
  // A match made before its game was switched off never starts.
  if (ready.length < 2 || !isRoomGameEnabled(l.row.game)) {
    await finishMatch(tx, l.row, { status: 'cancelled', state: null, result: cancelledResult() }, null, true, gateCause(l));
    return effectsOf(l.row, l.seats, 'cancelled', null);
  }
  const admitted = ready.sort((a, b) => a.slot - b.slot).map((s, seat) => ({ userId: s.user_id, seat }));
  await roomRepo.admit(tx, l.row.id, admitted);
  const nowMs = l.row.now.getTime();
  const localeOf = await roomRepo.lockSeatLocales(tx, l.row.id);
  // Only a version this process holds (prepare warmed it): nothing is loaded under the match lock.
  const active = knownActiveRussianVersion();
  const russianVersion = active && heldRussianIndex(active) ? active : null;
  const activeGreek = knownActiveGreekVersion();
  const activeArabic = knownActiveArabicVersion();
  const greekVersion = activeGreek && heldGreekIndex(activeGreek) ? activeGreek : null;
  const arabicVersion = activeArabic && admitted.some(a => localeOf.get(a.userId) === 'ar') && heldArabicIndex(activeArabic) ? activeArabic : null;
  const host = await roomRepo.lobbyHost(tx, l.row.lobby_id);
  const hostSeat = admitted.find((a) => a.userId === host)?.seat ?? null;
  // A ranked queue table's computer seat and its pinned strength (from the table's admission; nothing for other matches).
  const online = await onlineStartContext(tx, l.row.id, admitted);
  let state = l.engine.start(admitted.length, l.content, nowMs, { locales: admitted.map((a) => localeOf.get(a.userId)!), russianVersion, greekVersion, arabicVersion, hostSeat, ...online });
  // What the match froze (its Russian names) is attached before anything reads it.
  l = { ...l, content: await hydrated(l.engine, l.content, state, tx) };
  markHydrated(l.row.id, l.content);
  // Admitted but without a socket right now: away from the start, with its own absence window.
  const away = ready.filter((s) => !s.connected);
  if (away.length > 0) {
    const seatOf = new Map(admitted.map((a) => [a.userId, a.seat]));
    state = l.engine.seatsChanged(state, away.map((s): RoomSeatChange => ({ seat: seatOf.get(s.user_id)!, change: 'away' })), nowMs);
    for (const s of away) await roomRepo.setAbsenceDeadline(tx, l.row.id, s.user_id, new Date(nowMs + absenceWindow(s, l)));
  }
  return persist(tx, l, state, true, afterCommit);
}

/**
 * A ready gate whose deadline has passed is closed before anything else is applied (a leave, a presence change, a
 * command), so the roster and the scoring are judged on the gate's own terms. Returns the reloaded match (null when
 * the gate cancelled it) and the gate's effects, which the caller returns when it has nothing newer.
 */
async function settleGate(tx: TransactionSql, l: Loaded, afterCommit?: AfterCommit): Promise<{ l: Loaded | null; effects: RoomEffects | null }> {
  if (l.row.status !== 'ready' || !l.row.phase_deadline_at || l.row.phase_deadline_at.getTime() > l.row.now.getTime()) return { l, effects: null };
  const effects = await closeGate(tx, l, true, afterCommit);
  return { l: effects.status === 'active' ? await load(tx, l.row.id) : null, effects };
}

/**
 * Under the match lock: this user is here. A connected seat only bumps its presence generation (an older disconnect
 * check then does nothing); a seat marked away comes back, charged for the time away, unless the catch-up already
 * withdrew it. Used by connects/resyncs, and by a ready or a guess (which prove the player is here too).
 */
async function presentLocked(tx: TransactionSql, l: Loaded, userId: string, afterCommit?: AfterCommit): Promise<RoomEffects | null> {
  const me = seatOf(l, userId);
  if (!me.active) return null;
  if (me.connected) {
    await roomRepo.bumpPresence(tx, l.row.id, userId);
    return null;
  }
  const nowMs = l.row.now.getTime();
  if (l.row.status === 'ready') {
    await roomRepo.markPresent(tx, l.row.id, userId, 0);
    return effectsOf(l.row, await roomRepo.seats(tx, l.row.id), 'ready', null);
  }
  if (l.row.status !== 'active' || !me.admitted) return null;
  const advanced = await advance(tx, l);
  const seat = l.seats.find((s) => s.user_id === userId) ?? me; // re-read: an outage may have moved the window
  if (!seat.active || advanced.state.status[me.seat!] === 'withdrawn') return advanced.changed ? persist(tx, l, advanced.state, false, afterCommit) : null;
  const until = seat.absence_deadline_at?.getTime() ?? nowMs;
  const charge = seat.absent_since ? Math.min(nowMs, until) - seat.absent_since.getTime() : 0;
  await roomRepo.markPresent(tx, l.row.id, userId, charge);
  // Back may make this seat the last one the open question waited for (it had answered before dropping).
  return persist(tx, l, runClock(l, l.engine.seatsChanged(advanced.state, [{ seat: me.seat!, change: 'back' }], nowMs), nowMs), false, afterCommit);
}

/** How long this absence may last: the game's own allowance (a slow game gives more), else the runtime's. */
const absenceWindow = (s: RoomSeatRow, { row, engine }: Pick<Loaded, 'row' | 'engine'>) =>
  (row.partner_pool && s.absences >= PARTNER_MAX_ABSENCES ? 0
    : Math.max(0, Math.min(row.partner_pool ? PARTNER_AWAY_MS : engine.absence?.awayMs ?? ROOM_AWAY_MS, (engine.absence?.budgetMs ?? ROOM_AWAY_BUDGET_MS) - s.absence_used_ms)));

function seatOf(l: Loaded, userId: string): RoomSeatRow {
  const me = l.seats.find((s) => s.user_id === userId);
  if (!me) throw new RoomError('not_in_match', 403);
  return me;
}

/** A game's gap diagnostics never break a command: a throwing hook is logged and ignored. */
function gapsFrom(diagnose: () => GapSeen[] | undefined): GapSeen[] {
  try {
    return diagnose() ?? [];
  } catch (error) {
    logger.warn({ err: error }, 'Room content gaps hook failed');
    return [];
  }
}


/**
 * The seat cards a snapshot carries. Kick Off reads its own (with its form). Any other game's queue match of two, at
 * its ready gate, gets the profile part (flag and club) for the Season 3 showdown drawn there.
 */
function cardsOf(engine: AnyRoomEngine | null, row: Pick<RoomMatchRow, 'id' | 'lobby_id' | 'status'>, seats: ReadonlyArray<{ user_id: string; is_ai?: boolean }>, waitMs?: number): Promise<Map<string, RoomSeatCard>> | null {
  if (engine?.seatCards) return engine.seatCards(row.id, seats, waitMs);
  if (row.lobby_id !== null || row.status !== 'ready' || seats.length !== 2) return null;
  return profileCards(row.id, seats, waitMs);
}

const publicDeadlineIso = (ms: number): string | null => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/**
 * A partner's match is played for prizes, so the page is told less while a question is open: not the check that says at
 * once whether a tap was right (trying all four options against it gives the answer away), nor how the rival did.
 */
function withoutHints(view: unknown): unknown {
  if (!view || typeof view !== 'object') return view;
  const { tapCheck: _check, opponentResult: _rival, ...rest } = view as Record<string, unknown>;
  return { ...rest, opponentResult: null };
}

/** The names a partner's players go by there (their own row's nickname is an internal handle). */
const partnerNames = (row: RoomMatchRow, seats: RoomSeatRow[]): Promise<Map<string, string>> | null =>
  (row.partner_pool ? partnerDisplayNames(seats.filter((s) => !s.is_ai).map((s) => s.user_id)) : null);

function projectSnapshot(row: RoomMatchRow, seats: RoomSeatRow[], state: EngineState | null, content: unknown, engine: AnyRoomEngine | null, userId: string, localeOverride?: RoomLocale, cards: Map<string, RoomSeatCard> | null = null, flair: Map<string, Flair> | null = null, items: Map<string, StageItems> | null = null, names: Map<string, string> | null = null) {
  const me = seats.find((s) => s.user_id === userId);
  if (!me) return null;
  const locale = localeOverride ?? me.locale;
  const seatView = (s: RoomSeatRow) => ({
    seat: s.seat, slot: s.slot, userId: s.user_id, username: names?.get(s.user_id) ?? s.nickname ?? 'Jugador', avatarUrl: s.avatar_url,
    // Ready once its time has come (a computer seat of a queue table is marked ready a moment ahead: see seatTable).
    avatarCustomization: s.avatar_customization, isGuest: s.is_guest, ready: isReady(s), connected: s.connected,
    admitted: s.admitted, active: s.active,
    // A seat whose card is still being read goes without it (a later snapshot carries it).
    ...(cards?.has(s.user_id) ? { form: cards.get(s.user_id)!.form, clubId: cards.get(s.user_id)!.clubId, country: cards.get(s.user_id)!.country } : {}),
    // Season 3 frame + stamp, title and pin 1 (a seat whose flair isn't read yet goes without).
    // No pins at a queue match (as at its found moment): computer seats never have any, so they would set one apart.
    ...(flair?.has(s.user_id) ? { flair: row.lobby_id === null ? { ...flair.get(s.user_id)!, pins: [] } : flair.get(s.user_id) } : {}),
    // Season 3: the bought ball, celebration and tifo the seat wears on a 3D set (absent: the free ones).
    ...(items?.has(s.user_id) ? { items: items.get(s.user_id) } : {}),
  });
  const seen = state && content !== null && engine && me.admitted ? engine.view(state, content, me.seat!, locale) : null;
  const view = row.partner_pool ? withoutHints(seen) : seen;
  return {
    matchId: row.id,
    lobbyId: row.lobby_id,
    game: row.game,
    /** The match's engine version: a version an older bundle cannot draw is delivered only to tabs that declare it. */
    engineVersion: row.engine_version,
    stateVersion: row.state_version,
    status: row.status,
    phaseToken: row.phase_token,
    // A game with computer seats publishes its own deadline: the scheduler's also holds the bot's next move.
    phaseDeadlineAt: (state && row.status === 'active' && engine?.publicDeadline ? publicDeadlineIso(engine.publicDeadline(state)) : null) ?? row.phase_deadline_at?.toISOString() ?? null,
    serverNow: row.now.toISOString(),
    me: { userId, admitted: me.admitted, active: me.active, left: me.left_at !== null, seat: me.seat, slot: me.slot, ready: me.ready_at !== null },
    seats: seats.map(seatView),
    view,
    // Coins are the viewer's own: another seat's 0 would tell a computer seat (or a capped day) apart.
    result: row.result ? { ...row.result, standings: row.result.standings.map(({ coins, ...s }) => (s.userId === userId && coins !== undefined ? { ...s, coins } : s)) } : null,
  };
}

export const roomService = {
  /**
   * Host start of a ready room (2–6 members). The questions are picked before the transaction; the transaction re-checks
   * the room (exactly these members, all ready, still waiting, same game) and flips it active with the match.
   */
  async createFromLobby(input: {
    lobbyId: string; game: RoomGameId; options?: unknown; players: Array<{ userId: string; isGuest: boolean; isBot?: boolean; skill?: number; locale?: string | null }>;
    /** The newest engine version every human seat's screen can draw (see RoomDealContext.maxVersion). */
    maxVersion?: number;
    /** 'queue': a matchmaking queue started it (stored on the match). */
    origin?: 'queue';
    /** The partner whose queue started it (Freecroco): a match of its own players, or of one and a bot. */
    partnerPool?: string;
    /**
     * Runs in the transaction that creates the match, after its rows exist (a queue's rated admission: written with the
     * seating or not at all). A throw rolls the match back.
     */
    onCreatedTx?: (tx: TransactionSql, matchId: string) => Promise<void>;
  }): Promise<RoomEffects> {
    // The kill switch holds here too, so no path into a room (lobby start, matchmaking, bot fallback) can bypass it.
    if (!isRoomGameEnabled(input.game)) throw new RoomError('room_game_disabled', 409);
    // A bot seat (zone match practice) is a seat like any other, but it is no lobby member and never readies itself.
    const humans = input.players.filter((p) => !p.isBot);
    if (humans.length < 1 || input.players.length < 2 || input.players.length > roomGameSeats(input.game, ROOM_MAX_SEATS)) throw new RoomError('room_needs_players');
    const engine = currentRoomEngine(input.game);
    const options = engine.parseOptions(input.options ?? null);
    if (options === undefined) throw new RoomError('room_options_invalid');
    const locales = [...new Set(humans.flatMap((p) => (p.locale ? [p.locale] : [])))];
    const unknownLocale = humans.some((p) => !p.locale);
    const dealt = await engine.deal(
      (wanted, tag, opts) => roomRepo.pickPool(input.game, opts?.history === false ? [] : humans.map((p) => p.userId), wanted, tag ?? null, opts?.audience ?? null, opts?.categories ?? null, opts?.source ?? 'pool', input.origin !== 'queue', opts?.market ?? null),
      options, input.players.length, {
        locales, unknownLocale, players: input.players.map((p) => ({ userId: p.userId, isGuest: p.isGuest, isBot: !!p.isBot, ...(p.skill !== undefined ? { skill: p.skill } : {}) })),
        ...(input.maxVersion !== undefined ? { maxVersion: input.maxVersion } : {}),
        origin: input.origin ?? null,
      },
    );
    if (!dealt) throw new RoomError('room_pool_short', 503);
    // Checked before the room is claimed; what is stored is the pack as dealt (an engine may parse it into more).
    const parsedContent = await parseContentInSlices(engine, dealt.content);
    const engineVersion = engine.versionForContent?.(parsedContent) ?? engine.versionFor?.(options) ?? engine.version;
    const created = await roomRepo.withTx(async (tx) => {
      // The room must still hold the options this content was dealt for (the host may have changed them meanwhile).
      const claimed = await roomRepo.claimLobby(tx, input.lobbyId, input.game, humans.map((p) => p.userId), input.options ?? null);
      if (!claimed) throw new RoomError('room_changed', 409);
      const created = await roomRepo.insertMatch(tx, {
        game: input.game, engineVersion, lobbyId: input.lobbyId, readyMs: ROOM_READY_MS,
        itemIds: dealt.itemIds, content: dealt.content, seats: input.players, origin: input.origin ?? null, partnerPool: input.partnerPool ?? null,
      });
      for (const bot of input.players.filter((p) => p.isBot)) {
        await roomRepo.markReady(tx, created.id, bot.userId, 'en');
        await roomRepo.markPresent(tx, created.id, bot.userId, 0);
      }
      if (input.onCreatedTx) await input.onCreatedTx(tx, created.id);
      return {
        matchId: created.id, lobbyId: input.lobbyId, userIds: input.players.map((p) => p.userId), status: 'ready',
        timer: { token: created.phase_token, dueAt: created.phase_deadline_at }, finished: false, engineVersion,
      } satisfies RoomEffects;
    });
    // The seat cards start loading now, so the first snapshot (the ready gate's) usually has them without waiting.
    if (engine.seatCards) void engine.seatCards(created.matchId, input.players.map((p) => ({ user_id: p.userId, is_ai: !!p.isBot })), 0).catch(() => {});
    // After the commit, before anyone is told: a "no live seat" read stamped earlier than this cannot know the match.
    // The clock read never fails a committed start (its caller would treat the live match as not created).
    return { ...created, startedAtMs: await roomRepo.dbNowMs().catch(() => Date.now()) };
  },

  /** A seat's screen is up. When every seat is, the gate closes early and the match starts. */
  async ready(matchId: string, userId: string, locale: RoomLocale, clientGames?: readonly string[], options?: { deferPostCommit?: boolean }): Promise<RoomEffects | null> {
    // Arabic rosters are large. Only warm one for an Arabic seat in a word game, outside the lock.
    if (locale === 'ar') {
      const match = await roomRepo.getMatch(matchId);
      if (match?.game === 'name_chain' || match?.game === 'shared_player') {
        const version = await activeArabicVersion().catch(() => null);
        if (version) await arabicIndex(version).catch(() => undefined);
      }
    }
    await prepare(matchId);
    return withRoomTx(async (tx, afterCommit) => {
      const l = await load(tx, matchId);
      if (!l) return null;
      const me = seatOf(l, userId);
      if (!clientCanPlay(l.row.game, clientGames, l.row.engine_version)) throw new RoomError('client_outdated', 409);
      // A ready on a running match (a screen that reconnected) is a presence: an older disconnect check must not win.
      if (l.row.status === 'active') return (await presentLocked(tx, l, userId, afterCommit)) ?? effectsOf(l.row, l.seats, 'active', null);
      if (l.row.status !== 'ready') return effectsOf(l.row, l.seats, l.row.status, null);
      // A ready after the gate closed cannot join: the gate is judged here, not only by the timer. A caller the gate
      // admitted is here, though (an older disconnect check must not mark them away).
      if (l.row.phase_deadline_at && l.row.phase_deadline_at.getTime() <= l.row.now.getTime()) {
        const closed = await closeGate(tx, l, true, afterCommit);
        const started = closed.status === 'active' ? await load(tx, l.row.id) : null;
        return (started && (await presentLocked(tx, started, userId, afterCommit))) || closed;
      }
      if (!me.active) return effectsOf(l.row, l.seats, 'ready', null);
      await roomRepo.markReady(tx, l.row.id, userId, locale);
      if (me.connected) await roomRepo.bumpPresence(tx, l.row.id, userId);
      else await roomRepo.markPresent(tx, l.row.id, userId, 0);
      const seats = await roomRepo.seats(tx, l.row.id);
      return closeGate(tx, { ...l, seats }, false, afterCommit);
    }, options);
  },

  /**
   * One game command. Order: ownership, idempotency (same id + same payload replays; changed payload is refused),
   * status, the clock catch-up (a command after a deadline meets the state that followed it), then the rules.
   * `receivedAt`: this process's `performance.now()` when it arrived, for the commands a game judges by that.
   */
  async command(matchId: string, userId: string, commandId: string, raw: unknown, receivedAt?: number, options?: { deferPostCommit?: boolean }): Promise<{ result: RoomCommandResult; effects: RoomEffects | null; told?: RoomAnswerTold | null }> {
    await prepare(matchId);
    const hash = stableHash(raw);
    // Content gaps the command revealed, recorded only once it has committed (a retried transaction starts over).
    const seen: { gaps: GapSeen[]; locale: string | null; game: string | null } = { gaps: [], locale: null, game: null };
    const out = await withRoomTx(async (tx, afterCommit) => {
      seen.gaps = [];
      const loaded = await load(tx, matchId);
      if (!loaded) throw new RoomError('room_not_found', 404);
      seatOf(loaded, userId);
      // Whatever this command turns out to be (new, replayed, refused), it proves the player is here, so the gate and
      // their presence are settled first; the effects of that settling are always returned (their snapshots, a result).
      const gate = await settleGate(tx, loaded, afterCommit);
      let l = gate.l ?? loaded;
      let carried = gate.effects;
      if (gate.l && l.row.status === 'active' && seatOf(l, userId).active) {
        const back = await presentLocked(tx, l, userId, afterCommit);
        if (back) {
          carried = back;
          l = (await load(tx, l.row.id)) ?? l;
        }
      }
      const previous = await roomRepo.findCommand(tx, l.row.id, userId, commandId);
      if (previous) {
        if (previous.payload_hash !== hash) return { result: { ok: false, code: 'command_id_reused' }, effects: carried };
        return { result: previous.result as RoomCommandResult, effects: carried };
      }
      const me = seatOf(l, userId);
      const record = async (result: RoomCommandResult) => { await roomRepo.insertCommand(tx, l.row.id, userId, commandId, hash, result); return result; };
      if (!gate.l || l.row.status !== 'active') return { result: await record({ ok: false, code: 'not_active' }), effects: carried };
      if (!me.admitted) return { result: await record({ ok: false, code: 'excluded' }), effects: carried };
      const parsed = l.engine.commandSchema.safeParse(raw);
      const nowMs = l.row.now.getTime();
      const arrivedMs = arrivalMs(l, receivedAt);
      // Not once the clocks have moved for a server that was down or a player who was away: that time is past.
      const byArrival = parsed.success && !carried && !wasDown(l) && l.engine.judgedByArrival?.(l.row.state as EngineState, parsed.data, arrivedMs);
      const atMs = byArrival ? arrivedMs : nowMs;
      // Too late itself, it would only close the question on the one that waits.
      if (!carried && atMs >= (l.row.phase_deadline_at?.getTime() ?? Infinity) && await answerGoesFirst(l, commandId)) {
        return { result: await record({ ok: false, code: 'rejected' }), effects: null };
      }
      const advanced = await advance(tx, l, atMs);
      let state = advanced.state;
      let result: RoomCommandResult = { ok: true };
      let told: RoomAnswerTold | null = null;
      if (!parsed.success) result = { ok: false, code: 'invalid_command' };
      else {
        const applied = l.engine.apply(state, l.content, me.seat!, parsed.data, nowMs, atMs);
        seen.locale = me.locale;
        seen.game = l.row.game;
        if (applied.error) {
          const code = applied.error;
          result = { ok: false, code };
          seen.gaps = gapsFrom(() => l.engine.refusedGaps?.(state, l.content, parsed.data, code));
        } else {
          seen.gaps = gapsFrom(() => l.engine.gaps?.(state, applied.state, l.content, me.seat!, parsed.data));
          told = l.row.partner_pool ? null : l.engine.told?.(applied.state, me.seat!, parsed.data) ?? null;
          state = l.engine.tick(applied.state, l.content, nowMs); // early close when everyone is in
        }
      }
      if (atMs < nowMs) state = await settleTo(tx, l, state, nowMs);
      await record(result);
      if (state === l.row.state && !advanced.changed) return { result, effects: carried };
      return { result, effects: await persist(tx, l, state, false, afterCommit), told };
    }, options);
    if (seen.gaps.length > 0) contentGaps.recordAll(seen.gaps.map((g) => ({ ...g, game: g.game || seen.game || 'room', mode: 'room', locale: seen.locale })));
    return out;
  },

  /**
   * Leave the match on purpose: at the gate the seat simply drops out; from then on it is withdrawn (final).
   * `blocked`: a partner blocked this player. If nobody else is here at that moment both have dropped out, and the match
   * ends now by its score; an opponent who comes back later does not win it.
   */
  async leave(matchId: string, userId: string, options?: { deferPostCommit?: boolean; blocked?: boolean }): Promise<RoomEffects | null> {
    await prepare(matchId);
    return withRoomTx(async (tx, afterCommit) => {
      const loaded = await load(tx, matchId);
      if (!loaded) return null;
      seatOf(loaded, userId);
      const gate = await settleGate(tx, loaded, afterCommit);
      const l = gate.l;
      if (!l) return gate.effects;
      const me = seatOf(l, userId);
      if (!me.active) return gate.effects;
      await roomRepo.deactivate(tx, l.row.id, userId, true);
      if (l.row.status === 'ready') {
        const seats = await roomRepo.seats(tx, l.row.id);
        if (seats.filter((s) => s.active).length < 2) {
          await finishMatch(tx, l.row, { status: 'cancelled', state: null, result: cancelledResult() }, null, true, { kind: 'early_leave', leaverUserId: userId });
          return effectsOf(l.row, seats, 'cancelled', null);
        }
        return closeGate(tx, { ...l, seats }, false, afterCommit);
      }
      if (l.row.status !== 'active' || !me.admitted) return gate.effects;
      const advanced = await advance(tx, l);
      const others = l.seats.filter((s) => s.admitted && s.seat !== me.seat && advanced.state.status[s.seat!] !== 'withdrawn');
      if (options?.blocked && others.length > 0 && others.every((s) => advanced.state.status[s.seat!] === 'away')) {
        const gone = [me, ...others].map((s) => ({ seat: s.seat!, change: 'leave' as const }));
        return persist(tx, l, l.engine.seatsChanged(advanced.state, gone, l.row.now.getTime()), false, afterCommit, { kind: 'both_dropped' });
      }
      // The seat that left may have been the last one the open question was waiting for.
      return persist(tx, l, runClock(l, l.engine.seatsChanged(advanced.state, [{ seat: me.seat!, change: 'leave' }], l.row.now.getTime()), l.row.now.getTime()), false, afterCommit);
    }, options);
  },

  /**
   * No socket left for a seat (after the realtime debounce), fenced by the presence generation read when the
   * disconnect was seen. Rounds never pause: the seat is away with its own window, min(30 s, what is left of 60 s).
   */
  async absent(userId: string, fence: PresenceFence | null = null): Promise<RoomEffects | null> {
    const live = await roomRepo.liveMatchForUser(userId);
    if (!live || (fence && fence.matchId !== live.id)) return null;
    await prepare(live.id);
    return unlessUnsupported(withRoomTx(async (tx, afterCommit) => {
      const loaded = await load(tx, live.id);
      if (!loaded) return null;
      const first = seatOf(loaded, userId);
      if (!first.active || !first.connected || (fence !== null && first.presence_gen !== fence.gen)) return null;
      const gate = await settleGate(tx, loaded, afterCommit);
      const l = gate.l;
      if (!l) return gate.effects;
      const me = seatOf(l, userId);
      if (!me.active) return gate.effects;
      if (l.row.status === 'ready') {
        await roomRepo.markAbsent(tx, l.row.id, userId, null);
        return effectsOf(l.row, l.seats, 'ready', null);
      }
      if (l.row.status !== 'active' || !me.admitted) return gate.effects;
      const advanced = await advance(tx, l);
      if (advanced.state.status[me.seat!] === 'withdrawn' || l.engine.terminal(advanced.state)) {
        return advanced.changed ? persist(tx, l, advanced.state, false, afterCommit) : gate.effects;
      }
      await roomRepo.markAbsent(tx, l.row.id, userId, new Date(l.row.now.getTime() + absenceWindow(me, l)));
      return persist(tx, l, runClock(l, l.engine.seatsChanged(advanced.state, [{ seat: me.seat!, change: 'away' }], l.row.now.getTime()), l.row.now.getTime()), false, afterCommit);
    }));
  },

  /**
   * A seat is here (a socket connected, or its screen resynced). A seat whose absence deadline already passed was
   * withdrawn by the catch-up; otherwise its time away is charged and it plays on (an open question is still open).
   */
  async present(userId: string, clientGames?: readonly string[]): Promise<RoomEffects | null> {
    const live = await roomRepo.liveMatchForUser(userId);
    if (!live) return null;
    await prepare(live.id);
    return unlessUnsupported(withRoomTx(async (tx, afterCommit) => {
      const loaded = await load(tx, live.id);
      if (!loaded) return null;
      const gate = await settleGate(tx, loaded, afterCommit);
      if (!gate.l) return gate.effects;
      // A socket that cannot draw this game (a tab loaded before it shipped) does not bring the seat back.
      if (!clientCanPlay(gate.l.row.game, clientGames, gate.l.row.engine_version)) return gate.effects;
      return (await presentLocked(tx, gate.l, userId, afterCommit)) ?? gate.effects;
    }));
  },

  /**
   * The ready gate looked at again without anyone readying (a computer seat's ready moment has come): the match starts
   * if every seat is ready now, otherwise nothing changes. Never forces the gate.
   */
  async recheckGate(matchId: string): Promise<RoomEffects | null> {
    await prepare(matchId);
    return unlessUnsupported(withRoomTx(async (tx, afterCommit) => {
      const l = await load(tx, matchId);
      if (!l || l.row.status !== 'ready') return null;
      return closeGate(tx, { ...l, seats: await roomRepo.seats(tx, l.row.id) }, false, afterCommit);
    }));
  },

  presenceGeneration(userId: string): Promise<PresenceFence | null> {
    return roomRepo.presenceGeneration(userId);
  },

  /** The match deadline ran out (timer or recovery poll). An old phase token, or a deadline not yet due, changes nothing. */
  async expire(matchId: string, token: number | null, options?: { deferPostCommit?: boolean }): Promise<RoomEffects | null> {
    await prepareSoon(matchId);
    return unlessUnsupported(withRoomTx(async (tx, afterCommit) => {
      const l = await load(tx, matchId);
      if (!l || (l.row.status !== 'ready' && l.row.status !== 'active') || !l.row.phase_deadline_at) return null;
      if (token !== null && token !== l.row.phase_token) return null;
      if (l.row.phase_deadline_at.getTime() > l.row.now.getTime()) {
        // Nothing changed, so nobody is told: only the timer is set again.
        return { ...effectsOf(l.row, l.seats, l.row.status, { token: l.row.phase_token, dueAt: l.row.phase_deadline_at }), userIds: [] };
      }
      if (l.row.status === 'ready') return closeGate(tx, l, true, afterCommit);
      if (await answerGoesFirst(l)) return { ...effectsOf(l.row, l.seats, l.row.status, { token: l.row.phase_token, dueAt: new Date(l.row.now.getTime() + ANSWER_FIRST_MS) }), userIds: [] };
      const advanced = await advance(tx, l);
      return persist(tx, l, advanced.state, false, afterCommit);
    }, options));
  },

  /** Waits for all deferred post-commit projection tasks currently queued (for tests and graceful shutdown). */
  async drainPostCommit(): Promise<void> {
    while (postCommitInFlight.size > 0) {
      await Promise.allSettled([...postCommitInFlight]);
    }
  },

  /** The parsed content of a live match this replica has in memory; null when it has not read it. Not to be changed. */
  liveContent: (matchId: string): unknown | null => contentCache.get(matchId) ?? null,

  /**
   * Everything one user's screen needs, read without locks; null when the user has no seat row. The view is built
   * field by field (allow-list): before a question's reveal it never carries that question's value, its exact window,
   * or another seat's guess.
   */
  async snapshot(matchId: string, userId: string, localeOverride?: RoomLocale) {
    return (await this.snapshots(matchId, [userId], localeOverride)).get(userId) ?? null;
  },

  /** Load shared data once, then keep each recipient's locale and guesses private. */
  async snapshots(matchId: string, userIds: readonly string[], localeOverride?: RoomLocale) {
    const snapshots = new Map<string, NonNullable<ReturnType<typeof projectSnapshot>>>();
    if (userIds.length === 0) return snapshots;
    const row = await roomRepo.getMatch(matchId);
    if (!row) return snapshots;
    const seats = await roomRepo.seats(undefined, row.id);
    const members = new Set(seats.map((s) => s.user_id));
    const recipients = [...new Set(userIds)].filter((id) => members.has(id));
    if (recipients.length === 0) return snapshots;
    const state = row.state as EngineState | null;
    const engine = roomEngineFor(row.game, row.engine_version);
    const parsed = state && engine ? await contentOf(undefined, row, engine) : null;
    const content = parsed !== null && engine ? await hydrated(engine, parsed, state) : null;
    const signedIn = seats.filter((s) => !s.is_guest).map((s) => s.user_id);
    const [cards, flair, items, names] = await Promise.all([
      cardsOf(engine, row, seats),
      flairForMatch(row.id, signedIn),
      // Quiz Match deals its own celebration and tifo into the view (zone-match.loadouts): one source per match, or a bot's
      // two sets could disagree.
      row.game === ZONE_MATCH_GAME ? null : stageItemsForMatch(row.id, signedIn),
      partnerNames(row, seats),
    ]);
    for (const userId of recipients) {
      const snapshot = projectSnapshot(row, seats, state, content, engine, userId, localeOverride, cards, flair, items, names);
      if (snapshot) snapshots.set(userId, snapshot);
    }
    return snapshots;
  },

  async cancelStale(matchId: string): Promise<RoomEffects | null> {
    return roomRepo.withTx(async (tx) => {
      const row = await roomRepo.lockMatch(tx, matchId);
      if (!row || (row.status !== 'ready' && row.status !== 'active')) return null;
      const seats = await roomRepo.seats(tx, row.id);
      await finishMatch(tx, row, { status: 'cancelled', state: row.state, result: cancelledResult() }, null, true, { kind: 'server_failure' });
      logger.warn({ matchId, status: row.status }, 'Room match cancelled by the age cap');
      return effectsOf(row, seats, 'cancelled', null);
    });
  },

  setLocale: (matchId: string, userId: string, locale: RoomLocale) => roomRepo.setLocale(matchId, userId, locale),
  liveMatchFor: (userId: string) => roomRepo.liveMatchForUser(userId),
  livePointerFor: (userId: string) => roomRepo.livePointerFor(userId),
  connectedLiveSeats: (limit = 500, after: { userId: string; matchId: string } | null = null) => roomRepo.connectedLiveSeats(limit, after),
  hasLiveSeat: (userId: string, lobbyId: string) => roomRepo.hasLiveSeat(userId, lobbyId),
  sittingOutFor: (userId: string) => roomRepo.sittingOutMatchForUser(userId),
  dueMatches: (limit = 50) => roomRepo.dueMatches(limit),
  anyLive: () => roomRepo.anyLive(),
  staleLiveMatches: (limit = 20) => roomRepo.staleLiveMatches(ROOM_MAX_AGE_MS, limit),
  purgeEnded: () => roomRepo.purgeEnded(ROOM_RETENTION_DAYS, 5_000),

  /**
   * Completed matches whose per-category counts never got written (the write failed in the finishing transaction):
   * written now, from the stored final state. Idempotent (the receipt), one transaction per match. Returns how many.
   */
  async retryCategoryStats(limit = 20): Promise<number> {
    const games = ROOM_GAMES.filter((game) => currentRoomEngine(game).categoryStats);
    let done = 0;
    for (const match of await categoryStatsRepo.unrecorded(games, limit)) {
      const engine = roomEngineFor(match.game, match.engine_version);
      if (!engine?.categoryStats) continue;
      const stats = engine.categoryStats(match.state as EngineState);
      if (await roomRepo.withTx(async (tx) => recordCategoryStats(tx, match.id, match.game, await roomRepo.seats(tx, match.id), stats))) done += 1;
    }
    return done;
  },

  /** Completed queue matches whose badge evidence was never recorded: recorded now from the stored final state. */
  async retryBadgeFacts(limit = 20): Promise<number> {
    await badgeActivationTick();
    const games = ROOM_GAMES.filter((game) => currentRoomEngine(game).badgeFacts);
    let done = 0;
    const batch = await unrecordedBadgeMatches(games, limit, badgeSweepCursor);
    // A short batch reached the end: the next pass starts over (retrying any that failed).
    badgeSweepCursor = batch.length < limit ? null : { endedAt: batch[batch.length - 1]!.ended_at, id: batch[batch.length - 1]!.id };
    for (const match of batch) {
      const engine = roomEngineFor(match.game as RoomGameId, match.engine_version);
      const facts = engine?.badgeFacts ? engine.badgeFacts(match.state as EngineState) : null;
      const recorded = await roomRepo.withTx(async (tx) => recordRoomBadgeFacts(tx, match.id, await roomRepo.seats(tx, match.id), facts));
      if (recorded !== null) done += 1;
    }
    return done;
  },

  /**
   * Completed online tables whose finish failed in the transaction that ended them: paid now from the stored final
   * state, once (the match row's lock, and a receipt per player). One transaction per table; a table that keeps failing
   * never holds up the ones behind it. Returns how many were paid.
   */
  async retryTablePayouts(limit = 20): Promise<number> {
    const batch = await unpaidTables(limit, payoutSweepCursor);
    payoutSweepCursor = batch.length < limit ? null : { endedAt: batch[batch.length - 1]!.ended_at, id: batch[batch.length - 1]!.id };
    let done = 0;
    for (const { id } of batch) {
      try {
        if (await roomRepo.withTx(async (tx) => {
          const row = await roomRepo.lockMatch(tx, id);
          // Another replica's sweep paid it while this one waited for the row.
          if (!row || row.status !== 'completed' || !row.result || row.result.standings.some((s) => s.coins !== undefined)) return false;
          const engine = roomEngineFor(row.game, row.engine_version);
          if (!engine || !row.state) return false;
          const state = row.state as EngineState;
          await roomRepo.saveResult(tx, id, await finishOnlineTable(tx, id, 'completed', row.result, engine.forfeited?.(state) ?? null, engine.rewarded?.(state) ?? true));
          return true;
        })) done += 1;
      } catch (error) {
        logger.error({ err: error, matchId: id }, 'Online table payout retry failed; the next pass tries again');
      }
    }
    return done;
  },

  /** What a seat's refused text was about, for a report; null when there is nothing to report (see RoomEngine.refusal). */
  async refusal(matchId: string, userId: string, round: number, text: string): Promise<(RoomRefusal & { game: RoomGameId }) | null> {
    const found = await roomRepo.seatedMatch(matchId, userId);
    if (!found || found.state === null) return null;
    const engine = roomEngineFor(found.game, found.engine_version);
    const content = engine?.refusal ? engine.parseContent(found.content) : null;
    if (!engine?.refusal || content === null) return null;
    const refusal = engine.refusal(found.state as EngineState, await hydrated(engine, content, found.state), round, text);
    return refusal && { ...refusal, game: found.game };
  },
};

export { ROOM_LOCALES };
