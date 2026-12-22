/**
 * Integration tests: a letter (an announcement shown as a pop-up to its one
 * player) stays until that player closes it.
 *
 * Needs the local test database; skips itself without one.
 *   npx vitest run tests/notifications/notifications.repo.integration.test.ts
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '../setup.js';

let sql: typeof import('../../src/db/index.js').sql;
let notificationsRepo: typeof import('../../src/modules/notifications/notifications.repo.js').notificationsRepo;
let dbAvailable = false;
const userIds: string[] = [];

const LETTER = { display: 'letter' };

async function newUser(): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO users (nickname, onboarding_complete)
    VALUES (${`letter-test-${Date.now()}-${userIds.length}`}, true)
    RETURNING id
  `;
  userIds.push(row.id);
  return row.id;
}

async function addRow(
  db: typeof sql,
  userId: string,
  opts: { letter?: boolean; ageDays?: number; readDaysAgo?: number; title?: string } = {}
): Promise<string> {
  const [row] = await db<{ id: string }[]>`
    INSERT INTO notifications (user_id, type, title, data, created_at, read_at)
    VALUES (
      ${userId},
      'announcement',
      ${db.json({ en: opts.title ?? 'row' })},
      ${db.json(opts.letter ? LETTER : {})},
      NOW() - make_interval(secs => ${(opts.ageDays ?? 0) * 86_400}),
      ${opts.readDaysAgo === undefined ? null : db`NOW() - make_interval(secs => ${opts.readDaysAgo * 86_400})`}
    )
    RETURNING id
  `;
  return row.id;
}

beforeAll(async () => {
  try {
    sql = (await import('../../src/db/index.js')).sql;
    await sql`SELECT 1 FROM notifications LIMIT 1`;
    notificationsRepo = (await import('../../src/modules/notifications/notifications.repo.js')).notificationsRepo;
    dbAvailable = true;
  } catch {
    console.warn('\n⚠️  Skipping notifications repo integration tests: Database not available.\n');
  }
});

afterAll(async () => {
  if (!dbAvailable || userIds.length === 0) return;
  await sql`DELETE FROM users WHERE id = ANY(${userIds}::uuid[])`;
});

describe('letters stay until their player closes them', () => {
  it('serves an unread letter first, however many newer rows there are, and once only', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true, ageDays: 30 });
    for (let i = 0; i < 25; i += 1) await addRow(sql, userId, { ageDays: i / 100 });
    // One row older than the letter, so the letter's date falls inside a later page.
    await addRow(sql, userId, { ageDays: 40 });

    const first = await notificationsRepo.listForUser(userId, { limit: 20 });
    expect(first).toHaveLength(20);
    expect(first[0].id).toBe(letterId);

    const last = first[first.length - 1];
    const second = await notificationsRepo.listForUser(userId, {
      limit: 20,
      before: new Date(last.created_at).toISOString(),
      beforeId: last.id,
    });
    expect(second.map((row) => row.id)).not.toContain(letterId);
    // 27 rows in all: the letter and 19 others came first, 7 are left.
    expect(second).toHaveLength(7);
  });

  it('keeps a read letter in date order like any other row', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true, ageDays: 2 });
    const newerId = await addRow(sql, userId, {});

    expect(await notificationsRepo.markRead(userId, letterId)).toBe(true);
    const rows = await notificationsRepo.listForUser(userId, { limit: 20 });
    expect(rows.map((row) => row.id)).toEqual([newerId, letterId]);
    expect(rows[1].read_at).not.toBeNull();
  });

  it('"mark all read" and the unread badge leave a letter alone', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true });
    await addRow(sql, userId, {});
    await addRow(sql, userId, {});

    expect(await notificationsRepo.unreadCount(userId)).toBe(2);
    expect(await notificationsRepo.markAllRead(userId)).toBe(2);
    expect(await notificationsRepo.unreadCount(userId)).toBe(0);

    const [letter] = await sql<{ read_at: string | null }[]>`SELECT read_at FROM notifications WHERE id = ${letterId}`;
    expect(letter.read_at).toBeNull();
  });

  it('the retention job keeps a letter while unread and for 3 days after it was read', async ({ skip }) => {
    if (!dbAvailable) skip();
    const migration = readFileSync(
      new URL('../../supabase/migrations/20261222160000_notifications_keep_unread_letters.sql', import.meta.url),
      'utf8'
    );
    const job = migration.match(/\$\$\s*(DELETE FROM public\.notifications[\s\S]*?)\$\$/)?.[1];
    expect(job).toBeTruthy();

    const userId = await newUser();
    const rollback = new Error('rollback');
    let left: string[] = [];
    // The job's statement is not scoped to one player: run it, look, undo.
    await sql
      .begin(async (tx) => {
        await addRow(tx, userId, { title: 'old row', ageDays: 10 });
        await addRow(tx, userId, { title: 'recent row', ageDays: 1 });
        await addRow(tx, userId, { title: 'old unread letter', letter: true, ageDays: 60 });
        await addRow(tx, userId, { title: 'old letter read yesterday', letter: true, ageDays: 60, readDaysAgo: 1 });
        await addRow(tx, userId, { title: 'old letter read last week', letter: true, ageDays: 60, readDaysAgo: 7 });
        await tx.unsafe(job as string);
        const rows = await tx<{ title: { en: string } }[]>`
          SELECT title FROM notifications WHERE user_id = ${userId} ORDER BY title->>'en'
        `;
        left = rows.map((row) => row.title.en);
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });

    expect(left).toEqual(['old letter read yesterday', 'old unread letter', 'recent row']);
  });
});
