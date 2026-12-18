import { readFile } from 'node:fs/promises';
import { createHistogram, monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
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

export function monitorReplicas(client: () => Client | null, pool: () => Pool): RequestHandler {
  const id = process.env.RAILWAY_REPLICA_ID;
  const deploy = process.env.RAILWAY_DEPLOYMENT_ID;
  if (!id || !deploy) return (_req, _res, next) => next();
  const key = 'quizball:replicas:v1:' + deploy;
  const http = createHistogram();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let gc = 0,
    startup = 0,
    lastTimeouts = 0,
    busy = false;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gc = Math.max(gc, Math.round(entry.duration));
  });
  observer.observe({ entryTypes: ['gc'] });
  let previous = readCpu();
  const publish = async () => {
    const db = client();
    if (!db?.isReady || busy) return;
    busy = true;
    try {
      const cpu = readCpu();
      const steal = stealPercent(await previous, await cpu);
      previous = cpu;
      const uptime = Math.floor(process.uptime());
      const max = Math.round(loop.max / 1e6);
      if (uptime <= 60) startup = Math.max(startup, max);
      const p = pool();
      const sample: Sample = {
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
      lastTimeouts = p.timeouts;
      loop.reset();
      http.reset();
      gc = 0;
      await db.hSet(key, id, JSON.stringify(sample));
      await db.expire(key, 180);
      const rows = await db.hGetAll(key);
      snapshot = Object.values(rows)
        .map((s) => JSON.parse(s) as Sample)
        .filter((r) => Date.now() - r.at < 180000);
    } catch {
      /* Stale timestamps are detected independently. Never interrupt gameplay. */
    } finally {
      busy = false;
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
