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
import { makerIsOn, makerRan } from '../harness/harness.maker-switches.js';
import { checksEnabled } from '../open-answers/open-answers.check.js';
import { contentGaps } from '../content-gaps/content-gaps.recorder.js';
import { safeGap, type GapVerdict } from '../content-gaps/content-gaps.buffer.js';
import { revisionOf } from '../content-gaps/content-gaps.context.js';
import type { Sql } from 'postgres';
import { judgeNow, NOW_WAIT_MS, settleLater, type JudgeOptions } from './sky-shot.judge.js';
import { createLookups, type Lookup } from './sky-shot.lookups.js';
import { answerKey, buildMatcher, type Matcher } from './sky-shot.match.js';
import * as rules from './sky-shot.rules.js';
import { buildDays, type BuildOutcome } from './sky-shot.seed.js';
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
/** Answers of one kick a model may be asked about: it keeps one player from using up the day's checks. Stored verdicts always answer. */
const JUDGED_PER_KICK = 4;
/** Room for the writes around a verdict: the hold outlives the wait by this much. */
const HOLD_MARGIN_MS = 2_000;

export type RunResponse = DailyRunResponse<rules.PublicRunState>;
export type LeaderboardResponse = DailyLeaderboardResponse<LeaderboardEntry>;
export interface ReviewResponse { day: string; kicks: rules.PublicKick[] }

/** The result of `work` if it comes within `ms`; null otherwise. */
async function before<T>(work: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, ms)); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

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
  /** The longest a player waits for one verdict (their clock stands still meanwhile). */
  judgeWaitMs: () => number;
  /** The verdict on an answer the stored list does not know; null when nobody could judge it, 'later' when it is looked up in the background. */
  judge: (prompt: rules.SkyShotPrompt, matcher: Matcher, typed: string, opts: JudgeOptions) => Promise<rules.Verdict | null | 'later' | 'which'>;
  /** Puts an answer in line for the background check (sky-shot.lookups.ts). */
  lookUp?: (lookup: Lookup) => Promise<void>;
  /** Whether this server runs the live check at all (a model key). Without it a typo of a listed answer counts, as before. */
  checking?: () => boolean;
}

type Said = { prompt: rules.SkyShotPrompt; result: rules.AnswerResult; locale: string | undefined };
const GAP_OF: Partial<Record<rules.AnswerResult, GapVerdict>> = { ok: 'accepted', wrong: 'miss', unsure: 'unknown' };
/** A refused answer, once its move is saved: the record every typing game keeps (content gaps). */
function recordAnswer(said: Said | null, text: string): void {
  const verdict = said ? GAP_OF[said.result] : undefined;
  if (!said || !verdict) return;
  const gap = safeGap(() => ({ game: 'sky_shot', boardKey: said.prompt.id, context: revisionOf(said.prompt.answers), verdict, text }));
  if (gap) contentGaps.record({ ...gap, mode: 'daily', locale: said.locale });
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
      pending: rules.undecided,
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
     * not the player's. One the model does not know at once waits in the run while the player goes on (`confirm`).
     */
    async answer(player: DailyPlayer, runId: string, version: number, text: string): Promise<RunResponse & { result?: rules.AnswerResult }> {
      type Extra = { result?: rules.AnswerResult; held?: { index: number; at: number; waitMs: number; again: boolean } };
      // The wait is counted from here, before the first write: lookups and locks take from it too, never add to it.
      const started = Date.now();
      let said: Said | null = null;
      const first = await core.mutate<Extra>(player, runId, version, (s, day, now, stored) => {
        said = null;
        // The clock ran out before this answer arrived: the kick is over (written now) and the answer does not count.
        if (stored.open && !s.open) return { state: s, extra: { result: 'late' }, settledAt: rules.settledAt(stored, s) };
        const prompt = day.prompts[s.r];
        const matcher = day.matchers[s.r];
        if (!prompt || !matcher) throw contentChanged();
        // One answer at a time: while a verdict is awaited nothing else may settle the kick or lengthen the wait.
        if (rules.pending(s, now)) throw rejected('answer_pending');
        // Also without a model: a verdict stored earlier (a spelling accepted once, one HQ set) still answers.
        if (s.open && now >= s.lock && matcher.exact(text) === null) {
          // Never longer than the clock can give back. Out of checks, or of waiting time: only a stored verdict answers.
          const room = rules.GIVE_BACK_MS - (s.gb ?? 0);
          // Typed again while it is looked up: neither a check nor a wait of its own.
          const again = rules.waitsFor(s, text);
          const waitMs = !again && (s.ja ?? 0) < JUDGED_PER_KICK ? Math.max(0, Math.min(deps.judgeWaitMs(), room)) : 0;
          return { state: rules.hold(s, now, now + waitMs + HOLD_MARGIN_MS, waitMs > 0), extra: { held: { index: s.r, at: now, waitMs, again } } };
        }
        const out = rules.answer(s, prompt, matcher, text, now);
        said = { prompt, result: out.result, locale: s.lc };
        return { state: out.state, extra: { result: out.result } };
      });
      const held = first.held;
      if (!held) {
        recordAnswer(said, text);
        return first;
      }
      const day = (await deps.content()).get(first.state.day);
      const prompt = day?.prompts[held.index];
      const matcher = day?.matchers[held.index];
      // A check counts against the kick only when a model was asked for this answer (not a stored or shared verdict).
      let admitted = false;
      const asked = prompt && matcher
        ? deps.judge(prompt, matcher, text, { pool: first.state.ranked ? 'ranked' : 'practice', waitMs: Math.max(0, held.waitMs - (Date.now() - started)), admitted: () => { admitted = true; } }).catch((error: unknown) => {
          logger.warn({ err: error, runId }, 'Sky Shot judge failed');
          return null;
        })
        : Promise.resolve(null);
      // The whole check, stored lookups included, ends inside the hold: a verdict after it would be thrown away.
      const checked = await before(asked, Math.max(0, held.waitMs + HOLD_MARGIN_MS / 2 - (Date.now() - started)));
      // No check runs right now: a typo of a listed answer counts, and what the list lacks is a doubt, wrong only when the list is complete.
      const off = checked === null && !!deps.checking && !deps.checking();
      const near = off ? matcher?.find(text) ?? null : null;
      const settled = !off ? checked : near !== null ? { fits: true as const, answer: near, name: '', tier: 0 } : prompt?.open ? null : { fits: false as const };
      const found = settled !== null && settled !== 'later' && settled !== 'which' && settled.fits;
      // Typed again: only a "right" is told now. A "wrong" reaches the run by itself, without blocking the box.
      let verdict = held.again && !found ? 'later' : settled;
      // In line before the run says it waits: a server that stops in between leaves a lookup nobody needs, never a player
      // who waits for nothing. A verdict that is faster than the write below finds the run held, and comes again.
      if (verdict === 'later' && prompt && !held.again) {
        verdict = await (deps.lookUp?.({ questionId: prompt.id, key: answerKey(text), typed: text.trim().slice(0, 60), day: first.state.day, runId, ranked: first.state.ranked }) ?? Promise.resolve())
          .then(() => 'later' as const, (error: unknown) => {
            logger.warn({ err: error, runId }, 'Sky Shot answer was not put in line');
            return null;
          });
      }
      const response = await core.mutate<{ result: rules.AnswerResult }>(player, runId, first.run.version, (s, served, now, stored) => {
        said = null;
        // The hold ran out before the verdict came: the clock has decided.
        if (stored.open && !s.open) return { state: s, extra: { result: 'late' }, settledAt: rules.settledAt(stored, s) };
        const current = served.prompts[s.r];
        if (!current || s.r !== held.index) throw contentChanged();
        // The hold this answer took is gone (it outlived it): the wait is already back on the clock, the answer is not judged.
        if (s.jh !== held.at || !rules.pending(s, now)) return { state: s, extra: { result: 'unsure' } };
        // Judged as of the moment it was typed, against the clock as it was then (the hold's time taken off again).
        const released = rules.release(s);
        // Found out while it was typed again: the first time counts, it had more time left.
        const out = held.again && verdict && verdict !== 'later' && verdict !== 'which'
          ? { state: rules.confirm(released, s.r, answerKey(text), current, verdict), result: 'ok' as const }
          : rules.answer(held.waitMs > 0 && !admitted ? { ...released, ja: Math.max(0, (released.ja ?? 1) - 1) } : released, current, served.matchers[s.r], text, held.at, verdict);
        // A part of a name is no gap in the list.
        said = verdict === 'which' ? null : { prompt: current, result: out.result, locale: s.lc };
        const back = rules.giveBack(out.state, now - held.at);
        // Not settled by the verdict, and less time was left to give back than the check took: the clock ran out meanwhile,
        // so the kick ends now, written as of its real deadline (and ranked by it, like any kick that ran out).
        const projected = rules.project(back, now);
        if (back.open && !projected.open) return { state: projected, extra: { result: out.result }, settledAt: rules.settledAt(back, projected) };
        // It counts from the moment it was typed, also for the day's ranking: the verdict may come after midnight.
        return { state: back, extra: { result: out.result }, settledAt: held.at };
      }, new Date(held.at));
      recordAnswer(said, text);
      return response;
    },

    /** The verdict of a background check, for one run that waits for it. 'held': an answer of the kick (maybe this very one) is with the judge right now. */
    async confirm(runId: string, questionId: string, key: string, verdict: rules.Verdict | null): Promise<'done' | 'held'> {
      let held = false;
      await core.amend(runId, (s, day, now) => {
        held = false;
        const waits = s.ck?.find((c) => !c.st && c.key === key && day.prompts[c.k]?.id === questionId);
        if (!waits) {
          held = rules.pending(s, now) && day.prompts[s.r]?.id === questionId;
          return null;
        }
        const open = rules.kickOpen(s, waits.k);
        if (open && rules.pending(s, now)) {
          held = true;
          return null;
        }
        const state = rules.confirm(s, waits.k, key, day.prompts[waits.k], verdict);
        // Only a kick it settles under the player's hands makes their page read the run again.
        return { state, at: waits.at, bump: open && !rules.kickOpen(state, waits.k) };
      });
      return held ? 'held' : 'done';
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
  judgeWaitMs: () => NOW_WAIT_MS,
  judge: (prompt, matcher, typed, opts) => judgeNow(prompt, matcher, typed, opts),
  lookUp: (lookup) => lookups.add(lookup),
  checking: checksEnabled,
});

const lookups = createLookups({
  sql: sql as unknown as Sql,
  question: async (dayId, questionId) => {
    const day = (await skyShotContent.get()).get(dayId);
    const at = day?.prompts.findIndex((p) => p.id === questionId) ?? -1;
    return day && at !== -1 ? { prompt: day.prompts[at], matcher: day.matchers[at] } : null;
  },
  settle: (prompt, matcher, typed, pool) => settleLater(prompt, matcher, typed, pool),
  give: (runId, questionId, key, verdict) => skyShotService.confirm(runId, questionId, key, verdict),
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

const KEEP_DAYS_EVERY_MS = 60 * 60_000;
let keepTimer: NodeJS.Timeout | null = null;

/** Keeps SKY_SHOT_DAYS_AHEAD days built from the reviewed library (the content lock lets every replica try). */
export async function keepDaysAhead(): Promise<number> {
  if (config.SKY_SHOT_DAYS_AHEAD === 0) return 0;
  const outcome = await buildDays(sql, { count: 0, ahead: config.SKY_SHOT_DAYS_AHEAD, dryRun: false, now: new Date() });
  if (outcome.built > 0) {
    skyShotContent.invalidate();
    logger.info({ built: outcome.built, from: outcome.from, through: outcome.through }, 'Sky Shot days built ahead');
  }
  if (outcome.missing > 0) logger.info({ left: outcome.left, missing: outcome.missing }, 'Sky Shot library has too few reviewed questions for all days ahead');
  makerRan('sky-shot-days', outcome.built || outcome.missing === 0 ? 'ok' : 'nothing', sayDays(outcome, config.SKY_SHOT_DAYS_AHEAD));
  return outcome.built;
}

/** Pure: what HQ hears of a round: what was added, how many of the days it should keep are there, and what the rest waits for. */
export function sayDays({ built, left, missing, repeats = [] }: Pick<BuildOutcome, 'built' | 'left' | 'missing'> & { repeats?: string[] }, ahead: number): string {
  const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;
  const same = repeats.length ? `. Left out, they ask what a day or a show asked already: ${repeats.join(', ')}` : '';
  const added = built ? `Added ${days(built)}. ` : '';
  if (missing === 0) return `${added}All ${ahead} days ahead are ready`;
  return `${added}${ahead - missing} of ${ahead} days ahead are ready. Ready questions still missing for ${days(missing)}: ${missing * rules.KICKS_PER_DAY - left}${same}`;
}

function startKeepingDays(): void {
  if (keepTimer || config.SKY_SHOT_DAYS_AHEAD === 0) return;
  const run = () => {
    if (!makerIsOn('sky-shot-days')) return;
    void keepDaysAhead()
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'Sky Shot days could not be built ahead');
        makerRan('sky-shot-days', 'failed', 'The days could not be built');
      });
  };
  keepTimer = setInterval(run, KEEP_DAYS_EVERY_MS);
  keepTimer.unref?.();
  setTimeout(run, 30_000).unref?.();
}

/** Called once at boot; never blocks startup and never throws. Missing content only means every day answers 404. */
export function startSkyShotReadinessCheck(): void {
  startSkyShotSweep();
  lookups.start();
  startKeepingDays();
  void skyShotContent.get().then(
    (index) => {
      if (index.size === 0) logger.warn('No Sky Shot days loaded (sky_shot_days is empty)');
      else logger.info({ days: index.size }, 'Sky Shot days loaded');
    },
    (error: unknown) => logger.warn({ err: error }, 'Sky Shot days could not be loaded at boot'),
  );
}
