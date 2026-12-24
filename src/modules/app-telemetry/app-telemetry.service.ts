import { createHash } from 'node:crypto';
import { decodeJwt } from 'jose';
import { AppError, ErrorCode } from '../../core/errors.js';
import { getAuthProvider } from '../auth/index.js';
import { buildBatch, isTooOld, type Login } from './app-telemetry.rows.js';
import { enqueueBatch, queueHasRoom, storeUrgently } from './app-telemetry.queue.js';
import type { Telemetry } from './app-telemetry.schemas.js';

const MAX_CHECKS = 4;
/** Per server. Made-up tokens would otherwise use up the login service's own limit, which the games need. */
const MAX_CHECKS_PER_MINUTE = 60;
/** Per address, so that one cannot take them all. */
const MAX_CHECKS_PER_IP = 20;
const CHECK_MS = 2_000;
const LOGIN_KEPT_MS = 5 * 60_000;
const MAX_LOGINS = 5_000;

/** 0 for what is no token at all. */
function expiryOf(token: string): number {
  try {
    return (decodeJwt(token).exp ?? 0) * 1000;
  } catch {
    return 0;
  }
}

const logins = new Map<string, { login: Login; until: number }>();
let checks = 0;
let minute = 0;
let checksThisMinute = 0;
const checksOf = new Map<string, number>();

/**
 * Whose login the token is: verified, and nothing more. No account is made, read or changed here, and a check that
 * fails, takes long or finds others under way leaves the batch without a player; a later batch of the session brings one.
 */
async function loginOf(token: string | null, ip: string): Promise<Login | null> {
  // Ours always say when they end: what does not, or is over, never costs one of the few checks.
  if (!token || !(expiryOf(token) > Date.now())) return null;
  const key = createHash('sha256').update(token).digest('hex');
  const known = logins.get(key);
  if (known && known.until > Date.now()) return known.login;
  logins.delete(key);
  const now = Math.floor(Date.now() / 60_000);
  if (now !== minute) {
    minute = now;
    checksThisMinute = 0;
    checksOf.clear();
  }
  const ofIp = checksOf.get(ip) ?? 0;
  if (checks >= MAX_CHECKS || checksThisMinute >= MAX_CHECKS_PER_MINUTE || ofIp >= MAX_CHECKS_PER_IP) return null;
  checksOf.set(ip, ofIp + 1);
  checks += 1;
  checksThisMinute += 1;
  const check = getAuthProvider().verifyToken(token)
    .then(({ provider, subject }): Login => {
      const until = Math.min(Date.now() + LOGIN_KEPT_MS, expiryOf(token));
      if (until > Date.now()) {
        if (logins.size >= MAX_LOGINS) logins.delete(logins.keys().next().value!);
        logins.set(key, { login: { provider, subject }, until });
      }
      return { provider, subject };
    })
    .catch(() => null)
    .finally(() => { checks -= 1; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([check, new Promise<null>((resolve) => { timer = setTimeout(resolve, CHECK_MS, null); })]);
  } finally {
    clearTimeout(timer);
  }
}

export const appTelemetryService = {
  /** Resolves once the phone may forget the batch: accepted, and stored if it holds a fatal problem. */
  async receive(input: Telemetry, context: { token: string | null; ip: string; country: string | null; bytes: number }): Promise<void> {
    const receivedAt = Date.now();
    if (isTooOld(input.session.started, receivedAt)) return;
    if (!queueHasRoom(context.bytes)) throw new AppError('Telemetry is busy, try again later', 503, ErrorCode.EXTERNAL_SERVICE_ERROR);
    const login = await loginOf(context.token, context.ip);
    const batch = buildBatch(input, { login, country: context.country, bytes: context.bytes, receivedAt });
    if (batch.problems.some((p) => p.fatal)) await storeUrgently(batch);
    else enqueueBatch(batch);
  },
};
