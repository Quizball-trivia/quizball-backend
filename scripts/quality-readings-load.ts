/**
 * Loads what was read of the games outside HQ (harness.quality_readings) from the private store. Dry run unless --write.
 *
 *   npx tsx scripts/quality-readings-load.ts --file ~/dev/quizball-private/quality-bar/all-games/readings.json --target local|staging|production [--write]
 *   npx tsx scripts/quality-readings-load.ts --file … --target … --undo [--write]
 *
 * A newer reading of the same thing stays. Undo takes out the rows of this file that nobody has read again since.
 * Prints counts only. HQ shows it; nothing leaves a game because of it.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { GAME_SHELVES } from '../src/modules/harness/harness.game-shelves.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const text = (max: number) => z.string().transform((s) => s.trim().slice(0, max));
const schema = z.object({ readings: z.array(z.object({
  game: z.string().refine((g) => Object.hasOwn(GAME_SHELVES, g), 'no such game'), shelf: z.string().max(40), item_id: z.string().min(1).max(200), item_group: text(200), title: text(600).refine(Boolean),
  lines: z.array(z.object({ text: text(2_000), mark: z.enum(['right', 'wrong']).nullable() })).max(60), tags: z.array(text(120)).max(20), made_by: text(160),
  verdict: z.enum(['good', 'medium', 'bad']), reasons: z.array(text(40)).max(5), right_share: z.number().int().min(0).max(100).nullable(), doubt: text(300), why: text(300), model: text(80).refine(Boolean),
  read_at: z.string().datetime({ offset: true }).refine((d) => Date.parse(d) < Date.now() + 60_000, 'read in the future'),
}).strict()).min(1) }).strict().refine((f) => new Set(f.readings.map((r) => `${r.game}|${r.shelf}|${r.item_id}`)).size === f.readings.length, 'one thing is read twice in the file');

const { readings } = schema.parse(JSON.parse(readFileSync(arg('file')!, 'utf8')));
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const undo = process.argv.includes('--undo');
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
try {
  const count = (v: string) => readings.filter((r) => r.verdict === v).length;
  const [{ had }] = await sql<Array<{ had: number }>>`SELECT count(*)::int AS had FROM harness.quality_readings`;
  console.log({ target: target.kind, read: readings.length, games: new Set(readings.map((r) => r.game)).size, good: count('good'), medium: count('medium'), bad: count('bad'), doubts: readings.filter((r) => r.doubt).length, hadBefore: had });
  if (!process.argv.includes('--write')) console.log(`Dry run: add --write to ${undo ? 'take them out' : 'load them'}.`);
  else {
    const changed = await sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      await tx`SET LOCAL statement_timeout = '30s'`;
      let n = 0;
      for (let i = 0; i < readings.length; i += 250) {
        const part = tx.json(readings.slice(i, i + 250) as never);
        n += (undo
          ? await tx`DELETE FROM harness.quality_readings q USING jsonb_to_recordset(${part}::jsonb) AS r(game text, shelf text, item_id text, read_at timestamptz)
              WHERE q.game = r.game AND q.shelf = r.shelf AND q.item_id = r.item_id AND q.read_at = r.read_at`
          : await tx`
              INSERT INTO harness.quality_readings AS q (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, doubt, why, model, read_at)
              SELECT r.game, r.shelf, r.item_id, r.item_group, r.title, r.lines, r.tags, r.made_by, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.model, r.read_at
                FROM jsonb_to_recordset(${part}::jsonb) AS r(game text, shelf text, item_id text, item_group text, title text, lines jsonb, tags text[], made_by text, verdict text, reasons text[], right_share smallint, doubt text, why text, model text, read_at timestamptz)
              ON CONFLICT (game, shelf, item_id) DO UPDATE SET item_group = excluded.item_group, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by, verdict = excluded.verdict,
                reasons = excluded.reasons, right_share = excluded.right_share, doubt = excluded.doubt, why = excluded.why, model = excluded.model, read_at = excluded.read_at
              WHERE q.read_at < excluded.read_at`).count;
      }
      return n;
    });
    console.log({ [undo ? 'takenOut' : 'written']: changed });
  }
} finally {
  await sql.end({ timeout: 5 });
}
