import { config } from '../../core/config.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { contentHash, kickOffPoolId, kickOffStatPoolId, ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { TIMES, closeRepair, closedQuestion, decideRepair, dropRepairs, openRepairs, proposedRepairs, renewCopies, settleRepairs, startRepairs } from './harness.question-repairs.js';
import { CHECKERS, ENOUGH_TO_JUDGE, decide, judgeWithEvidence, optionOrder, pairTrouble, reasonOf, shown, trouble, warnThin, type Answer, type Asked, type Judged, type Outcome } from './harness.content-care.js';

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
/** The most one night takes off; what is over is asked again. */
export const BANK_OFF_PER_NIGHT = 20;
const GIVE_UP_HOURS = 6;
/** For how long the questions of a round that came to nothing stand last in their turn. */
const TRIED_DAYS = 7;
/** How often one round looks further when it meets only questions it cannot ask (a load of picture questions). */
const PAGES = 6;
const KEEP_DAYS = 120;
/** What HQ shows: so many nights, and so many questions of each list. */
const NIGHTS = 14;
const SHOWN = 200;
/** Each checker is judged by the planted questions of the last rounds since the check was switched on, once there are enough. */
const TESTS = { enough: 20, rounds: 20, least: 0.3 };
const ACTOR = 'Question Checker';

interface Row { id: string; category_id: string; category: string | null; prompt: Text; options: Array<{ text?: Text; is_correct?: boolean }>; updated_at: Date; doubts: number }
/** What a round asked about one question: `test` marks a planted one (`id` is then the test's), `repair` a proposed text. */
interface Given extends Asked { test?: boolean; seen?: string; repair?: string }
interface OffWith { pool: string[]; partner: Array<[string, string]> }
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
 * The next questions: those one checker objected to, then those never asked (the newest first), then those edited since
 * they were asked, then the ones asked longest ago. One that cannot be asked (a picture, no single right option), or that
 * was edited without changing anything a player reads, is noted as having had its turn and takes no place.
 */
async function nextQuestions(db: Db, wanted: number): Promise<Row[]> {
  const out: Row[] = [];
  const looked = new Set<string>();
  // (A picture question is seen only here: looking into every payload to leave them out would read the whole bank.)
  for (let page = 0; page < PAGES && out.length < wanted; page += 1) {
    const rows = (await inTurn(db, (wanted - out.length) * 6 + looked.size)).filter((r) => !looked.has(r.id));
    if (rows.length === 0) break;
    const hashes = new Map((await db<Array<{ item_id: string; hashes: string[]; n: number }>>`
      SELECT item_id, array_agg(DISTINCT content_hash) AS hashes, count(*)::int AS n FROM content_checks
       WHERE game = ${GAME} AND item_id = ANY(${rows.map((r) => r.id)}::text[]) GROUP BY 1`).map((r) => [r.item_id, r]));
    for (const row of rows) {
      if (out.length >= wanted) break;
      looked.add(row.id);
      const q = closedQuestion(row);
      // A broken one waits for a person.
      if (row.picture || !q) { await noteTurn(db, row.id, row.updated_at, row.picture ? 0 : DOUBTS); continue; }
      const before = hashes.get(row.id);
      if (before && before.n >= CHECKERS.length && before.hashes.length === 1 && before.hashes[0] === contentHash(q) && row.doubts === 0) {
        const edited = await db<Array<{ id: string }>>`UPDATE harness.question_watch SET seen_at = ${row.updated_at} WHERE question_id = ${row.id}::uuid AND seen_at < ${row.updated_at} RETURNING question_id AS id`;
        if (edited.length > 0) continue;
      }
      out.push(row);
    }
  }
  return out;
}

async function inTurn(db: Db, limit: number): Promise<Array<Row & { picture: boolean }>> {
  // What a player reads was last changed (a corrected option touches only the payload). In whole milliseconds, as this server keeps it.
  const changed = sql`date_trunc('milliseconds', greatest(q.updated_at, qp.updated_at))`;
  return db<Array<Row & { picture: boolean }>>`
    WITH tried AS (
      -- Asked in a round that came to nothing: last in their turn for a while, so the next round is another eighteen.
      SELECT DISTINCT a->>'id' AS id FROM harness.content_rounds, jsonb_array_elements(asked) a
       WHERE game = ${GAME} AND status IN ('failed', 'held') AND created_at > now() - make_interval(days => ${TRIED_DAYS}) AND NOT a ? 'test' AND NOT a ? 'repair'
    ), pick AS (
      SELECT q.id, w.doubts, w.asked_at, ${changed} AS updated_at, q.created_at, t.id IS NOT NULL AS tried,
             CASE WHEN w.doubts BETWEEN 1 AND ${DOUBTS - 1} THEN 0 WHEN w.question_id IS NULL THEN 1 WHEN ${changed} > w.seen_at THEN 2 ELSE 3 END AS turn
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN harness.question_watch w ON w.question_id = q.id LEFT JOIN tried t ON t.id = q.id::text
       WHERE q.type IN ('mcq_single', 'true_false') AND q.status = 'published' AND q.visibility = 'public'
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY turn ORDER BY tried, CASE WHEN turn = 1 THEN -extract(epoch FROM created_at) ELSE extract(epoch FROM asked_at) END, id) AS place FROM pick
    ), chosen AS (SELECT * FROM ranked WHERE turn > 0 OR place <= ${DOUBTED_PER_ROUND} ORDER BY turn, place LIMIT ${limit})
    SELECT q.id, q.category_id, c.name->>'en' AS category, q.prompt, qp.payload->'options' AS options, qp.payload ? 'image' AS picture, p.updated_at, coalesce(p.doubts, 0) AS doubts
      FROM chosen p JOIN questions q ON q.id = p.id JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
     ORDER BY p.turn, p.place`;
}

/** Notes that a question had its turn. `doubts`: what it is now, or left as it was. */
async function noteTurn(db: Db, id: string, seen: Date | string, doubts: number | null): Promise<void> {
  await db`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT id, now(), ${seen}, ${doubts ?? 0} FROM questions WHERE id = ${id}::uuid
    ON CONFLICT (question_id) DO UPDATE SET asked_at = now(), seen_at = EXCLUDED.seen_at, doubts = coalesce(${doubts}::int, harness.question_watch.doubts)`;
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
      ...rows.map((r) => ({ id: r.id, category: r.category ?? '', q: closedQuestion(r)!, extra: { doubted: r.doubts > 0, seen: r.updated_at.toISOString() } })),
      ...tests.map((x) => ({ id: x.id, category: x.category, q: { ...x.payload, category: { id: '' } }, extra: { test: true } })),
    ];
    const asked: Given[] = [...all.map(({ id, q, extra }) => ({ id, hash: contentHash(q), order: order(id, salt, q.options.length), correctIndex: q.correctIndex, ...extra })), ...repairs.map((r) => r.asked)];
    // Mixed by their ids, so nothing about its place says which question was planted.
    const at = (id: string) => optionOrder(id, `${salt}place`).join('') + id;
    asked.sort((a, b) => (at(a.id) < at(b.id) ? -1 : 1));
    const by = new Map([...all, ...repairs].map((a) => [a.id, a]));
    const questions = asked.map((a) => shown(a, by.get(a.id)!.q, by.get(a.id)!.category));
    const [round] = await tx<Array<{ id: string; number: number }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${sql.json(asked as never)}) RETURNING id, number`;
    for (const c of CHECKERS) {
      await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, input)
        VALUES ('content_check', ${c.slug}, ${round!.id}, 5, ${sql.json({ line: 'bank', checker: c.checker, today: new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10), questions } as never)})`;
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
async function takeOff(tx: Db, id: string, reason: string): Promise<'off' | 'page' | 'gone'> {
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
  const off = await tx`UPDATE questions SET status = 'archived' WHERE id = ${id}::uuid AND status = 'published' RETURNING id`;
  if (off.length === 0) return 'gone';
  await tx`SELECT set_config('quizball.content_actor', ${ACTOR}, true), set_config('quizball.content_reason', ${reason.slice(0, 500)}, true)`;
  const pool = await tx<Array<{ item_id: string }>>`UPDATE room_pool SET enabled = false, updated_at = now()
    WHERE game = 'zone_match' AND enabled AND item_id IN (${kickOffPoolId(tx`${id}::uuid`)}, ${kickOffStatPoolId(tx`${id}::uuid`)}) RETURNING item_id`;
  const partner = await tx<Array<{ partner_slug: string; game_id: string }>>`UPDATE partner_content_pool SET active = false WHERE active AND question_id = ${id}::uuid RETURNING partner_slug, game_id`;
  await warnThin(tx, pool.map((p) => p.item_id));
  // Taken off before and republished by hand in between: what went off with it then still belongs to it.
  const [before] = await tx<Array<{ off_with: OffWith | null }>>`SELECT off_with FROM harness.question_watch WHERE question_id = ${id}::uuid`;
  const games = new Map([...(before?.off_with?.partner ?? []), ...partner.map((p) => [p.partner_slug, p.game_id] as [string, string])].map((p) => [p.join('/'), p]));
  const offWith: OffWith = { pool: [...new Set([...(before?.off_with?.pool ?? []), ...pool.map((p) => p.item_id)])], partner: [...games.values()] };
  // A repair still open from then is about the text before it: this time it gets a new one.
  await closeRepair(tx, id, 'The question was published by hand meanwhile, and both checkers turned it down again');
  await tx`UPDATE harness.question_watch SET off_at = now(), off_reason = ${reason.slice(0, 500)}, off_with = ${sql.json(offWith as never)} WHERE question_id = ${id}::uuid`;
  return 'off';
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
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ANY(${live.map((a) => a.id)}::uuid[]) AND q.status = 'published' AND q.visibility = 'public'
       ORDER BY q.id FOR NO KEY UPDATE OF q FOR SHARE OF qp`;
    const now = new Map(rows.map((r) => [r.id, r]));
    const kept = new Set((await tx<Array<{ key: string }>>`SELECT item_id || content_hash AS key FROM content_checks WHERE game = ${GAME} AND checker = 'person' AND verdict = 'ok' AND item_id = ANY(${live.map((a) => a.id)}::text[])`).map((r) => r.key));
    const by = answers.map((a) => ({ checker: a.checker, model: a.model, of: new Map(a.items.map((i) => [i.id, i])) }));
    const judged = (a: Given): Array<{ checker: string; model: string | null } & Judged> => by.map((b) => ({ checker: b.checker, model: b.model, ...judgeWithEvidence(a, twoWay(a, b.of.get(a.id))) }));

    // The planted ones first: whether the checkers can be believed.
    const planted = round.asked.filter((a) => a.test).map((a) => judged(a).filter((j) => j.verdict !== 'ok' && j.verdict !== 'unsure').map((j) => j.checker));
    const tests = { planted: planted.length, caught: planted.filter((c) => c.length > 0).length, ...Object.fromEntries(CHECKERS.map((c) => [c.checker, planted.filter((p) => p.includes(c.checker)).length])) };

    let skipped = 0;
    const results = live.flatMap((asked) => {
      const q = now.has(asked.id) ? closedQuestion(now.get(asked.id)!) : null;
      // Taken off or rewritten while it was being checked, or kept by a person as it reads: the answers do not count.
      if (!q || contentHash(q) !== asked.hash || kept.has(asked.id + asked.hash)) return [];
      if (by.some((b) => !b.of.has(asked.id))) { if (!asked.doubted) skipped += 1; return []; }
      const j = judged(asked);
      return [{ asked, judged: j, outcome: decide(j, { candidate: false }) as Outcome }];
    });
    const bad = trouble(results.filter((r) => !r.asked.doubted), skipped);
    const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
    const tally = () => ({ confirmed: count('confirmed'), switchedOff: count('switchedOff'), secondLook: count('secondLook'), tests });
    const hold = async (why: string) => {
      await tx`UPDATE harness.policies SET value = 'false'::jsonb, updated_at = now() WHERE key = ${`content_check.${GAME}.on`}`;
      return giveUp(tx, round, `${why}. The check was switched off: look at the checkers first`, 'held', tally());
    };
    if (bad) return bad.hold ? hold(bad.why) : giveUp(tx, round, bad.why, 'failed', tally());
    // (Only since it was last switched on: a person looked at the checkers then, and an old bad score must not end every new start.)
    const past = await tx<Array<{ tests: Record<string, number> | null }>>`
      SELECT result->'tests' AS tests FROM harness.content_rounds WHERE game = ${GAME} AND status = 'done'
         AND created_at >= (SELECT updated_at FROM harness.policies WHERE key = ${`content_check.${GAME}.on`}) ORDER BY number DESC LIMIT ${TESTS.rounds}`;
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
    // Too few ordinary questions to tell a checker gone wrong from wrong questions: nothing goes off this round.
    const enough = results.filter((r) => !r.asked.doubted).length >= ENOUGH_TO_JUDGE;
    for (const a of live) {
      const r = results.find((x) => x.asked === a);
      // Rewritten meanwhile, kept by a person or left out by a checker: it had its turn all the same.
      if (!r) { await noteTurn(tx, a.id, a.seen!, null); continue; }
      const { doubts } = (await tx<Array<{ doubts: number }>>`SELECT doubts FROM harness.question_watch WHERE question_id = ${a.id}::uuid`)[0] ?? { doubts: 0 };
      if (r.outcome === 'switchedOff' && (left === 0 || !enough)) r.outcome = 'secondLook';
      const doubt = r.outcome === 'secondLook' && r.judged.some((j) => j.verdict !== 'ok' && j.verdict !== 'unsure');
      await noteTurn(tx, a.id, a.seen!, doubt ? Math.min(doubts + 1, 100) : 0);
      await keep(a, r.judged);
      if (r.outcome !== 'switchedOff') continue;
      let where: Awaited<ReturnType<typeof takeOff>> | 'refused' = 'refused';
      // One the database will not let go of must not cost the round: a person sees to it.
      try { where = await t.savepoint((s) => takeOff(s as unknown as Db, a.id, reasonOf(r.judged))); } catch (err) { logger.warn({ err, question: a.id }, 'Question Checker could not take a question off'); }
      if (where === 'off') { left -= 1; continue; }
      r.outcome = 'secondLook';
      if (where === 'page') pages += 1;
      if (where !== 'gone') await noteTurn(tx, a.id, a.seen!, DOUBTS);
    }
    // The repaired ones: back when both agree with the new text. One a checker left out is asked again.
    let repaired = 0, stayOff = 0;
    for (const a of round.asked.filter((x) => x.repair && by.every((b) => b.of.has(x.id)))) {
      const j = judged(a);
      let now: Awaited<ReturnType<typeof decideRepair>> = 'gone';
      try { now = await t.savepoint((s) => decideRepair(s as unknown as Db, a.repair!, a.hash, j, round.id)); } catch (err) {
        logger.warn({ err, question: a.id }, 'A repaired question could not be put back');
        // Refused for good, or only for a moment (a lock somebody held): then it is asked again.
        if (!['40P01', '55P03', '40001'].includes((err as { code?: string }).code ?? '')) { await closeRepair(tx, a.id, 'The database refused the new text'); now = 'failed'; }
      }
      if (now === 'back') { repaired += 1; await keep(a, j); } else if (now === 'failed') stayOff += 1;
    }
    const result = { ...tally(), pages, repaired, stayOff };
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
      // Switched off: the round under way ends with nothing changed.
      const open = on ? [] : await tx<Round[]>`SELECT id, number, asked, false AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking' FOR UPDATE`;
      for (const round of open) await giveUp(tx, round, 'the check was switched off while this round was under way');
      for (const id of on ? [] : await openRepairs(tx)) await dropRepairs(tx, id, 'the check was switched off');
      await say(tx, 'info', `Question Checker switched ${on ? 'on' : 'off'} by ${by}`);
    });
    return { on };
  },

  /**
   * A person says a question is right: one the checker took off comes back with what went off with it, one that waits for a
   * person leaves the list. It is theirs as it reads now, so when they corrected it first, its Kick Off copy gets that text too.
   */
  async putBack(id: string, by: string): Promise<{ id: string }> {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
      const [w] = await tx<Array<{ off_with: OffWith | null; off_at: Date | null }>>`SELECT off_with, off_at FROM harness.question_watch WHERE question_id = ${id}::uuid AND (off_at IS NOT NULL OR doubts >= ${DOUBTS}) FOR UPDATE`;
      if (!w) throw new NotFoundError('This question does not wait for a person');
      const [row] = await tx<Array<Row & { edited: boolean }>>`SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, q.updated_at, 0 AS doubts, coalesce(greatest(q.updated_at, qp.updated_at) > w.off_at, false) AS edited
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id JOIN harness.question_watch w ON w.question_id = q.id WHERE q.id = ${id}::uuid FOR NO KEY UPDATE OF q, qp`;
      if (!row) throw new NotFoundError('The question is no longer there');
      const q = closedQuestion(row);
      if (!q) throw new ConflictError('It has no English text or not exactly one right option: correct it first');
      const kept = (game: string, item: string, hash: string) => tx`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how, note) VALUES (${game}, ${item}, 'person', ${hash}, 'ok', 'known', ${`Kept by ${by}`.slice(0, 300)})
        ON CONFLICT (game, item_id, checker) DO UPDATE SET content_hash = EXCLUDED.content_hash, verdict = 'ok', note = EXCLUDED.note, checked_at = now()`;
      if (w.off_at && w.off_with) {
        await tx`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid AND status = 'archived'`;
        await tx`SELECT set_config('quizball.content_actor', ${by.slice(0, 120)}, true), set_config('quizball.content_reason', 'Put back after the Question Checker took it off', true)`;
        const copies = w.off_with.pool;
        if (row.edited) {
          const back = await renewCopies(tx, copies, q, (item, hash) => kept('zone_match', item, hash));
          const left = copies.filter((c) => !back.includes(c));
          if (left.length > 0) await say(tx, 'warn', `${by} corrected question ${id} and put it back, but its Kick Off copy stays off (${left.join(', ')}): look at it by hand`);
        } else await tx`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = 'zone_match' AND NOT enabled AND item_id = ANY(${copies}::text[])`;
        for (const [partner, game] of w.off_with.partner) await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${id}::uuid AND partner_slug = ${partner} AND game_id = ${game}`;
        await closeRepair(tx, id, `${by} put the question back`);
      }
      await kept(GAME, id, contentHash(q));
      await tx`UPDATE harness.question_watch SET off_at = NULL, off_reason = NULL, off_with = NULL, doubts = 0 WHERE question_id = ${id}::uuid`;
    });
    zoneCategoryCatalog.forget();
    return { id };
  },

  /** For HQ: whether it runs, how far it is, what it took off and what waits for a person. */
  async status() {
    const text = sql`q.prompt->>'en' AS prompt, c.name->>'en' AS category`;
    // Off, and how its repair stands: `person` when no repair will come (edited since, or repaired often enough already).
    const gone = sql`harness.question_watch w JOIN questions q ON q.id = w.question_id LEFT JOIN categories c ON c.id = q.category_id
      LEFT JOIN LATERAL (SELECT state, note FROM harness.question_repairs x WHERE x.question_id = q.id AND x.created_at >= w.off_at ORDER BY created_at DESC LIMIT 1) r ON true
      CROSS JOIN LATERAL (SELECT CASE WHEN r.state IS NOT NULL THEN r.state
        WHEN q.updated_at > w.off_at OR (SELECT count(*) FROM harness.question_repairs x WHERE x.question_id = q.id) >= ${TIMES} THEN 'person' END AS repair) s
     WHERE w.off_at IS NOT NULL AND q.status = 'archived'`;
    const waiting = sql`harness.question_watch w JOIN questions q ON q.id = w.question_id LEFT JOIN categories c ON c.id = q.category_id WHERE w.doubts >= ${DOUBTS} AND w.off_at IS NULL AND q.status = 'published'`;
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
        WHERE q.type IN ('mcq_single', 'true_false') AND q.status = 'published' AND q.visibility = 'public'`,
      sql<Array<{ off: number; person: number; doubts: number; repaired: number }>>`
        SELECT (SELECT count(*)::int FROM ${gone}) AS off, (SELECT count(*)::int FROM ${gone} AND s.repair IN ('failed', 'person')) AS person,
               (SELECT count(*)::int FROM ${waiting}) AS doubts, (SELECT count(*)::int FROM harness.question_repairs WHERE state = 'back') AS repaired`,
      sql<Told[]>`SELECT status, jsonb_array_length(jsonb_path_query_array(asked, '$[*] ? (!exists(@.test) && !exists(@.repair))')) AS asked, result, error, created_at
        FROM harness.content_rounds WHERE game = ${GAME} AND created_at >= ${new Date(nightOf(new Date()).since.getTime() - (NIGHTS - 1) * 86_400_000)} ORDER BY number DESC`,
      sql<Array<{ tests: Record<string, number> | null }>>`SELECT result->'tests' AS tests FROM harness.content_rounds WHERE game = ${GAME} AND status IN ('done', 'held') ORDER BY number DESC LIMIT ${TESTS.rounds + 1}`,
      sql<Array<{ id: string; prompt: string | null; category: string | null; reason: string | null; at: Date; repair: string | null; note: string | null }>>`
        SELECT q.id, ${text}, w.off_reason AS reason, w.off_at AS at, s.repair, r.note FROM ${gone} ORDER BY w.off_at DESC LIMIT ${SHOWN}`,
      sql<Array<{ id: string; prompt: string | null; category: string | null; checks: Array<{ checker: string; model: string | null } & Judged> | null; at: Date }>>`
        SELECT q.id, ${text}, (SELECT jsonb_agg(jsonb_build_object('checker', k.checker, 'model', k.model, 'verdict', k.verdict, 'note', k.note) ORDER BY k.checker) FROM content_checks k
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
      nights: nightsOf(rounds), off: off.map(at), doubts: doubts.map(({ checks, ...d }) => ({ ...at(d), reason: checks ? reasonOf(checks) : null })), repaired: repaired.map(at),
    };
  },
};
