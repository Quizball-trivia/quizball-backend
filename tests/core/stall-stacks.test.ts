import { expect, it } from 'vitest';
import { describeStall } from '../../src/core/stall-stacks.js';

const stack = (...lines: string[]) => ['Error', '    at <anonymous>:1:90', '    at <anonymous>:1:200', ...lines.map((line) => `    at ${line}`)].join('\n');

it('names the innermost function and our own functions around it, without what is not ours', () => {
  const stall = describeStall([
    stack('compare (file:///app/dist/modules/names/sort.js:4:9)', 'Array.sort (<anonymous>)', 'refreshNames (file:///app/dist/modules/names/names.js:10:3)', 'listOnTimeout (node:internal/timers:581:17)'),
    stack('Object.parse (/app/node_modules/zod/lib/types.js:7:1)', 'async refreshNames (file:///app/dist/modules/names/names.js:12:3)', 'file:///app/dist/main.js:3:1'),
  ]);
  expect(stall.looks).toBe(2);
  expect(stall.inside).toEqual(['50% compare names/sort.js:4', '50% Object.parse lib/types.js:7']);
  expect(stall.under).toEqual(['50% compare names/sort.js:4', '50% refreshNames names/names.js:10', '50% refreshNames names/names.js:12', '50% (anonymous) dist/main.js:3']);
  expect(stall.stack).toEqual(['compare names/sort.js:4', 'refreshNames names/names.js:10']);
});

it('says so when nothing answered', () => {
  expect(describeStall([])).toEqual({ looks: 0, inside: [], under: [], stack: [] });
});
