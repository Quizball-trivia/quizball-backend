import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with every migration applied: WISHES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_wishes */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.WISHES_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 2, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.WISHES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { noteWeak, readNotedWeak } = await import('../../src/modules/harness/harness.days.weak.js');

describe.skipIf(!url)('weak days as they are noted', () => {
  const tables = { tenable: 'tenable_days', 'grid-daily': 'grid_daily_days' };
  beforeEach(async () => { for (const t of ['harness.weak_days', 'tenable_days', 'grid_daily_days']) await db.sql.unsafe(`DELETE FROM ${t}`); });
  afterAll(async () => db.sql.end());
  const store = (day: string, number: number, version: number) => db.sql`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day}, ${number}, ${version}, '{}')`;

  const note = (game: string, day: string, version: number) => db.sql.begin((tx) => noteWeak(tx as never, game, day, version, 'moon'));

  it('counts a day only with the very version that was noted on it, and no board that is only reserved', async () => {
    await store('2099-02-03', 1, 7); await store('2099-02-04', 2, 7);
    await note('tenable', '2099-02-03', 7);
    // Made again since.
    await note('tenable', '2099-02-04', 6);
    await db.sql`INSERT INTO grid_daily_days (day, number, content_version, board) VALUES ('2099-02-03', 1, 5, ${db.sql.json({ boardId: 'x', reserved: 't' })})`;
    await note('grid-daily', '2099-02-03', 5);
    expect(await readNotedWeak(db.sql as never, '2099-02-01', tables)).toEqual([{ game: 'tenable', day: '2099-02-03' }]);
  });

  it('never takes the stored day with it when the note fails', async () => {
    await db.sql.begin(async (tx) => {
      await tx`INSERT INTO tenable_days (day, number, content_version, list) VALUES ('2099-02-05', 3, 1, '{}')`;
      // No such date: the note cannot be written.
      await noteWeak(tx as never, 'tenable', 'no day', 1, 'moon');
    });
    expect(await db.sql`SELECT 1 FROM tenable_days WHERE day = '2099-02-05'`).toHaveLength(1);
  });
});
