import type { Request, Response } from 'express';
import { z } from 'zod';
import { analyticsBoardService } from './analytics-board.service.js';
import type { PersonsQuery } from './analytics-board.persons.js';
import type { PersonEventsQuery, PersonParams } from './analytics-board.person.js';

const TILE_ID_RE = /^(?:\d{1,12}|(?:td|shorts|graphics)-[a-z-]{1,40})$/;
export const MAX_BATCH_IDS = 50;

export const tileParamsSchema = z.object({ id: z.string().regex(TILE_ID_RE) });
export const tileQuerySchema = z.object({ fresh: z.enum(['1']).optional() });
export const tilesBatchQuerySchema = z.object({
  ids: z
    .string()
    .min(1)
    .refine((raw) => {
      const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
      return parts.length >= 1 && parts.length <= MAX_BATCH_IDS && parts.every((id) => TILE_ID_RE.test(id));
    }, { message: `ids must be 1..${MAX_BATCH_IDS} comma-separated tile ids` })
    .transform((raw) => raw.split(',').map((s) => s.trim()).filter(Boolean)),
  fresh: z.enum(['1']).optional(),
  cachedOnly: z.enum(['1']).optional(),
});

export const analyticsBoardController = {
  /** GET /api/v1/admin/analytics/tiles — ids of the tiles the database can answer today. */
  list(_req: Request, res: Response): void {
    res.json({ ids: analyticsBoardService.tileIds() });
  },

  /** GET /api/v1/admin/analytics/tiles/batch — many dashboard tiles in one cached round-trip. */
  async tilesBatch(req: Request, res: Response): Promise<void> {
    const { ids, fresh, cachedOnly } = req.validated.query as z.infer<typeof tilesBatchQuerySchema>;
    res.json(await analyticsBoardService.tilesBatch(ids, {
      fresh: fresh === '1',
      cachedOnly: cachedOnly === '1',
    }));
  },

  /** GET /api/v1/admin/analytics/tiles/:id — one dashboard tile's rows (id = the PostHog insight it replaces). */
  async tile(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as z.infer<typeof tileParamsSchema>;
    const { fresh } = req.validated.query as z.infer<typeof tileQuerySchema>;
    res.json(await analyticsBoardService.tile(id, fresh === '1'));
  },

  /** GET /api/v1/admin/analytics/persons — members, playing guests or Freecroco players, newest first. */
  async persons(req: Request, res: Response): Promise<void> {
    res.json(await analyticsBoardService.persons(req.validated.query as PersonsQuery));
  },

  /** GET /api/v1/admin/analytics/persons/:kind/:id — one person: profile, stats, games, properties. */
  async person(req: Request, res: Response): Promise<void> {
    res.json(await analyticsBoardService.person(req.validated.params as PersonParams));
  },

  /** GET /api/v1/admin/analytics/persons/:kind/:id/events — that person's tracked events, newest first, paged by time. */
  async personEvents(req: Request, res: Response): Promise<void> {
    res.json(await analyticsBoardService.personEvents(req.validated.params as PersonParams, req.validated.query as PersonEventsQuery));
  },
};
