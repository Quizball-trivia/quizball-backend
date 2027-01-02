import { createHash } from 'node:crypto';
import { sql } from '../../db/index.js';
import { footballGridDifficultyService } from '../football-grid/football-grid-difficulty.service.js';
import { ZONE_PUBLISH_LOCK } from '../room/content-checks.js';
import { makerIsOn, reportMaker } from './harness.maker-switches.js';
import { changedAt } from './harness.question-checker.js';
import { gaveWay } from './harness.rounds.js';

type Db = typeof sql;

// Easy, medium and hard as players really find them. The maker of a question can only guess its label; once enough
// people have answered it, their answers decide. Kick Off's questions, and the boards of Tic Tac Toe.

const GAME = 'zone_match';
const BOARDS = 'football_grid';
export const KICKOFF_LABELS = 'kickoff-labels';
export const BOARD_LABELS = 'ttt-labels';

export type Label = 'easy' | 'medium' | 'hard';
/** The share of people who get a question right: from this up it is easy, from this up medium, below hard. */
export const EASY_FROM = 0.65;
export const MEDIUM_FROM = 0.45;
/** Fewer answers than this say nothing. */
export const MIN_ANSWERS = 30;
/** One-sided 90%: the label moves only when chance alone would hardly put the question on the other side of the line. */
const Z = 1.2816;
/** More changes than this in one night means the numbers are broken, not the labels. */
const MOST = 0.1;
const MOST_AT_LEAST = 40;
/** Once a day, in the quiet hours (Georgia time). */
const HOURS = { from: 4, to: 10 };
const AGAIN_AFTER_HOURS = 20;
/** After a run that failed. */
const RETRY_AFTER_HOURS = 2;

const bandOf = (share: number): Label => (share >= EASY_FROM ? 'easy' : share >= MEDIUM_FROM ? 'medium' : 'hard');

/** Where the true share of right answers lies (Wilson). */
export function shareRange(right: number, answers: number): [number, number] {
  const p = right / answers;
  const zz = (Z * Z) / answers;
  const spread = Z * Math.sqrt((p * (1 - p)) / answers + zz / (4 * answers));
  return [(p + zz / 2 - spread) / (1 + zz), (p + zz / 2 + spread) / (1 + zz)];
}

/** Pure: the label a question deserves. It keeps its own until the answers clearly say otherwise, so it cannot flip back and forth. */
export function labelFrom(now: Label, right: number, answers: number): Label {
  if (answers < MIN_ANSWERS) return now;
  const [low, high] = shareRange(right, answers);
  const [from, to] = now === 'easy' ? [EASY_FROM, 1] : now === 'medium' ? [MEDIUM_FROM, EASY_FROM] : [0, MEDIUM_FROM];
  return low >= to || high < from ? bandOf(right / answers) : now;
}

interface Counted { item_id: string; difficulty: Label; right: number; answers: number }
interface Change extends Counted { to: Label }
export interface LabelRun { looked: number; changed: number; easier: number; harder: number; tooMany?: boolean; /** Labels that should change and did not: more than one night takes, or somebody was changing the question. */ waits?: number }

const ORDER: Record<Label, number> = { easy: 0, medium: 1, hard: 2 };

/**
 * Writes labels on bank questions. A label is not part of what the Question Checker reads, but every change of a question
 * looks like a new text to it: one it had read as it was stays read.
 */
async function relabelBank(tx: Db, rows: ReadonlyArray<{ id: string; label: string }>): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.id);
  const read = (await tx<Array<{ id: string }>>`
    SELECT q.id FROM questions q JOIN question_payloads qp ON qp.question_id = q.id JOIN harness.question_watch w ON w.question_id = q.id
     WHERE q.id = ANY(${ids}::uuid[]) AND ${changedAt()} <= w.seen_at`).map((r) => r.id);
  await tx`UPDATE questions q SET difficulty = x.label FROM unnest(${ids}::uuid[], ${rows.map((r) => r.label)}::text[]) AS x(id, label) WHERE q.id = x.id`;
  if (read.length) await tx`UPDATE harness.question_watch w SET seen_at = greatest(w.seen_at, q.updated_at) FROM questions q WHERE q.id = w.question_id AND q.id = ANY(${read}::uuid[])`;
}

/** Its place on a quiz page was given with its label, and the database lets only the Quiz Pages CMS change it. */
const onQuizPage = (id: ReturnType<typeof sql>) => sql`(EXISTS (SELECT 1 FROM campaign_quiz_questions c WHERE c.question_id = ${id}) OR EXISTS (SELECT 1 FROM campaign_quiz_manual_questions m WHERE m.question_id = ${id}))`;

/**
 * Corrects Kick Off's labels in the caller's transaction: the question in the game and the one in the bank it came from.
 * `most`: how many may change at once, when a person has looked at them.
 */
export async function correctKickOff(tx: Db, most?: number): Promise<LabelRun> {
  await tx`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '30s', true)`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
  const rows = await tx<Counted[]>`
    SELECT * FROM (
      SELECT p.item_id, p.difficulty, c.picks[(p.payload->>'correctIndex')::int + 1] AS right,
             (SELECT coalesce(sum(n), 0)::int FROM unnest(c.picks) n) AS answers
        FROM room_pool p JOIN room_item_crowd c ON c.game = p.game AND c.item_id = p.item_id
       WHERE p.game = ${GAME} AND p.enabled AND p.tags @> ARRAY['mcq'] AND p.difficulty IN ('easy', 'medium', 'hard')
    ) x WHERE answers >= ${MIN_ANSWERS} AND "right" IS NOT NULL ORDER BY item_id`;
  const changes: Change[] = rows.flatMap((r) => {
    const to = labelFrom(r.difficulty, r.right, r.answers);
    return to === r.difficulty ? [] : [{ ...r, to }];
  });
  const easier = changes.filter((c) => ORDER[c.to] < ORDER[c.difficulty]).length;
  const run = { looked: rows.length, changed: changes.length, easier, harder: changes.length - easier };
  if (changes.length > (most ?? Math.max(MOST_AT_LEAST, rows.length * MOST))) return { ...run, changed: 0, tooMany: true };
  if (changes.length === 0) return run;

  // The bank keeps the same label: Kick Off and other games draw from it again. It does not wait for a question somebody
  // is changing: that one may wait for the lock held here.
  const wanted = new Map(changes.map((c) => [c.item_id, c]));
  const bank = (await tx<Array<{ id: string; difficulty: string }>>`
    SELECT q.id, q.difficulty FROM questions q
     WHERE q.type = 'mcq_single' AND q.status = 'published' AND 'zq-' || left(encode(sha256(convert_to(q.id::text, 'UTF8')), 'hex'), 16) = ANY(${[...wanted.keys()]}::text[])
       AND NOT ${onQuizPage(sql`q.id`)}
     ORDER BY q.id FOR NO KEY UPDATE OF q NOWAIT`)
    .map((q) => ({ ...q, change: wanted.get(`zq-${createHash('sha256').update(q.id).digest('hex').slice(0, 16)}`)! }))
    .filter((q) => q.difficulty !== q.change.to);
  await relabelBank(tx, bank.map((q) => ({ id: q.id, label: q.change.to })));
  await tx`
    UPDATE room_pool p SET difficulty = x.label FROM unnest(${changes.map((c) => c.item_id)}::text[], ${changes.map((c) => c.to)}::text[]) AS x(id, label)
     WHERE p.game = ${GAME} AND p.item_id = x.id`;
  const from = new Map(bank.map((q) => [q.change.item_id, q]));
  await tx`
    INSERT INTO harness.label_changes (game, item_id, question_id, question_was, was, now, right_count, answers)
    SELECT ${GAME}, x.item_id, x.question_id, x.question_was, x.was, x.now, x.right_count, x.answers
      FROM jsonb_to_recordset(${tx.json(changes.map((c) => ({
        item_id: c.item_id, question_id: from.get(c.item_id)?.id ?? null, question_was: from.get(c.item_id)?.difficulty ?? null,
        was: c.difficulty, now: c.to, right_count: c.right, answers: c.answers,
      })) as never)}::jsonb) AS x(item_id text, question_id uuid, question_was text, was text, now text, right_count int, answers int)`;
  return run;
}

/**
 * Puts back what was changed between two moments, where nothing has changed it since. The nightly run would give the same
 * labels again: switch it off first (scripts/labels-from-answers.ts asks for that).
 */
export async function undoLabels(tx: Db, since: Date, until: Date): Promise<{ questions: number; boards: number }> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
  // Several nights may have moved one label: it goes back to what it was before the first of them, when it is still what
  // the last of them made it.
  const moved = (game: string, was: ReturnType<typeof sql>, key: ReturnType<typeof sql>) => sql`(
    SELECT * FROM (
      SELECT ${key} AS key, (array_agg(${was} ORDER BY id))[1] AS was, (array_agg(now ORDER BY id DESC))[1] AS now
        FROM harness.label_changes WHERE game = ${game} AND at >= ${since} AND at < ${until} AND ${was} IS NOT NULL GROUP BY 1
    ) m WHERE was <> now)`;
  await relabelBank(tx, await tx<Array<{ id: string; label: string }>>`
    SELECT q.id, c.was AS label FROM ${moved(GAME, sql`question_was`, sql`question_id`)} c JOIN questions q ON q.id = c.key
     WHERE q.status = 'published' AND q.difficulty = c.now AND NOT ${onQuizPage(sql`q.id`)}`);
  const questions = (await tx`
    UPDATE room_pool p SET difficulty = c.was FROM ${moved(GAME, sql`was`, sql`item_id`)} c
     WHERE p.game = ${GAME} AND p.item_id = c.key AND p.difficulty = c.now`).count;
  const boards = (await tx`
    UPDATE football_grid_board_difficulty d SET applied = c.was, applied_by = 'undo', applied_at = now() FROM ${moved(BOARDS, sql`was`, sql`item_id`)} c
     WHERE d.board_id = c.key::uuid AND d.applied = c.now`).count;
  return { questions, boards };
}

const many = (n: number, one: string, more: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;
export function sayRun(r: LabelRun): string {
  const looked = `${many(r.looked, 'question', 'questions')} with enough answers`;
  if (r.tooMany) return `${many(r.easier + r.harder, 'label', 'labels')} of ${looked} would change. That is too many for one night, so nothing was changed.`;
  const waits = r.waits ? ` ${many(r.waits, 'label waits', 'labels wait')} for another night.` : '';
  if (r.changed === 0) return waits ? `Nothing was changed.${waits} Looked at ${looked}.` : `${looked}, every label fits.`;
  return `${many(r.changed, 'label', 'labels')} corrected: ${r.easier} easier, ${r.harder} harder. Looked at ${looked}.${waits}`;
}

const ranLately = async (db: Db, id: string): Promise<boolean> => (await db<Array<{ lately: boolean }>>`
  SELECT EXISTS (SELECT 1 FROM harness.makers WHERE id = ${id}
    AND (last_ok_at > now() - make_interval(hours => ${AGAIN_AFTER_HOURS}) OR finished_at > now() - make_interval(hours => ${RETRY_AFTER_HOURS}))) AS lately`)[0]!.lately;

type DailyGame = 'statSniper' | 'missingXi' | 'careerPath';
const BANK_TYPE: Record<DailyGame, string> = { statSniper: 'stat_sniper', missingXi: 'missing_xi', careerPath: 'career_path' };
/** Each member gets one vote. A success means half the available points, at least half the shirts, or the footballer of a career named. A Missing XI set or a career that was skipped or ran out of time counts too, also when nobody was named: solved with half the shirts, or with the name, else not. */
export async function learnDaily(game: DailyGame): Promise<LabelRun | null> {
  const type = BANK_TYPE[game], key = `labels.${type}`;
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS got`;
    if (!lock?.got) return null;
    const [on] = await tx`SELECT 1 FROM harness.policies WHERE key = ${key} AND value = 'true'::jsonb
      AND NOT EXISTS (SELECT 1 FROM harness.policies WHERE key = ${key + '.day'} AND value = to_jsonb((now() AT TIME ZONE 'UTC')::date)) FOR SHARE`;
    if (!on) return null;
    await tx`SET LOCAL statement_timeout = '10s'`;
    const rows = await tx<Array<Counted & { qv: string; pv: string }>>`
      WITH attempts AS MATERIALIZED (
        SELECT user_id, created_at, items, item_states FROM daily_challenge_attempts
         WHERE challenge_type = ${game} AND state = 'finished' AND user_id IS NOT NULL
           AND challenge_day >= (now() AT TIME ZONE 'UTC')::date - 60 AND challenge_day < (now() AT TIME ZONE 'UTC')::date
         ORDER BY created_at DESC, id LIMIT 15000
      ), votes AS (
        SELECT DISTINCT ON (q.id, a.user_id) q.id, q.difficulty, q.xmin::text AS qv, qp.xmin::text AS pv, a.user_id,
          CASE WHEN ${game} = 'statSniper' THEN (v.s->>'points')::numeric >= 50 WHEN ${game} = 'careerPath' THEN v.s @> '{"correct":true}'::jsonb
            ELSE 2 * jsonb_array_length(v.s->'claimed') >= jsonb_array_length(v.i->'slots') END AS success
          FROM attempts a CROSS JOIN LATERAL ROWS FROM (jsonb_array_elements(a.items),jsonb_array_elements(a.item_states)) v(i,s)
          JOIN questions q ON q.id::text = v.i->>'id' JOIN question_payloads qp ON qp.question_id = q.id
         WHERE q.type = ${type} AND q.status = 'published' AND q.visibility = 'public'
           AND q.difficulty IN ('easy','medium','hard') AND greatest(q.updated_at, qp.updated_at) <= a.created_at
           AND v.s @> '{"resolved":true}'::jsonb
           AND (v.s @> '{"answered":true}'::jsonb OR (${game} <> 'statSniper' AND v.s->>'cause' IN ('skipped','timeout')))
           AND NOT ${onQuizPage(sql`q.id`)}
           AND CASE WHEN ${game} = 'statSniper' THEN v.s->>'points' ~ '^(100|[0-9]{1,2})$' WHEN ${game} = 'careerPath' THEN true
             ELSE jsonb_typeof(v.s->'claimed') = 'array' AND jsonb_array_length(v.i->'slots') > 0 END
         ORDER BY q.id, a.user_id, a.created_at
      ), counts AS (
        SELECT id, difficulty, qv, pv, count(*)::int AS answers, count(*) FILTER (WHERE success)::int AS correct
          FROM votes GROUP BY id, difficulty, qv, pv HAVING count(*) >= ${MIN_ANSWERS}
      )
      SELECT id::text AS item_id, difficulty, qv, pv, answers, correct AS "right" FROM counts ORDER BY answers DESC, id`;
    const changes = rows.map((r) => ({ ...r, to: labelFrom(r.difficulty, r.right, r.answers) })).filter((r) => r.to !== r.difficulty);
    const tooMany = changes.length > Math.max(MOST_AT_LEAST, rows.length * MOST);
    const wanted = tooMany ? [] : changes.slice(0, 5);
    // An editor may have started before us but committed after the count. Compare both row versions
    // under lock, not their transaction timestamps. Never wait behind an editor.
    const locked = wanted.length ? await tx<Array<{ id: string; original: string }>>`
      SELECT q.id, coalesce((SELECT c.question_was FROM harness.label_changes c
        WHERE c.game = ${game} AND c.question_id = q.id AND c.at = q.updated_at
          AND c.now = q.difficulty AND qp.updated_at <= c.at ORDER BY c.id DESC LIMIT 1), q.difficulty) AS original
      FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
      JOIN jsonb_to_recordset(${tx.json(wanted)}) x(item_id uuid, qv text, pv text) ON q.id = x.item_id
      WHERE q.xmin::text = x.qv AND qp.xmin::text = x.pv AND NOT ${onQuizPage(sql`q.id`)}
      ORDER BY q.id FOR NO KEY UPDATE OF q, qp SKIP LOCKED` : [];
    const batch = locked.map(({ id, original }) => ({ ...wanted.find((x) => x.item_id === id)!, original }));
    await relabelBank(tx, batch.map((x) => ({ id: x.item_id, label: x.to })));
    if (batch.length) await tx`
      INSERT INTO harness.label_changes (game,item_id,question_id,question_was,was,now,right_count,answers)
      SELECT ${game}, item_id, item_id::uuid, original, difficulty, "to", "right", answers
      FROM jsonb_to_recordset(${tx.json(batch)}) x(item_id text, original text, difficulty text, "to" text, "right" int, answers int)`;
    const said = tooMany ? changes : batch;
    const easier = said.filter((r) => ORDER[r.to] < ORDER[r.difficulty]).length;
    const run = { looked: rows.length, changed: batch.length, easier, harder: said.length - easier, tooMany, waits: changes.length - batch.length };
    await tx`INSERT INTO harness.policies (key,value,note) VALUES (${key + '.day'},to_jsonb((now() AT TIME ZONE 'UTC')::date), 'Last label count')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    await tx`INSERT INTO harness.events (type,level,message) VALUES ('content_check',${tooMany ? 'warn' : 'info'},${game + ' ' + sayRun(run)})`;
    return run;
  }) as Promise<LabelRun | null>;
}

export interface HomeLevel { game: string; market: string; id: string; was: Label; to: Label; right: number; answers: number }
/**
 * The level of a question in its country (harness.home_levels), from 30 of that country's players on: what was a guess is counted
 * then, also when it stays the same. One vote a member, and a success is what it is in learnDaily. Only these two games keep an
 * answer that can be read as one. Switch: `labels.countries`.
 */
export async function learnHomes(): Promise<HomeLevel[] | null> {
  const key = 'labels.countries';
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS got`;
    if (!lock?.got) return null;
    const [on] = await tx`SELECT 1 FROM harness.policies WHERE key = ${key} AND value = 'true'::jsonb
      AND NOT EXISTS (SELECT 1 FROM harness.policies WHERE key = ${key + '.day'} AND value = to_jsonb((now() AT TIME ZONE 'UTC')::date)) FOR SHARE`;
    if (!on) return null;
    await tx`SET LOCAL statement_timeout = '10s'`;
    const rows = await tx<Array<Omit<HomeLevel, 'to'>>>`
      WITH home AS MATERIALIZED (
        SELECT h.challenge_type, h.market, h.question_id, harness.home_level(h.challenge_type, h.market, q.id, q.difficulty) AS level, p.updated_at FROM daily_home_items h
          JOIN questions q ON q.id = h.question_id AND q.status = 'published' JOIN question_payloads p ON p.question_id = q.id
         WHERE h.out_at IS NULL AND h.challenge_type IN ('careerPath', 'missingXi')
      ), votes AS (
        SELECT DISTINCT ON (h.challenge_type, h.market, h.question_id, a.user_id) h.challenge_type, h.market, h.question_id, h.level,
               CASE WHEN h.challenge_type = 'careerPath' THEN v.s @> '{"correct":true}'::jsonb ELSE 2 * jsonb_array_length(v.s->'claimed') >= jsonb_array_length(v.i->'slots') END AS success
          FROM daily_challenge_attempts a JOIN users u ON u.id = a.user_id CROSS JOIN LATERAL ROWS FROM (jsonb_array_elements(a.items), jsonb_array_elements(a.item_states)) v(i, s)
          JOIN home h ON h.challenge_type = a.challenge_type AND h.market = harness.local_desk_country(u.country) AND h.question_id::text = v.i->>'id'
         WHERE a.challenge_type IN ('careerPath', 'missingXi') AND a.state = 'finished' AND a.created_at >= h.updated_at AND v.s @> '{"resolved":true}'::jsonb
           AND (v.s @> '{"answered":true}'::jsonb OR v.s->>'cause' IN ('skipped', 'timeout'))
           AND (h.challenge_type = 'careerPath' OR (jsonb_typeof(v.s->'claimed') = 'array' AND jsonb_typeof(v.i->'slots') = 'array' AND jsonb_array_length(v.i->'slots') > 0))
         ORDER BY h.challenge_type, h.market, h.question_id, a.user_id, a.created_at
      )
      SELECT challenge_type AS game, market, question_id::text AS id, level AS was, count(*)::int AS answers, (count(*) FILTER (WHERE success))::int AS "right"
        FROM votes GROUP BY 1, 2, 3, 4 HAVING count(*) >= ${MIN_ANSWERS} ORDER BY 1, 2, 3`;
    const levels = rows.map((r) => ({ ...r, to: labelFrom(r.was, r.right, r.answers) }));
    const changed = levels.filter((l) => l.to !== l.was);
    // The same brake as above: so many at once are a fault in the counting.
    if (changed.length <= Math.max(MOST_AT_LEAST, levels.length * MOST) && levels.length) await tx`
      INSERT INTO harness.home_levels (challenge_type, market, question_id, level, guess, why)
      SELECT x.game, x.market, x.id, x."to", false, x."right" || ' of ' || x.answers || ' players of the country solved it' FROM jsonb_to_recordset(${tx.json(levels as never)}) AS x(game text, market text, id uuid, "to" text, "right" int, answers int)
      ON CONFLICT (market, challenge_type, question_id) DO UPDATE SET level = EXCLUDED.level, guess = false, why = EXCLUDED.why, at = now()`;
    await tx`INSERT INTO harness.policies (key, value, note) VALUES (${key + '.day'}, to_jsonb((now() AT TIME ZONE 'UTC')::date), 'Last count of the countries'' levels') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    if (changed.length) await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'info', ${`Levels of the countries’ own questions: ${levels.length} counted, ${changed.length} moved`})`;
    return levels;
  }) as Promise<HomeLevel[] | null>;
}

export const labels = {
  /** Kick Off, now. Null: another server is at it, or it was done already. */
  async kickOff(again = false): Promise<LabelRun | null> {
    try {
      return await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${KICKOFF_LABELS})) AS got`;
        if (!lock?.got) gaveWay();
        if (!lock?.got || (!again && await ranLately(tx, KICKOFF_LABELS))) return null;
        const run = await correctKickOff(tx);
        // Said together with the labels, so HQ never shows a run that was taken back, and the other server finds it done.
        await reportMaker(KICKOFF_LABELS, { event: 'end', result: run.tooMany ? 'failed' : 'ok', says: sayRun(run) }, new Date(), tx);
        return run;
      }) as LabelRun | null;
    } catch (error) {
      await reportMaker(KICKOFF_LABELS, { event: 'end', result: 'failed', says: 'It stopped on an error. No label was changed.' }, new Date());
      throw error;
    }
  },

  /**
   * Tic Tac Toe: the labels its own nightly count suggests, on the boards people have really played. The switch is read
   * from the database each time: a server that could not read it must not take that as a yes.
   */
  async boards(): Promise<number | null> {
    // Taken by one server; one that fell over in the middle is taken up again an hour later.
    const [mine] = await sql`
      UPDATE harness.makers m SET started_at = now()
       WHERE m.id = ${BOARD_LABELS} AND m.on_switch AND (m.started_at IS NULL OR m.started_at < now() - interval '1 hour')
         AND EXISTS (SELECT 1 FROM football_grid_board_difficulty WHERE computed_at > coalesce(m.last_ok_at, '-infinity'))
      RETURNING m.id`;
    if (!mine) return null;
    try {
      return await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        const { applied, changes } = await footballGridDifficultyService.applySuggested({ actor: 'nightly', basis: 'measured' }, tx);
        if (changes.length) {
          await tx`
            INSERT INTO harness.label_changes (game, item_id, was, now, right_count, answers)
            SELECT ${BOARDS}, x.board_id, x.was, x.now, x.correct, x.answers
              FROM jsonb_to_recordset(${tx.json(changes as never)}::jsonb) AS x(board_id text, was text, now text, correct int, answers int)`;
        }
        await reportMaker(BOARD_LABELS, { event: 'end', result: 'ok', says: applied === 0 ? 'Every played board has the right label.' : `${many(applied, 'board', 'boards')} got the label players gave it.` }, new Date(), tx);
        return applied;
      }) as number;
    } catch (error) {
      await reportMaker(BOARD_LABELS, { event: 'end', result: 'failed', says: 'It stopped on an error.' }, new Date());
      throw error;
    }
  },

  async runDue(now = new Date()): Promise<void> {
    const hour = (now.getUTCHours() + 4) % 24;
    if (makerIsOn(KICKOFF_LABELS) && hour >= HOURS.from && hour < HOURS.to) await this.kickOff();
    await this.boards();
  },
};
