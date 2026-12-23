import { AppError, ErrorCode } from '../../core/errors.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { GGT_DAILY_GOAL_LIMIT, GGT_DAY_TIMEZONE } from '../guess-the-goal/guess-the-goal.constants.js';
import { GUESS_THE_GOAL_SLUG, hiddenPlayGames, isPlayGame } from './play.games.js';
import { playRepo } from './play.repo.js';
import type { DoneTodayResponse, FavouritesResponse } from './play.schemas.js';

/** A game taken off the page stays stored but is not handed back, so the web never re-sends a slug a save refuses. */
const known = (games: string[]): string[] => games.filter(isPlayGame);

export const playService = {
  async favourites(userId: string): Promise<FavouritesResponse> {
    const { games, updatedAt } = await playRepo.favourites(userId);
    return { games: known(games), updatedAt: updatedAt?.toISOString() ?? null };
  },

  async saveFavourites(userId: string, games: readonly string[], opts: { onlyIfNew?: boolean } = {}): Promise<FavouritesResponse> {
    const updatedAt = await playRepo.replaceFavourites(userId, games, { ...opts, keep: hiddenPlayGames() });
    if (!updatedAt) throw new AppError('This account already has saved favourites', 409, ErrorCode.CONFLICT);
    return { games: [...games], updatedAt: updatedAt.toISOString() };
  },

  async doneToday(userId: string, now: Date = new Date()): Promise<DoneTodayResponse> {
    const day = releaseDay(now);
    const goalDay = new Intl.DateTimeFormat('en-CA', { timeZone: GGT_DAY_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const [games, goals] = await Promise.all([playRepo.doneOn(userId, day), playRepo.goalsOn(userId, goalDay, GGT_DAY_TIMEZONE)]);
    // Done once the day's goals are used up and none of them is still open.
    const goalsDone = goals.started >= GGT_DAILY_GOAL_LIMIT && goals.open === 0;
    return { day, games, ...(goalsDone ? { ownDay: [{ game: GUESS_THE_GOAL_SLUG, day: goalDay }] } : {}) };
  },
};
