import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = {
  isOpen: true, eval: vi.fn(), zScore: vi.fn(async () => null), get: vi.fn(), zAdd: vi.fn(async () => 1), set: vi.fn(), del: vi.fn(),
};
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: vi.fn(async () => ({ acquired: true, token: 't' })), releaseLock: vi.fn(async () => true), extendLock: vi.fn(),
}));

import { drainRealtimeTimerScheduler, startRealtimeTimerScheduler } from '../../src/realtime/realtime-timer-scheduler.js';

describe('stopping the timer scheduler', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('finishes the timers that run and hands back the ones it had only taken', async () => {
    const members = Array.from({ length: 20 }, (_, i) => `room_phase:m${i}`);
    let popped = false;
    let failFirst = true;
    const back: Array<{ keys: string[]; members: string[] }> = [];
    redis.eval.mockImplementation(async (script: string, options: { keys: string[]; arguments: string[] }) => {
      if (script.includes('"NX"')) { if (failFirst) { failFirst = false; throw new Error('redis blip'); } back.push({ keys: options.keys, members: options.arguments.slice(1) }); return 1; }
      if (!script.includes('ZRANGEBYSCORE')) return 1;
      if (popped) return [];
      popped = true;
      return members;
    });
    redis.get.mockImplementation(async (key: string) => JSON.stringify({ kind: 'room_phase', matchId: key.split(':').at(-1), phaseToken: 1 }));
    const handled: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    startRealtimeTimerScheduler({} as never, {
      room_phase: async (_io, payload) => { await gate; handled.push((payload as { matchId: string }).matchId); },
    });
    await vi.waitFor(() => expect(redis.get).toHaveBeenCalledTimes(4));

    let stopped = false;
    const done = drainRealtimeTimerScheduler().then(() => { stopped = true; });
    // The waiting ones go back at once (a failed try is repeated), however long the running ones take.
    await vi.waitFor(() => expect(back).toHaveLength(1), 3_000);
    expect(back[0]!.members).toEqual(members.slice(4));
    expect(back[0]!.keys).toHaveLength(1 + 2 * 16);
    expect(stopped).toBe(false);
    open();
    await done;
    expect(handled.sort()).toEqual(['m0', 'm1', 'm2', 'm3']);
  });

  it('tries a failed deadline again without replacing a newer one', async () => {
    vi.useFakeTimers();
    try {
      let popped = false;
      redis.eval.mockImplementation(async (script: string) => {
        if (!script.includes('ZRANGEBYSCORE') || popped) return [];
        popped = true;
        return ['room_phase:m0'];
      });
      redis.get.mockResolvedValue(JSON.stringify({ kind: 'room_phase', matchId: 'm0', phaseToken: 1 }));
      startRealtimeTimerScheduler({} as never, { room_phase: async () => { throw new Error('busy'); } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(redis.zAdd).toHaveBeenCalledWith('realtime:timers', [expect.objectContaining({ value: 'room_phase:m0' })], { NX: true });
    } finally { await drainRealtimeTimerScheduler(); vi.useRealTimers(); }
  });

  it('keeps trying to hand back while Redis is away for longer', async () => {
    vi.useFakeTimers();
    try {
      let tries = 0; let popped = false; const back: string[][] = [];
      redis.eval.mockImplementation(async (script: string, options: { arguments: string[] }) => {
        if (script.includes('"NX"')) { tries += 1; if (tries <= 12) throw new Error('redis away'); back.push(options.arguments.slice(1)); return 1; }
        if (!script.includes('ZRANGEBYSCORE') || popped) return [];
        popped = true;
        return Array.from({ length: 6 }, (_, i) => `room_phase:m${i}`);
      });
      redis.get.mockImplementation(async (key: string) => JSON.stringify({ kind: 'room_phase', matchId: key.split(':').at(-1), phaseToken: 1 }));
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      startRealtimeTimerScheduler({} as never, { room_phase: async () => { await gate; } });
      await vi.advanceTimersByTimeAsync(0);
      const done = drainRealtimeTimerScheduler();
      open();
      await vi.advanceTimersByTimeAsync(60_000);
      await done;
      expect(back).toEqual([['room_phase:m4', 'room_phase:m5']]);
    } finally { vi.useRealTimers(); }
  });
});
