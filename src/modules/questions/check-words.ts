import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { allowWords, brokenTexts } from './broken-words.js';

type Found = { file: string; path: string; words: string[] };

const LOCALES = new Set(['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']);
/** Plain strings that no player reads. */
const NOT_TEXT = /^(?:id|item_id|key|slug|kind|icon|lang|locale|source|url|tags|fingerprint)$/;

/**
 * What a file holds, read as { en, ka, … } texts: also a list of corrections ({ lang, en, new }), and a word list or a
 * board whose language stands above its plain words ({ lang, words: […] }, { ka: { cards: […] } }).
 */
const asTexts = (node: unknown, above?: string): unknown => {
  if (typeof node === 'string') return above ? { en: '', [above]: node } : node;
  if (Array.isArray(node)) return node.map((n) => asTexts(n, above));
  if (typeof node !== 'object' || node === null) return node;
  const o = node as Record<string, unknown>;
  if (typeof o.en === 'string' && !('new' in o || 'text' in o)) return o;
  const own = [o.lang, o.locale].find((l): l is string => typeof l === 'string' && LOCALES.has(l));
  const text = o.new ?? o.text;
  if (own && typeof text === 'string') return { en: typeof o.en === 'string' ? o.en : '', [own]: text };
  const lang = own ?? above;
  const byLanguage = Object.keys(o).length > 0 && Object.keys(o).every((k) => LOCALES.has(k));
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, lang && NOT_TEXT.test(k) ? null : asTexts(v, byLanguage ? k : lang)]));
};

function read(path: string): unknown {
  const raw = readFileSync(path, 'utf8');
  // A JSON syntax error quotes the text around it, which may be an answer: report the file only.
  const json = (text: string): unknown => { try { return JSON.parse(text); } catch { throw new Error(`${path}: not valid JSON`); } };
  if (/\.(jsonl|ndjson)$/.test(path)) return raw.split('\n').filter((l) => l.trim()).map((l) => json(l));
  if (!/\.tsv$/.test(path)) return json(raw);
  const [head = [], ...rows] = raw.split('\n').filter((l) => l.trim()).map((l) => l.split('\t'));
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ''])));
}

/** The broken words in content files or folders of them (.json, .jsonl, .tsv), with the place of each. */
export const brokenInFiles = (paths: readonly string[]): Found[] => paths.flatMap((path) => (statSync(path).isDirectory()
  ? brokenInFiles(readdirSync(path).filter((f) => /\.(json|jsonl|ndjson|tsv)$/.test(f)).sort().map((f) => join(path, f)))
  : brokenTexts(asTexts(read(path))).map((t) => ({ file: path, ...t }))));

/** For a script that writes texts: the words passed for this run. */
export const allowWordsOfRun = (more: readonly unknown[] = []): void =>
  allowWords([...(process.env.ALLOWED_WORDS ?? '').split(',').map((w) => w.trim()).filter(Boolean), ...more]);

/** The words a person passed in HQ. When they cannot be read the load goes on with the words of this run, and says so. */
export async function allowedIn(sql: postgres.Sql): Promise<unknown[]> {
  try {
    const [row] = await sql<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = 'words.allowed'`;
    if (row && !Array.isArray(row.value)) throw new Error('it is not a list');
    return (row?.value as unknown[] | undefined) ?? [];
  } catch (error) {
    console.warn(`The allowed words of HQ (words.allowed) could not be read: ${(error as Error).message}. Only ALLOWED_WORDS counts in this run.`);
    return [];
  }
}

/**
 * The first step of a script that loads content by hand (a night job refuses only the one question or board): stops it when a
 * file holds a broken word, and names each text.
 * After a false stop the word is passed for this run: ALLOWED_WORDS="word,other" npx tsx scripts/….
 */
export function stopOnBrokenWords(...paths: Array<string | undefined>): void {
  allowWordsOfRun();
  stopOnBroken(...paths);
}

/** The same with the words that are passed already. */
export function stopOnBroken(...paths: Array<string | undefined>): void {
  const found = brokenInFiles(paths.filter((p): p is string => Boolean(p)));
  if (!found.length) return;
  const lines = found.slice(0, 50).map((f) => `  ${f.file} ${f.path}: ${f.words.join(', ')}`);
  throw new Error(`${found.length} texts hold a broken word, nothing was loaded:\n${lines.join('\n')}${found.length > 50 ? `\n  and ${found.length - 50} more` : ''}\nPut them right. A word that is right after all is passed with ALLOWED_WORDS="word,other".`);
}
