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
  /** Finished games that keep a day of their own, with that day; left out when there are none. */
  ownDay: z.array(z.object({ game: z.string(), day: z.string() })).optional(),
});
export type DoneTodayResponse = z.infer<typeof doneTodayResponseSchema>;

export const historyParamsSchema = z.object({ game: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/) });
export type HistoryParams = z.infer<typeof historyParamsSchema>;

const historyPlayerSchema = z.object({
  id: z.string().nullable(),
  name: z.string().nullable(),
  deleted: z.boolean(),
  avatarUrl: z.string().nullable(),
  avatarCustomization: z.unknown(),
  points: z.number().int().nullable(),
  place: z.number().int().nullable(),
});
const letterSchema = z.enum(['W', 'D', 'L']).nullable();
const versusEntrySchema = z.object({
  id: z.string(),
  at: z.string(),
  outcome: z.enum(['win', 'loss', 'draw']).nullable(),
  walkedOut: z.boolean(),
  place: z.number().int().nullable(),
  seats: z.number().int(),
  points: z.number().int().nullable(),
  opponents: z.array(historyPlayerSchema),
});
const versusSummarySchema = z.object({
  plays: z.number().int(),
  wins: z.number().int(),
  draws: z.number().int(),
  losses: z.number().int(),
  winRate: z.number().int().nullable(),
  currentStreak: z.number().int(),
  bestStreak: z.number().int(),
  last: z.array(letterSchema),
  recent: z.array(versusEntrySchema),
});
export const historyResponseSchema = z.object({
  game: z.string(),
  supports: z.array(z.enum(['solo', 'online', 'friends'])),
  modes: z.array(z.enum(['solo', 'online', 'friends'])),
  stat: z.object({ key: z.string(), better: z.enum(['high', 'low']) }).nullable(),
  solo: z.object({
    plays: z.number().int(),
    average: z.number().nullable(),
    best: z.number().nullable(),
    max: z.number().nullable(),
    successes: z.number().int().nullable(),
    bestStat: z.number().nullable(),
    last: z.array(z.number().nullable()),
    trend: z.number().nullable(),
    recent: z.array(z.object({
      at: z.string(),
      day: z.string().nullable(),
      value: z.number().nullable(),
      max: z.number().nullable(),
      stat: z.number().nullable(),
      success: z.boolean().nullable(),
    })),
  }).nullable(),
  online: versusSummarySchema.nullable(),
  friends: versusSummarySchema.extend({
    rival: z.object({ player: historyPlayerSchema, wins: z.number().int(), draws: z.number().int(), losses: z.number().int() }).nullable(),
  }).nullable(),
  capped: z.array(z.enum(['solo', 'online', 'friends'])),
});
