import { z } from 'zod';
import { MAX_FAVOURITES, PLAY_GAME_SLUGS } from './play.games.js';

export const favouritesBodySchema = z.object({
  games: z.array(z.string().min(1).max(64)).max(MAX_FAVOURITES)
    .refine((games) => new Set(games).size === games.length, { message: 'Each game may be pinned once' })
    .superRefine((games, ctx) => {
      const unknown = games.filter((game) => !PLAY_GAME_SLUGS.has(game));
      if (unknown.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown game: ${unknown.join(', ')}` });
    }),
  /** A browser's one-time import: saved only while the account has never saved a list, else 409. */
  onlyIfNew: z.boolean().optional(),
});
export type FavouritesBody = z.infer<typeof favouritesBodySchema>;

export const favouritesResponseSchema = z.object({
  games: z.array(z.string()),
  /** Null until the member first saves a list (an emptied list keeps its time). */
  updatedAt: z.string().nullable(),
});
export type FavouritesResponse = z.infer<typeof favouritesResponseSchema>;

export const doneTodayResponseSchema = z.object({
  /** Today's Buenos Aires release day (YYYY-MM-DD), the day every daily run game resets on. */
  day: z.string(),
  games: z.array(z.string()),
});
export type DoneTodayResponse = z.infer<typeof doneTodayResponseSchema>;
