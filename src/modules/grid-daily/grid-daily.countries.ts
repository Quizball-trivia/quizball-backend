import { sql } from '../../db/index.js';
import { WORLD, WORLD_NAME, createCountryDaily } from '../daily/daily.countries.js';
import { CONTENT_REFRESH_MS } from './grid-daily.constants.js';
import { indexDay, isReservedDay, type IndexedDay } from './grid-daily.content.js';
import { addDays, boardDay, releaseDay } from './grid-daily.days.js';
import { GRID_DAILY_GAME, GRID_DAILY_RUNS, createGridDailyRepo } from './grid-daily.repo.js';
import type { ReportRequest, StartRequest } from './grid-daily.schemas.js';
import {
  createGridDailyService, gridDailyPlay, worldGridDailyService, type BoardsResponse, type GridDailyService, type GuessResponse, type LeaderboardResponse, type RunResponse,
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

export const gridDailyCountries = createCountryDaily<IndexedDay, GridDailyService>({
  game: GRID_DAILY_GAME,
  runs: GRID_DAILY_RUNS,
  label: 'Daily grid of countries',
  // Reserved: its board is held, but nobody gets the day yet (harness.days.grid.countries.ts).
  index: ({ content, ...row }) => (isReservedDay({ board: content }) ? null : indexDay({ ...row, board: content })),
  world: worldGridDailyService,
  service: (market, content) => createGridDailyService({
    ...gridDailyPlay, repo: createGridDailyRepo(market), content: content.get, contentStale: content.stale, now: () => new Date(),
  }),
  met: metOnline,
  refreshMs: CONTENT_REFRESH_MS,
});
const days = gridDailyCountries;

/** A country's table with fewer people than this is shown as "you and N others", not as an almost empty table. */
export const TABLE_FROM = 10;

/** `country`: whose board it is, for the link a player shares and for the table. */
type WithCountry<T> = T & { country: string };
const named = <T extends object>(response: T, market: string): WithCountry<T> => ({ ...response, country: market || WORLD_NAME });

/** The daily grid as players have it: everybody's own run, on the board it was started on. */
export const gridDailyService = {
  async start(player: Player, { day, contentVersion, country }: StartRequest, home: string | null): Promise<WithCountry<RunResponse>> {
    const go = async (market: string) => {
      // The list of days a client has seen is the world's, so that is the version it can name.
      const seen = market !== WORLD && contentVersion !== undefined && (await worldGridDailyService.boards()).days[day] === contentVersion ? undefined : contentVersion;
      const run = await days.of(market).start(day, player, seen);
      days.remember(run.run.id, market);
      return named(run, market);
    };
    const market = await days.choose({ player, day, home, asked: country });
    try {
      return await go(market);
    } catch (error) {
      // Begun at the same moment in another tab, on another board: that one is the run.
      const begun = await days.begun(player, day);
      if (begun === null || begun === market) throw error;
      return go(begun);
    }
  },
  async guess(player: Player, input: { day: string; runId: string; version: number; cellIndex: number; text: string }): Promise<WithCountry<GuessResponse>> {
    const market = await days.ofRun(input.runId);
    return named(await days.of(market).guess(player, input), market);
  },
  async kickOff(player: Player, runId: string, version: number): Promise<WithCountry<RunResponse>> {
    const market = await days.ofRun(runId);
    return named(await days.of(market).kickOff(player, runId, version), market);
  },
  async finish(player: Player, runId: string, version: number): Promise<WithCountry<RunResponse>> {
    const market = await days.ofRun(runId);
    return named(await days.of(market).finish(player, runId, version), market);
  },
  async report(player: Player, input: ReportRequest): Promise<void> {
    return days.of((await days.begun(player, input.day)) ?? WORLD).report(player, input);
  },
  async refused(player: Player, input: { day: string; cellIndex: number; text: string }): ReturnType<GridDailyService['refused']> {
    return days.of((await days.begun(player, input.day)) ?? WORLD).refused(player, input);
  },
  async current(player: Player, day: string | undefined): Promise<WithCountry<RunResponse> | { run: null }> {
    const market = (await days.begun(player, day ?? releaseDay(new Date()))) ?? WORLD;
    const current = await days.of(market).current(player, day);
    return 'state' in current ? named(current, market) : current;
  },
  /** Every day has the world's board, so its list is the list of days. */
  boards: (): Promise<BoardsResponse> => worldGridDailyService.boards(),
  async review(day: string, country?: string): Promise<ReviewResponse> {
    return days.of((await days.named(country, day)) ?? WORLD).review(day);
  },
  /** The table of the board the player has: the one they began, the one a link names, or the one they would get. */
  async leaderboard(day: string | undefined, userId: string | null, { home, country }: { home: string | null; country?: string }): Promise<WithCountry<LeaderboardResponse> & { small: boolean }> {
    const on = day ?? boardDay(new Date());
    const player: Player | null = userId ? { kind: 'member', userId } : null;
    const market = (await days.named(country, on)) ?? await days.choose({ player, day: on, home });
    const table = named(await days.of(market).leaderboard(market === WORLD ? day : on, userId), market);
    return { ...table, small: market !== WORLD && table.players < TABLE_FROM };
  },
  split: () => days.split(),
  /** Whether somebody from there who starts now gets a board of their country: today's as a member, and without an account the one that has just closed. */
  async ownBoard(userId: string | null, home: string | null, now = new Date()): Promise<boolean> {
    return home !== null && (await days.choose({ player: userId ? { kind: 'member', userId } : null, day: userId ? releaseDay(now) : addDays(releaseDay(now), -1), home })) === home;
  },
};

/** Today's and yesterday's boards of the countries that are on: members play the first, guests the second. */
export const countryBoardsToWarm = async (now = new Date()): Promise<string[]> =>
  (await days.open([releaseDay(now), addDays(releaseDay(now), -1)])).map((d) => d.boardId);
