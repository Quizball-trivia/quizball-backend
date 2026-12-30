/**
 * When a heavy job that need not run at once has its first turn: a while after the start, at a random moment. The
 * servers of a release start together; a minute later all of them cleaned up and counted at the same time, and the
 * database had nothing left for the games (2026-12-29 21:02).
 */
export const settledIn = (fromMinutes: number, toMinutes: number): number => Math.floor((fromMinutes + Math.random() * (toMinutes - fromMinutes)) * 60_000);

/**
 * Sweepers register together at boot. Randomize their first tick independently
 * over the second half of the interval, then keep the original cadence.
 * Deadlines are still checked by the game against the database clock.
 */
export function startSweepInterval(tick: () => void, intervalMs: number): () => void {
  let repeating: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    repeating = setInterval(tick, intervalMs);
    repeating.unref();
    tick();
  }, Math.floor(intervalMs * (0.5 + Math.random() * 0.5)));
  first.unref();
  return () => {
    clearTimeout(first);
    if (repeating) clearInterval(repeating);
  };
}
