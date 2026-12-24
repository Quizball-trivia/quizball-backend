/**
 * How much telemetry this server takes. The request limits alone would let one address send over 100 MB a minute, and
 * the steps are kept for weeks. Beyond a budget the answer is 429: the phone keeps the batch and sends it later.
 */
import { config } from '../../core/config.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A batch is a few KB: this is hundreds of phones behind one mobile address. */
export const MAX_BYTES_PER_IP_PER_MINUTE = 4 * 1024 * 1024;
/** So that no single address can use up everybody's day. */
export const MAX_BYTES_PER_IP_PER_DAY = 30 * 1024 * 1024;
/** Per server: some 10,000 visits. */
export const MAX_BYTES_PER_DAY = 100 * 1024 * 1024;
/**
 * What the tables may take of the disk, whoever sends: beyond it only crashes are kept. The steps of 45 usual days are far
 * below. The sweeper looks every hour; what it deletes is used again by the tables, never given back to the disk.
 */
export const maxDiskBytes = () => config.APP_TELEMETRY_MAX_DISK_GB * 1024 ** 3;
/** On top of its text: a problem also takes a row and its place in four indexes, a session and a group. */
export const PROBLEM_COST = 1024;
/** Crashes still get in once the day's steps are used up. */
const FATAL_RESERVE = 1.25;
const MAX_ADDRESSES = 50_000;

let minute = 0;
let perMinute = new Map<string, number>();
let day = 0;
let perDay = new Map<string, number>();
let total = 0;
let diskBytes = 0;

export function noteDiskUse(bytes: number): void {
  diskBytes = bytes;
}

function book(spent: Map<string, number>, ip: string, bytes: number): void {
  if (!spent.has(ip) && spent.size >= MAX_ADDRESSES) spent.delete(spent.keys().next().value!);
  spent.set(ip, Math.max(0, (spent.get(ip) ?? 0) + bytes));
}

/** Books the bytes, or answers false when there is no budget left for them. */
export function spendBudget(ip: string, bytes: number, fatal: boolean, now = Date.now()): boolean {
  if (Math.floor(now / MINUTE_MS) !== minute) {
    minute = Math.floor(now / MINUTE_MS);
    perMinute = new Map();
  }
  if (Math.floor(now / DAY_MS) !== day) {
    day = Math.floor(now / DAY_MS);
    perDay = new Map();
    total = 0;
  }
  if ((perMinute.get(ip) ?? 0) + bytes > MAX_BYTES_PER_IP_PER_MINUTE) return false;
  const more = fatal ? FATAL_RESERVE : 1;
  if (diskBytes > maxDiskBytes() * more) return false;
  if ((perDay.get(ip) ?? 0) + bytes > MAX_BYTES_PER_IP_PER_DAY * more || total + bytes > MAX_BYTES_PER_DAY * more) return false;
  book(perMinute, ip, bytes);
  book(perDay, ip, bytes);
  total += bytes;
  return true;
}

/** For a batch that was not kept after all: its phone sends it again. The minute stays spent, as it cost work. */
export function refundBudget(ip: string, bytes: number, spentAt: number): void {
  // Another day has its own budget, which this was never taken from.
  if (Math.floor(spentAt / DAY_MS) !== day) return;
  if (perDay.has(ip)) book(perDay, ip, -bytes);
  total = Math.max(0, total - bytes);
}

/** Tests only. */
export const __test = { reset: () => { minute = 0; perMinute = new Map(); day = 0; perDay = new Map(); total = 0; diskBytes = 0; } };
