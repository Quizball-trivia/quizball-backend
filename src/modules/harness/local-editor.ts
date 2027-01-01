import type { Request, Response, NextFunction } from 'express';
import { AuthorizationError } from '../../core/errors.js';
import { sql } from '../../db/index.js';

// Scoped access of an HQ editor, who is an ordinary `user` with a row in harness.local_desk_editors:
// - Used ONLY by src/http/routes/local-desk.routes.ts after standard authMiddleware.
// - Never touches shared sign-in (auth.ts, users.controller.ts, socket-auth.ts stay identical to origin/main).
// - Reads the row fresh by primary key on every request (NO cache), so a right that is given or taken holds from the
//   very next click. Fails closed on a missing table or column.

export interface EditorRights { desk: boolean; goals: boolean; answers: boolean }
export type EditorRight = keyof EditorRights;
export const EDITOR_RIGHTS = ['desk', 'goals', 'answers'] as const satisfies readonly EditorRight[];
const NONE: EditorRights = { desk: false, goals: false, answers: false };

export async function editorRights(userId: string | undefined): Promise<EditorRights> {
  if (!userId) return NONE;
  try {
    const [row] = await sql<Array<EditorRights & { active: boolean }>>`
      SELECT active, desk, goals, answers FROM harness.local_desk_editors WHERE user_id = ${userId}::uuid`;
    if (row?.active !== true) return NONE;
    return { desk: row.desk === true, goals: row.goals === true, answers: row.answers === true };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === '42P01' || code === '42703') return NONE;
    throw error;
  }
}

const door = (open: (req: Request) => Promise<boolean>) => async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!(await open(req))) throw new AuthorizationError('Insufficient permissions');
    next();
  } catch (error) {
    next(error);
  }
};

/** Local questions: admins, and editors with that right; 403 otherwise. */
export const requireLocalDeskAccess = door(async (req) => req.user?.role === 'admin' || (await editorRights(req.user?.id)).desk);
/** An admin, or an editor with any right at all. */
export const requireAnyEditorRight = door(async (req) => req.user?.role === 'admin' || Object.values(await editorRights(req.user?.id)).some(Boolean));
/** Goals and doubtful answers: editors only. Admins have the whole pages, where a goal goes in the game by a founder's word alone. */
export const requireEditorRight = (right: 'goals' | 'answers') => door(async (req) => req.user?.role !== 'admin' && (await editorRights(req.user?.id))[right]);
