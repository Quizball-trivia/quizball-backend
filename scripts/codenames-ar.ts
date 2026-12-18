#!/usr/bin/env npx tsx
/**
 * check FILE validates a private deck offline. package FILE OUTPUT does the same and exports a private artifact.
 * Staging only: load FILE --confirm=SHA256, then verify FILE. No retirement, replacements or production writes.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import postgres from 'postgres';
import { z } from 'zod';
import {
  boardMatcher, clueProblem, clueTerm, codenamesWordItemSchema, dealWordBoard,
  WORDS_BOARD, wordItemId, wordTag, wordsPackSchema,
} from '../src/modules/room/games/codenames/codenames.rules.js';
import { arabicWriteBudget } from './arabic-write-budget.js';
import { requireStagingTarget } from './staging-target.js';

const [mode, file, option, ...extra] = process.argv.slice(2).filter(a => !a.startsWith('--max-transactions='));
const mayWrite = arabicWriteBudget();
assert(['check', 'package', 'load', 'verify'].includes(mode) && file && !extra.length);
const text = z.string().min(1).regex(/[ء-غف-ي]/u).regex(/^[^\p{Cc}\p{Cf}\p{Script=Latin}ـ]+$/u);
const deck = z.object({
  lang: z.literal('ar'),
  words: z.array(z.object({ w: text, football: text, other: text, clues: z.array(text).min(2) }).strict()).length(220),
}).strict().parse(JSON.parse(readFileSync(file, 'utf8')));
const tag = wordTag(deck.lang);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rows = deck.words.map(({w, football, other, clues}) => {
  const id = wordItemId('ar', w);
  const payload = codenamesWordItemSchema.parse({id, lang: 'ar', word: w, football, other, clues});
  return { item_id: id, fingerprint: hash(payload).slice(0,32), payload };
});
assert.equal(new Set(rows.map(r => r.item_id)).size, rows.length, 'Duplicate folded word');
const onDeck = boardMatcher(rows.map(r => r.payload.word));
const links = new Map<string,number>();
for (const [index, row] of rows.entries()) {
  assert.notEqual(row.payload.football, row.payload.other, 'Repeated definition at ' + index);
  for (const clue of row.payload.clues) {
    assert(!clueProblem(clue, new Set()) && !onDeck(clue), 'Illegal clue at ' + index);
    const id = clueTerm(clue).id;
    links.set(id,(links.get(id) ?? 0) + 1);
  }
}
assert([...links.values()].every(n => n >= 2), 'Every clue must connect at least two cards');
// Cover each word at each offset with a deterministic deal, without revealing the private deck.
for (let index = 0; index < rows.length; index++) {
  let state = index;
  const items = Array.from({length: WORDS_BOARD.size}, (_,i) => rows[(index+i)%rows.length].payload);
  const pack = wordsPackSchema.parse(dealWordBoard(items, 'ar', () => (state = (Math.imul(1664525,state)+1013904223) >>> 0) / 2**32, index));
  assert(pack.cards.every(c => c.terms.length >= 2), 'Insufficient playable terms');
}
const fingerprint = hash(rows);
console.log({ tag, words: rows.length, clues: links.size, links: [...links.values()].reduce((a,b) => a+b, 0), fingerprint });
if (mode === 'package') {
  assert(option);
  writeFileSync(option, JSON.stringify({format:1,game:'codenames',difficulty:'easy',tag,fingerprint,rows}), {flag:'wx',mode:0o600});
  process.exit(0);
}
if (mode === 'check') process.exit(0);
if (mode === 'load') assert.equal(option,'--confirm='+fingerprint);
const url = process.env.DATABASE_URL ?? '';
requireStagingTarget(url);
const sql = postgres(url,{max:1,prepare:false,ssl:'require',connect_timeout:15});
async function run() {
  const byId = new Map(rows.map(r=>[r.item_id,r]));
  async function verify(complete:boolean) {
    const stored = await sql`SELECT item_id,difficulty,enabled,fingerprint,tags,payload FROM room_pool
      WHERE game='codenames' AND (tags @> ARRAY[${tag}]::text[] OR item_id LIKE 'w-ar-%')`;
    const existing = new Set<string>();
    for (const row of stored) {
      const entry = byId.get(row.item_id);
      assert(entry && row.enabled && row.difficulty==='easy' && row.fingerprint === entry.fingerprint, 'Unexpected or edited Arabic card');
      assert.deepEqual(row.tags, [tag]);
      assert.deepEqual(row.payload, entry.payload);
      existing.add(row.item_id);
    }
    if (complete) assert.equal(existing.size,rows.length,'Incomplete Arabic deck');
    return existing;
  }
  if (mode === 'load') {
    const existing = await verify(false);
    const pending = rows.filter(r => !existing.has(r.item_id));
    if (pending.length) {
      const undo = 'scripts/.snapshots/staging-codenames-ar-inserts-'+Date.now()+'.json';
      writeFileSync(undo, JSON.stringify({fingerprint, planned:pending.map(({item_id,fingerprint})=>({item_id,fingerprint}))}),{flag:'wx',mode:0o600});
      console.log('Planned insert manifest',undo);
    }
    for (let i=0; i<pending.length; i+=WORDS_BOARD.size) {
      if (!mayWrite()) return;
      const batch = pending.slice(i,i+WORDS_BOARD.size);
      await sql.begin(async tx=>{
        await tx`SET LOCAL lock_timeout='2s'`;
        await tx`SET LOCAL statement_timeout='10s'`;
        await tx`SELECT pg_advisory_xact_lock(hashtext('codenames_words:ar'))`;
        const result = await tx`INSERT INTO room_pool (game,item_id,difficulty,fingerprint,payload,tags)
          SELECT 'codenames',item_id,'easy',fingerprint,payload,ARRAY[${tag}]::text[]
          FROM jsonb_to_recordset(${tx.json(batch)}::jsonb) AS x(item_id text,fingerprint text,payload jsonb)`;
        assert.equal(result.count,batch.length);
      });
      console.log('Inserted',i+batch.length,'of',pending.length);
      await pause(500);
    }
  }
  await verify(true);
  console.log('Verified full staging deck');
}
try { await run(); } finally { await sql.end(); }
