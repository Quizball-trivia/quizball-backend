import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';

export const KEYS_DEADLINE_MS = 2_500;
const FREEZE_LATE_MS = 50;
const FREEZE_GRACE_MS = 250;

export class BudgetExceededError extends Error {
  constructor(budgetMs: number) {
    super(`Timed out after ${budgetMs} ms`);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Settles within the budget even if the work ignores its abort signal. On Node 20 a signal made with
 * AbortSignal.any() can be garbage-collected while a request is stalled, so its timeout never fires.
 */
export async function withinBudget<T>(budgetMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const endsAt = performance.now() + budgetMs;
  const expired = new Promise<never>((_resolve, reject) => {
    const expire = () => {
      const error = new BudgetExceededError(budgetMs);
      reject(error);
      controller.abort(error);
    };
    timer = setTimeout(() => {
      // After a freeze Node runs overdue timers before it reads answers that already arrived.
      if (performance.now() - endsAt < FREEZE_LATE_MS) expire();
      else timer = setTimeout(expire, FREEZE_GRACE_MS);
    }, budgetMs);
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * jose stops timing a key download once its headers arrive, and every later check joins that download.
 * Closing the connection makes jose drop it, so the next check starts a new one.
 */
export function remoteKeys(url: string): JWTVerifyGetKey {
  const target = new URL(url);
  const agent = target.protocol === 'http:' ? new HttpAgent() : new HttpsAgent();
  // jose's own timer would also fire late after a freeze. The budget below already covers the download.
  const keys = createRemoteJWKSet(target, { agent, timeoutDuration: 60_000 });
  return (header, token) => withinBudget(KEYS_DEADLINE_MS, (signal) => {
    signal.addEventListener('abort', () => agent.destroy(), { once: true });
    return keys(header, token);
  });
}
