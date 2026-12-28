import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { allowWords, brokenTexts } from './broken-words.js';

type Found = { file: string; path: string; words: string[] };

/** A list of corrections ({ lang, en, new }) read as the texts it brings. */
const asTexts = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(asTexts);
  if (typeof node !== 'object' || node === null) return node;
  const o = node as Record<string, unknown>;
  const lang = o.lang ?? o.locale;
  const text = o.new ?? o.text;
  if (typeof lang === 'string' && /^[a-z]{2}$/.test(lang) && typeof text === 'string') return { en: typeof o.en === 'string' ? o.en : '', [lang]: text };
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, asTexts(v)]));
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

/**
 * The first step of every script that loads content: stops it when a file holds a broken word, and names each text.
 * After a false stop the word is passed for this run: ALLOWED_WORDS="word,other" npx tsx scripts/….
 */
export function stopOnBrokenWords(...paths: Array<string | undefined>): void {
  allowWords((process.env.ALLOWED_WORDS ?? '').split(',').map((w) => w.trim()).filter(Boolean));
  const found = brokenInFiles(paths.filter((p): p is string => Boolean(p)));
  if (!found.length) return;
  const lines = found.slice(0, 50).map((f) => `  ${f.file} ${f.path}: ${f.words.join(', ')}`);
  throw new Error(`${found.length} texts hold a broken word, nothing was loaded:\n${lines.join('\n')}${found.length > 50 ? `\n  and ${found.length - 50} more` : ''}\nPut them right. A word that is right after all is passed with ALLOWED_WORDS="word,other".`);
}
