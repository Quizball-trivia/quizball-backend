/**
 * Grants or revokes the scoped Local Desk editor right (`harness.local_desk_editors`) by user email.
 * Never modifies `public.users.role` or `hq.members`.
 *
 * Dry run by default (`BEGIN READ ONLY` + `SET LOCAL` timeouts). Writes ONLY with `--write`.
 * Enforces port 5432 session pooler, exact Supabase project ref, and zero `PGOPTIONS`.
 *
 *   DATABASE_URL="<5432-url>" npx tsx scripts/local-desk-editor.ts \
 *     --target local|staging|production --email user@example.com --grant|--revoke [--note "Tato"] [--write]
 */
import 'dotenv/config';
import postgres from 'postgres';
import { assertLoadTarget } from './local-desk-load.lib.js';

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

interface UserLookupRow {
  id: string;
  email: string;
  nickname: string | null;
  role: string;
}

interface EditorRow {
  user_id: string;
  active: boolean;
  note: string;
  created_at: Date;
}

async function main(): Promise<void> {
  const wantedTarget = argValue('target');
  const email = argValue('email')?.trim();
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

  const target = assertLoadTarget(process.env.DATABASE_URL, wantedTarget);

  const sql = postgres(process.env.DATABASE_URL!, {
    max: 1,
    prepare: false,
    connect_timeout: 15,
    onnotice: () => undefined,
    ssl: target.kind === 'local' ? false : 'require',
  });

  try {
    let summary: Record<string, unknown> | undefined;

    await sql.begin(write ? 'READ WRITE' : 'READ ONLY', async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '15s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '15s'`;

      const users = await tx<UserLookupRow[]>`
        SELECT id, email, nickname, role
          FROM public.users
         WHERE lower(email) = lower(${email})
      `;
      if (users.length === 0) {
        throw new Error(`No user found in public.users for email ${email}`);
      }
      if (users.length > 1) {
        throw new Error(`Refusing ambiguous email ${email}: matched ${users.length} users`);
      }
      const user = users[0]!;

      const [existing] = await tx<EditorRow[]>`
        SELECT user_id, active, note, created_at
          FROM harness.local_desk_editors
         WHERE user_id = ${user.id}::uuid
      `;

      const action = grant ? 'grant' : 'revoke';
      const currentActive = existing ? existing.active : null;
      let changed = false;

      if (write) {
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
      }

      const [after] = await tx<EditorRow[]>`
        SELECT user_id, active, note, created_at
          FROM harness.local_desk_editors
         WHERE user_id = ${user.id}::uuid
      `;

      summary = {
        target: target.label,
        mode: write ? 'WRITE' : 'DRY RUN',
        action,
        user: {
          id: user.id,
          email: user.email,
          name: user.nickname ?? '(no nickname)',
          role: user.role,
        },
        before: existing ? { active: existing.active, note: existing.note } : null,
        after: write ? (after ? { active: after.active, note: after.note } : null) : undefined,
        plannedActive: grant ? true : false,
        changed: write ? changed : undefined,
      };
    });

    console.log(summary);
    if (!write) console.log('Dry run: add --write to apply this single-row change in harness.local_desk_editors.');
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
