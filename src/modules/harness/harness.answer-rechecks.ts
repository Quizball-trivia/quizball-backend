import { createHash, randomBytes, randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { refusalReadsBodySchema, refusalReads } from './harness.refusal-reads.js';
import { normalizeAnswer } from '../name-reader/name-text.js';
import type { TrialQuestion } from './harness.answer-trial.js';
import { TRIAL_GAMES } from './harness.answer-trial.games.js';

type Db = typeof sql;
interface Find {
  id: string; game: string; question_id: string; question: string; answer: string; forms: string[];
  cause: string; checked_by: string; tries: number;
}
type Reading = { id: string; fits: string; who: string; text: string };
interface Ticket { batch: string; ids: string[]; controls: string[]; snapshot: string; tries: number }
const wire = () => randomBytes(12).toString('hex');

const snapshot = (f: Find, ask: string) => createHash('sha256').update(JSON.stringify([f.game, f.question_id, f.question, f.answer, f.forms, f.cause, f.checked_by, ask])).digest('hex');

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
  for (const f of rows) {
    const question = await current(f).catch(() => null);
    const ask = question?.ask;
    const verdict = ask && snapshot(f, ask) === f.recheck.snapshot && f.answers
      ? await answerAgreement(f.model ?? '', f.answers, f.recheck, f.answer, question!) : 'retry';
    const result = verdict === 'agree' ? (f.cause === 'spelling' ? 'spelling' : 'proof')
      : verdict === 'retry' && f.recheck.tries >= 2 ? 'incomplete' : verdict;
    const alternatives = (f.answers ?? []).filter((a) => f.recheck.ids.includes(a.id) && a.who && normalizeAnswer(a.who) !== normalizeAnswer(f.answer)).map((a) => a.who);
    const note = { spelling: 'Both readers agree. Waiting for the spelling check.', proof: 'Waiting for football data proof.',
      retry: 'The independent check was incomplete.', incomplete: 'Two attempts without an independent verdict.',
      disagree: ('The independent reader disagrees. ' + [f.answer, ...new Set(alternatives)].join(' / ')).slice(0, 500) }[result];
    await tx`UPDATE harness.answer_finds SET recheck = recheck || ${tx.json({ result, model: f.model })}, note = ${note} WHERE id = ${f.id}`;
  }
}

async function send(tx: Db) {
  const [budget] = await tx<Array<{ room: boolean }>>`
    SELECT count(*) < coalesce((SELECT least(12, (value #>> '{}')::int) FROM harness.policies
      WHERE key = 'answer_tester.recheck_per_day' AND jsonb_typeof(value) = 'number'), 0) AS room
      FROM harness.jobs WHERE kind = 'refusal_read' AND priority = 9 AND created_at > now() - interval '24 hours'`;
  if (!budget?.room) return;
  const rows = await tx<Find[]>`
    SELECT f.*, h.checked_by, coalesce((recheck->>'tries')::int,0) AS tries FROM harness.answer_finds f
      JOIN harness.answer_hunts h ON h.id = f.hunt_id
     WHERE f.state = 'waiting' AND f.state_by IS NULL AND f.verdict = 'right' AND h.checked_by LIKE 'claude-%' AND h.answered_by LIKE 'claude-%'
       AND (f.proved OR f.cause = 'spelling') AND (f.recheck IS NULL OR f.recheck->>'result' = 'retry')
     ORDER BY f.recheck IS NOT NULL, f.created_at, f.id LIMIT 28 FOR UPDATE OF f SKIP LOCKED`;
  if (!rows.length) return;
  const batch = wire(), controls = [wire(), wire(), wire(), wire()];
  const tickets = new Map<string, Ticket>();
  const items: { ask: string; expected?: string; answers: { typed: string; id: string }[] }[] = [];
  let room = 76;
  for (const f of rows) {
    const question = await current(f).catch(() => null);
    const ask = question?.ask;
    if (!ask) {
      await tx`UPDATE harness.answer_finds SET recheck = '{"result":"changed"}', note = 'The original question could not be opened.' WHERE id = ${f.id}`;
      continue;
    }
    const texts = f.cause === 'spelling' ? f.forms : [f.answer];
    if (!texts.length || texts.length > room) continue;
    const answers = texts.map((typed) => ({ typed, id: wire() }));
    items.push({ ask, answers });
    room -= texts.length;
    tickets.set(f.id, { batch, ids: answers.map((a) => a.id), controls, snapshot: snapshot(f, ask), tries: f.tries + 1 });
  }
  if (!tickets.size) return;
  // Each control has exactly one permitted name. Use invented, unrelated full names.
  for (const [i, expected] of ['Tavo Merlun', 'Rilo Vexby', 'Miri Nolven', 'Haro Pelmor'].entries()) {
    items.splice(randomInt(items.length + 1), 0, { ask: 'Does the typed name identify the expected person?', expected,
      answers: [{ typed: i % 2 ? 'Olen Zavir' : expected, id: controls[i]! }] });
  }
  const body = refusalReadsBodySchema.parse({ ask: [{ id: batch, reader: 'second', avoid: ['claude'], questions: items }] });
  const { taken } = await refusalReads.exchange(body, tx);
  if (!taken.includes(batch)) return;
  for (const [id, ticket] of tickets) await tx`UPDATE harness.answer_finds SET recheck = ${tx.json({ ...ticket, result: 'sent' })} || jsonb_build_object('sent', now()) WHERE id = ${id}`;
}

export async function recheckFinds() {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext('answer_tester.recheck')) AS got`;
    if (!lock?.got) return;
    const [on] = await tx`SELECT count(*) = 2 AS enabled FROM harness.policies WHERE key IN ('answer_tester.on','answer_tester.recheck') AND value = 'true'::jsonb`;
    if (!on?.enabled) return;
    await settle(tx);
    await send(tx);
  });
}
