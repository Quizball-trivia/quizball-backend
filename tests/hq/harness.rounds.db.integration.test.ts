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

  it('a round that began earlier and ends later changes nothing', async () => {
    const name = 'rounds.test', WHAT = 'Invented rounds not taken';
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
    const wait = () => new Promise((ok) => setTimeout(ok, 5));
    const fails = async () => { throw new Error('invented'); };
    const two = async (older: () => Promise<unknown>, newer: () => Promise<unknown>) => {
      await wait();
      const first = new Round(name);
      await wait();
      const second = new Round(name);
      await first.run(WHAT, older); await second.run(WHAT, newer);
      first.whole = second.whole = true;
      await second.over();
      const between = await roundState(db.sql as never, name);
      await first.over();
      expect(await roundState(db.sql as never, name)).toEqual(between);
      return [...between!.broken.keys()];
    };
    // The newer one is good again: the old failure does not come back. And the other way round.
    expect(await two(fails, async () => 1)).toEqual([]);
    expect(await two(async () => 1, fails)).toEqual([WHAT]);
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
  });

  it('a later round that gave way at a step does not swallow the failure of the earlier one that did it', async () => {
    const name = 'rounds.test', WHAT = 'Invented rounds not taken';
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
    const wait = () => new Promise((ok) => setTimeout(ok, 5));
    const first = new Round(name);
    let fail = () => undefined as void;
    let holds = () => undefined as void;
    const held = new Promise<void>((ok) => { holds = ok; });
    const owner = first.run(WHAT, () => alone('invented', () => new Promise((_, no) => { fail = () => no(new Error('invented')); holds(); })));
    await held; await wait();
    const second = new Round(name);
    await second.run(WHAT, () => alone('invented', async () => 1));
    second.whole = true;
    await second.over();
    const between = await roundState(db.sql as never, name);
    expect(between!.broken.size).toBe(0);
    fail(); await owner;
    first.whole = true;
    await first.over();
    const state = await roundState(db.sql as never, name);
    expect([...state!.broken.keys()]).toEqual([WHAT]);
    // The later round still says when a round last came to its end.
    expect(state!.at).toEqual(between!.at);
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
  });

  it('only a server that finished a step ends its failure, not one that found another server at it', async () => {
    const name = 'rounds.test', WHAT = 'Invented rounds not taken';
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.rounds.test'`;
    const go = async (work: () => Promise<unknown>, whole = true, what = WHAT) => { await new Promise((ok) => setTimeout(ok, 3)); const r = new Round(name); await r.run(what, work); r.whole = whole; await r.over(); return roundState(db.sql as never, name); };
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
