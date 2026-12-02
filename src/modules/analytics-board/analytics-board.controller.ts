import type { Request, Response } from 'express';
import { z } from 'zod';
import { analyticsBoardService } from './analytics-board.service.js';
import type { PersonsQuery } from './analytics-board.persons.js';
import type { PersonEventsQuery, PersonParams } from './analytics-board.person.js';

export const tileParamsSchema = z.object({ id: z.string().regex(/^(?:\d{1,12}|td-[a-z-]{1,40})$/) });
export const tileQuerySchema = z.object({ fresh: z.enum(['1']).optional() });

export const analyticsBoardController = {
  /** GET /api/v1/admin/analytics/tiles — ids of the tiles the database can answer today. */
  list(_req: Request, res: Response): void {
    res.json({ ids: analyticsBoardService.tileIds() });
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
