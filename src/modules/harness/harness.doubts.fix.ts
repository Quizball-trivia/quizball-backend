import { ConflictError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { dailyChallengesService } from '../daily-challenges/daily-challenges.service.js';
import type { DailyChallengeType } from '../daily-challenges/daily-challenges.schemas.js';
import { answerKey } from '../sky-shot/sky-shot.match.js';
import { answerAdds, type Change } from './harness.answer-adds.js';
import { firstOpenDay, judgeDays, loadDays, planDays, undoPlan, type Plan, type RemadeGame } from './harness.days.remake.js';
import { dayOfItem, hasBegun, namesOf, readWhole, wholeText } from './harness.doubts.items.js';
import { changing, opening, putBackRows, untouched, type Kept, type RowKey } from './harness.doubts.record.js';
import type { Opinion } from './harness.doubts.words.js';
import { copiesOf, lockBank, questionChecker, takeOffDoubted } from './harness.question-checker.js';

// What happens to an item two AIs call wrong (harness.doubts.ts), list by list: only the ways the games already had. A
// question of the bank goes to the Question Repairer, one of a pool is switched off, a coming day is made again or gets another
// list, and a board of Darts 501 goes on the list of its maker. Nothing is deleted.
//
// Four rules for all of them. One repair at a time over all servers (`lockRepairs`): what allows it is read under that lock,
// in the transaction of the change (`mayRepair`). Every change is kept as harness.doubts.record.ts says, in that transaction.
// A day that is played, today or tomorrow, or that has a run, is never touched, not to undo either. And where no way
// is safe, a person does it (`whyPerson`).

type Db = typeof sql;
/** `rows`: the change record. */
export type Fix =
  | { way: 'rows' | 'bank' | 'answers'; rows: Kept[] }
  | { way: 'day'; game: RemadeGame; plan: string; rows: Kept[] }
  | { way: 'making'; plan: Plan | null; tries: number; since: string };
/** `mark`: how `fix` stood when the row was read; a change written over another one would lose it. */
export interface Check { id: string; game: string; shelf: string; item_id: string; item: string; words: string; round: number; round_at: Date; opinions: Opinion[]; fix: Fix | null; mark: string; decided_by: string | null }
/** `fix`: as JSON. Left out: it stays. */
export type Outcome = { state: 'fixed' | 'late' | 'person' | 'maker' | 'dropped' | 'wrong'; note: string; fix?: string | null };
export type Tell = (tx: Db, o: Outcome) => PromiseLike<unknown>;

/** A pool that would be left with fewer than this is for a person: a game must not run dry. */
export const LEAST = 30;
/** How many items one day takes out or makes again without a person, those put back since included. */
export const FIXED_PER_DAY = 20;
const MAKE_TRIES = 3;
const MAKE_HOURS = 48;
/** So long a puzzle that is on somebody's day today is waited for. */
const PUZZLE_DAYS = 7;
const BANK: readonly string[] = ['bank', 'types', 'partner'];
/** Kinds of question whose puzzles of the day are kept where a program cannot look them up, and of which not every published one is asked. */
const BY_HAND: readonly string[] = ['missing_xi', 'stat_sniper'];
const REMADE: readonly string[] = ['shared-player', 'conexiones', 'buscaminas', 'tenable'];
/** How many days before its own a board has to be right: after that a person looks at it. */
export const MAKER_DAYS = 3;
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Pure: why no program repairs a list, for a person to read; null when one does. */
export function whyPerson(game: string, shelf: string, type: string | null = null): string | null {
  if (type && BY_HAND.includes(type)) return 'No program takes out a question of this kind: it cannot see whose puzzle it is today. Take it out by hand.';
  if (shelf === 'show') return 'The Monday show is approved by a person, so a person has to change it.';
  if (shelf === 'sky') return 'Sky Shot has a page of its own where a question is corrected or taken out, in the library and in its day. Do it there.';
  if (shelf === 'goals') return 'There are few goals, so no program takes one out. Correct it under Goals.';
  if (shelf === 'days' && !REMADE.includes(game)) {
    return ({
      darts501: 'The Darts maker did not correct it in time. The board has to be corrected by hand.',
      'dato-falso': 'No program makes one day of this game again yet. The day has to be corrected by hand.',
    } as Record<string, string>)[game] ?? 'No program makes a day of this game again yet. The day has to be corrected by hand.';
  }
  return [...BANK, 'room', 'duel', 'days'].includes(shelf) ? null : 'No program changes this list. It has to be corrected by hand.';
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

const today = (now: Date) => new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
/** Pure: whether a day may be changed by a program, or what to say when not. */
export function dayTrouble(day: string, now: Date): Outcome | null {
  if (hasBegun(day, now)) return { state: 'late', note: day < today(now) ? 'Its day was played before it could be settled, so it stays as it was.' : 'Its day is being played, so it stays as it is.' };
  return day < firstOpenDay(now) ? { state: 'person', note: 'It is asked tomorrow, and no program changes the days of today and tomorrow. It can only be changed by hand before midnight.' } : null;
}
/** Pure. */
export const tooLateForMaker = (day: string, now: Date): boolean => Date.parse(day) - Date.parse(today(now)) < MAKER_DAYS * 86_400_000;

/** One repair at a time over all servers; what is put back takes its turn with them. Before every other lock. */
export async function lockRepairs(tx: Db): Promise<void> {
  await tx`SET LOCAL lock_timeout = '5s'`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_doubt_repairs'))`;
}
const CHANGED: Outcome = { state: 'dropped', note: 'It was changed or left the game while it was being checked.' };
const daysTable = (game: string): RowKey['table'] => `${game.replaceAll('-', '_')}_days` as RowKey['table'];
/** Nobody may have begun it, whatever the calendar says. */
async function dayStop(tx: Db, game: string, day: string, now: Date | undefined): Promise<Outcome | null> {
  const trouble = dayTrouble(day, now ?? new Date());
  if (trouble) return trouble;
  await tx.unsafe(`SELECT 1 FROM ${daysTable(game)} WHERE day = $1::date FOR UPDATE`, [day]);
  const [run] = await tx.unsafe(`SELECT 1 FROM ${game.replaceAll('-', '_')}_runs WHERE day = $1::date LIMIT 1`, [day]);
  return run ? { state: 'late', note: 'Somebody has played its day already, so it stays as it is.' } : null;
}

/** Holds the rows of an item that is on no day: from here on nobody else changes what is read of it. */
async function holdItem(tx: Db, { shelf, item_id: id }: Check): Promise<void> {
  const cut = id.indexOf(':');
  if (shelf === 'room' || shelf === 'duel') await tx.unsafe(`SELECT 1 FROM ${shelf}_pool WHERE game = $1 AND item_id = $2 FOR UPDATE`, [id.slice(0, cut), id.slice(cut + 1)]);
  else if (BANK.includes(shelf) && ID.test(id)) await tx`SELECT 1 FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}::uuid FOR UPDATE OF q, p`;
}

/** Under `lockRepairs`, in the transaction of the change and with the item held: null when it may be made. `not now`: it waits as it is. */
async function mayRepair(tx: Db, c: Check): Promise<Outcome | 'not now' | null> {
  const [mine] = await tx`SELECT 1 FROM harness.doubt_checks WHERE id = ${c.id} AND state = 'wrong' AND md5(coalesce(fix::text, '')) = ${c.mark} FOR UPDATE`;
  if (!mine) return 'not now';
  // What a person decided is done whatever the switch and the limit say.
  if (!c.decided_by) {
    const [p] = await tx<Array<{ on: boolean }>>`SELECT value = 'true'::jsonb AS on FROM harness.policies WHERE key = 'doubts.on' FOR SHARE`;
    if (p?.on !== true) return 'not now';
    const [{ n }] = await tx<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.doubt_checks WHERE repaired_at > clock_timestamp() - interval '24 hours'`;
    if (n >= FIXED_PER_DAY) return 'not now';
    const day = dayOfItem(c.shelf, c.item_id);
    const [good] = await tx`
      SELECT 1 FROM harness.content_marks WHERE shelf = ${c.shelf} AND mark = 'good' AND (item_id = ${c.item_id} OR (${day} <> '' AND game = ${c.game} AND left(item_id, 10) = ${day}))
      UNION ALL SELECT 1 FROM harness.doubt_checks WHERE game = ${c.game} AND shelf = ${c.shelf} AND item_id = ${c.item_id} AND state = 'fine' AND decided_by IS NOT NULL AND words = ${c.words} LIMIT 1`;
    if (good) return { state: 'person', note: 'Somebody of the team said before that it is good as it reads.' };
  }
  const whole = await readWhole(tx, c.game, c.shelf, c.item_id);
  return whole && wholeText(whole) === c.item ? null : CHANGED;
}

const tooFew = (left: number, what: string): Outcome | null => (left <= LEAST ? { state: 'person', note: `Only ${left} ${what} are in the game, so no program takes one out.` } : null);
const count = async (tx: Db, text: string, args: string[]): Promise<number> => (await tx.unsafe<Array<{ n: number }>>(text, args))[0]?.n ?? 0;

/** Pure: which daily game asks a kind of question. Its set for guests is fixed for the day. */
const DAILY_OF: Readonly<Record<string, DailyChallengeType>> = {
  countdown_list: 'countdown', clue_chain: 'clues', career_path: 'careerPath', high_low: 'highLow', football_logic: 'footballLogic', put_in_order: 'putInOrder',
  imposter_multi_select: 'imposter', true_false: 'trueFalse', mcq_single: 'moneyDrop', pass_chain: 'passChain',
};
/** Somebody has it among the puzzles of his day (daily challenges turn at midnight UTC). */
async function onADayNow(tx: Db, id: string, type: string): Promise<boolean> {
  const [served] = await tx`SELECT 1 FROM daily_challenge_served_questions WHERE question_id = ${id}::uuid AND served_at >= date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' LIMIT 1`;
  if (served) return true;
  if (type === 'pass_chain') return dailyChallengesService.isGuestPuzzleToday(id);
  const daily = DAILY_OF[type];
  return daily !== undefined && (await dailyChallengesService.listPublicGuestSetQuestionIds(daily)).includes(id);
}

/** What else a game looks at before it asks a question (`a`), beside the one that would go (`b`): pictures are not asked everywhere, true and false statements are both needed, and a list to put in order must be long enough. */
const LIKE_IT: Readonly<Record<string, string>> = {
  mcq_single: `(a.payload ? 'image') = (b.payload ? 'image')`,
  true_false: `a.payload #> '{options,0,is_correct}' = b.payload #> '{options,0,is_correct}'`,
  put_in_order: `jsonb_array_length(a.payload -> 'items') >= coalesce((SELECT (d.settings ->> 'itemsPerRound')::int FROM daily_challenge_configs d WHERE d.challenge_type = 'putInOrder'), 0)`,
};
/** Too few left where this question is played: of its kind in the daily games, of its category in the matches, in each of its languages, and in each partner game. */
async function fewLeft(tx: Db, id: string, type: string): Promise<Outcome | null> {
  const match = type === 'mcq_single';
  const daily = DAILY_OF[type] ?? '';
  const asked = LIKE_IT[type];
  const bank = await count(tx, `
    WITH me AS (SELECT q.type, q.prompt, q.category_id, c.market_only FROM questions q JOIN categories c ON c.id = q.category_id WHERE q.id = $1::uuid),
         pool AS MATERIALIZED (SELECT q.prompt FROM me JOIN questions q ON q.type = me.type JOIN categories c ON c.id = q.category_id
                   WHERE q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible AND c.is_active AND c.market_only = me.market_only
                     AND (NOT ${match ? 'true' : 'me.market_only'} OR q.category_id = me.category_id)
                     AND (${match ? 'true' : 'false'} OR me.market_only OR (NOT EXISTS (SELECT 1 FROM featured_categories f WHERE f.category_id = q.category_id)
                       AND NOT EXISTS (SELECT 1 FROM daily_challenge_configs d WHERE d.challenge_type = $2 AND jsonb_array_length(d.settings -> 'categoryIds') > 0 AND NOT d.settings -> 'categoryIds' ? q.category_id::text)))
                     AND ${asked ? `EXISTS (SELECT 1 FROM question_payloads a, question_payloads b WHERE a.question_id = q.id AND b.question_id = $1::uuid AND ${asked})` : 'true'})
    SELECT coalesce(min(n), 0)::int AS n FROM (SELECT (SELECT count(*) FROM pool WHERE pool.prompt ->> l.key <> '') AS n FROM me, jsonb_each_text(me.prompt) AS l WHERE l.value <> '') x`, [id, daily]);
  const few = tooFew(bank, match ? 'questions of its category' : 'questions of this kind');
  if (few) return few;
  const [partner] = await tx<Array<{ n: number }>>`
    SELECT (SELECT count(*)::int FROM partner_content_pool o JOIN questions q ON q.id = o.question_id AND q.status = 'published' WHERE o.partner_slug = p.partner_slug AND o.game_id = p.game_id AND o.active) AS n
      FROM partner_content_pool p WHERE p.question_id = ${id}::uuid AND p.active ORDER BY 1 LIMIT 1`;
  if (partner) return tooFew(partner.n, 'questions of this partner game');
  return null;
}

type Work = { o: Outcome; way?: 'rows' | 'bank' | 'answers'; rows?: string };
async function question(tx: Db, c: Check): Promise<Work> {
  if (!ID.test(c.item_id)) return { o: CHANGED };
  const [q] = await tx<Array<{ type: string; status: string }>>`SELECT q.type, q.status FROM questions q WHERE q.id = ${c.item_id}::uuid`;
  if (q?.status !== 'published') return { o: CHANGED };
  const byHand = whyPerson(c.game, c.shelf, q.type);
  if (byHand) return { o: { state: 'person', note: byHand } };
  const closed = q.type === 'mcq_single' || q.type === 'true_false';
  const few = await fewLeft(tx, c.item_id, q.type);
  if (few) return { o: few };
  const copies = closed ? await copiesOf(tx, c.item_id) : [];
  const [kickOff] = copies.length === 0 ? [] : await tx<Array<{ n: number }>>`
    SELECT (SELECT count(*)::int FROM room_pool o WHERE o.game = 'zone_match' AND o.enabled AND o.payload->'category'->>'id' = p.payload->'category'->>'id' AND (o.tags @> '{stat}') = (p.tags @> '{stat}')) AS n
      FROM room_pool p WHERE p.game = 'zone_match' AND p.item_id = ANY(${copies}::text[]) AND p.enabled ORDER BY 1 LIMIT 1`;
  const fewCopies = kickOff && tooFew(kickOff.n, 'questions of its Kick Off category');
  if (fewCopies) return { o: fewCopies };
  if (await onADayNow(tx, c.item_id, q.type)) {
    if (Date.now() - new Date(c.round_at).getTime() > PUZZLE_DAYS * 86_400_000) return { o: { state: 'person', note: 'It was among somebody’s daily puzzles every day, so no program could take it out. Take it out by hand.' } };
    return { o: { state: 'wrong', note: 'Somebody has it among today’s daily puzzles. It is taken out when the day is over.' } };
  }

  const partner = await tx<Array<{ partner_slug: string; game_id: string }>>`SELECT partner_slug, game_id FROM partner_content_pool WHERE question_id = ${c.item_id}::uuid ORDER BY 1, 2`;
  const drafts = closed ? [] : await tx<Array<{ id: string }>>`SELECT id FROM harness.type_drafts WHERE question_id = ${c.item_id}::uuid AND state = 'published'`;
  const rows: RowKey[] = [
    { table: 'questions', key: [c.item_id] }, { table: 'question_payloads', key: [c.item_id] }, ...partner.map((p): RowKey => ({ table: 'partner_content_pool', key: [p.partner_slug, p.game_id, c.item_id] })),
    ...copies.map((id): RowKey => ({ table: 'room_pool', key: ['zone_match', id] })), ...drafts.map((d): RowKey => ({ table: 'harness.type_drafts', key: [d.id] })),
  ];
  if (closed) {
    let no: Outcome | null = null;
    const done = await changing(tx, rows, async () => {
      const went = await takeOffDoubted(tx, c.item_id, reasonText(c));
      no = went === 'kept' ? { state: 'person', note: 'Somebody of the team said before that this question is right.' }
        : went === 'page' ? { state: 'person', note: 'It is on a quiz page, which needs all its questions. It has to be changed there.' } : went === 'gone' ? CHANGED : null;
      return no ? null : true;
    });
    return done ? { o: { state: 'fixed', note: 'Taken out of the games. The Question Repairer writes it right at night, and it comes back when both checkers agree.' }, way: 'bank', rows: done.rows } : { o: no ?? CHANGED };
  }
  const done = await changing(tx, rows, async () => {
    await tx`SELECT set_config('quizball.content_actor', 'Doubt Checker', true), set_config('quizball.content_reason', ${reasonText(c)}, true)`;
    await tx`UPDATE questions SET status = 'archived' WHERE id = ${c.item_id}::uuid`;
    await tx`UPDATE partner_content_pool SET active = false WHERE active AND question_id = ${c.item_id}::uuid`;
    await tx`UPDATE harness.type_drafts SET state = 'undone', undone_by = 'Doubt Checker', updated_at = now() WHERE id = ANY(${drafts.map((d) => d.id)}::uuid[])`;
    return true;
  });
  return { o: { state: 'fixed', note: 'Taken out of the games. No program repairs this kind of question: correct it by hand and publish it, or leave it out.' }, way: 'rows', rows: done!.rows };
}

/** One row of a pool, switched off when its pools stay big enough without it. */
async function switchOff(tx: Db, row: RowKey & { table: 'room_pool' | 'duel_pool' }): Promise<Work> {
  const where = 'game = $1 AND item_id = $2';
  const [live] = await tx.unsafe(`SELECT 1 FROM ${row.table} WHERE ${where} AND enabled FOR UPDATE`, row.key);
  if (!live) return { o: CHANGED };
  const room = row.table === 'room_pool';
  const past = (tags: string) => `EXISTS (SELECT 1 FROM unnest(${tags}) d WHERE d LIKE 'day:%')`;
  // Players of a room pick how hard it is and, in some games, the league, both at once; rounds of past days are not dealt in every room.
  const few = tooFew(await count(tx, room ? `
    WITH me AS (SELECT * FROM room_pool WHERE ${where}),
         pool AS MATERIALIZED (SELECT o.tags FROM me JOIN room_pool o ON o.game = me.game AND o.enabled AND o.difficulty = me.difficulty WHERE ${past('me.tags')} OR NOT ${past('o.tags')})
    SELECT least((SELECT count(*) FROM pool), (SELECT min((SELECT count(*) FROM pool WHERE pool.tags @> ARRAY[t])) FROM me, unnest(me.tags) t WHERE t NOT LIKE 'day:%'))::int AS n`
    : `SELECT count(*)::int AS n FROM duel_pool me JOIN duel_pool o ON o.game = me.game AND o.enabled AND o.difficulty IS NOT DISTINCT FROM me.difficulty WHERE me.game = $1 AND me.item_id = $2`, row.key), 'rounds of its kind');
  if (few) return { o: few };
  const done = await changing(tx, [row], async () => (await tx.unsafe(`UPDATE ${row.table} SET enabled = false${room ? ', updated_at = now()' : ''} WHERE ${where} RETURNING 1`, row.key)).length || null);
  return { o: { state: 'fixed', note: 'Taken out of the game. Correct it by hand if you want it back.' }, way: 'rows', rows: done!.rows };
}

/** The list of a Played for Both pair: a name both call wrong goes out. Null: there is none, and the pair or its day has to go. */
async function pairList(tx: Db, c: Check, day: string): Promise<Work | null> {
  const room = c.shelf === 'room';
  const poolId = c.item_id.slice(c.item_id.indexOf(':') + 1);
  const row: RowKey = room ? { table: 'room_pool', key: ['shared_player', poolId] } : { table: 'shared_player_days', key: [day] };
  const [stored] = room ? await tx<Array<{ payload: Record<string, unknown> }>>`SELECT payload FROM room_pool WHERE game = 'shared_player' AND item_id = ${poolId} AND enabled FOR UPDATE`
    : await tx<Array<{ payload: Record<string, unknown> }>>`SELECT pairs AS payload FROM shared_player_days WHERE day = ${day}::date FOR UPDATE`;
  if (!stored) return { o: CHANGED };
  const pair = (room ? stored.payload : (stored.payload.pairs as Array<Record<string, unknown>>)?.[Number(c.item_id.slice(11)) || 0]) as { id?: string; accepted?: string[] } | undefined;
  const accepted = pair?.accepted ?? [];
  const out = new Set(agreed(c.opinions, c.round, 'out').map(answerKey));
  if (out.size > 0) {
    if (c.opinions.some((o) => o.round === c.round && o.now)) return { o: { state: 'person', note: `Not a right answer: ${[...agreed(c.opinions, c.round, 'out')].join(', ')}. The AIs also want something else there, and no program adds an answer to this game.` } };
    const names = await namesOf(stored.payload, accepted);
    const gone = accepted.filter((id) => out.has(answerKey(names.get(id) ?? '')));
    if (new Set(gone.map((id) => answerKey(names.get(id)!))).size < gone.length) return { o: { state: 'person', note: `Not a right answer: ${agreed(c.opinions, c.round, 'out').join(', ')}. Two footballers of the list have that name, and no program can tell which of them is meant.` } };
    // The game wants three at least.
    if (gone.length > 0 && accepted.length - gone.length >= 3) {
      const change: Change = room ? { table: 'room_pool', key: poolId, at: 'shared_player', added: gone } : { table: 'shared_player_days', key: day, at: String(pair!.id), added: gone };
      const done = await changing(tx, [row], async () => ((await answerAdds.write(tx, change, 'remove')) ?? []).length || null);
      if (done) return { o: { state: 'fixed', note: `Taken off the list of right answers: ${gone.map((id) => names.get(id)).join(', ')}.` }, way: 'answers', rows: done.rows };
    }
  }
  const add = agreed(c.opinions, c.round, 'add');
  return add.length > 0 ? { o: { state: 'person', note: `Missing from the right answers: ${add.join(', ')}. No program adds an answer to this game.` } } : null;
}

/** Writes an outcome down, unless somebody was there first. */
async function writeDown(tx: Db, c: Check, o: Outcome, tell: Tell): Promise<boolean> {
  const did = await tx`UPDATE harness.doubt_checks SET state = ${o.state}, note = ${o.note.slice(0, 1000)}, fix = CASE WHEN ${o.fix === undefined} THEN fix ELSE ${o.fix ?? null}::text::jsonb END,
      repaired_at = CASE WHEN ${o.state === 'fixed' && !c.decided_by} THEN clock_timestamp() ELSE repaired_at END, updated_at = now()
     WHERE id = ${c.id} AND state = 'wrong' AND md5(coalesce(fix::text, '')) = ${c.mark}`;
  if (did.count === 0) return false;
  if (o.state !== 'wrong' && o.state !== 'dropped') await tell(tx, o);
  return true;
}

/** A coming day made again: the maker draws it, the Day Judge reads it, and only then it takes the old one's place. It takes some minutes, so it goes on with every call. */
async function makeAgain(c: Check, day: string, now: Date | undefined, tell: Tell): Promise<Outcome | null> {
  const game = c.game as RemadeGame;
  const at = () => now ?? new Date();
  const fix = c.fix?.way === 'making' ? c.fix : { way: 'making' as const, plan: null, tries: 0, since: at().toISOString() };
  const save = async (o: Outcome) => ((await writeDown(sql, c, o, tell)) ? o : null);
  const wait = (plan: Plan | null, tries: number) => save(tries >= MAKE_TRIES ? { state: 'person', note: 'The day was made again three times and none of them was good enough.', fix: null }
    : at().getTime() - Date.parse(fix.since) > MAKE_HOURS * 3_600_000 ? { state: 'person', note: 'The day could not be made again within two days.', fix: null }
    : { state: 'wrong', note: 'The day is being made again.', fix: JSON.stringify({ ...fix, plan, tries }) });
  if (!fix.plan) {
    const whole = await readWhole(sql, c.game, c.shelf, c.item_id);
    if (!whole || wholeText(whole) !== c.item) return save(CHANGED);
    const { plan, skipped } = await planDays(game, { from: day, to: day, again: true, other: true, now: at() });
    const held = skipped.get(day);
    if (held) return save({ state: 'person', note: `The day is not made again: ${held}.` });
    return wait(plan.days.length ? plan : null, plan.days.length ? fix.tries : fix.tries + 1);
  }
  await judgeDays(fix.plan, at());
  const [planned] = fix.plan.days;
  if (planned?.state === 'back') return wait(null, fix.tries + 1);
  if (planned?.state !== 'good') return wait(fix.plan, fix.tries);

  const plan = fix.plan;
  let stop: Outcome | 'not now' | null = null;
  let close: (() => Promise<string>) | null = null;
  const o: Outcome = { state: 'fixed', note: game === 'tenable' ? 'The day got another list, which an AI editor had read before.' : 'The day was made again, and an AI editor read the new one.' };
  const [done] = await loadDays(plan, 1, now, {
    first: lockRepairs,
    guard: async (tx) => {
      stop = (await dayStop(tx, game, day, now)) ?? (await mayRepair(tx, c));
      if (stop) return 'it may not be changed now';
      close = await opening(tx, [{ table: daysTable(game), key: [day] }]);
      return null;
    },
    done: async (tx) => {
      const rows = await close!();
      if (!(await writeDown(tx, c, { ...o, fix: `{"way":"day","game":${JSON.stringify(game)},"plan":${JSON.stringify(plan.id)},"rows":${rows}}` }, tell))) throw new Error('The check was settled meanwhile');
    },
  });
  if (done?.done) return o;
  if (stop === 'not now') return null;
  return stop ? save(stop) : wait(null, fix.tries + 1);
}

/** Does what follows for one item both call wrong, and writes it down with it. Null: not now. */
export async function carryOut(c: Check, now: Date | undefined, tell: Tell): Promise<Outcome | null> {
  const day = dayOfItem(c.shelf, c.item_id);
  const at = now ?? new Date();
  const person = whyPerson(c.game, c.shelf);
  const early: Outcome | null = (day ? dayTrouble(day, at) : null)
    ?? (hasMaker(c.game, c.shelf) && !tooLateForMaker(day, at) ? { state: 'maker', note: 'On the list of the Darts maker: it corrects the numbers in the football database and makes the board again.' } : null)
    ?? (person ? { state: 'person', note: person } : null);
  if (early) return (await writeDown(sql, c, early, tell)) ? early : null;
  if (c.shelf === 'days' && (c.game !== 'shared-player' || c.fix?.way === 'making')) return makeAgain(c, day, now, tell);

  const done = await sql.begin(async (t): Promise<Outcome | 'the day' | null> => {
    const tx = t as unknown as Db;
    await lockRepairs(tx);
    const bank = BANK.includes(c.shelf);
    if (bank) await lockBank(tx);
    if (c.game === 'shared-player') await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
    if (!day) await holdItem(tx, c);
    const stop = (day ? await dayStop(tx, c.game, day, now) : null) ?? (await mayRepair(tx, c));
    if (stop === 'not now') return null;
    let did: Work | null = stop ? { o: stop } : null;
    if (!did && bank) did = await question(tx, c);
    if (!did && c.game === 'shared-player' && !c.decided_by) did = await pairList(tx, c, day);
    if (!did && day) return 'the day';
    const cut = c.item_id.indexOf(':');
    did ??= await switchOff(tx, { table: c.shelf === 'duel' ? 'duel_pool' : 'room_pool', key: [c.item_id.slice(0, cut), c.item_id.slice(cut + 1)] });
    const o = did.rows ? { ...did.o, fix: `{"way":"${did.way}","rows":${did.rows}}` } : did.o;
    if (!(await writeDown(tx, c, o, tell))) throw new Error('The check was settled meanwhile');
    return o;
  }) as Outcome | 'the day' | null;
  if (done === 'the day') return makeAgain(c, day, now, tell);
  if (done?.state === 'fixed') forget();
  return done;
}
const forget = () => { answerAdds.forget(); questionChecker.forget(); };

/**
 * Puts everything back as it was before the repair, or nothing: a row changed since, a day that is near or was played, stop it
 * with a sentence for a person. `done`: what is written down with it, in the same transaction.
 */
export async function undoFix(c: Check, by: string, now: Date | undefined, done: (tx: Db) => Promise<void>): Promise<void> {
  const { fix } = c;
  if (!fix || fix.way === 'making') throw new ConflictError('Nothing of it can be put back.');
  const day = dayOfItem(c.shelf, c.item_id);
  const mine = async (tx: Db): Promise<void> => {
    const [still] = await tx`SELECT 1 FROM harness.doubt_checks WHERE id = ${c.id} AND state = 'fixed' AND md5(coalesce(fix::text, '')) = ${c.mark} FOR UPDATE`;
    if (!still) throw new ConflictError('Somebody decided it meanwhile. Load the page again.');
    const stop = day ? await dayStop(tx, c.game, day, now) : null;
    if (stop) throw new ConflictError(stop.note);
  };
  if (fix.way === 'day') {
    const [o] = await undoPlan(fix.game, fix.plan, true, now, {
      first: lockRepairs,
      guard: async (tx) => { await mine(tx); await untouched(tx, fix.rows); return null; },
      done: async (tx) => { await untouched(tx, fix.rows, 'before'); await done(tx); },
    });
    if (!o?.done) throw new ConflictError(`The old day cannot come back: ${o?.why ?? 'nothing is kept of it'}.`);
    return;
  }
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lockRepairs(tx);
    if (fix.way === 'bank') await lockBank(tx);
    if (fix.way === 'answers') await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`;
    await mine(tx);
    await tx`SELECT set_config('quizball.content_actor', ${by.slice(0, 120)}, true), set_config('quizball.content_reason', 'Put back after the Doubt Checker took it out', true)`;
    if (fix.way === 'bank') {
      await untouched(tx, fix.rows);
      await questionChecker.putBackIn(tx, fix.rows[0]!.key[0]!, by);
      await untouched(tx, fix.rows, 'before');
    } else await putBackRows(tx, c.id, fix.rows);
    await done(tx);
  });
  forget();
}
