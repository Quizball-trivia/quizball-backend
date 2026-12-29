/**
 * Grants or revokes the scoped Local Desk editor right (`harness.local_desk_editors`) by email + verified user ID.
 * Never modifies `public.users.role` or `hq.members`.
 *
 * Safety rules (local-desk-6.md):
 * - Dry run uses exact `BEGIN READ ONLY; SET LOCAL statement_timeout = '5s'; ...; ROLLBACK;` (even on success).
 * - Dry run prints id, name, email, role, createdAt, lastSignInAt, and sign-in identities (provider + count; NEVER subject).
 * - If >1 accounts could be meant (in public.users or public.user_identities), refuses and lists all of them.
 * - `--write` REQUIRES `--user-id <uuid>` matching the exact account id AND verifies the sign-in identity
 *   mapping in `public.user_identities` points to that exact `user_id` before writing 1 row in `harness.local_desk_editors`.
 *
 *   DATABASE_URL="<5432-url>" npx tsx scripts/local-desk-editor.ts \
 *     --target local|staging|production --email user@example.com --grant|--revoke \
 *     [--user-id <uuid> --write] [--note "Tato"]
 */
import 'dotenv/config';
import postgres from 'postgres';
import { assertLoadTarget } from './local-desk-load.lib.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class DryRunRollback extends Error {
  constructor() {
    super('DRY_RUN_ROLLBACK');
  }
}

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

interface CandidateUserRow {
  id: string;
  email: string | null;
  nickname: string | null;
  role: string;
  created_at: Date;
}

interface IdentityCountRow {
  user_id: string;
  provider: string;
  count: number;
}

interface EditorRow {
  user_id: string;
  active: boolean;
  note: string;
  created_at: Date;
}

async function inspectCandidates(tx: postgres.Sql, email: string) {
  // Find every account reachable by this email in public.users OR public.user_identities.
  const idRows = await tx<Array<{ id: string }>>`
    SELECT id FROM public.users WHERE lower(email) = lower(${email})
    UNION
    SELECT user_id AS id FROM public.user_identities WHERE lower(email) = lower(${email})
  `;
  const ids = idRows.map((r) => r.id);
  if (ids.length === 0) return { candidates: [] };

  const [users, identityCounts, hasAuthUsersRow] = await Promise.all([
    tx<CandidateUserRow[]>`
      SELECT id, email, nickname, role, created_at
        FROM public.users
       WHERE id = ANY(${tx.array(ids)}::uuid[])
       ORDER BY created_at ASC
    `,
    tx<IdentityCountRow[]>`
      SELECT user_id, provider, count(*)::int AS count
        FROM public.user_identities
       WHERE user_id = ANY(${tx.array(ids)}::uuid[])
       GROUP BY user_id, provider
       ORDER BY user_id, provider
    `,
    tx<Array<{ present: boolean }>>`SELECT (to_regclass('auth.users') IS NOT NULL) AS present`,
  ]);

  // Read last_sign_in_at from Supabase auth.users when available (never prints subject/token).
  // Wrapped in a SAVEPOINT so a permission error on auth.users never aborts the outer transaction.
  const lastSignInByUser = new Map<string, string | null>();
  if (hasAuthUsersRow[0]?.present) {
    try {
      const signInRows = await tx.savepoint(async (sp) => {
        const s = sp as unknown as postgres.Sql;
        return s<Array<{ user_id: string; last_sign_in_at: Date | null }>>`
          SELECT ui.user_id, max(au.last_sign_in_at) AS last_sign_in_at
            FROM public.user_identities ui
            JOIN auth.users au ON au.id::text = ui.subject
           WHERE ui.user_id = ANY(${s.array(ids)}::uuid[])
           GROUP BY ui.user_id
        `;
      });
      for (const r of signInRows) {
        lastSignInByUser.set(r.user_id, r.last_sign_in_at ? r.last_sign_in_at.toISOString() : null);
      }
    } catch {
      // auth.users not readable by this role — stay null
    }
  }

  const candidates = users.map((u) => ({
    id: u.id,
    name: u.nickname ?? '(no nickname)',
    email: u.email,
    role: u.role,
    createdAt: u.created_at.toISOString(),
    lastSignInAt: lastSignInByUser.get(u.id) ?? null,
    identities: identityCounts
      .filter((ic) => ic.user_id === u.id)
      .map((ic) => ({ provider: ic.provider, count: ic.count })),
  }));

  return { candidates };
}

async function main(): Promise<void> {
  const wantedTarget = argValue('target');
  const email = argValue('email')?.trim();
  const expectedUserId = argValue('user-id')?.trim();
  const note = (argValue('note') ?? '').trim().slice(0, 300);
  const grant = hasFlag('grant');
  const revoke = hasFlag('revoke');
  const write = hasFlag('write');

  if (!email || !email.includes('@')) {
    throw new Error('--email <email> is required');
  }
  if (grant === revoke) {
    throw new Error('Pass exactly one of --grant or --revoke');
  }
  if (write) {
    if (!expectedUserId || !UUID_RE.test(expectedUserId)) {
      throw new Error('--write requires --user-id <uuid> matching the exact user id shown by the dry run');
    }
  } else if (expectedUserId && !UUID_RE.test(expectedUserId)) {
    throw new Error(`--user-id must be a valid UUID, got "${expectedUserId}"`);
  }

  const target = assertLoadTarget(process.env.DATABASE_URL, wantedTarget);

  const sql = postgres(process.env.DATABASE_URL!, {
    max: 1,
    prepare: false,
    connect_timeout: 15,
    onnotice: () => undefined,
    ssl: target.kind === 'local' ? false : 'require',
  });

  try {
    const runTx = async (tx: postgres.Sql) => {
      if (write) {
        await tx`SET LOCAL lock_timeout = '5s'`;
        await tx`SET LOCAL statement_timeout = '15s'`;
        await tx`SET LOCAL idle_in_transaction_session_timeout = '15s'`;
      } else {
        await tx`SET LOCAL statement_timeout = '5s'`;
        await tx`SET LOCAL lock_timeout = '2s'`;
        await tx`SET LOCAL idle_in_transaction_session_timeout = '10s'`;
      }

      const { candidates } = await inspectCandidates(tx, email);
      if (candidates.length === 0) {
        throw new Error(`No account found for email ${email}`);
      }
      if (candidates.length > 1) {
        console.error('Ambiguous email — multiple accounts match:', JSON.stringify(candidates, null, 2));
        throw new Error(`Refusing ambiguous email ${email}: ${candidates.length} accounts match (listed above)`);
      }

      const user = candidates[0]!;
      const totalIdentities = user.identities.reduce((sum, i) => sum + i.count, 0);

      // Verify any user_identities row carrying this email points ONLY to this user.id.
      const emailIdentityOwners = await tx<Array<{ user_id: string }>>`
        SELECT DISTINCT user_id FROM public.user_identities WHERE lower(email) = lower(${email})
      `;
      const foreignIdentity = emailIdentityOwners.find((r) => r.user_id !== user.id);

      const [existing] = await tx<EditorRow[]>`
        SELECT user_id, active, note, created_at
          FROM harness.local_desk_editors
         WHERE user_id = ${user.id}::uuid
      `;

      const action = grant ? 'grant' : 'revoke';

      if (write) {
        if (expectedUserId!.toLowerCase() !== user.id.toLowerCase()) {
          throw new Error(
            `Refusing write: --user-id ${expectedUserId} does not match resolved user ${user.id} for ${email}`,
          );
        }
        if (totalIdentities === 0) {
          throw new Error(
            `Refusing write: user ${user.id} (${email}) has no sign-in identity in public.user_identities pointing to it`,
          );
        }
        if (foreignIdentity) {
          throw new Error(
            `Refusing write: sign-in identity for ${email} points to different user ${foreignIdentity.user_id}`,
          );
        }

        const currentActive = existing ? existing.active : null;
        let changed = false;
        if (grant) {
          await tx`
            INSERT INTO harness.local_desk_editors (user_id, active, note)
            VALUES (${user.id}::uuid, true, ${note})
            ON CONFLICT (user_id) DO UPDATE
              SET active = true,
                  note = CASE WHEN ${note} <> '' THEN EXCLUDED.note ELSE harness.local_desk_editors.note END
          `;
          changed = currentActive !== true || (note !== '' && existing?.note !== note);
        } else if (existing && existing.active) {
          await tx`
            UPDATE harness.local_desk_editors
               SET active = false
             WHERE user_id = ${user.id}::uuid
          `;
          changed = true;
        }

        const [after] = await tx<EditorRow[]>`
          SELECT user_id, active, note, created_at
            FROM harness.local_desk_editors
           WHERE user_id = ${user.id}::uuid
        `;

        return {
          target: target.label,
          mode: 'WRITE',
          action,
          user,
          before: existing ? { active: existing.active, note: existing.note } : null,
          after: after ? { active: after.active, note: after.note } : null,
          changed,
        };
      }

      return {
        target: target.label,
        mode: 'DRY RUN (ROLLBACK)',
        action,
        user,
        before: existing ? { active: existing.active, note: existing.note } : null,
        plannedActive: grant,
        identityVerified: totalIdentities > 0 && !foreignIdentity,
      };
    };

    let summary: Record<string, unknown> | undefined;
    if (write) {
      summary = await sql.begin('READ WRITE', (t) => runTx(t as unknown as postgres.Sql));
    } else {
      try {
        await sql.begin('READ ONLY', async (t) => {
          summary = await runTx(t as unknown as postgres.Sql);
          throw new DryRunRollback();
        });
      } catch (err) {
        if (!(err instanceof DryRunRollback)) throw err;
      }
    }

    console.log(JSON.stringify(summary, null, 2));
    if (!write && summary && typeof summary.user === 'object' && summary.user !== null) {
      const uid = (summary.user as { id: string }).id;
      console.log(
        `Dry run: add --user-id ${uid} --write to apply this single-row change in harness.local_desk_editors.`,
      );
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
