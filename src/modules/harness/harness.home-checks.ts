import { ValidationError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { contentHash } from '../room/content-checks.js';
import { CHECKERS, pairTrouble } from './harness.content-care.js';
import { HOME_GAMES, NEEDS_SEARCH, isHomeGame, lettersTrouble, linesOf, seenOf, statesOf, shownOf, typedTrouble, type CheckRow, type HomeGame, type HomeQuestion, type Point, type State, type ReadLine, type ReadPart } from './harness.home-checks.rules.js';
import { closedQuestion } from './harness.question-repairs.js';
import { gaveWay } from './harness.rounds.js';

// The checks of the home items (daily_home_items), kept a point at a time (harness.home_item_checks). Whoever checks
// something, an agent, a script or a person, hands it in here; the letters and the typed answers are checked here. An
// item whose every point is passed for its text of now is ready, and only a ready one reaches a player. The points look at the
// English, the level, the letters and the typed answers. What none of them looks at (the clue, a score, a shirt number, the
// other languages) has to be covered too, by a check made on exactly that; and all that was checked is written down beside the
// item (`checked`): on the gate 'spot_check' anything else is closed.

type Db = typeof sql;
const READ_MS = 30_000;
const LOAD_MS = 120_000;
/** A hand-in is read in pieces: a line-up in twelve languages is long. */
const PIECE = 200;
export const BY_CODE = 'code';
const BY_PERSON = /^person:/;
const byPerson = (id: string) => `person:${id}`.slice(0, 80);
/** What a person's word replaced. */
export interface ReadBefore { check: Record<string, unknown> | null; items: Array<{ market: string; checked: Parts | null }> }

export interface NewCheck {
  game: string; questionId: string; point: Point;
  /** For point c only. */
  market?: string;
  passed: boolean; by: string; guess?: boolean; note?: string | null; url?: string | null;
  /** seenOf the text it was made on. */
  seen: string;
  /** Parts.v of the question it was made on (HomeItemShown.whole): it counts for that very question, and for nothing once that is another one. */
  whole: string;
}
export interface NewItem { game: string; market: string; questionId: string; why: string }
export interface Saved { saved: number; /** Made on another text than today's. */ old: number; unknown: number }
/** harness.local_parts: `v` all of a question, `w` its words in every language, `c` its clue, `r` whatever else a player reads. */
interface Parts { v: string; w: string; c: string | null; r: string }
type Read = HomeQuestion & { parts: Parts };
type Check = CheckRow & { covers: Parts | null };
interface ItemRow extends Read { game: HomeGame; market: string; ready: boolean }

const GAMES = Object.keys(HOME_GAMES);

/** Why a question is neither live nor taken out. */
export interface Held {
  /** `said`: a check found it wrong. `checkers`: its words were changed since it passed, and both checkers have to call them right. `changed`: something else was. `unfinished`: it has not passed yet. */
  why: 'said' | 'doubt' | 'checkers' | 'changed' | 'unfinished';
  /** What the check found, in English. */
  said: string[];
  /** Only for a clue or a fact, where one person's word is all it lacks: which text that word is for, and all that nobody has checked, to be read. */
  read?: { whole: string; parts: Array<{ part: ReadPart; lines: ReadLine[] }> };
}

/** `own`: also those made for one country alone. They passed the question line, not these points. */
async function questionsOf(db: Db, ids: readonly string[], own = false, late = () => undefined): Promise<Map<string, Read>> {
  const found = new Map<string, Read>();
  for (let i = 0; i < ids.length; i += PIECE) {
    const rows = await db<Read[]>`
      SELECT q.id, q.difficulty, q.prompt, qp.payload, harness.local_parts(q.id) AS parts FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
       WHERE q.id = ANY(${db.array(ids.slice(i, i + PIECE))}::uuid[]) AND q.status = 'published' AND (q.visibility = 'public' AND q.ranked_eligible OR ${own} AND q.visibility = 'local')`;
    late();
    for (const row of rows) found.set(row.id, row);
  }
  return found;
}

/** An approval has to say what it rests on. */
function weigh(c: NewCheck): string | null {
  if (!isHomeGame(c.game) || !(HOME_GAMES[c.game].points as readonly Point[]).includes(c.point)) return `${c.game} has no point ${c.point}`;
  if ((c.point === 'c') !== Boolean(c.market)) return 'point c, and only c, is about one country';
  if (c.passed && c.point === 'a' && !c.url && !c.note?.trim()) return 'point a needs its page or its record';
  if (c.guess && c.point !== 'e') return 'only a level can be a guess';
  if (c.by === BY_CODE) return 'code hands in nothing from outside';
  if (!/^[0-9a-f]{32}$/.test(c.whole ?? '')) return 'a check has to say which text it is about (whole)';
  return null;
}

const checkKey = (c: { game: string; questionId: string; point: string; market?: string }) => `${c.game}|${c.questionId}|${c.point}|${c.market ?? ''}`;
/** Each for the question it was made on, asked in the very statement that writes it down. Returns those that still were, by their key. */
async function write(db: Db, rows: ReadonlyArray<NewCheck>): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const written = await db<Array<{ game: string; id: string; point: string; market: string }>>`
    INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen, covers)
    SELECT r.game, r.question_id, r.point, r.market, r.passed, r.checked_by, r.guess, r.note, r.url, r.seen, CASE WHEN r.checked_by <> ${BY_CODE} THEN x.parts END
      FROM jsonb_to_recordset(${db.json(rows.map((c) => ({
    game: c.game, question_id: c.questionId, point: c.point, market: c.market ?? '', passed: c.passed, checked_by: c.by, guess: c.guess ?? false,
    note: c.note?.trim().slice(0, 600) || null, url: c.url ?? null, seen: c.seen, whole: c.whole,
  })))}::jsonb) AS r (game text, question_id uuid, point text, market text, passed boolean, checked_by text, guess boolean, note text, url text, seen text, whole text)
      CROSS JOIN LATERAL (SELECT harness.local_parts(r.question_id) AS parts) x WHERE x.parts ->> 'v' = r.whole
    ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
      SET passed = EXCLUDED.passed, checked_by = EXCLUDED.checked_by, guess = EXCLUDED.guess, note = EXCLUDED.note, url = EXCLUDED.url, seen = EXCLUDED.seen, covers = EXCLUDED.covers, checked_at = now()
    RETURNING challenge_type AS game, question_id AS id, point, market`;
  return new Set(written.map((w) => checkKey({ ...w, questionId: w.id })));
}

/** Points f and g of these questions. What a person decided on the same text stays. */
async function byCode(db: Db, items: ReadonlyArray<{ game: HomeGame; question: Read }>, had: ReadonlyMap<string, Check[]>): Promise<void> {
  const rows: NewCheck[] = [];
  const undone: Array<{ game: string; questionId: string }> = [];
  for (const { game, question } of items) {
    for (const [point, trouble] of [['f', lettersTrouble], ['g', typedTrouble]] as const) {
      if (!(HOME_GAMES[game].points as readonly Point[]).includes(point)) continue;
      const seen = seenOf(point, question);
      if (!seen) continue;
      const kept = had.get(`${game}|${question.id}`)?.find((c) => c.point === point && c.seen === seen);
      if (kept && (BY_PERSON.test(kept.checked_by) || kept.checked_by === BY_CODE)) continue;
      const found = trouble(question);
      if (found.length > 0) rows.push({ game, questionId: question.id, point, passed: false, by: BY_CODE, note: found.slice(0, 8).join('; '), seen, whole: question.parts.v });
      else if (point === 'g' && NEEDS_SEARCH.has(game)) { if (!kept) undone.push({ game, questionId: question.id }); } else rows.push({ game, questionId: question.id, point, passed: true, by: BY_CODE, seen, whole: question.parts.v });
    }
  }
  await write(db, rows);
  // A list that is typed well now, and failed on an older text: nobody has searched it yet.
  if (undone.length > 0) {
    await db`DELETE FROM harness.home_item_checks c USING jsonb_to_recordset(${db.json(undone)}::jsonb) AS u (game text, "questionId" uuid)
              WHERE c.challenge_type = u.game AND c.question_id = u."questionId" AND c.point = 'g' AND NOT c.passed AND c.checked_by = ${BY_CODE}`;
  }
}

const LEVELS = ['easy', 'medium', 'hard'];
/**
 * Pure: whether point e was passed for this very question on another level. Its check names the level it was made on, so one
 * that players' answers moved (harness.labels.ts), or that was moved back, would stay unchecked for good.
 */
export const passedOnAnotherLevel = (question: HomeQuestion, checks: readonly CheckRow[]): boolean => {
  const e = checks.find((c) => c.point === 'e' && c.passed);
  return !!e && e.seen !== seenOf('e', question) && LEVELS.some((difficulty) => e.seen === seenOf('e', { ...question, difficulty }));
};
/** Point e of those whose level the count of players' answers changed. One a person changed by hand is for the checkers. */
async function byPlayers(db: Db, items: ReadonlyArray<{ game: HomeGame; question: Read }>, had: ReadonlyMap<string, Check[]>): Promise<void> {
  const moved = items.filter(({ game, question }) => passedOnAnotherLevel(question, had.get(`${game}|${question.id}`) ?? []));
  if (moved.length === 0) return;
  const said = new Map((await db<Array<{ id: string; now: string; before: string | null; n: number; ok: number }>>`
    SELECT DISTINCT ON (question_id) question_id AS id, now, question_was AS before, answers::int AS n, right_count::int AS ok FROM harness.label_changes
     WHERE question_id = ANY(${db.array(moved.map((m) => m.question.id))}::uuid[]) ORDER BY question_id, id DESC`).map((r) => [r.id, r]));
  await write(db, moved.flatMap(({ game, question }): NewCheck[] => {
    const last = said.get(question.id);
    if (!last) return [];
    const counted = last.now === question.difficulty;
    if (!counted && last.before !== question.difficulty) return [];
    return [{ game, questionId: question.id, point: 'e', passed: true, by: 'players', guess: !counted, note: counted ? `${last.ok} of ${last.n} players solved it` : 'The level from before the count, put back', seen: seenOf('e', question)!, whole: question.parts.v }];
  }));
}

async function checksOf(db: Db, ids: readonly string[]): Promise<Map<string, Check[]>> {
  const of = new Map<string, Check[]>();
  const rows = await db<Array<Check & { game: string; id: string }>>`
    SELECT challenge_type AS game, question_id AS id, point, market, passed, guess, seen, note, checked_by, covers FROM harness.home_item_checks WHERE question_id = ANY(${db.array([...ids])}::uuid[])`;
  for (const { game, id, ...c } of rows) of.set(`${game}|${id}`, [...(of.get(`${game}|${id}`) ?? []), c]);
  return of;
}

async function itemsOf(db: Db, ids?: readonly string[], late?: () => undefined): Promise<ItemRow[]> {
  const rows = await db<Array<{ game: HomeGame; market: string; id: string; ready: boolean }>>`
    SELECT challenge_type AS game, market, question_id AS id, ready_at IS NOT NULL AS ready FROM daily_home_items
     WHERE out_at IS NULL AND challenge_type = ANY(${db.array(GAMES)}::text[]) ${ids ? db`AND question_id = ANY(${db.array([...ids])}::uuid[])` : db``}`;
  const questions = await questionsOf(db, [...new Set(rows.map((r) => r.id))], false, late);
  return rows.flatMap((r) => { const q = questions.get(r.id); return q ? [{ ...r, ...q }] : []; });
}

/** Which of these questions both checkers of the Question Checker called right as they read now, in every language. It asks an edited one again at night. */
async function agreedOn(db: Db, questions: ReadonlyArray<HomeQuestion & { category_id: string }>): Promise<Set<string>> {
  const said = await db<Array<{ id: string; checker: string; model: string | null; hash: string }>>`
    SELECT item_id AS id, checker, model, content_hash AS hash FROM content_checks WHERE game = 'bank' AND verdict = 'ok' AND checker <> 'person' AND item_id = ANY(${questions.map((q) => q.id)}::text[])`;
  return new Set(questions.filter((q) => {
    const words = closedQuestion({ category_id: q.category_id, prompt: q.prompt ?? {}, options: q.payload.options as never });
    const hash = words && contentHash({ ...words });
    const now = said.filter((c) => c.id === q.id && c.hash === hash);
    return now.length === CHECKERS.length && !pairTrouble(now);
  }).map((q) => q.id));
}

/**
 * Pure: whether what no point looks at is as it was when somebody or a script checked the facts (`had`: or when it came in, all of
 * it checked). `agreed`: the Question Checker read every language of it since.
 */
export function covered(now: Parts, checks: readonly Check[], agreed: boolean, had: Parts | null = null): boolean {
  return uncovered(now, checks, agreed, had).length === 0;
}
/** Pure: which parts of it no check was made on as they are now. */
function uncovered(now: Parts, checks: readonly Check[], agreed: boolean, had: Parts | null): Array<ReadPart | 'words'> {
  const by = (points: readonly Point[]) => [...(had ? [had] : []), ...checks.filter((c) => c.passed && c.covers && points.includes(c.point)).map((c) => c.covers!)];
  const facts = by(['a', 'b']);
  return [
    ...(agreed || by(['a', 'b', 'f']).some((c) => c.w === now.w) ? [] : ['words' as const]),
    ...(now.c === null || facts.some((c) => c.c === now.c) ? [] : ['clue' as const]),
    ...(facts.some((c) => c.r === now.r) ? [] : ['facts' as const]),
  ];
}

/** The questions of the question line ('local') that were changed: they are open again once all of the new text is covered, and its letters are in order. All of them each time, so none waits behind another. */
async function checkedAgain(db: Db, late: () => undefined, ids?: readonly string[]): Promise<number> {
  type Row = Read & { game: string; market: string; category_id: string; had: Parts | null };
  let done = 0;
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows = await db<Row[]>`
      SELECT h.challenge_type AS game, h.market, h.checked AS had, q.id, q.difficulty, q.prompt, q.category_id, p.payload, x.parts
        FROM daily_home_items h JOIN questions q ON q.id = h.question_id AND q.visibility = 'local' AND q.status = 'published' JOIN question_payloads p ON p.question_id = q.id
        CROSS JOIN LATERAL (SELECT harness.local_parts(q.id) AS parts) x
       WHERE h.question_id > ${after}::uuid ${ids ? db`AND h.question_id = ANY(${db.array([...ids])}::uuid[])` : db``} AND h.out_at IS NULL AND h.checked ->> 'v' IS DISTINCT FROM x.parts ->> 'v' ORDER BY h.question_id LIMIT ${PIECE}`;
    late();
    const agreed = await agreedOn(db, rows);
    const checks = await checksOf(db, rows.map((r) => r.id));
    const right = rows.filter((r) => covered(r.parts, checks.get(`${r.game}|${r.id}`) ?? [], agreed.has(r.id), r.had) && lettersTrouble(r).length === 0);
    if (right.length > 0) {
      done += (await db`
        UPDATE daily_home_items h SET checked = r.parts FROM jsonb_to_recordset(${db.json(right.map(({ game, market, id, parts }) => ({ game, market, id, parts })) as never)}::jsonb) AS r (game text, market text, id uuid, parts jsonb)
         WHERE h.challenge_type = r.game AND h.market = r.market AND h.question_id = r.id`).count;
    }
    if (rows.length < PIECE) return done;
    after = rows.at(-1)!.id;
  }
}

/** Checks by code what is new, then writes which items are ready. */
async function settle(db: Db, ids?: readonly string[], late: () => undefined = () => undefined): Promise<{ items: number; ready: number }> {
  const items = await itemsOf(db, ids, late);
  const all = [...new Set(items.map((i) => i.id))];
  const once = new Map(items.map((i) => [`${i.game}|${i.id}`, { game: i.game, question: i }]));
  const had = await checksOf(db, all);
  await byCode(db, [...once.values()], had);
  await byPlayers(db, [...once.values()], had);
  late();
  const checks = await checksOf(db, all);
  const passed = items.filter((i) => statesOf(i.game, i.market, i, checks.get(`${i.game}|${i.id}`) ?? []).every((s) => s.state === 'passed'));
  // Asked only where the words were changed since the checks: few.
  const changed = passed.filter((i) => i.payload.type === 'mcq_single' && !covered(i.parts, checks.get(`${i.game}|${i.id}`) ?? [], false));
  const agreed = changed.length ? await agreedOn(db, (await db<Array<{ id: string; category_id: string }>>`SELECT id, category_id FROM questions WHERE id = ANY(${db.array([...new Set(changed.map((i) => i.id))])}::uuid[])`)
    .map((c) => ({ ...changed.find((i) => i.id === c.id)!, ...c }))) : new Set<string>();
  const good = new Set(passed.filter((i) => covered(i.parts, checks.get(`${i.game}|${i.id}`) ?? [], agreed.has(i.id))));
  const ready = items.map((i) => ({ game: i.game, market: i.market, id: i.id, parts: i.parts, ready: good.has(i) }));
  late();
  await db`
    UPDATE daily_home_items h SET ready_at = CASE WHEN r.ready THEN coalesce(h.ready_at, now()) END, checked = CASE WHEN r.ready THEN r.parts END
      FROM jsonb_to_recordset(${db.json(ready as never)}::jsonb) AS r (game text, market text, id uuid, parts jsonb, ready boolean)
     WHERE h.challenge_type = r.game AND h.market = r.market AND h.question_id = r.id
       AND ((h.ready_at IS NOT NULL) <> r.ready OR h.checked IS DISTINCT FROM CASE WHEN r.ready THEN r.parts END)`;
  // One of the question line ('local') has passed that line's checks and has none here: it is ready while it is in the bank. So
  // it is again after a server from before, or a day out of the bank, took that away.
  await db`
    UPDATE daily_home_items h SET ready_at = now()
      FROM questions q WHERE q.id = h.question_id AND q.visibility = 'local' AND q.status = 'published' AND h.ready_at IS NULL AND h.out_at IS NULL ${ids ? db`AND h.question_id = ANY(${db.array([...ids])}::uuid[])` : db``}`;
  // A question that was taken away or hidden since is no home item any more.
  await db`
    UPDATE daily_home_items h SET ready_at = NULL
     WHERE h.ready_at IS NOT NULL ${ids ? db`AND h.question_id = ANY(${db.array([...ids])}::uuid[])` : db``}
       AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.id = h.question_id AND q.status = 'published' AND (q.visibility = 'local' OR (q.visibility = 'public' AND q.ranked_eligible)))`;
  // A card that missed a change of its question (its trigger never holds up the change): nobody could approve it.
  await db`
    UPDATE harness.local_desk_cards c SET preview_en = t.en, preview_ka = t.ka, updated_at = now()
      FROM (SELECT q.id, harness.local_card_text(q.prompt, p.payload, 'en') AS en, harness.local_card_text(q.prompt, p.payload, 'ka') AS ka FROM questions q JOIN question_payloads p ON p.question_id = q.id
             WHERE q.id IN (SELECT question_id FROM harness.local_desk_cards WHERE out_at IS NULL) ${ids ? db`AND q.id = ANY(${db.array([...ids])}::uuid[])` : db``}) t
     WHERE c.question_id = t.id AND (c.preview_en <> t.en OR c.preview_ka <> t.ka)`;
  return { items: items.length, ready: ready.filter((r) => r.ready).length };
}

export interface HomeItemShown extends ReturnType<typeof shownOf> { id: string; /** What a check of it hands back as `whole`. */ whole: string; level: string; /** The page that says it. */ page: string | null; points: ReturnType<typeof statesOf> }
export interface HomeChecksLine {
  game: HomeGame; market: string; items: number;
  /** Every point passed. */
  ready: number;
  /** No point failed, some not done. */
  open: number;
  /** Of the ready and open ones: how many are not hard. */
  readySoft: number; openSoft: number;
  points: Partial<Record<Point, Record<State, number> & { guessed: number }>>;
}

async function save(db: Db, checks: readonly NewCheck[]): Promise<Saved> {
  const wrong = checks.map(weigh).find((w) => w !== null);
  if (wrong) throw new ValidationError(wrong);
  const ids = [...new Set(checks.map((c) => c.questionId))];
  const questions = await questionsOf(db, ids, true);
  const known = checks.filter((c) => questions.has(c.questionId));
  const now = known.filter((c) => seenOf(c.point, questions.get(c.questionId)!) === c.seen && c.whole === questions.get(c.questionId)!.parts.v);
  const refused = now.find((c) => c.point === 'g' && c.passed && typedTrouble(questions.get(c.questionId)!).length > 0);
  if (refused) throw new ValidationError(`Point g of ${refused.questionId} cannot pass: an answer of its own is refused when typed`);
  // The same point handed in twice: the later one counts.
  const last = [...new Map(now.map((c) => [checkKey(c), c])).values()];
  // One that was changed between the reading above and the writing is an old one too, however often it was handed in.
  const written = await write(db, last);
  const saved = now.filter((c) => written.has(checkKey(c))).length;
  await settle(db, ids);
  return { saved, old: known.length - saved, unknown: checks.length - known.length };
}

/** Pure: whether it had passed once, as one text: so it was written down (`had`), or each point that is handed in was passed, those about the facts on the same ones. */
function passedOnce(game: HomeGame, market: string, checks: readonly Check[], had: Parts | null): boolean {
  if (had) return true;
  const handed = HOME_GAMES[game].points.filter((p) => p !== 'f' && (p !== 'g' || NEEDS_SEARCH.has(game)));
  const passed = handed.map((point) => checks.find((c) => c.passed && c.point === point && c.market === (point === 'c' ? market : '')));
  return passed.every(Boolean) && new Set(passed.filter((c) => c!.point !== 'e' && c!.point !== 'g').map((c) => c!.seen)).size === 1;
}

type HeldRow = Read & { game: HomeGame; market: string; category_id: string; explanation: Record<string, string> | null; own: boolean; had: Parts | null; doubt: boolean };
/** Why each of these questions of one country is not live. For those that are not taken out, and that no player gets. */
async function heldOf(db: Db, market: string, items: ReadonlyArray<{ game: string; id: string }>): Promise<Map<string, Held>> {
  if (items.length === 0) return new Map();
  // Its words and its hashes in one look: what is shown is what is signed.
  const rows = await db<HeldRow[]>`
    SELECT h.challenge_type AS game, h.market, h.checked AS had, q.id, q.difficulty, q.prompt, q.explanation, q.category_id, q.visibility = 'local' AS own, p.payload, harness.local_parts(q.id) AS parts, harness.question_in_doubt(q.id) AS doubt
      FROM daily_home_items h JOIN questions q ON q.id = h.question_id AND q.status = 'published' JOIN question_payloads p ON p.question_id = q.id
     WHERE h.market = ${market} AND h.out_at IS NULL AND h.question_id = ANY(${db.array(items.map((i) => i.id))}::uuid[])`;
  const wanted = rows.filter((r) => items.some((i) => i.id === r.id && i.game === r.game));
  const agreed = await agreedOn(db, wanted.filter((r) => r.payload.type === 'mcq_single'));
  const checks = await checksOf(db, wanted.map((r) => r.id));
  return new Map(wanted.map((r): [string, Held] => {
    const mine = checks.get(`${r.game}|${r.id}`) ?? [];
    // Those of the question line passed that line, not these points.
    const states = r.own ? [] : statesOf(r.game, market, r, mine);
    const letters = lettersTrouble(r);
    const said = [...states.filter((s) => s.state === 'failed').map((s) => s.note ?? ''), ...(r.own ? letters : [])].filter(Boolean).slice(0, 5);
    if (said.length > 0 || states.some((s) => s.state === 'failed')) return [r.id, { why: 'said', said }];
    if (r.doubt) return [r.id, { why: 'doubt', said: [] }];
    const parts = uncovered(r.parts, mine, agreed.has(r.id), r.own ? r.had : null);
    // The letters and the typed answers are looked at by code the moment somebody hands a check in.
    const byCodeAlone = (point: Point) => (point === 'f' && letters.length === 0) || (point === 'g' && !NEEDS_SEARCH.has(r.game) && typedTrouble(r).length === 0);
    const enough = states.every((s) => s.point === 'a' || s.state === 'passed' || byCodeAlone(s.point));
    if ((parts.length === 0 && enough) || !passedOnce(r.game, market, mine, r.had)) return [r.id, { why: 'unfinished', said: [] }];
    if (parts.includes('words')) return [r.id, { why: enough && r.payload.type === 'mcq_single' ? 'checkers' : 'changed', said: [] }];
    const read = parts.filter((p) => p !== 'words').map((part) => ({ part, lines: linesOf(part, r) }));
    return [r.id, { why: 'changed', said: [], ...(enough && { read: { whole: r.parts.v, parts: read } }) }];
  }));
}

/** Georgia time: after the content jobs of the night, before people play. */
const HOURS = { from: 5, to: 9 };
/** A look takes about a second. One that takes this long, both its rounds together, is stopped, and nothing of the round it is in stays. */
const ROUND_MS = 60_000;
const SETTLED_ON = 'home-checks.settled_on';
/** One server at a time, the others leave it to that one. `late` ends a round that takes too long. */
const round = <T>(end: number, work: (db: Db, late: () => undefined) => Promise<T>): Promise<T | null> => withStatementTimeout(async (tx) => {
  const db = tx as unknown as Db;
  const [lock] = await db<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('home-checks.round')) AS got`;
  const late = () => { if (Date.now() > end) throw new Error('The look at the countries’ questions took too long'); return undefined; };
  if (!lock!.got) { gaveWay(); return null; }
  const done = await work(db, late);
  // The last writes count too: later than that nothing of it is kept.
  late();
  return done;
}, READ_MS);

export const homeChecks = {
  /** Takes what others checked. All of it or nothing; a check of a text that has changed since is left out. */
  save(checks: readonly NewCheck[]): Promise<Saved> {
    return withStatementTimeout((tx) => save(tx as unknown as Db, checks), READ_MS);
  },

  held: (market: string, items: ReadonlyArray<{ game: string; id: string }>): Promise<Map<string, Held>> => withStatementTimeout((tx) => heldOf(tx as unknown as Db, market, items), READ_MS),

  /**
   * Somebody read the clue or the facts that nobody had checked (`parts`, of the text `whole`) and says it is right: point a, under their name. Null: it is
   * another text by now, or a word alone does not open it. In the caller's transaction, with what was there before, for `unread`.
   */
  async read(db: Db, it: { game: HomeGame; market: string; id: string; whole: string; parts: readonly ReadPart[] }, person: { id: string; name: string }): Promise<ReadBefore | null> {
    const [check] = await db<Array<{ row: Record<string, unknown> }>>`SELECT to_jsonb(c) AS row FROM harness.home_item_checks c WHERE challenge_type = ${it.game} AND question_id = ${it.id} AND point = 'a' AND market = '' FOR UPDATE`;
    const items = await db<ReadBefore['items'][number][]>`SELECT market, checked FROM daily_home_items WHERE challenge_type = ${it.game} AND question_id = ${it.id} ORDER BY market FOR UPDATE`;
    const { read } = (await heldOf(db, it.market, [it])).get(it.id) ?? {};
    if (!read || read.whole !== it.whole || read.parts.some((p) => !it.parts.includes(p.part))) return null;
    const question = (await questionsOf(db, [it.id], true)).get(it.id);
    const seen = question && seenOf('a', question);
    if (!seen) return null;
    const url = typeof check?.row.url === 'string' ? check.row.url : null;
    const { saved } = await save(db, [{ game: it.game, questionId: it.id, point: 'a', passed: true, by: byPerson(person.id), note: `${person.name} read it and says it is right (${it.parts.join(', ')})`, url, seen, whole: it.whole }]);
    if (saved !== 1) return null;
    await checkedAgain(db, () => undefined, [it.id]);
    return { check: check?.row ?? null, items: [...items] };
  },

  /**
   * Takes that word back, whatever text stands there by now: the check before it stands again, and what the question was passed as
   * before it. Only another check that covers the text of now keeps it open. False: somebody else's check took its place.
   */
  async unread(db: Db, it: { game: HomeGame; id: string; at: string }, personId: string, before: ReadBefore): Promise<boolean> {
    const mine = await db`
      DELETE FROM harness.home_item_checks WHERE challenge_type = ${it.game} AND question_id = ${it.id} AND point = 'a' AND market = '' AND checked_by = ${byPerson(personId)} AND passed AND checked_at = ${it.at}::text::timestamptz`;
    if (mine.count === 0) return false;
    if (before.check) await db`INSERT INTO harness.home_item_checks SELECT * FROM jsonb_populate_record(NULL::harness.home_item_checks, ${db.json(before.check as never)}::jsonb)`;
    // What was written down since rests on that word too.
    await db`
      UPDATE daily_home_items h SET checked = b.checked FROM jsonb_to_recordset(${db.json(before.items as never)}::jsonb) AS b (market text, checked jsonb)
       WHERE h.challenge_type = ${it.game} AND h.question_id = ${it.id} AND h.market = b.market`;
    await settle(db, [it.id]);
    await checkedAgain(db, () => undefined, [it.id]);
    return true;
  },

  /** A list made outside: which questions are whose, and what was checked. Nothing is written with `write` false; the counts are those it would have. */
  async load(input: { items: readonly NewItem[]; checks: readonly NewCheck[] }, write: boolean): Promise<Saved & { added: number; items: number; ready: number }> {
    const stray = input.items.find((i) => !isHomeGame(i.game) || !/^[a-z]{2,8}$/.test(i.market) || !i.why.trim());
    if (stray) throw new ValidationError(`Not a home item: ${stray.game}, ${stray.market}, ${stray.questionId}`);
    const dry = new Error('dry run');
    let done: (Saved & { added: number; items: number; ready: number }) | undefined;
    try {
      await withStatementTimeout(async (tx) => {
        const db = tx as unknown as Db;
        const types = Object.entries(HOME_GAMES).map(([game, { questionType }]) => ({ game, type: questionType }));
        const added = (await db`
          INSERT INTO daily_home_items (challenge_type, market, question_id, why)
          SELECT i.game, i.market, i."questionId", i.why FROM jsonb_to_recordset(${db.json(input.items.map(({ game, market, questionId, why }) => ({ game, market, questionId, why: why.slice(0, 500) })))}::jsonb) AS i (game text, market text, "questionId" uuid, why text)
            JOIN jsonb_to_recordset(${db.json(types)}::jsonb) AS t (game text, type text) ON t.game = i.game JOIN questions q ON q.id = i."questionId" AND q.type = t.type
          ON CONFLICT (challenge_type, market, question_id) DO NOTHING`).count;
        const saved = await save(db, input.checks);
        done = { ...saved, added, ...(await settle(db)) };
        if (!write) throw dry;
      }, LOAD_MS);
    } catch (error) {
      if (error !== dry) throw error;
    }
    return done!;
  },

  /** Every night: texts change, questions go. */
  settle(ids?: readonly string[]): Promise<{ items: number; ready: number }> {
    return withStatementTimeout((tx) => settle(tx as unknown as Db, ids), READ_MS);
  },

  /** Every half hour what was changed and checked again, and what came onto the desk's shelf; once a night all of it, on one server. Null: not now. */
  async runDue(now = new Date()): Promise<{ items: number; ready: number } | null> {
    const end = Date.now() + ROUND_MS;
    await round(end, async (db, late) => { await db`SELECT harness.local_shelf_joins()`; await checkedAgain(db, late); });
    const local = new Date(now.getTime() + 4 * 3_600_000);
    if (local.getUTCHours() < HOURS.from || local.getUTCHours() >= HOURS.to) return null;
    const day = local.toISOString().slice(0, 10);
    return round(end, async (db, late) => {
      if ((await db`SELECT 1 FROM harness.policies WHERE key = ${SETTLED_ON} AND value = ${db.json(day)}`).length) return null;
      const settled = await settle(db, undefined, late);
      await db`INSERT INTO harness.policies (key, value, note) VALUES (${SETTLED_ON}, ${db.json(day)}, 'Written by HQ itself: the last morning all questions of the countries were looked at') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      return settled;
    });
  },

  /** One item with all its points, for HQ. */
  async item(game: HomeGame, market: string, id: string): Promise<{ difficulty: string; ready: boolean; points: ReturnType<typeof statesOf> } | null> {
    const item = (await itemsOf(sql, [id])).find((i) => i.game === game && i.market === market);
    return item ? { difficulty: item.difficulty, ready: item.ready, points: statesOf(game, market, item, (await checksOf(sql, [id])).get(`${game}|${id}`) ?? []) } : null;
  },

  /** Every item of one game and country with its points, what still needs a look first. */
  async list(game: HomeGame, market: string): Promise<HomeItemShown[]> {
    return withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const ids = (await db<Array<{ id: string }>>`SELECT question_id AS id FROM daily_home_items WHERE challenge_type = ${game} AND market = ${market} AND out_at IS NULL`).map((r) => r.id);
      const items = (await itemsOf(db, ids)).filter((i) => i.game === game && i.market === market);
      const checks = await checksOf(db, ids);
      const urls = new Map((await db<Array<{ id: string; url: string }>>`SELECT question_id AS id, url FROM harness.home_item_checks WHERE challenge_type = ${game} AND point = 'a' AND passed AND url IS NOT NULL AND question_id = ANY(${db.array(ids)}::uuid[])`).map((r) => [r.id, r.url]));
      const shown = items.map((i): HomeItemShown => ({ id: i.id, whole: i.parts.v, ...shownOf(i), level: i.difficulty, page: urls.get(i.id) ?? null, points: statesOf(game, market, i, checks.get(`${game}|${i.id}`) ?? []) }));
      const rank = (i: HomeItemShown) => (i.points.some((p) => p.state === 'failed') ? 0 : i.points.some((p) => p.state === 'not done') ? 1 : 2);
      return shown.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
    }, READ_MS);
  },

  /** The check table: per game and country how many items passed, failed or lack each point. */
  async table(): Promise<HomeChecksLine[]> {
    return withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const items = await itemsOf(db);
      const checks = await checksOf(db, [...new Set(items.map((i) => i.id))]);
      const lines = new Map<string, HomeChecksLine>();
      for (const i of items) {
        const key = `${i.game}|${i.market}`;
        const line = lines.get(key) ?? { game: i.game, market: i.market, items: 0, ready: 0, open: 0, readySoft: 0, openSoft: 0, points: {} };
        lines.set(key, line);
        const states = statesOf(i.game, i.market, i, checks.get(`${i.game}|${i.id}`) ?? []);
        const soft = i.difficulty === 'hard' ? 0 : 1;
        line.items += 1;
        if (states.every((s) => s.state === 'passed')) { line.ready += 1; line.readySoft += soft; } else if (states.every((s) => s.state !== 'failed')) { line.open += 1; line.openSoft += soft; }
        for (const s of states) {
          const p = (line.points[s.point] ??= { passed: 0, failed: 0, 'not done': 0, guessed: 0 });
          p[s.state] += 1;
          if (s.guess && s.state === 'passed') p.guessed += 1;
        }
      }
      return [...lines.values()].sort((a, b) => a.game.localeCompare(b.game) || a.market.localeCompare(b.market));
    }, READ_MS);
  },
};
