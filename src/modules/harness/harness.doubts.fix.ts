import { AppError, ConflictError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { answerKey } from '../sky-shot/sky-shot.match.js';
import type { QuestionContent } from '../sky-shot/sky-shot.library.js';
import { skyShotHq } from '../sky-shot/sky-shot.questions.js';
import { answerAdds, type Change } from './harness.answer-adds.js';
import { directoryOf, entityNames } from './harness.content-map.js';
import { firstOpenDay, judgeDays, loadDays, planDays, undoPlan, type Plan, type RemadeGame } from './harness.days.remake.js';
import { dayOfItem, hasBegun, readWhole, wholeText } from './harness.doubts.items.js';
import type { Opinion } from './harness.doubts.words.js';
import { lockBank, questionChecker, takeOffDoubted } from './harness.question-checker.js';

// What happens to an item two AIs call wrong (harness.doubts.ts), list by list: only the ways the games already had. A
// question of the bank goes to the Question Repairer, one of a pool is switched off, a coming day is made again or gets another
// list, and a board of Darts 501 goes on the list of its maker. Nothing
// is deleted, every change keeps what it takes to undo it, and a day that is played, today or tomorrow is never touched.

type Db = typeof sql;
export type Fix =
  | { way: 'bank'; question: string }
  | { way: 'question'; question: string; partner: Array<[string, string]>; draft: string | null }
  | { way: 'pool'; table: 'room_pool' | 'duel_pool'; game: string; item: string }
  | { way: 'spin' | 'goal'; item: string }
  | { way: 'sky'; item: string; version: number; before: QuestionContent }
  | { way: 'answers'; change: Change; how: 'add' | 'remove' }
  | { way: 'day'; game: RemadeGame; day: string; plan: string }
  | { way: 'making'; plan: Plan | null; tries: number; since: string };
export interface Check { id: string; game: string; shelf: string; item_id: string; item: string; round: number; opinions: Opinion[]; fix: Fix | null; decided_by: string | null }
export type Outcome = { state: 'fixed' | 'late' | 'person' | 'maker' | 'dropped' | 'wrong'; note: string; fix?: Fix | null };

/** A pool that would be left with fewer than this is for a person: a game must not run dry. */
export const LEAST = 30;
const MAKE_TRIES = 3;
const MAKE_HOURS = 48;
const REMADE: readonly string[] = ['shared-player', 'conexiones', 'buscaminas', 'tenable'];
/** How many days before its own a board has to be right: after that a person looks at it. */
export const MAKER_DAYS = 3;
const ID = /^[0-9a-f-]{36}$/;

/** Pure: why no program repairs a list, for a person to read; null when one does. */
export function whyPerson(game: string, shelf: string): string | null {
  if (shelf === 'show') return 'The Monday show is approved by a person, so a person has to change it.';
  if (shelf === 'days' && !REMADE.includes(game)) {
    return ({
      darts501: 'The Darts maker did not correct it in time. The board has to be corrected by hand.',
      'dato-falso': 'No program makes one day of this game again yet. The day has to be corrected by hand.',
    } as Record<string, string>)[game] ?? 'No program makes a day of this game again yet. The day has to be corrected by hand.';
  }
  return ['bank', 'types', 'partner', 'room', 'duel', 'spins', 'goals', 'sky', 'days'].includes(shelf) ? null : 'No program changes this list. It has to be corrected by hand.';
}

/** Pure: whether the program that makes a board corrects it: its numbers are counted outside HQ, from the football database. */
export const hasMaker = (game: string, shelf: string): boolean => shelf === 'days' && game === 'darts501';

/** Pure: names both of the last round gave, as the first of them wrote them. */
export function agreed(opinions: readonly Opinion[], round: number, key: 'out' | 'add'): string[] {
  const [one, two] = opinions.filter((o) => o.round === round);
  if (!one || !two) return [];
  const second = new Set(two[key].map(answerKey));
  return [...new Map(one[key].filter((n) => second.has(answerKey(n))).map((n) => [answerKey(n), n])).values()];
}
const reasonText = (c: Check) => `Doubt Checker: ${c.decided_by ? `${c.decided_by} said it is wrong. ` : ''}${c.opinions.filter((o) => o.round === c.round && o.verdict === 'wrong').map((o) => o.why).join(' / ')}`.slice(0, 500);

const CHANGED: Outcome = { state: 'dropped', note: 'It was changed or left the game while it was being checked.' };
const still = async (tx: Db, c: Check): Promise<boolean> => { const now = await readWhole(tx, c.game, c.shelf, c.item_id); return now !== null && wholeText(now) === c.item; };
const tooFew = (left: number, what: string): Outcome | null => (left <= LEAST ? { state: 'person', note: `Only ${left} ${what} are in the game, so no program takes one out.` } : null);

/** One row of a list that only has to be switched off. */
async function switchOff(tx: Db, c: Check, table: string, on: string, off: string, where: string, args: string[], group: string, what: string, fix: Fix): Promise<Outcome> {
  const [row] = await tx.unsafe<Array<{ live: boolean }>>(`SELECT ${on} AS live FROM ${table} WHERE ${where} FOR UPDATE`, args);
  if (!row?.live || !(await still(tx, c))) return CHANGED;
  const [{ n }] = await tx.unsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${table} WHERE ${on}${group ? ` AND ${group}` : ''}`, group ? args.slice(0, 1) : []) as unknown as [{ n: number }];
  const few = tooFew(n, what);
  if (few) return few;
  await tx.unsafe(`UPDATE ${table} SET ${off} WHERE ${where}`, args);
  return { state: 'fixed', note: 'Taken out of the game. Correct it by hand if you want it back.', fix };
}

async function question(tx: Db, c: Check): Promise<Outcome> {
  if (!ID.test(c.item_id)) return CHANGED;
  const [q] = await tx<Array<{ type: string; status: string }>>`SELECT q.type, q.status FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${c.item_id}::uuid FOR UPDATE OF q, p`;
  if (q?.status !== 'published' || !(await still(tx, c))) return CHANGED;
  if (q.type === 'mcq_single' || q.type === 'true_false') {
    const went = await takeOffDoubted(tx, c.item_id, reasonText(c));
    if (went === 'kept') return { state: 'person', note: 'Somebody of the team said before that this question is right.' };
    if (went === 'page') return { state: 'person', note: 'It is on a quiz page, which needs all its questions. It has to be changed there.' };
    if (went === 'gone') return CHANGED;
    return { state: 'fixed', note: 'Taken out of the games. The Question Repairer writes it right at night, and it comes back when both checkers agree.', fix: { way: 'bank', question: c.item_id } };
  }
  const [{ n }] = await tx<[{ n: number }]>`SELECT count(*)::int AS n FROM questions WHERE type = ${q.type} AND status = 'published'`;
  const few = tooFew(n, 'questions of this kind');
  if (few) return few;
  await tx`SELECT set_config('quizball.content_actor', 'Doubt Checker', true), set_config('quizball.content_reason', ${reasonText(c)}, true)`;
  await tx`UPDATE questions SET status = 'archived' WHERE id = ${c.item_id}::uuid`;
  const partner = await tx<Array<{ partner_slug: string; game_id: string }>>`UPDATE partner_content_pool SET active = false WHERE active AND question_id = ${c.item_id}::uuid RETURNING partner_slug, game_id`;
  const [draft] = await tx<Array<{ id: string }>>`UPDATE harness.type_drafts SET state = 'undone', undone_by = 'Doubt Checker', updated_at = now() WHERE question_id = ${c.item_id}::uuid AND state = 'published' RETURNING id`;
  return { state: 'fixed', note: 'Taken out of the games. No program repairs this kind of question: correct it by hand and undo, or leave it out.', fix: { way: 'question', question: c.item_id, partner: partner.map((p) => [p.partner_slug, p.game_id]), draft: draft?.id ?? null } };
}

/** The list of a Played for Both pair: a name both call wrong goes out, one both miss goes in where HQ may add answers. */
async function pairList(tx: Db, c: Check, day: string): Promise<Outcome | null> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
  const index = Number(c.item_id.slice(11)) || 0;
  const room = c.shelf === 'room';
  const poolId = c.item_id.slice(c.item_id.indexOf(':') + 1);
  const [row] = room ? await tx<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE game = 'shared_player' AND item_id = ${poolId} AND enabled FOR UPDATE`
    : await tx<Array<{ payload: Record<string, unknown> }>>`SELECT pairs AS payload FROM shared_player_days WHERE day = ${day}::date FOR UPDATE`;
  if (!row || !(await still(tx, c))) return CHANGED;
  const pair = (room ? row.payload : (row.payload.pairs as Array<Record<string, unknown>>)?.[index]) as { id?: string; accepted?: string[] } | undefined;
  const accepted = pair?.accepted ?? [];
  const out = new Set(agreed(c.opinions, c.round, 'out').map(answerKey));
  if (out.size > 0) {
    const names = await entityNames(directoryOf(row.payload), accepted);
    const gone = accepted.filter((id) => out.has(answerKey(names.get(id) ?? '')));
    // The game wants three at least.
    if (gone.length > 0 && accepted.length - gone.length >= 3) {
      const change: Change = room ? { table: 'room_pool', key: poolId, at: 'shared_player', added: gone } : { table: 'shared_player_days', key: day, at: String(pair!.id), added: gone };
      const did = await answerAdds.write(tx, change, 'remove');
      if (did?.length) return { state: 'fixed', note: `Taken off the list of right answers: ${gone.map((id) => names.get(id)).join(', ')}.`, fix: { way: 'answers', change: { ...change, added: did }, how: 'remove' } };
    }
  }
  const add = agreed(c.opinions, c.round, 'add');
  if (add.length === 0) return null;
  const [may] = await tx<Array<{ yes: boolean }>>`SELECT value = 'true'::jsonb AS yes FROM harness.policies WHERE key = 'answer_tester.add'`;
  if (!may?.yes) return { state: 'person', note: `Missing from the right answers: ${add.join(', ')}. Adding answers without a person is switched off in HQ.` };
  const plans = await Promise.all(add.map((answer) => answerAdds.plan({ game: 'shared-player', questionId: room ? `room:${poolId}` : `${day}:${index}`, answer, forms: [], means: null, source: null, model: 'Doubt Checker' })));
  const wanted = plans.filter((p): p is Change => p !== null);
  if (wanted.length === 0) return { state: 'person', note: `Missing from the right answers: ${add.join(', ')}. The game does not know this footballer, or knows two of that name.` };
  const change = { ...wanted[0]!, added: [...new Set(wanted.flatMap((w) => w.added))] };
  const did = await answerAdds.write(tx, change, 'add');
  return did?.length ? { state: 'fixed', note: `Added to the right answers: ${add.join(', ')}.`, fix: { way: 'answers', change: { ...change, added: did }, how: 'add' } } : CHANGED;
}

const today = (now: Date) => new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
/** Pure: whether a day may be changed by a program, or what to say when not. */
export function dayTrouble(day: string, now: Date): Outcome | null {
  if (hasBegun(day, now)) return { state: 'late', note: day < today(now) ? 'Its day was played before it could be settled, so it stays as it was.' : 'Its day is being played, so it stays as it is.' };
  return day < firstOpenDay(now) ? { state: 'person', note: 'It is asked tomorrow, and no program changes the days of today and tomorrow. It can only be changed by hand before midnight.' } : null;
}

/** Pure. */
export const tooLateForMaker = (day: string, now: Date): boolean => Date.parse(day) - Date.parse(today(now)) < MAKER_DAYS * 86_400_000;

/** A coming day made again: the maker draws it, the Day Judge reads it, and only then it takes the old one's place. It takes some minutes, so it goes on with every call. */
async function makeAgain(c: Check, day: string, now: Date): Promise<Outcome> {
  const game = c.game as RemadeGame;
  const fix = c.fix?.way === 'making' ? c.fix : { way: 'making' as const, plan: null, tries: 0, since: now.toISOString() };
  const wait = (plan: Plan | null, tries: number): Outcome => (tries >= MAKE_TRIES ? { state: 'person', note: 'The day was made again three times and none of them was good enough.', fix: null }
    : now.getTime() - Date.parse(fix.since) > MAKE_HOURS * 3_600_000 ? { state: 'person', note: 'The day could not be made again within two days.', fix: null }
    : { state: 'wrong', note: 'The day is being made again.', fix: { ...fix, plan, tries } });
  if (!fix.plan) {
    if (!(await still(sql, c))) return CHANGED;
    const { plan, skipped } = await planDays(game, { from: day, to: day, again: true, other: true, now });
    const held = skipped.get(day);
    if (held) return { state: 'person', note: `The day is not made again: ${held}.` };
    return wait(plan.days.length ? plan : null, plan.days.length ? fix.tries : fix.tries + 1);
  }
  await judgeDays(fix.plan, now);
  const [planned] = fix.plan.days;
  if (planned?.state === 'back') return wait(null, fix.tries + 1);
  if (planned?.state !== 'good') return wait(fix.plan, fix.tries);
  const [done] = await loadDays(fix.plan, 1, now);
  if (done?.done || done?.why === 'in place already') return { state: 'fixed', note: game === 'tenable' ? 'The day got another list, which an AI editor had read before.' : 'The day was made again, and an AI editor read the new one.', fix: { way: 'day', game, day, plan: fix.plan.id } };
  return wait(null, fix.tries + 1);
}

async function sky(c: Check, now: Date): Promise<Outcome> {
  const [q] = await sql<Array<{ version: number; status: string; content: QuestionContent }>>`SELECT version, status, content FROM sky_shot_questions WHERE id = ${c.item_id}`;
  // Changed by this very check, and the server stopped before it could write that down.
  if (q && c.fix?.way === 'sky' && q.version === c.fix.version + 1) return { state: 'fixed', note: 'Corrected in the library and in its coming day.', fix: c.fix };
  if (q?.status !== 'ready' || !(await still(sql, c))) return CHANGED;
  const [used] = await sql<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days WHERE prompts->'prompts' @> ${sql.json([{ id: c.item_id }] as never)} ORDER BY day LIMIT 1`;
  const trouble = used && dayTrouble(used.day, now);
  if (trouble) return trouble;
  const out = new Set(agreed(c.opinions, c.round, 'out').map(answerKey));
  const answers = q.content.answers.filter((a) => !out.has(answerKey(a.name.en ?? '')));
  const cut = answers.length < q.content.answers.length;
  if (!cut && used) return { state: 'person', note: `It is in the day of ${used.day}. Put another question in its place under Sky Shot, or correct it there.` };
  await sql`UPDATE harness.doubt_checks SET fix = ${sql.json({ way: 'sky', item: c.item_id, version: q.version, before: q.content } as never)} WHERE id = ${c.id}`;
  try {
    await skyShotHq.updateQuestion(c.item_id, { version: q.version, ...(cut ? { content: { ...q.content, answers } } : { status: 'draft' as const }) }, null);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return error instanceof ConflictError ? CHANGED : { state: 'person', note: `The library did not take the correction: ${error.message}`.slice(0, 500), fix: null };
  }
  return { state: 'fixed', fix: { way: 'sky', item: c.item_id, version: q.version, before: q.content }, note: cut
    ? `Taken off the list of right answers: ${q.content.answers.filter((a) => out.has(answerKey(a.name.en ?? ''))).map((a) => a.name.en).join(', ')}.` : 'Taken out of the library: it is a draft again. Correct it there and mark it ready.' };
}

/** Whether the check may still change something: a person said so, or the switch is on. Held until the change is in, so switching off waits for it or stops it. */
export async function mayAct(tx: Db, c: Pick<Check, 'decided_by'>): Promise<boolean> {
  const [p] = await tx<Array<{ on: boolean }>>`SELECT value = 'true'::jsonb AS on FROM harness.policies WHERE key = 'doubts.on' FOR SHARE`;
  return c.decided_by !== null || p?.on === true;
}

const writeDown = (o: Outcome, tx: Db, c: Check) => tx`UPDATE harness.doubt_checks SET state = ${o.state}, note = ${o.note.slice(0, 1000)}, fix = ${o.fix ? tx.json(o.fix as never) : null}, busy_until = NULL, updated_at = now() WHERE id = ${c.id} AND state = 'wrong'`;
/** What is read about an item that was put right was about its old text: it is new to the Quality Reader. */
const readAnew = (tx: Db, c: Check) => tx`DELETE FROM harness.quality_readings WHERE game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id}`;

/** Does what follows for one item both call wrong, and writes it down with it. The caller has claimed the row. */
export async function carryOut(c: Check, now: Date): Promise<Outcome | null> {
  const day = dayOfItem(c.shelf, c.item_id);
  const save = async (o: Outcome): Promise<Outcome> => { await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await writeDown(o, tx, c);
    if (o.state === 'fixed' && o.fix?.way === 'sky') await readAnew(tx, c);
  }); return o; };
  const trouble = day ? dayTrouble(day, now) : null;
  if (trouble) return save(trouble);
  if (hasMaker(c.game, c.shelf) && !tooLateForMaker(day, now)) return save({ state: 'maker', note: 'On the list of the Darts maker: it corrects the numbers in the football database and makes the board again.' });
  const person = whyPerson(c.game, c.shelf);
  if (person) return save({ state: 'person', note: person });

  // These keep to their own locks and transactions: they are asked again right before the change.
  const alone = c.shelf === 'sky' || (c.shelf === 'days' && c.game !== 'shared-player') || c.fix?.way === 'making';
  if (alone) return (await mayAct(sql, c)) ? save(c.shelf === 'sky' ? await sky(c, now) : await makeAgain(c, day, now)) : null;

  const done = await sql.begin(async (t): Promise<Outcome | null> => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL lock_timeout = '5s'`;
    const bank = ['bank', 'types', 'partner'].includes(c.shelf);
    if (bank) await lockBank(tx);
    if (!(await mayAct(tx, c))) return null;
    const [mine] = await tx`SELECT 1 FROM harness.doubt_checks WHERE id = ${c.id} AND state = 'wrong' FOR UPDATE`;
    if (!mine) return null;
    // Somebody of the team called it good since the reader read it.
    const [good] = c.decided_by ? [] : await tx`SELECT 1 FROM harness.content_marks WHERE item_id = ${c.item_id} AND shelf = ${c.shelf} AND mark = 'good'`;
    const at = c.item_id.indexOf(':');
    const [pool, id] = [c.item_id.slice(0, at), c.item_id.slice(at + 1)];
    let o: Outcome | null;
    if (good) o = { state: 'person', note: 'Somebody of the team marked it as good.' };
    else if (bank) o = await question(tx, c);
    else if (c.shelf === 'spins') o = await switchOff(tx, c, 'squad_spin_combos', 'active', 'active = false', 'id::text = $1', [c.item_id], '', 'spins', { way: 'spin', item: c.item_id });
    else if (c.shelf === 'goals') o = await switchOff(tx, c, 'goal_choreographies', `status = 'published'`, `status = 'draft', updated_at = now()`, 'id::text = $1', [c.item_id], '', 'goals', { way: 'goal', item: c.item_id });
    else {
      o = c.game === 'shared-player' && !c.decided_by ? await pairList(tx, c, day) : null;
      const table = c.shelf === 'duel' ? 'duel_pool' as const : 'room_pool' as const;
      if (!o && c.shelf !== 'days') o = await switchOff(tx, c, table, 'enabled', `enabled = false${table === 'room_pool' ? ', updated_at = now()' : ''}`, 'game = $1 AND item_id = $2', [pool, id], 'game = $1', 'rounds', { way: 'pool', table, game: pool, item: id });
    }
    if (!o) return { state: 'wrong', note: '' };
    await writeDown(o, tx, c);
    if (o.state === 'fixed' && o.fix?.way === 'answers') await readAnew(tx, c);
    return o;
  }) as Outcome | null;
  // A pair with nothing to take off its list: the whole day is made again.
  if (done?.state === 'wrong') return save(await makeAgain(c, day, now));
  if (done?.fix?.way === 'answers') answerAdds.forget();
  return done;
}

/** Puts back what a fix changed. Throws a sentence for a person when it cannot. */
export async function undoFix(fix: Fix, by: string, now: Date): Promise<string> {
  const back = async (tx: Db, table: string, set: string, where: string, args: string[]) => {
    if ((await tx.unsafe(`UPDATE ${table} SET ${set} WHERE ${where} RETURNING 1`, args)).length === 0) throw new ConflictError('It was changed since: look at it by hand.');
  };
  const run = <T>(work: (tx: Db) => Promise<T>) => sql.begin(async (t) => { const tx = t as unknown as Db; await tx`SET LOCAL lock_timeout = '5s'`; return work(tx); });
  switch (fix.way) {
    case 'bank': { const { left } = await questionChecker.putBack(fix.question, by); return left ? `It is back, but ${left}` : ''; }
    case 'question': await run(async (tx) => {
      await tx`SELECT set_config('quizball.content_actor', ${by.slice(0, 120)}, true), set_config('quizball.content_reason', 'Put back after the Doubt Checker took it out', true)`;
      await back(tx, 'questions', `status = 'published'`, `id = $1::uuid AND status = 'archived'`, [fix.question]);
      for (const [slug, game] of fix.partner) await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${fix.question}::uuid AND partner_slug = ${slug} AND game_id = ${game}`;
      if (fix.draft) await tx`UPDATE harness.type_drafts SET state = 'published', undone_by = NULL, updated_at = now() WHERE id = ${fix.draft} AND state = 'undone' AND undone_by = 'Doubt Checker'`;
    }); return '';
    case 'pool': await run((tx) => back(tx, fix.table, 'enabled = true', 'game = $1 AND item_id = $2 AND NOT enabled', [fix.game, fix.item])); return '';
    case 'spin': await run((tx) => back(tx, 'squad_spin_combos', 'active = true', 'id::text = $1 AND NOT active', [fix.item])); return '';
    case 'goal': await run((tx) => back(tx, 'goal_choreographies', `status = 'published', updated_at = now()`, `id::text = $1 AND status = 'draft'`, [fix.item])); return '';
    case 'sky': await skyShotHq.updateQuestion(fix.item, { version: fix.version + 1, content: fix.before, status: 'ready' }, null); return '';
    case 'answers': {
      await run(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
        if (!(await answerAdds.write(tx, fix.change, fix.how === 'add' ? 'remove' : 'add'))?.length) throw new ConflictError('Its day has begun, or the list was changed since.');
      });
      answerAdds.forget();
      return '';
    }
    case 'day': {
      const [o] = await undoPlan(fix.game, fix.plan, true, now);
      if (!o?.done) throw new ConflictError(`The old day cannot come back: ${o?.why ?? 'nothing is kept of it'}.`);
      return '';
    }
    default: throw new ConflictError('The day is still being made again.');
  }
}
