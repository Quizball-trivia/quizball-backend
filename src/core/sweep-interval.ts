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
