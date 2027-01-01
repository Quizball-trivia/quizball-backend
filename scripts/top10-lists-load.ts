/**
 * Loads Top 10 lists (harness.top_lists) from the private store, where HQ takes a list for each new day. Dry run unless --write.
 *
 *   npx tsx scripts/top10-lists-load.ts --file ~/dev/quizball-private/top10-maker/out/ready.json --target local|staging|production [--write]
 *   npx tsx scripts/top10-lists-load.ts --file … --target … --undo [--write]
 *
 * The file: [{ key, family, about, said, finds, list }]. A list waiting already gets the text and figures of the file;
 * one that a day or a room has had, and one taken out, stay as they are. Undo deletes the lists of the file that
 * nothing has used and nobody has taken out; it does not bring back an earlier text or figure. A list with
 * a name the game cannot read in one of its alphabets is left out. Prints counts and list keys, never names.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { everyAlphabet, releasesInUse, standingOf, topDay, topListSchema, usedLists, waitingListSchema } from '../src/modules/harness/harness.days.top10.js';
import { loadDirectory, TENABLE_CONTENT_LOCK } from '../src/modules/tenable/tenable.seed.js';
import type { Directory } from '../src/modules/tenable/tenable.identify.js';
import type { TenableList } from '../src/modules/tenable/tenable.content.js';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { assertFactGate } from '../src/modules/harness/fact-gate.js';
import { stopOnBrokenWords } from '../src/modules/questions/check-words.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const undo = process.argv.includes('--undo');
const schema = z.array(z.object({
  key: z.string().regex(/^[a-z0-9-]{1,80}$/), family: z.string().min(1).max(40), about: z.array(z.string().min(3).max(80)).max(8),
  said: z.string().max(300), finds: z.number().int().min(0).max(10).nullable(), list: undo ? waitingListSchema : topListSchema,
}).strict()).min(1).refine((l) => new Set(l.map((x) => x.key)).size === l.length, 'one list is twice in the file');

const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
// What is taken out needs no right words.
if (!undo) await stopOnBrokenWords(target, arg('file'));
let lists = schema.parse(JSON.parse(readFileSync(arg('file')!, 'utf8')));
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
try {
  const by = (of: (l: (typeof lists)[number]) => string) => lists.reduce<Record<string, number>>((a, l) => ({ ...a, [of(l)]: (a[of(l)] ?? 0) + 1 }), {});
  const keys = lists.map((l) => l.key);
  const [had] = await sql<Array<{ waiting: number; same: number; used: number }>>`
    SELECT (SELECT count(*)::int FROM harness.top_lists) AS waiting, (SELECT count(*)::int FROM harness.top_lists WHERE topic_key = ANY(${keys}::text[])) AS same,
           (SELECT count(DISTINCT topic_key)::int FROM tenable_content_ledger WHERE topic_key = ANY(${keys}::text[])) AS used`;
  console.log({ target: target.kind, lists: lists.length, kinds: by((l) => l.list.kind), tiers: by((l) => l.list.tier), families: by((l) => l.family), before: had });
  const stands = standingOf(await usedLists(sql));
  const release = await releasesInUse(sql);
  const directories = new Map<string, Directory>();
  const unreadable = new Set<string>();
  if (!undo) for (const l of lists) {
    const by = release.get(l.list.kind);
    if (!by) { unreadable.add(l.key); continue; }
    if (!directories.has(by + l.list.kind)) directories.set(by + l.list.kind, await loadDirectory(sql, l.list.kind, by));
    if (!everyAlphabet(topDay('2027-01-01', by, l).content as TenableList, directories.get(by + l.list.kind)!)) unreadable.add(l.key);
  }
  if (unreadable.size) console.log('Left out, a name in them cannot be typed or picked in every alphabet:', [...unreadable]);
  lists = lists.filter((l) => !unreadable.has(l.key));
  // Lists that share too many names with a room or another day are loaded too, but never given to a day.
  console.log({ toLoad: lists.length, besideWhatWasGivenOut: by((l) => stands(l.key, l.list.slots.map((s) => s.eid))) });
  if (!undo) assertFactGate({ game: 'tenable', filePath: arg('file')!, targetKind: target.kind, write: process.argv.includes('--write'), undoFile: arg('undo-file') });
  if (!process.argv.includes('--write')) console.log(`Dry run: add --write to ${undo ? 'take them out' : 'load them'}.`);
  else {
    const changed = await sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      await tx`SET LOCAL statement_timeout = '30s'`;
      // HQ stores days under this lock: a list never changes while it is being given to a day.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${TENABLE_CONTENT_LOCK}))`;
      let n = 0;
      for (let i = 0; i < lists.length; i += 50) {
        const part = tx.json(lists.slice(i, i + 50) as never);
        n += (undo
          ? await tx`DELETE FROM harness.top_lists l USING jsonb_to_recordset(${part}::jsonb) AS r(key text)
              WHERE l.topic_key = r.key AND l.off_at IS NULL AND NOT EXISTS (SELECT 1 FROM tenable_content_ledger u WHERE u.topic_key = l.topic_key)`
          : await tx`
              INSERT INTO harness.top_lists AS l (topic_key, family, about, list, said, finds)
              SELECT r.key, r.family, r.about, r.list, r.said, r.finds FROM jsonb_to_recordset(${part}::jsonb) AS r(key text, family text, about text[], list jsonb, said text, finds smallint)
              ON CONFLICT (topic_key) DO UPDATE SET family = EXCLUDED.family, about = EXCLUDED.about, list = EXCLUDED.list, said = EXCLUDED.said, finds = EXCLUDED.finds, updated_at = now()
               WHERE l.off_at IS NULL AND (l.family, l.about, l.list, l.said, l.finds) IS DISTINCT FROM (EXCLUDED.family, EXCLUDED.about, EXCLUDED.list, EXCLUDED.said, EXCLUDED.finds)
                 AND NOT EXISTS (SELECT 1 FROM tenable_content_ledger u WHERE u.topic_key = l.topic_key)`).count;
      }
      return n;
    });
    console.log({ [undo ? 'takenOut' : 'written']: changed });
  }
} finally {
  await sql.end({ timeout: 5 });
}
