import type postgres from 'postgres';

/**
 * Runs a query the caller will not wait for longer than `ms`. The database ends it too: a promise that is only
 * abandoned keeps its connection, and a dozen of them would leave none for anything else.
 */
export const bounded = <T>(db: postgres.Sql, ms: number, run: (tx: postgres.Sql) => Promise<T>): Promise<T> =>
  db.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SELECT set_config('statement_timeout', ${String(ms)}, true)`;
    return run(tx);
  }) as Promise<T>;
