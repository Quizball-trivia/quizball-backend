import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { choicesOf, contentHash } from '../room/content-checks.js';
import { zoneMcqPoolItemSchema } from '../room/games/zone-match/zone-match.engine.js';
import { languageGaps } from '../room/room.languages.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { needsPicture, optionOrder, reasonOf, type Asked, type Judged } from './harness.content-care.js';

// The Question Checker's second step (harness.question-checker.ts): what it took off is repaired. An agent proposes the
// smallest change (job content_repair, a round of its own, game 'bank_repair'); the new text is asked blind in the
// checker's next rounds; both agree → it is written and comes back where it was played; anything else → it stays off,
// for a person. One question is repaired twice at most: one that keeps failing is not worth a third try.
// It comes back without its explanation: nobody checks that text, and one game shows it before the answer.

type Db = typeof sql;
export type Text = Record<string, string>;
export type BankOption = { text?: Text; is_correct?: boolean };
/** A closed question as the checkers and the hash read it. */
export type Closed = { prompt: Text; options: Text[]; correctIndex: number; category: { id: string } };
export type Wording = { prompt: Text; options: Text[]; correctIndex: number };

const GAME = 'bank_repair';
const REPAIRER = 'question-repairer';
const LETTERS = 'ABCD';
/** Whole questions in twelve languages, looked up on the web: more do not fit an agent's nine minutes. */
const PER_ROUND = 3;
/** Proposals one checking round asks about, on top of its own questions. */
export const REPAIRS_PER_CHECK = 4;
/** How often one question is repaired at most. */
export const TIMES = 2;
/** Repair rounds one night starts at most: an agent that keeps failing is not asked all night. */
const ROUNDS_PER_NIGHT = 8;
const GIVE_UP_HOURS = 3;
/** Rounds that came to nothing after which a question waits for a person. */
const FAILED_ROUNDS = 2;
const SWITCHED_OFF = 'the check was switched off';

/** Pure: a bank question as the checkers and the hash read it, or null when it is no closed question with one right option. */
export function closedQuestion(row: { category_id: string; prompt: Text; options: BankOption[] }): Closed | null {
  if (!Array.isArray(row.options) || row.options.length < 2 || row.options.length > 4) return null;
  const right = row.options.flatMap((o, i) => (o.is_correct ? [i] : []));
  const options = row.options.map((o) => o.text ?? {});
  if (right.length !== 1 || !row.prompt?.en || options.some((o) => !o.en)) return null;
  return { prompt: row.prompt, options, correctIndex: right[0]!, category: { id: row.category_id } };
}

export interface Handed { id: string; action: 'fixed' | 'leave_off'; note?: string; source?: string | null; question?: Text; options?: Text[]; answer?: string }
const plain = (s: string | undefined) => (s ?? '').trim().toLowerCase();
/** Pure: the wording a repairer handed in, or why it cannot be used. Tested again here: nothing an agent sends is trusted. */
export function proposal(before: Wording, r: Handed): Wording | string {
  if (r.action !== 'fixed') return (typeof r.note === 'string' && r.note.trim()) || 'It cannot be repaired with a small change';
  const { question: prompt, options, answer } = r;
  const at = LETTERS.indexOf(answer ?? '-');
  if (!prompt || !Array.isArray(options) || options.length !== before.options.length || at < 0 || at >= options.length) return 'The repair is not complete';
  if ([prompt, ...options].some((t) => !t || typeof t !== 'object' || Object.values(t).some((v) => typeof v !== 'string'))) return 'The repair cannot be read';
  if (Object.values(prompt).some((v) => v.length > 400) || options.some((o) => Object.values(o).some((v) => v.length > 120))) return 'The repair is too long';
  if (needsPicture(prompt.en ?? '')) return 'The repair needs a picture';
  // True stands left and False right wherever it is played: a statement keeps its two options as they are, and only which of them is right may change.
  const two = before.options.length === 2;
  const correctIndex = two ? before.options.findIndex((o) => plain(o.en) === plain(options[at]!.en)) : at;
  if (correctIndex < 0) return 'The repair changes what the two options say';
  const gaps = languageGaps({ sentences: [prompt], options: two ? [] : options });
  if (gaps.length > 0) return `The repair is not right in every language. ${gaps.join('. ')}`;
  const keep = (t: Text): Text => Object.fromEntries(ROOM_LOCALES.map((l) => [l, t[l]!.trim()]));
  const after = { prompt: keep(prompt), options: two ? before.options : options.map(keep), correctIndex };
  return contentHash(after) === contentHash(before) ? 'Nothing was changed' : after;
}

/** The database is to carry a change of a question to its Kick Off copies (from the release after this one). Who looks after them itself says so, for its transaction. */
export const ownCopies = (tx: Db) => tx`SELECT set_config('quizball.copies_by_caller', 'on', true)`;
/** How the log begins to say that a copy went off with its question: only then the database brings it back with it. */
export const WENT_OFF = 'Its question went off';
/** Pure: whether a Kick Off copy, a number question made from it included, asks what the question asks, in every language, with the same answer. */
export function readsAs(copy: Record<string, unknown>, q: Closed): boolean {
  if (Array.isArray(copy.options)) return contentHash({ ...copy, category: q.category }) === contentHash(q);
  return contentHash({ prompt: copy.prompt }) === contentHash({ prompt: q.prompt }) && Number((q.options[q.correctIndex]!.en ?? '').replace(/[^0-9.]/g, '') || NaN) === copy.value;
}
/** What a Kick Off copy reads and when it was last written or switched. (Not its difficulty, which a nightly program sets.) */
export const copyVersion = () => sql`md5(payload::text) || '/' || extract(epoch FROM updated_at)`;
/** Whether a Kick Off copy that went off with a question (`w`: its question_watch) was changed since: then a person has decided about it, or has to. One that went off before its version was kept is always theirs. */
export const copyTouched = () => sql`EXISTS (SELECT 1 FROM room_pool WHERE game = 'zone_match' AND item_id IN (SELECT jsonb_array_elements_text((w.off_with->'pool') || coalesce(w.off_with->'stopped', '[]')))
  AND (enabled OR ${copyVersion()} IS DISTINCT FROM (w.off_with->'copies'->>item_id)))`;

interface Off { id: string; category_id: string; category: string | null; prompt: Text; options: BankOption[]; reason: string | null; failed: number }

/**
 * Orders the next repair round: questions the checker took off that have no repair yet, those no round failed on first,
 * then the newest. One a person has touched since (edited, or published and archived again), or whose Kick Off copy they touched, is theirs.
 */
export async function startRepairs(tx: Db, since: Date): Promise<boolean> {
  const [state] = await tx<Array<{ open: boolean; tonight: number }>>`
    SELECT coalesce(bool_or(status = 'checking'), false) AS open, count(*) FILTER (WHERE created_at >= ${since})::int AS tonight
      FROM harness.content_rounds WHERE game = ${GAME} AND (status = 'checking' OR created_at >= ${since})`;
  if (state!.open || state!.tonight >= ROUNDS_PER_NIGHT) return false;
  const [agent] = await tx<Array<{ slug: string }>>`SELECT slug FROM harness.agents WHERE slug = ${REPAIRER} AND status = 'active'`;
  if (!agent) return false;
  const rows = await tx<Off[]>`
    SELECT q.id, q.category_id, c.name->>'en' AS category, q.prompt, p.payload->'options' AS options, w.off_reason AS reason, f.rounds AS failed
      FROM harness.question_watch w JOIN questions q ON q.id = w.question_id JOIN question_payloads p ON p.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
     CROSS JOIN LATERAL (SELECT count(*)::int AS rounds FROM harness.content_rounds x WHERE x.game = ${GAME} AND x.status = 'failed' AND x.created_at >= w.off_at
                            AND x.error IS DISTINCT FROM ${SWITCHED_OFF} AND x.asked @> jsonb_build_array(jsonb_build_object('id', q.id))) f
     WHERE w.off_at IS NOT NULL AND w.off_by IS NULL AND q.status = 'archived' AND q.updated_at <= w.off_at AND NOT ${copyTouched()}
       AND NOT EXISTS (SELECT 1 FROM harness.question_repairs r WHERE r.question_id = q.id AND (r.created_at >= w.off_at OR r.state IN ('writing', 'proposed')))
       AND (SELECT count(*) FROM harness.question_repairs r WHERE r.question_id = q.id) < ${TIMES}
     ORDER BY f.rounds, w.off_at DESC LIMIT ${PER_ROUND}`;
  const given = rows.flatMap((r) => { const q = r.failed < FAILED_ROUNDS ? closedQuestion(r) : null; return q ? [{ r, q }] : []; });
  // One that is no longer a closed question, or that the repairer never finishes, is for a person.
  for (const r of rows.filter((x) => !given.some((g) => g.r === x))) await tx`INSERT INTO harness.question_repairs (question_id, state, before, objections, note, decided_at)
    VALUES (${r.id}::uuid, 'failed', ${sql.json({ prompt: r.prompt } as never)}, ${r.reason}, ${r.failed < FAILED_ROUNDS ? 'It is not a question with one right option' : `The repairer did not finish it ${r.failed} times`}, now())`;
  if (given.length === 0) return false;
  const [round] = await tx<Array<{ id: string }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${sql.json(given.map(({ r }) => ({ id: r.id })) as never)}) RETURNING id`;
  for (const { r, q } of given) await tx`INSERT INTO harness.question_repairs (question_id, round_id, before, objections)
    VALUES (${r.id}::uuid, ${round!.id}, ${sql.json({ prompt: q.prompt, options: q.options, correctIndex: q.correctIndex } as never)}, ${r.reason})`;
  const questions = given.map(({ r, q }) => ({
    id: r.id, category: r.category ?? '', question: q.prompt, options: Object.fromEntries(q.options.map((o, i) => [LETTERS[i], o])), answer: LETTERS[q.correctIndex],
    objections: r.reason ?? '',
  }));
  await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, input)
    VALUES ('content_repair', ${REPAIRER}, ${round!.id}, 5, ${sql.json({ line: 'bank', today: new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10), languages: ROOM_LOCALES, questions } as never)})`;
  return true;
}

/** Takes in what the repairer handed in; a round nobody answered in time is dropped, and its questions wait for the next. */
export async function settleRepairs(): Promise<void> {
  const open = await sql<Array<{ id: string; old: boolean }>>`SELECT id, created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking'`;
  for (const { id, old } of open) {
    try { await settleOne(id, old); } catch (err) {
      logger.warn({ err, round: id }, 'Question repair round not settled');
      // One that can never be settled must not block every later round.
      if (old) await sql.begin(async (t) => { if (await stillOpen(t as unknown as Db, id)) await dropRepairs(t as unknown as Db, id, 'it could not be settled'); })
        .catch((e: unknown) => logger.warn({ err: e, round: id }, 'Question repair round not given up'));
    }
  }
}
const stillOpen = async (tx: Db, id: string): Promise<boolean> => (await tx`SELECT 1 FROM harness.content_rounds WHERE id = ${id} AND status = 'checking' FOR UPDATE`).length > 0;

async function settleOne(id: string, old: boolean): Promise<void> {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    if (!(await stillOpen(tx, id))) return;
    const [answer] = await tx<Array<{ items: Handed[] }>>`SELECT items FROM harness.content_round_answers WHERE round_id = ${id}`;
    if (!answer) {
      const [dead] = await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE content_round_id = ${id} AND status IN ('failed', 'cancelled') LIMIT 1`;
      if (dead || old) await dropRepairs(tx, id, dead?.error ?? `no answer after ${GIVE_UP_HOURS} hours`);
      return;
    }
    const rows = await tx<Array<{ id: string; question_id: string; before: Wording }>>`SELECT id, question_id, before FROM harness.question_repairs WHERE round_id = ${id} AND state = 'writing' FOR UPDATE`;
    let proposed = 0;
    for (const r of rows) {
      const handed = answer.items.find((i) => i?.id === r.question_id);
      const after = handed ? proposal(r.before, handed) : 'The repairer said nothing about it';
      if (typeof after === 'string') {
        await tx`UPDATE harness.question_repairs SET state = 'failed', note = ${after.slice(0, 500)}, decided_at = now() WHERE id = ${r.id}`;
      } else {
        proposed += 1;
        await tx`UPDATE harness.question_repairs SET state = 'proposed', after = ${sql.json(after as never)}, note = ${(handed!.note ?? '').slice(0, 500) || null}, source = ${(handed!.source ?? '').slice(0, 300) || null} WHERE id = ${r.id}`;
      }
    }
    await tx`UPDATE harness.content_rounds SET status = 'done', result = ${sql.json({ proposed, leftOff: rows.length - proposed } as never)}, finished_at = now() WHERE id = ${id}`;
  });
}

/** Ends an open repair round with nothing changed (also when the checker is switched off): its questions wait for a later one. */
export async function dropRepairs(tx: Db, roundId: string, why: string): Promise<void> {
  await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'the round was given up', lease_owner = NULL, lease_token = NULL, lease_until = NULL
    WHERE content_round_id = ${roundId} AND status IN ('queued', 'running')`;
  await tx`DELETE FROM harness.question_repairs WHERE round_id = ${roundId} AND state = 'writing'`;
  await tx`UPDATE harness.content_rounds SET status = 'failed', error = ${why.slice(0, 500)}, finished_at = now() WHERE id = ${roundId}`;
}
/** Closes a question's open repair: a person decided about it, or it went off once more and gets a new one. */
export const closeRepair = async (tx: Db, questionId: string, note: string): Promise<unknown> =>
  tx`UPDATE harness.question_repairs SET state = 'failed', note = ${note.slice(0, 500)}, decided_at = now() WHERE question_id = ${questionId}::uuid AND state IN ('writing', 'proposed')`;
export const openRepairs = async (tx: Db): Promise<string[]> =>
  (await tx<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking' FOR UPDATE`).map((r) => r.id);

/** Proposed texts for the next checking round, the oldest first, as the round asks them. */
export async function proposedRepairs(tx: Db, salt: string): Promise<Array<{ id: string; category: string; q: Closed; asked: Asked & { repair: string } }>> {
  const rows = await tx<Array<{ id: string; question_id: string; category_id: string; category: string | null; after: Wording }>>`
    SELECT r.id, r.question_id, q.category_id, c.name->>'en' AS category, r.after FROM harness.question_repairs r JOIN questions q ON q.id = r.question_id LEFT JOIN categories c ON c.id = q.category_id
     WHERE r.state = 'proposed' AND q.status = 'archived' ORDER BY r.created_at LIMIT ${REPAIRS_PER_CHECK}`;
  return rows.map((r) => {
    const q: Closed = { prompt: r.after.prompt, options: r.after.options, correctIndex: r.after.correctIndex, category: { id: r.category_id } };
    return { id: r.question_id, category: r.category ?? '', q, asked: { id: r.question_id, hash: contentHash(q), order: optionOrder(r.question_id, salt).filter((i) => i < q.options.length), correctIndex: q.correctIndex, repair: r.id } };
  });
}

/**
 * Pure: the languages that still say what the English no longer says. HQ corrects the English and the Georgian only, so a
 * corrected question can go on saying the old thing in ten languages. (One that reads as the new English does is a name.)
 */
export function oldLanguages(before: Pick<Wording, 'prompt' | 'options'>, now: Pick<Wording, 'prompt' | 'options'>): string[] {
  const old = [before.prompt, ...before.options];
  const corrected = [now.prompt, ...now.options].filter((t) => !old.some((o) => plain(o.en) === plain(t.en)));
  return ROOM_LOCALES.filter((l) => l !== 'en' && corrected.some((t) => plain(t[l]) !== '' && plain(t[l]) !== plain(t.en) && old.some((o) => plain(o[l]) === plain(t[l]))));
}

/**
 * Pure: a question's new text for its Kick Off copy. The copies' translations were read apart from the question's and are
 * often the better ones: a copy that read as the question did in English keeps its own wherever the question's did not change.
 */
export function onCopy(copy: { prompt?: Text; options?: Text[] }, before: Pick<Wording, 'prompt' | 'options'>, now: Pick<Wording, 'prompt' | 'options'>): { prompt: Text; options: Text[] } {
  const own = [copy.prompt, ...(copy.options ?? [])];
  const old = [before.prompt, ...before.options];
  const next = [now.prompt, ...now.options];
  if (own.length !== next.length || old.length !== next.length || own.some((t, i) => plain(t?.en) !== plain(old[i]!.en))) return { prompt: now.prompt, options: now.options };
  const [prompt, ...options] = next.map((t, i) => (plain(t.en) !== plain(old[i]!.en) ? t : { ...t, ...Object.fromEntries(ROOM_LOCALES.flatMap((l) => (own[i]![l]?.trim() && t[l] === old[i]![l] ? [[l, own[i]![l]!]] : []))) }));
  return { prompt: prompt!, options };
}

/** What went off with a question: its Kick Off copies and partner games, and how it read and where it was then (the first time, while something is still off). */
export interface OffWith { pool: string[]; partner: Array<[string, string]>; text?: Wording; category?: string; /** The version of each copy then. */ copies?: Record<string, string>; /** Copies that were off already: the daily check of Kick Off had stopped them. Never in `pool` too: a server that does not know them would play them. */ stopped?: string[] }
/** Every copy that may come back with the question. */
export const waitingCopies = (off: OffWith | null): string[] => [...new Set([...(off?.pool ?? []), ...(off?.stopped ?? [])])];
export const isMoved = (off: OffWith | null, category: string): boolean => off?.category !== undefined && off.category !== category;

/** Whether a copy that is still off can come back with a later correction. A number question made from the old text cannot, nor one of a question in another category now. */
export const canFollow = (left: string[], moved: boolean, changed: boolean): boolean => !moved && left.some((id) => !changed || id.startsWith('zq-'));
export const whyOff = (left: string[], moved: boolean, changed: boolean): string => (moved ? 'the question is in another category now'
  : canFollow(left, moved, changed) ? 'a language is missing there, or another live question has the same words' : 'the number question was made from the old text');

/** Notes what is still off, with the text it is about, so that the next try can bring it back; nothing left ends it. */
export const noteLeft = (tx: Db, id: string, off: OffWith | null, left: string[]): Promise<unknown> => (left.length > 0
  ? tx`UPDATE harness.question_watch SET off_with = ${sql.json({ ...off, pool: left.filter((x) => !off?.stopped?.includes(x)), stopped: left.filter((x) => off?.stopped?.includes(x)), partner: [] } as never)}, off_by = NULL, doubts = 0 WHERE question_id = ${id}::uuid`
  : tx`UPDATE harness.question_watch SET off_at = NULL, off_reason = NULL, off_with = NULL, off_by = NULL, doubts = 0 WHERE question_id = ${id}::uuid`);

/**
 * Puts a question's new text on its Kick Off copies and plays them again. Returns the copies that are played: a number
 * question, one the game cannot read in every language, or one whose words another live question has (the database switches
 * it off again without a word) stays off, as it was. What was said of the old text goes: a pool file from before could
 * load that text again on it.
 */
export async function renewCopies(tx: Db, itemIds: string[], before: Pick<Wording, 'prompt' | 'options'>, now: Wording, note: (itemId: string, hash: string) => Promise<unknown>): Promise<string[]> {
  const back: string[] = [];
  const copies = await tx<Array<{ item_id: string; payload: Record<string, unknown>; at: string }>>`SELECT item_id, payload, updated_at::text AS at FROM room_pool WHERE game = 'zone_match' AND item_id LIKE 'zq-%' AND item_id = ANY(${itemIds}::text[]) FOR UPDATE`;
  for (const c of copies) {
    const gaps = (t: { prompt: Text; options: Text[] }) => languageGaps({ sentences: [t.prompt], options: t.options }).length > 0;
    const own = onCopy(c.payload, before, now);
    // (Its own names beside corrected ones can read as a language left out: then it takes the question's whole text.)
    const text = gaps(own) ? { prompt: now.prompt, options: now.options } : own;
    const payload = { ...c.payload, ...text, correctIndex: now.correctIndex };
    if (gaps(text) || !zoneMcqPoolItemSchema.safeParse(payload).success) continue;
    const hash = contentHash(payload);
    const [row] = await tx<Array<{ enabled: boolean }>>`UPDATE room_pool SET payload = ${sql.json(payload as never)}, enabled = true, updated_at = now() WHERE game = 'zone_match' AND item_id = ${c.item_id} RETURNING enabled`;
    if (!row!.enabled) { await tx`UPDATE room_pool SET payload = ${sql.json(c.payload as never)}, updated_at = ${c.at}::timestamptz WHERE game = 'zone_match' AND item_id = ${c.item_id}`; continue; }
    await tx`DELETE FROM content_checks WHERE game = 'zone_match' AND item_id = ${c.item_id} AND content_hash <> ${hash}`;
    if (choicesOf(c.payload) !== choicesOf(payload)) await tx`DELETE FROM room_item_crowd WHERE game = 'zone_match' AND item_id = ${c.item_id}`;
    await note(c.item_id, hash);
    back.push(c.item_id);
  }
  return back;
}

type Said = Array<{ checker: string; model: string | null } & Judged>;
/**
 * What both checkers said about a proposed text. Both agree → it is written and played again wherever it was; one of
 * them objects or cannot confirm it → it stays off. A question somebody touched since is left as it is.
 */
export async function decideRepair(tx: Db, repairId: string, hash: string, said: Said, roundId: string): Promise<'back' | 'failed' | 'gone'> {
  const [r] = await tx<Array<{ question_id: string; before: Wording; after: Wording; off_with: OffWith | null; category_id: string; prompt: Text; touched: boolean; payload: { options: BankOption[] } }>>`
    SELECT r.question_id, r.before, r.after, w.off_with, q.category_id, q.prompt, q.updated_at > w.off_at OR w.off_by IS NOT NULL AS touched, p.payload
      FROM harness.question_repairs r JOIN questions q ON q.id = r.question_id JOIN question_payloads p ON p.question_id = q.id LEFT JOIN harness.question_watch w ON w.question_id = q.id AND w.off_at IS NOT NULL
     WHERE r.id = ${repairId}::uuid AND r.state = 'proposed' AND q.status = 'archived' FOR NO KEY UPDATE OF r, q, p`;
  if (!r) return 'gone';
  const now = closedQuestion({ category_id: r.category_id, prompt: r.prompt, options: r.payload.options });
  const category = { id: r.category_id };
  const fail = async (note: string) => {
    await tx`UPDATE harness.question_repairs SET state = 'failed', note = ${note.slice(0, 500)}, decided_at = now() WHERE id = ${repairId}::uuid`;
    return 'failed' as const;
  };
  if (!r.off_with || r.touched || !now || contentHash(now) !== contentHash({ ...r.before, category })) return fail('Somebody changed the question meanwhile');
  await tx`SELECT 1 FROM room_pool WHERE game = 'zone_match' AND item_id = ANY(${waitingCopies(r.off_with)}::text[]) FOR UPDATE`;
  const [copy] = await tx<[{ touched: boolean }]>`SELECT ${copyTouched()} AS touched FROM harness.question_watch w WHERE w.question_id = ${r.question_id}::uuid`;
  if (copy.touched) return fail('Somebody changed its Kick Off copy meanwhile');
  if (contentHash({ ...r.after, category }) !== hash) return 'gone';
  if (said.length < 2 || said.some((j) => j.verdict !== 'ok')) return fail(`The checkers did not both agree with the repair. ${reasonOf(said)}`);

  const options = r.payload.options.map((o, i) => ({ ...o, text: r.after.options[i]!, is_correct: i === r.after.correctIndex }));
  await ownCopies(tx);
  await tx`SELECT set_config('quizball.content_actor', 'Question Checker', true), set_config('quizball.content_reason', 'Repaired, and both checkers agree', true)`;
  await tx`UPDATE questions SET prompt = ${sql.json(r.after.prompt)}, explanation = NULL, status = 'published', updated_at = now() WHERE id = ${r.question_id}::uuid`;
  await tx`UPDATE question_payloads SET payload = ${sql.json({ ...r.payload, options } as never)}, updated_at = now() WHERE question_id = ${r.question_id}::uuid`;
  // Kick Off's copy gets the new text too, with what both checkers said of it as one round of the daily pair (content-checks loadable).
  // (It reads as the question did when it first went off, which a person may have corrected since.)
  const moved = isMoved(r.off_with, r.category_id);
  const back = moved ? [] : await renewCopies(tx, waitingCopies(r.off_with), r.off_with.text ?? r.before, r.after, async (itemId, hash) => {
    for (const j of said) await tx`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at, review_run)
      SELECT 'zone_match', ${itemId}, ${j.checker}, ${j.model}, ${hash}, 'ok', ${j.how}, ${j.note}, ${j.url}, cr.created_at,
             to_char(cr.created_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS"Z"') || '-d' || replace(cr.id::text, '-', '')
        FROM harness.content_rounds cr WHERE cr.id = ${roundId}
      ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = 'ok', how = EXCLUDED.how, note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_at = EXCLUDED.checked_at, review_run = EXCLUDED.review_run`;
  });
  const left = waitingCopies(r.off_with).filter((id) => !back.includes(id));
  if (left.length > 0) await tx`INSERT INTO harness.events (type, level, message) VALUES ('content_check', 'warn', ${`Question ${r.question_id} was repaired and is back, but ${left.join(', ')} stays off in Kick Off: ${whyOff(left, moved, true)}`})`;
  for (const [partner, game] of r.off_with.partner) await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${r.question_id}::uuid AND partner_slug = ${partner} AND game_id = ${game}`;
  await tx`UPDATE harness.question_watch SET doubts = 0, asked_at = now(), seen_at = now() WHERE question_id = ${r.question_id}::uuid`;
  await noteLeft(tx, r.question_id, r.off_with, canFollow(left, moved, true) ? left : []);
  await tx`UPDATE harness.question_repairs SET state = 'back', decided_at = now() WHERE id = ${repairId}::uuid`;
  return 'back';
}
