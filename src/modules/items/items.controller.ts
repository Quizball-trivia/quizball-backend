import type { Request, Response } from 'express';
import { z } from 'zod';
import { ITEM_ACQUIRE, ITEM_RARITIES } from './items.meta.js';
import { listEarnItems } from './items.earn.js';

export const earnItemSchema = z.object({
  slug: z.string(),
  type: z.enum(['cosmetic', 'avatar']),
  slot: z.string(),
  itemId: z.string(),
  name: z.record(z.string(), z.string()),
  rarity: z.enum(ITEM_RARITIES).nullable(),
  acquire: z.enum(ITEM_ACQUIRE),
  buyVia: z.string().nullable(),
  season: z.number().int().nullable(),
  path: z.object({
    source: z.enum(['badge', 'road', 'season_tier', 'event', 'ranked_wins']),
    badge: z.string().optional(),
    grade: z.number().int().optional(),
    target: z.number().int().nullable(),
    level: z.number().int().optional(),
    wins: z.number().int().optional(),
    season: z.number().int().optional(),
  }),
  owned: z.boolean(),
  progress: z.object({ current: z.number().int().nonnegative(), target: z.number().int().positive() }).nullable(),
  ownedShare: z.object({ pct: z.number().nonnegative(), below: z.boolean(), owners: z.number().int(), members: z.number().int() }).nullable(),
});
export const earnItemsResponseSchema = z.object({
  items: z.array(earnItemSchema),
  /** Slugs handed over by this read (earned before items were on): the client refreshes its locker. */
  granted: z.array(z.string()),
});

export const itemsController = {
  /** Signed in: with the viewer's progress (and any item already earned handed over); signed out: the paths only. */
  async listEarn(req: Request, res: Response): Promise<void> {
    res.json(await listEarnItems(req.user?.id ?? null));
  },
};
