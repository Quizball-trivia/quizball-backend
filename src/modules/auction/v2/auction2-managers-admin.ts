import type { Request, Response } from 'express';
import { z } from 'zod';
import { BadRequestError, ConflictError, NotFoundError } from '../../../core/errors.js';
import { sql } from '../../../db/index.js';
import { auction2ContentRepo } from './auction2-content.repo.js';
import { auction2ContentService } from './auction2-content.service.js';
import { AUCTION2_SEAT_COUNT } from './auction2.constants.js';
import { assertOneFaceAt } from './auction2.faces.js';
import { AUCTION2_MANAGER_STYLES, isAuction2ManagerStyle, type Auction2ManagerStyle } from './auction2.managers.js';

/**
 * HQ side of the managers: who they are, which style each brings, which packs
 * each is in (a match puts up the managers of its pack), and which of them are
 * rested. The styles themselves (what each does to the lines)
 * are rules and are only shown here. Every write drops the cache, so the next
 * match sees it.
 */

const STYLES = Object.keys(AUCTION2_MANAGER_STYLES) as [Auction2ManagerStyle, ...Auction2ManagerStyle[]];
const nameSchema = z.string().trim().min(2).max(80);
const imageSchema = z.string().trim().url().max(2000).refine((url) => /^https:\/\//i.test(url), { message: 'An https address is required' });

export const auction2ManagerIdParamSchema = z.object({ id: z.string().uuid() });
/** The packs he is in, as a whole list: what is not named is taken away. */
const packIdsSchema = z.array(z.string().uuid().toLowerCase()).max(200);
export const createAuction2ManagerSchema = z.object({
  name: nameSchema,
  style: z.enum(STYLES),
  image_url: imageSchema.nullable().default(null),
  pack_ids: packIdsSchema.default([]),
});
export const updateAuction2ManagerSchema = z.object({
  name: nameSchema,
  style: z.enum(STYLES),
  image_url: imageSchema.nullable(),
  active: z.boolean(),
  pack_ids: packIdsSchema,
}).partial().refine((body) => Object.keys(body).length > 0, { message: 'Nothing to change' });

interface ManagerRow { id: string; name: string; style: string; image_url: string | null; active: boolean }
type Db = typeof sql;

const managerJson = (row: ManagerRow, packIds: readonly string[]) => ({
  id: row.id,
  name: row.name,
  /** A style the rules no longer know cannot be played: such a manager is never put up. */
  style: isAuction2ManagerStyle(row.style) ? row.style : null,
  image_url: row.image_url,
  active: row.active,
  pack_ids: [...packIds],
});

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const isUniqueViolation = (error: unknown): boolean => codeOf(error) === '23505';

async function listRows(): Promise<ManagerRow[]> {
  try {
    return await sql<ManagerRow[]>`SELECT id, name, style, image_url, active FROM auction2_managers ORDER BY active DESC, name`;
  } catch (error) {
    // An environment the managers migration has not reached has none.
    if (codeOf(error) === '42P01') return [];
    throw error;
  }
}

/** Which packs each manager is in. An environment the pack-managers migration has not reached has no such links. */
async function listPackLinks(db: Db = sql, managerId?: string): Promise<Map<string, string[]>> {
  const byManager = new Map<string, string[]>();
  try {
    const rows = await db<{ manager_id: string; pack_id: string }[]>`
      SELECT pm.manager_id, pm.pack_id
      FROM auction_pack_managers pm
      JOIN auction_packs p ON p.id = pm.pack_id
      ${managerId ? db`WHERE pm.manager_id = ${managerId}` : db``}
      ORDER BY p.sort_order, p.slug
    `;
    for (const row of rows) {
      const list = byManager.get(row.manager_id);
      if (list) list.push(row.pack_id); else byManager.set(row.manager_id, [row.pack_id]);
    }
  } catch (error) {
    if (codeOf(error) !== '42P01') throw error;
  }
  return byManager;
}

/**
 * Locks every pack whose list of managers this write changes: the ones he is in and the ones named. The pack page
 * locks its pack before it writes a link too, and both take the packs before anything of the manager's, so the two
 * editors wait for each other instead of deadlocking.
 */
async function lockPacks(tx: Db, managerId: string | null, packIds: readonly string[]): Promise<void> {
  const found = await tx<{ id: string }[]>`
    SELECT id FROM auction_packs
    WHERE id = ANY(${[...packIds]}::uuid[])
       OR id IN (SELECT pack_id FROM auction_pack_managers WHERE manager_id = ${managerId})
    ORDER BY id
    FOR UPDATE
  `;
  const known = new Set(found.map((row) => row.id));
  if (packIds.some((id) => !known.has(id))) throw new BadRequestError('One of these packs does not exist');
}

/** Makes `packIds` the whole list of packs this manager is in. The packs are locked by the caller. */
async function setPacks(tx: Db, managerId: string, packIds: readonly string[]): Promise<void> {
  await tx`DELETE FROM auction_pack_managers WHERE manager_id = ${managerId} AND NOT (pack_id = ANY(${[...packIds]}::uuid[]))`;
  if (packIds.length > 0) {
    await tx`
      INSERT INTO auction_pack_managers (pack_id, manager_id)
      SELECT pack_id, ${managerId}::uuid FROM unnest(${[...packIds]}::uuid[]) AS pack_id
      ON CONFLICT DO NOTHING
    `;
  }
}

/** The packs he is in, read once the write is done: a database without the links yet must not undo an ordinary edit. */
const packIdsOf = async (managerId: string): Promise<string[]> => (await listPackLinks(sql, managerId)).get(managerId) ?? [];

export const auction2ManagersAdminController = {
  async list(_req: Request, res: Response): Promise<void> {
    const [rows, links, packs] = await Promise.all([listRows(), listPackLinks(), auction2ContentRepo.listPacks()]);
    const playable = new Set(rows.filter((row) => row.active && isAuction2ManagerStyle(row.style)).map((row) => row.id));
    const inPack = new Map<string, number>();
    for (const [managerId, packIds] of links) {
      if (!playable.has(managerId)) continue;
      for (const packId of packIds) inPack.set(packId, (inPack.get(packId) ?? 0) + 1);
    }
    res.json({
      data: rows.map((row) => managerJson(row, links.get(row.id) ?? [])),
      styles: STYLES.map((style) => ({ style, ...AUCTION2_MANAGER_STYLES[style] })),
      /** A match puts managers up only when its pack has one for every seat. */
      needed: AUCTION2_SEAT_COUNT,
      /** Every pack, with how many of its managers a match can put up. */
      packs: packs.map((pack) => ({ id: pack.id, slug: pack.slug, title: pack.title, status: pack.status, managers: inPack.get(pack.id) ?? 0 })),
    });
  },

  async create(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof createAuction2ManagerSchema>;
    const packIds = [...new Set(body.pack_ids)];
    if (body.image_url) await assertOneFaceAt(body.image_url);
    try {
      const row = await sql.begin(async (handle) => {
        // postgres.js types a transaction through Omit<Sql, …>, which drops the call signature.
        const tx = handle as unknown as Db;
        // Nothing is asked of the links when he is put in no pack: a database without them yet still takes a new manager.
        if (packIds.length > 0) await lockPacks(tx, null, packIds);
        const [created] = await tx<ManagerRow[]>`
          INSERT INTO auction2_managers (name, style, image_url, active)
          VALUES (${body.name}, ${body.style}, ${body.image_url}, true)
          RETURNING id, name, style, image_url, active
        `;
        if (packIds.length > 0) await setPacks(tx, created.id, packIds);
        return created;
      });
      auction2ContentService.clearCache();
      res.status(201).json(managerJson(row, await packIdsOf(row.id)));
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
    const packIds = body.pack_ids === undefined ? null : [...new Set(body.pack_ids)];
    if (body.image_url) {
      // Before the transaction: no row may stay locked while a picture is fetched. The page sends the address with every save, so one he already has is not checked again.
      const [now] = await sql<{ image_url: string | null }[]>`SELECT image_url FROM auction2_managers WHERE id = ${id}`;
      if (!now) throw new NotFoundError('Manager not found');
      if (now.image_url !== body.image_url) await assertOneFaceAt(body.image_url);
    }
    try {
      const row = await sql.begin(async (handle) => {
        const tx = handle as unknown as Db;
        if (packIds) await lockPacks(tx, id, packIds);
        const [found] = Object.keys(changes).length > 0
          ? await tx<ManagerRow[]>`
              UPDATE auction2_managers SET ${tx(changes)} WHERE id = ${id}
              RETURNING id, name, style, image_url, active
            `
          // Two writes of his packs must not interleave. This lock lets the pack page's link to him through; FOR UPDATE would not.
          : await tx<ManagerRow[]>`SELECT id, name, style, image_url, active FROM auction2_managers WHERE id = ${id} FOR NO KEY UPDATE`;
        if (!found) throw new NotFoundError('Manager not found');
        if (packIds) await setPacks(tx, id, packIds);
        return found;
      });
      auction2ContentService.clearCache();
      res.json(managerJson(row, await packIdsOf(id)));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('A manager with this name already exists');
      throw error;
    }
  },
};
