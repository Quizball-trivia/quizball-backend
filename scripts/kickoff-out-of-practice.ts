/**
 * Questions the agents wrote whose id fell in the quarter the practice games send to browsers with their answers
 * (rankedBankSql): Kick Off can never ask them. Since 24 December new questions get an id outside it by themselves
 * (harness.new_item_id); this is for the ones before. Each gets a copy under a new id, and the old one is archived, so
 * matches that asked it keep what they point at.
 *
 *   npx tsx scripts/kickoff-out-of-practice.ts --target local|staging|production                          counts them
 *   npx tsx scripts/kickoff-out-of-practice.ts --target … --to-judge <new private file.json>              those no judge has read
 *   npx tsx scripts/kickoff-out-of-practice.ts --target … --write --journal <new file.json> [--limit 50]  moves the good ones
 *   npx tsx scripts/kickoff-out-of-practice.ts --target … --undo <journal.json> [--write]                 puts them back
 *
 * --since 2026-12-24 looks only at those written from that day on.
 * Only a question the quality judge calls good as it reads now is moved (scripts/content-quality-load.ts loads his
 * word). Nothing goes live by this: the daily check asks about it and its two checkers decide. Prints counts only.
 */
import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import postgres from 'postgres';
import { fromBank, poolIdOf, type BankRow } from '../src/modules/harness/harness.content-care.js';
import { resolvePistasSeedTarget as resolveSeedTarget, SEED_TARGETS, type PistasSeedTarget as SeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { englishHash, ZONE_PUBLISH_LOCK } from '../src/modules/room/content-checks.js';

type Sql = postgres.Sql;
interface Move { itemId: string; from: string; to: string }
interface Journal { target: string; at: string; moves: Move[] }

const inPractice = (id: string) => /^[0-3]/.test(createHash('md5').update(id).digest('hex'));
function newId(): string {
  for (;;) { const id = randomUUID(); if (!inPractice(id)) return id; }
}

function argsOf(argv: string[]) {
  const args = { write: false, target: undefined as SeedTarget | undefined, journal: '', undo: '', toJudge: '', since: '2026-01-01', limit: 50 };
  for (let i = 0; i < argv.length; i++) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (name === '--write') { args.write = true; continue; }
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
    if (name === '--target' && SEED_TARGETS.includes(value as SeedTarget)) args.target = value as SeedTarget;
    else if (name === '--journal') args.journal = value;
    else if (name === '--undo') args.undo = value;
    else if (name === '--to-judge') args.toJudge = value;
    else if (name === '--since' && /^\d{4}-\d{2}-\d{2}$/.test(value)) args.since = value;
    else if (name === '--limit' && /^[1-9]\d{0,2}$/.test(value)) args.limit = Number(value);
    else throw new Error(`Unknown argument ${name} ${value}`);
    i++;
  }
  return args;
}

/** A new file only the owner of the account can read, safely on disk before anything is written to the database. */
function save(path: string, content: unknown): void {
  const file = openSync(path, 'wx', 0o600);
  writeSync(file, JSON.stringify(content, null, 1));
  fsyncSync(file);
  closeSync(file);
}

// Tables that ask a question by its id: one they hold is left alone.
const HOLDERS = ['campaign_quiz_questions', 'campaign_quiz_manual_questions', 'partner_content_pool', 'wl_content_batch_rows', 'harness.question_watch', 'harness.question_repairs'];

interface Row extends BankRow { item_id: string; category: string; verdict: string | null; text_hash: string | null; pooled: boolean; held: boolean }
/** The agents' questions in the practice quarter that Kick Off could ask if it were not for their id. */
async function rowsOf(sql: Sql, { since = '2026-01-01', only = null }: { since?: string; only?: string | null }): Promise<Array<Row & { hash: string }>> {
  const held = HOLDERS.map((t) => `EXISTS (SELECT 1 FROM ${t} h WHERE h.question_id = q.id)`).join(' OR ');
  const rows = await sql<Row[]>`
    WITH w AS (SELECT i.id AS item_id, i.question_id, 'zq-' || left(encode(sha256(convert_to(i.question_id::text, 'UTF8')), 'hex'), 16) AS pool_id
                 FROM harness.items i WHERE i.mode = 'classic' AND i.stage = 'live' AND left(md5(i.question_id::text), 1) IN ('0', '1', '2', '3')
                  AND i.created_at >= ${since}::date
                  AND (${only}::uuid IS NULL OR i.question_id = ${only}::uuid))
    SELECT w.item_id, q.id, q.category_id, c.slug AS category, q.difficulty, q.prompt, qp.payload, j.verdict, j.text_hash,
           EXISTS (SELECT 1 FROM room_pool p WHERE p.game = 'zone_match' AND p.item_id = w.pool_id) AS pooled,
           (${sql.unsafe(held)} OR EXISTS (SELECT 1 FROM wl_questions h WHERE h.source_question_id = q.id)) AS held
      FROM w JOIN questions q ON q.id = w.question_id JOIN question_payloads qp ON qp.question_id = q.id JOIN categories c ON c.id = q.category_id
      LEFT JOIN content_quality j ON j.game = 'zone_match' AND j.item_id = w.pool_id
     WHERE q.type = 'mcq_single' AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible
     ORDER BY q.created_at DESC, q.id`;
  return rows.map((r) => ({ ...r, hash: englishHash({ prompt: r.prompt, options: (r.payload.options ?? []).map((o) => o.text), correctIndex: (r.payload.options ?? []).findIndex((o) => o.is_correct) }) }));
}

// Kick Off's category object only has to be well-formed here; the daily check puts the real one in.
const askable = (r: Row) => fromBank(r, { id: r.category_id, name: r.prompt, imageUrl: null, icon: null }) !== null;

async function move(tx: Sql, m: Move, hash: string): Promise<string> {
  const [now] = await tx<Array<{ status: string }>>`
    SELECT q.status FROM questions q JOIN harness.items i ON i.question_id = q.id AND i.id = ${m.itemId}::uuid WHERE q.id = ${m.from}::uuid FOR UPDATE OF q, i`;
  const [row] = await rowsOf(tx, { only: m.from });
  if (now?.status !== 'published' || !row || row.hash !== hash || row.held || row.pooled) return 'changed meanwhile';
  await tx`INSERT INTO questions (id, category_id, type, difficulty, status, prompt, explanation, created_at, created_by, ranked_eligible, visibility)
    SELECT ${m.to}::uuid, category_id, type, difficulty, status, prompt, explanation, created_at, created_by, ranked_eligible, visibility FROM questions WHERE id = ${m.from}::uuid`;
  await tx`INSERT INTO question_payloads (question_id, payload) SELECT ${m.to}::uuid, payload FROM question_payloads WHERE question_id = ${m.from}::uuid`;
  await tx`INSERT INTO content_quality (game, item_id, text_hash, verdict, reasons, models, judged_at)
    SELECT game, ${poolIdOf(m.to)}, text_hash, verdict, reasons, models, judged_at FROM content_quality WHERE game = 'zone_match' AND item_id = ${poolIdOf(m.from)}`;
  await tx`UPDATE harness.items SET question_id = ${m.to}::uuid WHERE id = ${m.itemId}::uuid`;
  await tx`UPDATE questions SET status = 'archived' WHERE id = ${m.from}::uuid`;
  return '';
}

/** Back as it was, unless the copy is in use by now. */
async function moveBack(tx: Sql, m: Move, write: boolean): Promise<string> {
  const [copy] = await tx<Array<{ status: string }>>`SELECT status FROM questions WHERE id = ${m.to}::uuid FOR UPDATE`;
  if (!copy) return 'not moved';
  const [{ used }] = await tx<Array<{ used: boolean }>>`
    SELECT (EXISTS (SELECT 1 FROM room_pool WHERE game = 'zone_match' AND item_id = ${poolIdOf(m.to)})
      OR EXISTS (SELECT 1 FROM match_questions WHERE question_id = ${m.to}::uuid)
      OR EXISTS (SELECT 1 FROM harness.content_rounds r, jsonb_array_elements(r.asked) a WHERE r.game = 'zone_match' AND r.status = 'checking' AND a->>'id' = ${poolIdOf(m.to)})
      OR ${tx.unsafe([...HOLDERS.map((t) => `EXISTS (SELECT 1 FROM ${t} h WHERE h.question_id = '${m.to}'::uuid)`), `EXISTS (SELECT 1 FROM wl_questions h WHERE h.source_question_id = '${m.to}'::uuid)`].join(' OR '))}) AS used`;
  if (used) return 'in use';
  if (!write) return '';
  await tx`UPDATE questions SET status = 'published' WHERE id = ${m.from}::uuid`;
  await tx`UPDATE harness.items SET question_id = ${m.from}::uuid WHERE id = ${m.itemId}::uuid AND question_id = ${m.to}::uuid`;
  await tx`DELETE FROM content_quality WHERE game = 'zone_match' AND item_id = ${poolIdOf(m.to)}`;
  await tx`DELETE FROM content_checks WHERE game = 'zone_match' AND item_id = ${poolIdOf(m.to)}`;
  await tx`DELETE FROM questions WHERE id = ${m.to}::uuid`;
  return '';
}

async function main(): Promise<void> {
  const args = argsOf(process.argv.slice(2));
  const target = resolveSeedTarget(process.env.DATABASE_URL, args.target);
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  const say = (text: string) => console.log(`[practice] ${text}`);
  // Every Kick Off publisher and every draw of the shows and the league takes these, in this order.
  const locked = <T>(fn: (tx: Sql) => Promise<T>) => sql.begin(async (t) => {
    const tx = t as unknown as Sql;
    await tx`SET LOCAL statement_timeout = '20s'`;
    for (const lock of ['harness_show_pack_build', 'wl_content_allocation', ZONE_PUBLISH_LOCK]) await tx`SELECT pg_advisory_xact_lock(hashtext(${lock}))`;
    return fn(tx);
  });
  say(`database: ${target.label}`);
  try {
    if (args.undo) {
      const journal = JSON.parse(readFileSync(args.undo, 'utf8')) as Journal;
      if (journal.target !== target.kind) throw new Error(`this journal is of ${journal.target}`);
      const count: Record<string, number> = {};
      for (const m of journal.moves) {
        const why = await locked((tx) => moveBack(tx, m, args.write)) || (args.write ? 'put back' : 'would be put back');
        count[why] = (count[why] ?? 0) + 1;
      }
      say(JSON.stringify(count));
      return;
    }
    const rows = (await rowsOf(sql, args)).filter((r) => !r.pooled);
    const read = (r: { hash: string; text_hash: string | null }) => r.text_hash === r.hash;
    const usable = rows.filter((r) => !r.held && askable(r));
    const good = usable.filter((r) => read(r) && r.verdict === 'good');
    const unread = usable.filter((r) => !read(r));
    say(JSON.stringify({ written: rows.length, heldElsewhere: rows.filter((r) => r.held).length, canBeAsked: usable.length, judgedGood: good.length, judgedOtherwise: usable.length - good.length - unread.length, notJudged: unread.length }));
    if (args.toJudge) {
      const text = (v: unknown) => String((v as { en?: unknown } | undefined)?.en ?? '');
      save(args.toJudge, { game: 'zone_match', toJudge: unread.map((r) => ({ item_id: poolIdOf(r.id), text_hash: r.hash, category: r.category, difficulty: r.difficulty, question: text(r.prompt), options: r.payload.options!.map((o) => text(o.text)), right: r.payload.options!.findIndex((o) => o.is_correct) })) });
      say(`${unread.length} questions for the quality judge in ${args.toJudge} (private: it has the answers)`);
    }
    const now = good.slice(0, args.limit);
    if (!args.write) { say(`dry run: ${now.length} would get a new id; add --write --journal <new file.json>`); return; }
    if (!now.length) return;
    if (!args.journal) throw new Error('--journal <new file.json> is needed');
    const moves = now.map((r) => ({ itemId: r.item_id, from: r.id, to: newId() }));
    save(args.journal, { target: target.kind, at: new Date().toISOString(), moves } satisfies Journal);
    let done = 0;
    for (const [i, m] of moves.entries()) if (!(await locked((tx) => move(tx, m, now[i]!.hash)))) done += 1;
    say(`${done} got a new id, ${moves.length - done} changed meanwhile and were left; undo: --undo ${args.journal}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(`[practice] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
