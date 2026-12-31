/**
 * Admin-only management of Local Desk editors (`harness.local_desk_editors`).
 *
 * Reuses account eligibility and Supabase last-sign-in lookup from `partner-staff.service.ts`
 * and email masking from `partner-staff-invites.ts`, plus the shared `user_identity:supabase`
 * advisory lock. Never alters `public.users` (role, coins, tickets, or existing rights),
 * never creates partner staff memberships, and never sends an invite email without owner approval.
 *
 * Ownership rule (local-desk-10.md P1 / local-desk-11.md P1):
 * - Counts ALL matching `auth.users` rows for `lower(email)` first (>1 refuses as ambiguous).
 * - Requires the sole matching Supabase account to have a confirmed email (`email_confirmed_at IS NOT NULL`).
 * - Re-checks `auth.users` inside the transaction AFTER taking the `user_identity:supabase` advisory lock.
 *   (Does not take `FOR SHARE` on `auth.users` because PostgreSQL requires `UPDATE` privilege for `FOR SHARE`
 *   and the backend login may not hold `UPDATE` on Supabase-managed `auth.users`.)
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
import type { EditorRights } from './local-editor.js';

type Db = typeof sql;

const SIGN_IN_FIRST_MESSAGE = 'Ask this person to sign in to Quizball once, then try again.';
const EMAIL_NOT_CONFIRMED_MESSAGE = 'This person has not confirmed their email yet.';
const UUID_RE_SQL = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export const localDeskEditorAddBodySchema = z
  .object({ email: z.string().trim().toLowerCase().max(254).email() })
  .strict();
export type LocalDeskEditorAddBody = z.infer<typeof localDeskEditorAddBodySchema>;

export const localDeskEditorParamSchema = z.object({ userId: z.string().uuid() });
export type LocalDeskEditorParam = z.infer<typeof localDeskEditorParamSchema>;

/** Which pages somebody has: all three are said each time, so that nobody gives one without seeing the others. */
export const localDeskEditorRightsBodySchema = z.object({ desk: z.boolean(), goals: z.boolean(), answers: z.boolean() }).strict();

export interface LocalDeskEditorItem {
  userId: string;
  email: string | null;
  name: string | null;
  addedAt: string;
  lastSignInAt: string | null;
  rights: EditorRights;
}

interface EditorRow {
  user_id: string;
  email: string | null;
  nickname: string | null;
  created_at: Date;
  rights: EditorRights;
}

/** Of `e`, as one value. */
const rightsOf = (db: Db) => db`jsonb_build_object('desk', e.desk, 'goals', e.goals, 'answers', e.answers)`;

async function authUsersHasVerifiedEmailColumns(db: Db): Promise<boolean> {
  const [row] = await db<Array<{ cnt: number }>>`
    SELECT count(*)::int AS cnt
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'auth'
       AND c.relname = 'users'
       AND a.attname IN ('email', 'email_confirmed_at')
       AND NOT a.attisdropped`;
  return row?.cnt === 2;
}

async function activeEditorRows(db: Db): Promise<EditorRow[]> {
  const hasAuthEmail = await authUsersHasVerifiedEmailColumns(db);
  if (hasAuthEmail) {
    return db<EditorRow[]>`
      SELECT e.user_id,
             CASE
               WHEN au.email IS NOT NULL AND au.email_confirmed_at IS NOT NULL THEN au.email
               WHEN COALESCE(au.email, u.email) IS NOT NULL THEN COALESCE(au.email, u.email) || ' (not verified)'
               ELSE NULL
             END AS email,
             u.nickname,
             e.created_at,
             ${rightsOf(db)} AS rights
        FROM harness.local_desk_editors e
        JOIN public.users u ON u.id = e.user_id
        LEFT JOIN LATERAL (
          SELECT a.email, a.email_confirmed_at
            FROM public.user_identities i
            JOIN auth.users a
              ON a.id = CASE WHEN i.subject ~* ${UUID_RE_SQL} THEN i.subject::uuid END
           WHERE i.provider = 'supabase'
             AND i.user_id = e.user_id
             AND a.email IS NOT NULL
           ORDER BY (a.email_confirmed_at IS NOT NULL) DESC, a.last_sign_in_at DESC NULLS LAST, a.id ASC
           LIMIT 1
        ) au ON true
       WHERE e.active = true
       ORDER BY e.created_at ASC, e.user_id ASC`;
  }
  return db<EditorRow[]>`
    SELECT e.user_id,
           CASE WHEN u.email IS NOT NULL THEN u.email || ' (not verified)' ELSE NULL END AS email,
           u.nickname,
           e.created_at,
           ${rightsOf(db)} AS rights
      FROM harness.local_desk_editors e
      JOIN public.users u ON u.id = e.user_id
     WHERE e.active = true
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
    rights: r.rights,
  }));
}

interface AuthUserRow {
  id: string;
  email: string;
  email_confirmed_at: Date | null;
}

async function queryAuthUsersByEmail(tx: Db, email: string): Promise<AuthUserRow[]> {
  return tx<AuthUserRow[]>`
    SELECT id::text AS id, email, email_confirmed_at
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

    const committed = await sql.begin(
      'ISOLATION LEVEL READ COMMITTED, READ WRITE',
      async (t) => {
        const tx = t as unknown as Db;

        // 1. Authoritative Supabase lookup: count ALL matches first for ambiguity, then require confirmed email.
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
        if (!initialAuthRows[0]!.email_confirmed_at) {
          throw new ValidationError(EMAIL_NOT_CONFIRMED_MESSAGE);
        }

        const authId = initialAuthRows[0]!.id;

        // 2. Shared advisory lock with first sign-in (`users.repo.ts`) and partner staff (`partner-staff.service.ts`).
        await tx`SELECT pg_advisory_xact_lock(hashtext(${'user_identity:supabase'}), hashtext(${authId}))`;

        // 3. Repeat authoritative auth.users lookup AFTER acquiring the advisory lock (still counting all matches first).
        // Note: PostgreSQL requires UPDATE privilege for SELECT ... FOR SHARE; omitted because the backend login
        // is not guaranteed UPDATE privilege on Supabase-managed auth.users.
        const lockedAuthRows = await queryAuthUsersByEmail(tx, email);
        if (lockedAuthRows.length > 1) {
          throw new ConflictError('More than one sign-in account uses this email; ask engineering to resolve it.');
        }
        if (lockedAuthRows.length === 0 || lockedAuthRows[0]!.id !== authId) {
          throw new ConflictError('This sign-in email changed while adding; please try again.');
        }
        if (!lockedAuthRows[0]!.email_confirmed_at) {
          throw new ValidationError(EMAIL_NOT_CONFIRMED_MESSAGE);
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
          // A current confirmed Supabase account owns this email, but has never signed in to Quizball yet.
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
        const [user] = await tx<Array<CandidateAccountRow & { nickname: string | null }>>`
          SELECT id, email, nickname, role, partner_slug, is_guest, is_ai, is_banned, is_deleted, deleted_at, pending_deletion_at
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
        const [existing] = await tx<Array<{ active: boolean; created_at: Date; rights: EditorRights }>>`
          SELECT e.active, e.created_at, ${rightsOf(tx)} AS rights FROM harness.local_desk_editors e WHERE e.user_id = ${user.id}::uuid FOR UPDATE`;

        if (existing?.active) {
          return {
            userId: user.id,
            nickname: user.nickname,
            createdAt: existing.created_at,
            alreadyActive: true,
            verifiedEmail: verified,
            rights: existing.rights,
          };
        }

        // Who comes back starts like somebody new: with local questions alone.
        const [saved] = await tx<Array<{ created_at: Date }>>`
          INSERT INTO harness.local_desk_editors (user_id, active, note)
          VALUES (${user.id}::uuid, true, '')
          ON CONFLICT (user_id) DO UPDATE SET active = true, desk = true, goals = false, answers = false
          RETURNING created_at`;

        await tx`
          INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, metadata)
          VALUES (
            ${actorUserId}::uuid,
            'local_desk_editor.add',
            'local_desk_editor',
            ${user.id}::uuid,
            ${tx.json({ email: maskEmail(verified), wasActive: existing?.active ?? null, active: true })}
          )`;

        return {
          userId: user.id,
          nickname: user.nickname,
          createdAt: saved?.created_at ?? new Date(),
          alreadyActive: false,
          verifiedEmail: verified,
          rights: { desk: true, goals: false, answers: false },
        };
      },
    );

    // Build response directly from committed transaction data so a parallel switch-off cannot fail a successful add.
    logger.info(
      { actorUserId, targetUserId: committed.userId, email: maskEmail(committed.verifiedEmail), alreadyActive: committed.alreadyActive },
      'Local desk editor add',
    );
    const signIns = await fetchStaffLastSignIns([committed.userId]);
    return {
      editor: {
        userId: committed.userId,
        email: committed.verifiedEmail,
        name: committed.nickname,
        addedAt: committed.createdAt.toISOString(),
        lastSignInAt: signIns.get(committed.userId)?.toISOString() ?? null,
        rights: committed.rights,
      },
      alreadyActive: committed.alreadyActive,
    };
  },

  /** Gives and takes pages. Read fresh on every request, so it holds from that person's next click. */
  async setRights(targetUserId: string, rights: EditorRights, actorUserId: string): Promise<{ userId: string; rights: EditorRights }> {
    await sql.begin('ISOLATION LEVEL READ COMMITTED, READ WRITE', async (t) => {
      const tx = t as unknown as Db;
      const [was] = await tx<Array<{ rights: EditorRights }>>`SELECT ${rightsOf(tx)} AS rights FROM harness.local_desk_editors e WHERE e.user_id = ${targetUserId}::uuid AND e.active FOR UPDATE`;
      if (!was) throw new NotFoundError('This person cannot work here any more. Load the page again.');
      await tx`UPDATE harness.local_desk_editors SET desk = ${rights.desk}, goals = ${rights.goals}, answers = ${rights.answers} WHERE user_id = ${targetUserId}::uuid`;
      await tx`
        INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, metadata)
        VALUES (${actorUserId}::uuid, 'local_desk_editor.rights', 'local_desk_editor', ${targetUserId}::uuid, ${tx.json({ was: { ...was.rights }, now: { ...rights } })})`;
    });
    logger.info({ actorUserId, targetUserId, rights }, 'Local desk editor rights');
    return { userId: targetUserId, rights };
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
