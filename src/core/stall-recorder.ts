import { Worker } from 'node:worker_threads';
import { logger } from './logger.js';

export interface StallRecorderOptions { stallMs?: number; sampleUs?: number; rotateMs?: number; maxReports?: number; onReport?: (report: Record<string, unknown>) => void }

/**
 * Names the function that made this server stand still. A stop of `stallMs` or more is logged with where the time went
 * (function names and lines only, never data), at most `maxReports` times in the life of a process; then it switches
 * itself off. Any failure of its own ends it and leaves the server alone.
 */
export function startStallRecorder({ stallMs = 700, sampleUs = 10_000, rotateMs = 5 * 60_000, maxReports = 25, onReport }: StallRecorderOptions = {}): () => Promise<void> {
  const beat = new SharedArrayBuffer(8);
  const lastBeat = new Float64Array(beat);
  lastBeat[0] = Date.now();
  const beating = setInterval(() => { lastBeat[0] = Date.now(); }, 50);
  beating.unref();
  const stop = async () => { clearInterval(beating); await worker.terminate(); };
  const worker = new Worker(new URL('./stall-recorder.worker.js', import.meta.url), {
    workerData: { beat, stallMs, sampleUs, rotateMs, maxReports }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  worker.unref();
  worker.on('message', (report: Record<string, unknown>) => {
    if (report.failed) logger.warn(report, 'Stall recorder stopped');
    else logger.warn(report, 'Server stood still');
    onReport?.(report);
  });
  worker.on('error', (error) => { clearInterval(beating); logger.warn({ err: error }, 'Stall recorder stopped'); });
  worker.on('exit', () => clearInterval(beating));
  return stop;
}
