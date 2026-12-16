#!/usr/bin/env npx tsx
/**
 * Read-only audit of a question/game cache against the translation job's source file.
 * An extra parallel cache (e.g. production-only texts) is merged in memory. Conflicts and invalid texts fail.
 * Usage: tsx scripts/italian-cache-audit.ts --texts=... --cache=... [--delta=...] [--review=...] [--merged=...]
 * --review and --merged are private NEW files. --merged is emitted only for a complete, clean cache.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { italianTextProblem, reviewedItalian } from './italian-content-rules.js';

const opt = (name: string) => process.argv.find((s) => s.startsWith(`--${name}=`))?.slice(name.length + 3);
const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const input = opt('texts'), cache = opt('cache'), delta = opt('delta'), review = opt('review'), merged = opt('merged');
if (!input || !cache) throw new Error('--texts and --cache are required');
const texts = load(input);
if (!Array.isArray(texts) || !texts.length || !texts.every((v) => typeof v === 'string' && v.trim())) throw new Error('Expected an array of English source strings');
const wanted = new Set<string>(texts);
const candidates = new Map<string, string>();
const conflicts = new Set<string>();
for (const file of [cache, delta]) {
  if (!file) continue;
  const dictionary = load(file);
  if (!dictionary || typeof dictionary !== 'object' || Array.isArray(dictionary)) throw new Error('Expected a flat cache');
  for (const [en, it] of Object.entries(dictionary)) {
    if (!wanted.has(en)) continue;
    if (typeof it !== 'string') throw new Error('Expected string translations');
    if (candidates.has(en) && candidates.get(en) !== it) conflicts.add(en);
    candidates.set(en, it);
  }
}
reviewedItalian(candidates);
const issues: { en: string; it?: string; reason: string }[] = [];
const counts: Record<string, number> = {};
for (const en of wanted) {
  const it = candidates.get(en);
  const reason = conflicts.has(en) ? 'conflict' : it === undefined ? 'missing' : italianTextProblem(en, it);
  if (!reason) continue;
  counts[reason] = (counts[reason] ?? 0) + 1;
  if (reason !== 'missing') issues.push({ en, it, reason });
}
const clean = candidates.size - issues.length;
console.log({ required: wanted.size, cached: candidates.size, clean, issues: counts });
const save = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
if (review) save(review, issues);
if (clean !== wanted.size) process.exitCode = 1;
else if (merged) save(merged, Object.fromEntries(candidates));
