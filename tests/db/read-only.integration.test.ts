import '../setup.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { DRIVER_SAFETY } from '../../src/db/driver-safety.js';
import { readOnlyPool } from '../../src/db/read-only.js';

// READ_ONLY_TEST_DATABASE_URL: any throwaway local database.
const url = process.env.READ_ONLY_TEST_DATABASE_URL;

describe.skipIf(!url)('a database that cannot be written to', () => {
  const pool = postgres(url ?? 'postgres://127.0.0.1/none', { max: 2, onnotice: () => {}, prepare: false, ...DRIVER_SAFETY });
  const db = readOnlyPool(pool);
  beforeAll(async () => { await pool`CREATE TABLE IF NOT EXISTS read_only_probe (n int)`; await pool`TRUNCATE read_only_probe`; await pool`INSERT INTO read_only_probe VALUES (1), (2)`; });
  afterAll(async () => { await pool`DROP TABLE IF EXISTS read_only_probe`; await pool.end(); });

  it('reads as before: values, fragments, lists, names, raw text and transactions', async () => {
    const only = db`AND n = ANY(${[2, 3]}::int[])`;
    expect([...(await db`SELECT n FROM ${db('read_only_probe')} WHERE true ${only}`)]).toEqual([{ n: 2 }]);
    expect([...(await db`SELECT n FROM read_only_probe WHERE n IN ${db([1])}`)]).toEqual([{ n: 1 }]);
    expect([...(await db.unsafe('SELECT n FROM read_only_probe WHERE n = $1', [1]))]).toEqual([{ n: 1 }]);
    expect([...(await db`SELECT n FROM read_only_probe ORDER BY n`.values())]).toEqual([[1], [2]]);
    expect(await db.begin(async (tx) => (await tx`SELECT count(*)::int AS n FROM read_only_probe`)[0]!.n)).toBe(2);
    expect(await db.begin('isolation level repeatable read', async (tx) => (await tx`SHOW transaction_isolation`)[0]!.transaction_isolation)).toBe('repeatable read');
  });

  it('refuses every write, wherever it is hidden', async () => {
    const no = /read-only transaction/;
    await expect(db`INSERT INTO read_only_probe VALUES (3)`).rejects.toThrow(no);
    await expect(db`WITH x AS (DELETE FROM read_only_probe RETURNING n) SELECT * FROM x`).rejects.toThrow(no);
    await expect(db`SELECT n FROM read_only_probe FOR UPDATE`).rejects.toThrow(no);
    await expect(db.unsafe('UPDATE read_only_probe SET n = 9')).rejects.toThrow(no);
    await expect(db.begin('read write', (tx) => tx`DELETE FROM read_only_probe`)).rejects.toThrow(no);
    expect(() => db.unsafe('COMMIT; DELETE FROM read_only_probe')).toThrow(/ends its transaction/);
    expect(() => db.unsafe('SELECT 1; SET default_transaction_read_only = off')).toThrow(/ends its transaction/);
    expect(() => db.unsafe('/* a word */ COMMIT; DELETE FROM read_only_probe')).toThrow(/ends its transaction/);
    expect(() => db.unsafe("SELECT '--'; COMMIT; DELETE FROM read_only_probe")).toThrow(/ends its transaction/);
    await expect(db`COMMIT`).rejects.toThrow(/ends its transaction/);
    await expect(db.begin((tx) => tx.unsafe('COMMIT; DELETE FROM read_only_probe'))).rejects.toThrow(/ends its transaction/);
    await expect(db.begin((tx) => tx.savepoint((inner) => inner.unsafe('COMMIT; DELETE FROM read_only_probe')))).rejects.toThrow(/ends its transaction/);
    expect(() => db`SELECT pg_advisory_lock(1)`).toThrow(/reaches past/);
    expect(() => db`SELECT pg_notify('moon', 'ball')`).toThrow(/reaches past/);
    await expect(db.begin((tx) => tx`SELECT set_config('statement_timeout', '9', false)`)).rejects.toThrow(/reaches past/);
    expect((await db.begin((tx) => tx`SELECT set_config('statement_timeout', ${'9s'}, true) AS now, pg_try_advisory_xact_lock(1) AS held`))[0]).toEqual({ now: '9s', held: true });
    expect(() => db.reserve()).toThrow(/not available/);
    expect((await pool`SELECT sum(n)::int AS n FROM read_only_probe`)[0]!.n).toBe(3);
  });
});
