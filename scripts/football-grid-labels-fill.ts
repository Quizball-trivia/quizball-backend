/**
 * Fills row and column labels of Tic Tac Toe that a language lacks. Dry run unless --write.
 *
 *   npx tsx scripts/football-grid-labels-fill.ts --target local|staging|production --labels <private dir>/labels.jsonl [--locales ka,el] [--write]
 *
 * labels.jsonl (private, never in this repository): { key, en, <locale>: text, ... } per line, matched on the
 * criterion key and its English label in every published release. Only a gap is filled (football-grid.languages.ts):
 * a label already written in its language is never changed. Prints counts. The backend caches board views for an hour.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { labelGaps } from '../src/modules/football-grid/football-grid.languages.js';
import { ROOM_LOCALES } from '../src/modules/room/room.types.js';

const option = (name: string) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const write = process.argv.includes('--write');
const LOCALES = ROOM_LOCALES.filter((locale) => locale !== 'en');
const only = option('--locales')?.split(',');

async function main(): Promise<void> {
  const wantedTarget = option('--target') as PistasSeedTarget | undefined;
  const file = option('--labels');
  if (!wantedTarget || !SEED_TARGETS.includes(wantedTarget) || !file) throw new Error(`Usage: --target ${SEED_TARGETS.join('|')} --labels <labels.jsonl> [--write]`);
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wantedTarget);
  const labels = new Map(readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => {
    const label = JSON.parse(line) as Record<string, string>;
    return [`${label.key}|${label.en}`, label] as const;
  }));
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  try {
    const rows = await sql<Array<Record<string, string | null> & { id: string; criterion_key: string; family: string }>>`
      SELECT c.id, c.criterion_key, c.family, ${sql(['en', ...LOCALES].map((locale) => `label_${locale}`))}
        FROM football_grid_criteria c JOIN football_grid_content_releases r ON r.id = c.release_id AND r.status = 'published'`;
    const fills: Record<string, Array<{ id: string; was: string | null; text: string }>> = {};
    const left: Record<string, number> = {};
    for (const row of rows) {
      const given = labels.get(`${row.criterion_key}|${row.label_en}`);
      for (const locale of labelGaps(row.family, Object.fromEntries(ROOM_LOCALES.map((l) => [l, row[`label_${l}`]])))) {
        const text = given?.[locale]?.trim();
        if (text && locale !== 'en' && (!only || only.includes(locale)) && !labelGaps(row.family, { ...given, [locale]: text }).includes(locale)) (fills[locale] ??= []).push({ id: row.id, was: row[`label_${locale}`], text });
        else left[locale] = (left[locale] ?? 0) + 1;
      }
    }
    console.log(`${target.label}: ${rows.length} labels`);
    for (const [locale, list] of Object.entries(fills)) {
      if (write) {
        await sql.begin(async (transaction) => {
          const tx = transaction as unknown as postgres.Sql;
          await tx`SET LOCAL lock_timeout = '2s'`;
          await tx`SET LOCAL statement_timeout = '120s'`;
          const column = tx(`label_${locale}`);
          const { count } = await tx`
            UPDATE football_grid_criteria c SET ${column} = u.text FROM jsonb_to_recordset(${tx.json(list)}) AS u(id uuid, was text, text text)
             WHERE c.id = u.id AND c.${column} IS NOT DISTINCT FROM u.was`;
          if (count !== list.length) throw new Error(`${locale}: a label changed meanwhile; nothing written for it`);
        });
      }
      console.log(`${locale}: ${list.length} ${write ? 'filled' : 'to fill (add --write)'}`);
    }
    console.log(Object.keys(left).length > 0 ? `Still without a label: ${JSON.stringify(left)}` : 'Nothing else is missing.');
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
