import { sql } from '../../db/index.js';
import { contentHash } from '../room/content-checks.js';
import { zoneMcqPoolItemSchema } from '../room/games/zone-match/zone-match.engine.js';
import { languageGaps } from '../room/room.languages.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { needsPicture, optionOrder, reasonOf, type Asked, type Judged } from './harness.content-care.js';

// The Question Checker's second step (harness.question-checker.ts): what it took off is repaired. An agent proposes the
// smallest change (job content_repair, a round of its own, game 'bank_repair'); the new text is asked blind in the
// checker's next rounds; both agree → it is written and comes back where it was played; anything else → it stays off,
// for a person. One question is repaired twice at most: one that keeps failing is not worth a third try.

type Db = typeof sql;
export type Text = Record<string, string>;
export type BankOption = { text?: Text; is_correct?: boolean };
/** A closed question as the checkers and the hash read it. */
export type Closed = { prompt: Text; options: Text[]; correctIndex: number; category: { id: string } };
type Wording = { prompt: Text; options: Text[]; correctIndex: number; explanation: Text | null };

const GAME = 'bank_repair';
const REPAIRER = 'question-repairer';
const LETTERS = 'ABCD';
/** Whole questions in twelve languages, looked up on the web: more do not fit an agent's nine minutes. */
const PER_ROUND = 3;
/** Proposals one checking round asks about, on top of its own questions. */
export const REPAIRS_PER_CHECK = 4;
const TIMES = 2;
/** Repair rounds one night starts at most: an agent that keeps failing is not asked all night. */
const ROUNDS_PER_NIGHT = 8;
const GIVE_UP_HOURS = 3;

/** Pure: a bank question as the checkers and the hash read it, or null when it is no closed question with one right option. */
export function closedQuestion(row: { category_id: string; prompt: Text; options: BankOption[] }): Closed | null {
  if (!Array.isArray(row.options) || row.options.length < 2 || row.options.length > 4) return null;
  const right = row.options.flatMap((o, i) => (o.is_correct ? [i] : []));
  const options = row.options.map((o) => o.text ?? {});
  if (right.length !== 1 || !row.prompt?.en || options.some((o) => !o.en)) return null;
  return { prompt: row.prompt, options, correctIndex: right[0]!, category: { id: row.category_id } };
}

export interface Handed { id: string; action: 'fixed' | 'leave_off'; note?: string; source?: string | null; question?: Text; options?: Text[]; answer?: string; explanation?: Text | null }
/** Pure: the wording a repairer handed in, or why it cannot be used. Tested again here: nothing an agent sends is trusted. */
export function proposal(before: Wording, r: Handed): Wording | string {
  if (r.action !== 'fixed') return r.note?.trim() || 'It cannot be repaired with a small change';
  const { question: prompt, options, answer } = r;
  const correctIndex = LETTERS.indexOf(answer ?? '-');
  if (!prompt || !Array.isArray(options) || options.length !== before.options.length || correctIndex < 0 || correctIndex >= options.length) return 'The repair is not complete';
  if ([prompt, ...options].some((t) => !t || typeof t !== 'object' || Object.values(t).some((v) => typeof v !== 'string'))) return 'The repair cannot be read';
  if (Object.values(prompt).some((v) => v.length > 400) || options.some((o) => Object.values(o).some((v) => v.length > 120))) return 'The repair is too long';
  if (needsPicture(prompt.en ?? '')) return 'The repair needs a picture';
  const explanation = before.explanation ? r.explanation ?? null : null;
  // True and false are two words in every language: no option of theirs is a sentence to test.
  const gaps = languageGaps({ sentences: [prompt, ...(before.explanation ? [explanation ?? {}] : [])], options });
  if (gaps.length > 0) return `The repair is not right in every language. ${gaps.join('. ')}`;
  const keep = (t: Text): Text => Object.fromEntries(ROOM_LOCALES.map((l) => [l, t[l]!.trim()]));
  const after = { prompt: keep(prompt), options: options.map(keep), correctIndex, explanation: explanation ? keep(explanation) : null };
  return contentHash(after) === contentHash(before) ? 'Nothing was changed' : after;
}

interface Off { id: string; category_id: string; category: string | null; prompt: Text; explanation: Text | null; options: BankOption[]; reason: string | null }

/** Orders the next repair round: questions the checker took off, the newest first, that have no repair yet. */
export async function startRepairs(tx: Db, since: Date): Promise<boolean> {
  const [state] = await tx<Array<{ open: boolean; tonight: number }>>`
    SELECT coalesce(bool_or(status = 'checking'), false) AS open, count(*) FILTER (WHERE created_at >= ${since})::int AS tonight
      FROM harness.content_rounds WHERE game = ${GAME} AND (status = 'checking' OR created_at >= ${since})`;
  if (state!.open || state!.tonight >= ROUNDS_PER_NIGHT) return false;
  const [agent] = await tx<Array<{ slug: string }>>`SELECT slug FROM harness.agents WHERE slug = ${REPAIRER} AND status = 'active'`;
  if (!agent) return false;
  const rows = await tx<Off[]>`
    SELECT q.id, q.category_id, c.name->>'en' AS category, q.prompt, q.explanation, p.payload->'options' AS options, w.off_reason AS reason
      FROM harness.question_watch w JOIN questions q ON q.id = w.question_id JOIN question_payloads p ON p.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id
     WHERE w.off_at IS NOT NULL AND q.status = 'archived'
       AND NOT EXISTS (SELECT 1 FROM harness.question_repairs r WHERE r.question_id = q.id AND r.created_at >= w.off_at)
       AND (SELECT count(*) FROM harness.question_repairs r WHERE r.question_id = q.id) < ${TIMES}
     ORDER BY w.off_at DESC LIMIT ${PER_ROUND}`;
  const given = rows.flatMap((r) => { const q = closedQuestion(r); return q ? [{ r, q }] : []; });
  // One that is no longer a closed question is for a person.
  for (const r of rows.filter((x) => !given.some((g) => g.r === x))) await tx`INSERT INTO harness.question_repairs (question_id, state, before, objections, note, decided_at)
    VALUES (${r.id}::uuid, 'failed', ${sql.json({ prompt: r.prompt } as never)}, ${r.reason}, 'It is not a question with one right option', now())`;
  if (given.length === 0) return false;
  const [round] = await tx<Array<{ id: string }>>`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${sql.json(given.map(({ r }) => ({ id: r.id })) as never)}) RETURNING id`;
  for (const { r, q } of given) await tx`INSERT INTO harness.question_repairs (question_id, round_id, before, objections)
    VALUES (${r.id}::uuid, ${round!.id}, ${sql.json({ prompt: q.prompt, options: q.options, correctIndex: q.correctIndex, explanation: r.explanation } as never)}, ${r.reason})`;
  const questions = given.map(({ r, q }) => ({
    id: r.id, category: r.category ?? '', question: q.prompt, options: Object.fromEntries(q.options.map((o, i) => [LETTERS[i], o])), answer: LETTERS[q.correctIndex],
    explanation: r.explanation, objections: r.reason ?? '',
  }));
  await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, input)
    VALUES ('content_repair', ${REPAIRER}, ${round!.id}, 5, ${sql.json({ line: 'bank', today: new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10), languages: ROOM_LOCALES, questions } as never)})`;
  return true;
}

/** Takes in what the repairer handed in; a round nobody answered in time is dropped, and its questions wait for the next. */
export async function settleRepairs(): Promise<void> {
  const open = await sql<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE game = ${GAME} AND status = 'checking'`;
  for (const { id } of open) await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [round] = await tx<Array<{ old: boolean }>>`SELECT created_at < now() - make_interval(hours => ${GIVE_UP_HOURS}) AS old FROM harness.content_rounds WHERE id = ${id} AND status = 'checking' FOR UPDATE`;
    if (!round) return;
    const [answer] = await tx<Array<{ items: Handed[] }>>`SELECT items FROM harness.content_round_answers WHERE round_id = ${id}`;
    if (!answer) {
      const [dead] = await tx<Array<{ error: string | null }>>`SELECT error FROM harness.jobs WHERE content_round_id = ${id} AND status IN ('failed', 'cancelled') LIMIT 1`;
      if (dead || round.old) await dropRepairs(tx, id, dead?.error ?? `no answer after ${GIVE_UP_HOURS} hours`);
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

type Said = Array<{ checker: string; model: string | null } & Judged>;
/**
 * What both checkers said about a proposed text. Both agree → it is written and played again wherever it was; one of
 * them objects or cannot confirm it → it stays off. A question somebody touched since is left as it is.
 */
export async function decideRepair(tx: Db, repairId: string, hash: string, said: Said): Promise<'back' | 'failed' | 'gone'> {
  const [r] = await tx<Array<{ question_id: string; before: Wording; after: Wording; off_with: { pool: string[]; partner: Array<[string, string]> } | null; category_id: string; prompt: Text; explanation: Text | null; payload: { options: BankOption[] } }>>`
    SELECT r.question_id, r.before, r.after, w.off_with, q.category_id, q.prompt, q.explanation, p.payload
      FROM harness.question_repairs r JOIN questions q ON q.id = r.question_id JOIN question_payloads p ON p.question_id = q.id LEFT JOIN harness.question_watch w ON w.question_id = q.id AND w.off_at IS NOT NULL
     WHERE r.id = ${repairId}::uuid AND r.state = 'proposed' AND q.status = 'archived' FOR NO KEY UPDATE OF r, q, p`;
  if (!r) return 'gone';
  const now = closedQuestion({ category_id: r.category_id, prompt: r.prompt, options: r.payload.options });
  const category = { id: r.category_id };
  const fail = async (note: string) => {
    await tx`UPDATE harness.question_repairs SET state = 'failed', note = ${note.slice(0, 500)}, decided_at = now() WHERE id = ${repairId}::uuid`;
    return 'failed' as const;
  };
  if (!r.off_with || !now || contentHash(now) !== contentHash({ ...r.before, category })) return fail('Somebody changed the question meanwhile');
  if (contentHash({ ...r.after, category }) !== hash) return 'gone';
  if (said.length < 2 || said.some((j) => j.verdict !== 'ok')) return fail(`The checkers did not both agree with the repair. ${reasonOf(said)}`);

  const options = r.payload.options.map((o, i) => ({ ...o, text: r.after.options[i]!, is_correct: i === r.after.correctIndex }));
  await tx`SELECT set_config('quizball.content_actor', 'Question Checker', true), set_config('quizball.content_reason', 'Repaired, and both checkers agree', true)`;
  await tx`UPDATE questions SET prompt = ${sql.json(r.after.prompt)}, explanation = ${r.after.explanation ? sql.json(r.after.explanation) : null}, status = 'published', updated_at = now() WHERE id = ${r.question_id}::uuid`;
  await tx`UPDATE question_payloads SET payload = ${sql.json({ ...r.payload, options } as never)}, updated_at = now() WHERE question_id = ${r.question_id}::uuid`;
  // Kick Off's copy gets the new text too, with what both checkers said of it: that is what it plays by.
  const copies = await tx<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match' AND item_id LIKE 'zq-%' AND item_id = ANY(${r.off_with.pool}::text[]) FOR UPDATE`;
  for (const c of copies) {
    const payload = { ...c.payload, prompt: r.after.prompt, options: r.after.options, correctIndex: r.after.correctIndex };
    if (!zoneMcqPoolItemSchema.safeParse(payload).success) continue;
    await tx`UPDATE room_pool SET payload = ${sql.json(payload as never)}, enabled = true, updated_at = now() WHERE game = 'zone_match' AND item_id = ${c.item_id}`;
    for (const j of said) await tx`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url)
      VALUES ('zone_match', ${c.item_id}, ${j.checker}, ${j.model}, ${contentHash(payload)}, 'ok', ${j.how}, ${j.note}, ${j.url})
      ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = 'ok', how = EXCLUDED.how, note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_at = now(), review_run = NULL`;
  }
  for (const [partner, game] of r.off_with.partner) await tx`UPDATE partner_content_pool SET active = true WHERE question_id = ${r.question_id}::uuid AND partner_slug = ${partner} AND game_id = ${game}`;
  await tx`UPDATE harness.question_watch SET off_at = NULL, off_reason = NULL, off_with = NULL, doubts = 0, asked_at = now(), seen_at = now() WHERE question_id = ${r.question_id}::uuid`;
  await tx`UPDATE harness.question_repairs SET state = 'back', decided_at = now() WHERE id = ${repairId}::uuid`;
  return 'back';
}
