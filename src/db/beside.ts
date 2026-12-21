import type { TransactionSql } from './index.js';

/**
 * SQLSTATE classes that end the whole transaction, not one statement: connection (08), transaction state (25),
 * serialization and deadlock (40), out of resources (53), server shutdown (57P). The caller's own retry has to see them.
 */
const TRANSACTION_STATE = /^(08|25|40|53)[0-9A-Z]{3}$|^57P\d\d$/;
/** The same from the driver or the socket. */
const DRIVER_STATE = /^(CONNECTION_|CONNECT_TIMEOUT|ECONN|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN)/;

export function endsTransaction(error: unknown): boolean {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth += 1) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && (TRANSACTION_STATE.test(code) || DRIVER_STATE.test(code))) return true;
  }
  return false;
}

/**
 * Optional work inside a transaction that must commit without it: it runs in its own savepoint, and when it fails only
 * its own writes are undone and `failed` answers instead. Deadlocks, serialization failures and lost connections are
 * rethrown: those belong to the whole transaction, which its caller runs again.
 */
export async function besideTx<T, F>(tx: TransactionSql, work: (sp: TransactionSql) => Promise<T>, failed: (error: unknown) => F): Promise<T | F> {
  try {
    return await (tx as unknown as { savepoint<R>(fn: (sp: TransactionSql) => Promise<R>): Promise<R> }).savepoint(work);
  } catch (error) {
    if (endsTransaction(error)) throw error;
    return failed(error);
  }
}
