/**
 * How much telemetry this server takes. The request limits alone would let one address send over 100 MB a minute, and
 * the steps are kept for weeks. Beyond a budget the answer is 429: the phone keeps the batch and sends it later.
 */
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A batch is a few KB: this is a thousand phones behind one mobile address. */
export const MAX_BYTES_PER_IP_PER_MINUTE = 8 * 1024 * 1024;
export const MAX_BYTES_PER_DAY = 1024 * 1024 * 1024;
/** Crashes still get in once the day's steps are used up. */
const FATAL_RESERVE = 1.25;

let minute = 0;
let perIp = new Map<string, number>();
let day = 0;
let today = 0;

/** Books the bytes, or answers false when there is no budget left for them. */
export function spendBudget(ip: string, bytes: number, fatal: boolean, now = Date.now()): boolean {
  if (Math.floor(now / MINUTE_MS) !== minute) {
    minute = Math.floor(now / MINUTE_MS);
    perIp = new Map();
  }
  if (Math.floor(now / DAY_MS) !== day) {
    day = Math.floor(now / DAY_MS);
    today = 0;
  }
  const spent = (perIp.get(ip) ?? 0) + bytes;
  if (spent > MAX_BYTES_PER_IP_PER_MINUTE || today + bytes > MAX_BYTES_PER_DAY * (fatal ? FATAL_RESERVE : 1)) return false;
  perIp.set(ip, spent);
  today += bytes;
  return true;
}

/** Tests only. */
export const __test = { reset: () => { minute = 0; perIp = new Map(); day = 0; today = 0; } };
