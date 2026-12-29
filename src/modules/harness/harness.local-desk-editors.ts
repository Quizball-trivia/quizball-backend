/**
 * Admin-only management of Local Desk editors (`harness.local_desk_editors`).
 *
 * Reuses account eligibility and Supabase last-sign-in lookup from `partner-staff.service.ts`
 * and email masking from `partner-staff-invites.ts`, plus the shared `user_identity:supabase`
 * advisory lock. Never alters `public.users` (role, coins, tickets, or existing rights),
 * never creates partner staff memberships, and never sends an invite email without owner approval.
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

async function activeEditorRows(db: Db, userId?: string): Promise<EditorRow[]> {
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

async function lookupAuthUserIds(tx: Db, email: string): Promise<string[]> {
  // Check pg_catalog so local test DBs without Supabase auth.users.email stay supported cleanly.
  const [hasCol] = await tx<Array<{ present: boolean }>>`
    SELECT EXISTS (
      SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'auth' AND c.relname = 'users' AND a.attname = 'email' AND NOT a.attisdropped
    ) AS present`;
  if (!hasCol?.present) return [];
  const rows = await tx<Array<{ id: string }>>`
    SELECT id::text AS id FROM auth.users WHERE lower(email) = ${email} ORDER BY id`;
  return rows.map((r) => r.id);
}

export const localDeskEditorsService = {
  /** Lists active people who can work on `/hq/local`. */
  async list(): Promise<{ items: LocalDeskEditorItem[] }> {
    const rows = await activeEditorRows(sql);
    return { items: await withSignIns(rows) };
  },

  /**
   * Grants `/hq/local` access to one existing registered Quizball account by email.
   * - Never touches `public.users` (role, coins, tickets) or `partner_operator_memberships`.
   * - Refuses guest/bot/banned/deleted/pending-deletion/partner-player/admin accounts and ambiguous emails.
   * - If no account exists yet, does NOT send an invite email; returns 404 "This person must sign in once first."
   * - Adding an already-active editor is harmless (idempotent, returns `alreadyActive: true`).
   */
  async add(
    body: LocalDeskEditorAddBody,
    actorUserId: string,
  ): Promise<{ editor: LocalDeskEditorItem; alreadyActive: boolean }> {
    const email = body.email;

    const { userId, alreadyActive } = await sql.begin(
      'ISOLATION LEVEL READ COMMITTED, READ WRITE',
      async (t) => {
        const tx = t as unknown as Db;

        const authUserIds = await lookupAuthUserIds(tx, email);
        // Same advisory lock as first sign-in (`users.repo.ts`) and partner staff (`partner-staff.service.ts`).
        for (const authId of authUserIds) {
          await tx`SELECT pg_advisory_xact_lock(hashtext(${'user_identity:supabase'}), hashtext(${authId}))`;
        }

        // Lock matching identity rows before resolving the account so ownership cannot shift mid-grant.
        await tx`
          SELECT id
            FROM public.user_identities
           WHERE lower(email) = ${email}
              OR (provider = 'supabase' AND subject = ANY(${tx.array(authUserIds)}::text[]))
              OR user_id IN (SELECT id FROM public.users WHERE lower(email) = ${email})
           ORDER BY id
           FOR UPDATE`;

        const [byUsers, byIdentityEmail, byAuthSubject] = await Promise.all([
          tx<Array<{ id: string }>>`SELECT id FROM public.users WHERE lower(email) = ${email}`,
          tx<Array<{ user_id: string }>>`SELECT user_id FROM public.user_identities WHERE lower(email) = ${email}`,
          authUserIds.length > 0
            ? tx<Array<{ user_id: string }>>`
                SELECT user_id
                  FROM public.user_identities
                 WHERE provider = 'supabase' AND subject = ANY(${tx.array(authUserIds)}::text[])`
            : Promise.resolve<Array<{ user_id: string }>>([]),
        ]);

        const candidateIds = [
          ...new Set([
            ...byUsers.map((r) => r.id),
            ...byIdentityEmail.map((r) => r.user_id),
            ...byAuthSubject.map((r) => r.user_id),
          ]),
        ];

        if (candidateIds.length === 0) {
          throw new NotFoundError('This person must sign in once first.');
        }
        if (candidateIds.length > 1) {
          throw new ConflictError('More than one Quizball account uses this email; ask engineering to resolve it.');
        }

        const targetId = candidateIds[0]!;
        const [user] = await tx<CandidateAccountRow[]>`
          SELECT id, email, role, partner_slug, is_guest, is_ai, is_banned, is_deleted, deleted_at, pending_deletion_at
            FROM public.users
           WHERE id = ${targetId}::uuid
           FOR UPDATE`;
        if (!user) {
          throw new NotFoundError('This person must sign in once first.');
        }

        const problem = accountIneligibility(user, {
          adminMessage: 'This is a Quizball admin account; admins already have access to this page.',
          allowedRoles: ['user'],
          roleMessage: 'This account cannot be added as a local editor.',
        });
        if (problem) {
          throw new ValidationError(problem);
        }

        const [existing] = await tx<Array<{ active: boolean }>>`
          SELECT active FROM harness.local_desk_editors WHERE user_id = ${user.id}::uuid FOR UPDATE`;

        if (existing?.active) {
          return { userId: user.id, alreadyActive: true };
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
            ${tx.json({ email: maskEmail(email), wasActive: existing?.active ?? null, active: true })}
          )`;

        return { userId: user.id, alreadyActive: false };
      },
    );

    logger.info({ actorUserId, targetUserId: userId, email: maskEmail(email), alreadyActive }, 'Local desk editor add');
    const [row] = await activeEditorRows(sql, userId);
    const [editor] = await withSignIns([row!]);
    return { editor: editor!, alreadyActive };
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
