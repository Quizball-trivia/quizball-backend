import { expect, it } from 'vitest';
import { finishIndex, sortedByText, sortedRuns } from '../src/core/index-build.js';
import { buildDirectory, loadDirectoryIndex } from '../src/modules/tenable/tenable.identify.js';
import { buildArabicIndex, buildUniverse, buildGreekIndex, buildRussianIndex, loadPlayerIndex } from '../src/modules/footballers/footballers.universe.js';

it('preserves stable ties across uneven runs', () => {
  const items = Array.from({ length: 17843 }, (_, i) => ({ i, key: (i * 29) % 187 }));
  const compare = (a: typeof items[number], b: typeof items[number]) => a.key - b.key;
  expect(finishIndex(sortedRuns([...items], compare))).toEqual(items.sort(compare));
});

it('sorts by text as one plain sort does: short ones, equal ones, any script', () => {
  const letters = ['a', 'b', ' ', 'я', 'ა', '😀', ''];
  const items = Array.from({ length: 20_011 }, (_, i) => ({ i, text: [i, i >> 2, i >> 5, i >> 7, i >> 9].map((n) => letters[(n * 31) % 7]).join('') }));
  const plain = [...items].sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  expect(finishIndex(sortedByText(items, ({ text }) => text))).toEqual(plain);
});

it('never copies more than a slice at once, also when all begin alike', () => {
  const items = Array.from({ length: 20_000 }, (_, i) => `moh${i}`);
  const most = (steps: Generator<void, string[]>) => { let n = 0; while (!steps.next().done) n++; return n; };
  const sortOnly = most(sortedRuns([...items], (a, b) => (a < b ? -1 : 1)));
  expect(most(sortedByText(items, (text) => text))).toBe(sortOnly + 2 * Math.floor(items.length / 4096));
});

it.each(['latin', 'greek', 'cyrillic', 'arabic'] as const)('yields to sockets and preserves %s indexes', async (alphabet) => {
  const name = { arabic: 'محمد صلاح', latin: 'Alvaro Costa', greek: 'Νικος Κοστα', cyrillic: 'Иван Коста' }[alphabet];
  const game = name.split(' ')[1];
  const rows = Array.from({ length: 700 }, (_, i) => ({
    pid: String(i), eid: String(i), name, known: game, game, aliases: [game, name], qualifier: null, fame: i % 100,
  }));
  let turns = 0;
  const heartbeat = () => { if (++turns < 3) setImmediate(heartbeat); };
  setImmediate(heartbeat);
  const [d, u] = await Promise.all([loadDirectoryIndex('player', 'test', rows, alphabet), loadPlayerIndex('test', rows, alphabet)]);
  expect(turns).toBe(3);
  const expected = buildDirectory('player', 'test', rows, alphabet);
  const original = {arabic: buildArabicIndex, latin: buildUniverse, greek: buildGreekIndex, cyrillic: buildRussianIndex}[alphabet]('test', rows);
  expect(d.identify(name)).toEqual(expected.identify(name));
  expect(d.suggest(game, 5)).toEqual(expected.suggest(game, 5));
  expect(d.tailHolders?.(game)).toEqual(expected.tailHolders?.(game));
  expect(u.named(game)).toEqual(original.named(game));
  expect(u.starting(u.starts('5')[0])).toEqual(original.starting(original.starts('5')[0]));
});

it('keeps both ends, adjacent swaps, minimum length and fame order in typo lookup', () => {
  const rows = ['abcdef', 'abcdef', 'abcde'].map((name, i) => ({
    pid: String(i), name, game: name, fame: i, aliases: [],
  }));
  const u = buildUniverse('test', rows);
  for (const typo of ['xbcdef', 'bacdef', 'abcedf', 'abcxef', 'xabcdef', 'abcdefx']) {
    expect(u.resolve(typo)).toEqual(['1', '0']);
  }
  expect(u.resolve('abcdex')).toEqual(['2', '1', '0']);
  expect(u.resolve('abcdf')).toEqual([]);
  expect(u.resolve('xbcdez')).toEqual([]);
});
