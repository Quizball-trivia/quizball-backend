/**
 * Write-behind for app telemetry: one bounded in-process queue and one writer per replica, so that telemetry never holds
 * more than one pooled connection, however many phones report a crash at once. A batch with a fatal problem goes to the
 * front, together with what is waiting of the same session, and its sender waits (briefly) until it is stored.
 *
 * Best effort: a failed write goes back into the queue and is tried again after a growing pause; the queue is lost
 * with the process. A batch that keeps running out of time goes alone and last, and is given up in the end, so that it cannot
 * stop the others. When there is no room the phone keeps the batch and sends it again.
 */
import { AppError, ErrorCode } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import type { BatchRow } from './app-telemetry.rows.js';
import { storeBatches, TelemetryWriteTimeout } from './app-telemetry.store.js';

const MAX_BATCHES = 2_000;
const MAX_BYTES = 32 * 1024 * 1024;
const FLUSH_MS = 3_000;
const MAX_PAUSE_MS = 60_000;
/** Writes that ran out of time before a batch goes alone, and before it is given up. */
const TIMEOUTS_TO_ALONE = 2;
const MAX_TIMEOUTS = 5;
const MAX_BATCHES_PER_WRITE = 50;
const MAX_BYTES_PER_WRITE = 1024 * 1024;
const URGENT_WAIT_MS = 3_000;
const LOG_EVERY_MS = 60_000;
const SHUTDOWN_DRAIN_MS = 3_000;

interface Queued {
  batch: BatchRow;
  timeouts?: number;
  /** `written` at its last timeout. */
  writtenThen?: number;
  /** Set while its sender waits for the answer. */
  settle?: (error?: Error) => void;
}

let urgent: Queued[] = [];
let queue: Queued[] = [];
/** Of everything not written yet, the write under way included. */
let held = { batches: 0, bytes: 0 };
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;
/** Writes that worked. */
let written = 0;
let stopped = false;
let failures = 0;
let pausedUntil = 0;
let failedSinceLog = 0;
let droppedSinceLog = 0;
let lastLog = 0;

const busy = () => new AppError('Telemetry is busy, try again later', 503, ErrorCode.EXTERNAL_SERVICE_ERROR);

function report(error: unknown, now = Date.now()): void {
  if (now - lastLog < LOG_EVERY_MS) return;
  logger.warn({ err: error, failedWrites: failedSinceLog, dropped: droppedSinceLog, waiting: held.batches }, 'App telemetry write failed');
  failedSinceLog = 0;
  droppedSinceLog = 0;
  lastLog = now;
}

function release(items: Queued[]): void {
  for (const { batch } of items) {
    held.batches -= 1;
    held.bytes -= batch.bytes;
  }
}

export function queueHasRoom(bytes: number): boolean {
  return !stopped && held.batches < MAX_BATCHES && held.bytes + bytes <= MAX_BYTES;
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (stopped || flushing || urgent.length + queue.length === 0) return;
  timer = setTimeout(() => {
    timer = null;
    void flushAppTelemetry();
  }, Math.max(urgent.length > 0 ? 0 : FLUSH_MS, pausedUntil - Date.now()));
  timer.unref();
}

function hold(batch: BatchRow): Queued {
  if (!queueHasRoom(batch.bytes)) throw busy();
  held.batches += 1;
  held.bytes += batch.bytes;
  return { batch };
}

/** Throws 503 when there is no room (or the server is stopping). */
export function enqueueBatch(batch: BatchRow): void {
  queue.push(hold(batch));
  if (!timer) schedule();
}

/** Whether a write could still start in time for whoever waits for it. */
const pausedTooLong = () => pausedUntil - Date.now() > URGENT_WAIT_MS - 1_000;

/** Resolves when the batch is stored; 503 when that takes too long or fails: the phone then sends it again, which changes nothing twice. */
export async function storeUrgently(batch: BatchRow): Promise<void> {
  if (pausedTooLong()) throw busy();
  const item = hold(batch);
  const sameSession = (q: Queued) => q.batch.session.id === batch.session.id;
  urgent.push(...queue.filter(sameSession), item);
  queue = queue.filter((q) => !sameSession(q));
  await new Promise<void>((resolve, reject) => {
    const limit = setTimeout(() => {
      item.settle = undefined;
      if (urgent.includes(item)) {
        urgent = urgent.filter((q) => q !== item);
        release([item]);
      }
      reject(busy());
    }, URGENT_WAIT_MS);
    item.settle = (error) => {
      clearTimeout(limit);
      item.settle = undefined;
      if (error) reject(error);
      else resolve();
    };
    void flushAppTelemetry();
  });
}

const goesAlone = (item: Queued) => (item.timeouts ?? 0) >= TIMEOUTS_TO_ALONE;

function takeChunk(): Queued[] {
  const chunk: Queued[] = [];
  let bytes = 0;
  for (const source of [urgent, queue]) {
    let count = 0;
    while (count < source.length && chunk.length < MAX_BATCHES_PER_WRITE) {
      bytes += source[count]!.batch.bytes;
      if (chunk.length > 0 && (bytes > MAX_BYTES_PER_WRITE || goesAlone(source[count]!) || goesAlone(chunk[0]!))) break;
      chunk.push(source[count]!);
      count += 1;
    }
    source.splice(0, count);
    if (source.length > 0) break;
  }
  return chunk;
}

/** Data Postgres will never take, or a mistake of ours: waiting does not help. Everything else is the database's mood. */
function isHopeless(error: unknown): boolean {
  if (error instanceof AppError || error instanceof TelemetryWriteTimeout) return false;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code !== 'string' || /^2[23]/.test(code);
}

/** Out of time: a slow database, or this very batch. A lost connection says nothing about the batch. */
const ranOutOfTime = (error: unknown) => error instanceof TelemetryWriteTimeout || (error as { code?: unknown } | null)?.code === '57014';

async function write(chunk: Queued[]): Promise<void> {
  try {
    await storeBatches(chunk.map((q) => q.batch));
  } catch (error) {
    if (!isHopeless(error)) throw Object.assign(new Error('write failed', { cause: error }), { left: chunk });
    if (chunk.length > 1) {
      // One bad batch must not take its neighbours along.
      for (const [i, item] of chunk.entries()) {
        try {
          await write([item]);
        } catch (failed) {
          throw Object.assign(failed as Error, { left: chunk.slice(i) });
        }
      }
      return;
    }
    failedSinceLog += 1;
    droppedSinceLog += 1;
    report(error);
    release(chunk);
    chunk[0]!.settle?.(new AppError('This telemetry batch cannot be stored', 400, ErrorCode.BAD_REQUEST));
    return;
  }
  written += 1;
  release(chunk);
  for (const item of chunk) item.settle?.();
}

async function runFlush(): Promise<void> {
  while (urgent.length + queue.length > 0 && Date.now() >= pausedUntil) {
    const chunk = takeChunk();
    try {
      await write(chunk);
      failures = 0;
    } catch (failed) {
      const { left, cause } = failed as Error & { left: Queued[] };
      pausedUntil = Date.now() + Math.min(FLUSH_MS * 2 ** failures, MAX_PAUSE_MS);
      failures += 1;
      failedSinceLog += 1;
      report(cause);
      // Who is waiting for an answer keeps the batch and is told so; the rest stays here.
      const waiting = left.filter((q) => q.settle);
      release(waiting);
      for (const item of waiting) item.settle!(busy());
      let stay = left.filter((q) => !waiting.includes(q));
      if (ranOutOfTime(cause)) {
        for (const item of stay) {
          // Alone, it is only to blame while others are written: otherwise it is the database.
          if (!goesAlone(item) || written > item.writtenThen!) item.timeouts = (item.timeouts ?? 0) + 1;
          item.writtenThen = written;
        }
        const given = stay.filter((q) => stay.length === 1 && q.timeouts! >= MAX_TIMEOUTS);
        droppedSinceLog += given.length;
        release(given);
        stay = stay.filter((q) => !given.includes(q));
      }
      queue = stay.length === 1 && goesAlone(stay[0]!) ? [...queue, ...stay] : [...stay, ...queue];
    }
  }
}

/** One writer: a flush already running takes what came in meanwhile. */
export function flushAppTelemetry(): Promise<void> {
  flushing ??= runFlush()
    .catch((error) => logger.error({ err: error }, 'App telemetry flush broke'))
    .finally(() => {
      flushing = null;
      schedule();
    });
  return flushing;
}

/** Shutdown, after requests have stopped and before the DB pool closes: one more try, pause or not. */
export async function stopAppTelemetry(): Promise<void> {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
  const drain = (async () => {
    await flushing;
    pausedUntil = 0;
    await flushAppTelemetry();
  })();
  await Promise.race([drain, new Promise((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS).unref())]);
  if (held.batches > 0) logger.warn({ unflushed: held.batches }, 'App telemetry left unflushed at shutdown');
}

/** Tests only. */
export const __test = {
  size: () => held.batches,
  bytes: () => held.bytes,
  limits: { MAX_BATCHES, MAX_BYTES, FLUSH_MS, MAX_BATCHES_PER_WRITE, URGENT_WAIT_MS },
  reset: () => {
    if (timer) clearTimeout(timer);
    timer = null;
    urgent = [];
    queue = [];
    held = { batches: 0, bytes: 0 };
    stopped = false;
    failures = 0;
    pausedUntil = 0;
    failedSinceLog = 0;
    droppedSinceLog = 0;
    lastLog = 0;
  },
};
