import { sql } from '../../db/index.js';

// Scoped `local_editor` access right (B1):
// - Stored in harness.local_desk_editors (zero ALTER TABLE on live public.users).
// - Opens ONLY /api/v1/admin/harness/local-desk* plus GET /api/v1/users/me and POST /api/v1/auth/logout.
// - Never grants admin access and never creates an hq.members row.
// - Fails closed if the table has not been migrated yet.

const CACHE_TTL_MS = 30_000;
let cached: { ids: Set<string>; until: number } | null = null;

/** Drops the in-memory editor cache (used by tests and after granting/revoking access). */
export function clearLocalEditorCache(): void {
  cached = null;
}

/** Pure: routes a `local_editor` account is permitted to call. Everything else answers 403. */
export function isLocalEditorAllowedRoute(method: string, originalUrl: string): boolean {
  const path = originalUrl.split('?')[0].replace(/\/+$/, '');
  if (path === '/api/v1/admin/harness/local-desk' || path.startsWith('/api/v1/admin/harness/local-desk/')) {
    return true;
  }
  if (method === 'GET' && path === '/api/v1/users/me') return true;
  if (method === 'POST' && path === '/api/v1/auth/logout') return true;
  return false;
}

async function activeEditorIds(): Promise<Set<string>> {
  if (cached && cached.until > Date.now()) return cached.ids;
  try {
    const rows = await sql<Array<{ user_id: string }>>`
      SELECT user_id FROM harness.local_desk_editors WHERE active = true`;
    const ids = new Set(rows.map((r) => r.user_id));
    cached = { ids, until: Date.now() + CACHE_TTL_MS };
    return ids;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    // Table not migrated yet: fail closed without disturbing regular users.
    if (code === '42P01') return new Set();
    throw error;
  }
}

/** True when `userId` holds an active scoped `local_editor` grant. */
export async function isLocalEditor(userId: string): Promise<boolean> {
  const ids = await activeEditorIds();
  return ids.has(userId);
}
