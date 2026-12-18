import { markGameplay } from '../../core/request-context.js';
import { createLeaderboardCache } from '../daily/leaderboard-cache.js';
import { randomUUID } from 'node:crypto';
import { NotFoundError, type AppError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { CONTENT_REFRESH_MS, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP, dailyRoundsFor } from './buscaminas.constants.js';
import { createContentStore, type ContentIndex, type IndexedDay } from './buscaminas.content.js';
import { boardDay, dayEndsAt, isArchiveDay, isPlayableDay, rankedDay } from './buscaminas.days.js';
import { contentChanged, dayOver, notYourRun, signInForToday, staleState } from './buscaminas.errors.js';
import { buscaminasRepo, type BuscaminasRepo } from './buscaminas.repo.js';
import * as rules from './buscaminas.rules.js';
import { recordFinishSafely } from '../rewards/rewards.service.js';
import { recordGuestFinishSafely } from '../rewards/rewards.guest.js';
import type { BuscaminasRunRow, LeaderboardEntry, Player, PublicBoard, PublicRunState, RunState } from './buscaminas.types.js';

export interface RunResponse {
  run: { id: string; version: number };
  state: PublicRunState;
}

export interface BoardResponse {
  board: PublicBoard;
  /** Still the current puzzle (not yet over in Buenos Aires). */
  live: boolean;
}

export interface LeaderboardResponse {
  day: string;
  players: number;
  top: LeaderboardEntry[];
  me: LeaderboardEntry | null;
}

type Repo = Pick<BuscaminasRepo, 'withTx' | 'lockDay' | 'dayVersion' | 'insertRun' | 'lockOwnRun' | 'lockMove' | 'getRun' | 'saveState' | 'unrankClosedRun' | 'rankOf' | 'leaderboard'>;
type Tx = Parameters<Parameters<Repo['withTx']>[0]>[0];

export interface BuscaminasDeps {
  repo: Repo;
  content: () => Promise<ContentIndex>;
  /** The served content turned out older than the database (a correction): re-check it on the next read. */
  contentStale: () => void;
  now: () => Date;
}

type Step = (s: RunState, day: IndexedDay) => { state: RunState; extra?: { ok: boolean } };

const owns = (row: BuscaminasRunRow, player: Player): boolean =>
  player.kind === 'member' ? row.user_id === player.userId : row.guest_id === player.guestId;

/**
 * Every run, guest or member, is one buscaminas_runs row per player per day: row-locked and
 * version-checked on every move. A member's run of the live day is ranked; every other run is not.
 */
export function createBuscaminasService(deps: BuscaminasDeps) {
  const leaderboards = createLeaderboardCache<LeaderboardEntry>(
    (day) => deps.repo.leaderboard(day, LEADERBOARD_TOP), LEADERBOARD_CACHE_MS, () => deps.now().getTime(),
  );

  /** A future day and a day with no content are the same 404: nothing may hint at what is coming. */
  async function playableDay(day: string): Promise<IndexedDay> {
    const content = (await deps.content()).get(day);
    // Evaluate playability unconditionally so an unknown day and a future day take the same path.
    const playable = isPlayableDay(day, deps.now());
    if (!content || !playable) throw new NotFoundError('Day not available');
    return content;
  }

  /**
   * Holds the day's row FOR SHARE for the rest of the transaction and checks that the content this
   * replica serves (cached, up to CONTENT_REFRESH_MS old) is still the stored one. A correction
   * therefore waits for this write, and a move validated against superseded answers never lands.
   */
  async function lockServedDay(tx: Tx, day: IndexedDay): Promise<void> {
    if ((await deps.repo.lockDay(tx, day.day)) !== day.contentVersion) throw otherContent();
  }

  /** A run UPDATE matched no row: the ranked cutoff passed, or the day's answers changed under the run. */
  async function rejectedWrite(tx: Tx, dayId: string, contentVersion: number): Promise<AppError> {
    return (await deps.repo.dayVersion(tx, dayId)) === contentVersion ? dayOver() : otherContent();
  }

  /** The client, the run or the database disagrees with the served content: this replica may be the stale one, so it re-checks now. */
  function otherContent(): AppError {
    deps.contentStale();
    return contentChanged();
  }

  async function respond(row: BuscaminasRunRow, day: IndexedDay | null, tx?: Tx): Promise<RunResponse> {
    const rank = row.ranked && row.done && row.user_id ? (await deps.repo.rankOf(row.user_id, row.day, tx))?.rank : undefined;
    // Answers of other content cannot describe this run's cards.
    const content = row.content_version === day?.contentVersion ? day : null;
    return {
      run: { id: row.id, version: row.state_version },
      state: rules.publicState(row.state, row.day, content?.rounds[row.state.r] ?? null, {
        ranked: row.ranked,
        rank,
        // A live day's answers stay hidden for every run, ranked or not, until Buenos Aires midnight.
        reveal: isArchiveDay(row.day, deps.now()),
      }),
    };
  }

  async function start(dayId: string, player: Player, clientContentVersion?: number): Promise<RunResponse> {
    const day = await playableDay(dayId);
    const live = dayId === rankedDay(deps.now());
    // Guests never see the live day's mines: an unranked run of it would probe them for a ranked one.
    if (live && player.kind === 'guest') throw signInForToday();
    if (clientContentVersion !== undefined && clientContentVersion !== day.contentVersion) throw otherContent();
    const closesAt = dayEndsAt(dayId);
    return deps.repo.withTx(async (tx) => {
      await lockServedDay(tx, day);
      const inserted = await deps.repo.insertRun(tx, {
        id: randomUUID(), player, day: dayId, ranked: live && player.kind === 'member', contentVersion: day.contentVersion, state: rules.newState(),
      });
      if (inserted) return respond(inserted, day, tx);
      let row = await deps.repo.lockOwnRun(tx, player, dayId);
      if (!row) throw staleState();
      // The ranked window closed before this run was finished: it goes on as practice, off the board.
      if (row.ranked && !row.done && !live) row = (await deps.repo.unrankClosedRun(tx, row.id, closesAt)) ?? row;
      if (row.done && !row.state.done && row.content_version !== day.contentVersion) {
        // The daily run is already on the board; its extended rounds cannot go on against superseded answers, so the run ends here.
        const closed = rules.close(row.state);
        const saved = await deps.repo.saveState(tx, row.id, {
          state: closed, stateVersion: row.state_version + 1, contentVersion: day.contentVersion, completion: rules.boardResult(closed, dayId), closesAt,
        });
        if (!saved) throw await rejectedWrite(tx, dayId, day.contentVersion);
        return respond(saved, day, tx);
      }
      if (!row.done && row.content_version !== day.contentVersion) {
        // During a rolling deploy or a correction, only a client that already loaded this content may restart the run.
        if (clientContentVersion !== day.contentVersion) throw contentChanged();
        const saved = await deps.repo.saveState(tx, row.id, {
          state: rules.newState(), stateVersion: row.state_version + 1, contentVersion: day.contentVersion, completion: null, closesAt,
        });
        if (!saved) throw await rejectedWrite(tx, dayId, day.contentVersion);
        return respond(saved, day, tx);
      }
      return respond(row, day, tx);
    });
  }

  async function mutate(player: Player, runId: string, version: number, step: Step): Promise<RunResponse & { ok?: boolean }> {
    markGameplay('move');
    const content = await deps.content();
    // Read before waiting on the row lock; the UPDATE itself re-checks the ranked cutoff at statement time.
    const today = rankedDay(deps.now());
    const { response, boarded } = await deps.repo.withTx(async (tx) => {
      const move = await deps.repo.lockMove(tx, runId);
      markGameplay('locked');
      if (!move) throw new NotFoundError('Run not found');
      const { row } = move;
      if (!owns(row, player)) throw notYourRun();
      // Only a pre-launch preview run can be an unranked run of the live day; its guest may not carry it on.
      if (!row.ranked && player.kind === 'guest' && row.day === today) throw signInForToday();
      // A ranked run whose daily result is already on the board may finish its extended rounds after midnight: they never change the ranked score.
      if (row.ranked && !row.done && row.day !== today) throw dayOver();
      // The row is authoritative: an older version (a retry, another tab) is stale and the client re-syncs via /start.
      if (row.state_version !== version) throw staleState();
      const day = content.get(row.day);
      if (!day || day.contentVersion !== row.content_version) throw otherContent();
      if (day.contentVersion !== move.dayVersion) throw otherContent();
      const out = step(row.state, day);
      // The board holds the daily run's result from the moment it ends; the extended rounds never change it.
      markGameplay('computed');
      const completion = rules.boardResult(out.state, row.day);
      markGameplay('saving');
      const saved = await deps.repo.saveState(tx, row.id, {
        state: out.state, stateVersion: row.state_version + 1, contentVersion: row.content_version, completion, closesAt: dayEndsAt(row.day),
      });
      markGameplay('saved');
      if (!saved) throw await rejectedWrite(tx, row.day, row.content_version);
      // Season 3 rewards: the move that ends a member's live daily run is a server-verified finish.
      if (completion && !row.completed_at && saved.completed_at && !saved.user_id && saved.guest_id) {
        await recordGuestFinishSafely(tx, {
          guestId: saved.guest_id, source: 'buscaminas', ref: saved.id, game: 'buscaminas', kind: 'game', trayOnly: true,
          finishedAt: saved.completed_at, startedAt: saved.created_at ?? null,
          good: completion.perfects >= Math.ceil(dailyRoundsFor(row.day) * 0.7),
        });
      }
      if (completion && !row.completed_at && saved.completed_at && saved.ranked && saved.user_id) {
        await recordFinishSafely(tx, {
          userId: saved.user_id, source: 'buscaminas', ref: saved.id, game: 'buscaminas', kind: 'game',
          finishedAt: saved.completed_at, startedAt: saved.created_at ?? null, 
          good: completion.perfects >= Math.ceil(dailyRoundsFor(row.day) * 0.7),
        });
      }
      markGameplay('returning');
      return { response: { ...(await respond(saved, day, tx)), ...out.extra }, boarded: saved.ranked && saved.done && !row.done };
    });
    markGameplay('committed');
    // Only the move that ends the daily run changes the board; extended rounds never do.
    if (boarded) leaderboards.delete(response.state.day);
    return response;
  }

  const roundOf = (s: RunState, day: IndexedDay) => {
    const round = day.rounds[s.r];
    if (!round) throw contentChanged();
    return round;
  };

  return {
    start,

    async board(dayId: string): Promise<BoardResponse> {
      const day = await playableDay(dayId);
      return { board: day.board, live: !isArchiveDay(dayId, deps.now()) };
    },

    async boards(): Promise<{ days: Record<string, number> }> {
      const now = deps.now();
      const days: Record<string, number> = {};
      for (const [id, day] of await deps.content()) if (isPlayableDay(id, now)) days[id] = day.contentVersion;
      return { days };
    },

    tap(player: Player, runId: string, version: number, cardId: string): Promise<RunResponse & { ok?: boolean }> {
      return mutate(player, runId, version, (s, day) => {
        const result = rules.tap(s, roundOf(s, day), cardId);
        return { state: result.state, extra: { ok: result.ok } };
      });
    },

    bank(player: Player, runId: string, version: number): Promise<RunResponse> {
      return mutate(player, runId, version, (s) => ({ state: rules.bank(s) }));
    },

    next(player: Player, runId: string, version: number): Promise<RunResponse> {
      return mutate(player, runId, version, (s, day) => ({ state: rules.next(s, day.rounds.length) }));
    },

    /** The player's run of `dayId` (default: the live day); none until /start created it. */
    async current(player: Player, dayId: string | undefined): Promise<RunResponse | { run: null }> {
      const content = await deps.content();
      const target = dayId ?? rankedDay(deps.now());
      if (!target) return { run: null };
      const row = await deps.repo.getRun(player, target);
      if (!row) return { run: null };
      const day = content.get(target) ?? null;
      // An unfinished run on other content is restarted by /start; report none so the client calls it.
      if (!row.done && row.content_version !== day?.contentVersion) return { run: null };
      return respond(row, day);
    },

    async leaderboard(dayId: string | undefined, userId: string | null): Promise<LeaderboardResponse> {
      const day = dayId ?? boardDay(deps.now());
      if (!(await deps.content()).has(day)) return { day, players: 0, top: [], me: null };
      const cached = await leaderboards.get(day);
      const me = userId ? await deps.repo.rankOf(userId, day) : null;
      return { day, players: cached.players, top: cached.top, me };
    },
  };
}

export type BuscaminasService = ReturnType<typeof createBuscaminasService>;

export const buscaminasContent = createContentStore(
  { fingerprint: () => buscaminasRepo.daysFingerprint(), load: () => buscaminasRepo.loadDays() },
  { refreshMs: CONTENT_REFRESH_MS, now: () => Date.now(), log: logger },
);

export const buscaminasService = createBuscaminasService({
  repo: buscaminasRepo,
  content: () => buscaminasContent.get(),
  contentStale: () => buscaminasContent.invalidate(),
  now: () => new Date(),
});

/** Called once at boot; never blocks startup and never throws. Missing content only means every day answers 404. */
export function startBuscaminasReadinessCheck(): void {
  void buscaminasContent.get().then(
    (index) => {
      if (index.size === 0) logger.warn('No Buscaminas days loaded (buscaminas_days is empty); run npm run buscaminas:seed');
      else logger.info({ days: index.size }, 'Buscaminas days loaded');
    },
    (error: unknown) => logger.warn({ err: error }, 'Buscaminas days could not be loaded at boot'),
  );
}
