import { z } from 'zod';
import { sql } from '../../db/index.js';
import { contentHash, kickOffPoolId, kickOffStatPoolId, takePublishLock } from '../room/content-checks.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { sameNumber, warnThin } from './harness.content-care.js';
import { holdMarks } from './harness.marks.js';

// Kick Off plays copies of the bank's questions. Every few minutes this round holds the live copies whose question or
// whose own text moved against the bank, and once a night all of them, a page at a time, one server at a time.
//
// It does two things by itself, and both only switch a copy off:
//   its question is out of the games (archived, a draft, deleted)
//   the right answer is another one, however the question is worded
// Off is for good: nothing here switches a copy on, writes a text or takes an approval away. A copy comes back only by the
// ordinary ways, a person or two checkers who read it as it is. What else differs goes on a list, and the daily check
// (harness.content-care.ts) reads a few of those a day before others.
//
// A copy a person called good stays. More than copies.most in 24 hours: it switches itself off and HQ raises an alarm.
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
/** The walk through all of them begins in these hours, Tbilisi time. */
const NIGHT = { from: 2, to: 7 };
const MOST = 25;

export type Found = 'gone' | 'off' | 'answer' | 'texts' | 'unclear';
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

/** Pure: how a copy differs from its question, or null. `bank` null: the question is deleted. */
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
      const other = options.some((o) => !o.is_correct && folded(o.text?.en) === folded(mine));
      return { found: 'answer', says: `${other ? 'Another option is right' : 'The right answer is another'}: the bank says ${quote(says!)}, Kick Off ${quote(mine!)}`, languages: [] };
    }
  } else {
    const n = numberIn(says);
    if (n === null || typeof copy.value !== 'number') return unclear(`The bank's right answer is no plain number: ${quote(says ?? '')}`);
    if (!sameNumber(copy.value, n, copy.precision ?? 0)) return { found: 'answer', says: `The right answer is another: the bank says ${n}, Kick Off ${copy.value}`, languages: [] };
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

/** `mark`: every change until then was looked at. `sweep`, `walk`: how far a look at the changes, and the night's at all of them, has come. `stopped`: it switched itself off. */
interface State { mark?: string; sweep?: { to: string; after: string }; walk?: { night: string; after: string; done: boolean }; stopped?: { at: string; off: number; more: number }; resumed?: string }
const STATE = 'copies.state';
const setting = async (db: Db, key: string): Promise<unknown> => (await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`)[0]?.value;
const say = (db: Db, level: 'info' | 'warn', message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('content_check', ${level}, ${message.slice(0, 1000)})`;
const local = (now: Date) => new Date(now.getTime() + 4 * 3_600_000);

interface Row { item_id: string; question_id: string; here: boolean; bank: Bank; copy: Copy & Record<string, unknown> }
const row = (r: { item_id: string; question_id: string; status: string | null; prompt: Text | null; options: Bank['options']; payload: Row['copy'] }): Row =>
  ({ item_id: r.item_id, question_id: r.question_id, here: r.status !== null, bank: { status: r.status ?? '', prompt: r.prompt ?? {}, options: r.options }, copy: r.payload });
const columns = () => sql`c.item_id, c.question_id::text AS question_id, q.status, q.prompt, CASE WHEN jsonb_typeof(qp.payload->'options') = 'array' THEN qp.payload->'options' END AS options, p.payload`;
const joined = () => sql`harness.kick_off_copies c JOIN room_pool p ON p.game = ${GAME} AND p.item_id = c.item_id AND p.enabled
  LEFT JOIN questions q ON q.id = c.question_id LEFT JOIN question_payloads qp ON qp.question_id = q.id`;

/** The copies a person called good as they are: marked so in HQ, or kept against the checkers. */
async function calledGood(db: Db, rows: readonly Row[]): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const ids = rows.map((r) => r.item_id);
  const marks = await db<Array<{ item_id: string }>>`SELECT DISTINCT item_id FROM harness.content_marks WHERE shelf = 'kickoff' AND mark = 'good' AND item_id = ANY(${ids}::text[])`;
  const kept = await db<Array<{ item_id: string; content_hash: string }>>`SELECT item_id, content_hash FROM content_checks WHERE game = ${GAME} AND checker = 'person' AND verdict = 'ok' AND item_id = ANY(${ids}::text[])`;
  return new Set([...marks.map((m) => m.item_id), ...kept.filter((k) => contentHash(rows.find((r) => r.item_id === k.item_id)!.copy) === k.content_hash).map((k) => k.item_id)]);
}

/** Switches these off, read again under the lock of every Kick Off publisher; what somebody writes just then waits for the next round. Returns how many went, and how many there was no room for. */
async function switchOff(tx: Db, ids: readonly string[], since: string | undefined): Promise<{ off: string[]; more: number }> {
  await takePublishLock(tx);
  const questions = (await tx<Array<{ id: string }>>`SELECT DISTINCT question_id::text AS id FROM harness.kick_off_copies WHERE item_id = ANY(${ids as string[]}::text[])`).map((r) => r.id);
  // Never waited for: a script may hold one of them and want the lock we have.
  const held = new Set((await tx<Array<{ id: string }>>`SELECT id::text AS id FROM questions WHERE id = ANY(${questions}::uuid[]) ORDER BY id FOR SHARE SKIP LOCKED`).map((r) => r.id));
  const answers = new Set((await tx<Array<{ id: string }>>`SELECT question_id::text AS id FROM question_payloads WHERE question_id = ANY(${questions}::uuid[]) ORDER BY question_id FOR SHARE SKIP LOCKED`).map((r) => r.id));
  const all = (await tx<Array<Parameters<typeof row>[0] & { answers: boolean }>>`SELECT ${columns()}, qp.question_id IS NOT NULL AS answers FROM ${joined()} WHERE c.item_id = ANY(${ids as string[]}::text[]) ORDER BY c.item_id FOR UPDATE OF p`)
    .filter((r) => (r.status === null || held.has(r.question_id)) && (!r.answers || answers.has(r.question_id))).map(row);
  await holdMarks(tx);
  const good = await calledGood(tx, all);
  const go = all.flatMap((r) => { const d = differs(r.here ? r.bank : null, r.copy); return d && TAKES_OFF.includes(d.found) && !good.has(r.item_id) ? [{ id: r.item_id, says: d.says }] : []; });
  const most = Number(await setting(tx, 'copies.most') ?? MOST);
  const [{ n }] = await tx<[{ n: number }]>`SELECT count(*)::int AS n FROM content_changes WHERE game = ${GAME} AND actor = ${COPIES_ACTOR} AND action = 'switched_off' AND at > now() - interval '24 hours' AND at > coalesce(${since ?? null}::text::timestamptz, '-infinity')`;
  const now = go.slice(0, Math.max(0, most - n));
  for (const { id, says } of now) {
    await tx`SELECT set_config('quizball.content_actor', ${COPIES_ACTOR}, true), set_config('quizball.content_reason', ${says.slice(0, 500)}, true)`;
    await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = ${GAME} AND item_id = ${id} AND enabled`;
  }
  const off = now.map((g) => g.id);
  await warnThin(tx, off);
  if (off.length) await say(tx, 'warn', `Kick Off: ${off.length} ${off.length === 1 ? 'copy is' : 'copies are'} off, not as in the question bank any more (${off.slice(0, 10).join(', ')})`);
  return { off, more: go.length - now.length };
}

/** One page, in a transaction of its own. Null: another server is at it, it is switched off, or there is nothing left to look at. */
async function page(now: Date, swept: boolean): Promise<{ looked: number; off: string[]; sweptNow: boolean; stopped: boolean } | null> {
  return await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '20s', true)`;
    const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('kick_off.copies')) AS got`;
    if (!lock?.got) return null;
    // Held to the end: whoever switches it off waits for this page, and after that nothing moves.
    const mode = (await tx<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = 'copies.mode' FOR UPDATE`)[0]?.value;
    if (mode !== 'dry' && mode !== 'on') return null;
    const state = ((await setting(tx, STATE)) as State | undefined) ?? {};
    const [{ clock }] = await tx<[{ clock: string }]>`SELECT clock_timestamp()::text AS clock`;
    // It had stopped itself, and a person has switched it on again: from here it counts anew.
    if (state.stopped) { delete state.stopped; state.resumed = clock; }

    // Which question a copy is of is told by its id, and looking that up reads the whole bank: once for each copy, and again at night for those without one.
    const here = local(now);
    const night = here.toISOString().slice(0, 10);
    const due = !state.walk || (state.walk.done && state.walk.night !== night && here.getUTCHours() >= NIGHT.from && here.getUTCHours() < NIGHT.to);
    if (due) state.walk = { night, after: '', done: false };
    const [{ unknown }] = await tx<[{ unknown: boolean }]>`SELECT EXISTS (SELECT 1 FROM room_pool p WHERE p.game = ${GAME} AND NOT EXISTS (SELECT 1 FROM harness.kick_off_copies c WHERE c.item_id = p.item_id)) AS unknown`;
    if (unknown || due) {
      await tx`
        INSERT INTO harness.kick_off_copies AS c (item_id, question_id)
        SELECT p.item_id, m.id FROM room_pool p LEFT JOIN (SELECT id, unnest(ARRAY[${kickOffPoolId(sql`id`)}, ${kickOffStatPoolId(sql`id`)}]) AS item_id FROM questions) m ON m.item_id = p.item_id
         WHERE p.game = ${GAME} AND NOT EXISTS (SELECT 1 FROM harness.kick_off_copies k WHERE k.item_id = p.item_id AND k.question_id IS NOT NULL)
        ON CONFLICT (item_id) DO UPDATE SET question_id = excluded.question_id WHERE c.question_id IS NULL AND excluded.question_id IS NOT NULL`;
    }

    // What changed comes first; then the walk goes on. (Before the first walk everything is new, and the walk brings it.)
    const changes = !swept && state.mark !== undefined;
    if (!changes && state.walk!.done) return null;
    if (changes) state.sweep ??= { to: clock, after: '' };
    const after = changes ? state.sweep!.after : state.walk!.after;
    const from = sql`${state.mark ?? null}::text::timestamptz - make_interval(mins => ${BACK_MINUTES})`;
    const rows = (await tx<Array<Parameters<typeof row>[0]>>`
      SELECT ${columns()} FROM ${joined()}
       WHERE c.question_id IS NOT NULL AND c.item_id > ${after}
         AND ${changes ? sql`(q.id IS NULL OR (c.seen_at IS NULL AND ${state.walk!.done}) OR q.updated_at >= ${from} OR qp.updated_at >= ${from} OR p.updated_at >= ${from} OR (${mode === 'on'} AND c.found = ANY(${TAKES_OFF as string[]}::text[]) AND NOT c.kept))` : sql`true`}
       ORDER BY c.item_id LIMIT ${PAGE}`).map(row);
    const said = rows.map((r) => ({ r, d: differs(r.here ? r.bank : null, r.copy) }));
    const out = said.filter(({ d }) => d && TAKES_OFF.includes(d.found)).map(({ r }) => r);
    const good = await calledGood(tx, out);
    if (rows.length) await tx`
      UPDATE harness.kick_off_copies c SET found = x.found, says = x.says, languages = x.languages, kept = x.kept, content_hash = x.hash, seen_at = now(),
             found_at = CASE WHEN x.found IS NULL THEN NULL WHEN (c.found, c.says, c.content_hash) IS NOT DISTINCT FROM (x.found, x.says, x.hash) THEN c.found_at ELSE now() END
        FROM jsonb_to_recordset(${tx.json(said.map(({ r, d }) => ({ item_id: r.item_id, found: d?.found ?? null, says: d?.says ?? null, languages: d?.languages ?? [], kept: good.has(r.item_id), hash: contentHash(r.copy) })) as never)}::jsonb)
          AS x(item_id text, found text, says text, languages text[], kept boolean, hash text) WHERE c.item_id = x.item_id`;
    const go = mode === 'on' ? out.filter((r) => !good.has(r.item_id)).map((r) => r.item_id) : [];
    const { off, more } = go.length ? await switchOff(tx, go, state.resumed) : { off: [], more: 0 };
    if (more > 0) {
      state.stopped = { at: clock, off: off.length, more };
      await tx`UPDATE harness.policies SET value = '"off"'::jsonb, updated_at = now() WHERE key = 'copies.mode'`;
      await say(tx, 'warn', `Kick Off copies: too many are not as in the question bank at once, so no more go off and the round has switched itself off. Look at the list first`);
    }
    const last = rows.length < PAGE;
    const at = rows.at(-1)?.item_id ?? after;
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

export const copiesQuerySchema = z.object({ found: z.enum(['gone', 'off', 'answer', 'texts', 'unclear', 'alone']).optional(), after: z.string().max(64).default(''), limit: z.coerce.number().int().min(1).max(200).default(100) });
export type CopiesQuery = z.infer<typeof copiesQuerySchema>;

export const kickOffCopies = {
  /** Every three minutes, on whichever server comes first. */
  async runDue(now = new Date(), pages = PAGES): Promise<{ looked: number; off: string[]; stopped: boolean }> {
    const did = { looked: 0, off: [] as string[], stopped: false };
    let swept = false;
    for (let i = 0; i < pages && !did.stopped; i += 1) {
      const p = await page(now, swept);
      if (!p) break;
      swept ||= p.sweptNow;
      did.looked += p.looked; did.off.push(...p.off); did.stopped = p.stopped;
    }
    if (did.off.length) zoneCategoryCatalog.forget();
    return did;
  },

  /** For HQ: how it stands, how many live copies differ in which way, and a page of them with both texts. `alone`: the bank has no question for these. */
  async status({ found, after, limit }: CopiesQuery) {
    const db = sql;
    const live = db`harness.kick_off_copies c JOIN room_pool p ON p.game = ${GAME} AND p.item_id = c.item_id AND p.enabled`;
    const [state, counts, [{ off24 }], rows] = [
      ((await setting(db, STATE)) as State | undefined) ?? {},
      await db<Array<{ found: string | null; kept: boolean; n: number }>>`SELECT CASE WHEN c.question_id IS NULL THEN 'alone' ELSE c.found END AS found, c.kept, count(*)::int AS n FROM ${live} GROUP BY 1, 2 ORDER BY 1 NULLS FIRST, 2`,
      await db<[{ off24: number }]>`SELECT count(*)::int AS off24 FROM content_changes WHERE game = ${GAME} AND actor = ${COPIES_ACTOR} AND action = 'switched_off' AND at > now() - interval '24 hours'`,
      found ? await db<Array<{ item_id: string; question_id: string | null; found: Found | null; says: string | null; languages: string[]; kept: boolean; found_at: Date | null; status: string | null; prompt: Text | null; options: Bank['options']; payload: Copy }>>`
        SELECT c.item_id, c.question_id::text AS question_id, c.found, c.says, c.languages, c.kept, c.found_at, q.status, q.prompt, CASE WHEN jsonb_typeof(qp.payload->'options') = 'array' THEN qp.payload->'options' END AS options, p.payload
          FROM ${live} LEFT JOIN questions q ON q.id = c.question_id LEFT JOIN question_payloads qp ON qp.question_id = q.id
         WHERE ${found === 'alone' ? db`c.question_id IS NULL` : db`c.question_id IS NOT NULL AND c.found = ${found}`} AND c.item_id > ${after} ORDER BY c.item_id LIMIT ${limit}` : [],
    ] as const;
    return {
      mode: (await setting(db, 'copies.mode')) ?? 'off', most: Number(await setting(db, 'copies.most') ?? MOST), markedAt: state.mark ?? null, walk: state.walk ?? null, stopped: state.stopped ?? null, off24,
      counts: counts.map((c) => ({ found: c.found ?? 'same', kept: c.kept, n: c.n })),
      copies: rows.map((r) => ({
        id: r.item_id, questionId: r.question_id, found: r.found, says: r.says, languages: r.languages, kept: r.kept, foundAt: r.found_at?.toISOString() ?? null, question: r.payload.prompt?.en ?? '',
        texts: r.status !== null && r.prompt ? textsApart({ status: r.status, prompt: r.prompt, options: r.options }, r.payload) : [],
      })),
      next: rows.length === limit ? rows.at(-1)!.item_id : null,
    };
  },

  /** What HQ and Telegram say once it has switched itself off, until a person switches it on again. */
  async alarm(): Promise<string | null> {
    const { stopped } = ((await setting(sql, STATE)) as State | undefined) ?? {};
    return stopped && (await setting(sql, 'copies.mode')) === 'off'
      ? `Kick Off: too many questions are not as in the question bank at once. ${stopped.off + stopped.more} were found together, ${stopped.off} of them went off, and nothing more goes off by itself. A person has to look at the list and switch the round on again` : null;
  },
};
