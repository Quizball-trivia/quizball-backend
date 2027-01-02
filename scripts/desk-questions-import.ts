/**
 * Puts questions made by hand, with their proof, on the local desk's own shelf and as cards on the checking page. Never into
 * the question bank, and to no player: that takes an editor's Good and the owner's switches, as for every desk question.
 * Needs the migrations up to 20261231290100. Both files are private and stay out of every repository.
 *
 *   npx tsx scripts/desk-questions-import.ts --file questions.json --checks checks.json                      only reads the files (checks: source, blind, language, repeat, and country if known)
 *   … --target local|staging|production                                                                      dry run on the database (production: PROD_READ_URL)
 *   … --target production --write --expect 102 [--undo undo.json]                                            writes (DATABASE_URL, port 5432)
 *   npx tsx scripts/desk-questions-import.ts --back --undo undo.json --target production [--write]            takes it back
 *
 * DATABASE_CA (the CA certificate from the Supabase settings, as text or as a file): the server has to prove who it is.
 *
 * Again with the same files: nothing happens. With other checks: only the checks of those questions change.
 */
import 'dotenv/config';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { importQuestions, lineTo, readChecks, readQuestions, refusedByDatabase, rowsOf, undoImport, type ImportUndo } from './desk-questions-import.lib.js';
import { resolveScriptConnection, wrapReadOnlyPermissionError } from './local-desk-load.lib.js';

const value = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const has = (name: string): boolean => process.argv.includes(`--${name}`);
const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8')) as unknown;

async function main(): Promise<void> {
  const [write, back] = [has('write'), has('back')];
  const [file, checksFile, expect] = [value('file'), value('checks'), value('expect')];
  if (!back && (!file || !checksFile)) throw new Error('--file <questions.json> and --checks <checks.json> are needed');
  if (back && !value('undo')) throw new Error('--back needs --undo <file>');
  if (expect !== undefined && !/^\d+$/.test(expect)) throw new Error('--expect is a number');

  const questions = back ? [] : readQuestions(json(file!));
  const checks = back ? new Map() : readChecks(json(checksFile!), questions);
  if (!back) {
    const cards = questions.map((q) => rowsOf(q, checks.get(q.id)!, 0).card);
    const count = (of: typeof cards) => ({ all: of.length, passed: of.filter((c) => c.all_passed).length, open: of.filter((c) => !c.all_passed && !c.has_failed).length, failed: of.filter((c) => c.has_failed).length });
    console.table(Object.fromEntries([...new Set(cards.map((c) => c.market))].sort().map((m) => [m, count(cards.filter((c) => c.market === m))])));
    if (!value('target') && !write) { console.log('The files are right. No database was asked: add --target for a dry run.'); return; }
  }

  const { url, target } = resolveScriptConnection({ wantedTarget: value('target'), write });
  if (write && !back && target.kind === 'production' && expect === undefined) throw new Error('--target production --write needs --expect <how many are new>, from the dry run');
  const { ssl, say } = lineTo(target.kind);
  if (say) console.warn(say);
  const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl });
  const undoFile = value('undo') ?? path.join(path.dirname(file ?? '.'), `undo-desk-questions-${target.kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  let kept = false;
  try {
    if (back) {
      const { removed, rechecked } = await undoImport(sql, json(undoFile), { write, target: target.kind });
      console.log(`${target.label}: ${write ? 'taken back' : 'could be taken back (dry run)'}: ${removed} questions, the checks of ${rechecked}.`);
      return;
    }
    const keep = (undo: ImportUndo) => { writeFileSync(undoFile, JSON.stringify(undo), { flag: 'wx', mode: 0o600 }); kept = true; };
    const r = await importQuestions(sql, questions, checks, { write, target: target.kind, ...(expect === undefined ? {} : { expect: Number(expect) }), keep });
    console.log(`${target.label}: ${write ? 'written' : 'dry run, nothing written'}. New: ${r.added.length}. Only their checks changed: ${r.rechecked.length}. There already: ${r.same.length}.`);
    if (kept) console.log(`Undo: npx tsx scripts/desk-questions-import.ts --back --undo ${undoFile} --target ${target.kind} --write`);
    else if (!write) console.log(`To write: --write --expect ${r.added.length}`);
  } catch (error) {
    // The database refused: nothing was written. After anything else nobody knows, and the file stays.
    if (kept && existsSync(undoFile) && refusedByDatabase(error)) renameSync(undoFile, `${undoFile}.not-written`);
    else if (kept) console.error(`Whether it was written is not known. Look at the database; the undo file stays: ${undoFile}`);
    throw wrapReadOnlyPermissionError(error, target.kind, write);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => { console.error((error as Error).message); process.exit(1); });
