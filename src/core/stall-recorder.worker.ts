import { Session } from 'node:inspector';
import { parentPort, workerData } from 'node:worker_threads';
import { describeStall } from './stall-stacks.js';

/** Watches the main thread from outside it: the main thread cannot look at a clock while it stands still. */
const { beat, noticeMs, stallMs, maxReports } = workerData as { beat: SharedArrayBuffer; noticeMs: number; stallMs: number; maxReports: number };
const LOOK_MS = 50;
const MAX_LOOKS = 40;
/** After a report the next one waits, so a bad minute costs a handful of reports, not hundreds. */
const REST_MS = 10_000;
/**
 * Run by the main thread on top of whatever holds it up, so the stack it sees is that. It formats the stack itself: the
 * process's own hooks for that (tracing, source maps) must not run in the middle of interrupted code. It puts back what
 * it changed and never throws. A name holding one of the separators gets an @ there, which no code name has: it is hidden.
 */
const WHERE = `(() => {
  const limit = Error.stackTraceLimit, hook = Error.prepareStackTrace;
  try {
    Error.stackTraceLimit = 60;
    Error.prepareStackTrace = (_, frames) => frames.map((f) => (f.getFunctionName() || '').split('|').join('@').split('\\n').join('@') + '|' + (f.getFileName() || '').split('|').join('@').split('\\n').join('@') + '|' + f.getLineNumber()).join('\\n');
    return String(new Error().stack);
  } catch { return ''; } finally { Error.prepareStackTrace = hook; Error.stackTraceLimit = limit; }
})()`;
/** Written by the main thread (stall-recorder.ts): the time of its last beat, then its last stops as pairs of beginning and length. */
const beats = new Float64Array(beat);
function stopFrom(beganAt: number): number | null {
  for (let at = 1; at < beats.length; at += 2) if (beats[at] === beganAt) return Math.round(beats[at + 1]);
  return null;
}
const session = new Session();
const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
const ask = () => new Promise<string | null>((resolve) => {
  session.post('Runtime.evaluate', { expression: WHERE, returnByValue: true, silent: true }, (error, answer) => {
    const value: unknown = error ? null : answer.result.value;
    resolve(typeof value === 'string' ? value : null);
  });
});

/**
 * Asks only while the server stands still, never while it runs. Not with the CPU profiler: starting that walks the
 * whole heap (3 s at 4 GB) and would itself hold the games up.
 */
async function watch(): Promise<void> {
  session.connectToMainThread();
  for (let reports = 0; reports < maxReports;) {
    await pause(LOOK_MS);
    const stuckAt = beats[0];
    if (Date.now() - stuckAt < noticeMs) continue;
    const stacks: string[] = [];
    let noAnswerMs = 0;
    // One question at a time: while native code runs none is answered, and they must not pile up.
    for (let looks = 0; looks < MAX_LOOKS && beats[0] === stuckAt; looks += 1) {
      const askedAt = Date.now();
      const stack = await ask();
      noAnswerMs = Math.max(noAnswerMs, Date.now() - askedAt);
      if (stack && beats[0] === stuckAt) stacks.push(stack);
      await pause(LOOK_MS);
    }
    while (beats[0] === stuckAt) await pause(LOOK_MS);
    // Not found: the beat came after all, and this thread was the one that was late.
    const stoppedMs = stopFrom(stuckAt) ?? 0;
    if (stoppedMs < stallMs) continue;
    reports += 1;
    parentPort?.postMessage({ stoppedMs, noAnswerMs, ...describeStall(stacks) });
    await pause(REST_MS);
  }
  session.disconnect();
}

// An answer still on its way from the inspector does not keep a thread alive: without this it would end early.
const awake = setInterval(() => undefined, 60_000);
watch().catch((error: unknown) => { parentPort?.postMessage({ failed: String(error) }); }).finally(() => clearInterval(awake));
