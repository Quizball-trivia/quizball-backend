import { Worker } from 'node:worker_threads';
import { logger } from './logger.js';

export interface StallRecorderOptions { noticeMs?: number; stallMs?: number; maxReports?: number; onReport?: (report: Record<string, unknown>) => void }

/**
 * Names the function that made this server stand still. A stop of `stallMs` or more is logged with where the time went
 * (function names and lines only, never data), at most `maxReports` times in the life of a process; then it switches
 * itself off. Any failure of its own ends it and leaves the server alone.
 */
export function startStallRecorder({ noticeMs = 250, stallMs = 600, maxReports = 25, onReport }: StallRecorderOptions = {}): () => Promise<void> {
  // The time of the last beat, and the length of the last stop: measured here, since the watcher may itself wake up late.
  const beat = new SharedArrayBuffer(16);
  const beats = new Float64Array(beat);
  beats[0] = Date.now();
  const beating = setInterval(() => {
    const now = Date.now();
    if (now - beats[0] >= noticeMs) beats[1] = now - beats[0];
    beats[0] = now;
  }, 50);
  beating.unref();
  let worker: Worker;
  try {
    worker = new Worker(new URL('./stall-recorder.worker.js', import.meta.url), { workerData: { beat, noticeMs, stallMs, maxReports }, execArgv: [] });
  } catch (error) {
    clearInterval(beating);
    logger.warn({ err: error }, 'Stall recorder could not start');
    return async () => undefined;
  }
  worker.on('message', (report: Record<string, unknown>) => {
    if (report.failed) logger.warn(report, 'Stall recorder stopped');
    else logger.warn(report, 'Server stood still');
    onReport?.(report);
  });
  worker.on('error', (error) => { clearInterval(beating); logger.warn({ err: error }, 'Stall recorder stopped'); });
  worker.on('exit', () => clearInterval(beating));
  // After the listeners: adding one makes the thread count again as a reason to keep the process open.
  worker.unref();
  return async () => { clearInterval(beating); await worker.terminate(); };
}
