import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { config } from './config.js';
import { logger } from './logger.js';
import { everythingLoaded } from './readiness.js';

/**
 * Servers of one release start together, and each reads every game's lists from the database: together that took half
 * of it in the middle of the evening (2026-12-29). They take turns: one loads, the next begins once it is ready.
 *
 * Waited for before anything else of the server runs (bootstrap.ts), so nothing half-started stands around meanwhile;
 * the old servers serve the players until then. Never a reason not to start: without Redis, or after TURN_WAIT_MS,
 * the server starts anyway. The wait counts towards READINESS_CAP_MS (readiness.ts), so it stays well below it.
 */
export const TURN_WAIT_MS = 120_000;
/** A server that dies while loading holds the others up for this long at most; longer than any stop seen while loading (8 s). */
export const TURN_TTL_MS = 30_000;
/** Loading longer than this (an overloaded machine), it lets the next one begin. */
export const TURN_HELD_MS = 300_000;
const ASK_EVERY_MS = 1_000;
const REDIS_ANSWER_MS = 3_000;

export interface TurnStore {
  /** Takes the turn when nobody has it. */
  take(token: string, ttlMs: number): Promise<boolean>;
  /** Keeps it for another `ttlMs`; false when it is no longer ours. */
  keep(token: string, ttlMs: number): Promise<boolean>;
  giveBack(token: string): Promise<void>;
  close(): Promise<void>;
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Rejects when `work` has not answered in time: a silent Redis must not keep a server from starting. */
async function answered<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('redis_no_answer')), REDIS_ANSWER_MS); })]);
  } finally {
    clearTimeout(timer);
  }
}

const KEEP = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0`;
const GIVE_BACK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

async function redisStore(url: string, key: string): Promise<TurnStore> {
  // Its own connection: the server's are opened later, by the socket server.
  const client = createClient({ url, socket: { connectTimeout: REDIS_ANSWER_MS, reconnectStrategy: (retries) => Math.min(retries * 200, 2_000) } });
  client.on('error', () => undefined);
  try {
    await answered(client.connect());
  } catch (error) {
    await client.disconnect().catch(() => undefined);
    throw error;
  }
  return {
    take: async (token, ttlMs) => (await client.set(key, token, { NX: true, PX: ttlMs })) === 'OK',
    keep: async (token, ttlMs) => (await client.eval(KEEP, { keys: [key], arguments: [token, String(ttlMs)] })) === 1,
    giveBack: async (token) => { await client.eval(GIVE_BACK, { keys: [key], arguments: [token] }); },
    close: () => client.disconnect(),
  };
}

/** Waits for this server's turn to load; `loaded` tells when it is done and the next one may begin. */
export async function takeStartTurn(open: () => Promise<TurnStore>, loaded: () => boolean): Promise<void> {
  const token = randomUUID();
  // Not the wall clock: one set back would keep the server waiting past the platform's own limit.
  const askedAt = performance.now();
  let store: TurnStore | undefined;
  try {
    store = await open();
    let mine = false;
    while (!(mine = await answered(store.take(token, TURN_TTL_MS))) && performance.now() - askedAt < TURN_WAIT_MS) await pause(ASK_EVERY_MS);
    logger.info({ waitedMs: Math.round(performance.now() - askedAt), mine }, mine ? 'Start turn taken' : 'Start turn did not come: starting beside another server');
    if (!mine) {
      await store.close();
      return;
    }
  } catch (error) {
    logger.warn({ err: error }, 'Start turn unknown: starting at once');
    await store?.close().catch(() => undefined);
    return;
  }
  const held = store;
  const takenAt = performance.now();
  let asking = false;
  const timer = setInterval(() => {
    if (asking) return;
    asking = true;
    void (async () => {
      const over = loaded() || performance.now() - takenAt >= TURN_HELD_MS;
      if (!over && await answered(held.keep(token, TURN_TTL_MS))) return;
      clearInterval(timer);
      logger.info({ heldMs: Math.round(performance.now() - takenAt), loaded: loaded() }, 'Start turn over');
      try {
        if (over) await answered(held.giveBack(token));
      } finally {
        await held.close();
      }
      // One that did not answer is asked again: the turn runs out by itself if Redis stays away.
    })().catch((error: unknown) => logger.warn({ err: error }, 'Start turn not kept')).finally(() => { asking = false; });
  }, ASK_EVERY_MS);
  timer.unref();
}

export async function waitForStartTurn(): Promise<void> {
  if (config.NODE_ENV === 'local' || !config.REDIS_URL) return;
  const url = config.REDIS_URL;
  await takeStartTurn(() => redisStore(url, `start-turn:${config.NODE_ENV}`), everythingLoaded);
}
