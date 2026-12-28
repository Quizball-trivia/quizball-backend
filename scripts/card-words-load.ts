/**
 * Loads what football cards say in every language (country, league, club) and the names they still miss, from a private file.
 *
 *   npx tsx scripts/card-words-load.ts --file <private file> --target local|staging|production            what it would change
 *   npx tsx scripts/card-words-load.ts --file <private file> --target … --write --undo <new private file>  does it, and keeps the way back
 *   npx tsx scripts/card-words-load.ts --back <that file> --target … [--write]                             puts it back
 *
 * The file: { words: [{kind, word, labels}], names: { <card id>: { add: [names that are right answers too], first: [the same, but
 * shown instead of the name the card has in those letters], name?: the corrected name } } }.
 * It holds answers: never keep it in this repository.
 */
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CARD_LOCALES } from '../src/modules/daily-challenges/card-detective.words.js';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); const v = i > 0 ? process.argv[i + 1] : undefined; return v?.startsWith('--') ? undefined : v; };
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..') + sep;
const outside = (path: string) => { const full = resolve(path); if (full.startsWith(repo)) throw new Error('The file holds answers: it has to lie outside this repository'); return full; };
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const write = process.argv.includes('--write');

const text = z.string().trim().min(1).max(120);
const wordSchema = z.object({ kind: z.enum(['nation', 'league', 'club']), word: text, labels: z.object(Object.fromEntries(CARD_LOCALES.map((l) => [l, text]))) });
const fileSchema = z.object({ words: z.array(wordSchema), names: z.record(z.string().uuid(), z.object({ add: z.array(text).max(10).default([]), first: z.array(text).max(4).default([]), name: text.optional() })) });
const backSchema = z.object({
  target: z.string(),
  words: z.array(z.object({ kind: z.string(), word: z.string(), labels: z.record(z.string(), z.string()).nullable(), now: z.record(z.string(), z.string()) })),
  cards: z.array(z.object({ id: z.string().uuid(), first: z.array(z.string()).default([]), added: z.array(z.string()), was: z.string(), now: z.string() })),
});

const { sql } = await import('../src/db/index.js');
type Db = typeof sql;
// The lock of the maker and of the game: no day is dealt while the names change.
const locked = (work: (tx: Db) => Promise<void>) => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SET LOCAL statement_timeout = '30s'`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('daily_fifa_card_sets:allocate'))`;
  await work(tx);
});

async function load(): Promise<void> {
  const file = fileSchema.parse(JSON.parse(readFileSync(outside(arg('file') ?? ''), 'utf8')));
  const undo = write ? outside(arg('undo') ?? '') : null;
  if (write && (!arg('undo') || existsSync(undo!))) throw new Error('--write needs --undo <a file that does not exist yet>');
  await locked(async (tx) => {
    const known = new Map((await tx<Array<{ kind: string; word: string; labels: Record<string, string> }>>`SELECT kind, word, labels FROM fifa_card_words`).map((r) => [`${r.kind}:${r.word}`, r.labels]));
    const rows = await tx<Array<{ id: string; name: string; accepted: string[] }>>`SELECT id::text AS id, name, accepted FROM fifa_cards WHERE id = ANY(${Object.keys(file.names)}::uuid[]) ORDER BY id FOR UPDATE`;
    const words = file.words.filter((w) => CARD_LOCALES.some((l) => known.get(`${w.kind}:${w.word}`)?.[l] !== w.labels[l]));
    const cards = rows.map((r) => {
      const { add, first, name } = file.names[r.id]!;
      const lacks = (n: string) => !r.accepted.includes(n);
      return { id: r.id, first: first.filter(lacks), added: add.filter(lacks), was: r.name, now: name ?? r.name };
    }).filter((c) => c.first.length || c.added.length || c.now !== c.was);
    console.log(`${words.length} of ${file.words.length} words are new or changed; ${cards.length} cards get names (${cards.reduce((n, c) => n + c.first.length + c.added.length, 0)}), ${cards.filter((c) => c.now !== c.was).length} a corrected one; ${Object.keys(file.names).length - rows.length} cards of the file are not here`);
    if (!undo) return;
    writeFileSync(undo, JSON.stringify({ target: wanted, words: words.map((w) => ({ kind: w.kind, word: w.word, labels: known.get(`${w.kind}:${w.word}`) ?? null, now: w.labels })), cards }), { flag: 'wx' });
    for (const w of words) await tx`INSERT INTO fifa_card_words (kind, word, labels) VALUES (${w.kind}, ${w.word}, ${tx.json(w.labels)}) ON CONFLICT (kind, word) DO UPDATE SET labels = EXCLUDED.labels, updated_at = now()`;
    await tx`UPDATE fifa_cards c SET accepted = ARRAY(SELECT jsonb_array_elements_text(x->'first')) || c.accepted || ARRAY(SELECT jsonb_array_elements_text(x->'added')), name = x->>'now' FROM jsonb_array_elements(${tx.json(cards)}) AS x WHERE c.id = (x->>'id')::uuid`;
    console.log(`Done. The way back: --back ${undo} --target ${wanted} --write`);
  });
}

async function back(): Promise<void> {
  const kept = backSchema.parse(JSON.parse(readFileSync(outside(arg('back')!), 'utf8')));
  if (kept.target !== wanted) throw new Error(`That file is of ${kept.target}`);
  console.log(`${kept.words.length} words and ${kept.cards.length} cards go back`);
  if (!write) return;
  await locked(async (tx) => {
    // A word somebody corrected since stays as it is.
    const changed: string[] = [];
    for (const w of kept.words) {
      const r = await (w.labels ? tx`UPDATE fifa_card_words SET labels = ${tx.json(w.labels)}, updated_at = now() WHERE kind = ${w.kind} AND word = ${w.word} AND labels = ${tx.json(w.now)}` : tx`DELETE FROM fifa_card_words WHERE kind = ${w.kind} AND word = ${w.word} AND labels = ${tx.json(w.now)}`);
      if (r.count === 0) changed.push(`${w.kind} ${w.word}`);
    }
    if (changed.length) console.log(`Changed since, so left alone: ${changed.join(', ')}`);
    // Only what this file added goes, and a name somebody changed since stays.
    await tx`UPDATE fifa_cards c SET accepted = ARRAY(SELECT a FROM unnest(c.accepted) WITH ORDINALITY AS u(a, n) WHERE NOT (x->'added' ? a OR x->'first' ? a) ORDER BY n), name = CASE WHEN c.name = x->>'now' THEN x->>'was' ELSE c.name END
        FROM jsonb_array_elements(${tx.json(kept.cards)}) AS x WHERE c.id = (x->>'id')::uuid`;
    console.log('Done');
  });
}

try {
  await (arg('back') ? back() : load());
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
