import postgres from 'postgres';
import { config } from '../../core/config.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { sql } from '../../db/index.js';

/** postgres.js's TransactionSql type drops the tagged-template call signature; a transaction is used as a Sql. */
export type Tx = postgres.Sql;

let localReader: postgres.Sql | null = null;

function reader(): postgres.Sql {
  if (config.NODE_ENV === 'local' && config.ANALYTICS_READ_DATABASE_URL) {
    localReader ??= postgres(config.ANALYTICS_READ_DATABASE_URL, {
      max: 3, idle_timeout: 20, connect_timeout: 10, prepare: false, onnotice: () => {},
      connection: { application_name: 'quizball-analytics-local' },
    });
    return localReader;
  }
  return sql;
}

// Analytics shares the game's connection pool: at most two dashboard queries run at once per replica, the rest wait
// here instead of taking admission slots from gameplay.
const MAX_CONCURRENT = 2;
let running = 0;
const waiting: (() => void)[] = [];

const MAX_WAITING = 40;

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) {
    if (waiting.length >= MAX_WAITING) throw new AppError('Analytics is busy, try again in a minute', 503, ErrorCode.DB_OVERLOADED);
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  else running += 1;
  try {
    return await fn();
  } finally {
    // Hand the slot straight to the next waiter so a newcomer cannot slip in between.
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/** Every Analytics read runs in a READ ONLY transaction with its own statement budget. */
/** snapshot: one repeatable-read snapshot for every statement (reads that must agree with each other). */
export async function readOnly<T>(fn: (tx: Tx) => Promise<T>, opts: { snapshot?: boolean } = {}): Promise<T> {
  return slot(() => reader().begin(opts.snapshot ? 'isolation level repeatable read read only' : 'read only', async (tx) => {
    await tx.unsafe('SET LOCAL statement_timeout = 25000');
    return fn(tx as unknown as Tx);
  }) as Promise<T>);
}

export function internalEmails(): string[] {
  return (config.ANALYTICS_INTERNAL_EMAILS ?? '')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}
