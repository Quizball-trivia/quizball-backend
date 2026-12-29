import { afterAll, describe, expect, it } from 'vitest';
import { DB_POOL_MAX, disconnectDb, sql, withStatementTimeout } from '../../src/db/index.js';

const available = await sql`SELECT 1`.then(() => true, () => false);

/** Every pooled connection at once, each doing `statement` in its own session. */
const onAll = (statement: string) => Promise.all(Array.from({ length: DB_POOL_MAX }, () => sql.begin(async (tx) => {
  await tx.unsafe(statement);
  await tx`SELECT pg_sleep(0.1)`;
})));

describe.skipIf(!available)('stuck read-only connections (real Postgres)', () => {
  afterAll(async () => {
    await onAll('RESET default_transaction_read_only');
    await sql.unsafe('DROP TABLE IF EXISTS heal_probe');
    await disconnectDb();
  });

  // Like the live game: writes keep coming, each one fails or succeeds on its own.
  it.each([
    ['single statements', () => sql.unsafe('CREATE TABLE IF NOT EXISTS heal_probe (id int)')],
    ['transactions', () => sql.begin((tx) => tx.unsafe('CREATE TABLE IF NOT EXISTS heal_probe (id int)'))],
    ['transactions with their own time limit', () => withStatementTimeout((tx) => tx.unsafe('CREATE TABLE IF NOT EXISTS heal_probe (id int)'))],
  ])('are repaired while %s fail', async (_name, write) => {
    await onAll('SET default_transaction_read_only = on');
    await expect(Promise.resolve(write())).rejects.toMatchObject({ code: '25006' });
    await expect.poll(async () => {
      await Promise.resolve(write()).catch(() => undefined);
      const modes = await Promise.all(Array.from({ length: DB_POOL_MAX }, () => sql`
        SELECT current_setting('default_transaction_read_only') AS mode, pg_sleep(0.02)`));
      return modes.filter(([row]) => row.mode === 'on').length;
    }, { timeout: 4_000, interval: 100 }).toBe(0);
    await write();
  });
});
