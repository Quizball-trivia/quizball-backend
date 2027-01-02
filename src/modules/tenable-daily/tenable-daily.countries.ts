import { releaseDay } from '../daily/daily.calendar.js';
import { countryFront, createCountryDaily, type WithCountry } from '../daily/daily.countries.js';
import { cupDecided } from '../daily/daily.countries.settings.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import { CONTENT_REFRESH_MS } from '../wordgame-daily/wordgame-daily.shared.js';
import { wordgameReportsService } from '../wordgame-reports/wordgame-reports.service.js';
import { tenableCalendar } from './tenable-daily.days.js';
import {
  createTenableDailyService, createTenableRepo, indexDay, TENABLE_GAME, TENABLE_RUNS, tenableDailyContent, withDirectories, worldTenableService,
  type IndexedDay, type LeaderboardResponse, type ReviewResponse, type RunResponse, type TenableService,
} from './tenable-daily.service.js';

// Football Top 10 with a list of a country on one day of the week: the whole day is the country's, as in the daily Tic Tac Toe.

export const tenableCountries = createCountryDaily<IndexedDay, IndexedDay, IndexedDay, TenableService>({
  game: TENABLE_GAME,
  runs: TENABLE_RUNS,
  label: 'Tenable of countries',
  index: ({ content, ...row }) => indexDay({ ...row, list: content }),
  worldDays: () => tenableDailyContent.get(),
  worldStale: () => tenableDailyContent.invalidate(),
  // As hard as the world's list of that day: once that one was changed for another, nobody new starts it.
  compose: (day, world) => ({ day, open: world?.list.tier === day.list.tier }),
  world: worldTenableService,
  mayBegin: () => cupDecided(TENABLE_GAME),
  service: (market, content) => createTenableDailyService({
    repo: createTenableRepo(market), content: withDirectories(content.get), contentStale: content.stale, now: () => new Date(), reports: wordgameReportsService,
  }),
  refreshMs: CONTENT_REFRESH_MS,
});
const days = tenableCountries;
const front = countryFront<RunResponse, LeaderboardResponse, TenableService>(days, {
  world: worldTenableService, today: () => releaseDay(new Date()), boardDay: () => tenableCalendar.boardDay(new Date()),
  start: (service, day, player, contentVersion, locale) => service.start(day, player, contentVersion, locale),
});
const { named } = front;

/** Football Top 10 as players have it: everybody's own run, on the list it was started on. */
export const tenableDailyService = {
  start: front.start,
  say: (player: DailyPlayer, runId: string, version: number, text: string, pick: string | null): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.say(player, runId, version, text, pick), market)),
  giveUp: (player: DailyPlayer, runId: string, version: number): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.giveUp(player, runId, version), market)),
  report: async (player: DailyPlayer, day: string, text: string): Promise<void> => (await front.reportTo(player, day))?.report(player, day, text),
  refused: async (player: DailyPlayer, day: string, text: string, orFinished = false) => (await front.ofPlayer(player, day)).refused(player, day, text, orFinished),
  current: front.current,
  boards: front.boards,
  review: async (day: string, locale?: string, country?: string): Promise<ReviewResponse> => (await front.ofNamed(country, day)).review(day, locale),
  leaderboard: front.leaderboard,
  /** The practice towers are the world's. */
  practice: worldTenableService.practice,
  /** Whether somebody from there who starts now gets a list of their country. */
  ownList: async (userId: string | null, home: string | null, now = new Date()): Promise<boolean> =>
    (await front.own(userId, home, new Date(Date.parse(`${releaseDay(now)}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10))) !== null,
};
