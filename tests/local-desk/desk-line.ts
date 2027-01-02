import { randomUUID } from 'node:crypto';
import type { sql as Sql } from '../../src/db/index.js';

/** These suites truncate tables and turn switches: nothing but a throwaway database on this machine. */
export function throwaway(url: string): string {
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || !/^\/quizball_room_test_[a-z0-9_]+$/.test(u.pathname) || u.search) throw new Error('Refused: not a throwaway quizball_room_test_ database on this machine');
  return url;
}

// Plays the agents' worker with its own database functions, with invented football: clubs of Tarnwick and Orvel. The desk's own
// line (`line`, `oldOrder`) makes nothing any more; its functions stay in the database until it is taken away.

export const LANGS = ['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
export const GAMES = ['moneyDrop'];
export interface Job { id: string; kind: string; lease_token: string; order_id: string | null; question_id: string | null; country: string | null; input: Record<string, unknown>; attempts: number }

/** A word that stands in every text of the question, in every language, and nowhere else. */
export const question = (mark: string, over: Record<string, unknown> = {}) => ({
  prompt: { en: `Who scored twice for Tarnwick in the ${mark} final?` },
  options: ['Arlan Moss', 'Teo Varga', 'Ilan Bruck', 'Mato Selik'].map((en, i) => ({ text: { en: `${en} ${mark}` }, is_correct: i === 1 })),
  difficulty: 'easy', why_local: 'Tarnwick is a club of the country.', ...over,
});
export const proof = (mark: string) => ({ url: 'https://orvel.example/final', title: 'The final', quote: `Teo Varga ${mark} scored both goals for Tarnwick in the final` });
/** What the page says around the sentence: all that the reader after the checker gets. */
export const passage = (mark: string) => `It rained that day. ${proof(mark).quote}. The cup went home by train.`;
export const texts = (mark: string) => Object.fromEntries(LANGS.filter((l) => l !== 'en').map((l) => [l, { prompt: `${l} ${mark}?`, options: [1, 2, 3, 4].map((n) => `${l} ${mark} ${n}`) }]));
export const idea = (n: number, country = 'ge') => ({
  country, count: 3, difficulty: 'easy', topic: `Tarnwick cup finals ${n}`, title: { en: `Cup finals ${n}`, ka: `ფინალები ${n}` }, why: { en: 'The cup starts on Friday.', ka: 'თასი პარასკევს იწყება.' },
  examples: [{ en: 'Who won the first final?', ka: 'ვინ მოიგო პირველი ფინალი?' }, { en: 'Who lost it?', ka: 'ვინ წააგო?' }],
});

/** A question made by hand as its private file has it. `mark` stands in every text. */
export const byHand = (mark: string, key: string, over: Record<string, unknown> = {}) => {
  const id = randomUUID();
  const said = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
  return {
    key, type: 'moneyDrop', market: 'ge', id, difficulty: 'easy', why: 'Tarnwick is a club of the country.',
    content: {
      id, type: 'mcq_single', prompt: said(`Who scored twice for Tarnwick in the ${mark} final?`), difficulty: 'easy', explanation: null,
      payload: { type: 'mcq_single', options: ['Arlan Moss', 'Teo Varga', 'Ilan Bruck', 'Mato Selik'].map((name, i) => ({ id: randomUUID(), text: said(`${name} ${mark}`), is_correct: i === 1 })) },
    },
    quotes: [
      { url: 'https://orvel.example/final', title: 'The final', quote: `Teo Varga ${mark} scored both goals for Tarnwick.`, heading: 'The final > Second half', section: 'Second half' },
      { url: 'https://orvel.example/squads', title: 'Squads', quote: '9 | Teo Varga | Tarnwick', kind: 'table row', columns: 'No. | Player | Club', heading: 'Squads > Tarnwick' },
    ], ...over,
  };
};
export const ALL_PASSED = { source: 'passed', blind: { state: 'passed', by: 'gpt-test', note: 'answered it alone' }, language: 'passed', repeat: { state: 'passed', by: 'gpt-test', note: 'another final' } };

const checks = (job: Job) => !['local_ideas', 'local_write', 'local_translate'].includes(job.kind);
export function line(sql: typeof Sql, seats: { claude?: string; codex?: string } = {}) {
  const claude = seats.claude ?? 'claude-premium-4';
  const codex = seats.codex ?? 'codex-1';
  const claim = async (games = GAMES, worker = 'test'): Promise<Job | undefined> => (await sql<Job[]>`SELECT * FROM harness.claim_local_desk_job(${worker}, 600, ${games}::text[])`)[0];
  const run = async (job: Job, provider: 'claude' | 'codex' = checks(job) ? 'codex' : 'claude'): Promise<string | null> => {
    const [{ id }] = await sql<Array<{ id: string | null }>>`
      SELECT harness.start_local_desk_run(${job.id}, ${job.lease_token}, ${checks(job) ? 'local-checker' : 'local-helper'}, ${provider === 'claude' ? claude : codex}, ${provider},
        ${provider === 'claude' ? 'claude-test' : 'gpt-test'}, 'test', 'test') AS id`;
    if (id) await sql`UPDATE harness.runs SET status = 'succeeded', ended_at = now() WHERE id = ${id}`;
    return id;
  };
  const done = async (job: Job, result: Record<string, unknown>): Promise<string> =>
    (await sql<Array<{ s: string }>>`SELECT harness.local_desk_job_done(${job.id}, ${job.lease_token}, ${sql.json(result as never)}) AS s`)[0]!.s;
  const good = (job: Job, mark: string, wanted = 1): Record<string, unknown> => {
    switch (job.kind) {
      case 'local_ideas': return { ideas: [idea(1), idea(2), idea(3, 'tr')] };
      case 'local_write': return { questions: Array.from({ length: wanted }, (_, i) => question(`${mark}${i}`)) };
      case 'local_check': return { pass: true, proof: proof(mark), passage: passage(mark) };
      case 'local_prove': return { pass: true };
      case 'local_compare': return { pass: true, compared: 9000 };
      case 'local_translate': return { texts: texts(mark) };
      default: return { pass: true };
    }
  };
  const step = async (mark: string, wanted = 1): Promise<Job | undefined> => {
    const job = await claim();
    if (!job) return undefined;
    await run(job);
    await done(job, good(job, mark, wanted));
    return job;
  };
  /** Everything there is to do, with an agent that is always right. */
  const all = async (mark: string, wanted = 1): Promise<string[]> => {
    const kinds: string[] = [];
    for (let job = await step(mark, wanted); job; job = await step(mark, wanted)) kinds.push(job.kind);
    return kinds;
  };
  return { claim, run, done, good, step, all };
}

/** Opens the orders in a disposable database, with a worker that can make them. */
export async function open(sql: typeof Sql, who: 'admins' | 'editors' = 'editors'): Promise<void> {
  await sql`UPDATE harness.settings SET paused = false, daily_run_limit = 100000, max_concurrent_runs = 50`;
  await sql`INSERT INTO harness.policies (key, value) VALUES ('local_desk.on', 'true'), ('local_desk.orders_on', ${sql.json(who)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await sql`INSERT INTO harness.worker_skills (skill) VALUES ('local_line:moneyDrop') ON CONFLICT (skill) DO UPDATE SET seen_at = now()`;
}
/** The morning's ideas are made already: an order's own jobs come first. */
export const noIdeasToday = (sql: typeof Sql) => sql`
  INSERT INTO harness.local_idea_mornings (day, mode, countries) VALUES ((now() AT TIME ZONE 'Asia/Tbilisi')::date, 'all', '{}') ON CONFLICT DO NOTHING`;
/** A morning of today with its jobs, whatever the hour is. */
export const beginMorning = async (sql: typeof Sql, mode: 'all' | 'country', countries: string[]) => {
  await sql`INSERT INTO harness.local_idea_mornings (day, mode, countries) VALUES ((now() AT TIME ZONE 'Asia/Tbilisi')::date, ${mode}, ${countries}) ON CONFLICT (day) DO UPDATE SET mode = EXCLUDED.mode, countries = EXCLUDED.countries`;
  for (const c of mode === 'country' ? countries : [null]) await sql`INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day, country) VALUES ('local_ideas', 'local-helper', 'moneyDrop', (now() AT TIME ZONE 'Asia/Tbilisi')::date, ${c}) ON CONFLICT DO NOTHING`;
};
export const wipe = async (sql: typeof Sql) => {
  await sql`TRUNCATE harness.local_idea_mornings, harness.local_desk_served, harness.local_desk_jobs, harness.local_desk_questions, harness.local_desk_briefs, harness.local_desk_ideas, harness.local_desk_cards, harness.local_desk_decisions, harness.local_desk_fact_flags, harness.content_marks CASCADE`;
  await sql`DELETE FROM harness.jobs WHERE brief_id IN (SELECT id FROM harness.briefs WHERE local_game IS NOT NULL)`;
  await sql`DELETE FROM harness.briefs WHERE local_game IS NOT NULL AND NOT EXISTS (SELECT 1 FROM harness.items i WHERE i.brief_id = briefs.id)`;
  await sql`DELETE FROM harness.local_desk_orders`;
  await sql`TRUNCATE harness.local_campaigns, harness.local_big_days CASCADE`;
};
/** An order of the desk's own line, as its server placed it before the ordinary line made the questions. */
export async function oldOrder(sql: typeof Sql, o: { market: string; count: number; difficulty: string; topic: string; requestKey: string }, who: { id: string; name: string }): Promise<{ id: string }> {
  const [row] = await sql<Array<{ id: string }>>`SELECT harness.local_desk_place(${who.id}::uuid, ${who.name}, ${sql.json({ market: o.market, count: o.count, difficulty: o.difficulty, topic: o.topic, key: o.requestKey } as never)}) AS id`;
  return row!;
}
export const order = (count: number, over: Record<string, unknown> = {}) => ({ game: 'moneyDrop' as const, market: 'ge', count, difficulty: 'easy' as const, topic: 'Tarnwick', requestKey: randomUUID(), ...over });
/** What the page sends back with a decision: which text its card shows. */
export const seenOf = async (sql: typeof Sql, id: string, market = 'ge'): Promise<string> =>
  (await sql<Array<{ text_hash: string }>>`SELECT text_hash FROM harness.local_desk_cards WHERE question_id = ${id}::uuid AND market = ${market}`)[0]?.text_hash ?? '0'.repeat(32);
