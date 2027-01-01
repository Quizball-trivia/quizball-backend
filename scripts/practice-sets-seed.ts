/**
 * Loads the questions of the public practice rounds into practice_sets from a private file ({game: {locale: set}}), all of them in one
 * transaction. Without --write it only looks at the file and asks no database. Prints counts only, never a question.
 *
 *   npx tsx scripts/practice-sets-seed.ts --file <sets.json> --target local|staging|production [--write]
 *
 * These are questions no real game asks any more: whoever adds one takes it out of play first. A change is everywhere a quarter of
 * an hour later (ten minutes on a server, five in a browser).
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { practiceSetRows, storePracticeSets } from '../src/modules/practice-sets/practice-sets.service.js';

/** A file that is no JSON: Node's own message would repeat a piece of it. */
function read(file: string): unknown {
  const text = readFileSync(file, 'utf8');
  try { return JSON.parse(text); } catch { throw new Error('The file is not valid JSON'); }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const valueOf = (name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const [file, target] = [valueOf('--file'), valueOf('--target')];
  const known = new Set(['--file', file, '--target', target, '--write']);
  const odd = args.find((a) => !known.has(a));
  if (odd) throw new Error(`Unknown argument ${odd}`);
  if (!file || !target || !SEED_TARGETS.includes(target as PistasSeedTarget)) throw new Error('Pass --file <sets.json> and --target local, staging or production');
  // The host is checked before any file is read or any connection opened.
  const url = process.env.DATABASE_URL;
  resolvePistasSeedTarget(url, target as PistasSeedTarget);
  const rows = practiceSetRows(read(file));
  const all = `${target}: ${rows.length} sets of ${new Set(rows.map((r) => r.game)).size} games`;
  if (!args.includes('--write')) { console.log(`${all}, each can be played (dry run: the database was not asked, nothing written)`); return; }
  const db = postgres(url!, { max: 1, prepare: false });
  try {
    const { changed, gone } = await storePracticeSets(db, rows);
    console.log(`${all}, ${changed} new or changed, ${gone} taken away, written`);
  } finally {
    await db.end();
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
