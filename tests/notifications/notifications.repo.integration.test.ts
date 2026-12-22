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
  /** Walk the feed the way a paging client would: the last row of each page is the next cursor. */
  async function walk(userId: string, limit: number, between?: (page: number) => Promise<void>): Promise<string[]> {
    const seen: string[] = [];
    let cursor: { before: string; beforeId: string } | undefined;
    for (let page = 0; page < 100; page += 1) {
      const rows = await notificationsRepo.listForUser(userId, { limit, ...cursor });
      if (rows.length === 0) return seen;
      seen.push(...rows.map((row) => row.id));
      const last = rows[rows.length - 1];
      cursor = { before: new Date(last.created_at).toISOString(), beforeId: last.id };
      await between?.(page);
    }
    throw new Error('the feed never ended');
  }

  it('serves a letter first, however many newer rows there are', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true, ageDays: 30 });
    for (let i = 0; i < 25; i += 1) await addRow(sql, userId, { ageDays: i / 100 });
    // One row older than the letter, so the letter's date falls inside a later page.
    const oldestId = await addRow(sql, userId, { ageDays: 40 });

    // The letter is extra to the 20 newest ordinary rows.
    const first = await notificationsRepo.listForUser(userId, { limit: 20 });
    expect(first).toHaveLength(21);
    expect(first[0].id).toBe(letterId);

    // 27 rows in all, each served once, the oldest ordinary row last.
    const all = await walk(userId, 20);
    expect(all).toHaveLength(27);
    expect(new Set(all).size).toBe(27);
    expect(all[all.length - 1]).toBe(oldestId);
  });

  it('serves every letter on the first page and pages the rest, down to one row a page', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const olderLetter = await addRow(sql, userId, { letter: true, ageDays: 30 });
    const newerLetter = await addRow(sql, userId, { letter: true, ageDays: 20 });
    const olderRow = await addRow(sql, userId, { ageDays: 2 });
    const newerRow = await addRow(sql, userId, { ageDays: 1 });

    expect(await walk(userId, 1)).toEqual([newerLetter, olderLetter, newerRow, olderRow]);
    expect(await walk(userId, 2)).toEqual([newerLetter, olderLetter, newerRow, olderRow]);
    expect(await walk(userId, 3)).toEqual([newerLetter, olderLetter, newerRow, olderRow]);

    const first = await notificationsRepo.listForUser(userId, { limit: 1 });
    expect(first.map((row) => row.id)).toEqual([newerLetter, olderLetter, newerRow]);
  });

  it('keeps paging when the cursor row has been deleted', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true, ageDays: 30 });
    const newerRow = await addRow(sql, userId, { ageDays: 1 });
    const olderRow = await addRow(sql, userId, { ageDays: 2 });

    const first = await notificationsRepo.listForUser(userId, { limit: 1 });
    expect(first.map((row) => row.id)).toEqual([letterId, newerRow]);
    const cursor = { before: new Date(first[1].created_at).toISOString(), beforeId: newerRow };
    await sql`DELETE FROM notifications WHERE id = ${newerRow}`;

    const second = await notificationsRepo.listForUser(userId, { limit: 1, ...cursor });
    expect(second.map((row) => row.id)).toEqual([olderRow]);
  });

  it('does not serve a letter twice when it is closed between two pages', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true, ageDays: 30 });
    for (let i = 0; i < 5; i += 1) await addRow(sql, userId, { ageDays: i });
    await addRow(sql, userId, { ageDays: 40 });

    const all = await walk(userId, 3, async (page) => {
      if (page === 0) expect(await notificationsRepo.markRead(userId, letterId)).toBe(true);
    });
    expect(all).toHaveLength(7);
    expect(all.filter((id) => id === letterId)).toHaveLength(1);
  });

  it('keeps a read letter at the top, where the bell can reopen it', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    const letterId = await addRow(sql, userId, { letter: true, ageDays: 2 });
    const newerId = await addRow(sql, userId, {});

    expect(await notificationsRepo.markRead(userId, letterId)).toBe(true);
    const rows = await notificationsRepo.listForUser(userId, { limit: 20 });
    expect(rows.map((row) => row.id)).toEqual([letterId, newerId]);
    expect(rows[0].read_at).not.toBeNull();
  });

  it('pages ordinary rows from a timestamp-only cursor', async ({ skip }) => {
    if (!dbAvailable) skip();
    const userId = await newUser();
    await addRow(sql, userId, { letter: true, ageDays: 30 });
    const newerRow = await addRow(sql, userId, { ageDays: 1 });
    const olderRow = await addRow(sql, userId, { ageDays: 2 });

    const [cursorRow] = await sql<{ created_at: Date }[]>`SELECT created_at FROM notifications WHERE id = ${newerRow}`;
    const rows = await notificationsRepo.listForUser(userId, { limit: 20, before: cursorRow.created_at.toISOString() });
    expect(rows.map((row) => row.id)).toEqual([olderRow]);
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
