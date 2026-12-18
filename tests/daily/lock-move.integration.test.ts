import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/** Opt-in, a local database: WORDGAMES_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name> */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.WORDGAMES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { createDailyRunsRepo } = await import('../../src/modules/daily/daily.repo.js');

describe.skipIf(!url)('daily move locking (real Postgres)', () => {
  const repo = createDailyRunsRepo({ runs: 'daily_move_test_runs', days: 'daily_move_test_days', payload: 'unused', stat: 'lives' });
  const id = 'ef9019de-adde-4e27-8743-dce80f541cc0';
  const move = () => repo.withTx((tx) => repo.lockMove(tx, id));
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 3, onnotice: () => undefined });
    await db.sql.unsafe(`
      DROP TABLE IF EXISTS daily_move_test_days, daily_move_test_runs;
      CREATE TABLE daily_move_test_days (day date PRIMARY KEY, content_version bigint);
      CREATE TABLE daily_move_test_runs (id uuid PRIMARY KEY, day date, user_id uuid, guest_id uuid, ranked boolean,
        state jsonb, state_version integer, content_version bigint, done boolean, score integer, lives integer,
        created_at timestamptz, completed_at timestamptz, closes_at timestamptz);
    `);
  });
  afterAll(async () => {
    await db.sql.unsafe('DROP TABLE IF EXISTS daily_move_test_days, daily_move_test_runs');
    await db.sql.end();
  });

  beforeEach(async () => {
    await db.sql`TRUNCATE daily_move_test_days, daily_move_test_runs`;
    await db.sql`INSERT INTO daily_move_test_runs (id, day, content_version) VALUES (${id}, '2026-12-16', 17)`;
    await db.sql`INSERT INTO daily_move_test_days VALUES ('2026-12-16', 18)`;
  });

  it('distinguishes missing run, missing day and changed day', async () => {
    expect(await move()).toMatchObject({ dayVersion: 18, row: { content_version: 17 } });
    await db.sql`DELETE FROM daily_move_test_days`;
    expect(await move()).toMatchObject({ dayVersion: null, row: { day: '2026-12-16', content_version: 17 } });
    await db.sql`DELETE FROM daily_move_test_runs`;
    expect(await move()).toBeNull();
  });

  // Wait for the competing query to actually block, rather than assuming a fixed sleep is enough.
  async function waitForBlock(tx: postgres.TransactionSql) {
    await vi.waitFor(async () => {
      const [row] = await tx`SELECT EXISTS (SELECT FROM pg_locks
        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
      expect(row.blocked).toBe(true);
    }, { interval: 10, timeout: 2000 });
  }

  it('waits for the correction before taking the run, then sees its committed version', async () => {
    let pending!: ReturnType<typeof move>;
    await db.sql.begin(async (tx) => {
      await tx`UPDATE daily_move_test_days SET content_version = 19`;
      pending = move();
      await waitForBlock(tx);
      await tx`SELECT id FROM daily_move_test_runs FOR UPDATE NOWAIT`;
    });
    expect(await pending).toMatchObject({ dayVersion: 19 });
  });

  it('sees the preceding answer and samples time only after that answer releases the run', async () => {
    let pending!: ReturnType<typeof move>;
    const beforeRelease = await db.sql.begin(async (tx) => {
      await tx`UPDATE daily_move_test_runs SET state_version = 5, closes_at = clock_timestamp()`;
      pending = move();
      await waitForBlock(tx);
      return repo.clock(tx);
    });
    const result = await pending;
    expect(result?.row).toMatchObject({ state_version: 5, closed: true });
    expect(result!.at).toBeGreaterThanOrEqual(beforeRelease);
  });
});
