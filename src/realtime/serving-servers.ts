import { randomUUID } from 'node:crypto';
import { config } from '../core/config.js';
import { logger } from '../core/logger.js';
import { readinessState } from '../core/readiness.js';
import { getRedisClient } from './redis.js';

const HEARTBEAT_MS = 2_000;
const STALE_MS = 20_000;
const FORGET_MS = 3_600_000;

// Per process: a replica id may be used again by the next one.
export const serverId = `${process.env.RAILWAY_REPLICA_ID ?? 'local'}:${randomUUID().slice(0, 8)}`;
let timer: NodeJS.Timeout | null = null;
let retired = false;

function servingKey(): string {
  let database = 'none';
  try { database = new URL(config.DATABASE_URL ?? '').username || 'none'; } catch { /* the environment name still separates it */ }
  return `quizball:serving:v1:${config.NODE_ENV}:${database}`;
}

async function beat(): Promise<void> {
  const redis = getRedisClient();
  if (retired || !redis?.isReady || !readinessState(process.uptime() * 1000).ready) return;
  await redis.hSet(servingKey(), serverId, String(Date.now()));
  // Retired while that write was on its way: a draining server must not look like a place to go.
  if (retired) await redis.hDel(servingKey(), serverId);
}

/** Lists this server as one that takes players, from the moment it is warm until it is told to stop. */
export function startServingHeartbeat(): void {
  if (timer) return;
  retired = false;
  const run = () => void beat().catch((error) => logger.warn({ error }, 'Serving heartbeat failed'));
  run();
  timer = setInterval(run, HEARTBEAT_MS);
  timer.unref?.();
}

/** This server was told to stop. */
export function isRetired(): boolean {
  return retired;
}

export async function retireServer(): Promise<void> {
  retired = true;
  if (timer) clearInterval(timer);
  timer = null;
  const redis = getRedisClient();
  if (redis?.isReady) await redis.hDel(servingKey(), serverId);
}

/** The servers that take players right now, whatever their version; null when that cannot be read. */
export async function servingServers(): Promise<string[] | null> {
  const redis = getRedisClient();
  if (!redis?.isReady) return null;
  const now = Date.now();
  return Object.entries(await redis.hGetAll(servingKey())).filter(([, at]) => now - Number(at) < STALE_MS).map(([id]) => id);
}

/** Whether another server takes players right now; null when that cannot be read. */
export async function anotherServerIsServing(): Promise<boolean | null> {
  const redis = getRedisClient();
  if (!redis?.isReady) return null;
  const rows = Object.entries(await redis.hGetAll(servingKey()));
  const now = Date.now();
  const forgotten = rows.filter(([, at]) => !(now - Number(at) < FORGET_MS)).map(([id]) => id);
  if (forgotten.length > 0) await redis.hDel(servingKey(), forgotten);
  return rows.some(([id, at]) => id !== serverId && now - Number(at) < STALE_MS);
}
