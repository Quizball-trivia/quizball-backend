import { streakRule, streakState } from '../rewards/streak.service.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import type { AvatarCustomization } from '../users/avatar-customization.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { createDailyContentStore } from '../daily/daily.content.js';
import { contentChanged, rejected } from '../daily/daily.errors.js';
import { createDailyRunsRepo, type DailyPlayer, type DailyRunRowBase } from '../daily/daily.repo.js';
import { createDailyService, type BoardsResponse, type LeaderboardResponse as DailyLeaderboardResponse, type RunResponse as DailyRunResponse } from '../daily/daily.service.js';
import { ANSWER_GRACE_MS, CONTENT_REFRESH_MS, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP } from '../wordgame-daily/wordgame-daily.shared.js';
import { RANKED_START, skyShotCalendar } from './sky-shot.days.js';
import { judge } from './sky-shot.judge.js';
import { buildMatcher, type Matcher } from './sky-shot.match.js';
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
/** A stored day in serving form: its questions and, per question, the reader of typed answers. */
export interface ServedDay { day: string; number: number; contentVersion: number; prompts: rules.SkyShotPrompt[]; matchers: Matcher[] }
/** Answers judged on one kick before the judge stops being asked: a wrong answer already costs a second each. */
const JUDGED_PER_KICK = 8;

export type RunResponse = DailyRunResponse<rules.PublicRunState>;
export type LeaderboardResponse = DailyLeaderboardResponse<LeaderboardEntry>;
export interface ReviewResponse { day: string; kicks: rules.PublicKick[] }

/** The kit's runs repo for sky_shot_runs / sky_shot_days; equal scores rank by `speed` (faster first). */
export const skyShotRepo = createDailyRunsRepo<rules.RunState, SkyShotRunRow, LeaderboardEntry, SkyShotDayRow>(
  { runs: 'sky_shot_runs', days: 'sky_shot_days', payload: 'prompts', stat: 'speed' }, { statTiebreak: true, openClockIndex: true },
);

/** A stored day in serving form; null when the row is malformed (the seed validates fully, this only keeps a bad row out). */
export function indexDay(row: SkyShotDayRow): ServedDay | null {
  const parsed = rules.skyShotPackSchema.safeParse(row.prompts);
  if (!parsed.success) return null;
  const prompts = parsed.data.prompts;
  return { day: row.day, number: row.number, contentVersion: row.contentVersion, prompts, matchers: prompts.map((p) => buildMatcher(p.answers, rules.isPeople(p.kind))) };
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
  /** The longest a verdict takes, with room for the writes around it: the kick's clock is held this long at most. */
  judgeBudgetMs: () => number;
  /** The verdict on an answer the stored list does not know; null when nobody could judge it. */
  judge: (prompt: rules.SkyShotPrompt, matcher: Matcher, typed: string) => Promise<rules.Verdict | null>;
}

/**
 * Sky Shot on the daily-game kit. The kick clock is the server's (the database clock, read after the row lock); a
 * question's answers and their tiers never leave the server, except the few a finished kick shows.
 */
export function createSkyShotService(deps: SkyShotDeps) {
  const core = createDailyService<rules.RunState, SkyShotRunRow, LeaderboardEntry, ServedDay, rules.PublicRunState>(
    deps,
    {
      newState: rules.newState,
      project: rules.project,
      rebase: rules.rebase,
      completion: (s) => (s.done ? { score: rules.score(s), stat: rules.speed(s) } : null),
      publicState: (s, run, day, now, extra) => rules.publicState(s, run.day, day?.prompts ?? null, now, extra),
      settledAt: rules.settledAt,
    },
    {
      // Reaching the end of all seven kicks counts even if every answer was wrong.
      rewards: { game: 'sky_shot', played: s => s.res.length === rules.KICKS_PER_DAY, good: s => s.res.every(kick => kick.pts > 0), minPlayMs: 0 },
      calendar: skyShotCalendar, guestPracticeToday: true, rankedFrom: RANKED_START, leaderboardTop: LEADERBOARD_TOP, leaderboardCacheMs: LEADERBOARD_CACHE_MS, clock: 'database' },
  );

  return {
    async start(dayId: string, player: DailyPlayer, clientContentVersion?: number, locale?: string): Promise<RunResponse> {
      return core.start(dayId, player, clientContentVersion, { locale });
    },

    /** Opens the first prompt, or the next one after a settled kick. */
    next(player: DailyPlayer, runId: string, version: number): Promise<RunResponse> {
      // The last kick's clock ran out before this `next`: the run is finished by the clock; record that.
      return core.mutate(player, runId, version, (s, _day, now, stored) =>
        (s.done && !stored.done ? { state: s, settledAt: rules.settledAt(stored, s) } : { state: rules.next(s, now) }));
    },

    /**
     * An answer the stored list knows is settled at once. One it does not know goes to the judge: a first write (owner,
     * version and clock checked under the run's lock) holds the kick's clock, the model is asked outside any
     * transaction, and a second write settles the answer as of the moment it arrived, so the time the judge took is
     * not the player's.
     */
    async answer(player: DailyPlayer, runId: string, version: number, text: string): Promise<RunResponse & { result?: rules.AnswerResult }> {
      type Extra = { result?: rules.AnswerResult; held?: { index: number; at: number } };
      const first = await core.mutate<Extra>(player, runId, version, (s, day, now, stored) => {
        // The clock ran out before this answer arrived: the kick is over (written now) and the answer does not count.
        if (stored.open && !s.open) return { state: s, extra: { result: 'late' }, settledAt: rules.settledAt(stored, s) };
        const prompt = day.prompts[s.r];
        const matcher = day.matchers[s.r];
        if (!prompt || !matcher) throw contentChanged();
        // One answer at a time: while a verdict is awaited nothing else may settle the kick or lengthen the wait.
        if (s.jg !== undefined && now <= s.jg) throw rejected('answer_pending');
        // Also without a model: a verdict stored earlier (a spelling accepted once, one HQ set) still answers.
        const judged = s.open && now >= s.lock && (s.ja ?? 0) < JUDGED_PER_KICK && matcher.find(text) === null;
        if (judged) return { state: rules.hold(s, now + deps.judgeBudgetMs()), extra: { held: { index: s.r, at: now } } };
        const out = rules.answer(s, prompt, matcher, text, now);
        return { state: out.state, extra: { result: out.result } };
      });
      const held = first.held;
      if (!held) return first;
      const day = (await deps.content()).get(first.state.day);
      const prompt = day?.prompts[held.index];
      const matcher = day?.matchers[held.index];
      const verdict = prompt && matcher
        ? await deps.judge(prompt, matcher, text).catch((error: unknown) => {
          logger.warn({ err: error, runId }, 'Sky Shot judge failed');
          return null;
        })
        : null;
      return core.mutate<{ result: rules.AnswerResult }>(player, runId, first.run.version, (s, served, now, stored) => {
        // The hold ran out before the verdict came: the clock has decided.
        if (stored.open && !s.open) return { state: s, extra: { result: 'late' }, settledAt: rules.settledAt(stored, s) };
        const current = served.prompts[s.r];
        if (!current || s.r !== held.index) throw contentChanged();
        const out = rules.answer(s, current, served.matchers[s.r], text, Math.min(now, held.at), verdict ?? undefined);
        return { state: out.state, extra: { result: out.result } };
      });
    },

    current: (player: DailyPlayer, dayId: string | undefined) => core.current(player, dayId),
    boards: (): Promise<BoardsResponse> => core.boards(),

    /** Every prompt of a day the database clock has closed, with a few of its answers; anything else is the same 404 as a missing day. */
    async review(dayId: string, locale?: string): Promise<ReviewResponse> {
      const closed = await core.closedDay(dayId);
      return { day: dayId, kicks: rules.reviewOf(closed.prompts, locale) };
    },
    leaderboard: (dayId: string | undefined, userId: string | null): Promise<LeaderboardResponse> => core.leaderboard(dayId, userId),

    /** A member's streak of finished days, as of today in the release time zone. Guests have none. */
    async streak(userId: string): Promise<Streak> {
      if (streakRule() === 'sky_shot') {
        const state = await streakState(userId, deps.now());
        if (state) return { current: state.days, best: state.best, playedToday: state.countedToday };
      }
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
  content: () => skyShotContent.get(),
  contentStale: () => skyShotContent.invalidate(),
  now: () => new Date(),
  finishedDays,
  judgeBudgetMs: () => config.SKY_SHOT_JUDGE_TIMEOUT_MS + 2_000,
  judge: (prompt, matcher, typed) => judge(prompt, matcher, typed),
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
