import { z } from 'zod';
import { AppError, AuthorizationError, ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { currentFootballerNames, identityOf, namesPending, namesSomeoneElseThan } from '../footballers/footballers.names.js';
import { hqService } from '../hq/hq.service.js';
import { ADDS, answerAdds, type Change } from './harness.answer-adds.js';
import { recheckFinds, snapshot } from './harness.answer-rechecks.js';
import { askOf } from '../sky-shot/sky-shot.library.js';
import { skyShotHq } from '../sky-shot/sky-shot.questions.js';
import { skyShotContent } from '../sky-shot/sky-shot.service.js';
import { TRIAL_GAMES } from './harness.answer-trial.games.js';
import { trialToday, tryOn, type AnswerKind, type Trial, type TrialGame, type TrialQuestion } from './harness.answer-trial.js';

// The Answer Tester: every day, in every game where players type, an agent answers a few questions without seeing our
// answers, from memory and from the web (agent `answer-tester`, job `answer_hunt`; quizball-agents, src/harness/
// answer-hunt.ts). This server tries each answer by the game's own rules. What a game refuses goes to a second agent on
// another model, who is not told why it is asked. A new spelling of an answer the game has, which both find right, is
// added where the game keeps its answers (harness.answer-adds.ts), is tried again, and can be taken out in HQ. A new
// answer is a fact: with a page our code has read it waits in HQ, and a person adds it.

type Db = typeof sql;
export type Cause = 'spelling' | 'missing' | 'unknown_name' | 'no_data' | 'not_on_list' | 'other_answer';
type FindState = 'waiting' | 'added' | 'held' | 'undone' | 'closed';
interface Asked { id: string; day: string | null; title: string; kind: AnswerKind }
/** What the hunter hands in: `n` is the question's number in its job. */
const foundSchema = z.array(z.object({ n: z.number().int(), answer: z.string().min(1).max(80), forms: z.array(z.string().min(1).max(80)).max(20).default([]), page: z.string().max(600).nullable().default(null) }));
type Found = z.infer<typeof foundSchema>[number];
export interface Refused { n: number; question: number; answer: string; forms: string[]; cause: Cause; means: string | null; page: string | null; /** How many conditions the question has, each to be proved. */ needs?: number }
const checkedSchema = z.array(z.object({
  n: z.number().int(), fits: z.enum(['yes', 'no', 'unsure']), forms: z.array(z.string()).default([]), proved: z.boolean().default(false),
  // An older worker does not say it: then nothing is proved.
  conditions: z.number().int().default(0), page: z.string().max(600).nullable().default(null), quote: z.string().max(600).nullable().default(null), why: z.string().max(400).default(''),
}));
type Checked = z.infer<typeof checkedSchema>[number];
interface Hunt { id: string; number: number; game: string; step: string; questions: Asked[]; answers: unknown; refused: Refused[] | null; checked: unknown; answered_by: string | null; checked_by: string | null }

const HUNTER = 'answer-tester';
const CHECKER = 'answer-tester-check';
/** Georgia hours it works in: the evening belongs to the players. */
const HOURS = { from: 0, until: 17 };
const AT_ONCE = 2;
/** One hunt: questions with one answer are quick, a list of many takes as long as three of them. */
const LOAD = 6;
const WEIGHT: Record<AnswerKind, number> = { one: 1, closed: 3, many: 3 };
/** A question is not asked again for so long. */
const AGAIN_DAYS = 120;
/**
 * Longshot, in the Monday show and every day: its questions are each played once, so every one of the coming week has to
 * be tried before it is. They go first from midnight on, the show before the daily one, one hunt at a time and so many a
 * day for both; the second place is the other games'.
 */
const EVERY_ONE: readonly string[] = ['monday-show', 'sky-shot'];
const EVERY_ONE_DAYS = 7;
const EVERY_ONE_HUNTS = 6;
const GIVE_UP_HOURS = 8;
const LOOKED_AT = 60;
const MOST_CHECKED = 40;
const KEEP_DAYS = 180;
/** The game as HQ's content pages call it. */
const CONTENT_GAME: Readonly<Record<string, string>> = {
  'tic-tac-toe': 'football-grid', 'daily-tic-tac-toe': 'grid-daily', darts: 'darts501', 'who-am-i': 'pistas', 'last-answer': 'ultimo', 'monday-show': 'orshabatoba',
  countdown: 'daily-challenges', 'career-path': 'daily-challenges', 'missing-xi': 'daily-challenges', 'card-detective': 'daily-challenges', 'pass-chain': 'daily-challenges',
};
const named = (game: TrialGame) => ({ game: CONTENT_GAME[game.id] ?? game.id, name: game.name });

/** Pure: why a game that refused an answer did so; null when it took it, or asks for the full name as it should. */
export function causeOf(kind: AnswerKind, answer: Trial, forms: ReadonlyArray<{ typed: string; said: Trial }>): { cause: Cause; forms: string[]; means: string | null } | null {
  // What the live check would have to save is missing from our list, whether that check runs today or not.
  const no = (t: Trial) => t.verdict === 'refused' || t.verdict === 'no_data' || t.unlisted === true;
  // Only of an answer the game takes itself: a surname it takes may be another man's.
  if (answer.verdict === 'accepted') {
    const out = forms.filter((f) => no(f.said)).map((f) => f.typed);
    return out.length ? { cause: 'spelling', forms: out, means: answer.means } : null;
  }
  // "Not clear" is no refusal: the game asks for the full name.
  if (!no(answer)) return null;
  const cause: Cause = kind === 'one' ? 'other_answer' : kind === 'closed' ? 'not_on_list' : answer.verdict === 'no_data' ? 'no_data' : answer.means || answer.known ? 'missing' : 'unknown_name';
  return { cause, forms: [], means: answer.means };
}

/** Pure: what follows from the checker's word. A spelling counts by itself; an answer needs a page our code has read, for each condition of its question. */
export function verdictOf(r: Pick<Refused, 'forms' | 'needs'>, c: Checked | undefined): { verdict: 'right' | 'wrong' | 'unsure'; forms: string[] } {
  if (!c) return { verdict: 'unsure', forms: r.forms };
  if (c.fits === 'no') return { verdict: 'wrong', forms: r.forms };
  if (r.forms.length) {
    const good = r.forms.filter((f) => c.forms.includes(f));
    if (c.fits === 'unsure') return { verdict: 'unsure', forms: good.length ? good : r.forms };
    return good.length ? { verdict: 'right', forms: good } : { verdict: 'wrong', forms: r.forms };
  }
  return { verdict: c.fits === 'yes' && c.proved && c.page && r.needs !== undefined && c.conditions >= r.needs ? 'right' : 'unsure', forms: [] };
}

const LOADING = 'The names were still loading: it is tried again.';
const UNPROVED = 'The checker finds it right, but our program did not find the proof on its page: a person looks.';
const UNSURE = 'The checker knows these spellings but is not sure of the answer: a person looks.';
const NAMESAKE = 'One of these spellings is also the name of another footballer: a person looks.';
const RUSSIAN = /\p{Script=Cyrillic}/u;
const GREEK = /\p{Script=Greek}/u;
/** Why an answer is not added by itself: a spelling says somebody else's name, or this server cannot tell yet. */
export function heldBack(find: { answer: string; forms: readonly string[] }, means: string | null, people = false): string | null {
  const names = currentFootballerNames();
  const typed = find.forms.length ? find.forms : [find.answer];
  if (!names || typed.some((t) => namesPending(names, t) || (RUSSIAN.test(t) && names.russian?.() === false) || (GREEK.test(t) && !names.greek))) return LOADING;
  if (find.forms.length && !names.spelled) return LOADING;
  // Whose name it is: by what the game calls him, and by his whole name; one word may be two brothers' name.
  const who = [[means ?? find.answer], [find.answer, ...(means ? [means] : [])]];
  const another = (f: string) => who.some((forms) => {
    if (namesSomeoneElseThan(names, f, () => forms, { person: true, respace: true })) return true;
    const listed = names.spelled?.(f) ?? [];
    const surnamed = names.surnamed?.(f) ?? [];
    if (listed.length + surnamed.length === 0) return false;
    const his = identityOf(names, f, forms);
    const notHis = (pids: readonly string[]) => pids.length > 0 && !pids.some((pid) => his.has(pid));
    // A club or a country may be called like some footballer; a man we do not know may not.
    return notHis(listed) || ((people || his.size > 0) && notHis(surnamed));
  });
  return find.forms.some(another) ? NAMESAKE : null;
}

/** Pure: the games in the order they are asked today; one that had its turn since midnight waits for tomorrow. */
export function nextGames(games: readonly string[], last: ReadonlyMap<string, Date>, midnight: Date): string[] {
  return games.filter((g) => (last.get(g)?.getTime() ?? 0) < midnight.getTime()).sort((a, b) => (last.get(a)?.getTime() ?? 0) - (last.get(b)?.getTime() ?? 0));
}

const hourInTbilisi = (now: Date) => (now.getUTCHours() + 4) % 24;
const midnightInTbilisi = (now: Date) => new Date(Date.parse(`${trialToday(now)}T00:00:00+04:00`));
const policy = async <T>(name: 'on' | 'add' | 'add_per_day' | 'recheck' | 'facts', fallback: T): Promise<T> =>
  (await sql<Array<{ value: T }>>`SELECT value FROM harness.policies WHERE key = ${`answer_tester.${name}`}`)[0]?.value ?? fallback;
const say = (db: Db, message: string, level: 'info' | 'warn' = 'info') => db`INSERT INTO harness.events (type, level, message) VALUES ('answer_tester', ${level}, ${message.slice(0, 1000)})`;
const gameOf = (id: string): TrialGame | undefined => TRIAL_GAMES.find((g) => g.id === id);

/** The question that was asked. Null: it is gone, or its day changed places with another one and something else stands there now. */
async function openAsked(game: TrialGame | undefined, id: string, title: string): Promise<TrialQuestion | null> {
  const question = (await game?.open(id)) ?? null;
  return question && question.day !== null && question.title.slice(0, 300) !== title ? null : question;
}

/** A day's question is known by its place and its words: days change places, and another question may stand there by now. */
const askedKey = (q: { id: string; day: string | null; title: string }) => (q.day === null ? q.id : `${q.id} ${q.title.slice(0, 300)}`);
/** The next questions of a game: the coming days first, then any it was not asked lately. `within`: only those of so many days. */
async function pick(game: TrialGame, now: Date, within?: number): Promise<Array<{ asked: Asked; open: TrialQuestion }>> {
  // A day's game begins at 07:00 in Georgia: until then the day that is to come is still to come.
  const tomorrow = game.evening ? trialToday(now) : addDays(releaseDay(now), 1);
  const last = within === undefined ? null : addDays(tomorrow, game.evening ? within : within - 1);
  const titles = (await game.list({ from: tomorrow, limit: LOOKED_AT, any: true })).filter((t) => last === null || (t.day !== null && t.day <= last));
  if (titles.length === 0) return [];
  const known = new Set((await sql<Array<{ id: string; day: string | null; title: string }>>`
    SELECT DISTINCT q ->> 'id' AS id, q ->> 'day' AS day, q ->> 'title' AS title FROM harness.answer_hunts, jsonb_array_elements(questions) q
     WHERE game = ${game.id} AND step <> 'failed' AND created_at > now() - make_interval(days => ${AGAIN_DAYS})`).map(askedKey));
  const out: Array<{ asked: Asked; open: TrialQuestion }> = [];
  let load = 0;
  for (const t of titles) {
    if (load >= LOAD || (t.day !== null && t.day < tomorrow)) continue;
    if (known.has(askedKey(t))) continue;
    const open = await game.open(t.id);
    if (!open?.ask || load + WEIGHT[open.kind] > LOAD) continue;
    load += WEIGHT[open.kind];
    out.push({ asked: { id: open.id, day: open.day, title: open.title.slice(0, 300), kind: open.kind }, open });
  }
  return out;
}

async function start(now: Date): Promise<string | null> {
  if (!(await policy('on', false))) return null;
  const hour = hourInTbilisi(now);
  if (hour < HOURS.from || hour >= HOURS.until) return null;
  const midnight = midnightInTbilisi(now);
  const rows = await sql<Array<{ game: string; last: Date; open: boolean; today: number }>>`
    SELECT game, max(created_at) AS last, bool_or(step IN ('hunt', 'check')) AS open, (count(*) FILTER (WHERE created_at >= ${midnight} AND questions <> '[]'::jsonb))::int AS today FROM harness.answer_hunts GROUP BY game`;
  if (rows.filter((r) => r.open).length >= AT_ONCE) return null;
  const [{ active }] = await sql<Array<{ active: number }>>`SELECT count(*)::int AS active FROM harness.agents WHERE slug IN (${HUNTER}, ${CHECKER}) AND status = 'active'`;
  if (active < 2) return null;
  const last = new Map(rows.map((r) => [r.game, r.last]));
  const theirs = rows.filter((r) => EVERY_ONE.includes(r.game));
  const first = theirs.some((r) => r.open) || theirs.reduce((t, r) => t + r.today, 0) >= EVERY_ONE_HUNTS ? [] : EVERY_ONE.filter((id) => gameOf(id));
  const others = nextGames(TRIAL_GAMES.map((g) => g.id).filter((id) => first.length > 0 || !EVERY_ONE.includes(id)), last, midnight);
  for (const { id, more } of [...first.map((g) => ({ id: g, more: true })), ...others.map((g) => ({ id: g, more: false }))]) {
    const game = gameOf(id)!;
    const questions = await pick(game, now, more ? EVERY_ONE_DAYS : undefined).catch((err: unknown) => { logger.warn({ err, game: id }, 'Answer Tester: the questions of this game could not be read'); return null; });
    // Tried again at the next round, or all tried; the next game has its turn now.
    if (!questions || (more && questions.length === 0)) continue;
    const counted = more ? [...EVERY_ONE] : [id];
    const most = more ? EVERY_ONE_HUNTS : 1;
    const number = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_hunt'))`;
      // Another server may have been first.
      const [busy] = await tx<Array<{ yes: boolean }>>`
        SELECT (count(*) FILTER (WHERE step IN ('hunt', 'check')) >= ${AT_ONCE} OR coalesce(bool_or(game = ANY(${counted}::text[]) AND step IN ('hunt', 'check')), false)
                OR count(*) FILTER (WHERE game = ANY(${counted}::text[]) AND created_at >= ${midnight} AND (${!more} OR questions <> '[]'::jsonb)) >= ${most}) AS yes
          FROM harness.answer_hunts WHERE step IN ('hunt', 'check') OR (game = ANY(${counted}::text[]) AND created_at >= ${midnight})`;
      if (busy!.yes) return null;
      // Nothing it was not asked lately: that is its turn for today, on every server.
      if (questions.length === 0) return void (await tx`INSERT INTO harness.answer_hunts (game, step, questions, result, finished_at) VALUES (${id}, 'done', '[]', ${tx.json({ answers: 0, accepted: 0, refused: 0, right: 0, added: 0 })}, now())`);
      const [hunt] = await tx<Array<{ id: string; number: number }>>`INSERT INTO harness.answer_hunts (game, questions) VALUES (${id}, ${tx.json(questions.map((q) => q.asked) as never)}) RETURNING id, number`;
      await order(tx, HUNTER, { hunt: hunt!.id, step: 'hunt', ...named(game), about: game.about, today: trialToday(now), questions: questions.map((q, i) => ({ n: i + 1, kind: q.open.kind, ask: q.open.ask })) });
      return hunt!.number;
    });
    if (number === undefined) continue;
    return number === null ? null : `Answer Tester hunt ${number as number}: ${game.name}`;
  }
  return null;
}

const order = (tx: Db, agent: string, input: Rec) => tx`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES ('answer_hunt', ${agent}, 6, 2, ${tx.json(input as never)})`;
type Rec = Record<string, unknown>;

/** Hundreds of texts, some slow to read: between them the games on this server get two thirds of its time. */
function pace(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    const worked = performance.now() - since;
    if (worked < 10) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, 2 * worked)));
    since = performance.now();
  };
}

/** Tries every answer of the hunter in the game. Null: this server cannot say yet (the names are loading). */
async function tryAll(hunt: Hunt, found: readonly Found[]): Promise<{ tried: number; taken: number; refused: Refused[] } | null> {
  const game = gameOf(hunt.game);
  if (!game) throw new Error(`No game ${hunt.game}`);
  const refused: Refused[] = [];
  const breathe = pace();
  let tried = 0;
  let taken = 0;
  for (const [i, asked] of hunt.questions.entries()) {
    const mine = found.filter((f) => f.n === i + 1);
    const question = mine.length ? await openAsked(game, asked.id, asked.title) : null;
    if (!question) continue;
    const seen = new Set<string>();
    for (const f of mine) {
      const key = f.answer.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const said = await tryOn(game, question, f.answer);
      await breathe();
      const forms = [];
      for (const typed of new Set(f.forms.map((x) => x.trim()).filter((x) => x && x !== f.answer))) {
        forms.push({ typed, said: await tryOn(game, question, typed) });
        await breathe();
      }
      if ([said, ...forms.map((x) => x.said)].some((t) => t.verdict === 'not_ready')) return null;
      tried += 1;
      const why = causeOf(asked.kind, said, forms);
      if (!why || why.cause === 'spelling') taken += 1;
      if (why) refused.push({ n: refused.length + 1, question: i, answer: f.answer, page: f.page, ...why });
    }
  }
  return { tried, taken, refused };
}

const fail = async (hunt: Pick<Hunt, 'id' | 'number'>, error: string) => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  const closed = await tx`UPDATE harness.answer_hunts SET step = 'failed', error = ${error.slice(0, 500)}, finished_at = now() WHERE id = ${hunt.id} AND step IN ('hunt', 'check')`;
  if (closed.count === 0) return;
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the hunt was given up', lease_owner = NULL, lease_token = NULL, lease_until = NULL
    WHERE kind = 'answer_hunt' AND input ->> 'hunt' = ${hunt.id} AND status IN ('queued', 'running')`;
  await say(tx, `Answer Tester hunt ${hunt.number} came to nothing: ${error}`, 'warn');
});

/** The hunter has answered: what the game refuses goes to the checker, or the hunt is done. False: not now, the names are loading. */
async function afterHunt(hunt: Hunt, now: Date): Promise<boolean> {
  const found = foundSchema.safeParse(hunt.answers);
  if (!found.success) { await fail(hunt, 'the answers could not be read'); return true; }
  const all = await tryAll(hunt, found.data);
  if (!all) return false;
  const game = gameOf(hunt.game)!;
  const asks = new Map<number, Pick<TrialQuestion, 'ask' | 'conditions'>>();
  for (const i of new Set(all.refused.map((r) => r.question))) {
    // Never the title in its place: it may be the answer.
    const open = await openAsked(game, hunt.questions[i]!.id, hunt.questions[i]!.title);
    if (open?.ask) asks.set(i, open);
  }
  const known = new Set((await sql<Array<{ key: string }>>`SELECT question_id || ' ' || lower(answer) AS key FROM harness.answer_finds WHERE game = ${hunt.game} AND question_id = ANY(${hunt.questions.map((q) => q.id)}::text[])`).map((r) => r.key));
  const refused = all.refused.filter((r) => asks.has(r.question) && !known.has(`${hunt.questions[r.question]!.id} ${r.answer.toLowerCase()}`)).slice(0, MOST_CHECKED).map((r, i) => ({ ...r, n: i + 1, needs: asks.get(r.question)!.conditions?.length ?? 1 }));
  const result = { answers: all.tried, accepted: all.taken, refused: all.refused.length, right: 0, added: 0 };
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const moved = await tx`
      UPDATE harness.answer_hunts SET step = ${refused.length ? 'check' : 'done'}, refused = ${tx.json(refused as never)}, result = ${tx.json(result)}, finished_at = CASE WHEN ${refused.length === 0} THEN now() END
       WHERE id = ${hunt.id} AND step = 'hunt'`;
    if (moved.count === 0) return;
    if (refused.length === 0) return void (await say(tx, `Answer Tester, ${game.name}: ${all.tried} answers tried, ${all.refused.length ? 'nothing new was refused' : 'the game takes them all'}`));
    const used = new Set(refused.map((r) => r.question));
    // The checker is not told that the game refused them, nor whose words they are.
    await order(tx, CHECKER, {
      hunt: hunt.id, step: 'check', ...named(game), about: game.about, today: trialToday(now),
      questions: [...asks].filter(([i]) => used.has(i)).map(([i, open]) => ({ n: i + 1, ask: open.ask, ...(open.conditions ? { conditions: open.conditions } : {}) })), claims: refused.map((r) => ({ n: r.n, question: r.question + 1, answer: r.answer, forms: r.forms })),
    });
  });
  return true;
}

interface Findable { id: string; game: string; question_id: string; question: string; answer: string; forms: string[]; source: string | null; state: FindState }
const FULL = 'The most a day was reached: it is added tomorrow.';
/** Nothing is written into the pack of a show by itself. */
const BY_HAND = 'For the Monday show: what is found for it is loaded by hand, until 17:00 on its day.';
const nowhere = (game: string) => (game === 'sky-shot' ? 'Not added: the day has begun, or Sky Shot holds a verdict on it already. That one is changed on the Sky Shot page.' : 'Not added: this game keeps no list for it, it is there already, or the day has begun.');

/** Takes an added answer out of its game, and records it, in one transaction; also when somebody has taken it out already. False: it is still in, and still recorded as in. */
async function takeOut(id: string, change: Change, to: FindState, by: string, note: string): Promise<boolean> {
  const out = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await addsLock(tx);
    const moved = await tx`UPDATE harness.answer_finds SET state = ${to}, state_by = ${by}, state_at = now(), note = ${note} WHERE id = ${id} AND state = 'added'`;
    if (moved.count === 0 || (await answerAdds.write(tx, change, 'remove')) === null) throw new NotOut();
    return true;
  }).catch((err: unknown) => { if (err instanceof NotOut) return false; throw err; });
  answerAdds.forget();
  return out;
}
class NotOut extends Error {}
/** One at a time on every server, and never while two days change places (harness.wishes.days.ts). */
const addsLock = async (tx: Db) => { await tx`SET LOCAL lock_timeout = '5s'`; await tx`SELECT pg_advisory_xact_lock(hashtext('harness_answer_adds'))`; };

/**
 * Writes a right answer into its game and tries it there. The answer and our record of it are one transaction, so
 * whatever is in a game can be taken out in HQ. `perDay`: only while fewer than that were added today.
 */
async function put(find: Findable, means: string | null, by: string, model: string, perDay?: number): Promise<{ added: boolean; note: string }> {
  if (find.game === 'monday-show') return { added: false, note: BY_HAND };
  let change: Change | string;
  try {
    const question = await openAsked(gameOf(find.game), find.question_id, find.question);
    // A spelling belongs to an answer the game takes itself: after a correction of the question that may be somebody else.
    const said = question && find.forms.length > 0 ? await tryOn(gameOf(find.game)!, question, find.answer) : null;
    if (!question || (perDay !== undefined && question.title.slice(0, 300) !== find.question.slice(0, 300)) || (said && (said.verdict !== 'accepted' || said.means !== means))) return { added: false, note: 'This question is not in the game any more, or was changed since.' };
    const plan = await answerAdds.plan({ game: find.game, questionId: find.question_id, answer: find.answer, forms: find.forms, means, source: find.source, model });
    if (!plan) return { added: false, note: nowhere(find.game) };
    change = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await addsLock(tx);
      if (perDay !== undefined) {
        // Somebody may have switched it off since this round began.
        const [adding] = await tx<Array<{ on: boolean }>>`SELECT value = 'true'::jsonb AS on FROM harness.policies WHERE key = 'answer_tester.add'`;
        if (!adding?.on) return 'Adding was switched off before its turn came.';
        if ((await addedSince(tx, midnightInTbilisi(new Date()))) >= perDay) return FULL;
      }
      const [mine] = await tx`SELECT 1 FROM harness.answer_finds WHERE id = ${find.id} AND state = ${find.state}
        AND (${perDay === undefined} OR (CASE WHEN EXISTS (SELECT 1 FROM harness.policies WHERE key = 'answer_tester.recheck' AND value = 'true'::jsonb)
          THEN recheck->>'result' = 'spelling' AND state_by IS NULL AND forms = ${find.forms}::text[] AND answer = ${find.answer} AND question_id = ${find.question_id}
          ELSE recheck IS NULL END)) FOR UPDATE`;
      if (!mine) return 'Somebody decided it meanwhile.';
      const added = await answerAdds.write(tx, plan, 'add');
      if (!added) return nowhere(find.game);
      const done: Change = { ...plan, added };
      await tx`UPDATE harness.answer_finds SET state = 'added', verdict = 'right', change = ${tx.json(done as never)}, state_by = ${by}, state_at = now(), note = '' WHERE id = ${find.id}`;
      return done;
    }) as Change | string;
  } catch (err) {
    logger.warn({ err, find: find.id, game: find.game }, 'Answer Tester: an answer was not added');
    return { added: false, note: err instanceof z.ZodError ? 'The question would break its own rules with it.' : 'It could not be added now.' };
  }
  if (typeof change === 'string') return { added: false, note: change };
  // From here on it is in the game, whatever goes wrong.
  let note: string;
  try {
    answerAdds.forget();
    if (!(await stillRefused(find, change))) return { added: true, note: '' };
    const out = 'The game still refuses it after it was added, so it was taken out again.';
    if (await takeOut(find.id, change, find.state, by, out)) return { added: false, note: out };
    note = 'It was added, but the game still refuses it, and it could not be taken out by itself.';
  } catch (err) {
    logger.warn({ err, find: find.id, game: find.game }, 'Answer Tester: an added answer could not be tried');
    note = 'It was added, but it could not be tried in the game afterwards.';
  }
  await sql`UPDATE harness.answer_finds SET note = ${note} WHERE id = ${find.id} AND state = 'added'`;
  return { added: true, note };
}

async function stillRefused(find: Findable, change: Change): Promise<boolean> {
  const game = gameOf(find.game)!;
  const question = await openAsked(game, find.question_id, find.question);
  if (!question) return true;
  // Played for Both keeps the footballer's id, not the text. The answer itself too: without it the question was changed meanwhile.
  for (const text of find.game === 'shared-player' ? [find.answer] : [find.answer, ...change.added]) if ((await tryOn(game, question, text)).verdict !== 'accepted') return true;
  return false;
}

async function putByItself(find: Findable, means: string | null, model: string): Promise<boolean> {
  if (find.forms.length === 0) return false;
  const held = heldBack(find, means, gameOf(find.game)?.people);
  const done = held ? { added: false, note: held } : await put(find, means, 'Answer Tester', model, Number(await policy('add_per_day', 60)));
  if (!done.added) await sql`UPDATE harness.answer_finds SET note = ${done.note} WHERE id = ${find.id} AND state = 'waiting'`;
  return done.added;
}

/** What did not fit into an earlier day, or came while the names were loading, goes in now, the oldest first. */
async function addLeftOver(): Promise<void> {
  if (!(await policy('add', false))) return;
  const independent = await policy('recheck', false);
  if (independent && !(await policy('on', false))) return;
  const left = await sql<Array<Findable & { checked_by: string | null }>>`
    SELECT f.id, f.game, f.question_id, f.question, f.answer, f.forms, f.source, f.state, coalesce(f.recheck->>'model', h.checked_by) AS checked_by FROM harness.answer_finds f LEFT JOIN harness.answer_hunts h ON h.id = f.hunt_id
     WHERE f.state = 'waiting' AND f.cause = 'spelling' AND (CASE WHEN ${independent} THEN f.recheck->>'result' = 'spelling' AND f.state_by IS NULL ELSE f.recheck IS NULL END)
       AND ((${independent} AND f.note = 'Both readers agree. Waiting for the spelling check.') OR f.note = ${FULL} OR (f.note = ${LOADING} AND f.created_at > now() - interval '14 days')) ORDER BY f.note = ${LOADING}, f.created_at, f.id LIMIT 100`;
  if (left.length === 0 || (await addedSince(sql, midnightInTbilisi(new Date()))) >= Number(await policy('add_per_day', 60))) return;
  for (const { checked_by, ...find } of left) {
    try {
      const question = await openAsked(gameOf(find.game), find.question_id, find.question);
      if (!question) { await sql`UPDATE harness.answer_finds SET note = 'This question is not in the game any more.' WHERE id = ${find.id} AND state = 'waiting'`; continue; }
      await putByItself(find, find.forms.length ? (await question.judge(find.answer)).means : null, checked_by ?? '');
    } catch (err) {
      // One that cannot be read must not keep the others waiting.
      logger.warn({ err, find: find.id }, 'Answer Tester: an answer left over could not be added');
    }
  }
}

/** New answers a day that go into Longshot without a person. */
const MOST_FACTS = 40;
/** How rare a new answer is when nobody has said: in the middle, as for one the live check takes. */
const NEW_TIER = 2;
/** What failed for now is tried again after so long, and so many times. */
const LATER_HOURS = 1;
const TRIES = 5;
interface Fact extends Findable { cause: string; checked_by: string; model: string; judged: string; batch: string; failed: number }
/**
 * A new answer of a coming Longshot goes into the list without a person when one maker found it and read it on a page where
 * our code found the sentence, and the other maker calls it right too, in a batch where it said no to the answer that is
 * wrong for ever. It goes in under its one name, in every language; other spellings go the way of spellings. HQ takes it
 * out again like every other (owner, 2 January 2027; Longshot only).
 */
async function addFacts(now: Date): Promise<void> {
  for (const key of ['on', 'add', 'recheck', 'facts'] as const) if (!(await policy(key, false))) return;
  const rows = await sql<Fact[]>`
    SELECT f.id, f.game, f.question_id, f.question, f.answer, f.forms, f.source, f.state, f.cause, h.checked_by, f.recheck->>'model' AS model, f.recheck->>'snapshot' AS judged,
           f.recheck->>'batch' AS batch, coalesce((f.recheck->>'failed')::int, 0) AS failed
      FROM harness.answer_finds f JOIN harness.answer_hunts h ON h.id = f.hunt_id
     WHERE f.game = 'sky-shot' AND f.state = 'waiting' AND f.state_by IS NULL AND f.cause <> 'spelling' AND f.verdict = 'right' AND f.proved AND f.source IS NOT NULL AND f.quote IS NOT NULL
       AND h.checked_by LIKE 'claude-%' AND f.recheck->>'result' = 'proof' AND f.recheck->>'model' LIKE 'gpt-%' AND f.recheck->'planted' = 'true'::jsonb
       AND f.day > ${releaseDay(now)}::date AND f.note NOT LIKE 'Not added:%' AND coalesce((f.recheck->>'again')::timestamptz, ${now}) <= ${now}
     ORDER BY f.day, f.created_at, f.id LIMIT ${MOST_FACTS}`;
  for (const fact of rows) {
    const out = await putFact(fact).catch((err: unknown) => {
      logger.warn({ err, find: fact.id }, 'Answer Tester: a new answer could not be added');
      // What the question's own rules refuse stays refused; a busy database does not.
      return err instanceof AppError || err instanceof z.ZodError ? { no: 'the day has begun, or the question would break its own rules with it' } : { later: 'It could not be added now.' };
    });
    if (out === null) continue;
    if ('stop' in out) return;
    const last = 'later' in out && fact.failed + 1 >= TRIES;
    const note = 'no' in out ? `Not added: ${out.no}.` : last ? `Not added: it was tried ${TRIES} times. ${out.later}` : out.later;
    await sql`
      UPDATE harness.answer_finds SET note = ${note}, recheck = recheck || jsonb_build_object('failed', ${fact.failed + 1}::int, 'again', ${new Date(now.getTime() + LATER_HOURS * 3_600_000).toISOString()}::text)
       WHERE id = ${fact.id} AND state = 'waiting' AND state_by IS NULL`;
  }
}

/** Null: it is in, or somebody decided it. `no`: never again. `later`: not now. `stop`: switched off, or the day's most is reached. */
async function putFact(fact: Fact): Promise<{ no: string } | { later: string } | { stop: true } | null> {
  const [, day, kick] = /^(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(fact.question_id) ?? [];
  const prompt = day ? (await skyShotContent.get()).get(day)?.prompts[Number(kick)] : undefined;
  // What was judged: the same find, and the whole question with its rule.
  const same = (q: Parameters<typeof askOf>[0]) => snapshot(fact, askOf(q)) === fact.judged;
  if (!prompt || !same(prompt)) return { no: 'the question is not the one that was judged any more' };
  // Written before anything is locked.
  const names = await skyShotHq.names(prompt, fact.answer);
  if (!names) return { later: 'Its name could not be written in every language.' };
  const out = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await addsLock(tx);
    const [on] = await tx<Array<{ all: boolean }>>`SELECT count(*) = 4 AS all FROM harness.policies WHERE key = ANY(${['on', 'add', 'recheck', 'facts'].map((k) => `answer_tester.${k}`)}::text[]) AND value = 'true'::jsonb`;
    if (!on!.all || (await addedSince(tx, midnightInTbilisi(new Date()), true)) >= MOST_FACTS) return { stop: true as const };
    const [mine] = await tx`
      SELECT 1 FROM harness.answer_finds WHERE id = ${fact.id} AND state = 'waiting' AND state_by IS NULL AND answer = ${fact.answer} AND question_id = ${fact.question_id}
         AND recheck->>'result' = 'proof' AND recheck->>'batch' = ${fact.batch} FOR UPDATE`;
    if (!mine) return null;
    const check = `Two makers agree, and our program found the sentence on the page: ${fact.source}`;
    const put = await skyShotHq.addProved(tx as never, { day: day!, kick: Number(kick) }, { name: fact.answer, names, tier: NEW_TIER, source: fact.source!, check }, same);
    if (typeof put === 'string') return { no: put };
    const change: Change = { table: 'sky_shot_questions', key: put.questionId, at: put.answerId, added: [fact.answer] };
    await tx`UPDATE harness.answer_finds SET state = 'added', change = ${tx.json(change as never)}, state_by = 'Answer Tester', state_at = now(), note = '' WHERE id = ${fact.id}`;
    return null;
  }) as { no: string } | { stop: true } | null;
  answerAdds.forget();
  return out;
}

/** The checker has answered: every refused answer gets its verdict, and the right ones go in. */
async function afterCheck(hunt: Hunt): Promise<void> {
  const checked = checkedSchema.safeParse(hunt.checked);
  if (!checked.success) return void (await fail(hunt, 'the check could not be read'));
  const by = new Map(checked.data.map((c) => [c.n, c]));
  const rows = (hunt.refused ?? []).map((r) => {
    const c = by.get(r.n);
    const { verdict, forms } = verdictOf(r, c);
    const q = hunt.questions[r.question]!;
    const doubt = verdict !== 'unsure' ? '' : c?.fits === 'yes' ? UNPROVED : c && r.forms.some((f) => c.forms.includes(f)) ? UNSURE : '';
    return { question_id: q.id, question: q.title, day: q.day, answer: r.answer, forms, cause: r.cause, verdict, proved: c?.proved ?? false, source: c?.page ?? r.page, quote: c?.quote ?? null, why: c?.why ?? '', state: verdict === 'right' ? 'waiting' : doubt ? 'held' : 'closed', note: doubt, means: r.means };
  });
  type Saved = Findable & { verdict: string; cause: Cause };
  const saved = (await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const right = rows.filter((r) => r.verdict === 'right').length;
    const moved = await tx`UPDATE harness.answer_hunts SET step = 'done', finished_at = now(), result = result || ${tx.json({ right })} WHERE id = ${hunt.id} AND step = 'check'`;
    if (moved.count === 0) return [];
    return tx<Saved[]>`
      INSERT INTO harness.answer_finds (hunt_id, game, question_id, question, day, answer, forms, cause, verdict, proved, source, quote, why, state, note)
      SELECT ${hunt.id}, ${hunt.game}, r.question_id, r.question, r.day, r.answer, ARRAY(SELECT jsonb_array_elements_text(r.forms)), r.cause, r.verdict, r.proved, r.source, r.quote, r.why, r.state, r.note
        FROM jsonb_to_recordset(${tx.json(rows as never)}) AS r(question_id text, question text, day date, answer text, forms jsonb, cause text, verdict text, proved boolean, source text, quote text, why text, state text, note text)
      ON CONFLICT (game, question_id, answer) DO NOTHING RETURNING id, game, question_id, question, answer, forms, source, state, verdict, cause`;
  })) as Saved[];
  if (saved.length === 0) return;
  let added = 0;
  const right = saved.filter((r) => r.verdict === 'right');
  if (await policy('add', false) && !(await policy('recheck', false))) {
    for (const find of right) {
      // A new answer is a fact, and one to a question with one answer or a full list says our question may be wrong: a person adds it.
      if (find.cause !== 'spelling') continue;
      const means = rows.find((r) => r.question_id === find.question_id && r.answer === find.answer)?.means ?? null;
      try {
        if (await putByItself(find, means, hunt.checked_by ?? '')) added += 1;
      } catch (err) {
        logger.warn({ err, find: find.id }, 'Answer Tester: a spelling could not be added');
      }
    }
  }
  await sql`UPDATE harness.answer_hunts SET result = result || ${sql.json({ added })} WHERE id = ${hunt.id}`;
  await say(sql, `Answer Tester, ${gameOf(hunt.game)?.name ?? hunt.game}: the game refused ${rows.length} answers it was given, ${right.length} of them are right, ${added} added`);
}

/** What it added by itself since then: new answers, or spellings. Each has a limit of its own. */
const addedSince = async (db: Db, since: Date, facts = false): Promise<number> => (await db<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.answer_finds WHERE state = 'added' AND state_by = 'Answer Tester' AND state_at >= ${since} AND (cause <> 'spelling') = ${facts}`)[0]!.n;

interface AgentRow { slug: string; name: string; model: string; status: string; others: number; account: string; five_hour: number | null; week: number | null; working_on: string | null; since: Date | null; queued: number; runs_today: number; failed_today: number; last_at: Date | null }
/** The two agents as they are now: which account each works on (its last one while it rests), and its runs since midnight. */
const agentsNow = (midnight: Date) => sql<AgentRow[]>`
  SELECT a.slug, a.name, a.model, a.status, cardinality(a.fallback_accounts) AS others, c.label AS account,
         CASE WHEN (c.windows #>> '{five_hour,resets_at}')::timestamptz > now() THEN (c.windows #>> '{five_hour,utilization}')::float END AS five_hour,
         CASE WHEN (c.windows #>> '{seven_day,resets_at}')::timestamptz > now() THEN (c.windows #>> '{seven_day,utilization}')::float END AS week,
         live.game AS working_on, live.started_at AS since,
         (SELECT count(*)::int FROM harness.jobs j WHERE j.agent_slug = a.slug AND j.status = 'queued') AS queued,
         day.runs AS runs_today, day.failed AS failed_today, last.started_at AS last_at
    FROM harness.agents a
    LEFT JOIN LATERAL (SELECT account_id, started_at FROM harness.runs r WHERE r.agent_slug = a.slug ORDER BY r.started_at DESC LIMIT 1) last ON true
    -- A run older than 15 minutes is a leftover, as on the Agents page.
    LEFT JOIN LATERAL (SELECT r.account_id, r.started_at, j.input ->> 'name' AS game FROM harness.runs r JOIN harness.jobs j ON j.id = r.job_id
                        WHERE r.agent_slug = a.slug AND r.status = 'running' AND r.started_at > now() - interval '15 minutes' ORDER BY r.started_at DESC LIMIT 1) live ON true
    LEFT JOIN LATERAL (SELECT count(*)::int AS runs, (count(*) FILTER (WHERE r.status IN ('failed', 'timeout')))::int AS failed FROM harness.runs r WHERE r.agent_slug = a.slug AND r.started_at >= ${midnight}) day ON true
    LEFT JOIN harness.accounts c ON c.id = coalesce(live.account_id, last.account_id, a.primary_account)
   WHERE a.slug IN (${HUNTER}, ${CHECKER}) ORDER BY a.slug`;

interface FindRow { id: string; game: string; question: string; day: string | null; answer: string; forms: string[]; cause: Cause; verdict: string; proved: boolean; source: string | null; quote: string | null; why: string; state: FindState; note: string; state_by: string | null; state_at: Date }
export const findParamSchema = z.object({ id: z.string().uuid() });
export const decideFindBodySchema = z.object({ action: z.enum(['add', 'hold', 'undo']) }).strict();
export const findsQuerySchema = z.object({ state: z.enum(['waiting', 'added', 'held', 'undone', 'closed']), game: z.string().regex(/^[a-z0-9_-]{2,40}$/).optional(), limit: z.coerce.number().int().min(1).max(5000).default(30) });
export type FindsQuery = z.infer<typeof findsQuerySchema>;
export type DecideFind = z.infer<typeof decideFindBodySchema>;

export const answerTester = {
  /** Moves the open hunts on, then starts the next game's. */
  async runDue(now: Date = new Date()): Promise<string | null> {
    const open = await sql<Array<Hunt & { late: boolean; working: boolean }>>`
      SELECT h.id, h.number, h.game, h.step, h.questions, h.answers, h.refused, h.checked, h.answered_by, h.checked_by, h.created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS late,
             EXISTS (SELECT 1 FROM harness.jobs j WHERE j.kind = 'answer_hunt' AND j.input ->> 'hunt' = h.id::text AND j.input ->> 'step' = h.step AND j.status IN ('queued', 'running')) AS working
        FROM harness.answer_hunts h WHERE h.step IN ('hunt', 'check') ORDER BY h.created_at`;
    for (const hunt of open) {
      try {
        if ((hunt.step === 'hunt' && hunt.answers) || (hunt.step === 'check' && hunt.checked)) {
          // One server at a time: another one's clock may be close to this one's.
          const mine = await sql`UPDATE harness.answer_hunts SET held_until = now() + interval '20 minutes' WHERE id = ${hunt.id} AND step = ${hunt.step} AND (held_until IS NULL OR held_until < now())`;
          if (mine.count === 0) continue;
          const ready = hunt.step === 'check' ? (await afterCheck(hunt), true) : await afterHunt(hunt, now);
          if (!ready && hunt.late) await fail(hunt, 'the names did not load');
          await sql`UPDATE harness.answer_hunts SET held_until = NULL WHERE id = ${hunt.id}`;
        }
        else if (hunt.late) await fail(hunt, 'no agent answered in time');
        else if (!hunt.working) await fail(hunt, 'the agent could not finish');
      } catch (err) {
        logger.warn({ err, hunt: hunt.number }, 'Answer Tester: a hunt could not be moved on');
        if (hunt.late) await fail(hunt, 'the server could not finish it');
      }
    }
    if (hourInTbilisi(now) < HOURS.until && await policy('recheck', false)) {
      await recheckFinds().catch((err: unknown) => logger.warn({ err }, 'Answer Tester: independent check could not finish'));
    }
    await addLeftOver().catch((err: unknown) => logger.warn({ err }, 'Answer Tester: what was left over could not be added'));
    await addFacts(now).catch((err: unknown) => logger.warn({ err }, 'Answer Tester: new answers could not be added'));
    await sql`DELETE FROM harness.answer_hunts WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`;
    return start(now);
  },

  /** Candidates for verification only. No facts go straight to a game. */
  async factsForProof() {
    if (!(await policy('recheck', false)) || !(await policy('on', false))) return [];
    return sql`SELECT id, game, question_id, question, day, answer, source, quote, cause
      FROM harness.answer_finds WHERE state = 'waiting' AND state_by IS NULL AND proved AND cause <> 'spelling'
        AND recheck->>'result' = 'proof' ORDER BY created_at, id LIMIT 1000`;
  },

  /** What HQ shows: what it does now, and the last two weeks per game. */
  async overview(now: Date = new Date()) {
    const midnight = midnightInTbilisi(now);
    const [on, adds, perDay] = [await policy('on', false), await policy('add', false), await policy('add_per_day', 60)];
    const hunts = await sql<Array<{ id: string; number: number; game: string; step: string; questions: number; result: Rec | null; error: string | null; created_at: Date }>>`
      SELECT id, number, game, step, jsonb_array_length(questions) AS questions, result, error, created_at FROM harness.answer_hunts WHERE created_at > now() - interval '14 days' ORDER BY created_at DESC LIMIT 300`;
    const counts = await sql<Array<{ state: FindState; n: number }>>`SELECT state, count(*)::int AS n FROM harness.answer_finds GROUP BY state`;
    const agents = await agentsNow(midnight);
    const [settings] = await sql<Array<{ paused: boolean }>>`SELECT paused FROM harness.settings WHERE id`;
    const today = hunts.filter((h) => h.created_at >= midnight);
    const total = (k: string) => today.reduce((t, h) => t + Number(h.result?.[k] ?? 0), 0);
    return {
      at: now.toISOString(), paused: settings?.paused ?? false, hours: HOURS, atOnce: AT_ONCE,
      agents: agents.map((a) => ({
        slug: a.slug, name: a.name, model: a.model, active: a.status === 'active', account: a.account, others: a.others, fiveHour: a.five_hour, week: a.week,
        workingOn: a.working_on, since: a.since?.toISOString() ?? null, queued: a.queued, runsToday: a.runs_today, failedToday: a.failed_today, lastAt: a.last_at?.toISOString() ?? null,
      })),
      today: { games: new Set(today.map((h) => h.game)).size, failed: today.filter((h) => h.step === 'failed').length, answers: total('answers'), accepted: total('accepted'), right: total('right'), added: await addedSince(sql, midnight) + await addedSince(sql, midnight, true) },
      on, adds, perDay, games: TRIAL_GAMES.map((g) => ({ id: g.id, name: g.name, adds: ADDS[g.id] ?? [] })),
      hunts: hunts.map(({ created_at, ...h }) => ({ ...h, at: created_at.toISOString() })),
      counts: Object.fromEntries(counts.map((c) => [c.state, c.n])),
    };
  },

  /** What it found, one state at a time, the newest first. */
  async finds({ state, game, limit }: FindsQuery) {
    const where = sql`state = ${state} ${game ? sql`AND game = ${game}` : sql``}`;
    const rows = await sql<FindRow[]>`
      SELECT id, game, question, day::text AS day, answer, forms, cause, verdict, proved, source, quote, why, state, note, state_by, state_at
        FROM harness.answer_finds WHERE ${where} ORDER BY state_at DESC, id LIMIT ${limit}`;
    const [{ total }] = await sql<Array<{ total: number }>>`SELECT count(*)::int AS total FROM harness.answer_finds WHERE ${where}`;
    return { total, finds: rows.map(({ state_at, state_by, ...f }) => ({ ...f, at: state_at.toISOString(), by: state_by })) };
  },

  /** A person adds an answer that waits, keeps it out, or takes out one that was added. */
  async decide(id: string, { action }: DecideFind, userId: string | null | undefined): Promise<{ id: string; state: FindState; note: string }> {
    const me = await hqService.actingMember(userId);
    if (me.kind !== 'human' || me.status !== 'active') throw new AuthorizationError('Only active team members can decide this.');
    const [find] = await sql<Array<Findable & { verdict: string; change: Change | null }>>`
      SELECT id, game, question_id, question, answer, forms, source, state, verdict, change FROM harness.answer_finds WHERE id = ${id}`;
    if (!find) throw new NotFoundError('Answer not found');
    if (action === 'add') {
      if (find.state === 'closed' || find.state === 'added') throw new ConflictError(find.state === 'added' ? 'The game has it already.' : 'It was not found right, so it cannot be added.');
      const question = await openAsked(gameOf(find.game), find.question_id, find.question);
      if (!question) throw new ConflictError('This question is not in the game any more.');
      const means = find.forms.length ? (await question.judge(find.answer)).means : null;
      const { added, note } = await put(find, means, me.name, 'approved in HQ');
      if (!added) throw new ConflictError(note);
      return { id, state: 'added', note };
    }
    if (action === 'undo') {
      if (find.state !== 'added' || !find.change) throw new ConflictError('It is not in the game.');
      if (!(await takeOut(id, find.change, 'undone', me.name, ''))) throw new ConflictError('It could not be taken out: the day has begun, or a person changed the question since.');
      return { id, state: 'undone', note: '' };
    }
    const held = await sql`UPDATE harness.answer_finds SET state = 'held', state_by = ${me.name}, state_at = now() WHERE id = ${id} AND state = 'waiting'`;
    if (held.count === 0) throw new ConflictError('It does not wait for a decision.');
    return { id, state: 'held', note: '' };
  },
};
