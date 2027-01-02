import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { contentHash, kickOffPoolId, kickOffStatPoolId, takePublishLock } from '../room/content-checks.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { sameNumber, warnThin } from './harness.content-care.js';
import { holdMarks } from './harness.marks.js';
import { gaveWay } from './harness.rounds.js';

// Kick Off plays copies of the bank's questions. Every few minutes this round holds the live copies whose question or
// whose own text moved against the bank, and once a night all of them, a page at a time. One server does a whole round.
//
// It does two things by itself, and both only switch a copy off:
//   its question is out of the games (archived, a draft, deleted; a deleted one is found by the night's walk)
//   the answers are turned round, however the question is worded: what is right here is wrong there
// A right answer that only reads differently can be the same one, so that goes on the list, before everything else on it.
// Off is for good: nothing here switches a copy on, writes a text or takes an approval away. A copy comes back only by the
// ordinary ways, a person or two checkers who read it as it is. What else differs goes on a list, and the daily check
// (harness.content-care.ts) reads a few of those a day before others.
//
// A copy a person called good stays, as long as it reads as it did then: a rewritten one is judged anew. More than copies.most in 24 hours: it switches itself off and HQ raises an alarm. Those
// 24 hours count whatever the switch did in between; only copies.count_from, set by a person, begins the count anew.
// The switch is copies.mode: off, dry (looks and counts, changes nothing) or on. Off is also the way back.

type Db = typeof sql;
type Text = Record<string, string | null | undefined>;
const GAME = 'zone_match';
export const COPIES_ACTOR = 'Kick Off copies';
export const COPIES_MODES = ['off', 'dry', 'on'] as const;
const PAGE = 200;
/** In one round: a load of the whole pool, or the night's walk, takes several. */
const PAGES = 5;
/** A change bears the time its transaction began, so the round looks back a little further than its last mark. The night's walk finds what was longer on its way. */
const BACK_MINUTES = 15;
/** For so long a round belongs to the server that began it, counted from its last page. Every server comes by every three minutes. */
const TURN_SECONDS = 150;
/** The walk through all of them begins in these hours, Tbilisi time. */
const NIGHT = { from: 2, to: 7 };
const MOST = 25;

export type Found = 'gone' | 'off' | 'answer' | 'wording' | 'texts' | 'unclear';
const TAKES_OFF: readonly Found[] = ['gone', 'off', 'answer'];
export interface Bank { status: string; prompt: Text; options: Array<{ text?: Text; is_correct?: boolean }> | null }
interface Copy { prompt?: Text; options?: Text[]; correctIndex?: number; value?: number; precision?: number }
export interface Difference { found: Found; says: string; languages: string[] }

const quote = (s: string) => `“${s.trim().slice(0, 120)}”`;
/** Pure: letters and digits only, so that spelling and punctuation make no other answer. What stands between two digits counts: 1-0 is not 10. */
const folded = (s: string | null | undefined): string => (s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/(?<=\d),(?=\d{3}(?!\d))/g, '').replace(/(?<=\d)[^\p{L}\p{N}]+(?=\d)/gu, '|').replace(/[^\p{L}\p{N}|]/gu, '');
const SCALED = /\b(k|m|bn|hundred|thousand|million|billion|dozen|half|percent)\b/i;
/** Pure: the one number a text states ("9", "1,234 goals"), or null when it could mean something else ("2-1", "1.5 million"). */
export function numberIn(text: string | null | undefined): number | null {
  const found = /^\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\s+[\p{L}]+(?:\s[\p{L}]+)?)?\s*$/u.exec(text ?? '');
  return found && !SCALED.test(found[3] ?? '') ? Number(found[1]!.replaceAll(',', '') + (found[2] ?? '')) : null;
}

/** Pure: how a copy differs from its question, or null. `bank` null: the question is deleted. `answer`: what is right in one is wrong in the other; `wording`: the two right answers read differently, and neither is wrong in the other. */
export function differs(bank: Bank | null, copy: Copy): Difference | null {
  if (!bank) return { found: 'gone', says: 'Its question was deleted', languages: [] };
  if (bank.status !== 'published') return { found: 'off', says: `Its question is ${bank.status === 'archived' ? 'archived' : `a ${bank.status}`}`, languages: [] };
  const unclear = (says: string): Difference => ({ found: 'unclear', says, languages: [] });
  const options = Array.isArray(bank.options) ? bank.options : [];
  const right = options.filter((o) => o?.is_correct);
  if (right.length !== 1) return unclear('Its question has not exactly one right answer');
  const says = right[0]!.text?.en;
  const four = Array.isArray(copy.options);
  if (four) {
    const mine = copy.options![copy.correctIndex ?? -1]?.en;
    if (!folded(says) || !folded(mine)) return unclear('One of the two right answers has no English text');
    if (folded(says) !== folded(mine)) {
      const turned = options.some((o) => !o.is_correct && folded(o.text?.en) === folded(mine)) || copy.options!.some((o, i) => i !== copy.correctIndex && folded(o?.en) === folded(says));
      return { found: turned ? 'answer' : 'wording', says: `${turned ? 'Another option is right' : 'The right answer reads differently'}: the bank says ${quote(says!)}, Kick Off ${quote(mine!)}`, languages: ['en'] };
    }
  } else {
    const n = numberIn(says);
    if (n === null || typeof copy.value !== 'number') return unclear(`The bank's right answer is no plain number: ${quote(says ?? '')}`);
    if (!sameNumber(copy.value, n, copy.precision ?? 0)) {
      const turned = options.some((o) => { const x = o.is_correct ? null : numberIn(o.text?.en); return x !== null && sameNumber(copy.value!, x, copy.precision ?? 0); });
      return { found: turned ? 'answer' : 'wording', says: `${turned ? 'Another option is right' : 'The right answer reads differently'}: the bank says ${n}, Kick Off ${copy.value}`, languages: ['en'] };
    }
  }
  if (four && options.length !== copy.options!.length) return unclear('It has another number of options');
  const languages = [...new Set(textsApart(bank, copy).map((t) => t.language))];
  return languages.length ? { found: 'texts', says: `It reads differently: ${languages.join(', ')}`, languages } : null;
}
const plain = (s: string | null | undefined): string => (s ?? '').normalize('NFC').trim();
/** Pure: the texts of a copy that are not as in the bank. One the bank does not have is no difference. */
export function textsApart(bank: Bank, copy: Copy): Array<{ language: string; bank: string; copy: string }> {
  const pairs: Array<[Text | undefined, Text | undefined]> = [[bank.prompt, copy.prompt], ...(copy.options ?? []).map((o, i): [Text | undefined, Text | undefined] => [bank.options?.[i]?.text, o])];
  return ROOM_LOCALES.flatMap((language) => pairs.flatMap(([b, c]) => (plain(b?.[language]) !== '' && plain(b?.[language]) !== plain(c?.[language]) ? [{ language, bank: plain(b?.[language]), copy: plain(c?.[language]) }] : [])));
}

/** `mark`: every change until then was looked at. `sweep`, `walk`: how far a look at the changes, and the night's at all of them, has come. `turn`: whose round it is, and when that server wrote its last page. `stopped`: it switched itself off. */
interface State { mark?: string; sweep?: { from: string; to: string; after: string }; walk?: { night: string; after: string; done: boolean }; turn?: { id: string; at: string }; stopped?: { at: string; off: number; more: number } }
const STATE = 'copies.state';
const setting = async (db: Db, key: string): Promise<unknown> => (await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`)[0]?.value;
const say = (db: Db, level: 'info' | 'warn', message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('content_check', ${level}, ${message.slice(0, 1000)})`;
const local = (now: Date) => new Date(now.getTime() + 4 * 3_600_000);

interface Row { item_id: string; question_id: string | null; here: boolean; bank: Bank; copy: Copy & Record<string, unknown> }
const row = (r: { item_id: string; question_id: string | null; status: string | null; prompt: Text | null; options: Bank['options']; payload: Row['copy'] }): Row =>
  ({ item_id: r.item_id, question_id: r.question_id, here: r.status !== null, bank: { status: r.status ?? '', prompt: r.prompt ?? {}, options: r.options }, copy: r.payload });
const columns = () => sql`c.item_id, c.question_id::text AS question_id, q.status, q.prompt, CASE WHEN jsonb_typeof(qp.payload->'options') = 'array' THEN qp.payload->'options' END AS options, p.payload`;
const joined = () => sql`harness.kick_off_copies c JOIN room_pool p ON p.game = ${GAME} AND p.item_id = c.item_id AND p.enabled
  LEFT JOIN questions q ON q.id = c.question_id LEFT JOIN question_payloads qp ON qp.question_id = q.id`;

/** Pure: a copy as HQ shows it in a list, in English (harness.game-shelves.ts, kickoffItem): what a Good mark there was about. */
const shownAs = (c: Copy & { unit?: Text }): string => {
  const cut = (s: string | null | undefined) => (s ?? '').trim().slice(0, 600);
  return JSON.stringify([cut(c.prompt?.en), c.options?.length ? c.options.map((o, i) => [cut(o.en), i === c.correctIndex ? 'right' : 'wrong']) : [[cut(`${c.value ?? ''} ${c.unit?.en ?? ''}`), 'right']]]);
};

/** What keeps a copy in the game, and whose word it is. kept: here · person: against the checkers or by hand · good: a Good mark in HQ. */
export interface Protection { how: 'kept' | 'person' | 'good'; by: string }
/** A change this shortly before a mark may have been written after it: the log has the time a change began. */
const MARK_MINUTES = 10;
/**
 * The copies a person called good as they read now, in every language. What was kept has the hash of its version. A Good mark
 * has none: with no entry in the log of the copy since, it is as it was; marked with another English, it is another one. In
 * between nobody knows what else was changed: `ask`, then it does not go out by itself, and the daily check reads it.
 */
async function calledGood(db: Db, rows: readonly Row[]): Promise<{ safe: Map<string, Protection>; ask: Set<string> }> {
  const safe = new Map<string, Protection>();
  const ask = new Set<string>();
  if (rows.length === 0) return { safe, ask };
  const ids = rows.map((r) => r.item_id);
  const by = new Map(rows.map((r) => [r.item_id, r.copy]));
  const marks = await db<Array<{ item_id: string; member: string; title: string; lines: Array<{ text: string; mark: string | null }>; quiet: boolean }>>`
    SELECT m.item_id, m.member, m.title, m.lines,
           NOT EXISTS (SELECT 1 FROM content_changes c WHERE c.game = ${GAME} AND c.item_id = m.item_id AND c.at > m.marked_at - make_interval(mins => ${MARK_MINUTES})) AS quiet
      FROM harness.content_marks m WHERE m.shelf = 'kickoff' AND m.mark = 'good' AND m.item_id = ANY(${ids}::text[]) ORDER BY m.marked_at`;
  for (const m of marks) {
    if (JSON.stringify([m.title.trim(), m.lines.map((l) => [l.text.trim(), l.mark])]) !== shownAs(by.get(m.item_id)!)) continue;
    if (m.quiet) safe.set(m.item_id, { how: 'good', by: m.member }); else ask.add(m.item_id);
  }
  const kept = await db<Array<{ item_id: string; hash: string; how: 'person' | 'kept'; by: string | null }>>`
    SELECT item_id, content_hash AS hash, 'person' AS how, substring(note FROM '^(?:Kept|Put back) by (.*?)(?: against the checkers)?$') AS by FROM content_checks WHERE game = ${GAME} AND checker = 'person' AND verdict = 'ok' AND item_id = ANY(${ids}::text[])
    UNION ALL SELECT item_id, kept_hash, 'kept', kept_by FROM harness.kick_off_copies WHERE kept_hash IS NOT NULL AND item_id = ANY(${ids}::text[]) ORDER BY how DESC`;
  // What was kept here comes last: that is the word somebody can take back.
  for (const k of kept) if (contentHash(by.get(k.item_id)!) === k.hash) safe.set(k.item_id, { how: k.how, by: k.by ?? 'A person' });
  for (const id of safe.keys()) ask.delete(id);
  return { safe, ask };
}

/** Switches these off, read again under the lock of every Kick Off publisher (the caller holds it); what somebody writes just then waits for the next round. Returns how many went, and how many there was no room for. */
async function switchOff(tx: Db, ids: readonly string[]): Promise<{ off: string[]; more: number }> {
  const questions = (await tx<Array<{ id: string }>>`SELECT DISTINCT question_id::text AS id FROM harness.kick_off_copies WHERE question_id IS NOT NULL AND item_id = ANY(${ids as string[]}::text[])`).map((r) => r.id);
  // Never waited for: a script may hold one of them and want the lock we have.
  const held = new Set((await tx<Array<{ id: string }>>`SELECT id::text AS id FROM questions WHERE id = ANY(${questions}::uuid[]) ORDER BY id FOR SHARE SKIP LOCKED`).map((r) => r.id));
  const answers = new Set((await tx<Array<{ id: string }>>`SELECT question_id::text AS id FROM question_payloads WHERE question_id = ANY(${questions}::uuid[]) ORDER BY question_id FOR SHARE SKIP LOCKED`).map((r) => r.id));
  const all = (await tx<Array<Parameters<typeof row>[0] & { answers: boolean }>>`SELECT ${columns()}, qp.question_id IS NOT NULL AS answers FROM ${joined()} WHERE c.item_id = ANY(${ids as string[]}::text[]) ORDER BY c.item_id FOR UPDATE OF p`)
    .filter((r) => (r.status === null || held.has(r.question_id!)) && (!r.answers || answers.has(r.question_id!))).map(row);
  await holdMarks(tx);
  const good = await calledGood(tx, all);
  const go = all.flatMap((r) => { const d = differs(r.here ? r.bank : null, r.copy); return d && TAKES_OFF.includes(d.found) && !good.safe.has(r.item_id) && !good.ask.has(r.item_id) ? [{ id: r.item_id, says: d.says }] : []; });
  const most = Number(await setting(tx, 'copies.most') ?? MOST);
  const [{ n }] = await tx<[{ n: number }]>`SELECT count(*)::int AS n FROM content_changes WHERE game = ${GAME} AND actor = ${COPIES_ACTOR} AND action = 'switched_off' AND at > now() - interval '24 hours'
    AND at > coalesce((SELECT least((value #>> '{}')::timestamptz, updated_at) FROM harness.policies WHERE key = 'copies.count_from' AND value #>> '{}' <> ''), '-infinity')`;
  const now = go.slice(0, Math.max(0, most - n));
  for (const { id, says } of now) {
    await tx`SELECT set_config('quizball.content_actor', ${COPIES_ACTOR}, true), set_config('quizball.content_reason', ${says.slice(0, 500)}, true)`;
    await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = ${GAME} AND item_id = ${id} AND enabled`;
  }
  const off = now.map((g) => g.id);
  if (off.length) await tx`UPDATE harness.kick_off_copies SET off_at = now() WHERE item_id = ANY(${off}::text[])`;
  await warnThin(tx, off);
  if (off.length) await say(tx, 'warn', `Kick Off: ${off.length} ${off.length === 1 ? 'copy is' : 'copies are'} off, not as in the question bank any more (${off.slice(0, 10).join(', ')})`);
  return { off, more: go.length - now.length };
}

/** Which question each of these copies is of (all: null), and whether it was made from one (content-checks.ts, isBankCopy). Its id tells, and looking that up reads the ids of the whole bank. */
const link = (tx: Db, ids: readonly string[] | null) => tx`
  INSERT INTO harness.kick_off_copies AS c (item_id, question_id, of_bank)
  SELECT p.item_id, m.id, p.item_id ~ '^z[qs]-' AND coalesce(nullif(btrim(p.payload->>'source'), ''), 'Question bank') = 'Question bank'
    FROM room_pool p LEFT JOIN (SELECT id, unnest(ARRAY[${kickOffPoolId(sql`id`)}, ${kickOffStatPoolId(sql`id`)}]) AS item_id FROM questions) m ON m.item_id = p.item_id
   WHERE p.game = ${GAME} ${ids ? sql`AND p.item_id = ANY(${ids as string[]}::text[])` : sql``} AND NOT EXISTS (SELECT 1 FROM harness.kick_off_copies k WHERE k.item_id = p.item_id AND k.question_id IS NOT NULL)
  ON CONFLICT (item_id) DO UPDATE SET question_id = excluded.question_id, of_bank = excluded.of_bank WHERE c.question_id IS NULL`;

/**
 * The copies that something happened to since `from`, by id after `after`, a page of them. Each list is read from its own index:
 * the questions and their answers by when they were written, the copies themselves from their log. `found`: also those found
 * wrong before and still there (somebody held them, or it was only looking then). A deleted question leaves no trace here.
 */
async function changedSince(tx: Db, from: string, after: string, found: boolean): Promise<{ ids: string[]; last: boolean }> {
  const lists = [
    await tx<Array<{ id: string }>>`WITH q AS MATERIALIZED (SELECT id FROM questions WHERE updated_at >= ${from}::text::timestamptz)
      SELECT c.item_id AS id FROM q JOIN harness.kick_off_copies c ON c.question_id = q.id WHERE c.item_id COLLATE "C" > ${after} ORDER BY c.item_id COLLATE "C" LIMIT ${PAGE}`,
    await tx<Array<{ id: string }>>`WITH a AS MATERIALIZED (SELECT question_id FROM question_payloads WHERE updated_at >= ${from}::text::timestamptz)
      SELECT c.item_id AS id FROM a JOIN harness.kick_off_copies c ON c.question_id = a.question_id WHERE c.item_id COLLATE "C" > ${after} ORDER BY c.item_id COLLATE "C" LIMIT ${PAGE}`,
    await tx<Array<{ id: string }>>`SELECT item_id AS id FROM content_changes WHERE game = ${GAME} AND at >= ${from}::text::timestamptz AND action IN ('added', 'switched_on', 'rewritten') AND item_id COLLATE "C" > ${after} GROUP BY item_id ORDER BY item_id COLLATE "C" LIMIT ${PAGE}`,
    found ? await tx<Array<{ id: string }>>`SELECT item_id AS id FROM harness.kick_off_copies WHERE found IN ('gone', 'off', 'answer') AND off_at IS NULL AND NOT kept AND NOT ask AND item_id COLLATE "C" > ${after} ORDER BY item_id COLLATE "C" LIMIT ${PAGE}` : [],
  ];
  const all = [...new Set(lists.flatMap((l) => l.map((r) => r.id)))].sort((a, b) => (a < b ? -1 : 1));
  return { ids: all.slice(0, PAGE), last: all.length <= PAGE && lists.every((l) => l.length < PAGE) };
}

/** One page, in a transaction of its own. Null: it is another server's turn, it is switched off, or there is nothing left to look at. */
async function page(now: Date, turn: string, swept: boolean): Promise<{ looked: number; off: string[]; sweptNow: boolean; stopped: boolean } | null> {
  return await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '20s', true)`;
    const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('kick_off.copies')) AS got`;
    if (!lock?.got) { gaveWay(); return null; }
    // Held to the end: whoever switches it off waits for this page, and after that nothing moves.
    const mode = (await tx<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = 'copies.mode' FOR UPDATE`)[0]?.value;
    if (mode !== 'dry' && mode !== 'on') return null;
    const state = ((await setting(tx, STATE)) as State | undefined) ?? {};
    const [{ clock }] = await tx<[{ clock: string }]>`SELECT clock_timestamp()::text AS clock`;
    if (state.turn && state.turn.id !== turn) {
      const [{ his }] = await tx<[{ his: boolean }]>`SELECT ${state.turn.at}::text::timestamptz > ${clock}::text::timestamptz - make_interval(secs => ${TURN_SECONDS}) AS his`;
      if (his) return null;
    }
    state.turn = { id: turn, at: clock };
    if (mode === 'on') delete state.stopped;

    const here = local(now);
    const night = here.toISOString().slice(0, 10);
    const due = !state.walk || (state.walk.done && state.walk.night !== night && here.getUTCHours() >= NIGHT.from && here.getUTCHours() < NIGHT.to);
    if (due) state.walk = { night, after: '', done: false };
    // One order for everybody: this lock first, then the rows of the comparison. (Whoever keeps a copy holds it and wants its row.)
    await takePublishLock(tx);
    if (due) await link(tx, null);

    // What changed comes first; then the walk goes on. (Before the first walk everything is new, and the walk brings it.)
    const changes = !swept && state.mark !== undefined;
    if (!changes && state.walk!.done) return null;
    if (changes && !state.sweep) {
      const [{ from }] = await tx<[{ from: string }]>`SELECT (${state.mark!}::text::timestamptz - make_interval(mins => ${BACK_MINUTES}))::text AS from`;
      state.sweep = { from, to: clock, after: '' };
    }
    const read = async (which: ReturnType<typeof sql>) => (await tx<Array<Parameters<typeof row>[0]>>`SELECT ${columns()} FROM ${joined()} WHERE (c.question_id IS NOT NULL OR c.of_bank) AND ${which} ORDER BY c.item_id LIMIT ${PAGE}`).map(row);
    let rows: Row[];
    let last: boolean;
    let at: string;
    if (changes) {
      const moved = await changedSince(tx, state.sweep!.from, state.sweep!.after, mode === 'on');
      const fresh = moved.ids.length ? await tx<Array<{ id: string }>>`SELECT x.id FROM unnest(${moved.ids}::text[]) AS x(id) WHERE NOT EXISTS (SELECT 1 FROM harness.kick_off_copies c WHERE c.item_id = x.id)` : [];
      if (fresh.length) await link(tx, fresh.map((f) => f.id));
      rows = moved.ids.length ? await read(sql`c.item_id = ANY(${moved.ids}::text[])`) : [];
      last = moved.last; at = moved.ids.at(-1) ?? state.sweep!.after;
    } else {
      rows = await read(sql`c.item_id > ${state.walk!.after}`);
      last = rows.length < PAGE; at = rows.at(-1)?.item_id ?? state.walk!.after;
    }
    const said = rows.map((r) => ({ r, d: differs(r.here ? r.bank : null, r.copy) }));
    const out = said.filter(({ d }) => d && TAKES_OFF.includes(d.found)).map(({ r }) => r);
    const good = await calledGood(tx, out);
    if (rows.length) await tx`
      UPDATE harness.kick_off_copies c SET found = x.found, says = x.says, languages = x.languages, kept = x.kept, ask = x.ask, content_hash = x.hash, seen_at = now(), off_at = NULL,
             found_at = CASE WHEN x.found IS NULL THEN NULL WHEN (c.found, c.says, c.content_hash) IS NOT DISTINCT FROM (x.found, x.says, x.hash) THEN c.found_at ELSE now() END
        FROM jsonb_to_recordset(${tx.json(said.map(({ r, d }) => ({ item_id: r.item_id, found: d?.found ?? null, says: d?.says ?? null, languages: d?.languages ?? [], kept: good.safe.has(r.item_id), ask: good.ask.has(r.item_id), hash: contentHash(r.copy) })) as never)}::jsonb)
          AS x(item_id text, found text, says text, languages text[], kept boolean, ask boolean, hash text) WHERE c.item_id = x.item_id`;
    const go = mode === 'on' ? out.filter((r) => !good.safe.has(r.item_id) && !good.ask.has(r.item_id)).map((r) => r.item_id) : [];
    const { off, more } = go.length ? await switchOff(tx, go) : { off: [], more: 0 };
    if (more > 0) {
      state.stopped = { at: clock, off: off.length, more };
      await tx`UPDATE harness.policies SET value = '"off"'::jsonb, updated_at = now() WHERE key = 'copies.mode'`;
      await say(tx, 'warn', `Kick Off copies: too many are not as in the question bank at once, so no more go off and the round has switched itself off. Look at the list first`);
    }
    const first = state.mark === undefined;
    if (changes) {
      if (last) { state.mark = state.sweep!.to; delete state.sweep; } else state.sweep!.after = at;
    } else {
      state.mark ??= clock;
      state.walk = { ...state.walk!, after: at, done: last };
    }
    await tx`INSERT INTO harness.policies (key, value, note) VALUES (${STATE}, ${tx.json(state as never)}, 'Written by HQ itself: how far the round of Kick Off copies has come') ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`;
    return { looked: rows.length, off, sweptNow: first || (changes && last), stopped: more > 0 };
  }) as { looked: number; off: string[]; sweptNow: boolean; stopped: boolean } | null;
}

export const copiesQuerySchema = z.object({ found: z.enum(['gone', 'off', 'answer', 'wording', 'texts', 'unclear', 'alone']).optional(), after: z.string().max(64).default(''), limit: z.coerce.number().int().min(1).max(200).default(100) });
export type CopiesQuery = z.infer<typeof copiesQuerySchema>;
export const copyParamSchema = z.object({ id: z.string().min(1).max(64) });
/** `hash`: the version that was on the screen. */
export const keepCopyBodySchema = z.object({ hash: z.string().regex(/^[0-9a-f]{32}$/), keep: z.boolean() }).strict();
export type KeepCopyBody = z.infer<typeof keepCopyBodySchema>;

export const kickOffCopies = {
  /** Every three minutes, on whichever server comes first: the round is that server's to the end. */
  async runDue(now = new Date(), pages = PAGES): Promise<{ looked: number; off: string[]; stopped: boolean }> {
    const did = { looked: 0, off: [] as string[], stopped: false };
    const turn = randomUUID();
    let swept = false;
    for (let i = 0; i < pages && !did.stopped; i += 1) {
      const p = await page(now, turn, swept);
      if (!p) break;
      swept ||= p.sweptNow;
      did.looked += p.looked; did.off.push(...p.off); did.stopped = p.stopped;
    }
    if (did.off.length) zoneCategoryCatalog.forget();
    return did;
  },

  /** For HQ: how it stands, how many live copies differ in which way, and a page of them with both texts. `alone`: number and written questions that never were in the bank. `counting`: the numbers are not those of all copies yet. */
  async status({ found, after, limit }: CopiesQuery) {
    const db = sql;
    const live = db`harness.kick_off_copies c JOIN room_pool p ON p.game = ${GAME} AND p.item_id = c.item_id AND p.enabled`;
    const [state, counts, [{ off24 }], [{ looked, all }], rows] = [
      ((await setting(db, STATE)) as State | undefined) ?? {},
      await db<Array<{ found: string; kept: boolean; ask: boolean; n: number }>>`SELECT CASE WHEN c.question_id IS NULL AND NOT c.of_bank THEN 'alone' WHEN c.seen_at IS NULL THEN 'not looked at yet' ELSE coalesce(c.found, 'same') END AS found, c.kept, c.ask, count(*)::int AS n FROM ${live} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
      await db<[{ off24: number }]>`SELECT count(*)::int AS off24 FROM content_changes WHERE game = ${GAME} AND actor = ${COPIES_ACTOR} AND action = 'switched_off' AND at > now() - interval '24 hours'`,
      await db<[{ looked: number; all: number }]>`SELECT (count(*) FILTER (WHERE c.item_id <= coalesce((SELECT value->'walk'->>'after' FROM harness.policies WHERE key = ${STATE}), '')))::int AS looked, count(*)::int AS all FROM ${live} WHERE c.question_id IS NOT NULL OR c.of_bank`,
      found ? await db<Array<{ item_id: string; question_id: string | null; found: Found | null; says: string | null; languages: string[]; kept: boolean; ask: boolean; found_at: Date | null; status: string | null; prompt: Text | null; options: Bank['options']; payload: Copy }>>`
        SELECT c.item_id, c.question_id::text AS question_id, c.found, c.says, c.languages, c.kept, c.ask, c.found_at, q.status, q.prompt, CASE WHEN jsonb_typeof(qp.payload->'options') = 'array' THEN qp.payload->'options' END AS options, p.payload
          FROM ${live} LEFT JOIN questions q ON q.id = c.question_id LEFT JOIN question_payloads qp ON qp.question_id = q.id
         WHERE ${found === 'alone' ? db`c.question_id IS NULL AND NOT c.of_bank` : db`c.found = ${found}`} AND c.item_id > ${after} ORDER BY c.item_id LIMIT ${limit}` : [],
    ] as const;
    const counting = state.walk?.done !== true;
    return {
      counting,
      says: !counting ? `All ${all} copies looked at` : state.walk ? `Still counting: ${looked} of ${all} copies looked at` : 'Nothing counted yet',
      mode: (await setting(db, 'copies.mode')) ?? 'off', most: Number(await setting(db, 'copies.most') ?? MOST), markedAt: state.mark ?? null, walk: state.walk ?? null, stopped: state.stopped ?? null, off24,
      counts: counts.map((c) => ({ found: c.found, kept: c.kept, ask: c.ask, n: c.n })),
      copies: rows.map((r) => ({
        id: r.item_id, questionId: r.question_id, found: r.found, says: r.says, languages: r.languages, kept: r.kept, ask: r.ask, foundAt: r.found_at?.toISOString() ?? null, question: r.payload.prompt?.en ?? '',
        texts: r.status !== null && r.prompt ? textsApart({ status: r.status, prompt: r.prompt, options: r.options }, r.payload) : [],
      })),
      next: rows.length === limit ? rows.at(-1)!.item_id : null,
    };
  },

  /** One copy beside its question, whole and as both are now. `bank` null: it has none (any more). `hash`, `revision`: what a person's decision about it is sent with. */
  async pair(id: string) {
    const [r] = await sql<Array<Parameters<typeof row>[0] & { enabled: boolean; rev: string }>>`
      SELECT p.item_id, c.question_id::text AS question_id, q.status, q.prompt, CASE WHEN jsonb_typeof(qp.payload->'options') = 'array' THEN qp.payload->'options' END AS options, p.payload,
             p.enabled, (extract(epoch FROM p.updated_at) * 1000000)::bigint::text AS rev
        FROM room_pool p LEFT JOIN harness.kick_off_copies c ON c.item_id = p.item_id LEFT JOIN questions q ON q.id = c.question_id LEFT JOIN question_payloads qp ON qp.question_id = q.id
       WHERE p.game = ${GAME} AND p.item_id = ${id}`;
    if (!r) throw new NotFoundError('This copy is no longer there');
    const [{ mine }] = await sql<[{ mine: string | null }]>`SELECT (SELECT kept_hash FROM harness.kick_off_copies WHERE item_id = ${id}) AS mine`;
    const { safe } = await calledGood(sql, [row(r)]);
    const { prompt, options, correctIndex, value, unit } = r.payload as Copy & { unit?: Text };
    const hash = contentHash(r.payload);
    return {
      id, enabled: r.enabled, hash, revision: r.rev, /** Kept here, in this very version: that can be taken back. */ kept: mine === hash,
      /** What keeps it in the game now, and whose word that is: here, or anywhere else in HQ. */ protection: safe.get(id) ?? null,
      bank: r.status === null ? null : { status: r.status, prompt: r.prompt ?? {}, options: (r.options ?? []).map((o) => ({ text: o.text ?? {}, right: Boolean(o.is_correct) })) },
      copy: { prompt: prompt ?? {}, options: (options ?? []).map((text, i) => ({ text, right: i === correctIndex })), value: value ?? null, unit: unit ?? {} },
    };
  },

  /** A person keeps the copy as it was on the screen, or takes that back. It holds for that version alone: rewritten, it is judged anew. */
  async keep(id: string, { hash, keep }: KeepCopyBody, by: string): Promise<{ id: string; kept: boolean; protection: Protection | null }> {
    return await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT set_config('lock_timeout', '5s', true)`;
      // The round decides under this lock too: it sees the word, or the copy went off before and that is said.
      await takePublishLock(tx);
      const [p] = await tx<Array<{ enabled: boolean; payload: Row['copy'] }>>`SELECT enabled, payload FROM room_pool WHERE game = ${GAME} AND item_id = ${id} FOR UPDATE`;
      if (!p) throw new NotFoundError('This copy is no longer there');
      if (contentHash(p.payload) !== hash) throw new ConflictError('This copy changed since you opened it. Load it again.');
      if (keep && !p.enabled) throw new ConflictError('This copy is out of Kick Off already. Load it again.');
      const [c] = await tx`UPDATE harness.kick_off_copies SET kept_hash = ${keep ? hash : null}, kept_by = ${keep ? by.slice(0, 120) : null}, kept_at = ${keep ? tx`now()` : null} WHERE item_id = ${id} RETURNING item_id`;
      if (!c) throw new NotFoundError('This copy was not compared yet');
      const good = await calledGood(tx, [row({ item_id: id, question_id: null, status: null, prompt: null, options: null, payload: p.payload })]);
      await tx`UPDATE harness.kick_off_copies SET kept = ${good.safe.has(id)}, ask = ${good.ask.has(id)} AND coalesce(found = ANY(${TAKES_OFF as string[]}::text[]), false) WHERE item_id = ${id}`;
      return { id, kept: keep, protection: good.safe.get(id) ?? null };
    }) as { id: string; kept: boolean; protection: Protection | null };
  },

  /** What HQ and Telegram say once it has switched itself off, until a person switches it on again. */
  async alarm(db: Db = sql): Promise<string | null> {
    const { stopped } = ((await setting(db, STATE)) as State | undefined) ?? {};
    return stopped && (await setting(db, 'copies.mode')) === 'off'
      ? `Kick Off: too many questions are not as in the question bank at once. ${stopped.off + stopped.more} were found together, ${stopped.off} of them went off, and nothing more goes off by itself. A person has to look at the list and switch the round on again. Within 24 hours more go off only when copies.count_from is set too` : null;
  },
};
