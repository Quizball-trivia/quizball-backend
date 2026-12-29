/**
 * Admin-only management of Local Desk editors (`harness.local_desk_editors`).
 *
 * Reuses account eligibility and Supabase last-sign-in lookup from `partner-staff.service.ts`
 * and email masking from `partner-staff-invites.ts`, plus the shared `user_identity:supabase`
 * advisory lock. Never alters `public.users` (role, coins, tickets, or existing rights),
 * never creates partner staff memberships, and never sends an invite email without owner approval.
 *
 * Ownership rule (local-desk-10.md P1):
 * - Requires EXACTLY ONE current Supabase account (`auth.users`) with the given email.
 * - Re-checks `auth.users` inside the transaction AFTER taking the `user_identity:supabase` advisory lock.
 * - Its `provider = 'supabase'` identity in `public.user_identities` must belong to EXACTLY ONE eligible Quizball account.
 * - `public.users.email` / `public.user_identities.email` is NEVER sufficient on its own.
 * - If any other Quizball account still holds that email in `public.users` or `public.user_identities`, refuses with a plain sentence.
 */
import { z } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import {
  accountIneligibility,
  fetchStaffLastSignIns,
  type CandidateAccountRow,
} from '../partners/partner-staff.service.js';
import { maskEmail } from '../partners/partner-staff-invites.js';

type Db = typeof sql;

const SIGN_IN_FIRST_MESSAGE = 'Ask this person to sign in to Quizball once, then try again.';
const UUID_RE_SQL = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export const localDeskEditorAddBodySchema = z
  .object({ email: z.string().trim().toLowerCase().max(254).email() })
  .strict();
export type LocalDeskEditorAddBody = z.infer<typeof localDeskEditorAddBodySchema>;

export const localDeskEditorParamSchema = z.object({ userId: z.string().uuid() });
export type LocalDeskEditorParam = z.infer<typeof localDeskEditorParamSchema>;

export interface LocalDeskEditorItem {
  userId: string;
  email: string | null;
  name: string | null;
  addedAt: string;
  lastSignInAt: string | null;
}

interface EditorRow {
  user_id: string;
  email: string | null;
  nickname: string | null;
  created_at: Date;
}

async function authUsersHasEmailColumn(db: Db): Promise<boolean> {
  const [hasCol] = await db<Array<{ present: boolean }>>`
    SELECT EXISTS (
      SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'auth' AND c.relname = 'users' AND a.attname = 'email' AND NOT a.attisdropped
    ) AS present`;
  return hasCol?.present === true;
}

async function activeEditorRows(db: Db, userId?: string): Promise<EditorRow[]> {
  const hasAuthEmail = await authUsersHasEmailColumn(db);
  if (hasAuthEmail) {
    return db<EditorRow[]>`
      SELECT e.user_id,
             COALESCE(au.email, u.email) AS email,
             u.nickname,
             e.created_at
        FROM harness.local_desk_editors e
        JOIN public.users u ON u.id = e.user_id
        LEFT JOIN LATERAL (
          SELECT a.email
            FROM public.user_identities i
            JOIN auth.users a
              ON a.id = CASE WHEN i.subject ~* ${UUID_RE_SQL} THEN i.subject::uuid END
           WHERE i.provider = 'supabase'
             AND i.user_id = e.user_id
             AND a.email IS NOT NULL
           ORDER BY a.last_sign_in_at DESC NULLS LAST, a.id ASC
           LIMIT 1
        ) au ON true
       WHERE e.active = true
         ${userId ? db`AND e.user_id = ${userId}::uuid` : db``}
       ORDER BY e.created_at ASC, e.user_id ASC`;
  }
  return db<EditorRow[]>`
    SELECT e.user_id, u.email, u.nickname, e.created_at
      FROM harness.local_desk_editors e
      JOIN public.users u ON u.id = e.user_id
     WHERE e.active = true
       ${userId ? db`AND e.user_id = ${userId}::uuid` : db``}
     ORDER BY e.created_at ASC, e.user_id ASC`;
}

async function withSignIns(rows: EditorRow[]): Promise<LocalDeskEditorItem[]> {
  const signIns = await fetchStaffLastSignIns(rows.map((r) => r.user_id));
  return rows.map((r) => ({
    userId: r.user_id,
    email: r.email,
    name: r.nickname,
    addedAt: r.created_at.toISOString(),
    lastSignInAt: signIns.get(r.user_id)?.toISOString() ?? null,
  }));
}

async function queryAuthUsersByEmail(tx: Db, email: string): Promise<Array<{ id: string; email: string }>> {
  return tx<Array<{ id: string; email: string }>>`
    SELECT id::text AS id, email
      FROM auth.users
     WHERE lower(email) = ${email}
     ORDER BY id`;
}

export const localDeskEditorsService = {
  /** Lists active people who can work on `/hq/local`, displaying their current verified Supabase email when available. */
  async list(): Promise<{ items: LocalDeskEditorItem[] }> {
    const rows = await activeEditorRows(sql);
    return { items: await withSignIns(rows) };
  },

  /**
   * Grants `/hq/local` access to one existing registered Quizball account by verified Supabase email.
   * - Requires EXACTLY ONE current `auth.users` account with this email (never grants from `public.users.email`
   *   or `public.user_identities.email` alone).
   * - Acquires the `user_identity:supabase` advisory lock and re-runs the `auth.users` lookup inside the transaction.
   * - Requires its `provider = 'supabase'` identity to belong to EXACTLY ONE eligible Quizball account.
   * - Refuses if another Quizball account holds this email in `public.users` or `public.user_identities`.
   * - Never touches `public.users` (role, coins, tickets) or `partner_operator_memberships`.
   * - Adding an already-active editor is harmless (idempotent, returns `alreadyActive: true`).
   */
  async add(
    body: LocalDeskEditorAddBody,
    actorUserId: string,
  ): Promise<{ editor: LocalDeskEditorItem; alreadyActive: boolean }> {
    const email = body.email;

    const { userId, alreadyActive, verifiedEmail } = await sql.begin(
      'ISOLATION LEVEL READ COMMITTED, READ WRITE',
      async (t) => {
        const tx = t as unknown as Db;

        // 1. Authoritative Supabase lookup (fails loudly if auth.users is unavailable; never falls back to public email).
        const initialAuthRows = await queryAuthUsersByEmail(tx, email);
        if (initialAuthRows.length > 1) {
          throw new ConflictError('More than one sign-in account uses this email; ask engineering to resolve it.');
        }
        if (initialAuthRows.length === 0) {
          const [stalePublic] = await tx<Array<{ present: boolean }>>`
            SELECT (
              EXISTS (SELECT 1 FROM public.users WHERE lower(email) = ${email})
              OR EXISTS (SELECT 1 FROM public.user_identities WHERE lower(email) = ${email})
            ) AS present`;
          if (stalePublic?.present) {
            throw new ConflictError('This email no longer matches a current sign-in account.');
          }
          throw new NotFoundError(SIGN_IN_FIRST_MESSAGE);
        }

        const authId = initialAuthRows[0]!.id;

        // 2. Shared advisory lock with first sign-in (`users.repo.ts`) and partner staff (`partner-staff.service.ts`).
        await tx`SELECT pg_advisory_xact_lock(hashtext(${'user_identity:supabase'}), hashtext(${authId}))`;

        // 3. Repeat authoritative auth.users lookup AFTER acquiring the advisory lock.
        const lockedAuthRows = await queryAuthUsersByEmail(tx, email);
        if (lockedAuthRows.length > 1) {
          throw new ConflictError('More than one sign-in account uses this email; ask engineering to resolve it.');
        }
        if (lockedAuthRows.length === 0 || lockedAuthRows[0]!.id !== authId) {
          throw new ConflictError('This sign-in email changed while adding; please try again.');
        }
        const verified = lockedAuthRows[0]!.email;

        // 4. Lock matching public.user_identities rows before verifying ownership.
        await tx`
          SELECT id
            FROM public.user_identities
           WHERE (provider = 'supabase' AND subject = ${authId})
              OR lower(email) = ${email}
           ORDER BY id
           FOR UPDATE`;

        const supabaseOwners = await tx<Array<{ user_id: string }>>`
          SELECT DISTINCT user_id
            FROM public.user_identities
           WHERE provider = 'supabase' AND subject = ${authId}`;

        if (supabaseOwners.length === 0) {
          // A current Supabase account owns this email, but has never signed in to Quizball yet.
          // Never fall back to a stale public.users row holding this email.
          throw new NotFoundError(SIGN_IN_FIRST_MESSAGE);
        }
        if (supabaseOwners.length > 1) {
          throw new ConflictError('More than one Quizball account is linked to this sign-in; ask engineering to resolve it.');
        }

        const targetId = supabaseOwners[0]!.user_id;

        // 5. Refuse if another Quizball account contradicts this email in public.users or public.user_identities.
        const [contradiction] = await tx<Array<{ present: boolean }>>`
          SELECT (
            EXISTS (SELECT 1 FROM public.users WHERE lower(email) = ${email} AND id <> ${targetId}::uuid)
            OR EXISTS (SELECT 1 FROM public.user_identities WHERE lower(email) = ${email} AND user_id <> ${targetId}::uuid)
          ) AS present`;
        if (contradiction?.present) {
          throw new ConflictError('Another Quizball account still holds this email; ask engineering to resolve it.');
        }

        // 6. Lock target user and verify eligibility (reuses partner-staff.service.ts accountIneligibility).
        const [user] = await tx<CandidateAccountRow[]>`
          SELECT id, email, role, partner_slug, is_guest, is_ai, is_banned, is_deleted, deleted_at, pending_deletion_at
            FROM public.users
           WHERE id = ${targetId}::uuid
           FOR UPDATE`;
        if (!user) {
          throw new NotFoundError(SIGN_IN_FIRST_MESSAGE);
        }

        const problem = accountIneligibility(user, {
          adminMessage: 'This is a Quizball admin account; admins already have access to this page.',
          allowedRoles: ['user'],
          roleMessage: 'This account cannot be added as a local editor.',
        });
        if (problem) {
          throw new ValidationError(problem);
        }

        // 7. Grant (idempotent) + atomic audit log. Never alters public.users or partner_operator_memberships.
        const [existing] = await tx<Array<{ active: boolean }>>`
          SELECT active FROM harness.local_desk_editors WHERE user_id = ${user.id}::uuid FOR UPDATE`;

        if (existing?.active) {
          return { userId: user.id, alreadyActive: true, verifiedEmail: verified };
        }

        await tx`
          INSERT INTO harness.local_desk_editors (user_id, active, note)
          VALUES (${user.id}::uuid, true, '')
          ON CONFLICT (user_id) DO UPDATE SET active = true`;

        await tx`
          INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, metadata)
          VALUES (
            ${actorUserId}::uuid,
            'local_desk_editor.add',
            'local_desk_editor',
            ${user.id}::uuid,
            ${tx.json({ email: maskEmail(verified), wasActive: existing?.active ?? null, active: true })}
          )`;

        return { userId: user.id, alreadyActive: false, verifiedEmail: verified };
      },
    );

    logger.info({ actorUserId, targetUserId: userId, email: maskEmail(verifiedEmail), alreadyActive }, 'Local desk editor add');
    const [row] = await activeEditorRows(sql, userId);
    const [editor] = await withSignIns([row!]);
    return { editor: { ...editor!, email: verifiedEmail }, alreadyActive };
  },

  /**
   * Switches off a local editor immediately (`active = false`) with an audit log entry.
   * Access is checked fresh by primary key on every request, so the editor loses access on the next request.
   */
  async disable(
    targetUserId: string,
    actorUserId: string,
  ): Promise<{ userId: string; active: false; changed: boolean }> {
    const changed = await sql.begin('ISOLATION LEVEL READ COMMITTED, READ WRITE', async (t) => {
      const tx = t as unknown as Db;
      const [existing] = await tx<Array<{ active: boolean }>>`
        SELECT active FROM harness.local_desk_editors WHERE user_id = ${targetUserId}::uuid FOR UPDATE`;
      if (!existing) {
        throw new NotFoundError('Local editor not found.');
      }
      if (!existing.active) {
        return false;
      }
      await tx`
        UPDATE harness.local_desk_editors
           SET active = false
         WHERE user_id = ${targetUserId}::uuid`;
      await tx`
        INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, metadata)
        VALUES (
          ${actorUserId}::uuid,
          'local_desk_editor.disable',
          'local_desk_editor',
          ${targetUserId}::uuid,
          ${tx.json({ wasActive: true, active: false })}
        )`;
      return true;
    });

    logger.info({ actorUserId, targetUserId, changed }, 'Local desk editor switched off');
    return { userId: targetUserId, active: false, changed };
  },
};
