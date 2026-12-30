import { z } from 'zod';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../../core/config.js';
import { sql } from '../../db/index.js';

/**
 * Which accounts are people and which the computer plays, for the accounts named in ACCOUNT_KIND_VIEWERS only (user ids;
 * empty: nobody). Every other answer of the API goes on hiding it, and for everybody else this route is not there.
 */
const viewers = new Set(config.ACCOUNT_KIND_VIEWERS);

export const seesAccountKinds = (userId: string | null | undefined): boolean => Boolean(userId) && viewers.has(userId!);

export const accountKindsBodySchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).strict();

/** Before anything else on the route, its validation included: the same 404 as a path that does not exist. */
export function accountKindViewersOnly(req: Request, _res: Response, next: NextFunction): void {
  next(seesAccountKinds(req.user?.id) ? undefined : 'router');
}

/** Ids of no account are left out of both lists. */
export async function accountKinds(ids: readonly string[]): Promise<{ people: string[]; computers: string[] }> {
  const rows = await sql<Array<{ id: string; computer: boolean }>>`
    SELECT id::text AS id, (is_ai OR is_seed) AS computer FROM users WHERE id = ANY(${[...new Set(ids)]}::uuid[])`;
  return {
    people: rows.filter((row) => !row.computer).map((row) => row.id),
    computers: rows.filter((row) => row.computer).map((row) => row.id),
  };
}

export async function postAccountKinds(req: Request, res: Response): Promise<void> {
  const { ids } = req.validated.body as z.infer<typeof accountKindsBodySchema>;
  res.set('Cache-Control', 'private, no-store').json(await accountKinds(ids));
}
