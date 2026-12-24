import { getRedisClient } from '../../realtime/redis.js';

/**
 * Answers that have reached a server and are not handled yet (they wait for the database or the match). The match's
 * timer (or the rival's late answer) may be handled on another server, so it asks here before it closes a question on them.
 */
const KEPT_MS = 8_000;
const ASK_TIMEOUT_MS = 100;
const keyOf = (matchId: string) => `room:answers_waiting:${matchId}`;
const here = new Map<string, Set<string>>();

export const waitingAnswers = {
  add(matchId: string, commandId: string): void {
    here.set(matchId, (here.get(matchId) ?? new Set()).add(commandId));
    const redis = getRedisClient();
    // (A server that dies with answers waiting leaves them behind: each counts only until its own time.)
    if (redis?.isOpen) void redis.multi().zAdd(keyOf(matchId), { score: Date.now() + KEPT_MS, value: commandId }).pExpire(keyOf(matchId), KEPT_MS).exec().catch(() => {});
  },

  done(matchId: string, commandId: string): void {
    const waiting = here.get(matchId);
    waiting?.delete(commandId);
    if (waiting?.size === 0) here.delete(matchId);
    const redis = getRedisClient();
    if (redis?.isOpen) void redis.zRem(keyOf(matchId), commandId).catch(() => {});
  },

  /** Any but `except`. Never holds the caller up: when Redis doesn't say in time, only this server's own count. */
  async any(matchId: string, except?: string): Promise<boolean> {
    if ([...(here.get(matchId) ?? [])].some((id) => id !== except)) return true;
    const redis = getRedisClient();
    if (!redis?.isOpen) return false;
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      redis.zRangeByScore(keyOf(matchId), Date.now(), '+inf').then((ids) => ids.some((id) => id !== except), () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ASK_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
  },
};
