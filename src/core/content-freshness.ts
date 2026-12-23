import { logger } from './logger.js';

export const STALE_CONTENT_MS = 10 * 60_000;
const CHECK_EVERY_MS = 60_000;

interface Overdue { since: number; lastTry: number; pending: boolean }

/**
 * Which saved copies (content a replica keeps in memory) could not be refreshed for STALE_CONTENT_MS, whether the
 * refreshes failed or never answered. A gap that long between two tries starts the count again: nobody asked for it.
 */
export function createContentFreshness(now: () => number = () => Date.now()) {
  const overdue = new Map<string, Overdue>();
  return {
    started(label: string): void {
      const at = now();
      const known = overdue.get(label);
      if (known && at - known.lastTry < STALE_CONTENT_MS) Object.assign(known, { lastTry: at, pending: true });
      else overdue.set(label, { since: at, lastTry: at, pending: true });
    },
    failed(label: string): void {
      const known = overdue.get(label);
      if (known) known.pending = false;
    },
    succeeded(label: string): void {
      overdue.delete(label);
    },
    outOfDate(): Array<{ content: string; minutes: number }> {
      return [...overdue]
        .filter(([, state]) => (state.pending
          ? now() - state.since >= STALE_CONTENT_MS
          : state.lastTry - state.since >= STALE_CONTENT_MS && now() - state.lastTry < STALE_CONTENT_MS))
        .map(([content, state]) => ({ content, minutes: Math.floor((now() - state.since) / 60_000) }));
    },
  };
}

export type ContentFreshness = ReturnType<typeof createContentFreshness>;
export const contentFreshness = createContentFreshness();

export function startContentFreshnessCheck(): void {
  setInterval(() => {
    // The launch monitor finds errors by reading `logger.error('...')` in the source, and alerts at 5 in 10 minutes.
    for (const copy of contentFreshness.outOfDate()) logger.error(copy, 'Saved game content is out of date');
  }, CHECK_EVERY_MS).unref();
}
