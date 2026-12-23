import { config } from '../core/config.js';
import { logger } from '../core/logger.js';

const UNIT_MS: Record<string, number> = { us: 0.001, ms: 1, s: 1_000, min: 60_000, h: 3_600_000, d: 86_400_000 };
const LIMIT = /\bstatement_timeout'?\s*(?:=|,|\bto\b)\s*'?(\d+)\s*(us|ms|s|min|h|d)?\b/i;

/** The statement_timeout a statement sets, in ms (0 = none), or undefined when it sets none. */
export function statementLimitMs(text: string): number | undefined {
  if (!text.includes('statement_timeout')) return undefined;
  const found = LIMIT.exec(text);
  return found ? Number(found[1]) * UNIT_MS[(found[2] ?? 'ms').toLowerCase()] : undefined;
}

const GRACE_MS = Math.max(0, config.DB_REPLY_TIMEOUT_MS - 30_000);

/** How long a transaction that set its own limit may stay silent: never less than the default. */
function replyLimitMs(text: string): number | undefined {
  const ms = statementLimitMs(text);
  return ms ? ms + GRACE_MS : ms;
}

/**
 * For a pool shared by many callers behind Supavisor transaction mode (options added by patches/postgres+3.4.8.patch).
 *
 * Supavisor hands a server back at its first idle answer and drops what follows, so a statement sent behind another one
 * waits forever (production 2026-12-23, Table Derby 2026-09-30). `pool_pipelining: false` never sends one; a
 * transaction's own statements still travel together. `reply_watch` covers a reply lost any other way: a statement waits
 * at most 60 s for a server and runs at most 30 s (the role's limit, unless its transaction sets another), so a
 * connection silent for longer than DB_REPLY_TIMEOUT_MS is dropped, its callers get CONNECTION_CLOSED (never replayed:
 * a lost COMMIT may have happened) and the pool opens a new one.
 */
export const DRIVER_SAFETY: object = {
  pool_pipelining: false,
  reply_watch: {
    ms: config.DB_REPLY_TIMEOUT_MS,
    limit: replyLimitMs,
    onlost: (statement: string | undefined) => logger.warn(
      { statement: statement?.replace(/\s+/g, ' ').trim().slice(0, 200), timeoutMs: config.DB_REPLY_TIMEOUT_MS },
      'Database reply lost; connection dropped',
    ),
  },
};
