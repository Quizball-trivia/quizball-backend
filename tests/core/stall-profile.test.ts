import { expect, it } from 'vitest';
import { describeStall, type CpuProfile } from '../../src/core/stall-profile.js';

const frame = (functionName: string, url = '', lineNumber = 0) => ({ functionName, url, lineNumber });

it('names the function that held the server up, and the timer it ran under, and leaves out what came before', () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2, 4, 5] },
      { id: 2, callFrame: frame('refreshNames', 'file:///app/dist/modules/names/names.js', 9), children: [3] },
      { id: 3, callFrame: frame('sort', 'node:internal/sort', 1) },
      { id: 4, callFrame: frame('earlier', 'file:///app/dist/modules/other/other.js', 1) },
      { id: 5, callFrame: frame('(idle)') },
    ],
    startTime: 0, endTime: 10_000_000,
    samples: [4, 5, 3, 2], timeDeltas: [5_000_000, 3_900_000, 900_000, 100_000],
  };
  const stall = describeStall(profile, 1_000);
  expect(stall.busiest).toEqual(['90% sort node:internal/sort:2', '10% refreshNames names/names.js:10']);
  expect(stall.under).toEqual(['100% refreshNames names/names.js:10']);
});

it('says nothing about an empty recording', () => {
  expect(describeStall({ nodes: [], startTime: 0, endTime: 0 }, 1_000)).toEqual({ busiest: [], under: [] });
});
