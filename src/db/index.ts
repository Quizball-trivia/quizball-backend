import { markGameplay } from '../core/request-context.js';
import postgres from 'postgres';
import { config } from '../core/config.js';
import { logger } from '../core/logger.js';
import { DRIVER_SAFETY } from './driver-safety.js';
import { readOnlyPool } from './read-only.js';
import { createReadOnlyHealer } from './read-only-heal.js';
import {
  DbAdmissionController,
  DbOverloadedError,
  type DbAdmissionStats,
} from './admission.js';

export const DB_POOL_MAX = config.DB_POOL_MAX ?? 12;
const DB_INFLIGHT_LIMIT = Math.min(config.DB_INFLIGHT_LIMIT ?? DB_POOL_MAX, DB_POOL_MAX);
const admission = new DbAdmissionController(
  DB_INFLIGHT_LIMIT,
  config.DB_QUEUE_LIMIT ?? DB_INFLIGHT_LIMIT,
  config.DB_ACQUIRE_TIMEOUT_MS ?? 1_500
);

// Keep the physical pool and the application admission budget aligned. This is
// a per-replica pool; aggregate it across every replica before choosing values.
/**
 * Whether a connection string reaches Supavisor transaction mode (port 6543), which cannot keep prepared statements or
 * session state. The effective port: the URL's (any spelling, e.g. 06543), else PGPORT, as postgres.js resolves it.
 * Unparseable URLs count as the pooler (fail closed).
 */
export function usesTransactionPooler(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    // As postgres.js resolves it: the URL's port, else parseInt(PGPORT) ("6543abc" connects to 6543).
    const port = new URL(url).port || env.PGPORT || '';
    return Number.parseInt(port, 10) === 6543;
  } catch {
    return true;
  }
}

const pool = postgres(config.DATABASE_URL ?? '', {
  max: DB_POOL_MAX,
  idle_timeout: 20,
  connect_timeout: config.DB_CONNECT_TIMEOUT_SECONDS ?? 10,
  // Avoid synchronized two-minute reconnect churn during a traffic spike.
  // Bounded acquisition and the watchdog handle dead pools.
  max_lifetime: config.DB_MAX_LIFETIME_SECONDS ?? 1_800,
  // Supavisor transaction mode does not forward these startup parameters.
  // Per-transaction SET LOCAL below is the reliable server-side enforcement.
  connection: {
    application_name: 'quizball-api',
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 15_000,
  },
  onnotice: () => {},
  prepare: config.DB_PREPARE && !usesTransactionPooler(config.DATABASE_URL ?? ''),
  debug: false,
  ...DRIVER_SAFETY,
});
const rawSql = config.DB_READ_ONLY ? readOnlyPool(pool) : pool;

const healReadOnly = createReadOnlyHealer({
  resetOne: () => admission.run(() => rawSql.begin(async (tx) => {
    const [row] = await tx.unsafe<{ stuck: boolean }[]>(
      "SELECT current_setting('default_transaction_read_only') = 'on' AS stuck, pg_sleep(0.05)");
    await tx.unsafe('RESET default_transaction_read_only');
    // Still on after the reset: the database itself is read-only, and nothing was repaired.
    const [after] = await tx.unsafe<{ on: boolean }[]>("SELECT current_setting('default_transaction_read_only') = 'on' AS on");
    return row.stuck && !after.on;
  }) as Promise<boolean>),
  onHealed: (repaired) => logger.error({ repaired }, 'Read-only database connections repaired; find who ran SET on the pooler'),
  onFailed: (error) => logger.warn({ err: error }, 'Read-only connection repair failed'),
});

async function runWithAdmission<T>(operation: () => PromiseLike<T> | T): Promise<T> {
  try {
    return await admission.run(operation);
  } catch (error) {
    healReadOnly(error);
    if (error instanceof DbOverloadedError) {
      const stats = admission.stats();
      if (stats.rejections % 50 === 1) {
        logger.warn({ ...stats, reason: error.reason }, 'DB admission gate shedding load');
      }
    }
    throw error;
  }
}

/** Current admission and physical-pool limits for health/metrics. */
export function dbPoolStats(): DbAdmissionStats & { inflight: number; max: number } {
  const stats = admission.stats();
  return { ...stats, inflight: stats.active, max: DB_POOL_MAX };
}

/** Preserve the existing opt-in API while routing it through full admission. */
export async function withDbBreaker<T>(op: () => PromiseLike<T> | T): Promise<T> {
  return runWithAdmission(op);
}

const STATEMENT_TIMEOUT_MS = 30_000;
const IDLE_IN_TX_MS = 15_000;

function setLocalTimeouts(
  tx: postgres.TransactionSql,
  statementMs: number,
  idleMs: number
): Promise<unknown> {
  const stmt = Math.max(0, Math.round(statementMs));
  const idle = Math.max(0, Math.round(idleMs));
  return Promise.all([
    tx.unsafe(`SET LOCAL statement_timeout = ${stmt}`),
    tx.unsafe(`SET LOCAL idle_in_transaction_session_timeout = ${idle}`),
  ]);
}

const rawBegin = rawSql.begin.bind(rawSql);

function gatedBegin(...args: unknown[]): Promise<unknown> {
  markGameplay('begin');
  const fn = args.pop() as (tx: postgres.TransactionSql) => unknown;
  const options = args;
  const wrapped = async (tx: postgres.TransactionSql) => {
    markGameplay('txOpen');
    await setLocalTimeouts(tx, STATEMENT_TIMEOUT_MS, IDLE_IN_TX_MS);
    markGameplay('txReady');
    return fn(tx);
  };
  return runWithAdmission(
    () => (rawBegin as (...a: unknown[]) => Promise<unknown>)(...options, wrapped)
  );
}

/**
 * Delay a postgres.js PendingQuery until admission grants a slot. Query
 * fragments remain synchronous so interpolation and sql.array/sql.json work.
 */
function gatePendingQuery<T extends object>(query: T): T {
  let execution: Promise<unknown> | undefined;
  const start = () => {
    execution ??= runWithAdmission(() => query as unknown as PromiseLike<unknown>);
    return execution;
  };
  let proxy: T;
  proxy = new Proxy(query, {
    get(target, property) {
      if (property === 'then') {
        return (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => start().then(onFulfilled, onRejected);
      }
      if (property === 'catch') {
        return (onRejected: (reason: unknown) => unknown) => start().catch(onRejected);
      }
      if (property === 'finally') {
        return (onFinally: () => void) => start().finally(onFinally);
      }
      if (property === 'execute') {
        return () => {
          void start();
          return proxy;
        };
      }

      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'simple' || property === 'values' || property === 'raw') {
        return (...args: unknown[]) =>
          gatePendingQuery(Reflect.apply(value, target, args) as object);
      }
      if (property === 'describe') {
        return (...args: unknown[]) =>
          runWithAdmission(() => Reflect.apply(value, target, args) as PromiseLike<unknown>);
      }
      return value.bind(target);
    },
  });
  return proxy;
}

const sqlProxy = new Proxy(rawSql, {
  apply(target, thisArg, args: unknown[]) {
    const result = Reflect.apply(target, thisArg, args);
    const first = args[0] as { raw?: unknown } | undefined;
    return Array.isArray(first) && Array.isArray(first.raw)
      ? gatePendingQuery(result as object)
      : result;
  },
  get(target, property) {
    if (property === 'begin') return gatedBegin;
    if (property === 'unsafe' || property === 'file') {
      const method = Reflect.get(target, property, target) as (...args: unknown[]) => object;
      return (...args: unknown[]) =>
        gatePendingQuery(Reflect.apply(method, target, args));
    }
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

export const sql = sqlProxy as typeof rawSql;

export async function withStatementTimeout<T>(
  fn: (tx: postgres.TransactionSql) => Promise<T>,
  statementMs = STATEMENT_TIMEOUT_MS,
): Promise<T> {
  return runWithAdmission(
    () => rawBegin<T>(async (tx) => {
      await setLocalTimeouts(tx, statementMs, IDLE_IN_TX_MS);
      return fn(tx);
    }) as Promise<T>
  );
}

/**
 * Probe the real pool ahead of the ordinary request backlog so load cannot
 * cause a false watchdog restart.
 */
export async function withDbWatchdogProbe<T>(
  fn: (tx: postgres.TransactionSql) => Promise<T>,
  statementMs = 2_000,
  acquireTimeoutMs = 3_500,
): Promise<T> {
  return admission.runPriority(
    () => rawBegin<T>(async (tx) => {
      await setLocalTimeouts(tx, statementMs, IDLE_IN_TX_MS);
      return fn(tx);
    }) as Promise<T>,
    acquireTimeoutMs,
  );
}

export type { TransactionSql } from 'postgres';

export async function disconnectDb(): Promise<void> {
  await rawSql.end({ timeout: 5 });
}

export { DbOverloadedError } from './admission.js';
