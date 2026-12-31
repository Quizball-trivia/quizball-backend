import { expect, it } from 'vitest';
import { describeStall } from '../../src/core/stall-stacks.js';

it('names the innermost function and our own functions around it, without what is not ours', () => {
  const stall = describeStall([
    ['||1', 'compare|file:///app/dist/modules/names/sort.js|4', 'sort||null', 'refreshNames|file:///app/dist/modules/names/names.js|10', 'listOnTimeout|node:internal/timers|581'].join('\n'),
    ['||1', 'parse|/app/node_modules/zod/lib/types.js|7', 'refreshNames|file:///app/dist/modules/names/names.js|12', '|file:///app/dist/main.js|3'].join('\n'),
  ]);
  expect(stall.looks).toBe(2);
  expect(stall.inside).toEqual(['50% compare names/sort.js:4', '50% parse lib/types.js:7']);
  expect(stall.under).toEqual(['50% compare names/sort.js:4', '50% refreshNames names/names.js:10', '50% refreshNames names/names.js:12', '50% (anonymous) dist/main.js:3']);
  expect(stall.stack).toEqual(['compare names/sort.js:4', 'refreshNames names/names.js:10']);
});

it('does not write down a name that is not code', () => {
  expect(describeStall(['player.someone@example.test|file:///app/dist/a/b.js|1']).inside).toEqual(['100% (name hidden) a/b.js:1']);
  for (const address of ['file:///app/dist/a/b.js?for=someone@example.test|1', 'data:text/javascript,someone@example.test|1', 'data:text/javascript,//someone@example.test/part.js|1']) {
    expect(describeStall([`load|${address}`]).inside).toEqual(['100% load (file hidden):1']);
  }
  expect(describeStall(['load|data:text/javascript,a|someone@example.test']).inside).toEqual(['100% load (file hidden):?']);
  expect(describeStall(['tick|node:internal/timers|5']).inside).toEqual(['100% tick node:internal/timers:5']);
  expect(describeStall(['onclose|node:internal/streams/end-of-stream|162']).inside).toEqual(['100% onclose streams/end-of-stream:162']);
});

it('says so when nothing answered', () => {
  expect(describeStall([])).toEqual({ looks: 0, inside: [], under: [], stack: [] });
});
