import { createHash, randomBytes, randomInt } from 'node:crypto';
import { sql } from '../../db/index.js';
import { refusalReadsBodySchema, refusalReads } from './harness.refusal-reads.js';
import { normalizeAnswer } from '../name-reader/name-text.js';
import type { TrialQuestion } from './harness.answer-trial.js';
import { TRIAL_GAMES } from './harness.answer-trial.games.js';
import { planted } from './harness.planted.js';

type Db = typeof sql;
interface Find {
  id: string; game: string; question_id: string; question: string; answer: string; forms: string[];
  cause: string; checked_by: string; tries: number;
}
type Reading = { id: string; fits: string; who: string; text: string };
/** `plant`: the answer put among the new ones that is wrong for ever (harness.planted.ts). */
interface Ticket { batch: string; ids: string[]; controls: string[]; snapshot: string; tries: number; plant?: string }
const wire = () => randomBytes(12).toString('hex');

/** What was judged: the find and the whole question, its rule included. */
export const snapshot = (f: Pick<Find, 'game' | 'question_id' | 'question' | 'answer' | 'forms' | 'cause' | 'checked_by'>, ask: string) => createHash('sha256').update(JSON.stringify([f.game, f.question_id, f.question, f.answer, f.forms, f.cause, f.checked_by, ask])).digest('hex');

/** Longshot's new answers go in by themselves once two makers agree (harness.answer-tester.ts addFacts). */
const isLongshotFact = (f: Pick<Find, 'game' | 'cause'>) => f.game === 'sky-shot' && f.cause !== 'spelling';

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

type Sent = Find & { recheck: Ticket; model: string | null; answers: Reading[] | null };
type Result = { f: Sent; result: string; note: string };

/** What the readers said since, read and weighed with nothing locked: every question is opened again for it. */
async function weigh(): Promise<{ results: Result[]; fooled: boolean }> {
  const rows = await sql<Sent[]>`
    SELECT f.*, h.checked_by, r.model, r.answers FROM harness.answer_finds f
      JOIN harness.answer_hunts h ON h.id = f.hunt_id
      LEFT JOIN harness.refusal_reads r ON r.id = f.recheck->>'batch'
      LEFT JOIN harness.jobs j ON j.id = r.job_id
     WHERE f.state = 'waiting' AND f.state_by IS NULL AND f.recheck->>'result' = 'sent'
       AND (r.answers IS NOT NULL OR coalesce(j.status, 'lost') NOT IN ('queued','running'))
     ORDER BY f.created_at LIMIT 30`;
  const results: Result[] = [];
  let fooled = false;
  for (const f of rows) {
    const question = await current(f).catch(() => null);
    // Only a clear no to the planted answer makes the reader's other words count: without one the whole batch is read again.
    const plant = f.recheck.plant ? f.answers?.filter((a) => a.id === f.recheck.plant) ?? [] : null;
    if (plant?.some((a) => a.fits === 'yes')) fooled = true;
    const sound = plant === null ? !isLongshotFact(f) : plant.length === 1 && plant[0]!.fits === 'no';
    const verdict = sound && question?.ask && snapshot(f, question.ask) === f.recheck.snapshot && f.answers
      ? await answerAgreement(f.model ?? '', f.answers, f.recheck, f.answer, question) : 'retry';
    const result = verdict === 'agree' ? (f.cause === 'spelling' ? 'spelling' : 'proof')
      : verdict === 'retry' && f.recheck.tries >= 2 ? 'incomplete' : verdict;
    const alternatives = (f.answers ?? []).filter((a) => f.recheck.ids.includes(a.id) && a.who && normalizeAnswer(a.who) !== normalizeAnswer(f.answer)).map((a) => a.who);
    const note = { spelling: 'Both readers agree. Waiting for the spelling check.', proof: 'Waiting for football data proof.',
      retry: 'The independent check was incomplete.', incomplete: 'Two attempts without an independent verdict.',
      disagree: ('The independent reader disagrees. ' + [f.answer, ...new Set(alternatives)].join(' / ')).slice(0, 500) }[result];
    results.push({ f, result, note });
  }
  return { results, fooled };
}

async function save(tx: Db, { results, fooled }: Awaited<ReturnType<typeof weigh>>) {
  if (fooled) {
    await tx`UPDATE harness.policies SET value = 'false', updated_at = now(), note = 'Switched itself off: the second reader took a planted wrong answer for right' WHERE key = 'answer_tester.facts'`;
    await tx`INSERT INTO harness.events (type, level, message) VALUES ('answer_tester', 'error', 'Answer Tester: the second reader took a planted wrong answer for right. New answers no longer go in by themselves (answer_tester.facts is off).')`;
  }
  for (const { f, result, note } of results) {
    // Decided by a person, or weighed by another server meanwhile: theirs stands.
    await tx`
      UPDATE harness.answer_finds SET recheck = recheck || ${tx.json({ result, model: f.model, ...(result === 'proof' && f.recheck.plant ? { planted: true } : {}) })}, note = ${note}
       WHERE id = ${f.id} AND state = 'waiting' AND state_by IS NULL AND recheck->>'result' = 'sent' AND recheck->>'batch' = ${f.recheck.batch}`;
  }
}

const roomToday = async (db: Db): Promise<boolean> => (await db<Array<{ room: boolean }>>`
  SELECT count(*) < coalesce((SELECT least(12, (value #>> '{}')::int) FROM harness.policies
    WHERE key = 'answer_tester.recheck_per_day' AND jsonb_typeof(value) = 'number'), 0) AS room
    FROM harness.jobs WHERE kind = 'refusal_read' AND priority = 9 AND created_at > now() - interval '24 hours'`)[0]!.room;

type Item = { ask: string; expected?: string; answers: { typed: string; id: string }[] };
interface Packet { batch: string; items: Item[]; tickets: Map<string, Ticket>; seen: Map<string, unknown>; gone: string[] }
/** The next packet, put together with nothing locked. Null: nothing waits. */
async function pack(): Promise<Packet | null> {
  const rows = await sql<Array<Find & { recheck: unknown }>>`
    SELECT f.*, h.checked_by, coalesce((recheck->>'tries')::int,0) AS tries FROM harness.answer_finds f
      JOIN harness.answer_hunts h ON h.id = f.hunt_id
     WHERE f.state = 'waiting' AND f.state_by IS NULL AND f.verdict = 'right' AND h.checked_by LIKE 'claude-%' AND h.answered_by LIKE 'claude-%'
       AND (f.proved OR f.cause = 'spelling') AND (f.recheck IS NULL OR f.recheck->>'result' = 'retry')
     ORDER BY f.recheck IS NOT NULL, f.created_at, f.id LIMIT 28`;
  if (!rows.length) return null;
  const batch = wire(), controls = [wire(), wire(), wire(), wire()], plantId = wire();
  const tickets = new Map<string, Ticket>();
  const seen = new Map<string, unknown>();
  const gone: string[] = [];
  const items: Item[] = [];
  // Four controls and the planted one.
  let room = 75;
  let news = false;
  for (const f of rows) {
    const question = await current(f).catch(() => null);
    const ask = question?.ask;
    if (!ask) { gone.push(f.id); continue; }
    const fact = isLongshotFact(f);
    const texts = f.cause === 'spelling' ? f.forms : [f.answer];
    if (!texts.length || texts.length > room) continue;
    const answers = texts.map((typed) => ({ typed, id: wire() }));
    items.push({ ask, answers });
    room -= texts.length;
    news ||= fact;
    seen.set(f.id, f.recheck);
    tickets.set(f.id, { batch, ids: answers.map((a) => a.id), controls, snapshot: snapshot(f, ask), tries: f.tries + 1 });
  }
  if (tickets.size) {
    // Each control has exactly one permitted name. Use invented, unrelated full names.
    for (const [i, expected] of ['Tavo Merlun', 'Rilo Vexby', 'Miri Nolven', 'Haro Pelmor'].entries()) {
      items.splice(randomInt(items.length + 1), 0, { ask: 'Does the typed name identify the expected person?', expected,
        answers: [{ typed: i % 2 ? 'Olen Zavir' : expected, id: controls[i]! }] });
    }
    if (news) {
      const { ask, typed } = planted();
      items.splice(randomInt(items.length + 1), 0, { ask, answers: [{ typed, id: plantId }] });
      for (const ticket of tickets.values()) ticket.plant = plantId;
    }
  }
  return { batch, items, tickets, seen, gone };
}

async function send(tx: Db, { batch, items, tickets, seen, gone }: Packet) {
  if (gone.length) await tx`UPDATE harness.answer_finds SET recheck = '{"result":"changed"}', note = 'The original question could not be opened.' WHERE id = ANY(${gone}::uuid[]) AND state = 'waiting' AND state_by IS NULL`;
  if (!tickets.size || !(await roomToday(tx))) return;
  // As they were when the packet was made: otherwise another round makes a new one.
  const held = await tx<Array<{ id: string; recheck: unknown }>>`SELECT id, recheck FROM harness.answer_finds WHERE id = ANY(${[...tickets.keys()]}::uuid[]) AND state = 'waiting' AND state_by IS NULL ORDER BY id FOR UPDATE`;
  if (held.length !== tickets.size || held.some((h) => JSON.stringify(h.recheck) !== JSON.stringify(seen.get(h.id)))) return;
  const body = refusalReadsBodySchema.parse({ ask: [{ id: batch, reader: 'second', avoid: ['claude'], questions: items }] });
  const { taken } = await refusalReads.exchange(body, tx);
  if (!taken.includes(batch)) return;
  for (const [id, ticket] of tickets) await tx`UPDATE harness.answer_finds SET recheck = ${tx.json({ ...ticket, result: 'sent' })} || jsonb_build_object('sent', now()) WHERE id = ${id}`;
}

/** One server at a time writes, and only while it is switched on. Everything slow is done before. */
const written = (work: (tx: Db) => Promise<void>) => sql.begin(async (t) => {
  const tx = t as unknown as Db;
  const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext('answer_tester.recheck')) AS got`;
  if (!lock?.got || !(await enabled(tx))) return;
  await work(tx);
});
const enabled = async (db: Db): Promise<boolean> => (await db`SELECT count(*) = 2 AS enabled FROM harness.policies WHERE key IN ('answer_tester.on','answer_tester.recheck') AND value = 'true'::jsonb`)[0]!.enabled;

export async function recheckFinds() {
  if (!(await enabled(sql))) return;
  const weighed = await weigh();
  if (weighed.results.length) await written((tx) => save(tx, weighed));
  if (!(await roomToday(sql))) return;
  const packet = await pack();
  if (packet) await written((tx) => send(tx, packet));
}
