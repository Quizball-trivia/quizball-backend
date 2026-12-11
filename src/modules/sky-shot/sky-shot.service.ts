import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import type { AvatarCustomization } from '../users/avatar-customization.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { createDailyContentStore } from '../daily/daily.content.js';
import { contentChanged } from '../daily/daily.errors.js';
import { createDailyRunsRepo, type DailyPlayer, type DailyRunRowBase } from '../daily/daily.repo.js';
import { createDailyService, type BoardsResponse, type LeaderboardResponse as DailyLeaderboardResponse, type RunResponse as DailyRunResponse } from '../daily/daily.service.js';
import { activeGreekVersion } from '../footballers/footballers.greek.js';
import { activeRussianVersion } from '../footballers/footballers.russian.js';
import type { Universe } from '../footballers/footballers.universe.js';
import {
  ANSWER_GRACE_MS, CONTENT_REFRESH_MS, frozenUniverse, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP, overlaysForStart, withUniverses,
} from '../wordgame-daily/wordgame-daily.shared.js';
import { RANKED_START, skyShotCalendar } from './sky-shot.days.js';
import * as rules from './sky-shot.rules.js';
import { STREAK_WINDOW_DAYS, streakOf, type Streak } from './sky-shot.streak.js';

const SETTLE_BATCH = 100;
const SETTLE_EVERY_MS = 30_000;

export interface SkyShotDayRow { day: string; number: number; contentVersion: number; prompts: unknown }
export interface SkyShotRunRow extends DailyRunRowBase<rules.RunState> { speed: number | null }
export interface LeaderboardEntry {
  rank: number; userId: string; username: string; avatarUrl: string | null; avatarCustomization: AvatarCustomization | null;
  country: string | null; tier: string | null; score: number; speed: number;
}
interface IndexedDay { day: string; number: number; contentVersion: number; release: string; prompts: rules.SkyShotPrompt[] }
type ServedDay = IndexedDay & { universe: Universe };

/** The day as one run sees it: Cyrillic (Greek) answers read with the Russian (Greek) names it froze at its start. */
async function dayForRun(day: ServedDay, s: { ov?: string; ru?: true; oe?: string; gr?: true }, outsideTx = false): Promise<ServedDay> {
  if (!s.ov && !s.oe) return day;
  return { ...day, universe: await frozenUniverse(day.universe, s, rules.alphabetOf(s), outsideTx) };
}

export type RunResponse = DailyRunResponse<rules.PublicRunState>;
export type LeaderboardResponse = DailyLeaderboardResponse<LeaderboardEntry>;
export interface ReviewResponse { day: string; kicks: rules.PublicKick[] }

/** The kit's runs repo for sky_shot_runs / sky_shot_days; equal scores rank by `speed` (faster first). */
export const skyShotRepo = createDailyRunsRepo<rules.RunState, SkyShotRunRow, LeaderboardEntry, SkyShotDayRow>(
  { runs: 'sky_shot_runs', days: 'sky_shot_days', payload: 'prompts', stat: 'speed' }, { statTiebreak: true, openClockIndex: true },
);

/** A stored day in serving form; null when the row is malformed (the seed validates fully, this only keeps a bad row out). */
export function indexDay(row: SkyShotDayRow): IndexedDay | null {
  const parsed = rules.skyShotPackSchema.safeParse(row.prompts);
  return parsed.success ? { day: row.day, number: row.number, contentVersion: row.contentVersion, release: parsed.data.release, prompts: parsed.data.prompts } : null;
}

export const skyShotContent = createDailyContentStore(
  { fingerprint: () => skyShotRepo.daysFingerprint(), load: () => skyShotRepo.loadDays() },
  indexDay,
  { refreshMs: CONTENT_REFRESH_MS, now: () => Date.now(), log: logger, label: 'Sky Shot' },
);

/** The days a member finished, newest first, within the streak window (their own rows only; served by idx_sky_shot_runs_user_done). */
async function finishedDays(userId: string, from: string): Promise<string[]> {
  const rows = await sql<Array<{ day: string }>>`
    SELECT day::text AS day FROM sky_shot_runs WHERE user_id = ${userId} AND done AND day >= ${from} ORDER BY day DESC LIMIT ${STREAK_WINDOW_DAYS + 1}
  `;
  return rows.map((row) => row.day);
}

export interface SkyShotDeps {
  repo: typeof skyShotRepo;
  content: () => Promise<ReadonlyMap<string, ServedDay>>;
  contentStale: () => void;
  now: () => Date;
  finishedDays: (userId: string, from: string) => Promise<string[]>;
}

/**
 * Sky Shot on the daily-game kit. The kick clock is the server's (the database clock, read after the row lock); a
 * prompt's accepted footballers and their tiers never leave the server, except the few a finished kick shows.
 */
export function createSkyShotService(deps: SkyShotDeps) {
  const core = createDailyService<rules.RunState, SkyShotRunRow, LeaderboardEntry, ServedDay, rules.PublicRunState>(
    deps,
    {
      newState: rules.newState,
      project: rules.project,
      rebase: rules.rebase,
      completion: (s) => (s.done ? { score: rules.score(s), stat: rules.speed(s) } : null),
      publicState: (s, run, day, now, extra) => rules.publicState(s, run.day, day?.prompts ?? null, day?.universe ?? null, now, extra),
      settledAt: rules.settledAt,
      dayFor: dayForRun,
    },
    { calendar: skyShotCalendar, rankedFrom: RANKED_START, leaderboardTop: LEADERBOARD_TOP, leaderboardCacheMs: LEADERBOARD_CACHE_MS, clock: 'database' },
  );

  return {
    async start(dayId: string, player: DailyPlayer, clientContentVersion?: number, locale?: string): Promise<RunResponse> {
      // Loaded here, before the run's transaction; a version that cannot be loaded now is not frozen.
      return core.start(dayId, player, clientContentVersion, { locale, ...(await overlaysForStart()) });
    },

    /** Opens the first prompt, or the next one after a settled kick. */
    next(player: DailyPlayer, runId: string, version: number): Promise<RunResponse> {
      // The last kick's clock ran out before this `next`: the run is finished by the clock; record that.
      return core.mutate(player, runId, version, (s, _day, now, stored) =>
        (s.done && !stored.done ? { state: s, settledAt: rules.settledAt(stored, s) } : { state: rules.next(s, now) }));
    },

    answer(player: DailyPlayer, runId: string, version: number, text: string): Promise<RunResponse & { result?: rules.AnswerResult }> {
      return core.mutate<{ result: rules.AnswerResult }>(player, runId, version, (s, day, now, stored) => {
        // The clock ran out before this answer arrived: the kick is over (written now) and the answer does not count.
        if (stored.open && !s.open) return { state: s, extra: { result: 'late' }, settledAt: rules.settledAt(stored, s) };
        const prompt = day.prompts[s.r];
        if (!prompt) throw contentChanged();
        const out = rules.answer(s, prompt, day.universe, text, now);
        return { state: out.state, extra: { result: out.result } };
      });
    },

    current: (player: DailyPlayer, dayId: string | undefined) => core.current(player, dayId),
    boards: (): Promise<BoardsResponse> => core.boards(),

    /** Every prompt of a day the database clock has closed, with a few of its answers; anything else is the same 404 as a missing day. */
    async review(dayId: string, locale?: string): Promise<ReviewResponse> {
      const closed = await core.closedDay(dayId);
      // The names the day's Russian (Greek) runs played with (a later version could change a spelling); else today's.
      const version = locale === 'ru'
        ? (await deps.repo.commonStateValue(dayId, 'ov', { key: 'ru', value: 'true' }).catch(() => null)) ?? (await activeRussianVersion().catch(() => null))
        : null;
      const greekVersion = locale === 'el'
        ? (await deps.repo.commonStateValue(dayId, 'oe', { key: 'gr', value: 'true' }).catch(() => null)) ?? (await activeGreekVersion().catch(() => null))
        : null;
      const day = version ? await dayForRun(closed, { ov: version, ru: true }, true)
        : greekVersion ? await dayForRun(closed, { oe: greekVersion, gr: true }, true) : closed;
      return { day: dayId, kicks: rules.reviewOf(day.prompts, day.universe) };
    },

    leaderboard: (dayId: string | undefined, userId: string | null): Promise<LeaderboardResponse> => core.leaderboard(dayId, userId),

    /** A member's streak of finished days, as of today in the release time zone. Guests have none. */
    async streak(userId: string): Promise<Streak> {
      const today = releaseDay(deps.now());
      return streakOf(await deps.finishedDays(userId, addDays(today, -STREAK_WINDOW_DAYS)), today);
    },

    /** One pass of the settling sweep: runs whose clock ran out with nobody coming back are settled (and finished, on the last kick). */
    async settleOverdue(): Promise<number> {
      const ids = await deps.repo.overdueRuns(await deps.repo.clock(), ANSWER_GRACE_MS, SETTLE_BATCH);
      for (const id of ids) await core.settleExpired(id).catch((error: unknown) => logger.warn({ err: error, runId: id }, 'Sky Shot settle failed'));
      return ids.length;
    },
  };
}

export const skyShotService = createSkyShotService({
  repo: skyShotRepo,
  content: withUniverses(() => skyShotContent.get()),
  contentStale: () => skyShotContent.invalidate(),
  now: () => new Date(),
  finishedDays,
});

let settleTimer: NodeJS.Timeout | null = null;
let settling = false;

/** Every replica sweeps (row locks make it safe to overlap): a run left with an expired clock is settled even if the player never returns. */
export function startSkyShotSweep(): void {
  if (settleTimer) return;
  settleTimer = setInterval(() => {
    if (settling) return;
    settling = true;
    void skyShotService.settleOverdue()
      .catch((error: unknown) => logger.warn({ err: error }, 'Sky Shot settle sweep failed'))
      .finally(() => { settling = false; });
  }, SETTLE_EVERY_MS);
  settleTimer.unref?.();
}

/** Called once at boot; never blocks startup and never throws. Missing content only means every day answers 404. */
export function startSkyShotReadinessCheck(): void {
  startSkyShotSweep();
  void skyShotContent.get().then(
    (index) => {
      if (index.size === 0) logger.warn('No Sky Shot days loaded (sky_shot_days is empty)');
      else logger.info({ days: index.size }, 'Sky Shot days loaded');
    },
    (error: unknown) => logger.warn({ err: error }, 'Sky Shot days could not be loaded at boot'),
  );
}
