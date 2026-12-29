import { Session } from 'node:inspector';
import { parentPort, workerData } from 'node:worker_threads';
import { describeStall, type CpuProfile } from './stall-profile.js';

/** Watches the main thread from outside it: the main thread cannot look at a clock while it stands still. */
const { beat, stallMs, sampleUs, rotateMs, maxReports } = workerData as {
  beat: SharedArrayBuffer; stallMs: number; sampleUs: number; rotateMs: number; maxReports: number;
};
const lastBeat = new Float64Array(beat);
const session = new Session();
const post = <T>(method: string, params?: object) => new Promise<T>((resolve, reject) => {
  session.post(method, params, (error, result) => { if (error) reject(error); else resolve(result as T); });
});
const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function watch(): Promise<void> {
  session.connectToMainThread();
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: sampleUs });
  for (let reports = 0; reports < maxReports;) {
    await post('Profiler.start');
    const startedAt = Date.now();
    let longest = 0;
    let recovered = false;
    // A recording is thrown away now and then, so it never grows large.
    while (!recovered && Date.now() - startedAt < rotateMs) {
      await pause(50);
      const silent = Date.now() - lastBeat[0];
      if (silent >= stallMs) longest = Math.max(longest, silent);
      else recovered = longest > 0;
    }
    const { profile } = await post<{ profile: CpuProfile }>('Profiler.stop');
    if (recovered) {
      reports += 1;
      parentPort?.postMessage({ stoppedMs: Math.round(longest), ...describeStall(profile, longest) });
    }
  }
  await post('Profiler.disable');
  session.disconnect();
}

// An answer still on its way from the inspector does not keep a thread alive: without this it ends before its first recording.
const awake = setInterval(() => undefined, 60_000);
watch().catch((error: unknown) => { parentPort?.postMessage({ failed: String(error) }); }).finally(() => clearInterval(awake));
