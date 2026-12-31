import { expect, it } from 'vitest';
import { describeMemory, startMemoryRecorder } from '../../src/core/memory-recorder.js';

const node = (functionName: string, url: string, lineNumber: number, selfSize: number, children: never[] | ReturnType<typeof node>[] = []) =>
  ({ callFrame: { functionName, scriptId: '1', url, lineNumber, columnNumber: 0 }, selfSize, id: 1, children }) as never;

it('counts memory for our own functions, innermost first, and hides a name that is not code', () => {
  const found = describeMemory(node('(root)', '', -1, 0, [
    node('loadLists', 'file:///app/dist/modules/names/lists.js', 9, 0, [
      node('parse', '', 0, 3 * 1024 * 1024),
      node('fold', 'file:///app/dist/modules/names/fold.js', 4, 1024 * 1024),
    ]),
    node('onData', '/app/node_modules/postgres/src/connection.js', 1, 2 * 1024 * 1024),
    node('someone@example.test', 'file:///app/dist/a/b.js', 0, 512 * 1024),
  ]));
  expect(found.totalMiB).toBe(7);
  expect(found.top).toEqual([
    '3.0 MiB loadLists names/lists.js:10',
    '2.0 MiB onData src/connection.js:2',
    '1.0 MiB fold names/fold.js:5 < loadLists names/lists.js:10',
    '0.5 MiB (name hidden) a/b.js:1',
  ]);
});

it('names what is kept, then what is new, kept or not', async () => {
  const kept: unknown[] = [];
  const passing: unknown[] = [];
  const stays: unknown[] = [];
  function fillStays() { for (let i = 0; i < 200_000; i += 1) stays.push({ i, text: `stays ${i}` }); }
  function fillKept() { for (let i = 0; i < 200_000; i += 1) kept.push({ i, text: `kept ${i}` }); }
  function fillPassing() { for (let i = 0; i < 200_000; i += 1) passing.push({ i, text: `passing ${i}` }); }
  const reports: Array<Record<string, unknown>> = [];
  let ended: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { ended = resolve; });
  const stop = startMemoryRecorder({
    keptAtMs: [200, 500], newMs: 600, keptEveryBytes: 16_384, newEveryBytes: 16_384,
    onReport: (report) => { reports.push(report); if (reports.length === 3) ended(); },
  });
  fillKept();
  setTimeout(() => { fillPassing(); fillStays(); passing.length = 0; }, 800);
  const alive = setInterval(() => undefined, 50);
  await done;
  clearInterval(alive);
  stop();
  expect(reports.map((report) => report.kind)).toEqual(['kept', 'kept', 'new']);
  expect(String((reports[0].top as string[]).slice(0, 3))).toContain('fillKept');
  expect(String((reports[1].top as string[]).slice(0, 3))).toContain('fillKept');
  const last = String((reports[2].top as string[]).slice(0, 4));
  expect(last).toContain('fillPassing');
  expect(last).toContain('fillStays');
  expect(last).not.toContain('fillKept');
  expect([kept.length, stays.length]).toEqual([200_000, 200_000]);
}, 20_000);
