import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({ hq: [] as unknown[], asked: 0 }));
vi.mock('postgres', () => ({ default: () => Object.assign(async () => { h.asked += 1; return [{ value: h.hq }]; }, { end: async () => undefined }) }));
const { allowWords } = await import('../../src/modules/questions/broken-words.js');
const { brokenInFiles, brokenNames, dropBroken, stopAt, stopOnBrokenWords } = await import('../../src/modules/questions/check-words.js');

// Invented clubs and names only.
let dir: string;
const put = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
beforeEach(() => { h.hq = []; h.asked = 0; allowWords(null); dir = mkdtempSync(join(tmpdir(), 'words-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true }); });

const day = (ka: string) => JSON.stringify({ day: '2030-01-01', rounds: [{ clues: [{ text: { en: 'I won the cup.', ka } }] }] });

test('a load stops at a broken word and says where it is; a right file passes', async () => {
  put('1.json', day('თასი მოვიგე.'));
  await expect(stopOnBrokenWords(null, dir)).resolves.toBeUndefined();
  const bad = put('2.json', day('თასი moვიგე.'));
  await expect(stopOnBrokenWords(null, dir)).rejects.toThrow(`${bad} rounds[0].clues[0].text.ka: moვიგე`);
  await expect(stopOnBrokenWords(null, undefined, bad)).rejects.toThrow('nothing was loaded');
});

test('a false stop is passed by its word, for this run and that word only', async () => {
  const file = put('1.json', JSON.stringify([{ en: 'One', ka: 'moვიგე' }, { en: 'Two', ka: 'ერთი lunaრა' }]));
  vi.stubEnv('ALLOWED_WORDS', 'moვიგე');
  await expect(stopOnBrokenWords(null, file)).rejects.toThrow(/^1 texts[^]*lunaრა/);
  vi.stubEnv('ALLOWED_WORDS', 'moვიგე, lunaრა');
  await expect(stopOnBrokenWords(null, file)).resolves.toBeUndefined();
  vi.unstubAllEnvs();
  await expect(stopOnBrokenWords(null, file)).rejects.toThrow(/^2 texts/);
});

test('lists of corrections are read too, as JSON, line by line and as a table', () => {
  const files = [
    put('a.json', JSON.stringify([{ lang: 'ka', en: 'I won.', old: 'x', new: 'moვიგე' }])),
    put('b.jsonl', `${JSON.stringify({ locale: 'el', text: 'Βόρtακ' })}\n\n`),
    put('c.tsv', 'lang\ten\tnew\nru\tVortak won.\tВортak победил.\nru\tVortak won.\tВортак победил.\n'),
  ];
  expect(brokenInFiles(files).map((f) => f.words)).toEqual([['moვიგე'], ['Βόρtακ'], ['Вортak']]);
});

test('a file that is no JSON is named without its text', async () => {
  await expect(stopOnBrokenWords(null, put('x.json', '{"answer": Vortak'))).rejects.toThrow(/x\.json: not valid JSON$/);
});

test('a word list or a board whose language stands above its plain words is read in that language', () => {
  const words = (w: string) => ({ lang: 'ka', words: [{ id: 'ka-x', w, football: 'კარი', other: 'სახლი', clues: ['ბურთი', 'ლუნა'] }] });
  const boards = { day: '2030-01-01', boards: { en: { cards: [{ word: 'Gоal', kind: 'us' }] }, el: { cards: [{ word: 'Τέρμα', other: 'Παλeο' }] } } };
  expect(brokenInFiles([put('deck.json', JSON.stringify(words('გოლი')))])).toEqual([]);
  expect(brokenInFiles([put('bad.json', JSON.stringify(words('გoლი'))), put('boards.json', JSON.stringify(boards))]).map((f) => [f.path, f.words])).toEqual([
    ['words[0].w.ka', ['გoლი']], ['boards.en.cards[0].word.en', ['Gоal']], ['boards.el.cards[0].other.el', ['Παλeο']],
  ]);
});

test('every broken text is named at once, over all the files', async () => {
  const [a, b] = [put('1.json', JSON.stringify([{ en: 'One', ka: 'მoვიგე' }, { en: 'Two', ka: 'თაsი' }])), put('2.json', JSON.stringify([{ en: 'Three', ru: 'Лунaра' }]))];
  await expect(stopOnBrokenWords(null, a, b)).rejects.toThrow(/^3 texts[^]*მoვიგე[^]*თაsი[^]*Лунaра/);
});

test('a word a person passed in HQ counts for a load by hand too; a right file does not ask', async () => {
  const file = put('1.json', JSON.stringify([{ en: 'One', ka: 'მoვიგე' }]));
  await expect(stopOnBrokenWords({ kind: 'local' }, file)).rejects.toThrow('მoვიგე');
  h.hq = ['მoვიგე'];
  await expect(stopOnBrokenWords({ kind: 'local' }, file)).resolves.toBeUndefined();
  h.asked = 0;
  await stopOnBrokenWords({ kind: 'local' }, put('2.json', JSON.stringify([{ en: 'One', ka: 'მოვიგე' }])));
  expect(h.asked).toBe(0);
});

test('the names of players are read too', async () => {
  const found = () => brokenNames('players', [{ id: 'p1', names: ['Miron Vortak', 'Vortak'] }, { id: 'p2', names: ['Dorvаn', 'Dorvаn'] }]);
  expect(found()).toEqual([{ file: 'players', path: 'p2', words: ['Dorvаn'] }]);
  await expect(stopAt(null, found)).rejects.toThrow('players p2: Dorvаn');
});

test('a broken translation leaves the store, so that it is asked for again', () => {
  const store = new Map([['the cup', 'თაsი'], ['the goal', 'გოლი']]);
  expect(dropBroken(store, 'ka')).toEqual([expect.stringContaining('"თაsი"')]);
  expect([...store.keys()]).toEqual(['the goal']);
  // A damaged file does not end the run.
  const damaged = new Map<string, any>([['the cup', null], ['a win', 7], ['a draw', ' '], ['the goal', 'გოლი']]);
  expect(dropBroken(damaged, 'ka')).toEqual(['"the cup" no text', '"a win" no text', '"a draw" no text']);
  expect([...damaged.keys()]).toEqual(['the goal']);
});
