import { isReadOnlyTransactionError } from './read-only-recovery.js';

const PROBES = 12;
const MIN_GAP_MS = 1_000;

export interface ReadOnlyHealerDeps {
  /** One transaction on one pooled connection: resets it and says whether it had been stuck. */
  resetOne: () => Promise<boolean>;
  onHealed: (repaired: number) => void;
  onFailed: (error: unknown) => void;
  now?: () => number;
}

/**
 * Behind Supavisor transaction mode a client's `SET default_transaction_read_only = on` stays on the shared server
 * connection, and every write that lands there fails (25006) until someone resets it: six incidents, 27 minutes on
 * 2026-12-29. A failed write starts this repair. RESET goes back to the database's own default, so Supabase's
 * read-only mode for a full disk stays in force. The failed write itself is not replayed.
 */
export function createReadOnlyHealer(deps: ReadOnlyHealerDeps): (error: unknown) => void {
  const now = deps.now ?? Date.now;
  let running = false;
  let lastStart = -Infinity;
  return (error) => {
    if (!isReadOnlyTransactionError(error) || running || now() - lastStart < MIN_GAP_MS) return;
    running = true;
    lastStart = now();
    // Side by side, so each holds a different server connection.
    void Promise.allSettled(Array.from({ length: PROBES }, () => deps.resetOne())).then((results) => {
      running = false;
      const repaired = results.filter((r) => r.status === 'fulfilled' && r.value).length;
      if (repaired > 0) deps.onHealed(repaired);
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) deps.onFailed((failed as PromiseRejectedResult).reason);
    });
  };
}
