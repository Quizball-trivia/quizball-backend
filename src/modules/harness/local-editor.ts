import type { Request, Response, NextFunction } from 'express';
import { AuthorizationError } from '../../core/errors.js';
import { sql } from '../../db/index.js';

// Scoped Local Desk access check (Decisions 1-3):
// - Used ONLY by src/http/routes/local-desk.routes.ts after standard authMiddleware.
// - Never touches shared sign-in (auth.ts, users.controller.ts, socket-auth.ts stay identical to origin/main).
// - Reads harness.local_desk_editors fresh by primary key on every request (NO cache), so grant & revocation
//   take effect on the very next click. Fails closed on missing table.

export async function hasLocalEditorAccess(userId: string): Promise<boolean> {
  try {
    const [row] = await sql<Array<{ active: boolean }>>`
      SELECT active FROM harness.local_desk_editors WHERE user_id = ${userId}::uuid`;
    return row?.active === true;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === '42P01') return false;
    throw error;
  }
}

/** Express middleware: allows admins or active rows in harness.local_desk_editors; 403 otherwise. */
export async function requireLocalDeskAccess(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    if (req.user?.role === 'admin') {
      next();
      return;
    }
    if (!req.user?.id || !(await hasLocalEditorAccess(req.user.id))) {
      throw new AuthorizationError('Insufficient permissions');
    }
    next();
  } catch (error) {
    next(error);
  }
}
