import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Request context stored in AsyncLocalStorage.
 */
interface RequestContext {
  requestId: string;
  gameplay?: { start: number; offsets: Record<string, number> };
}

/**
 * AsyncLocalStorage instance for request context.
 * Similar to Python's ContextVar.
 */
const asyncLocalStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Run a function with request context.
 */
export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T
): T {
  return asyncLocalStorage.run(context, fn);
}

/**
 * Get the current request ID from context.
 * Returns null if not in a request context.
 */
export function getRequestId(): string | null {
  const store = asyncLocalStorage.getStore();
  return store?.requestId ?? null;
}

/**
 * Get the current request context.
 */
export function getRequestContext(): RequestContext | undefined {
  return asyncLocalStorage.getStore();
}

/** Cumulative ms since middleware entry. Keep the slowest admission wait and
 * last transaction landmarks (a cold Draft move may make a second attempt). */
export function markGameplay(phase:
  | 'verified' | 'identified' | 'guestResolved' | 'catalogChecked' | 'catalogBuilt'
  | 'parsed' | 'firstDb' | 'begin' | 'txOpen' | 'txReady' | 'move' | 'locked'
  | 'calibrated' | 'poolLoaded' | 'facesLoaded'
  | 'reserved' | 'drawStarted' | 'drawFinished' | 'playStored'
  | 'computed' | 'saving' | 'saved' | 'cold' | 'returning' | 'committed'
): void {
  const timing = getRequestContext()?.gameplay;
  if (!timing || (phase === 'firstDb' && timing.offsets.firstDb !== undefined)) return;
  timing.offsets[phase] = Math.round(performance.now() - timing.start);
}
