import { readFile } from 'node:fs/promises';
import { getHeapStatistics } from 'node:v8';
import { logger } from './logger.js';
import { constants, createHistogram, monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import type { RequestHandler } from 'express';

type Pool = { queued: number; timeouts: number };
type Client = {
  isReady: boolean;
  hSet(key: string, field: string, value: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
};
type Sample = {
  id: string;
  at: number;
  uptime: number;
  steal: number | null;
  loop: number;
  max: number;
  startup: number;
  n: number;
  http: number;
  queue: number;
  timeouts: number;
  gc: number;
};

let snapshot: Sample[] | undefined;
export const replicaSnapshot = () => snapshot;

export function cpuTicks(stat: string) {
  const values = stat.split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
  if (values.length !== 8 || values.some((n) => !Number.isFinite(n))) return null;
  // Guest counters beyond steal already contribute to user and nice.
  return { total: values.reduce((a, b) => a + b, 0), stolen: values[7] };
}
async function readCpu() {
  try {
    return cpuTicks(await readFile('/proc/stat', 'utf8'));
  } catch {
    return null;
  }
}
export function stealPercent(a: ReturnType<typeof cpuTicks>, b: ReturnType<typeof cpuTicks>) {
  if (!a || !b || b.total <= a.total || b.stolen < a.stolen) return null;
  return Math.round((10000 * (b.stolen - a.stolen)) / (b.total - a.total)) / 100;
}

// Linux reports cumulative nanoseconds running and runnable but waiting for a CPU
// for this thread. /proc/stat steal is host-wide and cannot answer that question.
export function schedulerSample(raw: string) {
  const [running, waiting] = raw.trim().split(/\s+/).map(Number);
  if (![running, waiting].every(n => Number.isFinite(n) && n >= 0) || !running) return null;
  return { running, waiting };
}

async function readScheduler() {
  try {
    return schedulerSample(await readFile('/proc/self/schedstat', 'utf8'));
  } catch {
    return null;
  }
}

type Scheduler = ReturnType<typeof schedulerSample>;
export function schedulerDelta(a: Scheduler, b: Scheduler) {
  if (!a || !b || b.running < a.running || b.waiting < a.waiting) return null;
  return {
    runningMs: Math.round((b.running - a.running) / 1e6),
    runnableWaitMs: Math.round((b.waiting - a.waiting) / 1e6),
  };
}

export function parseCgroupCpuStat(raw: string) {
  let nrThrottled: number | null = null;
  let throttledUsec: number | null = null;
  for (const line of raw.split('\n')) {
    const [key, val] = line.trim().split(/\s+/);
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) continue;
    if (key === 'nr_throttled') nrThrottled = num;
    else if (key === 'throttled_usec') throttledUsec = num;
  }
  if (nrThrottled === null || throttledUsec === null) return null;
  return { nrThrottled, throttledUsec };
}

type CgroupCpuStat = ReturnType<typeof parseCgroupCpuStat>;
export function cgroupThrottleDelta(a: CgroupCpuStat, b: CgroupCpuStat) {
  if (!a || !b || b.nrThrottled < a.nrThrottled || b.throttledUsec < a.throttledUsec) return null;
  return {
    nrThrottled: b.nrThrottled - a.nrThrottled,
    throttledMs: Math.round((b.throttledUsec - a.throttledUsec) / 1000),
  };
}

async function readCgroupCpuStat() {
  try {
    return parseCgroupCpuStat(await readFile('/sys/fs/cgroup/cpu.stat', 'utf8'));
  } catch {
    return null;
  }
}

export function monitorReplicas(client: () => Client | null, pool: () => Pool): RequestHandler {
  const id = process.env.RAILWAY_REPLICA_ID;
  const deploy = process.env.RAILWAY_DEPLOYMENT_ID;
  if (!id || !deploy) return (_req, _res, next) => next();
  const key = 'quizball:replicas:v1:' + deploy;
  const http = createHistogram();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let majorCollections = 0, gcMs = 0;
  let heapAfterMajorGcMiB: number | null = null;
  // Why a full clean-up began. V8 starts one when the heap has grown enough, or, however much room the heap has, when native
  // memory (buffers, typed arrays) stands 64 MB above its lowest point since the last one. Both levels when marking began and
  // after the clean-up tell which; the flag says that native memory asked before it ended.
  const levels = () => { const now = getHeapStatistics(); return { heapMiB: Math.round(now.used_heap_size / 1048576), nativeMiB: Math.round(now.external_memory / 1048576) }; };
  let majorGc: { began?: ReturnType<typeof levels>; ended?: ReturnType<typeof levels>; nativeAsked?: boolean } | null = null;
  let gc = 0,
    startup = 0,
    lastTimeouts = 0,
    sampling = false,
    publishingRedis = false;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gc = Math.max(gc, Math.round(entry.duration));
      gcMs += entry.duration;
      const detail = (entry as { detail?: { kind: number; flags?: number } }).detail;
      if (detail?.kind === constants.NODE_PERFORMANCE_GC_INCREMENTAL) majorGc = { ...majorGc, began: levels() };
      if (detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR) {
        majorCollections++;
        majorGc = { ...majorGc, ended: levels(), nativeAsked: Boolean((detail.flags ?? 0) & constants.NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY) };
        heapAfterMajorGcMiB = Math.round(getHeapStatistics().used_heap_size / 1048576);
      }
    }
  });
  observer.observe({ entryTypes: ['gc'] });
  let previous = readCpu();
  let scheduler = readScheduler();
  let cgroupPrev = readCgroupCpuStat();
  let lastSample = performance.now();
  const publishToRedis = async (db: Client, sample: Sample) => {
    try {
      await db.hSet(key, id, JSON.stringify(sample));
      await db.expire(key, 180);
      const rows = await db.hGetAll(key);
      snapshot = Object.values(rows)
        .map((s) => JSON.parse(s) as Sample)
        .filter((r) => Date.now() - r.at < 180000);
    } catch {
      /* Stale timestamps are detected independently. Never interrupt gameplay. */
    } finally {
      publishingRedis = false;
    }
  };
  const publish = async () => {
    if (sampling) return;
    sampling = true;
    let sample: Sample | null = null;
    try {
      const cpu = readCpu();
      const current = readScheduler();
      const cgroupCurrent = readCgroupCpuStat();
      const thread = schedulerDelta(await scheduler, await current);
      scheduler = current;
      const steal = stealPercent(await previous, await cpu);
      previous = cpu;
      const cgroup = cgroupThrottleDelta(await cgroupPrev, await cgroupCurrent);
      cgroupPrev = cgroupCurrent;
      const uptime = Math.floor(process.uptime());
      const max = Math.round(loop.max / 1e6);
      if (uptime <= 60) startup = Math.max(startup, max);
      const p = pool();
      sample = {
        id,
        at: Date.now(),
        uptime,
        steal,
        max,
        startup,
        gc,
        loop: Math.round(loop.percentile(99) / 1e6),
        n: http.count,
        http: http.count ? http.percentile(99) : 0,
        queue: p.queued,
        timeouts: Math.max(0, p.timeouts - lastTimeouts),
      };
      const now = performance.now();
      const heap = getHeapStatistics();
      // Emit every 15s window locally regardless of Redis availability or hung Redis publishes.
      logger.info({
        replica: id.slice(0, 8), windowMs: Math.round(now - lastSample),
        httpP99Ms: sample.http, requests: sample.n, loopMaxMs: max, steal,
        thread, cgroup, gcMaxMs: gc, gcTotalMs: Math.round(gcMs), majorCollections,
        heapUsedMiB: Math.round(heap.used_heap_size / 1048576),
        heapAfterMajorGcMiB, majorGc,
        nativeMiB: Math.round(heap.external_memory / 1048576),
        arrayBuffersMiB: Math.round(process.memoryUsage().arrayBuffers / 1048576),
        heapLimitMiB: Math.round(heap.heap_size_limit / 1048576),
        queue: sample.queue, timeouts: sample.timeouts,
      }, 'Replica latency sample');
      lastSample = now;
      gcMs = majorCollections = 0;
      heapAfterMajorGcMiB = null;
      majorGc = null;
      lastTimeouts = p.timeouts;
      loop.reset();
      http.reset();
      gc = 0;
    } catch {
      /* Never interrupt gameplay. */
    } finally {
      sampling = false;
    }
    const db = client();
    if (sample && db?.isReady && !publishingRedis) {
      publishingRedis = true;
      void publishToRedis(db, sample);
    }
  };
  setInterval(() => void publish(), 15000).unref();
  return (req, res, next) => {
    if (!req.url.startsWith('/health') && !req.url.startsWith('/socket.io')) {
      const start = performance.now();
      res.once('finish', () => http.record(Math.max(1, Math.round(performance.now() - start))));
    }
    next();
  };
}
