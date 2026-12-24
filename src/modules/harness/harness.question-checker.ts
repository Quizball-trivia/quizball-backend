import { config } from '../../core/config.js';
import { NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { contentHash, kickOffPoolId, kickOffStatPoolId, ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { CHECKERS, decide, judgeWithEvidence, optionOrder, pairTrouble, reasonOf, shown, trouble, type Answer, type Asked, type Judged, type Outcome } from './harness.content-care.js';

// The Question Checker: the question bank, a few hundred questions every night, the whole of it again and again.
// The same two agents and the same rules as Kick Off's daily check (harness.content-care.ts): both answer without
// seeing our answer, code compares. Both object at once → the question goes off everywhere it is played; one objects →
// it stays on and is asked again; both agree → it rests until everything else had its turn.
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
const KEEP_DAYS = 120;
/** The checkers are judged by the planted questions of the last rounds, once there are enough of them. */
const TESTS = { enough: 20, rounds: 20, least: 0.4 };
const ACTOR = 'Question Checker';

interface Row { id: string; category_id: string; category: string | null; prompt: Text; options: Array<{ text?: Text; is_correct?: boolean }>; updated_at: Date; doubts: number }
/** What a round asked about one question: `test` marks a planted one (`id` is then the test's). */
interface Given extends Asked { test?: boolean; seen?: string }
interface Round { id: string; number: number; asked: Given[]; old: boolean }

/** Pure: a bank question as the checkers and the hash read it, or null when it is no closed question with one right option. */
export function closedQuestion(row: Pick<Row, 'category_id' | 'prompt' | 'options'>): { prompt: Text; options: Text[]; correctIndex: number; category: { id: string } } | null {
  if (!Array.isArray(row.options) || row.options.length < 2 || row.options.length > 4) return null;
  const right = row.options.flatMap((o, i) => (o.is_correct ? [i] : []));
  const options = row.options.map((o) => o.text ?? {});
  if (right.length !== 1 || !row.prompt?.en || options.some((o) => !o.en)) return null;
  return { prompt: row.prompt, options, correctIndex: right[0]!, category: { id: row.category_id } };
}

const order = (id: string, salt: string, size: number) => optionOrder(id, salt).filter((i) => i < size);

const policy = async <T>(db: Db, name: 'on' | 'per_day', fallback: T): Promise<T> =>
  (await db<Array<{ value: T }>>`SELECT value FROM harness.policies WHERE key = ${`content_check.${GAME}.${name}`}`)[0]?.value ?? fallback;

/** Whether it is night in Tbilisi (UTC+4 all year), and when that night began. */
export function nightOf(now: Date): { night: boolean; since: Date } {
  const local = now.getTime() + 4 * 3_600_000;
  const start = Math.floor((local - NIGHT.from * 3_600_000) / 86_400_000) * 86_400_000 + NIGHT.from * 3_600_000;
  return { night: local - start < NIGHT.hours * 3_600_000, since: new Date(start - 4 * 3_600_000) };
}

/**
 * The next questions: those one checker objected to, then those never asked (the newest first), then those edited since
 * they were asked, then the ones asked longest ago. An edit that changed nothing a player reads takes no place.
 */
async function nextQuestions(db: Db, wanted: number): Promise<Row[]> {
  const rows = await db<Row[]>`
    WITH pick AS (
      SELECT q.id, w.doubts, w.asked_at, w.seen_at, q.updated_at, q.created_at,
             CASE WHEN w.doubts BETWEEN 1 AND ${DOUBTS - 1} THEN 0 WHEN w.question_id IS NULL THEN 1 WHEN q.updated_at > w.seen_at THEN 2 ELSE 3 END AS turn
        FROM questions q LEFT JOIN harness.question_watch w ON w.question_id = q.id
       WHERE q.type IN ('mcq_single', 'true_false') AND q.status = 'published' AND q.visibility = 'public'
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY turn ORDER BY CASE WHEN turn = 1 THEN -extract(epoch FROM created_at) ELSE extract(epoch FROM asked_at) END, id) AS place FROM pick
    ), chosen AS (SELECT * FROM ranked WHERE turn > 0 OR place <= ${DOUBTED_PER_ROUND} ORDER BY turn, place LIMIT ${wanted * 6})
    SELECT q.id, q.category_id, c.name->>'en' AS category, q.prompt, qp.payload->'options' AS options, q.updated_at, coalesce(p.doubts, 0) AS doubts
      FROM chosen p JOIN questions q ON q.id = p.id JOIN question_payloads qp ON qp.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
     WHERE NOT (qp.payload ? 'image') ORDER BY p.turn, p.place`;
  const hashes = new Map((await db<Array<{ item_id: string; hashes: string[]; n: number }>>`
    SELECT item_id, array_agg(DISTINCT content_hash) AS hashes, count(*)::int AS n FROM content_checks
     WHERE game = ${GAME} AND item_id = ANY(${rows.map((r) => r.id)}::text[]) GROUP BY 1`).map((r) => [r.item_id, r]));
  const out: Row[] = [];
  for (const row of rows) {
    if (out.length >= wanted) break;
    const q = closedQuestion(row);
    if (!q) continue;
    out.push(row);
    const before = hashes.get(row.id);
    // (Edited, but it reads as it did when both checked it: only noted, so it falls back to its turn.)
    if (before && before.n >= CHECKERS.length && before.hashes.length === 1 && before.hashes[0] === contentHash(q) && row.doubts === 0) {
      const [edited] = await db<Array<{ id: string }>>`UPDATE harness.question_watch SET seen_at = ${row.updated_at} WHERE question_id = ${row.id}::uuid AND seen_at < ${row.updated_at} RETURNING question_id AS id`;
      if (edited) out.pop();
    }
  }
  return out;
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
    const [state] = await tx<Array<{ open: boolean; tonight: number }>>`
      SELECT coalesce(bool_or(status = 'checking'), false) AS open,
             coalesce(sum(jsonb_array_length(jsonb_path_query_array(asked, '$[*] ? (!exists(@.test))'))) FILTER (WHERE created_at >= ${since}), 0)::int AS tonight
        FROM harness.content_rounds WHERE game = ${GAME} AND (status = 'checking' OR created_at >= ${since})`;
    if (state!.open || state!.tonight >= perNight) return false;
    const [{ active }] = await tx<Array<{ active: number }>>`SELECT count(*)::int AS active FROM harness.agents WHERE slug = ANY(${CHECKERS.map((c) => c.slug)}::text[]) AND status = 'active'`;
    if (active < CHECKERS.length) return false;

    const rows = await nextQuestions(tx, Math.min(PER_ROUND, perNight - state!.tonight));
    if (rows.length === 0) return false;
    const tests = await tx<Array<{ id: string; category: string; payload: { prompt: Text; options: Text[]; correctIndex: number } }>>`
      UPDATE harness.question_check_tests SET last_used_at = now() WHERE id IN (
        SELECT id FROM harness.question_check_tests ORDER BY last_used_at NULLS FIRST, random() LIMIT ${TESTS_PER_ROUND}) RETURNING id, category, payload`;
    const salt = String(now.getTime());
    const all = [
      ...rows.map((r) => ({ id: r.id, category: r.category ?? '', q: closedQuestion(r)!, extra: { doubted: r.doubts > 0, seen: r.updated_at.toISOString() } })),
      ...tests.map((x) => ({ id: x.id, category: x.category, q: { ...x.payload, category: { id: '' } }, extra: { test: true } })),
    ];
    const asked: Given[] = all.map(({ id, q, extra }) => ({ id, hash: contentHash(q), order: order(id, salt, q.options.length), correctIndex: q.correctIndex, ...extra }));
    // Mixed by their ids, so nothing about its place says which question was planted.
    const at = (id: string) => optionOrder(id, `${salt}place`).join('') + id;
    asked.sort((a, b) => (at(a.id) < at(b.id) ? -1 : 1));
    const by = new Map(all.map((a) => [a.id, a]));
    const questions = asked.map((a) => shown(a, by.get(a.id)!.q, by.get(a.id)!.category));
    const [round] = await tx<Array<{ id: string; number: number }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${sql.json(asked as never)}) RETURNING id, number`;
    for (const c of CHECKERS) {
      await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, input)
        VALUES ('content_check', ${c.slug}, ${round!.id}, 5, ${sql.json({ checker: c.checker, today: new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10), questions } as never)})`;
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
 * stays (the page needs its ten): the page is put up for its own check now, which replaces it. Returns where it was.
 */
async function takeOff(tx: Db, id: string, reason: string): Promise<'off' | 'page' | 'gone'> {
  const pages = await tx<Array<{ slug: string; agent: boolean }>>`
    SELECT c.slug, (c.question_source = 'existing' AND c.question_set_slug = c.slug AND NOT c.agent_locked) AS agent FROM campaign_quizzes c
     WHERE c.status = 'published' AND (c.question_set_slug IN (SELECT quiz_slug FROM campaign_quiz_questions WHERE question_id = ${id}::uuid)
        OR c.slug IN (SELECT quiz_slug FROM campaign_quiz_manual_questions WHERE question_id = ${id}::uuid))`;
  if (pages.length > 0) {
    await tx`UPDATE campaign_quizzes SET next_refresh_at = now() WHERE slug = ANY(${pages.filter((p) => p.agent).map((p) => p.slug)}::text[]) AND (next_refresh_at IS NULL OR next_refresh_at > now())`;
    const byHand = pages.filter((p) => !p.agent).map((p) => p.slug);
    await say(tx, 'warn', `A question on the quiz page ${pages.map((p) => p.slug).join(', ')} is wrong: ${reason}${byHand.length ? ` (the agent may not change ${byHand.join(', ')}: a person has to)` : ''}`);
    return 'page';
  }
  const off = await tx`UPDATE questions SET status = 'archived' WHERE id = ${id}::uuid AND status = 'published' RETURNING id`;
  if (off.length === 0) return 'gone';
  await tx`SELECT set_config('quizball.content_actor', ${ACTOR}, true), set_config('quizball.content_reason', ${reason.slice(0, 500)}, true)`;
  const pool = await tx<Array<{ item_id: string }>>`UPDATE room_pool SET enabled = false, updated_at = now()
    WHERE game = 'zone_match' AND enabled AND item_id IN (${kickOffPoolId(tx`${id}::uuid`)}, ${kickOffStatPoolId(tx`${id}::uuid`)}) RETURNING item_id`;
  const partner = await tx<Array<{ partner_slug: string; game_id: string }>>`UPDATE partner_content_pool SET active = false WHERE active AND question_id = ${id}::uuid RETURNING partner_slug, game_id`;
  await tx`UPDATE harness.question_watch SET off_at = now(), off_reason = ${reason.slice(0, 500)}, off_with = ${sql.json({ pool: pool.map((p) => p.item_id), partner: partner.map((p) => [p.partner_slug, p.game_id]) } as never)} WHERE question_id = ${id}::uuid`;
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

    const live = round.asked.filter((a) => !a.test);
    const rows = await tx<Row[]>`
      SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, q.updated_at, 0 AS doubts
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ANY(${live.map((a) => a.id)}::uuid[]) AND q.status = 'published' ORDER BY q.id FOR UPDATE OF q`;
    const now = new Map(rows.map((r) => [r.id, r]));
    const kept = new Set((await tx<Array<{ key: string }>>`SELECT item_id || content_hash AS key FROM content_checks WHERE game = ${GAME} AND checker = 'person' AND verdict = 'ok' AND item_id = ANY(${live.map((a) => a.id)}::text[])`).map((r) => r.key));
    const by = answers.map((a) => ({ checker: a.checker, model: a.model, of: new Map(a.items.map((i) => [i.id, i])) }));
    const judged = (a: Given): Array<{ checker: string; model: string | null } & Judged> => by.map((b) => ({ checker: b.checker, model: b.model, ...judgeWithEvidence(a, b.of.get(a.id)) }));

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
    const [past] = await tx<Array<{ planted: number; caught: number }>>`
      SELECT coalesce(sum((result->'tests'->>'planted')::int), 0)::int AS planted, coalesce(sum((result->'tests'->>'caught')::int), 0)::int AS caught
        FROM (SELECT result FROM harness.content_rounds WHERE game = ${GAME} AND status = 'done' ORDER BY number DESC LIMIT ${TESTS.rounds}) r`;
    const seen = { planted: past!.planted + tests.planted, caught: past!.caught + tests.caught };
    if (seen.planted >= TESTS.enough && seen.caught / seen.planted < TESTS.least) return hold(`the checkers noticed only ${seen.caught} of the last ${seen.planted} questions known to be wrong`);

    const { since } = nightOf(new Date());
    const [{ n: offTonight }] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.question_watch WHERE off_at >= ${since}`;
    let left = Math.max(0, BANK_OFF_PER_NIGHT - offTonight);
    let pages = 0;
    for (const r of results) {
      const a = r.asked;
      if (r.outcome === 'switchedOff' && left === 0) r.outcome = 'secondLook';
      const doubt = r.outcome === 'secondLook' && r.judged.some((j) => j.verdict !== 'ok' && j.verdict !== 'unsure');
      await tx`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${a.id}::uuid, now(), ${a.seen!}, ${doubt ? 1 : 0})
        ON CONFLICT (question_id) DO UPDATE SET asked_at = now(), seen_at = EXCLUDED.seen_at, doubts = CASE WHEN ${doubt} THEN least(harness.question_watch.doubts + 1, 100) ELSE 0 END`;
      for (const j of r.judged) {
        await tx`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url)
          VALUES (${GAME}, ${a.id}, ${j.checker}, ${j.model}, ${a.hash}, ${j.verdict}, ${j.how}, ${j.note}, ${j.url})
          ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = EXCLUDED.verdict,
            how = EXCLUDED.how, note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_at = now(), review_run = NULL`;
      }
      if (r.outcome !== 'switchedOff') continue;
      const where = await takeOff(tx, a.id, reasonOf(r.judged));
      if (where === 'off') left -= 1; else { r.outcome = 'secondLook'; if (where === 'page') pages += 1; }
    }
    const result = { ...tally(), pages };
    await tx`UPDATE harness.content_rounds SET status = 'done', result = ${sql.json(result as never)}, finished_at = now() WHERE id = ${round.id}`;
    await say(tx, result.switchedOff ? 'warn' : 'info', `Question Checker round ${round.number}: ${result.confirmed} right, ${result.switchedOff} taken off, ${result.secondLook} to look at again${pages ? `, ${pages} on a quiz page` : ''}; noticed ${tests.caught} of ${tests.planted} planted`);
  });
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

export const questionChecker = {
  /** The loop's step: settles what is answered (or given up), then, at night, orders the next round. */
  async runDue(now = new Date()): Promise<void> {
    await settleOpen();
    await startRound(now);
    await sql`DELETE FROM harness.content_rounds WHERE game = ${GAME} AND status <> 'checking' AND created_at < now() - make_interval(days => ${KEEP_DAYS})`;
  },

  async switchOn(on: boolean, by: string): Promise<{ on: boolean }> {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_content_round'))`;
      await tx`INSERT INTO harness.policies (key, value, note) VALUES (${`content_check.${GAME}.on`}, ${sql.json(on as never)}, 'Question Checker: whether the question bank is checked again every night.')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      // Switched off: the round under way ends with nothing changed.
      const open = on ? [] : await tx<Round[]>`SELECT id, number, asked, false AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking' FOR UPDATE`;
      for (const round of open) await giveUp(tx, round, 'the check was switched off while this round was under way');
      await say(tx, 'info', `Question Checker switched ${on ? 'on' : 'off'} by ${by}`);
    });
    return { on };
  },

  /** A person puts a question back that the checker took off, with what went off with it; it is theirs as it reads now. */
  async putBack(id: string, by: string): Promise<{ id: string }> {
    await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
      const [w] = await tx<Array<{ off_with: { pool: string[]; partner: Array<[string, string]> } }>>`SELECT off_with FROM harness.question_watch WHERE question_id = ${id}::uuid AND off_at IS NOT NULL FOR UPDATE`;
      if (!w) throw new NotFoundError('The Question Checker did not take this question off');
      const [row] = await tx<Row[]>`SELECT q.id, q.category_id, NULL AS category, q.prompt, qp.payload->'options' AS options, q.updated_at, 0 AS doubts
        FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE q.id = ${id}::uuid FOR UPDATE OF q`;
      const q = row ? closedQuestion(row) : null;
      if (!q) throw new NotFoundError('The question is no longer there');
      await tx`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid AND status = 'archived'`;
      await tx`SELECT set_config('quizball.content_actor', ${by.slice(0, 120)}, true), set_config('quizball.content_reason', 'Put back after the Question Checker took it off', true)`;
      await tx`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = 'zone_match' AND NOT enabled AND item_id = ANY(${w.off_with.pool}::text[])`;
      for (const [partner, game] of w.off_with.partner) await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${id}::uuid AND partner_slug = ${partner} AND game_id = ${game}`;
      await tx`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how, note) VALUES (${GAME}, ${id}, 'person', ${contentHash(q)}, 'ok', 'known', ${`Kept by ${by}`.slice(0, 300)})
        ON CONFLICT (game, item_id, checker) DO UPDATE SET content_hash = EXCLUDED.content_hash, verdict = 'ok', note = EXCLUDED.note, checked_at = now()`;
      await tx`UPDATE harness.question_watch SET off_at = NULL, off_reason = NULL, off_with = NULL, doubts = 0 WHERE question_id = ${id}::uuid`;
    });
    return { id };
  },

  /** For HQ: how far it is, what it took off and what waits for a person. */
  async status() {
    const text = sql`q.prompt->>'en' AS prompt, c.name->>'en' AS category`;
    const [on, perNight, [bank], tests, rounds, off, doubts] = await Promise.all([
      policy(sql, 'on', false), policy(sql, 'per_day', 360),
      sql<Array<{ total: number; asked: number }>>`SELECT count(*)::int AS total, count(w.question_id)::int AS asked FROM questions q LEFT JOIN harness.question_watch w ON w.question_id = q.id
        WHERE q.type IN ('mcq_single', 'true_false') AND q.status = 'published' AND q.visibility = 'public'`,
      sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.question_check_tests`,
      sql<Array<{ number: number; status: string; size: number; result: object | null; error: string | null; created_at: Date }>>`
        SELECT number, status, jsonb_array_length(asked) AS size, result, error, created_at FROM harness.content_rounds WHERE game = ${GAME} ORDER BY number DESC LIMIT 40`,
      sql<Array<{ id: string; prompt: string; category: string | null; reason: string | null; at: Date }>>`
        SELECT q.id, ${text}, w.off_reason AS reason, w.off_at AS at FROM harness.question_watch w JOIN questions q ON q.id = w.question_id LEFT JOIN categories c ON c.id = q.category_id
         WHERE w.off_at IS NOT NULL ORDER BY w.off_at DESC LIMIT 200`,
      sql<Array<{ id: string; prompt: string; category: string | null; reason: string | null; at: Date }>>`
        SELECT q.id, ${text}, (SELECT string_agg(k.checker || ': ' || k.verdict || coalesce(' (' || k.note || ')', ''), ' · ') FROM content_checks k WHERE k.game = ${GAME} AND k.item_id = q.id::text AND k.verdict NOT IN ('ok', 'unsure')) AS reason, w.asked_at AS at
          FROM harness.question_watch w JOIN questions q ON q.id = w.question_id LEFT JOIN categories c ON c.id = q.category_id
         WHERE w.doubts >= ${DOUBTS} AND q.status = 'published' ORDER BY w.asked_at DESC LIMIT 200`,
    ]);
    const item = (r: { id: string; prompt: string; category: string | null; reason: string | null; at: Date }) => ({ ...r, at: r.at.toISOString() });
    return {
      on, perNight: Number(perNight), productionOnly: config.NODE_ENV !== 'prod', languages: ROOM_LOCALES.length,
      total: bank!.total, asked: bank!.asked, tests: tests[0]!.n,
      rounds: rounds.map((r) => ({ number: r.number, status: r.status, size: r.size, result: r.result, error: r.error, at: r.created_at.toISOString() })),
      off: off.map(item), doubts: doubts.map(item),
    };
  },
};
