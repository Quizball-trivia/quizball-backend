import { existsSync, readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { z } from 'zod';
import { COUNTRY_META, buildPlayerPreview } from '../src/modules/harness/harness.local-desk.pure.js';
import { readBankQuestions, repeatsOf } from '../src/modules/harness/harness.repeats.js';
import { LOCAL_DESK_LOAD_LOCK } from './local-desk-load.lib.js';

// Questions made by hand, with their proof, from a private file onto the local desk's shelf (harness.local_desk_questions,
// migration 20261231290100) and as cards onto the checking page. Nothing here puts one
// into the question bank: harness.local_shelf_joins() (20261231390300) does, for its country alone, and HQ calls it every half hour.

export const LANGS = ['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
/** As the database gives it back, so that a file with capital letters finds its own questions again. */
const uuid = z.string().uuid().toLowerCase();
const line = (max: number) => z.string().trim().min(1).max(max);
const everyLanguage = (max: number) => z.object(Object.fromEntries(LANGS.map((l) => [l, line(max)])) as Record<(typeof LANGS)[number], z.ZodString>).strict();

const quoteSchema = z.object({
  url: z.string().url().regex(/^https:\/\//), title: line(300), quote: line(1000),
  /** Where on the page it stands ("Page > Section"), and over a table row its column names. */
  heading: z.string().trim().max(1000).optional(), columns: z.string().trim().max(1000).optional(),
  kind: z.string().optional(), section: z.string().optional(), table: z.string().optional(),
}).strict();
/** One quote as the card shows it: where it stands, the column names over a table row, the words. */
const shown = (q: z.infer<typeof quoteSchema>) => [q.heading || q.title, q.columns, q.quote].filter(Boolean).join('\n');
const passageOf = (quotes: ReadonlyArray<z.infer<typeof quoteSchema>>) => quotes.map(shown).join('\n\n');
/** What harness.local_desk_questions.passage takes. A proof is never cut to fit. */
const PASSAGE_MAX = 20_000;
const difficulty = z.enum(['easy', 'medium', 'hard']);
const questionSchema = z.object({
  key: line(40), type: z.literal('moneyDrop'), market: z.string().refine((m) => Object.hasOwn(COUNTRY_META, m), 'no country of the desk'), id: uuid, difficulty, why: line(500),
  content: z.object({
    id: uuid, type: z.literal('mcq_single'), prompt: everyLanguage(400), difficulty, explanation: z.unknown().optional(),
    payload: z.object({ type: z.literal('mcq_single'), options: z.array(z.object({ id: z.string().uuid(), text: everyLanguage(200), is_correct: z.boolean() }).strict()).length(4) }).strict(),
  }).strict(),
  quotes: z.array(quoteSchema).min(1).max(10),
}).strict().superRefine((q, ctx) => {
  const wrong = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if (q.content.id !== q.id) wrong('its content has another id');
  if (q.content.difficulty !== q.difficulty) wrong('its content has another difficulty');
  const { options } = q.content.payload;
  if (options.filter((o) => o.is_correct).length !== 1) wrong('not exactly one right option');
  if (new Set(options.map((o) => o.id.toLowerCase())).size !== 4) wrong('two options with one id');
  for (const l of LANGS) if (new Set(options.map((o) => o.text[l].toLocaleLowerCase())).size !== 4) wrong(`two options are the same in ${l}`);
  const letters = [...passageOf(q.quotes)].length;
  if (letters > PASSAGE_MAX) wrong(`its quotes with their headings have ${letters} letters together, the shelf takes ${PASSAGE_MAX}: leave out what proves nothing`);
  if (q.quotes[0] && q.quotes[0].quote.length < 20) wrong('its first quote is shorter than 20 letters: put the telling one first');
});
export type HandQuestion = z.infer<typeof questionSchema>;

const stateSchema = z.enum(['passed', 'failed', 'not done']);
const checkSchema = z.union([stateSchema, z.object({ state: stateSchema, by: line(80).optional(), note: line(400).optional() }).strict()]).transform((c) => (typeof c === 'string' ? { state: c } : c));
/** `not_same_as`: the id of each question it looks like (the dry run names them), and why it is another fact. */
const repeatSchema = z.union([stateSchema, z.object({ state: stateSchema, by: line(80).optional(), note: line(400).optional(), not_same_as: z.record(uuid, line(400)).optional() }).strict()]).transform((c): RepeatCheck => (typeof c === 'string' ? { state: c } : c));
export type HandCheck = { state: 'passed' | 'failed' | 'not done'; by?: string; note?: string };
/**
 * The three that must have passed, and two more, of which a no stops the question too. What is not known of the country is only
 * shown. The repeat has to be looked at before the import: whether the whole bank, the quiz pages too, asks the same fact
 * already, and who looked.
 */
const checksOfOne = z.object({
  source: checkSchema, blind: checkSchema, language: checkSchema, country: checkSchema.optional(),
  repeat: repeatSchema.refine((c) => c.state !== 'not done', 'look first whether the bank asks the same fact already').refine((c) => c.state !== 'passed' || Boolean(c.by), 'say who looked for the same fact in the whole bank ("by")'),
}).strict();
export type RepeatCheck = HandCheck & { not_same_as?: Record<string, string> };
/** `repeat` is missing on questions that came in before it had to be there: those stay as they are. */
export type HandChecks = { source: HandCheck; blind: HandCheck; language: HandCheck; country?: HandCheck; repeat?: RepeatCheck };
const DECIDE = ['source', 'blind', 'language'] as const;

function read<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: unknown, what: string): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`${what}:\n${parsed.error.issues.slice(0, 20).map((i) => `  ${i.path.join('.') || '(all)'}: ${i.message}`).join('\n')}`);
}
function twice(values: readonly string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

/** Pure: the file of questions, whole or not at all. */
export function readQuestions(raw: unknown): HandQuestion[] {
  const all = read(z.array(questionSchema).min(1).max(1000), raw, 'The file of questions is not right');
  const double = [...twice(all.map((q) => q.id)), ...twice(all.map((q) => q.key)), ...twice(all.map((q) => q.content.prompt.en.toLowerCase()))];
  if (double.length) throw new Error(`Twice in the file of questions: ${double.join(', ')}`);
  return all;
}
/** Pure: {"<id>": {"source": "passed", "blind": {"state": "failed", "by": "…", "note": "…"}, "language": "not done"}}, for exactly these questions. */
export function readChecks(raw: unknown, questions: readonly HandQuestion[]): Map<string, HandChecks> {
  const double = twice(Object.keys((raw ?? {}) as object).map((id) => id.toLowerCase()));
  if (double.length) throw new Error(`Twice in the file of checks: ${double.join(', ')}`);
  const all = new Map(Object.entries(read(z.record(uuid, checksOfOne), raw, 'The file of checks is not right'))) as Map<string, HandChecks>;
  const missing = questions.filter((q) => !all.has(q.id)).map((q) => q.key);
  const strange = [...all.keys()].filter((id) => !questions.some((q) => q.id === id));
  if (missing.length || strange.length) throw new Error(`The checks are not of these questions.${missing.length ? ` Without checks: ${missing.join(', ')}.` : ''}${strange.length ? ` Of no question here: ${strange.join(', ')}.` : ''}`);
  return all;
}

export interface ShelfRow { id: string; country: string; difficulty: string; state: 'written' | 'ready'; prompt: unknown; options: unknown; why_local: string; proof: unknown; passage: string; by_hand: { key: string; made_by: string; quotes: unknown[]; checks: HandChecks } }
export interface CardRow { market: string; question_id: string; difficulty: string; sort_order: number; all_passed: boolean; has_failed: boolean; blocked_reason: string | null; blocked_reason_ka: string | null; preview_en: unknown; preview_ka: unknown; proof: unknown; checks: unknown }

const SAID = { passed: ['Passed', 'passed'], failed: ['Failed', 'failed'], 'not done': ['Not done yet', 'open'] } as const;

/** Pure: what the checks make of a question. `all_passed` is what the database calls ready. */
export function verdict(difficulty: HandQuestion['difficulty'], c: HandChecks) {
  const point = (key: string, check: HandCheck | undefined) => {
    const [words, state] = SAID[check?.state ?? 'not done'];
    return { key, state, detail: check?.note ?? words };
  };
  const stopped = [...DECIDE, 'country' as const, 'repeat' as const].filter((k) => c[k]?.state === 'failed');
  const names = { source: ['source', 'წყარო'], blind: ['second reader', 'მეორე წამკითხველი'], language: ['languages', 'ენები'], country: ['country', 'ქვეყანა'], repeat: ['repeat', 'გამეორება'] } as const;
  return {
    all_passed: stopped.length === 0 && DECIDE.every((k) => c[k].state === 'passed'),
    has_failed: stopped.length > 0,
    blocked_reason: stopped.length ? `Failed: ${stopped.map((k) => names[k][0]).join(', ')}` : null,
    blocked_reason_ka: stopped.length ? `ვერ გაიარა: ${stopped.map((k) => names[k][1]).join(', ')}` : null,
    checks: [
      point('a', c.source), point('b', c.blind), point('c', c.country), point('d', c.repeat),
      { key: 'e', state: 'open', detail: `${difficulty[0]!.toUpperCase()}${difficulty.slice(1)} is a guess (under 20 plays)` }, point('f', c.language),
    ],
  };
}

/** Pure: the row of the shelf and the card. */
export function rowsOf(q: HandQuestion, checks: HandChecks, place: number): { shelf: ShelfRow; card: CardRow } {
  const [first] = q.quotes;
  const text = passageOf(q.quotes);
  const { checks: points, ...v } = verdict(q.difficulty, checks);
  const pages = q.quotes.map(({ url, title }) => ({ url, title })).filter((p, i, all) => all.findIndex((x) => x.url === p.url) === i);
  const as = { prompt: q.content.prompt, payload: q.content.payload } as unknown as Parameters<typeof buildPlayerPreview>[0];
  return {
    shelf: {
      id: q.id, country: q.market, difficulty: q.difficulty, state: v.all_passed ? 'ready' : 'written', prompt: q.content.prompt, options: q.content.payload.options, why_local: q.why,
      proof: { url: first!.url, title: first!.title, quote: first!.quote, ...(first!.columns ? { heading: first!.columns } : {}) }, passage: text,
      by_hand: { key: q.key, made_by: 'agent helper', quotes: q.quotes, checks },
    },
    card: {
      market: q.market, question_id: q.id, difficulty: q.difficulty, sort_order: place, ...v, preview_en: buildPlayerPreview(as, 'en'), preview_ka: buildPlayerPreview(as, 'ka'),
      proof: { quote: text, sourceTitle: first!.title, sourceUrl: first!.url, ...(pages.length > 1 ? { pages } : {}) }, checks: points,
    },
  };
}

/** Pure: the same value whatever the order of its keys. */
export const canonical = (v: unknown): string => JSON.stringify(v, (_, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const contentOf = (r: ShelfRow) => canonical([r.id, r.country, r.difficulty, r.prompt, r.options, r.why_local, r.proof, r.by_hand.key, r.by_hand.quotes]);

const undoSchema = z.object({
  version: z.literal(1), target: z.enum(['local', 'staging', 'production']), writtenAt: z.string(),
  added: z.array(z.object({ id: uuid, market: z.string(), content: z.string(), checks: z.unknown() }).strict()),
  rechecked: z.array(z.object({ id: uuid, market: z.string(), before: z.unknown(), after: z.unknown() }).strict()),
}).strict();
export type ImportUndo = z.infer<typeof undoSchema>;

const LIMITS = ['SET LOCAL lock_timeout = \'2s\'', 'SET LOCAL statement_timeout = \'10s\'', 'SET LOCAL idle_in_transaction_session_timeout = \'15s\'', 'SET LOCAL row_security = off'];
class Rollback extends Error {}
/** Every read and write of this script happens in here, and the settings end with it. */
async function transaction<T>(sql: postgres.Sql, write: boolean, work: (tx: postgres.Sql) => Promise<T>): Promise<T> {
  let out!: T;
  try {
    await sql.begin(write ? 'READ WRITE' : 'READ ONLY', async (t) => {
      const tx = t as unknown as postgres.Sql;
      for (const limit of LIMITS) await tx.unsafe(limit);
      const [there] = await tx<Array<{ yes: boolean }>>`
        SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('harness.local_desk_cards') AND attname = 'by_hand' AND NOT attisdropped)
           AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.questions'::regclass AND tgname = 'local_desk_question_stays_out' AND tgenabled <> 'D') AS yes`;
      if (!there!.yes) throw new Error('This database has no shelf for these questions yet: release the backend with the migrations 20261231280000, 20261231280100, 20261231290000 and 20261231290100 first');
      if (write) {
        const [lock] = await tx<Array<{ mine: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK})) AS mine`;
        if (!lock!.mine) throw new Error('Somebody else is loading the desk now; try again');
      }
      out = await work(tx);
      if (!write) throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out;
}
const shelfOf = (tx: postgres.Sql, ids: string[]) => tx<Array<ShelfRow & { card: boolean; out: boolean }>>`
  SELECT q.id, q.country, q.difficulty, q.state, q.prompt, q.options, q.why_local, q.proof, q.passage, q.by_hand, c.question_id IS NOT NULL AS card, c.out_at IS NOT NULL AS out
    FROM harness.local_desk_questions q LEFT JOIN harness.local_desk_cards c ON c.question_id = q.id AND c.market = q.country AND c.challenge_type = 'moneyDrop' AND c.by_hand
   WHERE q.id = ANY(${tx.array(ids)}::uuid[])`;

/**
 * What the new ones look like, by the rule HQ counts repeats with: in the bank, on the shelf, and among themselves. It can be
 * wrong, and it does not see every repeat, so it takes the place of nobody's look: whoever looked says for each of them, by its
 * id, why it is another fact. Read by itself, before the import: nothing waits for it and nothing is locked.
 */
async function lookAlikes(sql: postgres.Sql, questions: readonly HandQuestion[], checks: ReadonlyMap<string, HandChecks>): Promise<Map<string, string[]>> {
  const { fresh, asked } = await transaction(sql, false, async (tx) => {
    const there = new Set((await shelfOf(tx, questions.map((q) => q.id))).map((r) => r.id));
    const fresh = questions.filter((q) => !there.has(q.id));
    if (!fresh.length) return { fresh, asked: [] };
    // The whole bank: some 2 seconds, up to 7 when the database has to fetch it from disk.
    await tx`SET LOCAL statement_timeout = '30s'`;
    const shelf = await tx<Array<{ id: string; prompt: string; answer: string | null; createdAt: Date }>>`
      SELECT d.id, d.prompt ->> 'en' AS prompt, (SELECT o -> 'text' ->> 'en' FROM jsonb_array_elements(d.options) o WHERE o ->> 'is_correct' = 'true' LIMIT 1) AS answer, d.created_at AS "createdAt"
        FROM harness.local_desk_questions d WHERE d.game = 'moneyDrop' AND d.state <> 'refused' AND d.prompt ->> 'en' IS NOT NULL AND jsonb_typeof(d.options) = 'array'`;
    return { fresh, asked: [...new Map([...shelf.map((q) => ({ ...q, answer: q.answer ?? '', createdAt: new Date(q.createdAt) })), ...await readBankQuestions(tx)].map((q) => [q.id, q])).values()] };
  });
  const key = new Map(fresh.map((q) => [q.id, q.key]));
  const said = (a: string, b: string) => Boolean(checks.get(a)?.repeat?.not_same_as?.[b] ?? checks.get(b)?.repeat?.not_same_as?.[a]);
  const out = new Map<string, string[]>();
  for (const p of repeatsOf(fresh.map((q) => ({ id: q.id, prompt: q.content.prompt.en, answer: q.content.payload.options.find((o) => o.is_correct)!.text.en })), asked)) {
    if (said(p.questionId, p.twinId) || checks.get(p.questionId)?.repeat?.state === 'failed') continue;
    const twin = key.has(p.twinId) ? `${key.get(p.twinId)} (${p.twinId})` : p.twinId;
    out.set(p.questionId, [...(out.get(p.questionId) ?? []), `${key.get(p.questionId)}: it looks like ${twin}, "${p.twinPrompt}". The same fact: leave it out. Another one: say why in its repeat check, "not_same_as": {"${p.twinId}": "why"}`]);
  }
  return out;
}

export interface ImportResult { added: string[]; same: string[]; rechecked: string[]; ready: number; open: number; failed: number }

/**
 * Puts the questions on the shelf and their cards on the page. By id: one that is there already stays as it is; when only its
 * checks are others now, those are brought up to date, also after somebody has decided on it. One whose text is another is
 * refused, and with it everything. `keep` gets the undo before anything is written.
 */
export async function importQuestions(sql: postgres.Sql, questions: readonly HandQuestion[], checks: ReadonlyMap<string, HandChecks>, how: { write: boolean; target: ImportUndo['target']; expect?: number; keep?: (undo: ImportUndo) => void }): Promise<ImportResult> {
  const rows = questions.map((q) => rowsOf(q, checks.get(q.id)!, 0));
  const ids = questions.map((q) => q.id);
  const key = new Map(questions.map((q) => [q.id, q.key]));
  const alike = await lookAlikes(sql, questions, checks);
  return transaction(sql, how.write, async (tx) => {
    const there = new Map((await shelfOf(tx, ids)).map((r) => [r.id, r]));
    const taken = await tx<Array<{ id: string; why: string }>>`
      SELECT id, 'its id is in the question bank' AS why FROM public.questions WHERE id = ANY(${tx.array(ids)}::uuid[]) AND visibility <> 'local'
      UNION ALL SELECT question_id, 'its id has a card that is not one of these' FROM harness.local_desk_cards WHERE question_id = ANY(${tx.array(ids)}::uuid[]) AND NOT by_hand
      UNION ALL SELECT f.id, 'the question bank asks it word for word' FROM unnest(${tx.array(ids)}::uuid[], ${tx.array(questions.map((q) => q.content.prompt.en.toLowerCase()))}::text[]) AS f (id, said)
        JOIN public.questions b ON lower(b.prompt ->> 'en') = f.said AND b.type = 'mcq_single' AND b.status = 'published' AND b.id <> f.id
      UNION ALL SELECT f.id, 'the desk asks it word for word' FROM unnest(${tx.array(ids)}::uuid[], ${tx.array(questions.map((q) => q.content.prompt.en.toLowerCase()))}::text[]) AS f (id, said)
        JOIN harness.local_desk_questions d ON lower(d.prompt ->> 'en') = f.said AND d.state <> 'refused' AND d.id <> f.id`;
    const trouble = taken.map((t) => `${key.get(t.id)}: ${t.why}`);
    for (const { shelf } of rows) {
      const had = there.get(shelf.id);
      if (had && (!had.by_hand || !had.card)) trouble.push(`${key.get(shelf.id)}: its id is on the shelf without being one of these`);
      else if (had && contentOf(had) !== contentOf(shelf)) trouble.push(`${key.get(shelf.id)}: it is on the shelf with another text`);
    }
    const added = rows.filter((r) => !there.has(r.shelf.id));
    for (const r of added) trouble.push(...alike.get(r.shelf.id) ?? []);
    if (trouble.length) throw new Error(`Nothing is imported:\n  ${trouble.join('\n  ')}`);

    // In the order of the file, and before everything its country has, also what an import before this one put first.
    const first = new Map((await tx<Array<{ market: string; first: number }>>`SELECT market, min(sort_order)::int AS first FROM harness.local_desk_cards GROUP BY 1`).map((r) => [r.market, r.first]));
    for (const [i, { card }] of added.entries()) card.sort_order = Math.min(0, first.get(card.market) ?? 0) - added.length + i;
    const rechecked = rows.filter((r) => there.has(r.shelf.id) && canonical(there.get(r.shelf.id)!.by_hand.checks) !== canonical(r.shelf.by_hand.checks));
    const result: ImportResult = {
      added: added.map((r) => r.shelf.id), rechecked: rechecked.map((r) => r.shelf.id), same: ids.filter((id) => there.has(id) && !rechecked.some((r) => r.shelf.id === id)),
      ready: rows.filter((r) => r.card.all_passed).length, open: rows.filter((r) => !r.card.all_passed && !r.card.has_failed).length, failed: rows.filter((r) => r.card.has_failed).length,
    };
    if (!how.write) return result;
    if (how.expect !== undefined && how.expect !== added.length) throw new Error(`Nothing is imported: ${added.length} would be new, not ${how.expect}`);
    if (!added.length && !rechecked.length) return result;
    how.keep?.({
      version: 1, target: how.target, writtenAt: new Date().toISOString(), added: added.map((r) => ({ id: r.shelf.id, market: r.shelf.country, content: contentOf(r.shelf), checks: r.shelf.by_hand.checks })),
      rechecked: rechecked.map((r) => ({ id: r.shelf.id, market: r.shelf.country, before: there.get(r.shelf.id)!.by_hand.checks, after: r.shelf.by_hand.checks })),
    });
    if (added.length) {
      await tx`
        INSERT INTO harness.local_desk_questions (id, country, game, difficulty, state, prompt, options, why_local, proof, passage, writer_maker, writer_model, by_hand)
        SELECT r.id, r.country, 'moneyDrop', r.difficulty, r.state, r.prompt, r.options, r.why_local, r.proof, r.passage, 'claude', r.by_hand ->> 'made_by', r.by_hand
          FROM jsonb_to_recordset(${tx.json(added.map((r) => r.shelf) as never)}::jsonb) AS r (id uuid, country text, difficulty text, state text, prompt jsonb, options jsonb, why_local text, proof jsonb, passage text, by_hand jsonb)`;
      await tx`
        INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, by_hand, difficulty, sort_order, all_passed, has_failed, blocked_reason, blocked_reason_ka, preview_en, preview_ka, proof, checks)
        SELECT 'moneyDrop', r.market, r.question_id, true, r.difficulty, r.sort_order, r.all_passed, r.has_failed, r.blocked_reason, r.blocked_reason_ka, r.preview_en, r.preview_ka, r.proof, r.checks
          FROM jsonb_to_recordset(${tx.json(added.map((r) => r.card) as never)}::jsonb) AS r (market text, question_id uuid, difficulty text, sort_order integer, all_passed boolean, has_failed boolean, blocked_reason text, blocked_reason_ka text, preview_en jsonb, preview_ka jsonb, proof jsonb, checks jsonb)`;
    }
    for (const r of rechecked) await putChecks(tx, r.shelf.id, r.shelf.country, r.shelf.difficulty as HandQuestion['difficulty'], r.shelf.by_hand.checks);
    return result;
  });
}

/** The card first, as everywhere on the desk. What an editor has decided stays; a question that is no longer ready is dealt to nobody. */
async function putChecks(tx: postgres.Sql, id: string, market: string, level: HandQuestion['difficulty'], checks: HandChecks): Promise<void> {
  const v = verdict(level, checks);
  await tx`UPDATE harness.local_desk_cards SET all_passed = ${v.all_passed}, has_failed = ${v.has_failed}, blocked_reason = ${v.blocked_reason}, blocked_reason_ka = ${v.blocked_reason_ka}, checks = ${tx.json(v.checks as never)}, updated_at = now()
            WHERE challenge_type = 'moneyDrop' AND market = ${market} AND question_id = ${id}::uuid AND by_hand`;
  await tx`UPDATE harness.local_desk_questions SET state = ${v.all_passed ? 'ready' : 'written'}, by_hand = jsonb_set(by_hand, '{checks}', ${tx.json(checks as never)}), updated_at = now() WHERE id = ${id}::uuid`;
  // Of one that is in the bank the bank has the last word. Whether it comes back is for a person in HQ.
  if (!v.all_passed) await tx`UPDATE public.questions SET status = 'archived' WHERE id = ${id}::uuid AND visibility = 'local' AND status = 'published'`;
}

/** Takes one import back, whole or not at all: not once a person has decided on a question it touches, a player has had one, or a later import has changed one. */
export async function undoImport(sql: postgres.Sql, raw: unknown, how: { write: boolean; target: ImportUndo['target'] }): Promise<{ removed: number; rechecked: number }> {
  const undo = read(undoSchema, raw, 'The undo file is not right') as ImportUndo;
  if (undo.target !== how.target) throw new Error(`The undo file is of ${undo.target}, not of ${how.target}`);
  const ids = undo.added.map((a) => a.id);
  /** Every question it touches, also one of which only the checks changed: what was decided was decided on those checks. */
  const all = [...ids, ...undo.rechecked.map((r) => r.id)];
  return transaction(sql, how.write, async (tx) => {
    // First the question in the bank, then its card: the order of a change in the bank, whose trigger writes the card. What is read
    // below is what is deleted. A review under way ends first, and a later one finds no card.
    if (how.write) {
      await tx`SELECT 1 FROM public.questions WHERE id = ANY(${tx.array(all)}::uuid[]) ORDER BY id FOR UPDATE`;
      await tx`SELECT 1 FROM public.question_payloads WHERE question_id = ANY(${tx.array(all)}::uuid[]) ORDER BY question_id FOR UPDATE`;
    }
    if (how.write) await tx`SELECT 1 FROM harness.local_desk_cards WHERE question_id = ANY(${tx.array(all)}::uuid[]) AND by_hand ORDER BY question_id FOR UPDATE`;
    const there = new Map((await shelfOf(tx, all)).map((r) => [r.id, r]));
    const used = await tx<Array<{ id: string; why: string }>>`
      SELECT DISTINCT question_id AS id, 'somebody has decided on it' AS why FROM harness.local_desk_decisions WHERE game = 'moneyDrop' AND question_id = ANY(${tx.array(all)}::uuid[])
      UNION SELECT item_id::uuid, 'somebody has decided on it' FROM harness.content_marks WHERE game = 'local-moneyDrop' AND item_id = ANY(${tx.array(all)}::text[])
      UNION SELECT question_id, 'a player has had it' FROM harness.local_desk_served WHERE question_id = ANY(${tx.array(all)}::uuid[])
      UNION SELECT q.id, 'it was changed or taken out in the question bank' FROM public.questions q JOIN public.question_payloads p ON p.question_id = q.id JOIN harness.local_desk_questions d ON d.id = q.id
             WHERE q.id = ANY(${tx.array(all)}::uuid[]) AND (q.prompt <> d.prompt OR p.payload -> 'options' <> d.options OR (d.state = 'ready' AND q.status <> 'published'))`;
    const trouble = used.map((u) => `${there.get(u.id)?.by_hand?.key ?? u.id}: ${u.why}`);
    const changed = (id: string, checks: unknown, content?: string) => {
      const now = there.get(id);
      if (!now?.by_hand || !now.card) trouble.push(`${id}: it is not there any more`);
      else if (canonical(now.by_hand.checks) !== canonical(checks) || (content !== undefined && (now.out || contentOf(now) !== content))) trouble.push(`${now.by_hand.key}: it has changed since`);
    };
    for (const a of undo.added) changed(a.id, a.checks, a.content);
    for (const r of undo.rechecked) changed(r.id, r.after);
    if (trouble.length) throw new Error(`Nothing is taken back:\n  ${trouble.join('\n  ')}`);
    if (how.write) {
      await tx`DELETE FROM public.daily_home_items WHERE question_id = ANY(${tx.array(ids)}::uuid[])`;
      await tx`DELETE FROM public.questions WHERE id = ANY(${tx.array(ids)}::uuid[]) AND visibility = 'local'`;
      await tx`DELETE FROM harness.local_desk_cards WHERE question_id = ANY(${tx.array(ids)}::uuid[]) AND by_hand`;
      await tx`DELETE FROM harness.local_desk_questions WHERE id = ANY(${tx.array(ids)}::uuid[]) AND by_hand IS NOT NULL`;
      for (const r of undo.rechecked) {
        const now = there.get(r.id)!;
        await putChecks(tx, r.id, r.market, now.difficulty as HandQuestion['difficulty'], r.before as HandChecks);
      }
    }
    return { removed: ids.length, rechecked: undo.rechecked.length };
  });
}

/**
 * Whether the database itself has said that nothing was written: it refused, and with that the transaction is over. A line that
 * broke, a server that went down or a pooler that lost its server say nothing of the kind, whatever their code looks like.
 */
export function refusedByDatabase(error: unknown): boolean {
  const { name, code } = (error ?? {}) as { name?: string; code?: unknown };
  return name === 'PostgresError' && typeof code === 'string' && code !== '40003' && /^(?:(?:22|23|25|40|42|44|54|55|P0)[0-9A-Z]{3}|57014)$/.test(code);
}

/**
 * How the script speaks to the database. With DATABASE_CA (the certificate of its issuer, as text or as a file) the server has
 * to prove who it is. Without it the line is only encrypted, as it always was, and `say` says so. One that cannot be read stops
 * the script: whoever sets it wants the proof.
 */
export function lineTo(kind: 'local' | 'staging' | 'production', env: NodeJS.ProcessEnv = process.env): { ssl: false | 'require' | { ca: string; rejectUnauthorized: true }; say: string | null } {
  if (kind === 'local') return { ssl: false, say: null };
  const set = env.DATABASE_CA?.trim();
  if (!set) return { ssl: 'require', say: 'The line is encrypted, but nobody checks that it is really the database that answers: DATABASE_CA is not set (the CA certificate from the Supabase settings, as text or as a file).' };
  const ca = set.includes('-----BEGIN') ? set.replaceAll('\\n', '\n') : existsSync(set) ? readFileSync(set, 'utf8') : '';
  if (!/-----BEGIN CERTIFICATE-----[^]+-----END CERTIFICATE-----/.test(ca)) throw new Error('DATABASE_CA is neither a certificate nor a file with one');
  return { ssl: { ca, rejectUnauthorized: true }, say: null };
}
