import type { Request, Response } from 'express';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../../core/errors.js';
import { sql } from '../../../db/index.js';
import { auction2ContentService } from './auction2-content.service.js';
import { AUCTION2_SEAT_COUNT } from './auction2.constants.js';
import { AUCTION2_MANAGER_STYLES, isAuction2ManagerStyle, type Auction2ManagerStyle } from './auction2.managers.js';

/**
 * HQ side of the managers: who they are, which style each brings, and which of
 * them the matches put up. The styles themselves (what each does to the lines)
 * are rules and are only shown here. Every write drops the cache, so the next
 * match sees it.
 */

const STYLES = Object.keys(AUCTION2_MANAGER_STYLES) as [Auction2ManagerStyle, ...Auction2ManagerStyle[]];
const nameSchema = z.string().trim().min(2).max(80);
const imageSchema = z.string().trim().url().max(2000).refine((url) => /^https:\/\//i.test(url), { message: 'An https address is required' });

export const auction2ManagerIdParamSchema = z.object({ id: z.string().uuid() });
export const createAuction2ManagerSchema = z.object({
  name: nameSchema,
  style: z.enum(STYLES),
  image_url: imageSchema.nullable().default(null),
});
export const updateAuction2ManagerSchema = z.object({
  name: nameSchema,
  style: z.enum(STYLES),
  image_url: imageSchema.nullable(),
  active: z.boolean(),
}).partial().refine((body) => Object.keys(body).length > 0, { message: 'Nothing to change' });

interface ManagerRow { id: string; name: string; style: string; image_url: string | null; active: boolean }

const managerJson = (row: ManagerRow) => ({
  id: row.id,
  name: row.name,
  /** A style the rules no longer know cannot be played: such a manager is never put up. */
  style: isAuction2ManagerStyle(row.style) ? row.style : null,
  image_url: row.image_url,
  active: row.active,
});

const isUniqueViolation = (error: unknown): boolean => (error as { code?: string }).code === '23505';

async function listRows(): Promise<ManagerRow[]> {
  try {
    return await sql<ManagerRow[]>`SELECT id, name, style, image_url, active FROM auction2_managers ORDER BY active DESC, name`;
  } catch (error) {
    // An environment the managers migration has not reached has none.
    if ((error as { code?: string }).code === '42P01') return [];
    throw error;
  }
}

export const auction2ManagersAdminController = {
  async list(_req: Request, res: Response): Promise<void> {
    const rows = await listRows();
    const inPlay = rows.filter((row) => row.active && isAuction2ManagerStyle(row.style)).length;
    res.json({
      data: rows.map(managerJson),
      styles: STYLES.map((style) => ({ style, ...AUCTION2_MANAGER_STYLES[style] })),
      /** A match puts managers up only when there is one for every seat. */
      needed: AUCTION2_SEAT_COUNT,
      in_play: inPlay,
    });
  },

  async create(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof createAuction2ManagerSchema>;
    try {
      const [row] = await sql<ManagerRow[]>`
        INSERT INTO auction2_managers (name, style, image_url, active)
        VALUES (${body.name}, ${body.style}, ${body.image_url}, true)
        RETURNING id, name, style, image_url, active
      `;
      auction2ContentService.clearCache();
      res.status(201).json(managerJson(row));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('A manager with this name already exists');
      throw error;
    }
  },

  async update(req: Request, res: Response): Promise<void> {
    const { id } = req.validated.params as { id: string };
    const body = req.validated.body as z.infer<typeof updateAuction2ManagerSchema>;
    // Only what the editor sent is written.
    const changes: Record<string, unknown> = {};
    if (body.name !== undefined) changes.name = body.name;
    if (body.style !== undefined) changes.style = body.style;
    if (body.image_url !== undefined) changes.image_url = body.image_url;
    if (body.active !== undefined) changes.active = body.active;
    try {
      const [row] = await sql<ManagerRow[]>`
        UPDATE auction2_managers SET ${sql(changes)} WHERE id = ${id}
        RETURNING id, name, style, image_url, active
      `;
      if (!row) throw new NotFoundError('Manager not found');
      auction2ContentService.clearCache();
      res.json(managerJson(row));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('A manager with this name already exists');
      throw error;
    }
  },
};
