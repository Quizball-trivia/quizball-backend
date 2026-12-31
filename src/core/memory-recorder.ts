import { Session, type HeapProfiler } from 'node:inspector';
import { logger } from './logger.js';
import { place } from './stall-stacks.js';

const TOP = 25;
const MIB = 1024 * 1024;
const MINUTE = 60_000;

type Node = HeapProfiler.SamplingHeapProfileNode;
export interface MemoryRecorderOptions {
  /** When, after the start, to write down what is kept. The last one ends that part. */
  keptAtMs?: number[];
  /** How long to watch what is kept for a moment and then thrown away by a full clean-up. */
  passingMs?: number;
  keptEveryBytes?: number;
  passingEveryBytes?: number;
  onReport?: (report: Record<string, unknown>) => void;
}

/** Who asked for the memory: our own functions, innermost first, or the library's when none of ours is on the stack. */
export function describeMemory(head: Node): { totalMiB: number; top: string[] } {
  const sizes = new Map<string, number>();
  let total = 0;
  const open: Array<{ node: Node; stack: readonly string[] }> = [{ node: head, stack: [] }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { functionName, url, lineNumber } = next.node.callFrame;
    const stack = [`${functionName.replaceAll('|', '@')}|${url}|${lineNumber + 1}`, ...next.stack];
    if (next.node.selfSize > 0) {
      const places = stack.map(place).filter((found) => found !== null);
      const own = places.filter((found) => found.own);
      const text = [...new Set((own.length > 0 ? own : places).map((found) => found.text))].slice(0, 5).join(' < ') || '(engine)';
      sizes.set(text, (sizes.get(text) ?? 0) + next.node.selfSize);
      total += next.node.selfSize;
    }
    for (const node of next.node.children) open.push({ node, stack });
  }
  return {
    totalMiB: Math.round(total / MIB),
    top: [...sizes].sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([text, size]) => `${(size / MIB).toFixed(1)} MiB ${text}`),
  };
}

/**
 * Names what fills this server's memory: first what it keeps, from its start on, then what it keeps for a moment only.
 * Function names and lines, never data. Each report costs one full memory clean-up, so there are only a few and the
 * recorder is off unless asked for. Any failure of its own ends it and leaves the server alone.
 */
export function startMemoryRecorder({
  keptAtMs = [20 * MINUTE, 180 * MINUTE], passingMs = 3 * MINUTE, keptEveryBytes = MIB, passingEveryBytes = MIB / 4, onReport,
}: MemoryRecorderOptions = {}): () => void {
  const session = new Session();
  const timers: NodeJS.Timeout[] = [];
  const stop = () => {
    for (const timer of timers) clearTimeout(timer);
    try { session.disconnect(); } catch { /* It was never connected. */ }
  };
  const guarded = (step: () => void) => () => {
    try { step(); } catch (error) { logger.warn({ err: error }, 'Memory recorder stopped'); stop(); }
  };
  const at = (ms: number, step: () => void) => { timers.push(setTimeout(guarded(step), ms).unref()); };
  const report = (kind: 'kept' | 'passing', last: boolean) => {
    const askedAt = Date.now();
    session.post(last ? 'HeapProfiler.stopSampling' : 'HeapProfiler.getSamplingProfile', (error: Error | null, answer: { profile: HeapProfiler.SamplingHeapProfile }) => {
      guarded(() => {
        if (error) throw error;
        const found = { kind, uptimeS: Math.round(process.uptime()), tookMs: Date.now() - askedAt, ...describeMemory(answer.profile.head) };
        logger.info(found, 'What fills the memory');
        onReport?.(found);
      })();
    });
  };
  const sample = (options: HeapProfiler.StartSamplingParameterType & { includeObjectsCollectedByMajorGC?: boolean }) => {
    session.post('HeapProfiler.startSampling', options, (error) => { guarded(() => { if (error) throw error; })(); });
  };
  guarded(() => {
    session.connect();
    sample({ samplingInterval: keptEveryBytes });
    const lastKept = Math.max(...keptAtMs);
    for (const ms of keptAtMs) at(ms, () => report('kept', ms === lastKept));
    at(lastKept + 100, () => sample({ samplingInterval: passingEveryBytes, includeObjectsCollectedByMajorGC: true }));
    at(lastKept + 100 + passingMs, () => { report('passing', true); stop(); });
  })();
  return stop;
}
