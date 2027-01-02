import { BadRequestError, ConflictError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { PARTNER_DAILY_RULES, type BankRow, type PartnerDailyGameId } from '../partners/games/dailies/daily-rules.js';
import { passChainNow } from '../daily-challenges/daily-challenges.service.js';
import { publicDailyQuestionIds } from '../partners/games/dailies/content-pool.js';
import { questionPayloadSchema } from '../questions/questions.schemas.js';
import { DAILY_MAKER, GUESTS_TODAY } from './harness.game-shelves.js';
import { IMPORTED_MAKER, isImported, notImportedDraftSql } from './harness.import-origin.js';
import { pacer } from './harness.days.facts.js';
import { KINDS, OWN_SWITCH, STEP_AGENT, STEPS, TYPE_KINDS, asBefore, asItem, askFor, calls, chainNow, cleaned, dayShares, findTwin, homeOf, judgeInput, languageFaults, moved, nearestSliced, ready, sameQuestion, shapeFaults, wholeOf, wordsOf, writersOf, type Before, type CallSize, type Move, type Need, type OnItsWay, type Step, type TypeDraft, type TypeKind } from './harness.daily-types.rules.js';
import { typedTrouble } from './harness.home-checks.rules.js';
import { refillOn } from './harness.refill.js';
import { gaveWay } from './harness.rounds.js';

// The Daily questions maker: every day some of the drafts waiting for the Daily Challenges go through judge → blind
// answer → facts → translation → last reading, and what passes all five is published by itself. The agents only answer;
// what an answer means is decided in harness.daily-types.rules.ts, and this file keeps the books (harness.type_drafts).
// Every publish keeps what is needed to put the question back as it was.

type Db = typeof sql;
type J = Record<string, unknown>;
/** How much one call takes: light questions many, those that need web pages few, and of those no more claims than a checker can look up. */
const SIZES: Record<Step, CallSize> = { judge: { size: 20 }, answer: { size: 10 }, facts: { size: 5, claims: 30 }, write: { size: 5 }, read: { size: 8 } };
/** Behind the games' own work: a day of these can wait an hour. */
const PRIORITY = 6;
/** A few questions wait for more of them, so that a call is full, but not longer than this. */
const WAIT_HOURS = 2;
/** The day's drafts are taken from this hour in Tbilisi, after the night's checks. */
const FROM_HOUR = 6;
/** What came to nothing for no fault of its own may be tried again after this, but not for ever: each try is paid for. */
const REST_DAYS = 7;
const MOST_DROPS = 2;
/** A reading no other model was free for in this long is given to any: longer than one maker's models are usually out. */
const NO_READER_HOURS = 36;
const LOCK = 'harness_daily_types';
const OPEN = [...STEPS, 'ready'];
const ON_THE_LINE = [...OPEN, 'published'];

interface Row { id: string; question_id: string; kind: TypeKind; state: Step; words: string; before: Stored; after: J | null; said: J; answer: J | null; job_id: string | null; tries: number; lost: number }
/** A question as the tables have it. */
interface Stored { prompt: unknown; payload: unknown; explanation: unknown; category_id: string; difficulty: string }
const draftOf = (r: Pick<Row, 'kind' | 'before' | 'after'>): TypeDraft => ({ kind: r.kind, difficulty: r.before.difficulty, prompt: r.after?.prompt ?? r.before.prompt, payload: r.after?.payload ?? r.before.payload });
const onItsWay = (r: Row): OnItsWay => ({ id: r.id, step: r.state, draft: draftOf(r), said: r.said, tries: r.tries, lost: r.lost });
const json = (db: Db, value: unknown) => db.json(value as never);
const event = (db: Db, level: 'info' | 'warn', message: string) => db`INSERT INTO harness.events (type, level, message) VALUES ('daily_types', ${level}, ${message.slice(0, 1000)})`;
const tally = (kinds: readonly TypeKind[]) => KINDS.flatMap((k) => { const n = kinds.filter((x) => x === k).length; return n ? [`${n} ${TYPE_KINDS[k].name}`] : []; }).join(', ');

/** One at a time over all servers, in a transaction; null: another one is at it. */
const alone = <T>(work: (tx: Db) => Promise<T>): Promise<T | null> => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  const [mine] = await tx<Array<{ yes: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK})) AS yes`;
  if (!mine!.yes) gaveWay();
  return mine!.yes ? work(tx) : null;
}) as Promise<T | null>;

export interface TypesRules { on: boolean; perDay: number; partner: boolean; /** Kinds whose own switch is off. */ off: TypeKind[] }
const POLICY_KEYS = ['types.on', 'types.partner', 'types.per_day', ...Object.values(OWN_SWITCH)];
async function rulesNow(db: Db = sql, lock = false): Promise<TypesRules> {
  if (lock) await db`SELECT key FROM harness.policies WHERE key = ANY(${POLICY_KEYS}::text[]) FOR SHARE`;
  const [r] = await db<Array<Omit<TypesRules, 'off'> & { open: string[] }>>`
    SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'types.on'), false) AS on, coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'types.partner'), false) AS partner,
           coalesce((SELECT (value #>> '{}')::int FROM harness.policies WHERE key = 'types.per_day'), 0) AS "perDay",
           ARRAY(SELECT key FROM harness.policies WHERE key = ANY(${Object.values(OWN_SWITCH)}::text[]) AND value = 'true'::jsonb) AS open`;
  const { open, ...rules } = r!;
  return { ...rules, off: KINDS.filter((k) => { const own = OWN_SWITCH[k]; return !!own && !open.includes(own); }) };
}

/** The kinds that move now. One a newer server put on the line, which this one cannot read, stays where it is too. */
const kindsOn = async (db: Db = sql): Promise<TypeKind[]> => { const { off } = await rulesNow(db); return KINDS.filter((k) => !off.includes(k)); };
/** A kind switched off on its way, or a country's drafts while the refill is off, wait where they stood: calls no agent has begun are taken apart, and the other questions in them are asked anew. */
async function holdBack(tx: Db, on: readonly TypeKind[], homeOn: boolean): Promise<void> {
  await tx`
    WITH gone AS (UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'A kind of question in it was switched off'
                   WHERE status = 'queued' AND id IN (SELECT job_id FROM harness.type_drafts WHERE state = ANY(${[...STEPS]}::text[]) AND (kind <> ALL(${[...on]}::text[]) OR (NOT ${homeOn} AND coalesce(said ->> 'home', '') <> ''))) RETURNING id)
    UPDATE harness.type_drafts SET job_id = NULL, answer = NULL WHERE job_id IN (SELECT id FROM gone)`;
}

/** A category the dailies draw from. (Of `categories c`.) */
const drawn = (db: Db) => db`(c.is_active AND NOT c.market_only AND NOT EXISTS (SELECT 1 FROM featured_categories fc WHERE fc.category_id = c.id))`;
/** Dailies that draw from one category only: a question of theirs goes there, or nobody would ever get it. */
async function homes(db: Db): Promise<Map<TypeKind, string[]>> {
  const rows = await db<Array<{ daily: string; ids: string[] }>>`
    SELECT challenge_type AS daily, ARRAY(SELECT c.id::text FROM categories c WHERE c.id::text IN (SELECT jsonb_array_elements_text(CASE jsonb_typeof(settings -> 'categoryIds') WHEN 'array' THEN settings -> 'categoryIds' ELSE '[]' END)) AND ${drawn(db)}) AS ids FROM daily_challenge_configs`;
  return new Map(KINDS.flatMap((k) => { const ids = rows.find((r) => r.daily === TYPE_KINDS[k].daily)?.ids ?? []; return ids.length ? [[k, ids]] : []; }));
}

/** What a person called bad, by question, and who said so. A bad translation that was put right since counts no more. */
const BAD_SHELVES = ['types', 'partner', 'stopped'];
async function badMarks(db: Db, ids?: readonly string[]): Promise<Map<string, string>> {
  const rows = await db<Array<{ id: string; by: string }>>`
    SELECT item_id AS id, min(member) AS by FROM harness.content_marks
     WHERE mark = 'bad' AND game IN ('daily-challenges', 'partner-games') AND shelf = ANY(${BAD_SHELVES}::text[]) AND NOT (settled_at IS NOT NULL AND reasons = ARRAY['language'])
       ${ids ? db`AND item_id = ANY(${[...ids]}::text[])` : db``} GROUP BY 1`;
  return new Map(rows.map((r) => [r.id, r.by]));
}

/** The names and titles of questions, without their other languages. `where` is about `questions q`. */
async function beforeOf(db: Db, where: ReturnType<Db>): Promise<Before[]> {
  const rows = await db<Array<{ id: string; kind: TypeKind; prompt: string | null; payload: unknown }>>`
    SELECT q.id, q.type AS kind, q.prompt ->> 'en' AS prompt, jsonb_strip_nulls(jsonb_build_object(
      'display_answer', p.payload -> 'display_answer' -> 'en', 'accepted_answers', p.payload -> 'accepted_answers', 'stat_label', p.payload -> 'stat_label' -> 'en',
      'team', p.payload -> 'team' -> 'en', 'opponent', p.payload -> 'opponent' -> 'en', 'match_label', p.payload -> 'match_label' -> 'en', 'date', p.payload -> 'date',
      'slots', (SELECT jsonb_agg(jsonb_build_object('name', x -> 'name' -> 'en')) FROM jsonb_array_elements(CASE WHEN q.type = 'missing_xi' AND jsonb_typeof(p.payload -> 'slots') = 'array' THEN p.payload -> 'slots' END) x),
      'start_tm_id', p.payload -> 'start_tm_id', 'target_tm_id', p.payload -> 'target_tm_id',
      'items', (SELECT jsonb_agg(jsonb_build_object('label', x -> 'label' -> 'en')) FROM jsonb_array_elements(CASE WHEN q.type = 'put_in_order' AND jsonb_typeof(p.payload -> 'items') = 'array' THEN p.payload -> 'items' END) x),
      'options', (SELECT jsonb_agg(jsonb_build_object('text', x -> 'text' -> 'en', 'is_correct', x -> 'is_correct')) FROM jsonb_array_elements(CASE WHEN q.type = 'imposter_multi_select' AND jsonb_typeof(p.payload -> 'options') = 'array' THEN p.payload -> 'options' END) x),
      'answer_groups', (SELECT jsonb_agg(jsonb_build_object('display', x -> 'display' -> 'en')) FROM jsonb_array_elements(CASE WHEN q.type = 'countdown_list' AND jsonb_typeof(p.payload -> 'answer_groups') = 'array' THEN p.payload -> 'answer_groups' END) x),
      'matchups', (SELECT jsonb_agg(jsonb_build_object('left_name', x -> 'left_name' -> 'en', 'right_name', x -> 'right_name' -> 'en')) FROM jsonb_array_elements(CASE WHEN q.type = 'high_low' AND jsonb_typeof(p.payload -> 'matchups') = 'array' THEN p.payload -> 'matchups' END) x))) AS payload
      FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.type = ANY(${KINDS}::text[]) AND ${where}`;
  const pace = pacer(8);
  const found: Before[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    found.push(asBefore(r.id, { kind: r.kind, prompt: r.prompt ?? '', payload: r.payload }));
    if ((i & 31) === 31) await pace();
  }
  await ready(found, pace);
  return found;
}

// ── what a day takes ───────────────────────────────────────────────────────

/** Tbilisi's date and hour now. */
const clock = (now: Date) => ({ day: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' }), hour: Number(now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Tbilisi', hour: '2-digit' })) });
/**
 * A draft that waits and that the line has not said no to as it reads now. One that players have had, or that the line
 * has never seen and somebody touched after it was written, was taken out by a person: it is not the line's to put back.
 * (Of `questions q`, its payload `p` and category `c`.)
 */
const waits = (db: Db, home: ReadonlyMap<TypeKind, readonly string[]>) => db`
  q.status = 'draft' AND q.visibility = 'public' AND q.ranked_eligible AND (q.type = ANY(${[...home.keys()]}::text[]) OR ${drawn(db)})
  AND (q.updated_at < q.created_at + interval '1 hour' OR EXISTS (SELECT 1 FROM harness.type_drafts t WHERE t.question_id = q.id))
  AND NOT EXISTS (SELECT 1 FROM daily_challenge_served_questions s WHERE s.question_id = q.id)
  AND NOT EXISTS (SELECT 1 FROM harness.type_drafts t WHERE t.question_id = q.id AND (t.state = ANY(${ON_THE_LINE}::text[])
        OR (NOT (t.state = 'dropped' AND t.updated_at < now() - make_interval(days => ${REST_DAYS})
                 AND (SELECT count(*) FROM harness.type_drafts o WHERE o.question_id = q.id AND o.state = 'dropped') < ${MOST_DROPS})
            AND t.seen_at >= greatest(q.updated_at, p.updated_at))))
  AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.item_id = q.id::text AND m.mark = 'bad' AND m.game IN ('daily-challenges', 'partner-games'))`;
async function needs(db: Db, home: ReadonlyMap<TypeKind, readonly string[]>): Promise<Need[]> {
  const plays = new Map((await db<Array<{ daily: string; n: number }>>`
    SELECT challenge_type AS daily, count(*)::int AS n FROM daily_challenge_completions WHERE challenge_day > (now() - interval '14 days')::date GROUP BY 1`).map((r) => [r.daily, r.n]));
  const stock = new Map((await db<Array<{ kind: string; live: number }>>`
    SELECT q.type AS kind, count(*)::int AS live FROM questions q JOIN categories c ON c.id = q.category_id
     WHERE q.type = ANY(${KINDS}::text[]) AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible AND ${drawn(db)} GROUP BY 1`).map((r) => [r.kind, r.live]));
  const waiting = new Map((await db<Array<{ kind: string; n: number }>>`
    SELECT q.type AS kind, count(*)::int AS n FROM questions q JOIN question_payloads p ON p.question_id = q.id JOIN categories c ON c.id = q.category_id
     WHERE q.type = ANY(${KINDS}::text[]) AND ${waits(db, home)} GROUP BY 1`).map((r) => [r.kind, r.n]));
  return KINDS.map((kind) => ({ kind, plays: plays.get(TYPE_KINDS[kind].daily) ?? 0, live: stock.get(kind) ?? 0, waiting: waiting.get(kind) ?? 0 }));
}

interface Waiting extends Stored { id: string; earlier: Array<{ state: string; words: string; before: Stored; after: J | null; touched: boolean }> | null }
/** Pure: whether the line has had its last word on a question as it reads now: it said no to these words, as they came or as they left, or came to nothing with all of it often enough. */
function known(draft: TypeDraft, rows: Waiting['earlier']): boolean {
  const [words, whole] = [wordsOf(draft), wholeOf(draft)];
  const said = (rows ?? []).filter((e) => e.state !== 'dropped');
  return said.some((e) => e.words === words || (e.after && wordsOf({ kind: draft.kind, prompt: e.after.prompt, payload: e.after.payload }) === words))
    || (rows ?? []).filter((e) => e.state === 'dropped' && wholeOf(e.before) === whole).length >= MOST_DROPS;
}

/** Pure: it came to nothing, and since then somebody had it in their hands and changed none of it: put in and taken out again, so the line keeps off. */
function byHand(draft: TypeDraft, rows: Waiting['earlier']): boolean {
  const whole = wholeOf(draft);
  return (rows ?? []).some((e) => e.state === 'dropped' && e.touched && wholeOf(e.before) === whole);
}

async function takeKind(tx: Db, kind: TypeKind, want: number, home: ReadonlyMap<TypeKind, readonly string[]>, before: Before[]): Promise<{ taken: number; stopped: number }> {
  let taken = 0;
  let stopped = 0;
  const looked: string[] = [];
  const pace = pacer(8);
  // What code refuses costs nothing, so the next one is looked at in its place.
  for (let round = 0; taken < want && round < 6; round += 1) {
    const rows = await tx<Waiting[]>`
      SELECT q.id, q.prompt, q.explanation, q.category_id, q.difficulty, p.payload,
             (SELECT jsonb_agg(jsonb_build_object('state', t.state, 'words', t.words, 'before', t.before, 'after', t.after, 'touched', greatest(q.updated_at, p.updated_at) > t.seen_at)) FROM harness.type_drafts t WHERE t.question_id = q.id) AS earlier
        FROM questions q JOIN question_payloads p ON p.question_id = q.id JOIN categories c ON c.id = q.category_id
       WHERE q.type = ${kind} AND q.id <> ALL(${looked}::uuid[]) AND ${waits(tx, home)} ORDER BY q.created_at DESC, q.id LIMIT ${(want - taken) * 2 + 5}`;
    if (rows.length === 0) break;
    for (const { id, earlier, ...stored } of rows) {
      if (taken >= want) break;
      await pace();
      looked.push(id);
      const draft: TypeDraft = { kind, difficulty: stored.difficulty, prompt: stored.prompt, payload: stored.payload };
      // Something else about it changed: it says the same, so the earlier word on it stands.
      if (known(draft, earlier)) { await tx`UPDATE harness.type_drafts SET seen_at = now() WHERE question_id = ${id}`; continue; }
      if (byHand(draft, earlier)) { await tx`UPDATE harness.type_drafts SET state = 'undone', undone_by = 'by hand', seen_at = now(), updated_at = now() WHERE question_id = ${id} AND state = 'dropped'`; continue; }
      const clean = cleaned(draft);
      const me = asBefore(id, clean);
      const twin = await findTwin(me, before, pace);
      const fault = shapeFaults(clean)[0] ?? (twin ? `The game has it already: “${twin.title.slice(0, 160)}”` : null);
      // Re-read and lock the policy switches right before inserting a draft so turning OFF stops intake atomically.
      const barrier = await rulesNow(tx, true);
      if (!barrier.on || barrier.off.includes(kind)) return { taken, stopped };
      await tx`
        INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, reason, said)
        VALUES (${id}, ${kind}, ${fault ? 'refused' : 'judge'}, ${wordsOf(draft)}, ${json(tx, stored)}, ${json(tx, { prompt: clean.prompt, payload: clean.payload })}, ${fault ?? ''}, ${json(tx, fault ? { code: true } : {})})`;
      if (fault) { stopped += 1; continue; }
      taken += 1;
      before.push(me);
    }
  }
  return { taken, stopped };
}

/**
 * The drafts HQ ordered for one country (harness.refill.ts) go to the same checkers, beside the day's own: the refill has its own
 * limits. What code refuses never costs a call. They stay what they are, questions of that country alone, all the way.
 */
async function takeOrdered(tx: Db): Promise<number> {
  const { on, off } = await rulesNow(tx, true);
  if (!on || !(await refillOn(tx, true))) return 0;
  const rows = await tx<Array<Stored & { id: string; kind: TypeKind; market: string; order: string }>>`
    SELECT q.id, q.type AS kind, q.prompt, q.explanation, q.category_id, q.difficulty, p.payload, o.market, o.id AS order
      FROM harness.refill_items i JOIN harness.refill_orders o ON o.id = i.order_id JOIN questions q ON q.id = i.question_id AND q.status = 'draft' AND q.visibility = 'local' JOIN question_payloads p ON p.question_id = q.id
     WHERE q.type <> ALL(${off}::text[]) AND NOT EXISTS (SELECT 1 FROM harness.type_drafts t WHERE t.question_id = q.id
             AND NOT (t.state = 'dropped' AND t.updated_at < now() - make_interval(days => ${REST_DAYS}) AND (SELECT count(*) FROM harness.type_drafts o WHERE o.question_id = q.id AND o.state = 'dropped') < ${MOST_DROPS})) ORDER BY i.created_at, q.id LIMIT 40`;
  if (rows.length === 0) return 0;
  const before = await beforeOf(tx, tx`(q.status = 'published' OR q.id IN (SELECT question_id FROM harness.type_drafts WHERE state = ANY(${OPEN}::text[]))) AND q.type = ANY(${[...new Set(rows.map((r) => r.kind))]}::text[])`);
  const pace = pacer(8);
  let taken = 0;
  for (const { id, kind, market, order, ...stored } of rows) {
    await pace();
    const clean = cleaned({ kind, difficulty: stored.difficulty, prompt: stored.prompt, payload: stored.payload });
    const me = asBefore(id, clean);
    const twin = await findTwin(me, before, pace);
    const fault = shapeFaults(clean)[0] ?? (twin ? `The game has it already: “${twin.title.slice(0, 160)}”` : null);
    await tx`
      INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, reason, said)
      VALUES (${id}, ${kind}, ${fault ? 'refused' : 'judge'}, ${wordsOf(clean)}, ${json(tx, stored)}, ${json(tx, { prompt: clean.prompt, payload: clean.payload })}, ${fault ?? ''}, ${json(tx, { home: market, order, ...(fault && { code: true }) })})`;
    if (fault) continue;
    taken += 1;
    before.push(me);
  }
  await event(tx, 'info', `Countries’ own: ${taken} of ${rows.length} ordered drafts go to the checkers`);
  return taken;
}

/** A country's own question is in the game: it is its country's from now on, and has the card a person takes it out by. */
async function fileFor(tx: Db, id: string, country: string, next: TypeDraft, said: J): Promise<void> {
  const daily = TYPE_KINDS[next.kind].daily;
  const facts = (said.facts ?? {}) as { model?: string };
  const passed = (key: string, detail: string) => ({ key, state: 'passed', detail });
  await tx`
    WITH it AS (SELECT why, quote, source_title, source_url FROM harness.refill_items WHERE question_id = ${id}), home AS (
      INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) SELECT ${daily}, ${country}, ${id}, it.why, now() FROM it ON CONFLICT DO NOTHING)
    INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, difficulty, all_passed, preview_en, preview_ka, proof, checks)
    SELECT ${daily}, ${country}, ${id}, ${next.difficulty}, true, harness.local_card_text(${json(tx, next.prompt)}, ${json(tx, next.payload)}, 'en'), harness.local_card_text(${json(tx, next.prompt)}, ${json(tx, next.payload)}, 'ka'),
           jsonb_build_object('quote', it.quote, 'sourceTitle', it.source_title, 'sourceUrl', it.source_url),
           ${json(tx, [passed('a', `The Fact Checker looked it up on the web${facts.model ? ` (${facts.model.slice(0, 60)})` : ''}`), passed('b', 'Another AI answered it blind')])}::jsonb || jsonb_build_object('key', 'c', 'state', 'passed', 'detail', it.why)
             || ${json(tx, [passed('d', 'Held against every question players are asked'), passed('e', 'is a guess'), passed('f', 'Written in 12 languages and checked'), passed('g', 'Typed in 12 languages by code')])}::jsonb
      FROM it ON CONFLICT DO NOTHING`;
}

/** The day this server last found too little, and how many it was asked for: it does not look again until one of them changes. */
let looked = '';

// ── into the game, and out of it ───────────────────────────────────────────

/** Pure: why a question that passed every step may not go in after all. The table may have changed while it was checked. */
export function stillFits(now: { status: string; visibility: string; ranked_eligible: boolean; whole: string } | undefined, was: { whole: string }, next: TypeDraft, bad: string | undefined, before: readonly Before[], id: string, country: string | null = null): { state: 'refused' | 'dropped'; reason: string } | null {
  if (bad) return { state: 'refused', reason: `${bad} called it bad` };
  const itsPlace = now && (country ? now.visibility === 'local' : now.visibility === 'public' && now.ranked_eligible);
  if (!now || now.status !== 'draft' || !itsPlace || now.whole !== was.whole) return { state: 'dropped', reason: 'Somebody changed it while it was being checked' };
  if (!questionPayloadSchema.safeParse(next.payload).success || shapeFaults(next).length > 0 || languageFaults(next).length > 0) return { state: 'dropped', reason: 'It does not fit its game as it came out' };
  const twin = before.find((b) => b.id !== id && sameQuestion(b, asBefore(id, next)));
  return twin ? { state: 'refused', reason: `The game has it already: “${twin.title.slice(0, 160)}”` } : null;
}

const model = (step: unknown) => String((step as J | undefined)?.model ?? '').slice(0, 80);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Validates `said.import_origin.target_category_id`: must exist, be live (`drawn`), and be drawn by this game. */
async function targetCategory(tx: Db, kind: TypeKind, raw: unknown): Promise<{ category: string | null; why: { state: 'refused'; reason: string } | null }> {
  if (typeof raw !== 'string' || !UUID.test(raw)) return { category: null, why: { state: 'refused', reason: 'Import target category is not a valid category ID' } };
  const [cat] = await tx<Array<{ id: string; open: boolean }>>`SELECT c.id::text AS id, ${drawn(tx)} AS open FROM categories c WHERE c.id = ${raw}::uuid`;
  if (!cat) return { category: null, why: { state: 'refused', reason: 'Import target category does not exist' } };
  if (!cat.open) return { category: null, why: { state: 'refused', reason: 'Import target category is not live for daily games' } };
  const [cfg] = await tx<Array<{ ids: string[] }>>`
    SELECT ARRAY(SELECT lower(x) FROM jsonb_array_elements_text(CASE jsonb_typeof(settings -> 'categoryIds') WHEN 'array' THEN settings -> 'categoryIds' ELSE '[]'::jsonb END) x) AS ids
      FROM daily_challenge_configs WHERE challenge_type = ${TYPE_KINDS[kind].daily}`;
  if (cfg && cfg.ids.length > 0 && !cfg.ids.includes(cat.id.toLowerCase())) {
    return { category: null, why: { state: 'refused', reason: `Import target category is not drawn by ${TYPE_KINDS[kind].name}` } };
  }
  return { category: cat.id, why: null };
}
/** A chain walked once more as the game walks it, on what it knows at this moment. */
async function chainFault(next: TypeDraft): Promise<ReturnType<typeof chainNow>> {
  const { men, between } = await passChainNow(next.payload as Parameters<typeof passChainNow>[0]);
  return chainNow(next, men, between);
}
async function publishOne(tx: Db, id: string): Promise<{ kind: TypeKind; out: boolean } | null> {
  const [row] = await tx<Row[]>`SELECT * FROM harness.type_drafts WHERE id = ${id} AND state = 'ready' FOR UPDATE`;
  // Asked for each one: somebody may switch it off while a hundred of them go in.
  const rules = await rulesNow(tx);
  if (!row || !rules.on || rules.off.includes(row.kind)) return null;
  // Judged by the fans of one country: only as that country's own, and only what the refill ordered for it. Never into everybody's game.
  const country = homeOf(row.said);
  if (country && (!(await refillOn(tx, true)) || !(await tx`SELECT 1 FROM harness.refill_items i JOIN harness.refill_orders o ON o.id = i.order_id AND o.market = ${country} WHERE i.question_id = ${row.question_id}`).length)) return null;
  const [q] = await tx<Array<Stored & { status: string; visibility: string; ranked_eligible: boolean }>>`
    SELECT q.status, q.visibility, q.ranked_eligible, q.prompt, q.explanation, q.category_id, q.difficulty, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id
     WHERE q.id = ${row.question_id} AND q.type = ${row.kind} FOR UPDATE OF q, p`;
  const next = draftOf(row);
  const bad = (await badMarks(tx, [row.question_id])).get(row.question_id);
  // What came into the game since the draft was compared with all of it.
  const before = await beforeOf(tx, tx`q.type = ${row.kind} AND q.status = 'published' AND q.updated_at > (SELECT created_at - interval '1 hour' FROM harness.type_drafts WHERE id = ${id})`);
  const twin = await findTwin(asBefore(row.question_id, next), before);
  const no = stillFits(q && { ...q, whole: wholeOf(q) }, { whole: wholeOf(row.before) }, next, bad, twin ? [twin] : [], row.question_id, country) ?? (row.kind === 'pass_chain' ? await chainFault(next) : null);
  const origin = row.said && typeof row.said.import_origin === 'object' && row.said.import_origin !== null ? row.said.import_origin as J : null;
  const hasTarget = origin !== null && origin.target_category_id !== undefined && origin.target_category_id !== null;
  let category: string | null = null;
  let categoryWhy: { state: 'refused' | 'dropped'; reason: string } | null = null;
  if (hasTarget) {
    const checked = await targetCategory(tx, row.kind, origin.target_category_id);
    category = checked.category;
    categoryWhy = checked.why;
  } else if (country) {
    category = q?.category_id ?? null;
  } else {
    const home = (await homes(tx)).get(row.kind);
    category = !q ? null : !home ? q.category_id : home.includes(q.category_id) ? q.category_id : home[0]!;
    const [open] = await tx<Array<{ yes: boolean }>>`SELECT EXISTS (SELECT 1 FROM categories c WHERE c.id = ${category} AND ${drawn(tx)}) AS yes`;
    if (!open!.yes) categoryWhy = { state: 'dropped', reason: 'No daily asks questions of its category now' };
  }
  // Players of the country type it in any of the languages; the reader has looked at the words, this at what the game takes.
  const typed = country && !no ? typedTrouble({ id: row.question_id, difficulty: next.difficulty, prompt: next.prompt as Record<string, string>, payload: next.payload as J }) : [];
  const why = no ?? categoryWhy ?? (typed.length ? { state: 'refused' as const, reason: `An answer of its own is not taken when typed: ${typed.slice(0, 3).join('; ')}`.slice(0, 400) } : null);
  // Read again and locked right before anything is written: switched off, the draft stays as it is, neither in the game nor refused.
  const barrier = await rulesNow(tx, true);
  if (!barrier.on || barrier.off.includes(row.kind)) return null;
  if (why) {
    await tx`UPDATE harness.type_drafts SET state = ${why.state}, said = said || '{"ended": "ready"}', reason = ${why.reason}, updated_at = now() WHERE id = ${id}`;
    return { kind: row.kind, out: true };
  }
  await tx`UPDATE question_payloads SET payload = ${json(tx, next.payload)} WHERE question_id = ${row.question_id}`;
  // A note that nobody checked is not shown.
  await tx`UPDATE questions SET status = 'published', prompt = ${json(tx, next.prompt)}, explanation = NULL, category_id = ${category} WHERE id = ${row.question_id}`;
  await tx`UPDATE harness.type_drafts SET state = 'published', before = ${json(tx, { prompt: q!.prompt, payload: q!.payload, explanation: q!.explanation, category_id: q!.category_id, difficulty: q!.difficulty } satisfies Stored)},
      after = ${json(tx, { prompt: next.prompt, payload: next.payload, category_id: category })}, published_at = now(), seen_at = now(), updated_at = now() WHERE id = ${id}`;
  if (country) {
    await fileFor(tx, row.question_id, country, next, row.said);
    return { kind: row.kind, out: false };
  }
  const item = asItem(next);
  const judge = (row.said.judge ?? {}) as { reasons?: string[]; right?: number | null; why?: string };
  await tx`
    INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, why, model)
    VALUES ('daily-challenges', 'types', ${row.question_id}, ${TYPE_KINDS[row.kind].name}, ${item.title.slice(0, 600)}, ${json(tx, item.lines)}, ${item.tags}::text[], ${isImported(row.said) ? IMPORTED_MAKER : DAILY_MAKER}, 'good', ${judge.reasons ?? []}::text[], ${judge.right ?? null}, ${judge.why ?? ''}, ${model(judge)})
    ON CONFLICT (game, shelf, item_id) DO UPDATE SET item_group = excluded.item_group, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
      verdict = excluded.verdict, reasons = excluded.reasons, right_share = excluded.right_share, doubt = '', why = excluded.why, model = excluded.model, read_at = now(), gone = false`;
  return { kind: row.kind, out: false };
}

/** Puts a question back as it was before the line published it (a chain is only put away), and takes it out of the partners' pools.
 *  Returns a refusal reason (leaving the question untouched) when `refuseCategoryDrift` is set and the current category no longer matches `after.category_id`. */
async function takeBack(
  tx: Db,
  row: Pick<Row, 'id' | 'question_id' | 'kind' | 'before' | 'after'> & { partner: PartnerRow[] | null },
  by: string,
  partnerOnly = false,
  refuseCategoryDrift = false,
): Promise<string | null> {
  if (partnerOnly) {
    if (row.partner?.length) await tx`
      UPDATE partner_content_pool p SET active = false FROM jsonb_to_recordset(${json(tx, row.partner)}::jsonb) AS r(slug text, game text)
       WHERE p.partner_slug = r.slug AND p.game_id = r.game AND p.question_id = ${row.question_id} AND p.source = 'bank_copy' AND p.active`;
    await tx`UPDATE harness.type_drafts SET partner = '[]', updated_at = now() WHERE id = ${row.id}`;
    return null;
  }
  const [now] = await tx<Array<{ prompt: unknown; payload: unknown; status: string; category_id: string }>>`
    SELECT q.prompt, q.status, q.category_id::text AS category_id, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${row.question_id} FOR UPDATE OF q, p`;
  const afterCategory = typeof row.after?.category_id === 'string' ? row.after.category_id : null;
  const categoryMatches = now
    ? (afterCategory !== null ? now.category_id === afterCategory : now.category_id === row.before.category_id)
    : true;
  if (refuseCategoryDrift && row.kind !== 'pass_chain' && now?.status === 'published' && !categoryMatches) {
    return afterCategory !== null
      ? `Category changed after publication (${now.category_id} != ${afterCategory}); refusing to undo and overwrite it.`
      : `Category differs from original (${now.category_id} != ${row.before.category_id}) with no recorded published category; refusing to undo and overwrite it.`;
  }
  if (row.partner?.length) await tx`
    UPDATE partner_content_pool p SET active = false FROM jsonb_to_recordset(${json(tx, row.partner)}::jsonb) AS r(slug text, game text)
     WHERE p.partner_slug = r.slug AND p.game_id = r.game AND p.question_id = ${row.question_id} AND p.source = 'bank_copy' AND p.active`;
  // A chain is asked for again with every name a player types: whoever has it in the day he was given plays it to its end.
  if (row.kind === 'pass_chain') await tx`UPDATE questions SET status = 'archived' WHERE id = ${row.question_id} AND status = 'published'`;
  // Whatever a person has changed since (prompt, payload, or category) is kept; the question leaves the game all the same.
  else if (now?.status === 'published' && wholeOf(now) === wholeOf(row.after ?? {}) && categoryMatches) {
    await tx`UPDATE question_payloads SET payload = ${json(tx, row.before.payload)} WHERE question_id = ${row.question_id}`;
    await tx`UPDATE questions SET status = 'draft', prompt = ${json(tx, row.before.prompt)}, explanation = ${row.before.explanation == null ? null : json(tx, row.before.explanation)}, category_id = ${row.before.category_id} WHERE id = ${row.question_id}`;
  } else if (now?.status === 'published') await tx`UPDATE questions SET status = 'draft' WHERE id = ${row.question_id}`;
  // One of a country's own: whoever has it in the set of today plays it to its end, and nobody gets it any more.
  const taken = await tx`UPDATE daily_home_items h SET out_at = now() FROM questions q WHERE q.id = h.question_id AND q.visibility = 'local' AND h.question_id = ${row.question_id} AND h.out_at IS NULL`;
  if (taken.count) await tx`UPDATE harness.local_desk_cards SET out_at = now(), updated_at = now() WHERE question_id = ${row.question_id} AND out_at IS NULL`;
  await tx`UPDATE harness.type_drafts SET state = 'undone', undone_by = ${by}, seen_at = now(), updated_at = now() WHERE id = ${row.id}`;
  return null;
}

interface PartnerRow { slug: string; game: string }
const PARTNER_GAME = new Map(Object.values(PARTNER_DAILY_RULES).map((r) => [r.questionType as string, r.gameId as PartnerDailyGameId]));

/** Which published questions to take out: these, a day's (Tbilisi), or all the line ever published. */
export interface Undo { ids?: string[]; day?: string; all?: boolean; /** They stay in the Daily Challenges and only leave the partner games. */ partnerOnly?: boolean }

export const dailyTypes = {
  /** What needs no agent, so it runs while HQ is paused too: a question somebody called bad leaves, and published ones reach the partner games. */
  async tidy(): Promise<{ out: number; shared: number }> {
    const out = await alone(async (tx) => {
      // A person took it out of the game some other way: it is not the line's any more.
      await tx`UPDATE harness.type_drafts d SET state = 'undone', undone_by = 'by hand', updated_at = now() FROM questions q WHERE q.id = d.question_id AND d.state = 'published' AND q.status <> 'published'`;
      const bad = await badMarks(tx);
      if (bad.size === 0) return 0;
      const rows = await tx<Array<Row & { partner: PartnerRow[] | null }>>`SELECT * FROM harness.type_drafts WHERE question_id::text = ANY(${[...bad.keys()]}::text[]) AND state = ANY(${ON_THE_LINE}::text[]) FOR UPDATE`;
      for (const r of rows) {
        const by = bad.get(r.question_id)!;
        if ((r.state as string) === 'published') await takeBack(tx, r, `${by} called it bad`);
        else await tx`UPDATE harness.type_drafts SET state = 'refused', said = said || jsonb_build_object('ended', state, 'person', true), reason = ${`${by} called it bad`}, job_id = NULL, answer = NULL, updated_at = now() WHERE id = ${r.id}`;
      }
      if (rows.length) await event(tx, 'info', `Daily Challenges: ${rows.length} out because somebody called them bad`);
      return rows.length;
    });
    return { out: out ?? 0, shared: await dailyTypes.share() };
  },

  /** Published ones that fit a partner's daily go into its pool. Only pools that take copies from the bank get any. */
  async share(): Promise<number> {
    if (!(await rulesNow()).partner) return 0;
    const pools = await sql<PartnerRow[]>`SELECT DISTINCT partner_slug AS slug, game_id AS game FROM partner_content_pool WHERE source = 'bank_copy' AND active`;
    const kinds = [...PARTNER_GAME.keys()];
    const rows = await sql<Array<BankRow & { row: string; kind: string; open: boolean }>>`
      SELECT d.id AS row, d.kind, q.id, q.prompt, p.payload, c.name AS category_name, ${drawn(sql)} AS open FROM harness.type_drafts d
        JOIN questions q ON q.id = d.question_id AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible JOIN question_payloads p ON p.question_id = q.id JOIN categories c ON c.id = q.category_id
       WHERE d.state = 'published' AND d.partner IS NULL AND d.kind = ANY(${kinds}::text[]) ORDER BY d.published_at LIMIT 200`;
    if (pools.length === 0 || rows.length === 0) return 0;
    let shared = 0;
    for (const game of new Set(rows.map((r) => PARTNER_GAME.get(r.kind)!))) {
      // Today's free set can be read without playing, so it would give a partner's questions away; those come tomorrow.
      const shown = new Set(await publicDailyQuestionIds(game));
      for (const r of rows.filter((x) => PARTNER_GAME.get(x.kind) === game && !shown.has(x.id))) {
        const fits = r.open && PARTNER_DAILY_RULES[game].snapshot(r) !== null;
        const to = fits ? pools.filter((p) => p.game === game) : [];
        shared += await sql.begin(async (t) => {
          const tx = t as unknown as Db;
          const [mine] = await tx`SELECT 1 FROM harness.type_drafts WHERE id = ${r.row} AND state = 'published' AND partner IS NULL FOR UPDATE`;
          if (!mine) return 0;
          const added = to.length ? await tx<PartnerRow[]>`
            INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source) SELECT s, ${game}, ${r.id}, 'bank_copy' FROM unnest(${to.map((p) => p.slug)}::text[]) AS s
            ON CONFLICT DO NOTHING RETURNING partner_slug AS slug, game_id AS game` : [];
          await tx`UPDATE harness.type_drafts SET partner = ${json(tx, added.map(({ slug, game: g }) => ({ slug, game: g })))}, updated_at = now() WHERE id = ${r.row}`;
          return added.length;
        }) as number;
      }
    }
    if (shared) await event(sql, 'info', `Partner games: ${shared} new questions from the Daily Challenges`);
    return shared;
  },

  /** What the finished jobs brought, one question at a time: OFF freezes drafts where they are (never advances or rejects disabled kinds). */
  async settle(): Promise<number> {
    const on = await kindsOn();
    if (on.length === 0) return 0;
    const rows = await sql<Row[]>`
      SELECT d.* FROM harness.type_drafts d JOIN harness.jobs j ON j.id = d.job_id WHERE d.state = ANY(${[...STEPS]}::text[]) AND d.kind = ANY(${on}::text[]) AND j.status IN ('done', 'failed', 'cancelled') ORDER BY d.updated_at LIMIT 200`;
    let settled = 0;
    const pace = pacer(8);
    for (const row of rows) {
      await pace();
      let move: Move;
      try {
        move = moved(onItsWay(row), row.answer);
      } catch (error) {
        logger.warn({ err: error, id: row.id, step: row.state }, 'Daily questions: an answer could not be read');
        move = moved(onItsWay(row), null);
      }
      // Re-read and lock the policy switches right before advancing/rejecting a draft so OFF freezes it atomically.
      settled += await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        const barrier = await rulesNow(tx, true);
        if (!barrier.on || barrier.off.includes(row.kind)) return 0;
        const res = await tx`
          UPDATE harness.type_drafts SET state = ${move.state}, after = ${json(tx, { prompt: move.draft.prompt, payload: move.draft.payload })}, said = ${json(tx, move.said)}, tries = ${move.tries}, lost = ${move.lost},
                 reason = ${move.reason}, answer = NULL, job_id = NULL, updated_at = now() WHERE id = ${row.id} AND job_id = ${row.job_id} AND state = ${row.state}`;
        return res.count;
      }) as number;
    }
    return settled;
  },

  /** Those that passed every step go into the game, each on its own. */
  async publish(): Promise<TypeKind[]> {
    const ready = await sql<Array<{ id: string }>>`SELECT id FROM harness.type_drafts WHERE state = 'ready' AND (coalesce(said ->> 'home', '') = '' OR (${await refillOn()} AND question_id IN (SELECT question_id FROM harness.refill_items))) AND kind = ANY(${await kindsOn()}::text[]) ORDER BY updated_at LIMIT 100`;
    const live: TypeKind[] = [];
    for (const { id } of ready) {
      // Two of them may ask the same, so they go in one after another, also with a second server at work.
      const done = await alone((tx) => publishOne(tx, id)).catch((error: unknown) => { logger.warn({ err: error, id }, 'Daily questions: one could not be published'); return null; });
      if (done && !done.out) live.push(done.kind);
    }
    if (live.length) await event(sql, 'info', `Daily Challenges: ${live.length} new questions are live (${tally(live)})`);
    return live;
  },

  /** The day's drafts, once a day: the kinds that are played most for what they have come first, the newest first. */
  async takeDay(rules: TypesRules, now: Date = new Date()): Promise<number> {
    const { day, hour } = clock(now);
    const asked = `${day}:${rules.perDay}:${rules.off.join()}`;
    if (hour < FROM_HOUR || looked === asked) return 0;
    const taken = await alone(async (tx) => {
      const fresh = await rulesNow(tx);
      if (!fresh.on) return 0;
      const [today] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.type_drafts WHERE NOT said ? 'code' AND NOT said ? 'home' AND ${notImportedDraftSql(tx)} AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${day}::date`;
      const left = fresh.perDay - today!.n;
      if (left <= 0) return 0;
      const home = await homes(tx);
      const shares = dayShares(left, (await needs(tx, home)).filter((n) => !fresh.off.includes(n.kind)));
      const bad = [...(await badMarks(tx)).keys()];
      const before = await beforeOf(tx, tx`(q.status = 'published' OR q.id::text = ANY(${bad}::text[]) OR q.id IN (SELECT question_id FROM harness.type_drafts WHERE state = ANY(${OPEN}::text[])))`);
      let n = 0;
      let stopped = 0;
      for (const kind of KINDS) if (shares[kind] > 0) {
        const got = await takeKind(tx, kind, shares[kind], home, before);
        n += got.taken;
        stopped += got.stopped;
      }
      if (n + stopped > 0) await event(tx, 'info', `Daily Challenges: ${n} drafts go to the checkers${stopped ? `, ${stopped} were stopped before that (asked before, or not in the shape of their game)` : ''}`);
      return n;
    });
    if (taken !== null) looked = asked;
    return taken ?? 0;
  },

  /** A job for every full call, and for a few that waited long enough or that nothing else is coming to. `lost`: also for those whose last job came to nothing. */
  async give(lost = true): Promise<number> {
    return (await alone(async (tx) => {
      const on = await kindsOn(tx);
      const homeOn = await refillOn(tx);
      await holdBack(tx, on, homeOn);
      // It counts as an answer that did not come, and any model may read it then. (Only one the agents did ask for and
      // had no account for: one that lay here while they were paused has not waited for a reader.)
      await tx`
        WITH stuck AS (UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = ${`No other model was free to read it within ${NO_READER_HOURS} hours`}
                        WHERE kind = 'types_read' AND status = 'queued' AND created_at < now() - make_interval(hours => ${NO_READER_HOURS}) AND error LIKE 'waiting for an account%' AND input -> 'wrote' <> '[]'::jsonb RETURNING id)
        UPDATE harness.type_drafts SET said = said || '{"anyone": true}' WHERE job_id IN (SELECT id FROM stuck)`;
      const rows = await tx<Array<Row & { waited: boolean }>>`
        SELECT *, updated_at < now() - make_interval(hours => ${WAIT_HOURS}) AS waited FROM harness.type_drafts WHERE state = ANY(${[...STEPS]}::text[]) AND kind = ANY(${on}::text[]) AND (${homeOn} OR coalesce(said ->> 'home', '') = '') ORDER BY created_at, id FOR UPDATE`;
      let jobs = 0;
      let live: Before[] | null = null;
      for (const [i, step] of STEPS.entries()) {
        const mine = rows.filter((r) => r.state === step && !r.job_id && (lost || r.lost === 0));
        const coming = rows.some((r) => STEPS.indexOf(r.state) < i || (r.state === step && (r.job_id || (!lost && r.lost > 0))));
        for (const { rows: waiting, full } of calls(step, mine.map((r) => ({ ...r, ...onItsWay(r) })), SIZES[step])) {
          if (!full && coming && !waiting.some((r) => r.waited)) continue;
          // The judge sees the closest live ones with each, to catch the same thing in quite other words.
          if (step === 'judge') live ??= await beforeOf(tx, tx`q.status = 'published' AND q.type = ANY(${[...new Set(mine.map((r) => r.kind))]}::text[])`);
          const input = await inputFor(step, waiting, live ?? []);
          const [job] = await tx<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, priority, max_attempts, input) VALUES (${`types_${step}`}, ${STEP_AGENT[step]}, ${PRIORITY}, 2, ${json(tx, input)}) RETURNING id`;
          await tx`UPDATE harness.type_drafts SET job_id = ${job!.id}, answer = NULL WHERE id = ANY(${waiting.map((r) => r.id)}::uuid[])`;
          jobs += 1;
        }
      }
      return jobs;
    })) ?? 0;
  },

  /** The loop's round. Off, freezes all drafts where they are without settling, taking, or publishing. */
  async runDue(now: Date = new Date()): Promise<{ settled: number; live: number; taken: number; jobs: number } | null> {
    const rules = await rulesNow();
    if (!rules.on) return null;
    const settled = await dailyTypes.settle();
    const live = (await dailyTypes.publish()).length;
    // A day that cannot be taken must not hold what is already on its way.
    const taken = await dailyTypes.takeDay(rules, now).catch((error: unknown) => { logger.warn({ err: error }, 'Daily questions: the drafts of the day could not be taken'); return 0; });
    const ordered = (await alone(takeOrdered).catch((error: unknown) => { logger.warn({ err: error }, 'Daily questions: what was ordered for the countries could not be taken'); return 0; })) ?? 0;
    const jobs = await dailyTypes.give();
    if (settled + live + taken + ordered + jobs > 0) logger.info({ settled, live, taken, ordered, jobs }, 'Daily questions maker');
    return { settled, live, taken: taken + ordered, jobs };
  },

  /** What an agent brought back goes to its next step at once. New drafts, and those whose job came to nothing, wait for the half-hour round: a short outage must not use up their tries. */
  async moveOn(): Promise<number> {
    if (!(await rulesNow()).on) return 0;
    const settled = await dailyTypes.settle();
    if (settled > 0) { await dailyTypes.publish(); await dailyTypes.give(false); }
    return settled;
  },

  /**
   * Takes published ones out in one step and puts the drafts back as they were. None of them is offered again. Out of the
   * partner games only: those not shared yet stay out of them too (`heldBack`). `note`: what a person has to know after it.
   */
  async undo(what: Undo, by: string): Promise<{ undone: number; heldBack: number; note: string; refused?: Array<{ id: string; reason: string }> }> {
    if (!what.all && !what.day && !what.ids?.length) throw new BadRequestError('Say which questions: ids, a day, or all.');
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
      const rows = await tx<Array<Row & { partner: PartnerRow[] | null }>>`
        SELECT * FROM harness.type_drafts WHERE state = 'published' ${what.partnerOnly ? tx`AND (partner IS NULL OR jsonb_array_length(partner) > 0)` : tx``}
          ${what.all ? tx`` : what.day ? tx`AND (published_at AT TIME ZONE 'Asia/Tbilisi')::date = ${what.day}::date` : tx`AND question_id = ANY(${what.ids!}::uuid[])`} FOR UPDATE`;
      if (rows.length === 0) throw new ConflictError('The Daily questions maker has published none of these.');
      const refused: Array<{ id: string; reason: string }> = [];
      let heldBack = 0;
      let undone = 0;
      for (const r of rows) {
        const reason = await takeBack(tx, r, by, what.partnerOnly, !what.partnerOnly);
        if (reason) {
          refused.push({ id: r.question_id, reason });
        } else if (what.partnerOnly && r.partner === null) {
          heldBack += 1;
        } else {
          undone += 1;
        }
      }
      if (undone + heldBack > 0) {
        await event(tx, 'warn', `Daily Challenges: ${by} took ${undone} of the maker’s questions out of ${what.partnerOnly ? `the partner games${heldBack ? ` and kept ${heldBack} from getting there` : ''}` : 'the game'}`);
      }
      return {
        undone,
        heldBack,
        note: !what.partnerOnly && undone > 0 ? GUESTS_TODAY : '',
        ...(refused.length ? { refused } : {}),
      };
    }) as Promise<{ undone: number; heldBack: number; note: string; refused?: Array<{ id: string; reason: string }> }>;
  },

  /** How many of each kind wait, are being checked, went in and were turned down, for the stock page. */
  async byKind(db: typeof sql = sql): Promise<Map<string, { waiting: number; checking: number; live: number; imported: number; refused: number; lastLive: Date | null }>> {
    const home = await homes(db);
    const rows = await db<Array<{ kind: string; checking: number; live: number; imported: number; refused: number; last: Date | null }>>`
      SELECT kind,
             count(*) FILTER (WHERE ${notImportedDraftSql(db)} AND state = ANY(${OPEN}::text[]))::int AS checking,
             count(*) FILTER (WHERE ${notImportedDraftSql(db)} AND state = 'published')::int AS live,
             count(*) FILTER (WHERE NOT (${notImportedDraftSql(db)}) AND state = 'published')::int AS imported,
             count(*) FILTER (WHERE ${notImportedDraftSql(db)} AND state = 'refused')::int AS refused,
             max(published_at) FILTER (WHERE ${notImportedDraftSql(db)} AND state = 'published') AS last
        FROM harness.type_drafts GROUP BY 1`;
    const by = new Map(rows.map((r) => [r.kind, r]));
    return new Map((await needs(db, home)).map((n) => { const r = by.get(n.kind); return [n.kind, { waiting: n.waiting, checking: r?.checking ?? 0, live: r?.live ?? 0, imported: r?.imported ?? 0, refused: r?.refused ?? 0, lastLive: r?.last ?? null }]; }));
  },
};

/** Pure: the switches of the kinds in a call beside the maker's own: the agent asks for them once more before it begins. */
const switchesOf = (rows: readonly Row[]): J => { const keys = [...new Set(rows.flatMap((r) => OWN_SWITCH[r.kind] ?? []))]; return keys.length ? { switches: keys } : {}; };
/** Pure: what the agent of a step gets, slicing nearest-neighbour search with pacer() so judge batches never block a game server. */
async function inputFor(step: Step, rows: readonly Row[], live: readonly Before[]): Promise<J> {
  if (step === 'judge') {
    const pace = pacer(8);
    const items: Array<{ id: string; draft: TypeDraft; near: readonly Before[]; home: string | null }> = [];
    for (const r of rows) {
      const draft = draftOf(r);
      const near = await nearestSliced(asBefore(r.question_id, draft), live, 3, pace);
      items.push({ id: r.id, draft, near, home: homeOf(r.said) });
    }
    return { ...switchesOf(rows), ...judgeInput(items) };
  }
  const input: J = { game: 'daily-challenges', items: rows.map((r) => ({ id: r.id, ...askFor(onItsWay(r)) })), ...switchesOf(rows) };
  // Who wrote these words, translator or reader, must not be the one who checks them. (The same for all of a call: `calls`.)
  return step === 'read' ? { ...input, wrote: writersOf(rows[0]!.said) } : input;
}
