import { config } from '../../core/config.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { contentHash, kickOffPoolId, kickOffStatPoolId, ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { TIMES, canFollow, closeRepair, closedQuestion, copyTouched, copyVersion, decideRepair, dropRepairs, isMoved, noteLeft, oldLanguages, openRepairs, ownCopies, proposedRepairs, readsAs, renewCopies, settleRepairs, startRepairs, waitingCopies, WENT_OFF, whyOff, type OffWith } from './harness.question-repairs.js';
import { gptSample, oneMakerQuestions } from './harness.gpt-sample.js';
import { holdMarks } from './harness.marks.js';
import { CHECKERS, ENOUGH_TO_JUDGE, decide, judgeWithEvidence, optionOrder, pairTrouble, reasonOf, scoreOf, scoresBefore, shown, standsIn, trouble, warnThin, type Answer, type Asked, type Judged, type Outcome } from './harness.content-care.js';
import { bankClaims } from './harness.player-complaints.js';

// The Question Checker: the question bank, a few hundred questions every night, the whole of it again and again.
// The same two agents and the same rules as Kick Off's daily check (harness.content-care.ts): both answer without
// seeing our answer, code compares. Both object at once → the question goes off everywhere it is played; one objects →
// it stays on and is asked again; both agree → it rests until everything else had its turn.
// What went off is repaired by an agent and asked again as repaired (harness.question-repairs.ts).
// Every round also carries questions known to be wrong (harness.question_check_tests): when the checkers stop noticing
// those, the check switches itself off. Questions with a picture are left out: the agents see only text.

type Db = typeof sql;
type Text = Record<string, string>;
const GAME = 'bank';
const PER_ROUND = 18;
const TESTS_PER_ROUND = 2;
/** The night, in Tbilisi hours: the agents have other work by day, and the database is busiest in the evening. */
const NIGHT = { from: 23, hours: 12 };
/** Rounds in a row with one objection after which a question waits for a person instead of being asked first again. */
const DOUBTS = 3;
const DOUBTED_PER_ROUND = 4;
const REPORTED_PER_ROUND = 5;
/** `asked_at` of a question players reported (harness.player-reports.ts): it goes before all others, until a round with it comes to nothing. */
export const REPORTED = new Date(0);
/** The most one night takes off; what is over is asked again. */
export const BANK_OFF_PER_NIGHT = 20;
const GIVE_UP_HOURS = 6;
/** For how long the questions of a round that came to nothing stand last in their turn. */
const TRIED_DAYS = 7;
/** How often one round looks further when it meets only questions it cannot ask (a load of picture questions). */
const PAGES = 6;
const KEEP_DAYS = 120;
/** Days a question whose repair failed waits for a person before the rule leaves it out. */
export const LEAVE_OUT_DAYS = 2;
export const LEFT_BY_RULE = 'rule:repair-failed';
/** Of `w` (watch), `q` and `qp`: off by the checkers, its last repair failed LEAVE_OUT_DAYS ago, and nobody touched it since it went off. */
const failedLong = () => sql`w.off_at IS NOT NULL AND w.off_by IS NULL AND q.status = 'archived'
  AND greatest(q.updated_at, qp.updated_at) <= w.off_at AND NOT ${copyTouched()}
  AND (SELECT x.state = 'failed' AND x.decided_at < now() - make_interval(days => ${LEAVE_OUT_DAYS}) FROM harness.question_repairs x
        WHERE x.question_id = w.question_id AND x.created_at >= w.off_at ORDER BY x.created_at DESC LIMIT 1)`;
/** What HQ shows: so many nights, and so many questions of each list. */
const NIGHTS = 14;
const SHOWN = 200;
/** Each checker is judged by the planted questions of the last rounds since the check was switched on, once there are enough. */
const TESTS = { enough: 20, rounds: 20, least: 0.3 };
const ACTOR = 'Question Checker';

interface Row { id: string; category_id: string; category: string | null; prompt: Text; options: Array<{ text?: Text; is_correct?: boolean }>; updated_at: Date; doubts: number; again?: boolean; reported?: boolean; older?: boolean }
/** What a round asked about one question: `test` marks a planted one (`id` is then the test's), `repair` a proposed text. */
interface Given extends Asked { test?: boolean; seen?: string; repair?: string }
interface Round { id: string; number: number; asked: Given[]; old: boolean }

const order = (id: string, salt: string, size: number) => optionOrder(id, salt).filter((i) => i < size);

/**
 * Pure: a checker's answer to a statement (True, False), as the rules for four options can read it. "The statement is false"
 * is an answer there, not a fault: whoever gives our answer and calls it wrong has said nothing against it. C and D are no options.
 */
export function twoWay(a: Pick<Asked, 'order' | 'correctIndex'>, x: Answer | undefined): Answer | undefined {
  if (!x || a.order?.length !== 2) return x;
  const at = 'AB'.indexOf((x.answer ?? '').trim().toUpperCase().slice(0, 1) || '-');
  if (at < 0) return { ...x, answer: null, verdict: x.verdict === 'ok' || x.verdict === 'wrong' ? 'unsure' : x.verdict };
  return a.order[at] === a.correctIndex && x.verdict === 'wrong' ? { ...x, verdict: 'unsure' } : x;
}

const policy = async <T>(db: Db, name: 'on' | 'per_day', fallback: T): Promise<T> =>
  (await db<Array<{ value: T }>>`SELECT value FROM harness.policies WHERE key = ${`content_check.${GAME}.${name}`}`)[0]?.value ?? fallback;

/** When it was last switched on (kept apart from the switch, which also moves when it stops by itself). */
const startedAt = () => sql`coalesce((SELECT updated_at FROM harness.policies WHERE key = ${`content_check.${GAME}.since`}), '-infinity')`;

/** Whether it is night in Tbilisi (UTC+4 all year), and when that night began. */
export function nightOf(now: Date): { night: boolean; since: Date } {
  const local = now.getTime() + 4 * 3_600_000;
  const start = Math.floor((local - NIGHT.from * 3_600_000) / 86_400_000) * 86_400_000 + NIGHT.from * 3_600_000;
  return { night: local - start < NIGHT.hours * 3_600_000, since: new Date(start - 4 * 3_600_000) };
}

export interface Night { day: string; asked: number; off: number; back: number; planted: number; codex: number; claude: number; stopped: string | null; failed: number; error: string | null }
interface Told { status: string; asked: number; result: { switchedOff?: number; repaired?: number; tests?: Record<string, number> } | null; error: string | null; created_at: Date }
/** Pure: the rounds of each night together (the date it began on), the newest first. `asked`: bank questions, without planted and repaired ones. */
export function nightsOf(rounds: readonly Told[]): Night[] {
  const nights = new Map<string, Night>();
  for (const r of rounds.filter((x) => x.status !== 'checking')) {
    const day = new Date(nightOf(r.created_at).since.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
    const night = nights.get(day) ?? { day, asked: 0, off: 0, back: 0, planted: 0, codex: 0, claude: 0, stopped: null, failed: 0, error: null };
    nights.set(day, night);
    if (r.status === 'failed') { night.failed += 1; night.error ??= r.error; continue; }
    if (r.status === 'held') night.stopped ??= r.error;
    else { night.asked += r.asked; night.off += r.result?.switchedOff ?? 0; night.back += r.result?.repaired ?? 0; }
    for (const key of ['planted', 'codex', 'claude'] as const) night[key] += r.result?.tests?.[key] ?? 0;
  }
  return [...nights.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
}

/**
 * The next questions: those players reported, those one checker objected to, then those never asked (the newest first),
 * then those edited since they were asked, then the ones asked longest ago. One that cannot be asked (a picture, no single
 * right option), or that was edited without changing anything a player reads, is noted as having had its turn and takes no place.
 * Those a doubt stands on, however they come in turn, leave enough others to believe the checkers, and two more in case a checker
 * leaves some out: without these nothing goes off. What finds no room keeps its turn, and one place is for an older doubt: reports
 * that wait too long go to a person, a doubt would wait for as long as players report.
 */
async function nextQuestions(db: Db, wanted: number): Promise<Row[]> {
  const out: Row[] = [];
  let room = wanted > ENOUGH_TO_JUDGE ? Math.max(1, wanted - ENOUGH_TO_JUDGE - 2) : wanted;
  let forOlder = 0;
  const looked = new Set<string>();
  // Once for all pages: it reads every run of the fact checker.
  const again = [...new Set([...await oneMakerQuestions(db, DOUBTS), ...await gptSample(db, GAME)])];
  // (A picture question is seen only here: looking into every payload to leave them out would read the whole bank.)
  for (let page = 0; page < PAGES && out.length < wanted; page += 1) {
    const rows = (await inTurn(db, again, (wanted - out.length) * 6 + looked.size)).filter((r) => !looked.has(r.id));
    if (rows.length === 0) break;
    if (page === 0 && rows.some((r) => r.older && !r.picture && closedQuestion(r))) forOlder = 1;
    const hashes = new Map((await db<Array<{ item_id: string; hashes: string[]; n: number }>>`
      SELECT item_id, array_agg(DISTINCT content_hash) AS hashes, count(*)::int AS n FROM content_checks
       WHERE game = ${GAME} AND item_id = ANY(${rows.map((r) => r.id)}::text[]) GROUP BY 1`).map((r) => [r.item_id, r]));
    for (const row of rows) {
      if (out.length >= wanted) break;
      looked.add(row.id);
      if (row.doubts > 0 && room <= (row.reported ? forOlder : 0)) continue;
      const q = closedQuestion(row);
      // A broken one waits for a person.
      if (row.picture || !q) { await noteTurn(db, row.id, row.updated_at, row.picture ? 0 : DOUBTS); continue; }
      const before = hashes.get(row.id);
      if (before && before.n >= CHECKERS.length && before.hashes.length === 1 && before.hashes[0] === contentHash(q) && row.doubts === 0) {
        const edited = await db<Array<{ id: string }>>`UPDATE harness.question_watch SET seen_at = ${row.updated_at} WHERE question_id = ${row.id}::uuid AND seen_at < ${row.updated_at} RETURNING question_id AS id`;
        if (edited.length > 0) continue;
      }
      if (row.doubts > 0) room -= 1;
      out.push(row);
    }
  }
  return out;
}

/** When what a player reads was last changed (a corrected option touches only the payload). In whole milliseconds, as this server keeps it. */
export const changedAt = () => sql`date_trunc('milliseconds', greatest(q.updated_at, qp.updated_at))`;

async function inTurn(db: Db, again: string[], limit: number): Promise<Array<Row & { picture: boolean }>> {
  const changed = changedAt();
  return db<Array<Row & { picture: boolean }>>`
    WITH tried AS (
      -- Asked in a round that came to nothing: last in their turn for a while, so the next round is another eighteen.
      SELECT DISTINCT a->>'id' AS id FROM harness.content_rounds, jsonb_array_elements(asked) a
       WHERE game = ${GAME} AND status IN ('failed', 'held') AND created_at > now() - make_interval(days => ${TRIED_DAYS}) AND NOT a ? 'test' AND NOT a ? 'repair'
    ), pick AS (
      SELECT q.id, w.doubts, w.asked_at, ${changed} AS updated_at, q.created_at, t.id IS NOT NULL AS tried,
             CASE WHEN w.doubts BETWEEN 1 AND ${DOUBTS - 1} THEN CASE WHEN w.asked_at = ${REPORTED} AND t.id IS NULL THEN -1 ELSE 0 END WHEN q.id = ANY(${again}::uuid[]) THEN 0.5 WHEN w.question_id IS NULL THEN 1 WHEN ${changed} > w.seen_at THEN 2 ELSE 3 END AS turn
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN harness.question_watch w ON w.question_id = q.id LEFT JOIN tried t ON t.id = q.id::text
       WHERE q.type IN ('mcq_single', 'true_false') AND q.status = 'published' AND q.visibility IN ('public', 'local')
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY turn ORDER BY tried, CASE WHEN turn = 1 THEN -extract(epoch FROM created_at) ELSE extract(epoch FROM asked_at) END, id) AS place FROM pick
    ), chosen AS (SELECT * FROM ranked WHERE place <= CASE turn WHEN -1 THEN ${REPORTED_PER_ROUND} WHEN 0 THEN ${DOUBTED_PER_ROUND} ELSE place END ORDER BY turn, place LIMIT ${limit})
    SELECT q.id, q.category_id, c.name->>'en' AS category, q.prompt, qp.payload->'options' AS options, qp.payload ? 'image' AS picture, p.updated_at, coalesce(p.doubts, 0) AS doubts, q.id = ANY(${again}::uuid[]) AS again, p.turn = -1 AS reported, p.turn = 0 AS older
      FROM chosen p JOIN questions q ON q.id = p.id JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
     ORDER BY p.turn, p.place`;
}

/** Asked at no time yet, though it has a row. */
const NEVER = '2000-01-01T00:00:00Z';
/** Notes that a question had its turn. `doubts`: what it is now, or left as it was. A label corrected in the middle of the round has moved `seen_at` further already. */
async function noteTurn(db: Db, id: string, seen: Date | string, doubts: number | null): Promise<void> {
  await db`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT id, now(), ${seen}, ${doubts ?? 0} FROM questions WHERE id = ${id}::uuid
    ON CONFLICT (question_id) DO UPDATE SET asked_at = now(), seen_at = greatest(harness.question_watch.seen_at, EXCLUDED.seen_at), doubts = coalesce(${doubts}::int, harness.question_watch.doubts)`;
}

/** Orders the next round, at night, when the check is on, none is open and the night's number is not reached. */
async function startRound(now: Date): Promise<boolean> {
  const { night, since } = nightOf(now);
  if (!night) return false;
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
    if (!(await policy(tx, 'on', false))) return false;
    const perNight = Number(await policy(tx, 'per_day', 360)) || 0;
    await startRepairs(tx, since);
    const [state] = await tx<Array<{ open: boolean; tonight: number }>>`
      SELECT coalesce(bool_or(status = 'checking'), false) AS open,
             coalesce(sum(jsonb_array_length(jsonb_path_query_array(asked, '$[*] ? (!exists(@.test) && !exists(@.repair))'))) FILTER (WHERE created_at >= ${since}), 0)::int AS tonight
        FROM harness.content_rounds WHERE game = ${GAME} AND (status = 'checking' OR created_at >= ${since})`;
    if (state!.open || state!.tonight >= perNight) return false;
    const [{ active }] = await tx<Array<{ active: number }>>`SELECT count(*)::int AS active FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) AND status = 'active'`;
    if (active < CHECKERS.length) return false;

    const [{ planted }] = await tx<Array<{ planted: number }>>`SELECT count(*)::int AS planted FROM harness.question_check_tests`;
    if (planted === 0) return false;
    const salt = String(now.getTime());
    const repairs = await proposedRepairs(tx, salt);
    const rows = await nextQuestions(tx, Math.min(PER_ROUND - repairs.length, perNight - state!.tonight));
    if (rows.length + repairs.length === 0) return false;
    const tests = await tx<Array<{ id: string; category: string; payload: { prompt: Text; options: Text[]; correctIndex: number } }>>`
      UPDATE harness.question_check_tests SET last_used_at = now() WHERE id IN (
        SELECT id FROM harness.question_check_tests ORDER BY last_used_at NULLS FIRST, random() LIMIT ${TESTS_PER_ROUND}) RETURNING id, category, payload`;
    const all = [
      ...rows.map((r) => ({ id: r.id, category: r.category ?? '', q: closedQuestion(r)!, extra: { doubted: r.doubts > 0, seen: r.updated_at.toISOString(), ...(r.again ? { again: true } : {}) } })),
      ...tests.map((x) => ({ id: x.id, category: x.category, q: { ...x.payload, category: { id: '' } }, extra: { test: true } })),
    ];
    const asked: Given[] = [...all.map(({ id, q, extra }) => ({ id, hash: contentHash(q), order: order(id, salt, q.options.length), correctIndex: q.correctIndex, ...extra })), ...repairs.map((r) => r.asked)];
    // Mixed by their ids, so nothing about its place says which question was planted.
    const at = (id: string) => optionOrder(id, `${salt}place`).join('') + id;
    asked.sort((a, b) => (at(a.id) < at(b.id) ? -1 : 1));
    const by = new Map([...all, ...repairs].map((a) => [a.id, a]));
    const claims = await bankClaims(tx, rows.filter((r) => r.reported).map((r) => r.id));
    const questions = asked.map((a) => ({ ...shown(a, by.get(a.id)!.q, by.get(a.id)!.category), ...(claims.has(a.id) ? { playersSay: claims.get(a.id) } : {}) }));
    const [round] = await tx<Array<{ id: string; number: number }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${sql.json(asked as never)}) RETURNING id, number`;
    for (const c of CHECKERS) {
      await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, input)
        VALUES ('content_check', ${c.slug}, ${round!.id}, 5, ${sql.json({ line: 'bank', ...(rows.some((r) => r.doubts > 0) ? { doubts: true } : {}), checker: c.checker, today: new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10), questions } as never)})`;
    }
    return true;
  });
}

const say = (db: Db, level: 'info' | 'warn', message: string) =>
  db`INSERT INTO harness.events (type, level, message) VALUES ('content_check', ${level}, ${message.slice(0, 1000)})`;

async function giveUp(tx: Db, round: Round, error: string, status: 'failed' | 'held' = 'failed', result: object | null = null): Promise<void> {
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the round was given up', lease_owner = NULL, lease_token = NULL, lease_until = NULL
    WHERE content_round_id = ${round.id} AND status IN ('queued', 'running')`;
  await tx`UPDATE harness.content_rounds SET status = ${status}, error = ${error.slice(0, 500)}, result = ${result ? sql.json(result as never) : null}, finished_at = now() WHERE id = ${round.id}`;
  await say(tx, 'warn', `Question Checker round ${round.number} changed nothing: ${error}`);
}

/**
 * Takes a bank question off everywhere it is played: the bank, its Kick Off copies, the partner games. One on a quiz page
 * stays (the page needs its ten, and one written for a page can only be changed there): the page is put up for its own check
 * now, which replaces it, and the question waits for a person. Returns where it was.
 */
async function takeOff(tx: Db, id: string, reason: string, /** A person's name: then no agent mends it or puts it back. */ by: string | null = null): Promise<'off' | 'page' | 'gone'> {
  const pages = await tx<Array<{ slug: string; agent: boolean }>>`
    SELECT c.slug, (c.question_source = 'existing' AND c.question_set_slug = c.slug AND NOT c.agent_locked) AS agent FROM campaign_quizzes c
     WHERE c.slug IN (SELECT quiz_slug FROM campaign_quiz_manual_questions WHERE question_id = ${id}::uuid)
        OR (c.status = 'published' AND c.question_set_slug IN (SELECT quiz_slug FROM campaign_quiz_questions WHERE question_id = ${id}::uuid))`;
  if (pages.length > 0) {
    await tx`UPDATE campaign_quizzes SET next_refresh_at = now() WHERE slug = ANY(${pages.filter((p) => p.agent).map((p) => p.slug)}::text[]) AND (next_refresh_at IS NULL OR next_refresh_at > now())`;
    const byHand = pages.filter((p) => !p.agent).map((p) => p.slug);
    await say(tx, 'warn', `A question on the quiz page ${pages.map((p) => p.slug).join(', ')} is wrong (${id}): ${reason}${byHand.length ? ` (the agent may not change ${byHand.join(', ')}: a person has to)` : ''}`);
    return 'page';
  }
  await ownCopies(tx);
  const [off] = await tx<Array<{ category_id: string; prompt: Text; options: Row['options'] }>>`UPDATE questions q SET status = 'archived' FROM question_payloads p
    WHERE q.id = ${id}::uuid AND p.question_id = q.id AND q.status = 'published' RETURNING q.category_id, q.prompt, p.payload->'options' AS options`;
  if (!off) return 'gone';
  const read = closedQuestion(off);
  await tx`SELECT set_config('quizball.content_actor', ${by ?? ACTOR}, true), set_config('quizball.content_reason', ${reason.slice(0, 500)}, true)`;
  const pool = await tx<Array<{ item_id: string; version: string }>>`UPDATE room_pool SET enabled = false, updated_at = now()
    WHERE game = 'zone_match' AND enabled AND item_id IN (${kickOffPoolId(tx`${id}::uuid`)}, ${kickOffStatPoolId(tx`${id}::uuid`)}) RETURNING item_id, ${copyVersion()} AS version`;
  const partner = await tx<Array<{ partner_slug: string; game_id: string }>>`UPDATE partner_content_pool SET active = false WHERE active AND question_id = ${id}::uuid RETURNING partner_slug, game_id`;
  await warnThin(tx, pool.map((p) => p.item_id));
  // Taken off before and republished by hand in between: what went off with it then still belongs to it.
  // (Not what a person took out by hand: that is over once it was published again, and what stayed off then is theirs.)
  const [before] = await tx<Array<{ off_with: OffWith | null }>>`SELECT off_with FROM harness.question_watch WHERE question_id = ${id}::uuid AND off_by IS NULL`;
  const games = new Map([...(before?.off_with?.partner ?? []), ...partner.map((p) => [p.partner_slug, p.game_id] as [string, string])].map((p) => [p.join('/'), p]));
  // (A copy that goes off only now reads as the question does now, not as it did then.)
  const first = before?.off_with && (before.off_with.pool.length > 0 || pool.length === 0) ? before.off_with : null;
  // A copy keeps the version it first went off with: whatever a person did to it since then still shows.
  const newly = pool.filter((p) => !before?.off_with?.pool.includes(p.item_id));
  const offWith: OffWith = { pool: [...new Set([...(before?.off_with?.pool ?? []), ...pool.map((p) => p.item_id)])], partner: [...games.values()],
    stopped: (before?.off_with?.stopped ?? []).filter((p) => !pool.some((x) => x.item_id === p)),
    copies: { ...before?.off_with?.copies, ...Object.fromEntries(newly.map((p) => [p.item_id, p.version])) }, category: first?.category ?? off.category_id,
    text: first?.text ?? (read ? { prompt: read.prompt, options: read.options, correctIndex: read.correctIndex } : undefined) };
  // A repair still open from then is about the text before it: this time it gets a new one.
  await closeRepair(tx, id, by ? `${by} took the question out` : 'The question was published by hand meanwhile, and both checkers turned it down again');
  await tx`UPDATE harness.question_watch SET off_at = now(), off_reason = ${reason.slice(0, 500)}, off_with = ${sql.json(offWith as never)}, off_by = ${by} WHERE question_id = ${id}::uuid`;
  return 'off';
}

/** The locks a question goes off under, in the order every checker takes them. */
export async function lockBank(tx: Db): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
}
/** Kick Off's copies of a question, live or not. */
export const copiesOf = async (tx: Db, id: string): Promise<string[]> => (await tx<Array<{ item_id: string }>>`SELECT item_id FROM room_pool
  WHERE game = 'zone_match' AND item_id IN (${kickOffPoolId(tx`${id}::uuid`)}, ${kickOffStatPoolId(tx`${id}::uuid`)}) ORDER BY item_id`).map((r) => r.item_id);
/** For the Doubt Checker (harness.doubts.ts), under `lockBank`: takes a question off as this checker does, so it is repaired and put back the same way. `kept`: a person said it is right as it reads. */
export async function takeOffDoubted(tx: Db, id: string, reason: string): Promise<'off' | 'page' | 'gone' | 'kept'> {
  const [row] = await tx<Row[]>`SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, ${changedAt()} AS updated_at, 0 AS doubts
    FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid AND q.status = 'published' FOR NO KEY UPDATE OF q, qp`;
  if (!row) return 'gone';
  const q = closedQuestion(row);
  const kept = q && (await tx`SELECT 1 FROM content_checks WHERE game = ${GAME} AND item_id = ${id} AND checker = 'person' AND verdict = 'ok' AND content_hash = ${contentHash(q)}`).length > 0;
  if (kept) return 'kept';
  await noteTurn(tx, id, row.updated_at, null);
  return takeOff(tx, id, reason);
}
export interface ByHand { id: string; status: string; /** May a person take it out here, and if not why. */ can: boolean; why: string | null; taken: { by: string; at: string } | null; /** The question, its options and Kick Off's copies as they were read (their last writers). */ version: string; /** Asked for by the id of Kick Off's copy: how that copy reads, in English. */ reads?: { title: string; options: Array<{ text: string; right: boolean }> }; /** Whether Kick Off asks that copy now. */ copyOn?: boolean }
const THERE_ONLY = 'Only questions with options can be taken out here';
const CHANGED = 'It was put back, taken out again or changed since: look at it anew';
/** How each row stood when a person took the question out (its last writer, `xmin`): the undo touches only what nobody wrote since. */
interface HandOff extends OffWith { /** Kick Off's copies that waited for their final check: they wait no more, until the undo. */ pending?: Array<{ item_id: string; row: unknown }>; /** What was written into the log for them. */ logged?: string[]; rows: { question: string; payload: string; copies: Record<string, string>; partner: Record<string, string>; waiting?: Record<string, string> } }
/** The question behind a copy of Kick Off. The copy's id is made from the question's and never changes, so all are read once (0.8 s) and again only for one not known yet. */
let copied = new Map<string, string>();
/** Those that have none, and when that was looked up: not again within a minute. */
const alone = new Map<string, number>();
async function ofCopy(copy: string): Promise<string> {
  if (!copied.has(copy) && Date.now() - (alone.get(copy) ?? 0) > 60_000) copied = new Map((await sql<Array<{ id: string; copy: string }>>`SELECT id::text AS id, ${kickOffPoolId(sql`id`)} AS copy FROM questions WHERE type IN ('mcq_single', 'true_false')`).map((r) => [r.copy, r.id]));
  const id = copied.get(copy);
  if (id) alone.delete(copy); else alone.set(copy, Date.now());
  if (alone.size > 5000) alone.clear();
  if (!id) throw new NotFoundError('This question is in Kick Off only');
  return id;
}
/** What a person sees of a question before taking it out, and after. */
async function byHand(db: Db, id: string, copy: string | null = null): Promise<ByHand> {
  const [q] = await db<Array<{ status: string; plays: boolean; off_by: string | null; off_at: Date | null; same: boolean | null; version: string; copy: { prompt?: Text; options?: Text[]; correctIndex?: number } | null; copy_on: boolean | null; daily: boolean; pages: string[] }>>`
    SELECT q.status, q.type IN ('mcq_single', 'true_false') AND q.visibility IN ('public', 'local') AND qp.question_id IS NOT NULL AS plays, w.off_by, w.off_at,
           q.xmin::text = w.off_with->'rows'->>'question' AND qp.xmin::text = w.off_with->'rows'->>'payload' AS same,
           q.xmin::text || '/' || coalesce(qp.xmin::text, '') || coalesce((SELECT string_agg('/' || c.xmin::text, '' ORDER BY c.item_id) FROM room_pool c
              WHERE c.game = 'zone_match' AND c.item_id IN (${kickOffPoolId(db`${id}::uuid`)}, ${kickOffStatPoolId(db`${id}::uuid`)})), '') AS version,
           (SELECT c.payload FROM room_pool c WHERE c.game = 'zone_match' AND c.item_id = ${copy}::text) AS copy,
           (SELECT c.enabled FROM room_pool c WHERE c.game = 'zone_match' AND c.item_id = ${copy}::text) AS copy_on,
           EXISTS (SELECT 1 FROM harness.type_drafts d WHERE d.question_id = q.id AND d.state = 'published') AS daily,
           ARRAY(SELECT quiz_slug FROM campaign_quiz_manual_questions WHERE question_id = q.id UNION SELECT quiz_slug FROM campaign_quiz_questions WHERE question_id = q.id) AS pages
      FROM questions q LEFT JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN harness.question_watch w ON w.question_id = q.id WHERE q.id = ${id}::uuid`;
  if (!q) throw new NotFoundError('The question is no longer there');
  const taken = q.status === 'archived' && q.same && q.off_by && q.off_at ? { by: q.off_by, at: q.off_at.toISOString() } : null;
  const why = !q.plays ? THERE_ONLY : q.status !== 'published' ? 'It is not in the games' : q.pages.length > 0 ? `It is on the quiz page ${q.pages.join(', ')}: replace it there first`
    : q.daily ? 'A daily game made it: it cannot be taken out here yet' : q.off_at && !q.off_by ? 'The Question Checker is not finished with it' : null;
  const reads = q.copy && { title: q.copy.prompt?.en ?? '', options: (q.copy.options ?? []).map((o, i) => ({ text: o.en ?? '', right: i === q.copy!.correctIndex })) };
  return { id, status: q.status, can: why === null, why, taken, version: q.version, ...(reads && { reads, copyOn: Boolean(q.copy_on) }) };
}

/**
 * Those of these questions a person marked Good, themselves or as Kick Off's copy: both checkers against one person is for a person to decide.
 * The copy counts also when it says it in other words: it would go off with the question. No Good mark is written until this transaction ends.
 */
export async function calledFine(tx: Db, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  await holdMarks(tx);
  const rows = await tx<Array<{ id: string }>>`
    SELECT q.id::text AS id FROM questions q WHERE q.id = ANY(${ids as string[]}::uuid[]) AND EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'good'
       AND (m.shelf IN ('bank', 'types', 'partner') AND m.item_id = q.id::text OR m.shelf = 'kickoff' AND m.item_id IN (${kickOffPoolId(tx`q.id`)}, ${kickOffStatPoolId(tx`q.id`)})))`;
  return new Set(rows.map((r) => r.id));
}

/** Compares both checkers' answers with ours and carries out what follows, all of it or none. */
async function settle(round: Round): Promise<void> {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    // The same locks in the same order as Kick Off's check: its copies are switched off here too.
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
    const [still] = await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE id = ${round.id} AND status = 'checking' FOR UPDATE`;
    if (!still) return;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
    if (!(await policy(tx, 'on', false))) return giveUp(tx, round, 'the check was switched off while this round was under way');
    const answers = await tx<Array<{ checker: string; model: string | null; items: Answer[] }>>`SELECT checker, model, items FROM harness.content_round_answers WHERE round_id = ${round.id} ORDER BY checker`;
    if (answers.length < CHECKERS.length) {
      const [dead] = await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE content_round_id = ${round.id} AND status IN ('failed', 'cancelled') LIMIT 1`;
      if (dead || round.old) await giveUp(tx, round, dead ? dead.error ?? 'a checker gave up' : `no answer after ${GIVE_UP_HOURS} hours`);
      return;
    }
    const family = pairTrouble(answers);
    if (family) return giveUp(tx, round, family);

    const live = round.asked.filter((a) => !a.test && !a.repair);
    const rows = await tx<Row[]>`
      SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, q.updated_at, 0 AS doubts
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ANY(${live.map((a) => a.id)}::uuid[]) AND q.status = 'published' AND q.visibility IN ('public', 'local')
       ORDER BY q.id FOR NO KEY UPDATE OF q FOR SHARE OF qp`;
    const now = new Map(rows.map((r) => [r.id, r]));
    const kept = new Set((await tx<Array<{ key: string }>>`SELECT item_id || content_hash AS key FROM content_checks WHERE game = ${GAME} AND checker = 'person' AND verdict = 'ok' AND item_id = ANY(${live.map((a) => a.id)}::text[])`).map((r) => r.key));
    const by = answers.map((a) => ({ checker: a.checker, model: a.model, of: new Map(a.items.map((i) => [i.id, i])) }));
    const judged = (a: Given): Array<{ checker: string; model: string | null } & Judged> => by.map((b) => ({ checker: b.checker, model: b.model, ...judgeWithEvidence(a, twoWay(a, b.of.get(a.id))) }));

    // The planted ones first: whether the checkers can be believed.
    const planted = round.asked.filter((a) => a.test).map((a) => judged(a).filter((j) => j.verdict !== 'ok' && j.verdict !== 'unsure').map((j) => j.checker));
    const tests = { planted: planted.length, caught: planted.filter((c) => c.length > 0).length, ...Object.fromEntries(CHECKERS.map((c) => [c.checker, planted.filter((p) => p.includes(c.checker)).length])) };

    let skipped = 0;
    const stays = new Set<string>();
    const results = live.flatMap((asked) => {
      const q = now.has(asked.id) ? closedQuestion(now.get(asked.id)!) : null;
      // Taken off or rewritten while it was being checked, or kept by a person as it reads: the answers do not count.
      if (!q || contentHash(q) !== asked.hash) return [];
      if (kept.has(asked.id + asked.hash)) { stays.add(asked.id); return []; }
      if (by.some((b) => !b.of.has(asked.id))) { if (!asked.doubted) skipped += 1; return []; }
      const j = judged(asked);
      return [{ asked, judged: j, outcome: decide(j, { candidate: false }) as Outcome }];
    });
    const ordinary = results.filter((r) => !r.asked.doubted);
    const score = standsIn(answers) ? undefined : scoreOf(ordinary);
    const bad = trouble(ordinary, skipped, score ? await scoresBefore(tx, GAME) : []);
    const careful = bad?.careful ? bad.why : null;
    const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
    const tally = () => ({ confirmed: count('confirmed'), switchedOff: count('switchedOff'), secondLook: count('secondLook'), tests });
    const hold = async (why: string) => {
      await tx`UPDATE harness.policies SET value = 'false'::jsonb, updated_at = now() WHERE key = ${`content_check.${GAME}.on`}`;
      return giveUp(tx, round, `${why}. The check was switched off: look at the checkers first`, 'held', tally());
    };
    if (bad && !careful) return bad.hold ? hold(bad.why) : giveUp(tx, round, bad.why, 'failed', tally());
    // (Only since it was last switched on: a person looked at the checkers then, and an old bad score must not end every new start.)
    const past = await tx<Array<{ tests: Record<string, number> | null }>>`
      SELECT result->'tests' AS tests FROM harness.content_rounds WHERE game = ${GAME} AND status = 'done'
         AND created_at >= ${startedAt()} ORDER BY number DESC LIMIT ${TESTS.rounds}`;
    const sum = (key: string) => [...past.map((p) => p.tests), tests as Record<string, number>].reduce((n, t) => n + Number(t?.[key] ?? 0), 0);
    const blind = CHECKERS.find((k) => sum('planted') >= TESTS.enough && sum(k.checker) / sum('planted') < TESTS.least);
    if (blind) return hold(`one checker (${blind.checker}) noticed only ${sum(blind.checker)} of the last ${sum('planted')} questions known to be wrong`);

    const { since } = nightOf(new Date());
    // (Counted from the rounds: one that was repaired and is back was taken off tonight all the same.)
    const [{ n: offTonight }] = await tx<Array<{ n: number }>>`SELECT coalesce(sum((result->>'switchedOff')::int), 0)::int AS n FROM harness.content_rounds WHERE game = ${GAME} AND status = 'done' AND finished_at >= ${since}`;
    let left = Math.max(0, BANK_OFF_PER_NIGHT - offTonight);
    let pages = 0;
    const keep = async (a: Given, said: ReturnType<typeof judged>) => {
      for (const j of said) {
        await tx`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url)
          VALUES (${GAME}, ${a.id}, ${j.checker}, ${j.model}, ${a.hash}, ${j.verdict}, ${j.how}, ${j.note}, ${j.url})
          ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = EXCLUDED.verdict,
            how = EXCLUDED.how, note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_at = now(), review_run = NULL`;
      }
    };
    // A second Claude in Codex's place takes nothing off, brings nothing back, and does not take back what Codex said.
    const standing = standsIn(answers);
    const against = new Set(standing ? (await tx<Array<{ key: string }>>`SELECT item_id || content_hash AS key FROM content_checks
      WHERE game = ${GAME} AND checker = 'codex' AND verdict NOT IN ('ok', 'unsure') AND item_id = ANY(${live.map((a) => a.id)}::text[])`).map((r) => r.key) : []);
    // Too few ordinary questions to tell a checker gone wrong from wrong questions: nothing goes off this round.
    const enough = !careful && ordinary.length >= ENOUGH_TO_JUDGE;
    const fine = await calledFine(tx, results.flatMap((r) => (r.outcome === 'switchedOff' ? [r.asked.id] : [])));
    for (const a of live) {
      const r = results.find((x) => x.asked === a);
      // Rewritten meanwhile, kept by a person or left out by a checker: it had its turn all the same. What a person kept
      // exactly as it reads is not asked again for an old doubt.
      if (!r) { await noteTurn(tx, a.id, a.seen!, stays.has(a.id) ? 0 : null); continue; }
      const { doubts } = (await tx<Array<{ doubts: number }>>`SELECT doubts FROM harness.question_watch WHERE question_id = ${a.id}::uuid`)[0] ?? { doubts: 0 };
      const held = against.has(a.id + a.hash);
      const persons = r.outcome === 'switchedOff' && !standing && fine.has(a.id);
      if ((r.outcome === 'switchedOff' && (left === 0 || !enough || standing || persons)) || (r.outcome === 'confirmed' && held)) r.outcome = 'secondLook';
      const doubt = r.outcome === 'secondLook' && r.judged.some((j) => j.verdict !== 'ok' && j.verdict !== 'unsure');
      // Left below the number that hands it to a person: Codex is asked first when it is back.
      const next = persons ? Math.max(doubts, DOUBTS) : !standing ? (doubt ? Math.min(doubts + 1, 100) : 0) : doubt ? Math.max(doubts, Math.min(doubts + 1, DOUBTS - 1)) : held ? doubts : 0;
      await noteTurn(tx, a.id, a.seen!, next);
      await keep(a, held ? r.judged.filter((j) => j.checker !== 'codex') : r.judged);
      if (r.outcome !== 'switchedOff') continue;
      let where: Awaited<ReturnType<typeof takeOff>> | 'refused' = 'refused';
      // One the database will not let go of must not cost the round: a person sees to it.
      try { where = await t.savepoint((s) => takeOff(s as unknown as Db, a.id, reasonOf(r.judged))); } catch (err) { logger.warn({ err, question: a.id }, 'Question Checker could not take a question off'); }
      if (where === 'off') { left -= 1; continue; }
      r.outcome = 'secondLook';
      if (where === 'page') pages += 1;
      if (where !== 'gone') await noteTurn(tx, a.id, a.seen!, DOUBTS);
    }
    // The repaired ones: back when both agree with the new text. One a checker left out is asked again, and so is every
    // one a second Claude answered: a Claude wrote the new text.
    let repaired = 0, stayOff = 0;
    for (const a of standing || careful ? [] : round.asked.filter((x) => x.repair && by.every((b) => b.of.has(x.id)))) {
      const j = judged(a);
      let now: Awaited<ReturnType<typeof decideRepair>> = 'gone';
      try { now = await t.savepoint((s) => decideRepair(s as unknown as Db, a.repair!, a.hash, j, round.id)); } catch (err) {
        logger.warn({ err, question: a.id }, 'A repaired question could not be put back');
        // Refused for good, or only for a moment (a lock somebody held): then it is asked again.
        if (!['40P01', '55P03', '40001'].includes((err as { code?: string }).code ?? '')) { await closeRepair(tx, a.id, 'The database refused the new text'); now = 'failed'; }
      }
      if (now === 'back') { repaired += 1; await keep(a, j); } else if (now === 'failed') stayOff += 1;
    }
    const result = { ...tally(), pages, repaired, stayOff, ...(score ? { score } : {}), ...(careful ? { careful } : {}) };
    await tx`UPDATE harness.content_rounds SET status = 'done', result = ${sql.json(result as never)}, finished_at = now() WHERE id = ${round.id}`;
    await say(tx, result.switchedOff ? 'warn' : 'info', `Question Checker round ${round.number}: ${result.confirmed} right, ${result.switchedOff} taken off, ${result.secondLook} to look at again${pages ? `, ${pages} on a quiz page` : ''}${repaired ? `, ${repaired} repaired and back` : ''}${stayOff ? `, ${stayOff} repairs turned down` : ''}; noticed ${tests.caught} of ${tests.planted} planted`);
  });
  // The draft reads its categories from memory: what went off or came back counts from now.
  zoneCategoryCatalog.forget();
}

async function settleOpen(): Promise<void> {
  const open = await sql<Round[]>`
    SELECT id, number, asked, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking'`;
  for (const round of open) {
    try { await settle(round); } catch (err) {
      logger.warn({ err, round: round.number }, 'Question Checker round not settled');
      // One that can never be settled must not block every later round.
      if (round.old) await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        const [still] = await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE id = ${round.id} AND status = 'checking' FOR UPDATE`;
        if (still) await giveUp(tx, round, 'it could not be settled');
      }).catch((e: unknown) => logger.warn({ err: e, round: round.number }, 'Question Checker round not given up'));
    }
  }
}

/** A wording as HQ shows it: in English, with its options and which of them is right. */
interface Shown { prompt: string | null; options: string[]; right: number }
const readable = (wording: ReturnType<typeof sql>) => sql`jsonb_build_object('prompt', ${wording}->'prompt'->>'en', 'right', ${wording}->'correctIndex',
  'options', (SELECT coalesce(jsonb_agg(o->>'en' ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(${wording}->'options') WITH ORDINALITY e(o, n)))`;

/** Whether it really works, and why not. `stopped`: it switched itself off; `waiting`: on, but no round can start; `failing`: on, but its last round came to nothing. */
export function stateOf(run: { on: boolean; paused: boolean; active: number; tests: number; status: string | null; error: string | null; since: boolean | null }, server = config.NODE_ENV): { state: 'off' | 'stopped' | 'waiting' | 'failing' | 'running'; why: string | null } {
  if (!run.on) return run.status === 'held' && run.since ? { state: 'stopped', why: run.error } : { state: 'off', why: null };
  const why = server === 'staging' ? 'it runs on the production server only' : run.paused ? 'all agents are paused' : run.active < CHECKERS.length ? 'a checker agent is switched off'
    : run.tests === 0 ? 'the questions known to be wrong are not loaded' : null;
  if (why) return { state: 'waiting', why };
  return run.status === 'failed' && run.since ? { state: 'failing', why: run.error } : { state: 'running', why: null };
}

export const questionChecker = {
  /** The loop's step: settles what is answered (or given up), then, at night, orders the next round. */
  async runDue(now = new Date()): Promise<void> {
    await settleOpen();
    await settleRepairs();
    await this.leaveOutFailed();
    await startRound(now);
    await sql`DELETE FROM harness.content_rounds WHERE game IN (${GAME}, 'bank_repair') AND status <> 'checking' AND created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  },

  async switchOn(on: boolean, by: string): Promise<{ on: boolean }> {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
      const [{ n }] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.question_check_tests`;
      if (on && n === 0) throw new ConflictError('Load the questions known to be wrong first: without them nobody can tell whether the checkers are awake');
      await tx`INSERT INTO harness.policies (key, value, note) VALUES (${`content_check.${GAME}.on`}, ${sql.json(on as never)}, 'Question Checker: whether the question bank is checked again every night.')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      if (on) await tx`INSERT INTO harness.policies (key, value, note) VALUES (${`content_check.${GAME}.since`}, 'true'::jsonb, 'Question Checker: updated_at is when it was last switched on; its checkers are judged by the rounds since.')
        ON CONFLICT (key) DO UPDATE SET updated_at = now()`;
      // Switched off: the round under way ends with nothing changed.
      const open = on ? [] : await tx<Round[]>`SELECT id, number, asked, false AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking' FOR UPDATE`;
      for (const round of open) await giveUp(tx, round, 'the check was switched off while this round was under way');
      for (const id of on ? [] : await openRepairs(tx)) await dropRepairs(tx, id, 'the check was switched off');
      await say(tx, 'info', `Question Checker switched ${on ? 'on' : 'off'} by ${by}`);
    });
    return { on };
  },

  /**
   * A person says a question is right as it reads now: one the checker took off comes back with what went off with it, one
   * that waits for a person leaves the list. What they corrected is told by the text it had when it went off. A Kick Off
   * copy that cannot follow stays off and in the list, and `left` says why. While other languages still say the old thing
   * it is nobody's word yet: the checkers read the question again.
   */
  async putBack(id: string, by: string): Promise<{ id: string; left: string | null }> {
    const left = await sql.begin((t) => this.putBackIn(t as unknown as Db, id, by)) as string | null;
    this.forget();
    return { id, left };
  },
  /** By its own id, or by the one its copy has in Kick Off's list. */
  byHand: async (id: string): Promise<ByHand> => (id.startsWith('zq-') ? byHand(sql, await ofCopy(id), id) : byHand(sql, id)),
  /** A person takes a question out of the bank, Kick Off and the partner games. It stays out until a person puts it back. */
  async takeOut(id: string, by: string, /** What the person had before their eyes; one corrected since stays in. A window from before the servers knew versions reads it again. */ version: string | undefined): Promise<ByHand> {
    const name = by.trim().slice(0, 120) || 'HQ';
    const now = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await lockBank(tx);
      // (FOR UPDATE, so that no quiz page gets it meanwhile: its link to the question needs the row.)
      const [row] = await tx<Row[]>`SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, ${changedAt()} AS updated_at, 0 AS doubts
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid FOR UPDATE OF q, qp`;
      const is = await byHand(tx, id);
      if (!row || !is.can) throw new ConflictError(is.why ?? THERE_ONLY);
      if (version !== is.version) throw new ConflictError('Somebody corrected it a moment ago: read it again first');
      if (!closedQuestion(row)) throw new ConflictError('It has no English text or not exactly one right option: correct it first');
      // Never asked by the checkers: still so, and first in line, once it is back.
      await tx`INSERT INTO harness.question_watch (question_id, asked_at, seen_at) VALUES (${id}::uuid, ${NEVER}, ${NEVER}) ON CONFLICT (question_id) DO NOTHING`;
      if ((await takeOff(tx, id, `Taken out by ${name}`, name)) !== 'off') throw new ConflictError(CHANGED);
      const pending = await tx<Array<{ item_id: string; row: unknown }>>`DELETE FROM content_pending p WHERE game = 'zone_match'
        AND item_id IN (${kickOffPoolId(tx`${id}::uuid`)}, ${kickOffStatPoolId(tx`${id}::uuid`)}) RETURNING item_id, to_jsonb(p) AS row`;
      // A copy that was off already leaves no line in the table's own log, and the next load of the pool would let it wait, or go in, again.
      // (No version is named: that would say it had been live as it reads, and a person could switch it on unchecked.)
      // (Nor does one whose last line is that it went off with its question before: without this it would come back with it.)
      const logged = await tx<Array<{ id: string }>>`INSERT INTO content_changes (game, item_id, action, actor, reason)
        SELECT game, item_id, 'switched_off', ${name}, ${`Taken out by ${name}`} FROM room_pool p WHERE game = 'zone_match' AND NOT enabled
          AND item_id IN (${kickOffPoolId(tx`${id}::uuid`)}, ${kickOffStatPoolId(tx`${id}::uuid`)})
          AND (NOT EXISTS (SELECT 1 FROM content_changes c WHERE c.game = 'zone_match' AND c.item_id = p.item_id AND c.action = 'switched_off' AND c.actor IS NOT NULL AND c.actor <> 'content load')
            OR (SELECT starts_with(c.reason, ${WENT_OFF}) FROM content_changes c WHERE c.game = 'zone_match' AND c.item_id = p.item_id AND c.action <> 'rewritten' ORDER BY c.id DESC LIMIT 1)) RETURNING id::text`;
      await tx`UPDATE harness.question_watch w SET off_with = w.off_with || jsonb_build_object('pending', ${sql.json([...pending] as never)}::jsonb, 'logged', ${sql.json(logged.map((l) => l.id))}::jsonb, 'rows', jsonb_build_object(
          'question', (SELECT xmin::text FROM questions WHERE id = w.question_id), 'payload', (SELECT xmin::text FROM question_payloads WHERE question_id = w.question_id),
          'waiting', (SELECT coalesce(jsonb_object_agg(item_id, xmin::text), '{}') FROM room_pool WHERE game = 'zone_match' AND NOT enabled AND item_id = ANY(${pending.map((p) => p.item_id)}::text[])),
          'copies', (SELECT coalesce(jsonb_object_agg(item_id, xmin::text), '{}') FROM room_pool WHERE game = 'zone_match' AND item_id IN (SELECT jsonb_array_elements_text(w.off_with->'pool'))),
          'partner', (SELECT coalesce(jsonb_object_agg(partner_slug || '/' || game_id, xmin::text), '{}') FROM partner_content_pool g
                       WHERE g.question_id = w.question_id AND w.off_with->'partner' @> jsonb_build_array(jsonb_build_array(g.partner_slug, g.game_id)))))
        WHERE w.question_id = ${id}::uuid`;
      await say(tx, 'info', `${name} took question ${id} out of the games`);
      return byHand(tx, id);
    }) as ByHand;
    this.forget();
    return now;
  },
  /**
   * A question the checkers took off whose repair failed, and that nobody decided on for LEAVE_OUT_DAYS days, is left out by
   * rule: it was out of the games already, nothing repairs it again and it no longer waits for a person. The undo of a
   * removal brings it back as for one a person left out. Not while the Question Checker is off, and not one a person
   * touched since it went off: its text, its options or a Kick Off copy (what HQ shows as "a person has to look").
   */
  async leaveOutFailed(): Promise<number> {
    if (!(await policy(sql, 'on', false))) return 0;
    const due = await sql<Array<{ id: string }>>`
      SELECT w.question_id::text AS id FROM harness.question_watch w JOIN questions q ON q.id = w.question_id JOIN question_payloads qp ON qp.question_id = q.id
       WHERE ${failedLong()} ORDER BY w.off_at LIMIT 20`;
    let left = 0;
    for (const { id } of due) {
      try { await this.leaveOut(id, LEFT_BY_RULE, true); left += 1; } catch (err) { if (!(err instanceof ConflictError)) throw err; }
    }
    return left;
  },

  /**
   * A person leaves out a question the checkers took off and nobody could repair: it is no longer theirs to decide, nothing
   * mends it again, and it leaves the list of what waits for a person. It stays out, as a removal by that person, so the undo
   * of a removal (takeBack) brings it back exactly as it went, with its copies.
   */
  async leaveOut(id: string, by: string, byRule = false): Promise<ByHand> {
    const name = by.trim().slice(0, 120) || 'HQ';
    const now = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await lockBank(tx);
      const [w] = await tx<Array<{ off_reason: string | null }>>`SELECT w.off_reason FROM harness.question_watch w JOIN questions q ON q.id = w.question_id
        WHERE w.question_id = ${id}::uuid AND w.off_at IS NOT NULL AND w.off_by IS NULL AND q.status = 'archived' FOR UPDATE OF w`;
      if (!w) throw new ConflictError('The Question Checker has not taken this question off, or a person decided on it already');
      // The rule's reason, read again under the lock: a person may have touched it since the list was made.
      if (byRule && !(await tx`SELECT 1 FROM harness.question_watch w JOIN questions q ON q.id = w.question_id JOIN question_payloads qp ON qp.question_id = q.id
        WHERE w.question_id = ${id}::uuid AND ${failedLong()} FOR SHARE OF q, qp`).length) throw new ConflictError('It changed since the rule looked at it');
      await closeRepair(tx, id, `${name} left the question out`);
      await tx`UPDATE harness.question_watch w SET off_by = ${name}::text, off_reason = left(concat_ws(' · ', w.off_reason, ${`Left out by ${name}`}::text), 500),
        off_with = coalesce(w.off_with, '{}'::jsonb) || jsonb_build_object('pending', '[]'::jsonb, 'logged', '[]'::jsonb, 'rows', jsonb_build_object(
          'question', (SELECT xmin::text FROM questions WHERE id = w.question_id), 'payload', (SELECT xmin::text FROM question_payloads WHERE question_id = w.question_id),
          'waiting', '{}'::jsonb,
          'copies', (SELECT coalesce(jsonb_object_agg(item_id, xmin::text), '{}') FROM room_pool WHERE game = 'zone_match' AND item_id IN (SELECT jsonb_array_elements_text(coalesce(w.off_with->'pool', '[]')))),
          'partner', (SELECT coalesce(jsonb_object_agg(partner_slug || '/' || game_id, xmin::text), '{}') FROM partner_content_pool g
                       WHERE g.question_id = w.question_id AND coalesce(w.off_with->'partner', '[]') @> jsonb_build_array(jsonb_build_array(g.partner_slug, g.game_id)))))
        WHERE w.question_id = ${id}::uuid`;
      await say(tx, 'info', `${name} left question ${id} out of the games`);
      return byHand(tx, id);
    }) as ByHand;
    this.forget();
    return now;
  },
  /** The undo of exactly that removal: what somebody wrote since stays as they left it. It says nothing about whether the question is right. */
  async takeBack(id: string, removedAt: string, by: string): Promise<{ id: string; left: string | null }> {
    const left = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await lockBank(tx);
      const [w] = await tx<Array<{ off_with: HandOff; off_at: Date }>>`SELECT off_with, off_at FROM harness.question_watch WHERE question_id = ${id}::uuid AND off_by IS NOT NULL AND off_at IS NOT NULL FOR UPDATE`;
      if (!w?.off_with?.rows || w.off_at.getTime() !== Date.parse(removedAt)) throw new ConflictError(CHANGED);
      const { rows, pool, partner } = w.off_with;
      const [q] = await tx<Array<{ same: boolean }>>`SELECT q.status = 'archived' AND q.xmin::text = ${rows.question} AND qp.xmin::text = ${rows.payload} AS same
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid FOR UPDATE OF q, qp`;
      if (!q?.same) throw new ConflictError(CHANGED);
      await tx`SELECT set_config('quizball.content_actor', ${by.slice(0, 120)}, true), set_config('quizball.content_reason', 'Put back after a person took it out', true)`;
      await ownCopies(tx);
      await tx`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid`;
      // (The table itself keeps a copy off while another live one asks the same words.)
      const copies = (await tx<Array<{ enabled: boolean }>>`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = 'zone_match' AND NOT enabled AND item_id = ANY(${pool}::text[])
        AND xmin::text = ${tx.json(rows.copies)}::jsonb->>item_id RETURNING enabled`).filter((c) => c.enabled);
      // A copy that waited for its final check waits again, if it still reads as it did.
      if (w.off_with.logged?.length) await tx`DELETE FROM content_changes WHERE id = ANY(${w.off_with.logged}::bigint[]) AND game = 'zone_match' AND action = 'switched_off'`;
      for (const p of w.off_with.pending ?? []) await tx`INSERT INTO content_pending SELECT r.* FROM jsonb_populate_record(NULL::content_pending, ${tx.json(p.row as never)}::jsonb) r
        WHERE EXISTS (SELECT 1 FROM room_pool WHERE game = 'zone_match' AND item_id = ${p.item_id} AND NOT enabled AND xmin::text = ${rows.waiting?.[p.item_id] ?? ''}) ON CONFLICT DO NOTHING`;
      const games = await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${id}::uuid AND NOT active
        AND xmin::text = ${tx.json(rows.partner)}::jsonb->>(partner_slug || '/' || game_id) RETURNING game_id`;
      await tx`UPDATE harness.question_watch SET off_at = NULL, off_reason = NULL, off_with = NULL, off_by = NULL WHERE question_id = ${id}::uuid`;
      await tx`DELETE FROM harness.question_watch WHERE question_id = ${id}::uuid AND asked_at = ${NEVER} AND doubts = 0`;
      const kept = [copies.length < pool.length && 'Kick Off', games.length < partner.length && 'a partner game'].filter(Boolean).join(' and ');
      await say(tx, 'info', `${by} put question ${id} back${kept ? `, but not in ${kept}: it was changed there since, or another question asks the same` : ''}`);
      return kept ? `not in ${kept}: it was changed there since, or another question asks the same` : null;
    }) as string | null;
    this.forget();
    return { id, left };
  },
  /** The same in a transaction of the caller, who calls `forget` once it is in. Says what stayed off, if anything. `undo`: only what went off then comes back, not a copy that was off already. */
  async putBackIn(tx: Db, id: string, by: string, undo = false): Promise<string | null> {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
    // Taken out by hand and published again on its own page: that removal is over.
    await tx`UPDATE harness.question_watch w SET off_at = NULL, off_reason = NULL, off_with = NULL, off_by = NULL FROM questions q WHERE w.question_id = ${id}::uuid AND q.id = w.question_id AND w.off_by IS NOT NULL AND q.status = 'published'`;
    const [w] = await tx<Array<{ off_with: OffWith | null; off_at: Date | null; off_by: string | null; seen_at: Date }>>`SELECT off_with, off_at, off_by, seen_at FROM harness.question_watch WHERE question_id = ${id}::uuid AND (off_at IS NOT NULL OR doubts >= ${DOUBTS}) FOR UPDATE`;
    if (!w) throw new NotFoundError('This question does not wait for a person');
    if (w.off_by) throw new ConflictError(`${w.off_by} took it out: it goes back from its own window`);
    const [row] = await tx<Row[]>`SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, ${changedAt()} AS updated_at, 0 AS doubts
      FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid FOR NO KEY UPDATE OF q, qp`;
    if (!row) throw new NotFoundError('The question is no longer there');
    const q = closedQuestion(row);
    if (!q) throw new ConflictError('It has no English text or not exactly one right option: correct it first');
    if (!w.off_at && row.updated_at > w.seen_at) throw new ConflictError('It was changed since the checkers read it: they read it again first');
    const before = w.off_with?.text ?? q;
    const changed = contentHash({ ...before, category: q.category }) !== contentHash(q);
    // Both checkers read all its languages as they are now and agreed: only a slip in the English was corrected.
    const [{ n: agreed }] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM content_checks WHERE game = ${GAME} AND item_id = ${id} AND verdict = 'ok' AND content_hash = ${contentHash(q)} AND checker = ANY(${CHECKERS.map((c) => c.checker)}::text[])`;
    const behind = changed && agreed < CHECKERS.length ? oldLanguages(before, q) : [];
    const moved = isMoved(w.off_with, row.category_id);
    const stopped = w.off_with?.stopped ?? [];
    const pool = undo ? w.off_with?.pool ?? [] : waitingCopies(w.off_with);
    const kept = (game: string, item: string, hash: string) => tx`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how, note) VALUES (${game}, ${item}, 'person', ${hash}, 'ok', 'known', ${`Kept by ${by}`.slice(0, 300)})
      ON CONFLICT (game, item_id, checker) DO UPDATE SET content_hash = EXCLUDED.content_hash, verdict = 'ok', note = EXCLUDED.note, checked_at = now()`;
    let apart: string[] = [];
    if (w.off_at) {
      await tx`SELECT set_config('quizball.content_actor', ${by.slice(0, 120)}, true), set_config('quizball.content_reason', 'Put back after the Question Checker took it off', true)`;
      await ownCopies(tx);
      await tx`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid AND status = 'archived'`;
      if (changed && behind.length === 0 && !moved) await renewCopies(tx, pool, before, q, (item, hash) => kept('zone_match', item, hash));
      // A copy Kick Off's own check had stopped comes back on their word only when it reads as the question they read.
      apart = changed || moved || stopped.length === 0 ? [] : (await tx<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match' AND item_id = ANY(${stopped}::text[]) FOR UPDATE`)
        .filter((c) => !readsAs(c.payload, q)).map((c) => c.item_id);
      if (!changed && !moved) await tx`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = 'zone_match' AND NOT enabled AND item_id = ANY(${pool.filter((item) => !apart.includes(item))}::text[])`;
      for (const [partner, game] of w.off_with?.partner ?? []) await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${id}::uuid AND partner_slug = ${partner} AND game_id = ${game}`;
      await closeRepair(tx, id, `${by} put the question back`);
    }
    const copies = await tx<Array<{ item_id: string; enabled: boolean; payload: Record<string, unknown> }>>`SELECT item_id, enabled, payload FROM room_pool
      WHERE game = 'zone_match' AND (item_id = ANY(${pool}::text[]) OR item_id = ${kickOffPoolId(tx`${id}::uuid`)}) FOR UPDATE`;
    // Their word is about the text they read: a live copy that says something else is Kick Off's own check's.
    if (behind.length === 0) {
      await kept(GAME, id, contentHash(q));
      for (const c of copies.filter((x) => x.enabled && contentHash({ ...x.payload, category: q.category }) === contentHash(q))) await kept('zone_match', c.item_id, contentHash(c.payload));
    }
    const off = pool.filter((item) => copies.some((c) => c.item_id === item && !c.enabled));
    const languages = behind.map((l) => new Intl.DisplayNames(['en'], { type: 'language' }).of(l) ?? l).join(', ');
    const again = canFollow(off, moved, changed);
    const stays = off.length > 0 ? `it stays off in Kick Off: ${off.some((item) => apart.includes(item)) ? 'its own check stopped it there, and it reads differently' : whyOff(off, moved, changed)}` : null;
    const why = behind.length === 0 ? stays : `the old text is still there in ${languages}. The checkers read it again${again ? '; put it back once more after that and Kick Off plays it too' : stays ? `; ${stays}` : ''}`;
    if (why) await say(tx, 'warn', `${by} put question ${id} back, but ${why}${off.length > 0 ? ` (${off.join(', ')})` : ''}`);
    await noteLeft(tx, id, w.off_with, again ? off : []);
    return why;
  },
  /** This server counts Kick Off's categories anew. */
  forget: (): void => zoneCategoryCatalog.forget(),

  /** For HQ: whether it runs, how far it is, what it took off and what waits for a person. */
  async status() {
    const text = sql`q.prompt->>'en' AS prompt, c.name->>'en' AS category`;
    // Off, and how its repair stands: `person` when no repair will come (edited since, or repaired often enough already).
    const gone = sql`harness.question_watch w JOIN questions q ON q.id = w.question_id LEFT JOIN categories c ON c.id = q.category_id
      LEFT JOIN LATERAL (SELECT state, note FROM harness.question_repairs x WHERE x.question_id = q.id AND x.created_at >= w.off_at ORDER BY created_at DESC LIMIT 1) r ON true
      CROSS JOIN LATERAL (SELECT CASE WHEN r.state IS NOT NULL THEN r.state
        WHEN q.updated_at > w.off_at OR ${copyTouched()} OR (SELECT count(*) FROM harness.question_repairs x WHERE x.question_id = q.id) >= ${TIMES} THEN 'person' END AS repair) s
     WHERE w.off_at IS NOT NULL AND w.off_by IS NULL AND q.status = 'archived'`;
    // Still played. `partly`: back (or published by hand), but a Kick Off copy or a partner game that went off with it is still off. Else one
    // objection again and again, or it is on a quiz page; one corrected since is read again by the checkers first.
    const waiting = sql`harness.question_watch w JOIN questions q ON q.id = w.question_id JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
      CROSS JOIN LATERAL (SELECT w.off_at IS NOT NULL
        AND w.off_by IS NULL AND (EXISTS (SELECT 1 FROM room_pool r WHERE r.game = 'zone_match' AND NOT r.enabled AND r.item_id IN (SELECT jsonb_array_elements_text((w.off_with->'pool') || coalesce(w.off_with->'stopped', '[]'))))
          OR EXISTS (SELECT 1 FROM partner_content_pool g WHERE g.question_id = q.id AND NOT g.active AND w.off_with->'partner' @> jsonb_build_array(jsonb_build_array(g.partner_slug, g.game_id)))) AS partly) o
     WHERE q.status = 'published' AND (o.partly OR (w.doubts >= ${DOUBTS} AND ${changedAt()} <= w.seen_at))`;
    const [perNight, [run], [bank], [counts], rounds, tested, off, doubts, repaired] = await Promise.all([
      policy(sql, 'per_day', 360),
      sql<Array<{ on: boolean; active: number; repairer: boolean; paused: boolean; tests: number; status: string | null; error: string | null; since: boolean | null }>>`
        SELECT coalesce(p.value = 'true'::jsonb, false) AS on, coalesce((SELECT paused FROM harness.settings LIMIT 1), false) AS paused,
               (SELECT count(*)::int FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) AND status = 'active') AS active,
               EXISTS (SELECT 1 FROM harness.agents WHERE slug = 'question-repairer' AND status = 'active') AS repairer,
               (SELECT count(*)::int FROM harness.question_check_tests) AS tests, l.status, l.error, l.finished_at >= p.updated_at AS since
          FROM (SELECT 1) one LEFT JOIN harness.policies p ON p.key = ${`content_check.${GAME}.on`}
          LEFT JOIN LATERAL (SELECT status, error, finished_at FROM harness.content_rounds WHERE game = ${GAME} AND status <> 'checking' ORDER BY number DESC LIMIT 1) l ON true`,
      sql<Array<{ total: number; asked: number }>>`SELECT count(*)::int AS total, count(w.question_id)::int AS asked FROM questions q LEFT JOIN harness.question_watch w ON w.question_id = q.id
        WHERE q.type IN ('mcq_single', 'true_false') AND q.status = 'published' AND q.visibility IN ('public', 'local')`,
      sql<Array<{ off: number; person: number; doubts: number; repaired: number }>>`
        SELECT (SELECT count(*)::int FROM ${gone}) AS off, (SELECT count(*)::int FROM ${gone} AND s.repair IN ('failed', 'person')) AS person,
               (SELECT count(*)::int FROM ${waiting}) AS doubts, (SELECT count(*)::int FROM harness.question_repairs WHERE state = 'back') AS repaired`,
      sql<Told[]>`SELECT status, jsonb_array_length(jsonb_path_query_array(asked, '$[*] ? (!exists(@.test) && !exists(@.repair))')) AS asked, result, error, created_at
        FROM harness.content_rounds WHERE game = ${GAME} AND created_at >= ${new Date(nightOf(new Date()).since.getTime() - (NIGHTS - 1) * 86_400_000)} ORDER BY number DESC`,
      sql<Array<{ tests: Record<string, number> | null }>>`SELECT result->'tests' AS tests FROM harness.content_rounds WHERE game = ${GAME} AND status IN ('done', 'held')
         AND created_at >= ${startedAt()} ORDER BY number DESC LIMIT ${TESTS.rounds + 1}`,
      sql<Array<{ id: string; prompt: string | null; category: string | null; reason: string | null; at: Date; repair: string | null; note: string | null }>>`
        SELECT q.id, ${text}, w.off_reason AS reason, w.off_at AS at, s.repair, r.note FROM ${gone} ORDER BY coalesce(s.repair IN ('failed', 'person'), false) DESC, w.off_at DESC LIMIT ${SHOWN}`,
      sql<Array<{ id: string; prompt: string | null; category: string | null; partly: boolean; off_reason: string | null; checks: Array<{ checker: string; model: string | null } & Judged> | null; at: Date }>>`
        SELECT q.id, ${text}, o.partly, w.off_reason, (SELECT jsonb_agg(jsonb_build_object('checker', k.checker, 'model', k.model, 'verdict', k.verdict, 'note', k.note) ORDER BY k.checker) FROM content_checks k
                 WHERE k.game = ${GAME} AND k.item_id = q.id::text AND k.checker <> 'person' AND k.verdict NOT IN ('ok', 'unsure')) AS checks, w.asked_at AS at
          FROM ${waiting} ORDER BY w.asked_at DESC LIMIT ${SHOWN}`,
      sql<Array<{ id: string; before: Shown; after: Shown; category: string | null; note: string | null; source: string | null; at: Date }>>`
        SELECT q.id, ${readable(sql`r.before`)} AS before, ${readable(sql`r.after`)} AS after, c.name->>'en' AS category, r.note, r.source, r.decided_at AS at
          FROM harness.question_repairs r JOIN questions q ON q.id = r.question_id LEFT JOIN categories c ON c.id = q.category_id WHERE r.state = 'back' ORDER BY r.decided_at DESC LIMIT ${SHOWN}`,
    ]);
    const at = <T extends { at: Date }>(r: T) => ({ ...r, at: r.at.toISOString() });
    const seen = (key: string) => tested.reduce((n, r) => n + Number(r.tests?.[key] ?? 0), 0);
    return {
      on: run!.on, ...stateOf(run!), repairer: run!.repairer, perNight: Number(perNight), offPerNight: BANK_OFF_PER_NIGHT,
      total: bank!.total, asked: bank!.asked, tests: run!.tests, counts: counts!,
      noticed: { planted: seen('planted'), codex: seen('codex'), claude: seen('claude'), least: TESTS.least },
      nights: nightsOf(rounds), off: off.map(at),
      doubts: doubts.map(({ checks, off_reason, ...d }) => ({ ...at(d), reason: d.partly ? off_reason : checks ? reasonOf(checks) : null })),
      repaired: repaired.map(at),
    };
  },
};
