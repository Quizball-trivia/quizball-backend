#!/usr/bin/env npx tsx
/**
 * One version of the footballers' spelling list (footballer_spelling_versions / footballer_spellings) from a file kept in
 * the private store: {"pid": "…", "spellings": ["…"], "in_place": ["…"]} per line; in_place (may be left out) are texts that
 * mean him only in a question he answers. DATABASE_URL must be the target it names.
 *   npx tsx scripts/footballer-spellings-seed.ts --file <list.jsonl> --target local|staging|production            # checks only
 *   npx tsx scripts/footballer-spellings-seed.ts --file <list.jsonl> --target … --write                           # writes and seals it, inactive
 *   npx tsx scripts/footballer-spellings-seed.ts --activate <version|none> --target … --write                     # every server reads it within 10 minutes
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { compact, normalizeAnswer } from '../src/modules/name-reader/name-text.js';

const arg = (name: string): string | undefined => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const write = process.argv.includes('--write');
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });

interface Row { pid: string; spellings: string[]; in_place: string[] }

const tidy = (texts: readonly string[] = []): string[] => [...new Set(texts.map((text) => text.normalize('NFC').trim()))];

function read(file: string): Row[] {
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Partial<Row> & { pid: string })
    .map(({ pid, spellings, in_place: inPlace }) => ({ pid, spellings: tidy(spellings), in_place: tidy(inPlace) }))
    .filter((row) => row.spellings.length + row.in_place.length > 0)
    .sort((a, b) => (a.pid < b.pid ? -1 : 1));
  const seen = new Set<string>();
  for (const { pid, spellings, in_place: inPlace } of rows) {
    if (!pid || seen.has(pid)) throw new Error(`${pid || 'A row without an id'} is there twice or has no id`);
    seen.add(pid);
    if (spellings.length > 120 || inPlace.length > 120) throw new Error(`${pid} has ${spellings.length} and ${inPlace.length} spellings`);
    const bad = [...spellings, ...inPlace].find((text) => text.length > 80 || compact(normalizeAnswer(text)).length < 2);
    if (bad !== undefined) throw new Error(`${pid}: "${bad}" is no spelling`);
  }
  if (rows.length === 0) throw new Error('No spellings');
  return rows;
}

const fingerprintOf = (rows: readonly Row[]): string => createHash('sha256').update(JSON.stringify(rows.map((row) => [row.pid, row.spellings, ...(row.in_place.length > 0 ? [row.in_place] : [])]))).digest('hex').slice(0, 32);

async function store(file: string): Promise<void> {
  const rows = read(file);
  const fingerprint = fingerprintOf(rows);
  const [release] = await sql<Array<{ id: string }>>`SELECT id FROM wordgame_releases ORDER BY created_at DESC LIMIT 1`;
  const known = release ? new Set((await sql<Array<{ pid: string }>>`SELECT pid FROM wordgame_players WHERE release_id = ${release.id} AND pid = ANY(${rows.map((row) => row.pid)})`).map((row) => row.pid)) : new Set<string>();
  const [same] = await sql<Array<{ version: string; sealed: boolean }>>`SELECT version, sealed FROM footballer_spelling_versions WHERE fingerprint = ${fingerprint}`;
  const version = same?.version ?? `sp-${new Date().toISOString().slice(0, 10)}-${fingerprint.slice(0, 8)}`;
  console.log({ target: target.label, version, footballers: rows.length, spellings: rows.reduce((n, row) => n + row.spellings.length, 0), inPlace: rows.reduce((n, row) => n + row.in_place.length, 0), notInRelease: rows.filter((row) => !known.has(row.pid)).length, there: same ? (same.sealed ? 'sealed' : 'unfinished') : 'no' });
  if (!write || same?.sealed) return;
  await sql`INSERT INTO footballer_spelling_versions (version, fingerprint, players) VALUES (${version}, ${fingerprint}, ${rows.length}) ON CONFLICT (version) DO NOTHING`;
  // Small statements, each its own transaction: an interrupted load is finished by running it again.
  for (let i = 0; i < rows.length; i += 250) {
    await sql`
      INSERT INTO footballer_spellings (version, pid, spellings, in_place)
      SELECT ${version}, row->>'pid', ARRAY(SELECT jsonb_array_elements_text(row->'spellings')), ARRAY(SELECT jsonb_array_elements_text(row->'in_place'))
      FROM jsonb_array_elements(${sql.json(rows.slice(i, i + 250) as never)}) row
      ON CONFLICT (version, pid) DO NOTHING`;
  }
  const back: Row[] = [];
  for (let after = ''; ;) {
    const page = await sql<Row[]>`SELECT pid, spellings, in_place FROM footballer_spellings WHERE version = ${version} AND pid > ${after} ORDER BY pid LIMIT 1000`;
    back.push(...page);
    if (page.length < 1000) break;
    after = page[page.length - 1].pid;
  }
  if (fingerprintOf(back.sort((a, b) => (a.pid < b.pid ? -1 : 1))) !== fingerprint) throw new Error('What was stored is not what was read; the version stays unsealed');
  await sql`UPDATE footballer_spelling_versions SET sealed = true WHERE version = ${version}`;
  console.log(`Stored and sealed, inactive: --activate ${version}`);
}

async function activate(version: string): Promise<void> {
  const active = async (db: typeof sql): Promise<string> => (await db<Array<{ version: string }>>`SELECT version FROM footballer_spelling_versions WHERE active`)[0]?.version ?? 'none';
  console.log({ target: target.label, active: await active(sql), next: version });
  if (!write) return;
  let undo = 'none';
  // One statement would meet the one-active rule half way.
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as typeof sql;
    // One at a time, so the undo printed is the list that really was there before this one. Games go on reading.
    await tx`SET LOCAL lock_timeout = '10s'`;
    await tx`LOCK TABLE footballer_spelling_versions IN SHARE ROW EXCLUSIVE MODE`;
    undo = await active(tx);
    await tx`UPDATE footballer_spelling_versions SET active = false WHERE active AND version <> ${version}`;
    if (version === 'none') return;
    const done = await tx`UPDATE footballer_spelling_versions SET active = true WHERE version = ${version} AND sealed`;
    if (done.count !== 1) throw new Error(`No sealed version ${version}`);
  });
  console.log('Done. Undo: --activate', undo);
}

const file = arg('file');
const version = arg('activate');
if (!file === !version) throw new Error('Either --file or --activate');
try {
  await (version ? activate(version) : store(file!));
} finally {
  await sql.end();
}
