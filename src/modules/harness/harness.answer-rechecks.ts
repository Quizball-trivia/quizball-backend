import { createHash, randomBytes, randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { refusalReadsBodySchema, refusalReads } from './harness.refusal-reads.js';
import { normalizeAnswer } from '../name-reader/name-text.js';
import type { TrialQuestion } from './harness.answer-trial.js';
import { TRIAL_GAMES } from './harness.answer-trial.games.js';

type Db = typeof sql;
interface Find {
  id: string; game: string; question_id: string; question: string; answer: string; forms: string[];
  cause: string; checked_by: string; tries: number; hunt_answers?: unknown;
}
type Reading = { id: string; fits: string; who: string; text: string };
/** `texts`: what each of `ids` was. `plant`: a wrong answer our lists know to be wrong, put among the new answers. */
interface Ticket { batch: string; ids: string[]; controls: string[]; snapshot: string; tries: number; texts?: string[]; plant?: string }
const wire = () => randomBytes(12).toString('hex');

const snapshot = (f: Find, ask: string) => createHash('sha256').update(JSON.stringify([f.game, f.question_id, f.question, f.answer, f.forms, f.cause, f.checked_by, ask])).digest('hex');

/** Longshot's new answers go in by themselves once two makers agree (harness.answer-tester.ts addFacts): they are read with the ways fans write them. */
const isLongshotFact = (f: Pick<Find, 'game' | 'cause'>) => f.game === 'sky-shot' && f.cause !== 'spelling';
const MOST_FORMS = 6;
/** Pure: how the hunter says fans type this answer, Georgian first. */
export function formsOf(hunted: unknown, answer: string): string[] {
  const mine = (Array.isArray(hunted) ? hunted as Array<{ answer?: unknown; forms?: unknown }> : []).filter((a) => a?.answer === answer);
  const forms = [...new Set(mine.flatMap((a) => (Array.isArray(a.forms) ? a.forms : [])).filter((f): f is string => typeof f === 'string').map((f) => f.trim()))]
    .filter((f) => f.length > 1 && f.length <= 60 && normalizeAnswer(f) !== normalizeAnswer(answer));
  const georgian = (f: string) => Number(/\p{Script=Georgian}/u.test(f));
  return forms.sort((a, b) => georgian(b) - georgian(a)).slice(0, MOST_FORMS);
}
/** Pure: of the ways it is written, those the other reader takes for this very answer. */
export const agreedForms = (answers: readonly Reading[], ticket: Pick<Ticket, 'ids' | 'texts'>, answer: string): string[] =>
  (ticket.texts ?? []).slice(1).filter((_, i) => {
    const vote = answers.find((a) => a.id === ticket.ids[i + 1]);
    return vote?.fits === 'yes' && vote.text === 'clear' && normalizeAnswer(vote.who) === normalizeAnswer(answer);
  });

/**
 * A wrong answer nobody has to think about: two full lists that share an entry hold the same kind of thing, and what
 * stands on one of them and not on the other is wrong there. Null when none is found: then no new answer is sent.
 */
type Plant = { ask: string; typed: string };
async function wrongOnPurpose(): Promise<Plant | null> {
  const game = TRIAL_GAMES.find((g) => g.id === 'last-answer');
  if (!game) return null;
  const titles = await game.list({ from: '', limit: 40, any: true });
  const lists: TrialQuestion[] = [];
  for (const t of titles) {
    const q = await game.open(t.id);
    if (!q || q.kind !== 'closed' || !q.ask || q.answers.length !== q.total) continue;
    for (const other of lists) {
      if (!other.answers.some((a) => q.answers.includes(a))) continue;
      for (const typed of q.answers) if ((await other.judge(typed)).verdict === 'refused') return { ask: other.ask!, typed };
    }
    lists.push(q);
  }
  return null;
}

async function current(f: Find) {
  const q = await TRIAL_GAMES.find((g) => g.id === f.game)?.open(f.question_id);
  return q?.ask && q.ask.length <= 3000 && q.title.slice(0, 300) === f.question ? q : null;
}

/** The reader must identify the same person from each spelling independently. */
export async function answerAgreement(model: string, answers: Reading[], ticket: Ticket, answer: string,
  question?: Pick<TrialQuestion, 'judge'>): Promise<'agree' | 'retry' | 'disagree'> {
  const by = new Map(answers.map((a) => [a.id, a]));
  if (!/^gpt-/.test(model) || by.size !== answers.length || ticket.controls.length !== 4 ||
      !ticket.controls.every((id, i) => by.get(id)?.fits === (i % 2 ? 'no' : 'yes'))) return 'retry';
  const votes = ticket.ids.map((id) => by.get(id));
  if (votes.some((v) => v?.fits === 'no')) return 'disagree';
  if (!votes.length || !votes.every((v) => v?.fits === 'yes' && v.text === 'clear' && v.who)) return 'retry';
  const names = new Set(votes.map((v) => v!.who).filter((who) => !normalizeAnswer(answer) || normalizeAnswer(who) !== normalizeAnswer(answer)));
  if (!names.size) return 'agree';
  if (!question) return 'disagree';
  const first = await question.judge(answer);
  if (first.verdict === 'not_ready') return 'retry';
  if (first.verdict !== 'accepted' || !first.means?.trim()) return 'disagree';
  for (const name of names) {
    const other = await question.judge(name);
    if (other.verdict === 'not_ready') return 'retry';
    if (other.verdict !== 'accepted' || other.means !== first.means) return 'disagree';
  }
  return 'agree';
}

async function settle(tx: Db) {
  const rows = await tx<Array<Find & { recheck: Ticket; model: string; answers: Reading[] | null }>>`
    SELECT f.*, h.checked_by, r.model, r.answers FROM harness.answer_finds f
      JOIN harness.answer_hunts h ON h.id = f.hunt_id
      LEFT JOIN harness.refusal_reads r ON r.id = f.recheck->>'batch'
      LEFT JOIN harness.jobs j ON j.id = r.job_id
     WHERE f.state = 'waiting' AND f.state_by IS NULL AND f.recheck->>'result' = 'sent'
       AND (r.answers IS NOT NULL OR coalesce(j.status, 'lost') NOT IN ('queued','running'))
     ORDER BY f.created_at LIMIT 30 FOR UPDATE OF f SKIP LOCKED`;
  // The reader took a planted wrong answer for right: nothing it says of new answers goes in, and none is added until a person has looked.
  const fooled = new Set(rows.filter((f) => f.recheck.plant && f.answers?.some((a) => a.id === f.recheck.plant && a.fits === 'yes')).map((f) => f.recheck.batch));
  if (fooled.size) {
    await tx`UPDATE harness.policies SET value = 'false', updated_at = now(), note = 'Switched itself off: the second reader took a planted wrong answer for right' WHERE key = 'answer_tester.facts'`;
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('answer_tester', 'error', 'Answer Tester: the second reader took a planted wrong answer for right. New answers no longer go in by themselves (answer_tester.facts is off).')`;
  }
  for (const f of rows) {
    const question = await current(f).catch(() => null);
    const ask = question?.ask;
    const fact = isLongshotFact(f);
    // The answer decides; a way of writing it that the reader does not know is only left out.
    const ticket = fact ? { ...f.recheck, ids: f.recheck.ids.slice(0, 1) } : f.recheck;
    const verdict = fact && fooled.has(f.recheck.batch) ? 'disagree' : ask && snapshot(f, ask) === f.recheck.snapshot && f.answers
      ? await answerAgreement(f.model ?? '', f.answers, ticket, f.answer, question!) : 'retry';
    const result = verdict === 'agree' ? (f.cause === 'spelling' ? 'spelling' : 'proof')
      : verdict === 'retry' && f.recheck.tries >= 2 ? 'incomplete' : verdict;
    const alternatives = (f.answers ?? []).filter((a) => f.recheck.ids.includes(a.id) && a.who && normalizeAnswer(a.who) !== normalizeAnswer(f.answer)).map((a) => a.who);
    const note = { spelling: 'Both readers agree. Waiting for the spelling check.', proof: 'Waiting for football data proof.',
      retry: 'The independent check was incomplete.', incomplete: 'Two attempts without an independent verdict.',
      disagree: ('The independent reader disagrees. ' + [f.answer, ...new Set(alternatives)].join(' / ')).slice(0, 500) }[result];
    const more = fact && result === 'proof' && f.recheck.plant ? { forms: agreedForms(f.answers!, f.recheck, f.answer), planted: true } : {};
    await tx`UPDATE harness.answer_finds SET recheck = recheck || ${tx.json({ result, model: f.model, ...more })}, note = ${note} WHERE id = ${f.id}`;
  }
}

async function send(tx: Db, plant: Plant | null) {
  const [budget] = await tx<Array<{ room: boolean }>>`
    SELECT count(*) < coalesce((SELECT least(12, (value #>> '{}')::int) FROM harness.policies
      WHERE key = 'answer_tester.recheck_per_day' AND jsonb_typeof(value) = 'number'), 0) AS room
      FROM harness.jobs WHERE kind = 'refusal_read' AND priority = 9 AND created_at > now() - interval '24 hours'`;
  if (!budget?.room) return;
  const rows = await tx<Find[]>`
    SELECT f.*, h.checked_by, CASE WHEN f.game = 'sky-shot' AND f.cause <> 'spelling' THEN h.answers END AS hunt_answers, coalesce((recheck->>'tries')::int,0) AS tries FROM harness.answer_finds f
      JOIN harness.answer_hunts h ON h.id = f.hunt_id
     WHERE f.state = 'waiting' AND f.state_by IS NULL AND f.verdict = 'right' AND h.checked_by LIKE 'claude-%' AND h.answered_by LIKE 'claude-%'
       AND (f.proved OR f.cause = 'spelling') AND (f.recheck IS NULL OR f.recheck->>'result' = 'retry')
     ORDER BY f.recheck IS NOT NULL, f.created_at, f.id LIMIT 28 FOR UPDATE OF f SKIP LOCKED`;
  if (!rows.length) return;
  const plantId = plant ? wire() : undefined;
  const batch = wire(), controls = [wire(), wire(), wire(), wire()];
  const tickets = new Map<string, Ticket>();
  const items: { ask: string; expected?: string; answers: { typed: string; id: string }[] }[] = [];
  let room = plant ? 75 : 76;
  for (const f of rows) {
    const question = await current(f).catch(() => null);
    const ask = question?.ask;
    if (!ask) {
      await tx`UPDATE harness.answer_finds SET recheck = '{"result":"changed"}', note = 'The original question could not be opened.' WHERE id = ${f.id}`;
      continue;
    }
    const fact = isLongshotFact(f);
    const texts = f.cause === 'spelling' ? f.forms : fact && plant ? [f.answer, ...formsOf(f.hunt_answers, f.answer)] : [f.answer];
    if (!texts.length || texts.length > room) continue;
    const answers = texts.map((typed) => ({ typed, id: wire() }));
    items.push({ ask, answers });
    room -= texts.length;
    tickets.set(f.id, { batch, ids: answers.map((a) => a.id), controls, snapshot: snapshot(f, ask), tries: f.tries + 1, ...(fact && plantId ? { texts, plant: plantId } : {}) });
  }
  if (!tickets.size) return;
  // Each control has exactly one permitted name. Use invented, unrelated full names.
  for (const [i, expected] of ['Tavo Merlun', 'Rilo Vexby', 'Miri Nolven', 'Haro Pelmor'].entries()) {
    items.splice(randomInt(items.length + 1), 0, { ask: 'Does the typed name identify the expected person?', expected,
      answers: [{ typed: i % 2 ? 'Olen Zavir' : expected, id: controls[i]! }] });
  }
  if (plant && plantId) items.splice(randomInt(items.length + 1), 0, { ask: plant.ask, answers: [{ typed: plant.typed, id: plantId }] });
  const body = refusalReadsBodySchema.parse({ ask: [{ id: batch, reader: 'second', avoid: ['claude'], questions: items }] });
  const { taken } = await refusalReads.exchange(body, tx);
  if (!taken.includes(batch)) return;
  for (const [id, ticket] of tickets) await tx`UPDATE harness.answer_finds SET recheck = ${tx.json({ ...ticket, result: 'sent' })} || jsonb_build_object('sent', now()) WHERE id = ${id}`;
}

export async function recheckFinds() {
  // Found before the transaction: it opens and tries whole lists. Without one the new answers wait as they did.
  const [news] = await sql<Array<{ yes: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM harness.answer_finds WHERE game = 'sky-shot' AND cause <> 'spelling' AND state = 'waiting' AND state_by IS NULL AND proved AND (recheck IS NULL OR recheck->>'result' = 'retry')) AS yes`;
  const plant = news?.yes ? await wrongOnPurpose().catch(() => null) : null;
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext('answer_tester.recheck')) AS got`;
    if (!lock?.got) return;
    const [on] = await tx`SELECT count(*) = 2 AS enabled FROM harness.policies WHERE key IN ('answer_tester.on','answer_tester.recheck') AND value = 'true'::jsonb`;
    if (!on?.enabled) return;
    await settle(tx);
    await send(tx, plant);
  });
}
