import { describe, it, expect, vi } from 'vitest';
import { schedulerDelta, schedulerSample, cpuTicks, stealPercent, monitorReplicas, replicaSnapshot } from '../src/core/replica-monitor.js';
import { logger } from '../src/core/logger.js';
import { EventEmitter } from 'node:events';

describe('replica monitoring', () => {
  it('excludes guest ticks and handles missing or reset counters', () => {
    const a = cpuTicks('cpu 1 2 3 4 5 6 7 8 20 10');
    const b = cpuTicks('cpu 1 2 3 96 5 6 7 16 70 55');
    expect(stealPercent(a, b)).toBe(8);
    expect(stealPercent(b, a)).toBeNull();
    expect(stealPercent(a, cpuTicks('cpu bad'))).toBeNull();
  });
  it('publishes to an expiring deployment hash, survives a failed write and reports HTTP latency', async () => {
    vi.stubEnv('RAILWAY_REPLICA_ID', 'test');
    vi.stubEnv('RAILWAY_DEPLOYMENT_ID', 'build');
    const spy = vi.spyOn(global, 'setInterval');
    const logs = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const data: Record<string, string> = {};
    const client = {
      isReady: true,
      hSet: vi
        .fn(async (_key: string, id: string, row: string) => {
          data[id] = row;
          return 1;
        })
        .mockRejectedValueOnce(Error('test')),
      expire: vi.fn(async () => true),
      hGetAll: async () => data,
    };
    try {
      const handler = monitorReplicas(
        () => client,
        () => ({ queued: 6, timeouts: 0 }),
      );
      const tick = spy.mock.calls.at(-1)![0] as () => void;
      const res = new EventEmitter();
      tick();
      await vi.waitFor(() => expect(client.hSet).toHaveBeenCalledTimes(1));
      handler({ url: '/api/v1/status' } as never, res as never, () => {});
      res.emit('finish');
      tick();
      await vi.waitFor(() => expect(replicaSnapshot()?.[0]).toMatchObject({ id: 'test', queue: 6, n: 1 }));
      expect(logs).toHaveBeenCalledWith(expect.objectContaining({
        replica: 'test', gcTotalMs: expect.any(Number), majorCollections: expect.any(Number),
        heapUsedMiB: expect.any(Number), heapLimitMiB: expect.any(Number),
      }), 'Replica latency sample');
      expect(client.expire).toHaveBeenCalledWith('quizball:replicas:v1:build', 180);
    } finally {
      logs.mockRestore();
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe('main thread scheduler counters', () => {
  it('separates runnable wait from execution time and ignores scheduler slice count', () => {
    const a = schedulerSample('150000000 5000000 42\n');
    const b = schedulerSample('  153000000 105000000  91\n');
    expect(schedulerDelta(a, b)).toEqual({ runningMs: 3, runnableWaitMs: 100 });
    expect(schedulerDelta(b, a)).toBeNull();
    expect(schedulerDelta(null, b)).toBeNull();
    for (const raw of ['0 0 0', '123', '123 -1', 'bad 99']) expect(schedulerSample(raw)).toBeNull();
  });
});
