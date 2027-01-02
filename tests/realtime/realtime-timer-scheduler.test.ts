import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

type RedisSetOptions = { EX?: number; PX?: number; NX?: boolean };

class FakeRedis {
  isOpen = true;
  values = new Map<string, string>();
  zsets = new Map<string, Map<string, number>>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string, options?: RedisSetOptions): Promise<'OK' | null> {
    if (options?.NX && this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK';
  }

  async del(keyOrKeys: string | string[]): Promise<number> {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    let removed = 0;
    for (const key of keys) {
      if (this.values.delete(key)) removed += 1;
    }
    return removed;
  }

  async zAdd(key: string, entries: Array<{ score: number; value: string }>): Promise<number> {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    let added = 0;
    for (const entry of entries) {
      if (!zset.has(entry.value)) added += 1;
      zset.set(entry.value, entry.score);
    }
    this.zsets.set(key, zset);
    return added;
  }

  async zRem(key: string, member: string): Promise<number> {
    return this.zsets.get(key)?.delete(member) ? 1 : 0;
  }

  async zScore(key: string, member: string): Promise<number | null> {
    return this.zsets.get(key)?.get(member) ?? null;
  }

  multi() {
    const ops: Array<() => Promise<unknown>> = [];
    const chain = {
      set: (key: string, value: string, options?: RedisSetOptions) => {
        ops.push(() => this.set(key, value, options));
        return chain;
      },
      zAdd: (key: string, entries: Array<{ score: number; value: string }>) => {
        ops.push(() => this.zAdd(key, entries));
        return chain;
      },
      exec: async () => {
        const results: unknown[] = [];
        for (const op of ops) results.push(await op());
        return results;
      },
    };
    return chain;
  }

  async eval(script: string, params: { keys: string[]; arguments: string[] }): Promise<unknown> {
    if (script.includes('ZSCORE') && script.includes('return redis.call("ZREM"')) {
      // One deadline taken by the server that waited for it, only if it is (still) due.
      const zset = this.zsets.get(params.keys[0]);
      const due = zset?.get(params.arguments[0]);
      return due !== undefined && due <= Number(params.arguments[1]) && zset!.delete(params.arguments[0]) ? 1 : 0;
    }
    if (script.includes('ZSCORE')) {
      // Atomic "delete payload only if member unscheduled" cleanup.
      const [zsetKey, payloadKey] = params.keys;
      const [member] = params.arguments;
      if (this.zsets.get(zsetKey)?.has(member)) return 0;
      this.values.delete(payloadKey);
      return 1;
    }
    if (script.includes('ZRANGEBYSCORE')) {
      const zset = this.zsets.get(params.keys[0]) ?? new Map<string, number>();
      const now = Number(params.arguments[0]);
      const limit = Number(params.arguments[1]);
      const due = Array.from(zset.entries())
        .filter(([, score]) => score <= now)
        .sort((a, b) => a[1] - b[1])
        .slice(0, limit)
        .map(([member]) => member);
      for (const member of due) zset.delete(member);
      return due;
    }

    const [key] = params.keys;
    const [token] = params.arguments;
    if (this.values.get(key) !== token) return 0;
    this.values.delete(key);
    return 1;
  }
}

let redis: FakeRedis | null;

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redis,
}));

describe('realtime timer scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    redis = new FakeRedis();
  });

  afterEach(async () => {
    const { stopRealtimeTimerScheduler } = await import('../../src/realtime/realtime-timer-scheduler.js');
    stopRealtimeTimerScheduler();
    vi.useRealTimers();
  });

  it('stores scheduled timers in Redis and processes due payloads once', async () => {
    const handled = vi.fn(async () => {});
    const {
      __realtimeTimerInternals,
      scheduleRealtimeTimer,
      startRealtimeTimerScheduler,
    } = await import('../../src/realtime/realtime-timer-scheduler.js');

    startRealtimeTimerScheduler({} as QuizballServer, {
      possession_question: handled,
    });

    await scheduleRealtimeTimer(
      'possession_question',
      'm1:3',
      new Date(Date.now() + 1000),
      { kind: 'possession_question', matchId: 'm1', qIndex: 3 }
    );

    const member = __realtimeTimerInternals.timerMember('possession_question', 'm1:3');
    expect(redis?.zsets.get(__realtimeTimerInternals.TIMER_ZSET_KEY)?.get(member)).toBe(Date.now() + 1000);
    expect(redis?.values.get(__realtimeTimerInternals.timerPayloadKey(member))).toContain('"qIndex":3');

    await vi.advanceTimersByTimeAsync(1000);
    await __realtimeTimerInternals.pollDueTimers();
    await __realtimeTimerInternals.pollDueTimers();

    expect(handled).toHaveBeenCalledTimes(1);
    expect(handled).toHaveBeenCalledWith(
      expect.anything(),
      { kind: 'possession_question', matchId: 'm1', qIndex: 3 }
    );
    expect(redis?.values.has(__realtimeTimerInternals.timerPayloadKey(member))).toBe(false);
  });

  it('rejects a required durable timer when Redis is unavailable', async () => {
    redis = null;
    const { scheduleRealtimeTimer } = await import('../../src/realtime/realtime-timer-scheduler.js');
    await expect(scheduleRealtimeTimer('match_final_results', 'm1', new Date(), {
      kind: 'match_final_results', matchId: 'm1', resultVersion: 123,
    }, { requireDurable: true })).rejects.toThrow('requires Redis');
  });

  it('retains and retries failed terminal-result delivery after a scheduler restart', async () => {
    const handled = vi.fn().mockRejectedValueOnce(new Error('temporary delivery failure')).mockResolvedValue(undefined);
    const { __realtimeTimerInternals, scheduleRealtimeTimer, startRealtimeTimerScheduler, stopRealtimeTimerScheduler } =
      await import('../../src/realtime/realtime-timer-scheduler.js');
    const payload = { kind: 'match_final_results' as const, matchId: 'm1', resultVersion: 123 };
    await scheduleRealtimeTimer('match_final_results', 'm1', new Date(Date.now() + 1000), payload);
    startRealtimeTimerScheduler({} as QuizballServer, { match_final_results: handled });
    await vi.advanceTimersByTimeAsync(1000);
    expect(handled).toHaveBeenCalledTimes(1);
    stopRealtimeTimerScheduler();
    startRealtimeTimerScheduler({} as QuizballServer, { match_final_results: handled });
    await vi.advanceTimersByTimeAsync(1000);
    expect(handled).toHaveBeenCalledTimes(2);
    expect(handled).toHaveBeenLastCalledWith(expect.anything(), payload);
    const member = __realtimeTimerInternals.timerMember('match_final_results', 'm1');
    expect(redis?.values.has(__realtimeTimerInternals.timerPayloadKey(member))).toBe(false);
  });

  it('keeps the payload when the handler re-arms the same member during processing', async () => {
    const {
      __realtimeTimerInternals,
      scheduleRealtimeTimer,
      startRealtimeTimerScheduler,
    } = await import('../../src/realtime/realtime-timer-scheduler.js');

    // Handler that re-arms its own member (the possession round resolver does
    // this when a timeout fire no-ops: paused / lock busy / transient miss).
    const handled = vi.fn(async () => {
      await scheduleRealtimeTimer(
        'possession_question',
        'm1:3',
        new Date(Date.now() + 5000),
        { kind: 'possession_question', matchId: 'm1', qIndex: 3 }
      );
    });

    startRealtimeTimerScheduler({} as QuizballServer, {
      possession_question: handled,
    });

    await scheduleRealtimeTimer(
      'possession_question',
      'm1:3',
      new Date(Date.now() + 1000),
      { kind: 'possession_question', matchId: 'm1', qIndex: 3 }
    );

    const member = __realtimeTimerInternals.timerMember('possession_question', 'm1:3');
    await vi.advanceTimersByTimeAsync(1000);
    await __realtimeTimerInternals.pollDueTimers();

    expect(handled).toHaveBeenCalledTimes(1);
    // The re-armed member must survive post-processing cleanup: still in the
    // ZSET with its fresh score AND with its payload intact, so the retry fire
    // can actually be handled instead of being silently dropped.
    expect(redis?.zsets.get(__realtimeTimerInternals.TIMER_ZSET_KEY)?.get(member)).toBe(Date.now() + 5000);
    expect(redis?.values.get(__realtimeTimerInternals.timerPayloadKey(member))).toContain('"qIndex":3');

    // And the retry fire is processed normally once due (handler no longer
    // re-arms a second time here because vi.fn keeps re-arming — advance and
    // confirm it fired again).
    await vi.advanceTimersByTimeAsync(5000);
    await __realtimeTimerInternals.pollDueTimers();
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it('cancels scheduled Redis timers and payloads', async () => {
    const {
      __realtimeTimerInternals,
      cancelRealtimeTimer,
      scheduleRealtimeTimer,
    } = await import('../../src/realtime/realtime-timer-scheduler.js');

    await scheduleRealtimeTimer(
      'party_question',
      'm2:1',
      new Date(Date.now() + 1000),
      { kind: 'party_question', matchId: 'm2', qIndex: 1 }
    );
    await cancelRealtimeTimer('party_question', 'm2:1');

    const member = __realtimeTimerInternals.timerMember('party_question', 'm2:1');
    expect(redis?.zsets.get(__realtimeTimerInternals.TIMER_ZSET_KEY)?.has(member)).toBe(false);
    expect(redis?.values.has(__realtimeTimerInternals.timerPayloadKey(member))).toBe(false);
  });

  describe('a room deadline', () => {
    const phase = (token: number) => ({ kind: 'room_phase' as const, matchId: 'r1', phaseToken: token });

    it('runs the moment it is due, not at the next look into Redis, and once', async () => {
      const at: number[] = [];
      const { scheduleRealtimeTimer, startRealtimeTimerScheduler } = await import('../../src/realtime/realtime-timer-scheduler.js');
      startRealtimeTimerScheduler({} as QuizballServer, { room_phase: async () => { at.push(Date.now()); } });
      const due = Date.now() + 1_110;
      await scheduleRealtimeTimer('room_phase', 'r1', new Date(due), phase(1));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(at).toHaveLength(1);
      expect(at[0]! - due).toBeGreaterThanOrEqual(0);
      expect(at[0]! - due).toBeLessThan(60);
    });

    it('moved later, it does not run at the old time; cancelled, it does not run at all', async () => {
      const at: number[] = [];
      const { cancelRealtimeTimer, scheduleRealtimeTimer, startRealtimeTimerScheduler } = await import('../../src/realtime/realtime-timer-scheduler.js');
      startRealtimeTimerScheduler({} as QuizballServer, { room_phase: async () => { at.push(Date.now()); } });
      const start = Date.now();
      await scheduleRealtimeTimer('room_phase', 'r1', new Date(start + 700), phase(1));
      await scheduleRealtimeTimer('room_phase', 'r1', new Date(start + 1_600), phase(2));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(at).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(at).toHaveLength(1);
      await scheduleRealtimeTimer('room_phase', 'r1', new Date(Date.now() + 300), phase(3));
      await cancelRealtimeTimer('room_phase', 'r1');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(at).toHaveLength(1);
    });

    it('set by another server, the poll still finds it', async () => {
      const handled = vi.fn(async () => {});
      const { __realtimeTimerInternals: t, startRealtimeTimerScheduler } = await import('../../src/realtime/realtime-timer-scheduler.js');
      startRealtimeTimerScheduler({} as QuizballServer, { room_phase: handled });
      const member = t.timerMember('room_phase', 'r1');
      redis!.values.set(t.timerPayloadKey(member), JSON.stringify(phase(1)));
      await redis!.zAdd(t.TIMER_ZSET_KEY, [{ score: Date.now() + 200, value: member }]);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(handled).toHaveBeenCalledTimes(1);
    });
  });
});
