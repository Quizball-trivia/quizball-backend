import { sql } from '../../db/index.js';

// Signature and issuer are verified before reading the session. A revoked session
// must not be accepted just because its JWT has not expired yet.
export async function sessionActive(subject: string, session: unknown) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof session !== 'string' || !uuid.test(session) || !uuid.test(subject)) return false;
  const [row] = await sql`
    SELECT 1 FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id
    WHERE s.id = ${session}::uuid AND s.user_id = ${subject}::uuid
      AND (s.not_after IS NULL OR s.not_after > now())
      AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until <= now())
  `;
  return Boolean(row);
}
