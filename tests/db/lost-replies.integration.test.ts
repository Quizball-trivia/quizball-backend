import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { lossyPooler, type LossyPooler } from './lossy-pooler.js';

// Production 2026-12-23: a daily game's read never got its answer. The database had long finished it, the server
// waited until its next restart. These run the app's own pool behind a pooler that loses replies the same way.

const url = process.env.MIGRATION_TEST_DATABASE_URL ?? process.env.PG_DRIVER_TEST_DATABASE_URL;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) {
  throw new Error('postgres.js driver tests require a local database');
}

const REPLY_TIMEOUT_MS = 1_000;
const HUNG_MS = 6_000;
type Db = typeof import('../../src/db/index.js');

const outcome = <T>(work: PromiseLike<T>, ms = HUNG_MS): Promise<T | string> => {
  let timer: NodeJS.Timeout;
  return Promise.race([
    Promise.resolve(work).catch((error: { code?: string }) => `failed: ${error.code}`),
    new Promise<string>((resolve) => { timer = setTimeout(() => resolve('hung'), ms); }),
  ]).finally(() => clearTimeout(timer));
};

describe.skipIf(!url)('the database pool behind a pooler that loses replies', () => {
  const before = { ...process.env };
  let pooler: LossyPooler;
  let db: Db;

  async function open(env: Record<string, string> = {}) {
    Object.assign(process.env, { DATABASE_URL: pooler.url, DB_REPLY_TIMEOUT_MS: String(REPLY_TIMEOUT_MS), DB_POOL_MAX: '2', DB_INFLIGHT_LIMIT: '2', DB_QUEUE_LIMIT: '200', DB_ACQUIRE_TIMEOUT_MS: '10000' }, env);
    vi.resetModules();
    db = await import('../../src/db/index.js');
  }

  beforeEach(async () => { pooler = await lossyPooler(url!); });
  afterEach(async () => {
    try {
      await db?.disconnectDb().catch(() => {});
      await pooler?.close();
    } finally {
      process.env = { ...before };
    }
  });

  it('never sends a statement on a connection that still owes another one its answer', async () => {
    // More work admitted than there are connections, as when some are being replaced.
    await open();
    const { default: postgres } = await import('postgres');
    const { DRIVER_SAFETY } = await import('../../src/db/driver-safety.js');
    const raw = postgres(pooler.url, { max: 2, prepare: false, onnotice: () => {}, ...DRIVER_SAFETY });
    try {
      const work = Array.from({ length: 40 }, (_, i) => outcome(i % 4 === 0
        ? raw.begin(async (tx) => (await tx`select 1 as x`)[0].x)
        : i % 2 ? raw`select 1 as x` : raw`select ${1}::int as x`));
      expect((await Promise.all(work)).filter((r) => typeof r === 'string')).toEqual([]);
      expect(pooler.overlapped()).toBe(0);
    } finally {
      await raw.end({ timeout: 1 });
    }
  }, 20_000);

  it('still sends the statements of one transaction together', async () => {
    await open();
    const rows = await db.sql.begin((tx) => Promise.all([1, 2, 3].map((n) => tx.unsafe(`select ${n} as n`))));
    expect(rows.map((r) => r[0].n)).toEqual([1, 2, 3]);
    expect(pooler.deepest()).toBeGreaterThanOrEqual(3);
    expect(pooler.overlapped()).toBe(0);
  });

  it('refuses a statement its transaction no longer covers, instead of running it on its own', async () => {
    await open();
    await db.sql`create table if not exists late_statements (label text)`;
    await db.sql`truncate late_statements`;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const late: Array<Promise<unknown>> = [];
    const refused = 'failed: TRANSACTION_ENDED';
    try {
      // Right behind the ROLLBACK, right behind the COMMIT, and long after either.
      for (const fails of [true, false]) {
        const run = db.sql.begin(async (tx) => {
          const insert = (label: string) => tx.unsafe('insert into late_statements values ($1)', [label]);
          await tx`select 1`;
          const end = Promise.resolve();
          late.push(outcome(pause(100).then(() => insert('long after'))));
          late.push(outcome(end.then(() => new Promise((resolve) => setImmediate(resolve))).then(() => insert('right behind'))));
          if (fails) throw Object.assign(new Error('app error'), { code: 'APP' });
          return 'done';
        });
        expect(await outcome(run)).toBe(fails ? 'failed: APP' : 'done');
      }
      // Another caller holds the connections by the time the long-after statements are sent.
      const others = [1, 2].map(() => db.sql.begin(async (tx) => { await tx`select 1`; await pause(250); }));
      expect(await Promise.all(late)).toEqual([refused, refused, refused, refused]);
      await Promise.all(others);
      expect(await db.sql`select label from late_statements`).toEqual([]);
      expect(pooler.overlapped()).toBe(0);
    } finally {
      await db.sql`drop table late_statements`;
    }
  }, 20_000);

  it('gives a lost read back to its caller and serves the next one', async () => {
    await open();
    pooler.loseReplyTo('lost_read');
    expect(await outcome(db.sql`select 1 as lost_read`)).toBe('failed: CONNECTION_CLOSED');
    expect(await outcome(db.sql`select 1 as lost_read`)).toMatchObject([{ lost_read: 1 }]);
    expect(db.dbPoolStats().active).toBe(0);
  }, 20_000);

  it('recovers when the reply to a transaction statement, its BEGIN or its COMMIT is lost', async () => {
    await open();
    for (const text of ['lost_in_tx', 'begin', 'commit']) {
      await db.sql`select 1`;
      pooler.loseReplyTo(text);
      expect(await outcome(db.withStatementTimeout((tx) => tx.unsafe('select 1 as lost_in_tx'), 500)), text).toBe('failed: CONNECTION_CLOSED');
      expect(await outcome(db.withStatementTimeout((tx) => tx.unsafe('select 2 as two'), 500)), text).toMatchObject([{ two: 2 }]);
    }
    expect(db.dbPoolStats().active).toBe(0);
  }, 40_000);

  it('lets a guarded read run again after its answer was lost (the Darts 501 days, stuck until a restart)', async () => {
    await open();
    const { createDeadlineGuard } = await import('../../src/core/deadline-guard.js');
    const guard = createDeadlineGuard((key) => Object.assign(new Error(key), { code: 'DEADLINE' }));
    const read = () => guard.run('days', 500, () => db.withStatementTimeout((tx) => tx.unsafe('select 3 as days_read'), 400));
    pooler.loseReplyTo('days_read');
    expect(await outcome(read())).toBe('failed: DEADLINE');
    expect(await outcome(read())).toBe('failed: DEADLINE');
    await new Promise((resolve) => setTimeout(resolve, REPLY_TIMEOUT_MS + 1_500));
    expect(guard.stuck('days')).toBe(false);
    expect(await outcome(read())).toMatchObject([{ days_read: 3 }]);
  }, 20_000);

  it('leaves a slow statement alone when its transaction raised the limit', async () => {
    await open();
    const slow = db.sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = '60s'");
      return tx.unsafe('select 7 as seven, pg_sleep(3.5)');
    });
    expect(await outcome(slow)).toMatchObject([{ seven: 7 }]);
    // The raised limit ends with its transaction.
    pooler.loseReplyTo('lost_later');
    expect(await outcome(db.sql`select 1 as lost_later`)).toBe('failed: CONNECTION_CLOSED');
  }, 20_000);

  it('does not mistake its own stall for a lost reply', async () => {
    await open();
    // Connected already, so the stall falls on the answer and not on the connection's start.
    await Promise.all([1, 2].map(() => db.sql.begin((tx) => tx`select pg_sleep(0.05)`)));
    const read = outcome(db.sql`select 5 as five, pg_sleep(0.2)`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const until = Date.now() + REPLY_TIMEOUT_MS + 700;
    while (Date.now() < until);
    expect(await read).toMatchObject([{ five: 5 }]);
  });

  it('keeps idle connections and quiet transactions', async () => {
    await open();
    const held = db.sql.begin(async (tx) => {
      await tx`select 1`;
      await new Promise((resolve) => setTimeout(resolve, REPLY_TIMEOUT_MS + 1_800));
      return tx`select 9 as nine`;
    });
    expect(await outcome(held)).toMatchObject([{ nine: 9 }]);
    const opened = pooler.connections();
    await db.sql`select 1`;
    expect(pooler.connections()).toBe(opened);
  }, 20_000);
});
