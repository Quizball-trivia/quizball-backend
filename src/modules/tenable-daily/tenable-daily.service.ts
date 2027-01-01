import { logger } from '../../core/logger.js';
import { untilLoaded } from '../../core/readiness.js';
import { contentGaps } from '../content-gaps/content-gaps.recorder.js';
import { safeGap, type GapSeen } from '../content-gaps/content-gaps.buffer.js';
import { tenableGap } from '../tenable/tenable.gaps.js';
import { sql } from '../../db/index.js';
import type { AvatarCustomization } from '../users/avatar-customization.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { createDailyContentStore } from '../daily/daily.content.js';
import { COUNTRY_DAYS, countryScope, whileAlike, WORLD, WORLD_SCOPE } from '../daily/daily.countries.js';
import { whileDecided } from '../daily/daily.countries.settings.js';
import { createDailyRunsRepo, type DailyPlayer, type DailyRunRowBase } from '../daily/daily.repo.js';
import { createDailyService, type BoardsResponse, type LeaderboardResponse as DailyLeaderboardResponse, type RunResponse as DailyRunResponse } from '../daily/daily.service.js';
import { tenableListSchema, type TenableList } from '../tenable/tenable.content.js';
import { timesLoadedAgain } from '../footballers/footballers.same-man.js';
import { tenableDirectories } from '../tenable/tenable.directories.js';
import { judge, type Directory, type EntityKind } from '../tenable/tenable.identify.js';
import { ALIAS_KINDS } from '../tenable/tenable.aliases.js';
import { DISPLAY_NAMES_REFRESH_MS, displayNamesReady, isNameLocale, refreshDisplayNames, shownName } from '../tenable/tenable.names.js';
import { refreshTranslatedText, withTranslatedText } from '../tenable/tenable.text.js';
import { CONTENT_REFRESH_MS, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP } from '../wordgame-daily/wordgame-daily.shared.js';
import type { Refusal } from '../wordgame-reports/wordgame-reports.rules.js';
import { wordgameReportsService } from '../wordgame-reports/wordgame-reports.service.js';
import { RANKED_START, tenableCalendar } from './tenable-daily.days.js';
import * as rules from './tenable-daily.rules.js';

export interface TenableDayRow { day: string; number: number; contentVersion: number; list: unknown }
export interface TenableRunRow extends DailyRunRowBase<rules.RunState> { lives: number | null }
export interface LeaderboardEntry {
  rank: number; userId: string; username: string; avatarUrl: string | null; avatarCustomization: AvatarCustomization | null;
  country: string | null; tier: string | null; score: number; lives: number;
}
export interface IndexedDay { day: string; number: number; contentVersion: number; list: TenableList }
type ServedDay = IndexedDay & { directory: Directory };

export type RunResponse = DailyRunResponse<rules.PublicRunState>;
export type LeaderboardResponse = DailyLeaderboardResponse<LeaderboardEntry>;
export interface ReviewResponse { day: string; list: TenableList['title']; slots: Array<{ rank: number; name: string; figure: TenableList['slots'][number]['figure'] }> }
export interface PracticeResponse { days: string[] }

export const TENABLE_GAME = 'tenable';
export const TENABLE_RUNS = 'tenable_runs';
/** The kit's runs repo for the world's days or one country's; equal scores rank by lives left (fewer misses first). */
export function createTenableRepo(market: string = WORLD) {
  const repo = createDailyRunsRepo<rules.RunState, TenableRunRow, LeaderboardEntry, TenableDayRow>(
    { runs: TENABLE_RUNS, days: market === WORLD ? 'tenable_days' : COUNTRY_DAYS, payload: market === WORLD ? 'list' : 'content', stat: 'lives' },
    { statTiebreak: true, payloadAs: 'list', scope: market === WORLD ? WORLD_SCOPE : countryScope(TENABLE_GAME, market) },
  );
  return market === WORLD ? repo : whileDecided(TENABLE_GAME, whileAlike({
    game: TENABLE_GAME, market, worldDays: 'tenable_days', world: "w.list->>'tier'", own: "d.content->>'tier'",
  }, repo));
}
export const tenableDailyRepo = createTenableRepo();

/** A stored day in serving form; null when the row is malformed (it is then not served). */
export function indexDay(row: TenableDayRow): IndexedDay | null {
  const parsed = tenableListSchema.safeParse(row.list);
  return parsed.success ? { day: row.day, number: row.number, contentVersion: row.contentVersion, list: parsed.data } : null;
}

export const tenableDailyContent = createDailyContentStore(
  { fingerprint: () => tenableDailyRepo.daysFingerprint(), load: () => tenableDailyRepo.loadDays() },
  indexDay,
  { refreshMs: CONTENT_REFRESH_MS, now: () => Date.now(), log: logger, label: 'Tenable' },
);

/**
 * The served days with each list's directory attached (loaded once per process, before the days are handed out); a
 * day whose directory cannot be loaded is left out rather than judged against the wrong names.
 */
export function withDirectories(days: () => Promise<ReadonlyMap<string, IndexedDay>>, load = tenableDirectories.get): () => Promise<ReadonlyMap<string, ServedDay>> {
  let hydrated: { from: ReadonlyMap<string, IndexedDay>; loadedAgain: number; index: ReadonlyMap<string, ServedDay> } | null = null;
  return async () => {
    const index = await days();
    const loadedAgain = timesLoadedAgain();
    if (hydrated?.from === index && hydrated.loadedAgain === loadedAgain) return hydrated.index;
    const out = new Map<string, ServedDay>();
    // One load per (kind, release), not one per day: most days share a release, and a failing one must not be asked
    // for again by every day on every request.
    const loads = new Map<string, Promise<Directory | null>>();
    for (const [id, day] of index) {
      const key = `${day.list.kind}:${day.list.release}`;
      let loading = loads.get(key);
      if (!loading) loads.set(key, (loading = load(day.list.kind, day.list.release).catch(() => null)));
      const directory = await loading;
      if (directory) out.set(id, { ...day, directory });
    }
    if (out.size === index.size) hydrated = { from: index, loadedAgain, index: out };
    return out;
  };
}

export interface TenableDailyDeps {
  repo: typeof tenableDailyRepo;
  content: () => Promise<ReadonlyMap<string, ServedDay>>;
  contentStale: () => void;
  now: () => Date;
  reports: Pick<typeof wordgameReportsService, 'file'>;
}

export type TenableService = ReturnType<typeof createTenableDailyService>;
export function createTenableDailyService(deps: TenableDailyDeps) {
  const core = createDailyService<rules.RunState, TenableRunRow, LeaderboardEntry, ServedDay, rules.PublicRunState>(
    deps,
    {
      newState: rules.newState,
      project: rules.project,
      rebase: rules.rebase,
      completion: rules.completion,
      publicState: (s, run, day, now, extra) => rules.publicState(s, run.day, day ? { list: day.list, directory: day.directory } : null, now, extra),
    },
    { rewards: { game: 'tenable_daily', good: (s) => s.end === 'complete', played: (s) => s.f.length + s.w.length > 0 }, calendar: tenableCalendar, rankedFrom: RANKED_START, leaderboardTop: LEADERBOARD_TOP, leaderboardCacheMs: LEADERBOARD_CACHE_MS, clock: 'database' },
  );

  /** What a text refused in the player's own run was about; null when there is nothing to report. `orFinished`: also a day still open, once that run is over. */
  async function refused(player: DailyPlayer, dayId: string, text: string, orFinished = false): Promise<{ runId: string; refusal: Refusal } | null> {
    const closed = await core.closedDay(dayId).catch(() => null);
    if (!closed && !orFinished) return null;
    const run = await deps.repo.getRun(player, dayId);
    const day = closed ?? (run?.state.done ? (await deps.content()).get(dayId) : null);
    if (!run || !day || run.content_version !== day.contentVersion || run.state.k === 0) return null;
    const verdict = judge(day.directory, day.list.slots, new Set(), text);
    if (verdict.kind === 'right') return null;
    return { runId: run.id, refusal: { release: day.list.release, subject: day.list.id, resolvedPid: verdict.kind === 'wrong' ? verdict.eid : null } };
  }

  return {
    start: (dayId: string, player: DailyPlayer, clientContentVersion?: number, locale?: string): Promise<RunResponse> => core.start(dayId, player, clientContentVersion, { locale }),

    /** One answer. A finished run is never judged again (a retry gets the current state through the version check). */
    async say(player: DailyPlayer, runId: string, version: number, text: string, pick: string | null): Promise<RunResponse> {
      // What this answer revealed, kept from the step that committed (a retried step replaces it) and recorded after.
      const seen: { gap: GapSeen | null; locale: string | null } = { gap: null, locale: null };
      const start = performance.now();
      let judging = start;
      let judged = start;
      const response = await core.mutate(player, runId, version, (s, day) => {
        judging = performance.now();
        const next = rules.say(s, day.list, day.directory, text, pick);
        seen.gap = safeGap(() => (next.k > s.k && next.last ? tenableGap(next.last.kind, next.last.text, next.last.eid, day.list, day.directory) : null));
        seen.locale = next.ru ? 'ru' : next.el ? 'el' : next.lc ?? null;
        judged = performance.now();
        return { state: next };
      });
      const end = performance.now();
      if (end - start >= 350) {
        logger.info({
          beforeJudgeMs: Math.round(judging - start), judgeMs: Math.round(judged - judging),
          afterJudgeMs: Math.round(end - judged),
        }, 'Slow Tenable daily answer');
      }
      if (seen.gap) contentGaps.record({ ...seen.gap, mode: 'daily', locale: seen.locale });
      return response;
    },

    giveUp(player: DailyPlayer, runId: string, version: number): Promise<RunResponse> {
      return core.mutate(player, runId, version, (s) => ({ state: rules.giveUp(s) }));
    },

    /**
     * "That was right", for a closed day only: before the day is over the list is today's ranked secret, so nothing is
     * looked up (the same 204 and the same work either way). Then: the player's own run of that day on the content it
     * played, and a text the list does not accept.
     */
    async report(player: DailyPlayer, dayId: string, text: string): Promise<void> {
      const found = await refused(player, dayId, text);
      if (found) await deps.reports.file({
        game: 'tenable', source: 'daily', contextId: found.runId, round: 0,
        reporter: player.kind === 'member' ? { userId: player.userId } : { guestId: player.guestId },
      }, found.refusal, text);
    },
    refused,

    current: (player: DailyPlayer, dayId: string | undefined) => core.current(player, dayId),
    boards: (): Promise<BoardsResponse> => core.boards(),

    /** A closed day's whole list (names in the page's language when there are any); anything else is the same 404 as a missing day. */
    async review(dayId: string, locale?: string): Promise<ReviewResponse> {
      const day = await core.closedDay(dayId);
      // Cached for an hour: a pt/de club or nation list is never answered from names not read yet.
      if (isNameLocale(locale) && ALIAS_KINDS.has(day.list.kind)) await displayNamesReady();
      return {
        day: dayId,
        list: withTranslatedText(day.list).title,
        slots: day.list.slots.map((slot, i) => ({ rank: i + 1, name: shownName(day.directory, slot.eid, locale) ?? '?', figure: slot.figure })),
      };
    },

    leaderboard: (dayId: string | undefined, userId: string | null): Promise<LeaderboardResponse> => core.leaderboard(dayId, userId),

    /** The practice towers: closed, approachable days (see rules.practiceDays); only their ids. */
    async practice(): Promise<PracticeResponse> {
      const now = deps.now();
      const playable = [...(await deps.content()).values()].filter((d) => tenableCalendar.isPlayableDay(d.day, now));
      return { days: rules.practiceDays(playable, releaseDay(now)) };
    },
  };
}

/** The world's days. Players go through `tenableDailyService` (tenable-daily.countries.ts), which knows whose day they have. */
export const worldTenableService = createTenableDailyService({
  repo: tenableDailyRepo,
  content: withDirectories(() => tenableDailyContent.get()),
  contentStale: () => tenableDailyContent.invalidate(),
  now: () => new Date(),
  reports: wordgameReportsService,
});

/** Enabled room lists, and every list of a live match (its list may have left the pool since it was dealt). */
export function tenableRoomPairs(): Promise<Array<{ kind: EntityKind; release: string }>> {
  return sql<Array<{ kind: EntityKind; release: string }>>`
    SELECT DISTINCT payload->>'kind' AS kind, payload->>'release' AS release FROM room_pool WHERE game = 'tenable' AND enabled
    UNION
    SELECT DISTINCT l->>'kind', l->>'release'
    FROM room_matches m JOIN room_match_content c ON c.match_id = m.id CROSS JOIN jsonb_array_elements(c.content->'lists') l
    WHERE m.game = 'tenable' AND m.status IN ('ready', 'active')`;
}

/** How often each replica re-reads what is in use: a list seeded or dealt since is loaded before anyone needs it. */
const KEEPER_MS = 60_000;
const MAX_PINNED_PLAYER_RELEASES = 2;

/** `fn`, but a call while one is still running is skipped (null): a slow run must not finish after a newer one. */
export function oneAtATime<T>(fn: () => Promise<T>): () => Promise<T> | null {
  let running: Promise<T> | null = null;
  return () => {
    if (running) return null;
    const current = fn().finally(() => { running = null; });
    running = current;
    return current;
  };
}

/**
 * Called once at boot; never blocks startup and never throws. Pins and warms every directory a served day, an enabled room
 * list or a live match names, then again every KEEPER_MS: neither a daily answer nor a room's deal (inside the lobby
 * lock) waits on a cold load, and nothing in use is ever evicted.
 */
export async function startTenableDailyReadinessCheck(): Promise<void> {
  void refreshTranslatedText();
  // Views read the names from memory only: they are read here, at boot and then on a timer.
  void refreshDisplayNames();
  setInterval(() => { void refreshDisplayNames(); }, DISPLAY_NAMES_REFRESH_MS).unref();
  const keep = async () => {
    const index = await tenableDailyContent.get();
    const rooms = await tenableRoomPairs();
    const pairs = [...[...index.values()].map((d) => ({ kind: d.list.kind, release: d.list.release })), ...rooms];
    tenableDirectories.pin(pairs);
    const players = new Set(pairs.filter((p) => p.kind === 'player').map((p) => p.release));
    // A footballer release is ~75 MB per replica and served days keep theirs for good: more than two is a memory decision.
    if (players.size > MAX_PINNED_PLAYER_RELEASES) logger.warn({ releases: [...players] }, 'Tenable keeps more footballer releases loaded than budgeted');
    const complete = await tenableDirectories.warm(pairs);
    return { days: index.size, roomReleases: rooms.length, complete };
  };
  // One run at a time: a slow run finishing after a newer one would pin what was in use before it.
  const run = oneAtATime(keep);
  const first = untilLoaded(async () => {
    try {
      const loaded = await run();
      // The keeper below is at it already: ask again after it.
      if (!loaded?.complete) return false;
      if (loaded.days === 0) logger.warn('No Tenable days loaded (tenable_days is empty)');
      logger.info({ days: loaded.days, roomReleases: loaded.roomReleases }, 'Tenable content loaded');
      return true;
    } catch (error) {
      logger.warn({ err: error }, 'Tenable content could not be loaded at boot');
      return false;
    }
  });
  setInterval(() => { void run()?.catch((error: unknown) => logger.warn({ err: error }, 'Tenable directory keeper failed')); }, KEEPER_MS).unref();
  return first;
}
