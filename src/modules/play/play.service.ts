import { AppError, ErrorCode } from '../../core/errors.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { PLAY_GAME_SLUGS } from './play.games.js';
import { playRepo } from './play.repo.js';
import type { DoneTodayResponse, FavouritesResponse } from './play.schemas.js';

/** A game taken off the page stays stored but is not handed back, so the web never re-sends a slug a save refuses. */
const known = (games: string[]): string[] => games.filter((game) => PLAY_GAME_SLUGS.has(game));

export const playService = {
  async favourites(userId: string): Promise<FavouritesResponse> {
    const { games, updatedAt } = await playRepo.favourites(userId);
    return { games: known(games), updatedAt: updatedAt?.toISOString() ?? null };
  },

  async saveFavourites(userId: string, games: readonly string[], opts: { onlyIfNew?: boolean } = {}): Promise<FavouritesResponse> {
    const updatedAt = await playRepo.replaceFavourites(userId, games, opts);
    if (!updatedAt) throw new AppError('This account already has saved favourites', 409, ErrorCode.CONFLICT);
    return { games: [...games], updatedAt: updatedAt.toISOString() };
  },

  async doneToday(userId: string, now: Date = new Date()): Promise<DoneTodayResponse> {
    const day = releaseDay(now);
    return { day, games: await playRepo.doneOn(userId, day) };
  },
};
