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
// here instead of taking admission slots from gameplay. Background refreshes/warming take at most one slot and yield
// whenever an interactive request is waiting, so background cache work never slows down live clicks.
export type ReadPriority = 'interactive' | 'background';

const MAX_CONCURRENT = 2;
const MAX_BG_CONCURRENT = 1;
const MAX_INTERACTIVE_WAITING = 40;
const MAX_BG_WAITING = 200;

let interactiveRunning = 0;
let bgRunning = 0;
const interactiveWaiting: (() => void)[] = [];
const bgWaiting: (() => void)[] = [];

function drain(): void {
  while (interactiveWaiting.length > 0 && interactiveRunning + bgRunning < MAX_CONCURRENT) {
    const next = interactiveWaiting.shift()!;
    interactiveRunning += 1;
    next();
  }
  while (
    bgWaiting.length > 0
    && interactiveWaiting.length === 0
    && bgRunning < MAX_BG_CONCURRENT
    && interactiveRunning + bgRunning < MAX_CONCURRENT
  ) {
    const next = bgWaiting.shift()!;
    bgRunning += 1;
    next();
  }
}

async function slot<T>(fn: () => Promise<T>, priority: ReadPriority): Promise<T> {
  if (priority === 'interactive') {
    if (interactiveRunning + bgRunning < MAX_CONCURRENT) {
      interactiveRunning += 1;
    } else {
      if (interactiveWaiting.length >= MAX_INTERACTIVE_WAITING) {
        throw new AppError('Analytics is busy, try again in a minute', 503, ErrorCode.DB_OVERLOADED);
      }
      await new Promise<void>((resolve) => interactiveWaiting.push(resolve));
    }
  } else {
    if (
      interactiveWaiting.length === 0
      && bgRunning < MAX_BG_CONCURRENT
      && interactiveRunning + bgRunning < MAX_CONCURRENT
    ) {
      bgRunning += 1;
    } else {
      if (bgWaiting.length >= MAX_BG_WAITING) {
        throw new AppError('Analytics background queue is full', 503, ErrorCode.DB_OVERLOADED);
      }
      await new Promise<void>((resolve) => bgWaiting.push(resolve));
    }
  }
  try {
    return await fn();
  } finally {
    if (priority === 'interactive') interactiveRunning -= 1;
    else bgRunning -= 1;
    drain();
  }
}

/** Every Analytics read runs in a READ ONLY transaction with its own statement budget. */
/** snapshot: one repeatable-read snapshot for every statement (reads that must agree with each other). */
export async function readOnly<T>(
  fn: (tx: Tx) => Promise<T>,
  opts: { snapshot?: boolean; priority?: ReadPriority } = {},
): Promise<T> {
  const priority = opts.priority ?? 'interactive';
  const timeoutMs = priority === 'background' ? 60_000 : 25_000;
  return slot(() => reader().begin(opts.snapshot ? 'isolation level repeatable read read only' : 'read only', async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
    return fn(tx as unknown as Tx);
  }) as Promise<T>, priority);
}

export function internalEmails(): string[] {
  return (config.ANALYTICS_INTERNAL_EMAILS ?? '')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
}
