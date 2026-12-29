/**
 * Leaving a favourite club, against the real UPDATE. Skipped without the local test database:
 *   npx vitest run tests/users/favorite-club-clear.integration.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import '../setup.js';

let sql: typeof import('../../src/db/index.js').sql;
let usersRepo: typeof import('../../src/modules/users/users.repo.js').usersRepo;
let dbAvailable = false;
let id = '';

beforeAll(async () => {
  try {
    ({ sql } = await import('../../src/db/index.js'));
    await sql`SELECT 1 FROM users LIMIT 1`;
    dbAvailable = true;
  } catch {
    console.warn('No database: favourite club tests skipped');
    return;
  }
  ({ usersRepo } = await import('../../src/modules/users/users.repo.js'));
});

beforeEach(async (context) => {
  if (!dbAvailable) return context.skip();
  if (id) await sql`DELETE FROM users WHERE id = ${id}`;
  [{ id }] = await sql<{ id: string }[]>`INSERT INTO users (nickname) VALUES (${`fan_club_clear_${Date.now()}`}) RETURNING id`;
});

afterAll(async () => {
  if (!dbAvailable) return;
  if (id) await sql`DELETE FROM users WHERE id = ${id}`;
  await sql.end();
});

const pick = (club: string | null) => usersRepo.update(id, { favoriteClub: club, enforceAffiliationLock: true });
const changedAt = async () => {
  const [row] = await sql<{ at: number | null }[]>`SELECT extract(epoch FROM club_changed_at)::float8 AS at FROM users WHERE id = ${id}`;
  return row.at;
};

describe('leaving a favourite club', () => {
  it('clears it, and the club picked next is the one switch of the 30 days', async () => {
    expect((await pick('Northwick Rovers'))?.favorite_club).toBe('Northwick Rovers');
    expect(await changedAt()).toBeNull();

    const left = await pick(null);
    expect(left).not.toBeNull();
    expect(left!.favorite_club).toBeNull();
    expect(await changedAt()).toBe(0);

    expect((await pick('Zorvik United'))?.favorite_club).toBe('Zorvik United');
    const switched = await changedAt();
    expect(switched).toBeGreaterThan(Date.now() / 1000 - 60);

    // Inside the lock: leaving works and keeps the date, a third club does not.
    expect((await pick(null))?.favorite_club).toBeNull();
    expect(await changedAt()).toBe(switched);
    expect(await pick('Maren City')).toBeNull();
  });

  it('means nothing for a player without a club: the first one is still free', async () => {
    expect((await pick(null))?.favorite_club).toBeNull();
    expect(await changedAt()).toBeNull();
    await pick('Northwick Rovers');
    expect(await changedAt()).toBeNull();
    expect((await pick('Zorvik United'))?.favorite_club).toBe('Zorvik United');
  });

  it('leaves the club alone when the request does not mention it', async () => {
    await pick('Northwick Rovers');
    expect((await usersRepo.update(id, { country: 'GE', enforceAffiliationLock: true }))?.favorite_club).toBe('Northwick Rovers');
  });
});
