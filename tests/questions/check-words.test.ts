import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { brokenInFiles, stopOnBrokenWords } from '../../src/modules/questions/check-words.js';

// Invented clubs and names only.
let dir: string;
const put = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'words-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true }); });

const day = (ka: string) => JSON.stringify({ day: '2030-01-01', rounds: [{ clues: [{ text: { en: 'I won the cup.', ka } }] }] });

test('a load stops at a broken word and says where it is; a right file passes', () => {
  put('1.json', day('თასი მოვიგე.'));
  expect(() => stopOnBrokenWords(dir)).not.toThrow();
  const bad = put('2.json', day('თასი moვიგე.'));
  expect(() => stopOnBrokenWords(dir)).toThrow(`${bad} rounds[0].clues[0].text.ka: moვიგე`);
  expect(() => stopOnBrokenWords(undefined, bad)).toThrow('nothing was loaded');
});

test('a false stop is passed by its word, for this run and that word only', () => {
  const file = put('1.json', JSON.stringify([{ en: 'One', ka: 'moვიგე' }, { en: 'Two', ka: 'ერთი lunaრა' }]));
  vi.stubEnv('ALLOWED_WORDS', 'moვიგე');
  expect(() => stopOnBrokenWords(file)).toThrow(/^1 texts[^]*lunaრა/);
  vi.stubEnv('ALLOWED_WORDS', 'moვიგე, lunaრა');
  expect(() => stopOnBrokenWords(file)).not.toThrow();
  vi.unstubAllEnvs();
  expect(() => stopOnBrokenWords(file)).toThrow(/^2 texts/);
});

test('lists of corrections are read too, as JSON, line by line and as a table', () => {
  const files = [
    put('a.json', JSON.stringify([{ lang: 'ka', en: 'I won.', old: 'x', new: 'moვიგე' }])),
    put('b.jsonl', `${JSON.stringify({ locale: 'el', text: 'Βόρtακ' })}\n\n`),
    put('c.tsv', 'lang\ten\tnew\nru\tVortak won.\tВортak победил.\nru\tVortak won.\tВортак победил.\n'),
  ];
  expect(brokenInFiles(files).map((f) => f.words)).toEqual([['moვიგე'], ['Βόρtακ'], ['Вортak']]);
});

test('a file that is no JSON is named without its text', () => {
  expect(() => stopOnBrokenWords(put('x.json', '{"answer": Vortak'))).toThrow(/x\.json: not valid JSON$/);
});

test('a word list or a board whose language stands above its plain words is read in that language', () => {
  const words = (w: string) => ({ lang: 'ka', words: [{ id: 'ka-x', w, football: 'კარი', other: 'სახლი', clues: ['ბურთი', 'ლუნა'] }] });
  const boards = { day: '2030-01-01', boards: { en: { cards: [{ word: 'Gоal', kind: 'us' }] }, el: { cards: [{ word: 'Τέρμα', other: 'Παλeο' }] } } };
  expect(brokenInFiles([put('deck.json', JSON.stringify(words('გოლი')))])).toEqual([]);
  expect(brokenInFiles([put('bad.json', JSON.stringify(words('გoლი'))), put('boards.json', JSON.stringify(boards))]).map((f) => [f.path, f.words])).toEqual([
    ['words[0].w.ka', ['გoლი']], ['boards.en.cards[0].word.en', ['Gоal']], ['boards.el.cards[0].other.el', ['Παλeο']],
  ]);
});
