import { createLeaderboardCache } from './leaderboard-cache.js';
import { randomUUID } from 'node:crypto';
import { NotFoundError, type AppError } from '../../core/errors.js';
import type { TransactionSql } from '../../db/index.js';
import { dayEndsAt, releaseDay, type DailyCalendar } from './daily.calendar.js';
import { contentChanged, dayOver, notYourRun, signInForToday, staleState } from './daily.errors.js';
import type { DailyBoardEntryBase, DailyPlayer, DailyRunRowBase } from './daily.repo.js';
import { recordFinishSafely } from '../rewards/rewards.service.js';
import { recordGuestFinishSafely } from '../rewards/rewards.guest.js';

export interface RunResponse<Public> {
  run: { id: string; version: number };
  state: Public;
}

export interface BoardsResponse {
  /** Playable days → content version. Never any content. */
  days: Record<string, number>;
  rankedFrom: string;
}

export interface LeaderboardResponse<Entry> {
  day: string;
  players: number;
  top: Entry[];
  me: Entry | null;
}

/** The repo calls the service needs (the kit's runs repo, or a test double). */
export interface DailyServiceRepo<State, Row extends DailyRunRowBase<State>, Entry> {
  withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T>;
  lockDay(tx: TransactionSql, day: string): Promise<number | null>;
  /** Whether the day was taken out for new players. Asked under `lockDay`; a game without it takes none out. */
  takenOut?(tx: TransactionSql, day: string): Promise<boolean>;
  dayVersion(tx: TransactionSql, day: string): Promise<number | null>;
  insertRun(tx: TransactionSql, data: { id: string; player: DailyPlayer; day: string; ranked: boolean; contentVersion: number; state: State; closesAt: Date }): Promise<Row | null>;
  lockOwnRun(tx: TransactionSql, player: DailyPlayer, day: string): Promise<Row | null>;
  lockMove?(tx: TransactionSql, id: string): Promise<{ row: Row; dayVersion: number | null; at: number } | null>;
  runDay(tx: TransactionSql, id: string): Promise<string | null>;
  lockRun(tx: TransactionSql, id: string): Promise<Row | null>;
  getRun(player: DailyPlayer, day: string): Promise<Row | null>;
  saveState(tx: TransactionSql, id: string, data: { state: State; stateVersion: number; contentVersion: number; completion: { score: number; stat: number } | null }, settledAt?: Date): Promise<Row | null>;
  /** Only for games with `clock: 'database'`. */
  clock?(tx?: TransactionSql): Promise<number>;
  unrankClosedRun(tx: TransactionSql, id: string): Promise<Row | null>;
  rebaseRun(tx: TransactionSql, id: string, contentVersion: number, state: State): Promise<Row | null>;
  isClosed(closesAt: Date): Promise<boolean>;
  rankOf(userId: string, day: string, tx?: TransactionSql, partition?: string): Promise<Entry | null>;
  leaderboard(day: string, limit: number, partition?: string): Promise<{ players: number; top: Entry[] }>;
}

/** What a new run may depend on: the player's interface language and what the game resolved from it before the transaction. */
export interface DailyStartContext {
  locale?: string;
  russianVersion?: string | null;
  greekVersion?: string | null;
  arabicVersion?: string | null;
}

/**
 * Thrown by `dayFor` when what a run froze is not in this process: the call loads it outside any transaction (a load
 * under the run lock, with a transaction slot held, can starve the pool when many runs move at once) and runs again.
 */
export class LoadFirst extends Error {
  constructor(readonly load: () => Promise<unknown>) {
    super('load_first');
  }
}

/** Runs `call`; after a LoadFirst it loads, then runs it once more. Evicted again meanwhile: the client re-syncs. */
async function loadingFirst<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof LoadFirst)) throw error;
    await error.load();
  }
  try {
    return await call();
  } catch (error) {
    if (error instanceof LoadFirst) throw staleState();
    throw error;
  }
}

/** What makes one daily game: its run state machine and what a player may see of it. */
export interface DailyRules<State, Day, Public> {
  newState(context?: DailyStartContext): State;
  /**
   * The day as this run sees it (e.g. with the names the run froze at its start), awaited after the row is read and used for
   * the move and for what the player is shown. It runs under the run's transaction, so it never reads the database: what
   * it lacks in memory it asks for with `LoadFirst`. Games without per-run content leave it out.
   */
  dayFor?(day: Day, state: State): Promise<Day>;
  /**
   * The run as of `now`. Games with a clock settle what ran out here, so every read and move sees it; return the
   * same object when nothing changed (games without a clock return `s`).
   */
  project(s: State, now: number): State;
  /** The state an unfinished run keeps when a correction moves it onto new content. */
  rebase(s: State): State;
  /** Score and board stat once the run is finished, else null. */
  completion(s: State): { score: number; stat: number } | null;
  publicState(s: State, run: { day: string }, day: Day | null, now: number, extra: { ranked: boolean; disclose: boolean; rank?: number }): Public;
  /** When `project` settled something, the instant it happened (written after a day's close if it was before it). */
  settledAt?(stored: State, projected: State): number | null;
  /** A move taken in before the day's cutoff is still being settled: the run keeps its rank until it is. */
  pending?(s: State, now: number): boolean;
  /** The board a finished run ranks on (matches the repo's boardPartition); games with one board leave it out. */
  boardPartition?(s: State): string;
}

export interface DailyDeps<State, Row extends DailyRunRowBase<State>, Entry, Day> {
  repo: DailyServiceRepo<State, Row, Entry>;
  content: () => Promise<ReadonlyMap<string, Day>>;
  /** The served content turned out older than the database (a correction): re-check it on the next read. */
  contentStale: () => void;
  now: () => Date;
}

/** One move: `s` is the run projected to `now`; `stored` is the row's state as it was. */
export type DailyStep<State, Day, Extra> = (s: State, day: Day, now: number, stored: State) => {
  state: State;
  extra?: Extra;
  /** The move only records what was decided at this instant, by the clock or by a move accepted then (see saveState's settledAt). */
  settledAt?: number | null;
};

const owns = (row: DailyRunRowBase<unknown>, player: DailyPlayer): boolean =>
  player.kind === 'member' ? row.user_id === player.userId : row.guest_id === player.guestId;

/**
 * The shared core of every daily game (Pistas, Último en pie): one runs row per player per day, row-locked and
 * version-checked on every move. A member's run of the live ranked day is ranked; every other run is not. Guests
 * play closed days unless the game allows live practice. Content can be corrected under running games (runs move onto it, unranked). What a
 * player sees, and when answers are disclosed, is the game's `publicState` with `disclose` = the day is closed
 * by the database clock.
 */
export function createDailyService<State, Row extends DailyRunRowBase<State>, Entry extends DailyBoardEntryBase, Day extends { day: string; contentVersion: number }, Public extends { day: string; done: boolean; ranked: boolean }>(
  deps: DailyDeps<State, Row, Entry, Day>,
  rules: DailyRules<State, Day, Public>,
  config: {
    calendar: DailyCalendar; rankedFrom: string; leaderboardTop: number; leaderboardCacheMs: number;
    /** 'database': moves and reads are timed by the database clock (read after the row lock), the same on every replica. */
    clock?: 'app' | 'database';
    /** Allow unranked guest attempts on the live puzzle. */
    guestPracticeToday?: boolean;
    /**
     * Season 3 rewards: a member's finished run of the live day is a server-verified daily (100, +50 perfect, at most 3
     * dailies a day) of `game`. `good`: a perfect run; `played`: at least one answer (default: finished by a move, or points).
     */
    rewards?: { game: string; minPlayMs?: number; source?: string; good(s: State): boolean; played?(s: State): boolean };
  },
) {
  type Tx = TransactionSql;
  const { calendar } = config;
  // One cached board per day and partition, keyed "day|partition".
  const boardKey = (day: string, partition = '') => `${day}|${partition}`;
  const leaderboards = createLeaderboardCache<Entry>(
    (key) => { const [day, partition] = key.split('|'); return deps.repo.leaderboard(day, config.leaderboardTop, partition); },
    config.leaderboardCacheMs, () => deps.now().getTime(),
  );
  const forgetBoard = (day: string, s: State) => leaderboards.delete(boardKey(day, rules.boardPartition?.(s)));
  /** Partitions this replica has served a board for: a finished run seen only as its public state clears all of them. */
  const partitionsSeen = new Set<string>(['']);
  /** Days the database clock has closed; once closed a day stays closed. */
  const closedDays = new Set<string>();

  const nowMs = async (tx?: Tx): Promise<number> =>
    config.clock === 'database' && deps.repo.clock ? deps.repo.clock(tx) : deps.now().getTime();

  /** A run this write finished: a member's live-day run counts for the Season 3 rewards, in the same transaction. */
  async function rewardFinish(tx: Tx, before: Row, saved: Row, byMove: boolean): Promise<void> {
    const reward = config.rewards;
    if (!reward || before.done || !saved.done) return;
    // A guest’s finished run fills the guest tray (kept until it signs up).
    if (!saved.user_id && saved.guest_id) {
      const guestPlayed = reward.played ? reward.played(saved.state) : byMove || (saved.score ?? 0) > 0;
      await recordGuestFinishSafely(tx, {
        guestId: saved.guest_id, source: reward.source ?? reward.game, ref: saved.id, game: reward.game, kind: 'daily', trayOnly: true,
        finishedAt: saved.completed_at ?? new Date(), startedAt: saved.created_at ?? null, good: guestPlayed && reward.good(saved.state), played: guestPlayed,
      });
      return;
    }
    if (!saved.ranked || !saved.user_id) return;
    // Played: the game's own rule, else a finish the player's move made (a wrong answer counts), or a clock-settled
    // finish with points (a run started and left to time out is not a game played).
    const played = reward.played ? reward.played(saved.state) : byMove || (saved.score ?? 0) > 0;
    await recordFinishSafely(tx, {
      minPlayMs: reward.minPlayMs, userId: saved.user_id, source: reward.source ?? reward.game, ref: saved.id, game: reward.game, kind: 'daily',
      finishedAt: saved.completed_at ?? new Date(), startedAt: saved.created_at ?? null,
      good: played && reward.good(saved.state), played, reason: played ? undefined : 'no_answer',
    });
  }

  /** Writes what the clock already decided (`project`), if anything; the row as it then is. */
  async function recordProjection(tx: Tx, row: Row, at: number): Promise<Row> {
    const projected = rules.project(row.state, at);
    if (projected === row.state) return row;
    const settledAt = rules.settledAt?.(row.state, projected);
    const saved = await deps.repo.saveState(tx, row.id, {
      state: projected, stateVersion: row.state_version + 1, contentVersion: row.content_version, completion: rules.completion(projected),
    }, settledAt != null ? new Date(settledAt) : undefined);
    if (saved) await rewardFinish(tx, row, saved, false);
    return saved ?? row;
  }

  /**
   * What the clock decided, written down; a ranked run whose window closed before its clock did (a write the ranked
   * fence refuses) goes on as practice, off the board, and is written down there.
   */
  async function recordOrUnrank(tx: Tx, row: Row, at: number): Promise<Row> {
    const saved = await recordProjection(tx, row, at);
    if (!saved.ranked || saved.done || rules.project(saved.state, at) === saved.state || rules.pending?.(saved.state, at)) return saved;
    const unranked = await deps.repo.unrankClosedRun(tx, saved.id);
    return unranked ? recordProjection(tx, unranked, at) : saved;
  }

  /** A future day and a day with no content are the same 404: nothing may hint at what is coming. */
  async function playableDay(day: string): Promise<Day> {
    const content = (await deps.content()).get(day);
    // Evaluate playability unconditionally so an unknown day and a future day take the same path.
    const playable = calendar.isPlayableDay(day, deps.now());
    if (!content || !playable) throw new NotFoundError('Day not available');
    return content;
  }

  async function closedByDatabase(day: string): Promise<boolean> {
    if (closedDays.has(day)) return true;
    const closed = await deps.repo.isClosed(dayEndsAt(day));
    if (closed) closedDays.add(day);
    return closed;
  }

  /**
   * Holds the day's row FOR SHARE for the rest of the transaction and checks that the content this replica serves
   * (cached, up to the refresh interval old) is still the stored one. A correction therefore waits for this write,
   * and a move judged against superseded content never lands.
   */
  async function lockServedDay(tx: Tx, day: Day): Promise<void> {
    if ((await deps.repo.lockDay(tx, day.day)) !== day.contentVersion) throw otherContent();
  }

  /** A run UPDATE matched no row: the ranked cutoff passed, or the day's content changed under the run. */
  async function rejectedWrite(tx: Tx, dayId: string, contentVersion: number): Promise<AppError> {
    return (await deps.repo.dayVersion(tx, dayId)) === contentVersion ? dayOver() : otherContent();
  }

  /** The client, the run or the database disagrees with the served content: this replica may be the stale one, so it re-checks now. */
  function otherContent(): AppError {
    deps.contentStale();
    return contentChanged();
  }

  async function respond(row: Row, day: Day | null, now: number, tx?: Tx): Promise<RunResponse<Public>> {
    const state = rules.project(row.state, now);
    const rank = row.ranked && rules.completion(state) && row.user_id ? (await deps.repo.rankOf(row.user_id, row.day, tx))?.rank : undefined;
    // Content of another version cannot describe this run.
    const served = row.content_version === day?.contentVersion ? day : null;
    const content = served && rules.dayFor ? await rules.dayFor(served, row.state) : served;
    return {
      run: { id: row.id, version: row.state_version },
      state: rules.publicState(state, row, content, now, { ranked: row.ranked, rank, disclose: row.closed }),
    };
  }

  const settled = (response: RunResponse<Public>) => {
    if (response.state.done && response.state.ranked) for (const partition of partitionsSeen) leaderboards.delete(boardKey(response.state.day, partition));
    return response;
  };

  async function start(dayId: string, player: DailyPlayer, clientContentVersion?: number, context?: DailyStartContext): Promise<RunResponse<Public>> {
    const day = await playableDay(dayId);
    const now = deps.now();
    // By default guests must wait for both clocks to close the ranked day.
    if (player.kind === 'guest' && !config.guestPracticeToday &&
        !(calendar.isClosedDay(dayId, now) && (await closedByDatabase(dayId)))) throw signInForToday();
    if (clientContentVersion !== undefined && clientContentVersion !== day.contentVersion) throw otherContent();
    const live = dayId === calendar.rankedDay(now);
    // Only a run this request finished changes the board: reopening one finished earlier keeps the cached board.
    let finishedHere = false;
    const response = await loadingFirst(() => deps.repo.withTx(async (tx) => {
      await lockServedDay(tx, day);
      // Taken out: nobody new gets it, and who has begun goes on below.
      const out = deps.repo.takenOut ? await deps.repo.takenOut(tx, dayId) : false;
      const inserted = out ? null : await deps.repo.insertRun(tx, {
        id: randomUUID(), player, day: dayId, ranked: live && player.kind === 'member', contentVersion: day.contentVersion,
        state: rules.newState(context), closesAt: dayEndsAt(dayId),
      });
      if (inserted) return respond(inserted, day, await nowMs(tx), tx);
      let row = await deps.repo.lockOwnRun(tx, player, dayId);
      if (!row) throw out ? new NotFoundError('Day not available') : staleState();
      // What the clock settled before the day closed is recorded first, so a run finished in time keeps its rank;
      // what it settled after (the database clock decides, even when this request began before midnight) as practice.
      const at = await nowMs(tx);
      if (row.content_version === day.contentVersion) {
        const before = row;
        row = await recordOrUnrank(tx, row, at);
        finishedHere = row !== before && !before.done && row.done;
      }
      // The ranked window closed before this run was finished: it goes on as practice, off the board.
      if (row.ranked && !row.done && !live && !rules.pending?.(row.state, at)) row = (await deps.repo.unrankClosedRun(tx, row.id)) ?? row;
      // A correction (which unranked the day's runs) replaced the content: an unfinished run moves onto it;
      // a finished one keeps its own and shows no content of the new one.
      if (row.content_version !== day.contentVersion && !row.done) {
        const rebased = await deps.repo.rebaseRun(tx, row.id, day.contentVersion, rules.rebase(row.state));
        if (!rebased) throw otherContent();
        row = rebased;
      }
      return respond(row, day, at, tx);
    }));
    return finishedHere ? settled(response) : response;
  }

  /** Moves, timeout sweeps and reads that settle a clock all use the same lock order.
   * Adapters without the combined query keep the separate day and run reads. */
  async function lockMove(tx: Tx, runId: string, content: ReadonlyMap<string, Day>, knownDay?: Day) {
    if (deps.repo.lockMove) {
      const move = await deps.repo.lockMove(tx, runId);
      if (!move) return null;
      const day = content.get(move.row.day);
      if (day && day.contentVersion !== move.dayVersion) throw otherContent();
      return { row: move.row, day, at: config.clock === 'database' ? move.at : undefined };
    }
    const dayId = knownDay?.day ?? await deps.repo.runDay(tx, runId);
    if (!dayId) return null;
    const day = content.get(dayId);
    if (!day) return { day: undefined, row: null, at: undefined };
    await lockServedDay(tx, day);
    return { row: await deps.repo.lockRun(tx, runId), day, at: undefined };
  }

  /** `acceptedAt`: the second write of a move an earlier write of this run already took in, in time, at that instant. */
  async function mutate<Extra extends object = object>(player: DailyPlayer, runId: string, version: number, step: DailyStep<State, Day, Extra>, acceptedAt?: Date): Promise<RunResponse<Public> & Partial<Extra>> {
    const content = await deps.content();
    // Read before waiting on the row lock; the UPDATE itself re-checks the ranked cutoff at statement time.
    const now = acceptedAt ?? deps.now();
    const today = calendar.rankedDay(now);
    const response = await loadingFirst(() => deps.repo.withTx(async (tx) => {
      const move = await lockMove(tx, runId, content);
      if (!move) throw new NotFoundError('Run not found');
      const { row, day } = move;
      if (!day) throw otherContent();
      if (!row) throw new NotFoundError('Run not found');
      if (!owns(row, player)) throw notYourRun();
      if (player.kind === 'guest' && !config.guestPracticeToday && !(calendar.isClosedDay(row.day, now) && row.closed)) throw signInForToday();
      if (row.ranked && row.day !== today) throw dayOver();
      // The row is authoritative: an older version (a retry, another tab) is stale and the client re-syncs via /start.
      if (row.state_version !== version) throw staleState();
      if (day.contentVersion !== row.content_version) throw otherContent();
      // A game clock is read after the row lock: a move judged is a move timed.
      const at = move.at ?? await nowMs(tx);
      const out = step(rules.project(row.state, at), rules.dayFor ? await rules.dayFor(day, row.state) : day, at, row.state);
      const saved = await deps.repo.saveState(tx, row.id, {
        state: out.state, stateVersion: row.state_version + 1, contentVersion: row.content_version, completion: rules.completion(out.state),
      }, out.settledAt != null ? new Date(out.settledAt) : undefined);
      if (!saved) throw await rejectedWrite(tx, row.day, row.content_version);
      await rewardFinish(tx, row, saved, true);
      return { ...(await respond(saved, day, at, tx)), ...out.extra } as RunResponse<Public> & Partial<Extra>;
    }));
    settled(response);
    return response;
  }

  /**
   * A change the server makes to a run on its own: the outcome of a move it took in at `at` (a check that ended later).
   * A finished run may gain points by it and keeps its finish time. `bump`: the page must read the run again before its
   * next move. False: `step` had nothing to change, or the run is gone or on other content.
   */
  async function amend(runId: string, step: (s: State, day: Day, now: number) => { state: State; at: number; bump: boolean } | null): Promise<boolean> {
    const content = await deps.content();
    return deps.repo.withTx(async (tx) => {
      const move = await lockMove(tx, runId, content);
      if (!move?.row || !move.day || move.row.content_version !== move.day.contentVersion) return false;
      const { row, day } = move;
      const out = step(row.state, day, move.at ?? await nowMs(tx));
      if (!out) return false;
      const saved = await deps.repo.saveState(tx, row.id, {
        state: out.state, stateVersion: row.state_version + (out.bump ? 1 : 0), contentVersion: row.content_version, completion: rules.completion(out.state),
      }, row.completed_at ?? new Date(out.at));
      if (!saved) return false;
      await rewardFinish(tx, row, saved, true);
      if (saved.done && saved.ranked) forgetBoard(saved.day, saved.state);
      return true;
    });
  }

  async function current(player: DailyPlayer, dayId: string | undefined): Promise<RunResponse<Public> | { run: null }> {
    const content = await deps.content();
    const target = dayId ?? releaseDay(deps.now());
    const row = await deps.repo.getRun(player, target);
    if (!row) return { run: null };
    const day = content.get(target) ?? null;
    if (row.content_version !== day?.contentVersion) return { run: null };
    const at = await nowMs();
    if (rules.project(row.state, at) === row.state) return respond(row, day, at);
    // The clock settled something since the last write: record it (locked like a move), so what this read shows
    // (a finished run included) is what the board has.
    return deps.repo.withTx(async (tx) => {
      const move = await lockMove(tx, row.id, content, day);
      const locked = move?.row;
      if (!locked) return respond(row, day, at);
      const saved = await recordOrUnrank(tx, locked, move.at ?? await nowMs(tx));
      if (saved !== locked && rules.completion(saved.state) && saved.ranked) forgetBoard(saved.day, saved.state);
      return respond(saved, day, await nowMs(tx), tx);
    });
  }

  return {
    start,
    mutate,
    amend,

    /** The player's run of `dayId` (default: today); none until /start created it, or while /start must move it onto corrected content. */
    current(player: DailyPlayer, dayId: string | undefined): Promise<RunResponse<Public> | { run: null }> {
      return loadingFirst(() => current(player, dayId));
    },

    /**
     * The settling sweep's step for one run: a clock that ran out with nobody coming back is written down, so a
     * finished run reaches the board. Row-locked like a move; a run another request already moved is left alone.
     */
    async settleExpired(runId: string): Promise<void> {
      const content = await deps.content();
      await deps.repo.withTx(async (tx) => {
        const move = await lockMove(tx, runId, content);
        if (!move?.day) return;
        const { row, day } = move;
        if (!row || row.done || row.content_version !== day.contentVersion) return;
        const saved = await recordProjection(tx, row, move.at ?? await nowMs(tx));
        if (saved !== row && rules.completion(saved.state) && saved.ranked) forgetBoard(saved.day, saved.state);
      });
    },

    async boards(): Promise<BoardsResponse> {
      const content = await deps.content();
      // The clock is read after loading: a load that runs past midnight must not filter by the day before.
      const now = deps.now();
      const days: Record<string, number> = {};
      for (const [id, day] of content) if (calendar.isPlayableDay(id, now)) days[id] = day.contentVersion;
      return { days, rankedFrom: config.rankedFrom };
    },

    /** A day the database clock has closed (for a review of its answers); anything else is the same 404 as a missing day. */
    async closedDay(dayId: string): Promise<Day> {
      const day = await playableDay(dayId);
      if (!calendar.isClosedDay(dayId, deps.now()) || !(await closedByDatabase(dayId))) throw new NotFoundError('Day not available');
      return day;
    },

    async leaderboard(dayId: string | undefined, userId: string | null, partition?: string): Promise<LeaderboardResponse<Entry>> {
      const content = await deps.content();
      let day = dayId ?? calendar.boardDay(deps.now());
      // The default board is the newest stored day up to today: with an open-ended calendar a day past the last
      // stored one shows the board before it, never an empty one.
      if (dayId === undefined && !content.has(day)) {
        let latest: string | null = null;
        for (const id of content.keys()) if (id <= day && (latest === null || id > latest)) latest = id;
        day = latest ?? day;
      }
      if (!content.has(day)) return { day, players: 0, top: [], me: null };
      partitionsSeen.add(partition ?? '');
      const [cached, me] = await Promise.all([
        leaderboards.get(boardKey(day, partition)),
        userId ? deps.repo.rankOf(userId, day, undefined, rules.boardPartition ? partition ?? '' : undefined) : null,
      ]);
      return { day, players: cached.players, top: cached.top, me };
    },
  };
}
