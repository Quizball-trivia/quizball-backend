import { logger } from '../../core/logger.js';
import type { sql, TransactionSql } from '../../db/index.js';
import { contentGaps } from '../content-gaps/content-gaps.recorder.js';
import { safeGap, type GapSeen } from '../content-gaps/content-gaps.buffer.js';
import { sharedPlayerGap } from '../footballers/footballers.gaps.js';
import type { AvatarCustomization } from '../users/avatar-customization.js';
import { createDailyContentStore } from '../daily/daily.content.js';
import { contentChanged } from '../daily/daily.errors.js';
import { COUNTRY_DAYS, countryScope, WORLD, WORLD_SCOPE } from '../daily/daily.countries.js';
import { whileDecided } from '../daily/daily.countries.settings.js';
import { createDailyRunsRepo, type DailyPlayer, type DailyRunRowBase } from '../daily/daily.repo.js';
import { createDailyService, type BoardsResponse, type LeaderboardResponse as DailyLeaderboardResponse, type RunResponse as DailyRunResponse } from '../daily/daily.service.js';
import { activeGreekVersion } from '../footballers/footballers.greek.js';
import { activeArabicVersion } from '../footballers/footballers.arabic.js';
import { activeRussianVersion } from '../footballers/footballers.russian.js';
import type { Universe } from '../footballers/footballers.universe.js';
import { sharedPlayerPackSchema, type SharedPlayerItem } from '../room/games/shared-player/shared-player.engine.js';
import {
  ANSWER_GRACE_MS, CONTENT_REFRESH_MS, frozenUniverse, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP, overlaysForStart, withUniverses,
} from '../wordgame-daily/wordgame-daily.shared.js';
import { refusedForPair, type Refusal } from '../wordgame-reports/wordgame-reports.rules.js';
import { wordgameReportsService } from '../wordgame-reports/wordgame-reports.service.js';
import { RANKED_START, sharedPlayerCalendar } from './shared-player-daily.days.js';
import * as rules from './shared-player-daily.rules.js';

const SETTLE_BATCH = 100;

export interface SharedPlayerDayRow { day: string; number: number; contentVersion: number; pairs: unknown }
export interface SharedPlayerRunRow extends DailyRunRowBase<rules.RunState> { speed: number | null }
export interface LeaderboardEntry {
  rank: number; userId: string; username: string; avatarUrl: string | null; avatarCustomization: AvatarCustomization | null;
  country: string | null; tier: string | null; score: number; speed: number;
}
export interface IndexedDay { day: string; number: number; contentVersion: number; release: string; pairs: SharedPlayerItem[] }
export type ServedDay = IndexedDay & { universe: Universe };

/**
 * The day as one run sees it: Cyrillic (Greek) answers read with the Russian (Greek) names it froze, shown in Russian
 * (Greek) when it started in that language.
 */
async function dayForRun(day: ServedDay, s: { ov?: string; ru?: true; oe?: string; oa?: string; ar?: true; gr?: true }, outsideTx = false): Promise<ServedDay> {
  if (!s.ov && !s.oe && !s.oa) return day;
  return { ...day, universe: await frozenUniverse(day.universe, s, rules.alphabetOf(s), outsideTx) };
}

export type RunResponse = DailyRunResponse<rules.PublicRunState>;
export type LeaderboardResponse = DailyLeaderboardResponse<LeaderboardEntry>;
export interface ReviewResponse { day: string; pairs: rules.PublicPairResult[] }

export const SHARED_PLAYER_GAME = 'shared-player';
export const SHARED_PLAYER_RUNS = 'shared_player_runs';
/** The kit's runs repo for the world's days or one country's; equal scores rank by `speed` (faster first). */
const runsRepo = (market: string) => createDailyRunsRepo<rules.RunState, SharedPlayerRunRow, LeaderboardEntry, SharedPlayerDayRow>(
  { runs: SHARED_PLAYER_RUNS, days: market === WORLD ? 'shared_player_days' : COUNTRY_DAYS, payload: market === WORLD ? 'pairs' : 'content', stat: 'speed' },
  { statTiebreak: true, openClockIndex: true, payloadAs: 'pairs', scope: market === WORLD ? WORLD_SCOPE : countryScope(SHARED_PLAYER_GAME, market) },
);
type SharedPlayerRepo = ReturnType<typeof runsRepo>;
/**
 * A country's day is started only beside the very world's day it was made beside. That one is held first, as whoever changes it does:
 * the change writes into the country's day (migration 20270102100500), so the other way round the two would wait for each other.
 */
export function createSharedPlayerRepo(market: string = WORLD): SharedPlayerRepo {
  const repo = runsRepo(market);
  if (market === WORLD) return repo;
  return whileDecided(SHARED_PLAYER_GAME, {
    ...repo,
    async lockDay(tx: TransactionSql, day: string) {
      await (tx as unknown as typeof sql)`SELECT 1 FROM shared_player_days WHERE day = ${day} FOR SHARE`;
      return repo.lockDay(tx, day);
    },
    async takenOut(tx: TransactionSql, day: string) {
      const [row] = await (tx as unknown as typeof sql)<Array<{ out: boolean }>>`
        SELECT d.out_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM shared_player_days w WHERE w.day = d.day AND w.content_version::text = d.content->>'world') AS out
          FROM daily_country_days d WHERE d.game = ${SHARED_PLAYER_GAME} AND d.market = ${market} AND d.day = ${day}`;
      return row?.out === true;
    },
  });
}
export const sharedPlayerDailyRepo = createSharedPlayerRepo();

/** A stored day in serving form; null when the row is malformed (the seed validates fully, this only keeps a bad row out). */
export function indexDay(row: SharedPlayerDayRow): IndexedDay | null {
  const parsed = sharedPlayerPackSchema.safeParse(row.pairs);
  return parsed.success ? { day: row.day, number: row.number, contentVersion: row.contentVersion, release: parsed.data.release, pairs: parsed.data.pairs } : null;
}

export const sharedPlayerDailyContent = createDailyContentStore(
  { fingerprint: () => sharedPlayerDailyRepo.daysFingerprint(), load: () => sharedPlayerDailyRepo.loadDays() },
  indexDay,
  { refreshMs: CONTENT_REFRESH_MS, now: () => Date.now(), log: logger, label: 'Played for both' },
);

export interface SharedPlayerDailyDeps {
  repo: typeof sharedPlayerDailyRepo;
  content: () => Promise<ReadonlyMap<string, ServedDay>>;
  contentStale: () => void;
  now: () => Date;
  reports: Pick<typeof wordgameReportsService, 'file'>;
}

/**
 * "Played for both" on the daily-game kit. The pair clock is the server's (the database clock, read after the row
 * lock); the accepted footballers of a pair never leave the server before its day is closed.
 */
export type SharedPlayerService = ReturnType<typeof createSharedPlayerDailyService>;
export function createSharedPlayerDailyService(deps: SharedPlayerDailyDeps) {
  const core = createDailyService<rules.RunState, SharedPlayerRunRow, LeaderboardEntry, ServedDay, rules.PublicRunState>(
    deps,
    {
      newState: rules.newState,
      project: rules.project,
      rebase: rules.rebase,
      completion: (s) => (s.done ? { score: rules.score(s), stat: rules.speed(s) } : null),
      publicState: (s, run, day, now, extra) => rules.publicState(s, run.day, day?.pairs ?? null, day?.universe ?? null, now, extra),
      settledAt: rules.settledAt,
      dayFor: dayForRun,
    },
    { rewards: { game: 'shared_player', good: (s) => rules.score(s) >= rules.PAIRS_PER_DAY }, calendar: sharedPlayerCalendar, rankedFrom: RANKED_START, leaderboardTop: LEADERBOARD_TOP, leaderboardCacheMs: LEADERBOARD_CACHE_MS, clock: 'database' },
  );

  /** What a text refused on a pair the player's own run has finished with was about; null when there is nothing to report. */
  async function refused(player: DailyPlayer, dayId: string, pairIndex: number, text: string): Promise<{ runId: string; refusal: Refusal } | null> {
    const served = (await deps.content()).get(dayId);
    const pair = served?.pairs[pairIndex];
    if (!served || !pair) return null;
    const run = await deps.repo.getRun(player, dayId);
    if (!run || run.content_version !== served.contentVersion || pairIndex >= rules.project(run.state, deps.now().getTime()).res.length) return null;
    // Judged as the run was: with the names it froze.
    const refusal = refusedForPair((await dayForRun(served, run.state, true)).universe, pair, text);
    return refusal && { runId: run.id, refusal };
  }

  return {
    async start(dayId: string, player: DailyPlayer, clientContentVersion?: number, locale?: string): Promise<RunResponse> {
      // Loaded here, before the run's transaction; a version that cannot be loaded now is not frozen.
      return core.start(dayId, player, clientContentVersion, { locale, ...(await overlaysForStart(locale)) });
    },

    /** Opens the first pair, or the next one after a settled pair. */
    next(player: DailyPlayer, runId: string, version: number): Promise<RunResponse> {
      // The last pair's clock ran out before this `next`: the run is finished by the clock; record that.
      return core.mutate(player, runId, version, (s, day, now, stored) =>
        (s.done && !stored.done ? { state: s, settledAt: rules.settledAt(stored, s) } : { state: rules.next(s, now, rules.raceMsFor(day.day)) }));
    },

    async answer(player: DailyPlayer, runId: string, version: number, text: string): Promise<RunResponse & { result?: rules.AnswerResult }> {
      const seen: { gap: GapSeen | null; locale: string | null } = { gap: null, locale: null };
      const response = await core.mutate<{ result: rules.AnswerResult }>(player, runId, version, (s, day, now, stored) => {
        seen.gap = null;
        // The clock ran out before this answer arrived: the pair is over (written now) and the answer does not count.
        if (stored.open && !s.open) return { state: s, extra: { result: 'late' }, settledAt: rules.settledAt(stored, s) };
        const pair = day.pairs[s.r];
        if (!pair) throw contentChanged();
        const out = rules.answer(s, pair, day.universe, text, now, rules.raceMsFor(day.day));
        if (out.result === 'wrong' || out.result === 'ok') seen.gap = safeGap(() => sharedPlayerGap(day.universe, pair, text, s.ov, s.oe, s.oa, out.result === 'ok'));
        seen.locale = s.ru ? 'ru' : s.gr ? 'el' : s.ar ? 'ar' : null;
        return { state: out.state, extra: { result: out.result } };
      });
      if (seen.gap) contentGaps.record({ ...seen.gap, mode: 'daily', locale: seen.locale });
      return response;
    },

    /**
     * "That was right": a text refused on a pair the player's own run has finished with. Answers nothing (it is no
     * oracle); a text the pair accepts, a pair not played yet or a run on older content is simply dropped.
     */
    async report(player: DailyPlayer, dayId: string, pairIndex: number, text: string): Promise<void> {
      const found = await refused(player, dayId, pairIndex, text);
      if (found) await deps.reports.file({
        game: 'shared_player', source: 'daily', contextId: found.runId, round: pairIndex,
        reporter: player.kind === 'member' ? { userId: player.userId } : { guestId: player.guestId },
      }, found.refusal, text);
    },
    refused,

    current: (player: DailyPlayer, dayId: string | undefined) => core.current(player, dayId),
    boards: (): Promise<BoardsResponse> => core.boards(),

    /** Every pair of a day the database clock has closed, with a few of its answers; anything else is the same 404 as a missing day. */
    async review(dayId: string, locale?: string): Promise<ReviewResponse> {
      const closed = await core.closedDay(dayId);
      // The names the day's Russian (Greek) runs played with (a later version could change a spelling); else today's.
      const version = locale === 'ru'
        ? (await deps.repo.commonStateValue(dayId, 'ov', { key: 'ru', value: 'true' }).catch(() => null)) ?? (await activeRussianVersion().catch(() => null))
        : null;
      const arabicVersion = locale === 'ar'
        ? (await deps.repo.commonStateValue(dayId, 'oa', { key: 'ar', value: 'true' }).catch(() => null)) ?? (await activeArabicVersion().catch(() => null))
        : null;
      const greekVersion = locale === 'el'
        ? (await deps.repo.commonStateValue(dayId, 'oe', { key: 'gr', value: 'true' }).catch(() => null)) ?? (await activeGreekVersion().catch(() => null))
        : null;
      const day = version ? await dayForRun(closed, { ov: version, ru: true }, true)
        : arabicVersion ? await dayForRun(closed, { oa: arabicVersion, ar: true }, true)
        : greekVersion ? await dayForRun(closed, { oe: greekVersion, gr: true }, true) : closed;
      const shown = rules.publicState({ ...rules.newState(), res: day.pairs.map(() => ({ pid: null, left: 0 })), done: true }, dayId, day.pairs, day.universe, 0, { ranked: false, disclose: true });
      return { day: dayId, pairs: shown.results };
    },

    leaderboard: (dayId: string | undefined, userId: string | null): Promise<LeaderboardResponse> => core.leaderboard(dayId, userId),

    /** One pass of the settling sweep: runs whose clock ran out with nobody coming back are settled (and finished, on the last pair). */
    async settleOverdue(): Promise<number> {
      const ids = await deps.repo.overdueRuns(await deps.repo.clock(), ANSWER_GRACE_MS, SETTLE_BATCH);
      for (const id of ids) await core.settleExpired(id).catch((error: unknown) => logger.warn({ err: error, runId: id }, 'Played for both settle failed'));
      return ids.length;
    },
  };
}

// Warm the same hydrated days used by requests, including archived releases.
export const playableDays = withUniverses(() => sharedPlayerDailyContent.get());

/** The world's days. Players go through `sharedPlayerDailyService` (shared-player-daily.countries.ts), which knows whose day they have. */
export const worldSharedPlayerService = createSharedPlayerDailyService({
  repo: sharedPlayerDailyRepo,
  content: playableDays,
  contentStale: () => sharedPlayerDailyContent.invalidate(),
  now: () => new Date(),
  reports: wordgameReportsService,
});

/** Called once at boot; never blocks startup and never throws. Missing content only means every day answers 404. */
export async function startSharedPlayerDailyReadinessCheck(): Promise<void> {
  return playableDays().then(
    (index) => {
      if (index.size === 0) logger.warn('No played-for-both days loaded (shared_player_days is empty)');
      else logger.info({ days: index.size }, 'Played for both days loaded');
    },
    (error: unknown) => logger.warn({ err: error }, 'Played for both days could not be loaded at boot'),
  );
}
