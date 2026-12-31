/**
 * Loads the prepared Kick Off topics of single countries and their number questions (harness.local_topics) from a private
 * file. Players see nothing of it: a topic is only suggested, and only while local_desk.ideas.topics is on. Dry run unless
 * --write: a dry run does the same work and takes it back. The same file twice changes nothing.
 *
 *   npx tsx scripts/local-topics-load.ts --target local|staging|production --file <topics.json> [--only <slug>] [--write]
 *   npx tsx scripts/local-topics-load.ts --target … --remove <slug> [--write]
 *
 * --remove takes out what was not used yet of one topic: the topic itself while nobody said yes to it, else its waiting
 * number questions. While it is being filled it has to be stopped on the Local page first. Prints slugs and counts, never a question.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { loadTopics, removeTopic, topicsFileSchema } from './local-topics-load.lib.js';

// Strict: a mistyped or unfinished option must not become another load than the one meant.
const { values } = parseArgs({ options: { target: { type: 'string' }, file: { type: 'string' }, only: { type: 'string' }, remove: { type: 'string' }, write: { type: 'boolean' } } });
const wanted = values.target as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
if ((values.file === undefined) === (values.remove === undefined) || (values.remove !== undefined && values.only !== undefined)) throw new Error('either --file or --remove');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const file = values.file === undefined ? null : topicsFileSchema.parse(JSON.parse(readFileSync(values.file, 'utf8')));

// By the rules the daily check applies later: what it would turn down unread does not go in.
if (file) {
  const { writtenFault } = await import('../src/modules/harness/harness.content-care.js');
  for (const t of file.topics) t.numbers.forEach(({ difficulty: _difficulty, fact: _fact, ...n }, i) => {
    const fault = writtenFault('stat', { ...n, id: 'zs-0000000000000000', category: { id: '00000000-0000-4000-8000-000000000000' } });
    if (fault) throw new Error(`${t.slug}, number question ${i + 1}: ${fault}`);
  });
}

const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
class DryRun extends Error {}
try {
  await sql.begin(async (t) => {
    const tx = t as unknown as typeof sql;
    await tx`SET LOCAL statement_timeout = '60s'`;
    await tx`SET LOCAL idle_in_transaction_session_timeout = '120s'`;
    await tx`SET LOCAL lock_timeout = '10s'`;
    if (file) for (const r of await loadTopics(tx, file, values.only)) console.log(`${r.slug}: ${r.topic}, ${r.added} number questions added, ${r.there} there already`);
    else console.log(await removeTopic(tx, values.remove!));
    if (!values.write) throw new DryRun();
  }).catch((e: unknown) => { if (!(e instanceof DryRun)) throw e; });
  console.log(values.write ? `Written to ${wanted}.` : 'Dry run: nothing was kept. Add --write.');
} finally {
  await sql.end();
}
process.exit(process.exitCode ?? 0);
