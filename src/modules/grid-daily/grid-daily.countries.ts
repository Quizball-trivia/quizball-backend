import { sql } from '../../db/index.js';
import { countryFront, createCountryDaily, type WithCountry } from '../daily/daily.countries.js';
import { CONTENT_REFRESH_MS } from './grid-daily.constants.js';
import { indexDay, type IndexedDay } from './grid-daily.content.js';
import { addDays, boardDay, releaseDay } from './grid-daily.days.js';
import { GRID_DAILY_GAME, GRID_DAILY_RUNS, createGridDailyRepo } from './grid-daily.repo.js';
import type { ReportRequest, StartRequest } from './grid-daily.schemas.js';
import {
  createGridDailyService, gridDailyContent, gridDailyPlay, worldGridDailyService, type GridDailyService, type GuessResponse, type LeaderboardResponse, type RunResponse,
} from './grid-daily.service.js';
import type { Player, ReviewResponse } from './grid-daily.types.js';

/** Under whichever release the board was published: the same squares are the same board. */
async function metOnline(userId: string, { boardId }: IndexedDay): Promise<boolean> {
  const [row] = await sql<Array<{ met: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM football_grid_board_exposures e JOIN football_grid_boards b ON b.id = e.board_id
       WHERE e.user_id = ${userId} AND b.canonical_checksum = (SELECT canonical_checksum FROM football_grid_boards WHERE id = ${boardId})) AS met`;
  return row!.met;
}

export const gridDailyCountries = createCountryDaily<IndexedDay, IndexedDay, IndexedDay, GridDailyService>({
  game: GRID_DAILY_GAME,
  runs: GRID_DAILY_RUNS,
  label: 'Daily grid of countries',
  index: ({ content, ...row }) => indexDay({ ...row, board: content }),
  worldDays: () => gridDailyContent.get(),
  compose: (day) => ({ day, open: true }),
  world: worldGridDailyService,
  service: (market, content) => createGridDailyService({
    ...gridDailyPlay, repo: createGridDailyRepo(market), content: content.get, contentStale: content.stale, now: () => new Date(),
  }),
  met: metOnline,
  refreshMs: CONTENT_REFRESH_MS,
});
const days = gridDailyCountries;
const front = countryFront<RunResponse, LeaderboardResponse, GridDailyService>(days, {
  world: worldGridDailyService, today: () => releaseDay(new Date()), boardDay: () => boardDay(new Date()),
  start: (service, day, player, contentVersion) => service.start(day, player, contentVersion),
});
const { named } = front;

/** The daily grid as players have it: everybody's own run, on the board it was started on. */
export const gridDailyService = {
  start: (player: Player, input: StartRequest, home: () => string | null) => front.start(player, input, home),
  guess: (player: Player, input: { day: string; runId: string; version: number; cellIndex: number; text: string }): Promise<WithCountry<GuessResponse>> =>
    days.byRun(input.runId, async (service, market) => named(await service.guess(player, input), market)),
  kickOff: (player: Player, runId: string, version: number): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.kickOff(player, runId, version), market)),
  finish: (player: Player, runId: string, version: number): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.finish(player, runId, version), market)),
  report: async (player: Player, input: ReportRequest): Promise<void> => (await front.reportTo(player, input.day))?.report(player, input),
  refused: async (player: Player, input: { day: string; cellIndex: number; text: string }) => (await front.ofPlayer(player, input.day)).refused(player, input),
  current: front.current,
  boards: front.boards,
  review: async (day: string, country?: string): Promise<ReviewResponse> => (await front.ofNamed(country, day)).review(day),
  leaderboard: front.leaderboard,
  /** Whether somebody from there who starts now gets a board of their country. */
  ownBoard: async (userId: string | null, home: string | null, now = new Date()): Promise<boolean> => (await front.own(userId, home, addDays(releaseDay(now), -1))) !== null,
};

/** What a square of a country's board asks, as its two clue keys ("row|column"), for a report about it; null when that very board (`version`, of the run) is not known here. */
export async function countrySquare(market: string, day: string, cellIndex: number, version: string | null): Promise<string | null> {
  let own = await days.day(market, day);
  if (!own || String(own.contentVersion) !== version) { days.refresh(); own = await days.day(market, day); }
  if (!own || String(own.contentVersion) !== version) return null;
  const board = await gridDailyPlay.board(own.boardId);
  const [row, column] = [board.rows[Math.floor(cellIndex / 3)], board.columns[cellIndex % 3]];
  return row && column ? `${row.key}|${column.key}` : null;
}

/** Today's and yesterday's boards of the countries that are on: members play the first, guests the second. */
export const countryBoardsToWarm = async (now = new Date()): Promise<string[]> =>
  (await days.open([releaseDay(now), addDays(releaseDay(now), -1)])).map((d) => d.boardId);
