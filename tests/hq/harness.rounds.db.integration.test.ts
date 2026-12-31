import postgres from 'postgres';
import { afterAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with every migration applied: ROUNDS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_rounds */
const url = process.env.ROUNDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never) }));
if (url) db.sql = postgres(url, { max: 4, onnotice: () => undefined });
const { Round, roundState } = await import('../../src/modules/harness/harness.rounds.js');
const { alone } = await import('../../src/modules/harness/harness.past-days.js');

describe.skipIf(!url)('the rounds of the servers, on real Postgres', () => {
  afterAll(() => db.sql.end());

  it('only a server that finished a step ends its failure, not one that found another server at it', async () => {
    const name = 'rounds.test', WHAT = 'Invented rounds not taken';
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
    const go = async (work: () => Promise<unknown>, whole = true, what = WHAT) => { const r = new Round(name); await r.run(what, work); r.whole = whole; await r.over(); return roundState(db.sql as never, name); };
    const take = () => alone('invented', async () => 1);
    const first = await go(async () => { throw new Error('invented'); });
    expect([...first!.broken.keys()]).toEqual([WHAT]);
    const since = first!.broken.get(WHAT)!;
    await new Promise((r) => setTimeout(r, 5));
    // It fails again: still since the first time.
    expect((await go(async () => { throw new Error('invented'); }))!.broken.get(WHAT)).toEqual(since);
    // Another server holds the lock of this work: nothing was finished.
    await db.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_past_days:invented'))`;
      const state = await go(take);
      expect(state!.broken.get(WHAT)).toEqual(since);
      expect(state!.at.getTime()).toBeGreaterThan(first!.at.getTime());
    });
    // Nor by a round that never came to it, because HQ was paused.
    expect((await go(async () => 1, false, 'Another step'))!.broken.get(WHAT)).toEqual(since);
    expect((await go(take))!.broken.size).toBe(0);
    // A step that nobody runs any more is forgotten.
    await go(async () => { throw new Error('invented'); });
    expect((await go(async () => 1, true, 'Another step'))!.broken.size).toBe(0);
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
  });
});
