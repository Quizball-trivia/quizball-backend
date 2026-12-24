/**
 * Loads what the quality judge said about questions (content_quality) from the private store. Dry run unless --write.
 *
 *   npx tsx scripts/content-quality-load.ts --file ~/dev/quizball-private/quality-bar/verdicts.json --target local|staging|production [--write]
 *
 * <verdicts.json> is {game, judged: [{item_id, text_hash, verdict, reasons, models, judged_at}]}, no question in it: text_hash is
 * content-checks.ts englishHash. A newer judgement replaces an older one. Nothing goes live by this: a good bank question may
 * then be asked by the daily check, and only its two checkers let it in. Prints counts only.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const schema = z.object({
  game: z.enum(['zone_match']),
  judged: z.array(z.object({
    item_id: z.string().regex(/^z[a-z]-[0-9a-f]{16}$/), text_hash: z.string().regex(/^[0-9a-f]{32}$/), verdict: z.enum(['good', 'medium', 'bad']),
    reasons: z.array(z.string().max(60)).max(8), models: z.array(z.string().min(1).max(80)).min(1).max(4), judged_at: z.string().datetime({ offset: true }),
  }).strict()).min(1),
}).strict().refine((f) => new Set(f.judged.map((j) => j.item_id)).size === f.judged.length, 'a question is judged twice in the file');

const { game, judged } = schema.parse(JSON.parse(readFileSync(arg('file')!, 'utf8')));
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
try {
  const by = (v: string) => judged.filter((j) => j.verdict === v).length;
  const [{ had }] = await sql<Array<{ had: number }>>`SELECT count(*)::int AS had FROM content_quality WHERE game = ${game}`;
  console.log({ target: target.kind, judged: judged.length, good: by('good'), medium: by('medium'), bad: by('bad'), hadBefore: had });
  if (!process.argv.includes('--write')) console.log('Dry run: add --write to load them.');
  else {
    const written = await sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      await tx`SET LOCAL statement_timeout = '60s'`;
      let n = 0;
      for (let i = 0; i < judged.length; i += 500) {
        n += (await tx`
          INSERT INTO content_quality (game, item_id, text_hash, verdict, reasons, models, judged_at)
          SELECT ${game}, x.item_id, x.text_hash, x.verdict, ARRAY(SELECT jsonb_array_elements_text(x.reasons)), ARRAY(SELECT jsonb_array_elements_text(x.models)), x.judged_at
            FROM jsonb_to_recordset(${tx.json(judged.slice(i, i + 500))}::jsonb) AS x(item_id text, text_hash text, verdict text, reasons jsonb, models jsonb, judged_at timestamptz)
          ON CONFLICT (game, item_id) DO UPDATE SET text_hash = EXCLUDED.text_hash, verdict = EXCLUDED.verdict, reasons = EXCLUDED.reasons, models = EXCLUDED.models, judged_at = EXCLUDED.judged_at
           WHERE content_quality.judged_at < EXCLUDED.judged_at`).count;
      }
      return n;
    });
    console.log({ written });
  }
} finally {
  await sql.end();
}
