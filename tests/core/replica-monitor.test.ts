import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const loggerInfo = vi.hoisted(() => vi.fn());
vi.mock('../../src/core/logger.js', () => ({
  logger: { info: loggerInfo, warn: vi.fn(), error: vi.fn() },
}));

import { cgroupThrottleDelta, monitorReplicas, parseCgroupCpuStat } from '../../src/core/replica-monitor.js';

describe('replica monitor telemetry', () => {
  const prevReplica = process.env.RAILWAY_REPLICA_ID;
  const prevDeploy = process.env.RAILWAY_DEPLOYMENT_ID;

  beforeEach(() => {
    loggerInfo.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (prevReplica === undefined) delete process.env.RAILWAY_REPLICA_ID;
    else process.env.RAILWAY_REPLICA_ID = prevReplica;
    if (prevDeploy === undefined) delete process.env.RAILWAY_DEPLOYMENT_ID;
    else process.env.RAILWAY_DEPLOYMENT_ID = prevDeploy;
  });

  it('parses cgroup v2 cpu.stat throttling and handles resets/missing safely', () => {
    const a = parseCgroupCpuStat('usage_usec 1000\nnr_throttled 10\nthrottled_usec 250000\n');
    const b = parseCgroupCpuStat('usage_usec 2000\nnr_throttled 14\nthrottled_usec 700000\n');
    expect(cgroupThrottleDelta(a, b)).toEqual({ nrThrottled: 4, throttledMs: 450 });
    expect(cgroupThrottleDelta(null, b)).toBeNull();
    expect(cgroupThrottleDelta(b, a)).toBeNull();
    expect(parseCgroupCpuStat('usage_usec 1000\n')).toBeNull();
  });

  it('emits every 15s window locally even when Redis is unavailable or hung on hSet', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    process.env.RAILWAY_REPLICA_ID = 'rep-12345678';
    process.env.RAILWAY_DEPLOYMENT_ID = 'dep-1';

    // Simulate a ready Redis client whose hSet hangs forever: local sampling must NOT stall!
    const hungRedis = {
      isReady: true,
      hSet: vi.fn(() => new Promise<number>(() => undefined)),
      expire: vi.fn(async () => 1),
      hGetAll: vi.fn(async () => ({})),
    };
    monitorReplicas(() => hungRedis, () => ({ queued: 0, timeouts: 0 }));

    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000);
      // On Linux, /proc and /sys/fs/cgroup reads complete asynchronously on libuv; wait for each sample to finish.
      await vi.waitFor(() => {
        expect(loggerInfo.mock.calls.length).toBeGreaterThanOrEqual(i + 1);
      }, { timeout: 2_000, interval: 10 });
    }

    expect(loggerInfo.mock.calls.length).toBeGreaterThanOrEqual(3);
    // Only one hung Redis publish should be in flight at a time.
    expect(hungRedis.hSet).toHaveBeenCalledTimes(1);
    const firstPayload = loggerInfo.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstPayload.heapAfterMajorGcMiB).toBeNull();
    expect(firstPayload).toHaveProperty('cgroup');
    expect(firstPayload.nativeMiB).toEqual(expect.any(Number));
    expect(firstPayload.arrayBuffersMiB).toEqual(expect.any(Number));
  });
});
