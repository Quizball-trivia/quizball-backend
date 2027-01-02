import { releaseDay } from '../daily/daily.calendar.js';
import { countryFront, createCountryDaily, type WithCountry } from '../daily/daily.countries.js';
import { cupDecided } from '../daily/daily.countries.settings.js';
import { CONTENT_REFRESH_MS } from './football-race.constants.js';
import { indexDay, type IndexedDay } from './football-race.content.js';
import { footballRaceCalendar } from './football-race.days.js';
import { createFootballRaceRepo, FOOTBALL_RACE_GAME, FOOTBALL_RACE_RUNS } from './football-race.repo.js';
import { createFootballRaceService, footballRaceContent, worldFootballRaceService, type FootballRaceService, type LeaderboardResponse, type RunResponse } from './football-race.service.js';
import type { Player, ReviewResponse } from './football-race.types.js';

// Horserace with the country's own team on one day of the week: the whole day is the country's, as in the daily Tic Tac Toe.

export const footballRaceCountries = createCountryDaily<IndexedDay, IndexedDay, IndexedDay, FootballRaceService>({
  game: FOOTBALL_RACE_GAME,
  runs: FOOTBALL_RACE_RUNS,
  label: 'Football Horserace of countries',
  index: ({ content, ...row }) => indexDay({ ...row, race: content }),
  worldDays: () => footballRaceContent.get(),
  worldStale: () => footballRaceContent.invalidate(),
  // Of the tournament of the world's race of that day: once that one was changed for another, nobody new starts it.
  compose: (day, world) => ({ day, open: world?.race.data.tournament.id === day.race.data.tournament.id }),
  world: worldFootballRaceService,
  mayBegin: () => cupDecided(FOOTBALL_RACE_GAME),
  service: (market, content) => createFootballRaceService({ repo: createFootballRaceRepo(market), content: content.get, contentStale: content.stale, now: () => new Date() }),
  refreshMs: CONTENT_REFRESH_MS,
});
const days = footballRaceCountries;
const front = countryFront<RunResponse, LeaderboardResponse, FootballRaceService>(days, {
  world: worldFootballRaceService, today: () => releaseDay(new Date()), boardDay: () => footballRaceCalendar.boardDay(new Date()),
  start: (service, day, player, contentVersion) => service.start(day, player, contentVersion),
});
const { named } = front;

/** Football Horserace's daily as players have it: everybody's own run, in the race it was started in. */
export const footballRaceService = {
  start: front.start,
  pick: (player: Player, runId: string, version: number, stat: string): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.pick(player, runId, version, stat), market)),
  choose: (player: Player, runId: string, version: number, nation: string): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.choose(player, runId, version, nation), market)),
  current: front.current,
  boards: front.boards,
  review: async (day: string, country?: string): Promise<ReviewResponse> => (await front.ofNamed(country, day)).review(day),
  leaderboard: front.leaderboard,
  /** Whether somebody from there who starts now gets a race with their own team. */
  ownRace: async (userId: string | null, home: string | null, now = new Date()): Promise<boolean> =>
    (await front.own(userId, home, new Date(Date.parse(`${releaseDay(now)}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10))) !== null,
};
