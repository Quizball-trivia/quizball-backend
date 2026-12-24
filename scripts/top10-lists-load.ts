/**
 * Loads Top 10 lists (harness.top_lists) from the private store, where HQ takes a list for each new day. Dry run unless --write.
 *
 *   npx tsx scripts/top10-lists-load.ts --file ~/dev/quizball-private/top10-maker/out/ready.json --target local|staging|production [--write]
 *   npx tsx scripts/top10-lists-load.ts --file … --target … --undo [--write]
 *
 * The file: [{ key, family, about, said, finds, list }]. A list waiting already gets the text and figures of the file;
 * one that a day or a room has had, and one taken out, stay as they are. Undo takes out the lists of the file that
 * nothing has used. Prints counts only.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { topListSchema } from '../src/modules/harness/harness.days.top10.js';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const schema = z.array(z.object({
  key: z.string().regex(/^[a-z0-9-]{1,80}$/), family: z.string().min(1).max(40), about: z.array(z.string().min(3).max(80)).max(8),
  said: z.string().max(300), finds: z.number().int().min(0).max(10).nullable(), list: topListSchema,
}).strict()).min(1).refine((l) => new Set(l.map((x) => x.key)).size === l.length, 'one list is twice in the file');

const lists = schema.parse(JSON.parse(readFileSync(arg('file')!, 'utf8')));
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const undo = process.argv.includes('--undo');
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
try {
  const by = (of: (l: (typeof lists)[number]) => string) => lists.reduce<Record<string, number>>((a, l) => ({ ...a, [of(l)]: (a[of(l)] ?? 0) + 1 }), {});
  const keys = lists.map((l) => l.key);
  const [had] = await sql<Array<{ waiting: number; same: number; used: number }>>`
    SELECT (SELECT count(*)::int FROM harness.top_lists) AS waiting, (SELECT count(*)::int FROM harness.top_lists WHERE topic_key = ANY(${sql.array(keys)}::text[])) AS same,
           (SELECT count(DISTINCT topic_key)::int FROM tenable_content_ledger WHERE topic_key = ANY(${sql.array(keys)}::text[])) AS used`;
  console.log({ target: target.kind, lists: lists.length, kinds: by((l) => l.list.kind), tiers: by((l) => l.list.tier), families: by((l) => l.family), before: had });
  if (!process.argv.includes('--write')) console.log(`Dry run: add --write to ${undo ? 'take them out' : 'load them'}.`);
  else {
    const changed = await sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      await tx`SET LOCAL statement_timeout = '30s'`;
      let n = 0;
      for (let i = 0; i < lists.length; i += 50) {
        const part = tx.json(lists.slice(i, i + 50) as never);
        n += (undo
          ? await tx`DELETE FROM harness.top_lists l USING jsonb_to_recordset(${part}::jsonb) AS r(key text)
              WHERE l.topic_key = r.key AND NOT EXISTS (SELECT 1 FROM tenable_content_ledger u WHERE u.topic_key = l.topic_key)`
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
