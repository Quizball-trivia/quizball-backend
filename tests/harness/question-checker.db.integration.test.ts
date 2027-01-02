import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The Question Checker on real Postgres: a round is ordered at night, answered through the database function the worker
 * calls, settled, and carried out everywhere the question is played. Invented questions only.
 *   QUESTION_CHECKER_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_qcheck
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/hq/hq.service.js', () => ({ hqService: { actingMember: async () => ({ kind: 'human', status: 'active', id: 'milo-qc', name: 'Milo' }) } }));
const url = process.env.QUESTION_CHECKER_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { REPORTED, questionChecker, takeOffDoubted, nightOf, nightsOf, stateOf, twoWay } = await import('../../src/modules/harness/harness.question-checker.js');
const { contentMarks, setMarkBodySchema } = await import('../../src/modules/harness/harness.marks.js');
const { gptSample, oneMakerQuestions } = await import('../../src/modules/harness/harness.gpt-sample.js');
const { gptGap } = await import('../../src/modules/harness/harness.gpt-gap.js');
const { contentHash, loadable } = await import('../../src/modules/room/content-checks.js');
const { closedQuestion, copyVersion, proposal } = await import('../../src/modules/harness/harness.question-repairs.js');

const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
const CAT = '7c7c7c7c-7777-4777-8777-7777777c7c7c';
const OPTIONS = ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'];
const MIDNIGHT = new Date('2026-12-26T20:30:00Z'); // 00:30 in Tbilisi
type Q = { id: string; question: string; options: Record<string, string>; category: string };
type Say = (checker: string, q: Q) => { wrong?: boolean; verdict?: string; note?: string } | undefined;

describe('the night and the shape of a question', () => {
  it('works from 23:00 to 11:00 in Tbilisi, one night across midnight', () => {
    expect(nightOf(new Date('2026-12-26T18:59:00Z')).night).toBe(false);
    expect(nightOf(new Date('2026-12-26T19:00:00Z'))).toEqual({ night: true, since: new Date('2026-12-26T19:00:00Z') });
    expect(nightOf(new Date('2026-12-27T06:59:00Z'))).toEqual({ night: true, since: new Date('2026-12-26T19:00:00Z') });
    expect(nightOf(new Date('2026-12-27T07:00:00Z')).night).toBe(false);
  });
  it('puts the rounds of one night together, across midnight', () => {
    const tests = { planted: 2, caught: 2, codex: 2, claude: 1 };
    const round = (at: string, over: object) => ({ status: 'done', asked: 18, result: { tests }, error: null, created_at: new Date(at), ...over });
    expect(nightsOf([
      round('2026-12-26T22:00:00Z', { status: 'checking', result: null }),
      round('2026-12-26T21:00:00Z', { status: 'held', error: 'one is blind' }),
      round('2026-12-26T20:30:00Z', { result: { switchedOff: 1, repaired: 1, tests } }),
      round('2026-12-26T19:10:00Z', {}),
      round('2026-12-26T06:00:00Z', { status: 'failed', result: null, error: 'no account' }),
    ])).toEqual([
      { day: '2026-12-26', asked: 36, off: 1, back: 1, planted: 6, codex: 6, claude: 3, stopped: 'one is blind', failed: 0, error: null },
      { day: '2026-12-25', asked: 0, off: 0, back: 0, planted: 0, codex: 0, claude: 0, stopped: null, failed: 1, error: 'no account' },
    ]);
  });
  it('says whether it really runs', () => {
    const run = { on: true, paused: false, active: 2, tests: 80, status: 'done', error: null, since: true };
    expect(stateOf(run, 'prod')).toEqual({ state: 'running', why: null });
    expect(stateOf(run, 'staging')).toMatchObject({ state: 'waiting', why: expect.stringContaining('production') });
    expect(stateOf({ ...run, paused: true }, 'prod')).toMatchObject({ state: 'waiting', why: 'all agents are paused' });
    expect(stateOf({ ...run, active: 1 }, 'prod')).toMatchObject({ state: 'waiting' });
    expect(stateOf({ ...run, status: 'failed', error: 'no account' }, 'prod')).toEqual({ state: 'failing', why: 'no account' });
    expect(stateOf({ ...run, status: 'failed', error: 'no account', since: false }, 'prod')).toMatchObject({ state: 'running' });
    expect(stateOf({ ...run, on: false, status: 'held', error: 'one is blind' }, 'prod')).toEqual({ state: 'stopped', why: 'one is blind' });
    // Held, looked at, switched on and later off by hand: nothing stopped by itself.
    expect(stateOf({ ...run, on: false, status: 'held', error: 'one is blind', since: false }, 'prod')).toEqual({ state: 'off', why: null });
  });
  it('takes four options or true and false, with exactly one right', () => {
    const options = (n: number, right: number[]) => Array.from({ length: n }, (_, i) => ({ text: L(`o${i}`), is_correct: right.includes(i) }));
    expect(closedQuestion({ category_id: CAT, prompt: L('Who?'), options: options(4, [2]) })).toMatchObject({ correctIndex: 2 });
    expect(closedQuestion({ category_id: CAT, prompt: L('True?'), options: options(2, [0]) })).toMatchObject({ correctIndex: 0 });
    for (const bad of [options(4, []), options(4, [1, 2]), options(1, [0]), [{ text: {}, is_correct: true }, { text: L('b') }]]) expect(closedQuestion({ category_id: CAT, prompt: L('Who?'), options: bad })).toBeNull();
  });
});

describe('a statement, and what a repairer hands in', () => {
  it('reads "the statement is false" as an answer, not as a fault, and C as no option', () => {
    const asked = { order: [1, 0], correctIndex: 1 };
    const said = (answer: string, verdict: string) => ({ id: 'a', answer, verdict, how: 'known', note: null, url: null });
    expect(twoWay(asked, said('A', 'wrong'))!.verdict).toBe('unsure');
    expect(twoWay(asked, said('B', 'wrong'))!.verdict).toBe('wrong');
    expect(twoWay(asked, said('A', 'ambiguous'))!.verdict).toBe('ambiguous');
    expect(twoWay(asked, said('C', 'ok'))).toMatchObject({ answer: null, verdict: 'unsure' });
    expect(twoWay({ order: [0, 1, 2, 3], correctIndex: 0 }, said('A', 'wrong'))!.verdict).toBe('wrong');
  });
  it('takes only a whole new wording in every language', () => {
    const W: Record<string, string> = { ka: 'მთვარე', ru: 'луна', el: 'φεγγάρι', ar: 'قمر' };
    const T = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : W[l] ? `${W[l]} “${en}”` : `${l} ${en}`]));
    const before = { prompt: T('Who won?'), options: OPTIONS.map(T), correctIndex: 1 };
    const fixed = { id: 'q', action: 'fixed' as const, question: T('Who won in 2041?'), options: before.options, answer: 'B', note: 'n' };
    expect(proposal(before, fixed)).toEqual({ ...before, prompt: fixed.question });
    expect(proposal(before, { ...fixed, question: before.prompt })).toBe('Nothing was changed');
    expect(proposal(before, { ...fixed, question: before.prompt, answer: 'C' })).toMatchObject({ correctIndex: 2 });
    expect(proposal(before, { ...fixed, answer: 'E' })).toMatch(/not complete/);
    expect(proposal(before, { ...fixed, options: before.options.slice(1) })).toMatch(/not complete/);
    expect(proposal(before, { ...fixed, question: { ...fixed.question, ka: '' } })).toMatch(/Missing in: ka/);
    expect(proposal(before, { ...fixed, question: T('Which club is pictured?') })).toMatch(/picture/);
    expect(proposal(before, { id: 'q', action: 'leave_off', note: 'It keeps changing' })).toBe('It keeps changing');
    // True stays left and False right, whichever way round they come back.
    const statement = { prompt: T('Rover FC won in 2041.'), options: ['True', 'False'].map(T), correctIndex: 0 };
    const turned = { ...fixed, question: statement.prompt, options: [...statement.options].reverse(), answer: 'A' };
    expect(proposal(statement, turned)).toEqual({ ...statement, correctIndex: 1 });
    expect(proposal(statement, { ...turned, options: ['Yes', 'No'].map(T) })).toMatch(/two options/);
  });
});

describe.skipIf(!url)('the Question Checker on real Postgres', () => {
  let codexModel = 'gpt-6.3-astra';
  afterAll(async () => { await db.sql?.end(); });
  const ids: string[] = [];
  const add = async (n: number, over: { type?: string; image?: boolean; rights?: number[]; id?: string } = {}) => {
    const id = over.id ?? randomUUID();
    const options = over.type === 'true_false' ? ['True', 'False'] : OPTIONS;
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt, created_at) VALUES (${id}::uuid, ${CAT}::uuid, ${over.type ?? 'mcq_single'}, 'easy', 'published', ${db.sql.json(L(`Which moon club won invented cup ${n}?`))}, now() - make_interval(hours => ${n}))`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: over.type ?? 'mcq_single', options: options.map((en, i) => ({ id: String(i), text: L(en), is_correct: (over.rights ?? [1]).includes(i) })), ...(over.image ? { image: { url: 'x' } } : {}) })})`;
    return id;
  };
  beforeEach(async () => {
    await db.sql`DELETE FROM harness.content_rounds`; await db.sql`DELETE FROM content_checks WHERE game = 'bank'`; await db.sql`DELETE FROM harness.question_check_tests`;
    await db.sql`DELETE FROM campaign_quizzes WHERE slug = 'moon-league'`; await db.sql`DELETE FROM partner_content_pool`; await db.sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
    // (The migrations themselves bring the questions of a few quiz pages.)
    await db.sql.begin(async (tx) => { await tx`SELECT set_config('quizball.campaign_quiz_write', 'on', true)`; await tx`UPDATE questions SET status = 'archived' WHERE status = 'published'`; });
    await db.sql`DELETE FROM questions WHERE category_id = ${CAT}::uuid OR category_id IN (SELECT id FROM categories WHERE slug = 'mars-league-qc')`;
    await db.sql`INSERT INTO categories (id, slug, name) VALUES (${CAT}::uuid, 'moon-league-check', ${db.sql.json(L('Moon League'))}) ON CONFLICT (id) DO NOTHING`;
    ids.length = 0;
    for (let n = 0; n < 12; n += 1) ids.push(await add(n));
    for (let n = 0; n < 2; n += 1) await db.sql`INSERT INTO harness.question_check_tests (category, payload, fault) VALUES ('Moon League', ${db.sql.json({ prompt: L(`Which club won wrong cup ${n}?`), options: OPTIONS.map(L), correctIndex: 0 })}, 'the wrong club is marked')`;
    await db.sql`UPDATE harness.policies SET value = '360'::jsonb WHERE key = 'content_check.bank.per_day'`;
    await questionChecker.switchOn(true, 'a test');
  });
  const round = async () => (await db.sql<Array<{ asked: Array<{ id: string; order: number[]; correctIndex: number; test?: boolean }> }>>`SELECT asked FROM harness.content_rounds WHERE game = 'bank' AND status = 'checking'`)[0];
  const last = async () => (await db.sql<Array<{ status: string; result: Record<string, unknown>; error: string | null }>>`SELECT status, result, error FROM harness.content_rounds WHERE game = 'bank' AND status <> 'checking' ORDER BY number DESC LIMIT 1`)[0]!;
  const statusOf = async (id: string) => (await db.sql<Array<{ status: string }>>`SELECT status FROM questions WHERE id = ${id}::uuid`)[0]!.status;
  /** Both agents answer through the function the worker calls; without `say` they know the right answer. */
  async function answer(say: Say = () => undefined) {
    const jobs = await db.sql<Array<{ id: string; input: { checker: string; questions: Q[] } }>>`
      UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE kind = 'content_check' AND status = 'queued' RETURNING id, input`;
    const { asked } = (await round())!;
    for (const job of jobs) {
      const items = job.input.questions.map((q) => {
        const a = asked.find((x) => x.id === q.id)!;
        // Without a word from the test they know every answer, and so notice what is planted.
        const said = say(job.input.checker, q) ?? (a.test ? { wrong: true } : undefined);
        const right = a.order.indexOf(a.correctIndex);
        return { id: q.id, answer: 'ABCD'[said?.wrong ? (right + 1) % a.order.length : right], value: null, verdict: said?.verdict ?? 'ok', how: 'web', note: said?.note ?? null, url: 'https://stats.moonleague.org/proof', translations: [] };
      });
      const model = job.input.checker === 'codex' ? codexModel : 'claude-opus-5-5';
      const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) SELECT id, agent_slug, ${model.startsWith('claude-') ? 'claude' : 'codex'}, ${model}, 't', 't', 'succeeded', clock_timestamp() FROM harness.jobs WHERE id = ${job.id}::uuid RETURNING id`;
      const [{ ok }] = await db.sql<Array<{ ok: boolean }>>`SELECT harness.content_check_done(${job.id}::uuid, (SELECT lease_token FROM harness.jobs WHERE id = ${job.id}::uuid), ${run!.id}::uuid, ${db.sql.json(items)}) AS ok`;
      expect(ok).toBe(true);
      await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${job.id}::uuid`;
    }
    return jobs;
  }

  it('orders nothing by day, and at night one round at a time without our answer', async () => {
    await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    expect(await round()).toBeUndefined();
    await add(99, { image: true });
    await Promise.all([questionChecker.runDue(MIDNIGHT), questionChecker.runDue(MIDNIGHT)]);
    const jobs = await db.sql<Array<{ input: { questions: Q[] } }>>`SELECT input FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued'`;
    expect(jobs).toHaveLength(2);
    const planted = (await round())!.asked.filter((a) => a.test).map((a) => a.id);
    expect(planted).toHaveLength(2);
    expect(jobs[0]!.input.questions.map((q) => q.id).filter((id) => !planted.includes(id)).sort()).toEqual([...ids].sort());
    expect(jobs[0]!.input.questions[0]!.category).toBe('Moon League');
    expect(JSON.stringify(jobs[0]!.input)).not.toMatch(/correctIndex|"order"|"test"|is_correct/);
  });

  it('takes nothing off when a second Claude model stood in for Codex, and asks about it again', async () => {
    codexModel = 'claude-sonnet-5-5';
    try {
      await questionChecker.runDue(MIDNIGHT);
      await answer((_checker, q) => (q.id === ids[0] ? { wrong: true } : undefined));
      await questionChecker.runDue(MIDNIGHT);
    } finally { codexModel = 'gpt-6.3-astra'; }
    expect(await last()).toMatchObject({ status: 'done', result: { confirmed: 11, switchedOff: 0, secondLook: 1 } });
    expect(await statusOf(ids[0]!)).toBe('published');
  });

  it('a live question whose facts only Claude checked is the first GPT reads, once its account has room', async () => {
    const [alone, both, neon, off, person, picture, broken] = [await add(700), await add(701), await add(702), await add(703), await add(704), await add(705), await add(706)];
    const checked = async (id: string, ...models: string[]) => {
      const [item] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.items (mode, contract_version, difficulty, payload, version, question_id) SELECT mode, version, 'easy', '{}', 1, ${id}::uuid FROM harness.contracts LIMIT 1 RETURNING id`;
      for (const model of models) {
        const [job] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.jobs (kind, agent_slug, status, item_id, item_version, input, finished_at) VALUES ('fact_check', 'fact-checker', 'done', ${item!.id}, 1, '{}', now()) RETURNING id`;
        await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${job!.id}, 'fact-checker', ${model.startsWith('gpt') ? 'codex' : 'claude'}, ${model}, '1', 't', 'succeeded')`;
      }
    };
    await checked(alone, 'claude-sonnet-5-6'); await checked(both, 'claude-sonnet-5-6', 'gpt-6.3-astra'); await checked(neon, 'claude-sonnet-5-6'); await checked(off, 'claude-sonnet-5-6');
    for (const id of [person, picture, broken]) await checked(id, 'claude-sonnet-5-6');
    await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('bank', ${neon}, 'neon', 'gemini-4-neon', 'x', 'ok', 'known'), ('bank', ${person}, 'person', NULL, 'x', 'ok', 'known')`;
    await db.sql`UPDATE questions SET status = 'archived' WHERE id = ${off}::uuid`;
    await db.sql`UPDATE question_payloads SET payload = payload || '{"image": "x.webp"}' WHERE question_id = ${picture}::uuid`;
    await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${broken}::uuid, now(), now(), 3)`;
    const room = (waits: string[]) => db.sql`UPDATE harness.accounts SET status = 'active', reserved_for_people = false, blocked_until = NULL, windows = ${db.sql.json({ seven_day: { status: 'allowed', utilization: 0.2, resets_at: new Date(Date.now() + 9e7).toISOString(), seen_at: new Date().toISOString(), waits } })} WHERE provider = 'codex'`;
    await room(['stored']);
    expect(await oneMakerQuestions(db.sql, 3)).toEqual([]);
    await room([]);
    expect(await oneMakerQuestions(db.sql, 3)).toEqual([alone]);
    for (let n = 0; n < 30; n += 1) await add(710 + n);
    await questionChecker.runDue(MIDNIGHT);
    expect((await round())!.asked.find((a) => a.id === alone)).toMatchObject({ again: true });
    // Asked once, it does not come first in every round of the next days.
    expect(await oneMakerQuestions(db.sql, 3)).toEqual([]);
  });

  it('gives GPT one in twenty of what a second Claude read, first, once its account has room, and counts them', async () => {
    let id = randomUUID();
    while (parseInt(createHash('md5').update(id).digest('hex').slice(0, 6), 16) % 20 !== 0) id = randomUUID();
    await add(500, { id });
    await db.sql`UPDATE harness.accounts SET windows = '{}'::jsonb WHERE provider = 'codex'`;
    const answers = async () => { await questionChecker.runDue(MIDNIGHT); await answer(); await questionChecker.runDue(MIDNIGHT); };
    codexModel = 'claude-sonnet-5-5';
    try { await answers(); } finally { codexModel = 'gpt-6.3-astra'; }
    const before = await gptGap(db.sql);
    expect(before.instead).toBeGreaterThanOrEqual(13);
    expect(before.oneMaker).toBeGreaterThanOrEqual(1);
    const week = (over: object) => db.sql`UPDATE harness.accounts SET status = 'active', reserved_for_people = false, blocked_until = NULL, windows = ${db.sql.json({ seven_day: { status: 'allowed', utilization: 0.2, resets_at: new Date(Date.now() + 9e7).toISOString(), seen_at: new Date().toISOString(), waits: [], ...over } })} WHERE provider = 'codex'`;
    for (const no of [{ waits: ['stored'] }, { waits: undefined }, { seen_at: new Date(Date.now() - 7.2e6).toISOString() }]) {
      await week(no);
      expect(await gptSample(db.sql, 'bank')).toEqual([]);
    }
    await week({});
    // train-5a OFF parity: with hurt.auto OFF, gptSample returns [] (no priority changes).
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
    expect(await gptSample(db.sql, 'bank')).toEqual([]);
    await db.sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'hurt.auto'`;
    expect(await gptSample(db.sql, 'bank')).toContain(id);
    // Asked again the moment it has room, however many new ones wait.
    await db.sql`UPDATE harness.content_rounds SET created_at = created_at - interval '1 day', finished_at = finished_at - interval '1 day'`;
    await db.sql`UPDATE harness.question_watch SET doubts = 0`;
    for (let n = 0; n < 30; n += 1) await add(600 + n);
    await questionChecker.runDue(MIDNIGHT);
    expect((await round())!.asked.find((a) => a.id === id)).toMatchObject({ again: true });
    await answer((checker, q) => (q.id === id && checker === 'codex' ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    // GPT alone objects: a doubt, and the question stays.
    expect([await statusOf(id), (await db.sql<Array<{ doubts: number }>>`SELECT doubts FROM harness.question_watch WHERE question_id = ${id}::uuid`)[0]!.doubts]).toEqual(['published', 1]);
    // What GPT read again was still read by a second Claude first. GPT's own round counts as a check, not as one without a second maker.
    const again = (await db.sql`SELECT 1 FROM harness.content_rounds, jsonb_array_elements(asked) a WHERE status = 'done' AND a ? 'again'`).length;
    const after = { instead: before.instead, again, objected: 1, checks: before.checks + 1, oneMaker: before.oneMaker };
    expect(await gptGap(db.sql)).toEqual(after);
    // An ordinary check later writes over GPT's word on the question; what GPT said that day stays counted.
    await db.sql`UPDATE content_checks SET verdict = 'ok', model = 'claude-sonnet-5-5', checked_at = now() WHERE item_id = ${id} AND checker = 'codex'`;
    expect(await gptGap(db.sql)).toEqual(after);
    // A run can name a Claude without its maker.
    await db.sql`UPDATE harness.content_round_answers SET model = 'sonnet-5-5' WHERE checker = 'codex' AND model LIKE 'claude-%'`;
    expect(await gptGap(db.sql)).toEqual(after);
    // What a second Claude read ten days ago is not of this week, whenever GPT read it again.
    await db.sql`UPDATE harness.content_rounds SET finished_at = finished_at - interval '9 days' WHERE id IN (SELECT round_id FROM harness.content_round_answers WHERE checker = 'codex' AND model LIKE 'sonnet-%')`;
    expect(await gptGap(db.sql)).toEqual({ ...after, instead: 0, again: 0, objected: 0 });
    expect(await gptSample(db.sql, 'bank')).not.toContain(id);
    // One with a doubt belongs to the sample too; when a second Claude reads it once more, it does not come first in every round.
    await db.sql`DELETE FROM harness.content_rounds`;
    await db.sql`UPDATE content_checks SET model = 'claude-sonnet-5-5' WHERE item_id = ${id} AND checker = 'codex'`;
    codexModel = 'claude-sonnet-5-5';
    try {
      await questionChecker.runDue(MIDNIGHT);
      expect((await round())!.asked.find((a) => a.id === id)).toMatchObject({ again: true, doubted: true });
      await answer();
      await questionChecker.runDue(MIDNIGHT);
    } finally { codexModel = 'gpt-6.3-astra'; }
    expect(await gptSample(db.sql, 'bank')).not.toContain(id);
    await db.sql`UPDATE harness.content_rounds SET created_at = created_at - interval '3 days'`;
    expect(await gptSample(db.sql, 'bank')).toContain(id);
    await db.sql`UPDATE harness.accounts SET windows = '{}'::jsonb WHERE provider = 'codex'`;
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
  });

  it('a second Claude hands no question to a person, and does not take back what Codex said', async () => {
    const watched = async (id: string) => (await db.sql<Array<{ doubts: number }>>`SELECT doubts FROM harness.question_watch WHERE question_id = ${id}::uuid`)[0]?.doubts;
    const said = () => db.sql`SELECT model, verdict FROM content_checks WHERE game = 'bank' AND item_id = ${ids[1]!} AND checker = 'codex'`;
    await questionChecker.runDue(MIDNIGHT);
    await answer((checker, q) => (q.id === ids[1] && checker === 'codex' ? { verdict: 'ambiguous', note: 'two clubs fit' } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await watched(ids[1]!)).toBe(1);
    codexModel = 'claude-sonnet-5-5';
    try {
      for (let n = 0; n < 4; n += 1) {
        await answer((_checker, q) => (q.id === ids[0] ? { wrong: true } : undefined));
        await questionChecker.runDue(MIDNIGHT);
      }
    } finally { codexModel = 'gpt-6.3-astra'; }
    expect([await watched(ids[0]!), await watched(ids[1]!)]).toEqual([2, 1]);
    expect(await said()).toMatchObject([{ model: 'gpt-6.3-astra', verdict: 'ambiguous' }]);
    expect((await questionChecker.status()).doubts).toEqual([]);
  });

  it('stopped by Postgres while somebody holds a question, it changes nothing and settles the round the next time', async (test) => {
    if ((await db.sql`SELECT 1 FROM pg_proc WHERE proname = 'kick_off_copies_follow'`).length === 0) return test.skip();
    const [{ pool }] = await db.sql<Array<{ pool: string }>>`SELECT (kick_off_copy_ids(${ids[2]!}::uuid))[1] AS pool`;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qc2', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 2?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    await questionChecker.runDue(MIDNIGHT);
    await answer((_checker, q) => (q.id === ids[0] ? { wrong: true } : undefined));
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const script = db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM questions WHERE id = ${ids[2]!}::uuid FOR UPDATE`; await pause(500);
      await tx`UPDATE questions SET prompt = prompt || '{"ka": "better"}' WHERE id = ${ids[2]!}::uuid`;
    });
    await pause(50);
    await questionChecker.runDue(MIDNIGHT);
    await script;
    expect([(await round())!.asked.length > 0, await statusOf(ids[0]!)]).toEqual([true, 'published']);
    expect((await db.sql`SELECT payload->'prompt'->>'ka' AS ka FROM room_pool WHERE item_id = ${pool}`)[0]!.ka).toBe('better');
    await questionChecker.runDue(MIDNIGHT);
    expect([(await last()).status, await statusOf(ids[0]!)]).toEqual(['done', 'archived']);
  });

  it('takes a question both turn down off everywhere, keeps one only one turns down, and a person can put it back', async () => {
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${ids[0]!}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qc', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    await db.sql`INSERT INTO partner_content_pool (partner_slug, game_id, question_id) VALUES ('moonbet', 'countdown', ${ids[0]!}::uuid)`;
    await questionChecker.runDue(MIDNIGHT);
    await answer((checker, q) => (q.id === ids[0] ? { wrong: true } : q.id === ids[1] && checker === 'codex' ? { verdict: 'ambiguous', note: 'two clubs fit' } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await last()).toMatchObject({ status: 'done', result: { confirmed: 10, switchedOff: 1, secondLook: 1 } });
    const on = async () => [await statusOf(ids[0]!), ...(await db.sql`SELECT enabled FROM room_pool WHERE item_id = ${pool}`).map((r) => r.enabled), ...(await db.sql`SELECT active FROM partner_content_pool`).map((r) => r.active)];
    expect(await on()).toEqual(['archived', false, false]);
    expect(await statusOf(ids[1]!)).toBe('published');
    const status = await questionChecker.status();
    expect(status).toMatchObject({ on: true, total: 11, asked: 11 });
    expect(status.off).toMatchObject([{ id: ids[0], category: 'Moon League' }]);
    expect(status.off[0]!.reason).toContain('gave another answer');

    await questionChecker.putBack(ids[0]!, 'Ada');
    expect(await on()).toEqual(['published', true, true]);
    await expect(questionChecker.putBack(ids[0]!, 'Ada')).rejects.toThrow();
    // Theirs as it reads: the checkers may say what they like.
    await answer((_c, q) => (q.id === ids[0] ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await statusOf(ids[0]!)).toBe('published');
  });

  it('leaves out by rule a question whose repair failed two days ago and that nobody decided on; not a fresh failure, not one a person edited', async () => {
    await questionChecker.runDue(MIDNIGHT);
    await answer((_c, q) => (q.id === ids[0] || q.id === ids[1] ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    await db.sql`DELETE FROM harness.question_repairs WHERE question_id IN (${ids[0]!}::uuid, ${ids[1]!}::uuid)`;
    for (const [id, days] of [[ids[0]!, 3], [ids[1]!, 1]] as const) {
      // Nobody edited it since it went off (a trigger keeps updated_at, so the off time is moved after it).
      await db.sql`UPDATE harness.question_watch w SET off_at = greatest(q.updated_at, qp.updated_at) + interval '1 second' FROM questions q JOIN question_payloads qp ON qp.question_id = q.id
        WHERE q.id = w.question_id AND w.question_id = ${id}::uuid AND w.off_at IS NOT NULL`;
      await db.sql`INSERT INTO harness.question_repairs (question_id, state, before, note, created_at, decided_at)
        VALUES (${id}::uuid, 'failed', '{}'::jsonb, 'no small change fixes it', now() + interval '1 minute', now() - make_interval(days => ${days}))`;
    }
    expect((await db.sql`SELECT count(*)::int AS n FROM harness.question_watch WHERE off_at IS NOT NULL AND off_by IS NULL AND question_id IN (${ids[0]!}::uuid, ${ids[1]!}::uuid)`)[0]!.n).toBe(2);
    // Switched off: no rule.
    await db.sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'content_check.bank.on'`;
    expect(await questionChecker.leaveOutFailed()).toBe(0);
    await db.sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'content_check.bank.on'`;
    expect(await questionChecker.leaveOutFailed()).toBe(1);
    const by = async (id: string) => (await db.sql<Array<{ off_by: string | null }>>`SELECT off_by FROM harness.question_watch WHERE question_id = ${id}::uuid`)[0]!.off_by;
    expect([await by(ids[0]!), await by(ids[1]!)]).toEqual(['rule:repair-failed', null]);
    expect(await statusOf(ids[0]!)).toBe('archived');
    // A person edits the other one: it waits for them, whatever the days say.
    await db.sql`UPDATE harness.question_repairs SET decided_at = now() - interval '5 days' WHERE question_id = ${ids[1]!}::uuid`;
    // Only an option changed: that is an edit too.
    await db.sql`UPDATE question_payloads SET updated_at = now() WHERE question_id = ${ids[1]!}::uuid`;
    await db.sql`UPDATE harness.question_watch SET off_at = off_at - interval '1 day' WHERE question_id = ${ids[1]!}::uuid`;
    expect(await questionChecker.leaveOutFailed()).toBe(0);
    expect(await by(ids[1]!)).toBeNull();
  });

  it('a person leaves out a question the checkers took off: nothing mends it, no list asks about it, and the undo of a removal brings it back with its copies', async () => {
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${ids[0]!}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-lo', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    await db.sql`INSERT INTO partner_content_pool (partner_slug, game_id, question_id) VALUES ('moonbet', 'countdown', ${ids[0]!}::uuid)`;
    const on = async () => [await statusOf(ids[0]!), ...(await db.sql`SELECT enabled FROM room_pool WHERE item_id = ${pool}`).map((r) => r.enabled), ...(await db.sql`SELECT active FROM partner_content_pool`).map((r) => r.active)];
    // Nothing the checkers took off: nothing to leave out.
    await expect(questionChecker.leaveOut(ids[0]!, 'Ada')).rejects.toThrow(/has not taken this question off/);
    await questionChecker.runDue(MIDNIGHT);
    await answer((_c, q) => (q.id === ids[0] ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await on()).toEqual(['archived', false, false]);
    expect((await questionChecker.status()).off.map((o) => o.id)).toEqual([ids[0]]);

    const left = await questionChecker.leaveOut(ids[0]!, 'Ada');
    expect(left).toMatchObject({ status: 'archived', taken: { by: 'Ada', at: expect.any(String) } });
    await expect(questionChecker.leaveOut(ids[0]!, 'Bo')).rejects.toThrow(/decided on it already/);
    await expect(questionChecker.putBack(ids[0]!, 'Bo')).rejects.toThrow(/Ada took it out/);
    // The nights go on without it: it waits for nobody, and no repair is asked for.
    const repairs = (await db.sql`SELECT 1 FROM harness.question_repairs WHERE question_id = ${ids[0]!}::uuid AND state NOT IN ('failed', 'back')`).length;
    for (let i = 0; i < 2; i += 1) { await questionChecker.runDue(MIDNIGHT); await answer(); }
    expect((await db.sql`SELECT 1 FROM harness.question_repairs WHERE question_id = ${ids[0]!}::uuid AND state NOT IN ('failed', 'back')`).length).toBe(repairs);
    expect((await questionChecker.status()).off).toEqual([]);
    expect((await questionChecker.status()).counts).toMatchObject({ off: 0, person: 0 });
    expect(await on()).toEqual(['archived', false, false]);

    expect(await questionChecker.takeBack(ids[0]!, left.taken!.at, 'Ada')).toEqual({ id: ids[0], left: null });
    expect(await on()).toEqual(['published', true, true]);
  });

  it('takes nothing off that a person marked Good, whenever they did, themselves or its Kick Off copy: a person decides', async () => {
    const [{ id: copy }] = await db.sql<[{ id: string }]>`SELECT 'zq-' || left(encode(sha256(convert_to(${ids[1]!}, 'UTF8')), 'hex'), 16) AS id`;
    const good = (game: string, shelf: string, item: string) => db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id)
      VALUES (${game}, ${shelf}, ${item}, 'good', '{}', '', 'Invented', '[]', '{}', '', 'Milo', 'milo-qc')`;
    try {
      await questionChecker.runDue(MIDNIGHT);
      await good('daily-challenges', 'bank', ids[0]!);
      await good('zone-match', 'kickoff', copy);
      await answer((_c, q) => (ids.slice(0, 3).includes(q.id) ? { wrong: true } : undefined));
      await questionChecker.runDue(MIDNIGHT);
      expect(await Promise.all(ids.slice(0, 3).map(statusOf))).toEqual(['published', 'published', 'archived']);
      expect((await questionChecker.status()).doubts.map((d) => d.id).sort()).toEqual(ids.slice(0, 2).sort());
    } finally { await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'milo-qc'`; }
  });

  it('loses no Good mark that is given while a round is settled', async () => {
    const other = postgres(url!, { max: 1, onnotice: () => undefined });
    const good = (id: string) => contentMarks.set('daily-challenges', 'bank', setMarkBodySchema.parse({ itemId: id, mark: 'good', title: 'Invented' }), 'u');
    const waits = async (n = 1) => { await vi.waitFor(async () => expect(await other`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).toHaveLength(n), { timeout: 20_000, interval: 50 }); };
    try {
      // Somebody is writing one: the round waits for it, and reads it.
      await questionChecker.runDue(MIDNIGHT);
      await answer((_c, q) => (q.id === ids[0] ? { wrong: true } : undefined));
      let settled: Promise<unknown> = Promise.resolve();
      await other.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock_shared(hashtext('harness_good_marks'))`;
        await tx`INSERT INTO harness.content_marks (game, shelf, item_id, mark, title, member, member_id) VALUES ('daily-challenges', 'bank', ${ids[0]!}, 'good', 'Invented', 'Milo', 'milo-qc')`;
        settled = questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
        await vi.waitFor(async () => expect(await tx`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`).not.toHaveLength(0), { timeout: 20_000, interval: 50 });
      });
      await settled;
      expect(await statusOf(ids[0]!)).toBe('published');
      // The question goes off first: whoever marks it that moment hears so, and is not told that the mark counts.
      let said: Promise<unknown> = Promise.resolve();
      await db.sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_good_marks'))`;
        await tx`UPDATE questions SET status = 'archived' WHERE id = ${ids[1]!}::uuid`;
        said = good(ids[1]!).then(() => 'marked', (e: Error) => e.message);
        await waits();
      });
      expect(await said).toContain('took it out of the game');
      expect(await db.sql`SELECT 1 FROM harness.content_marks WHERE item_id = ${ids[1]!}`).toHaveLength(0);
      // One that was off before is marked like any other.
      expect((await good(ids[1]!)).marks).toMatchObject([{ mark: 'good' }]);
    } finally {
      await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'milo-qc'`;
      await other.end();
    }
  }, 60_000);
  it('asks a doubted question again first, and after three single objections leaves it for a person', async () => {
    for (let n = 0; n < 3; n += 1) {
      await questionChecker.runDue(MIDNIGHT);
      expect((await round())!.asked.some((a) => a.id === ids[5])).toBe(true);
      await answer((checker, q) => (q.id === ids[5] && checker === 'claude' ? { verdict: 'stale', note: 'will change' } : undefined));
      await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    }
    const { doubts } = await questionChecker.status();
    expect(doubts).toMatchObject([{ id: ids[5], reason: 'Claude: no longer true, or will not stay true (will change)' }]);
    // A person says it is right as it reads.
    await questionChecker.putBack(ids[5]!, 'Ada');
    expect((await questionChecker.status()).doubts).toEqual([]);
    expect(await db.sql`SELECT verdict FROM content_checks WHERE game = 'bank' AND checker = 'person' AND item_id = ${ids[5]!}`).toHaveLength(1);
    expect(await statusOf(ids[5]!)).toBe('published');
  });

  it('asks what players reported before everything else, however much is doubted, and a round that fails with it holds nothing up', async () => {
    await db.sql`UPDATE harness.policies SET value = '6'::jsonb WHERE key = 'content_check.bank.per_day'`;
    try {
      const watch = (id: string, at: Date) => db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT id, ${at}, updated_at, 1 FROM questions WHERE id = ${id}::uuid`;
      for (const id of ids.slice(0, 5)) await watch(id, new Date('2026-12-01T00:00:00Z'));
      const reported = ids.slice(6, 11);
      for (const id of reported) await watch(id, REPORTED);
      const asked = async () => (await round())!.asked.filter((a) => !a.test).map((a) => a.id);
      await questionChecker.runDue(MIDNIGHT);
      const first = await asked();
      expect(first).toHaveLength(6);
      expect(first).toEqual(expect.arrayContaining(reported));
      await db.sql`UPDATE harness.content_rounds SET status = 'failed', created_at = ${MIDNIGHT} WHERE game = 'bank'`;
      await db.sql`UPDATE harness.jobs SET status = 'cancelled' WHERE status = 'queued'`;
      await questionChecker.runDue(new Date(MIDNIGHT.getTime() + 86_400_000));
      const next = await asked();
      expect(next.filter((id) => ids.slice(0, 5).includes(id))).toHaveLength(4);
      expect(next.filter((id) => reported.includes(id))).toEqual([]);
    } finally { await db.sql`UPDATE harness.policies SET value = '360'::jsonb WHERE key = 'content_check.bank.per_day'`; }
  });

  it('leaves room for others beside what players reported, so that a wrong one goes off in its first round', async () => {
    for (let n = 20; n < 28; n += 1) ids.push(await add(n));
    const reported = ids.slice(0, 10);
    for (const id of reported) await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT id, ${REPORTED}, updated_at, 1 FROM questions WHERE id = ${id}::uuid`;
    await questionChecker.runDue(MIDNIGHT);
    const asked = (await round())!.asked.filter((a) => !a.test).map((a) => a.id);
    const mine = asked.filter((id) => reported.includes(id));
    expect([asked.length, mine.length]).toEqual([15, 5]);
    await answer((_c, q) => (q.id === mine[0] ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await statusOf(mine[0]!)).toBe('archived');
  });

  it('keeps enough others beside repaired, reported and doubted ones and those left to a person', async () => {
    for (let n = 30; n < 50; n += 1) ids.push(await add(n));
    const [repaired, reported, doubted, left] = [ids.slice(0, 4), ids.slice(4, 10), ids.slice(10, 15), ids.slice(15, 18)];
    const watch = (id: string, at: Date, doubts: number) => db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT id, ${at}, updated_at - make_interval(mins => ${doubts > 2 ? 5 : 0}), ${doubts} FROM questions WHERE id = ${id}::uuid`;
    for (const id of reported) await watch(id, REPORTED, 1);
    for (const id of doubted) await watch(id, new Date('2026-12-01T00:00:00Z'), 2);
    // Edited since they were asked, so they come before the others, which have all had their turn.
    for (const id of left) await watch(id, new Date('2026-12-01T00:00:00Z'), 3);
    for (const id of ids.slice(18)) await watch(id, new Date('2026-12-02T00:00:00Z'), 0);
    const text = (id: string) => ({ prompt: L(`Which moon club won repaired cup ${ids.indexOf(id)}?`), options: OPTIONS.map(L), correctIndex: 1 });
    try {
      for (const id of repaired) {
        await db.sql`UPDATE questions SET status = 'archived' WHERE id = ${id}::uuid`;
        await db.sql`INSERT INTO harness.question_repairs (question_id, state, before, after, objections) VALUES (${id}::uuid, 'proposed', ${db.sql.json(text(id))}, ${db.sql.json(text(id))}, 'Two clubs fit')`;
      }
      await questionChecker.runDue(MIDNIGHT);
      const asked = (await round())!.asked.filter((a) => !a.test);
      const own = asked.filter((a) => !(a as { repair?: string }).repair).map((a) => a.id);
      expect([asked.length, own.length]).toEqual([18, 14]);
      expect(own.filter((id) => [...reported, ...doubted, ...left].includes(id))).toHaveLength(4);
      // One place is for a doubt from before, however many reports wait.
      expect([reported, doubted].map((some) => own.filter((id) => some.includes(id)).length)).toEqual([3, 1]);
      const wrong = own.find((id) => reported.includes(id))!;
      await answer((_c, q) => (q.id === wrong ? { wrong: true } : undefined));
      await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
      expect(await statusOf(wrong)).toBe('archived');
    } finally { await db.sql`DELETE FROM harness.question_repairs`; }
  });

  it('gives the only place for a doubt to the older one, and to a report when that one cannot be asked', async () => {
    await db.sql`UPDATE harness.policies SET value = '10'::jsonb WHERE key = 'content_check.bank.per_day'`;
    try {
      const watch = (id: string, at: Date) => db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT id, ${at}, updated_at, 1 FROM questions WHERE id = ${id}::uuid`;
      const doubted = async () => (await round())!.asked.filter((a) => a.doubted).map((a) => a.id);
      const older = await add(60);
      await watch(older, new Date('2026-12-01T00:00:00Z'));
      await watch(ids[0]!, REPORTED);
      await questionChecker.runDue(MIDNIGHT);
      expect(await doubted()).toEqual([older]);
      await db.sql`UPDATE harness.content_rounds SET status = 'done', created_at = ${MIDNIGHT} WHERE game = 'bank'`;
      await db.sql`UPDATE harness.jobs SET status = 'cancelled' WHERE status = 'queued'`;
      await db.sql`UPDATE question_payloads SET payload = payload || '{"image": {"url": "x"}}' WHERE question_id = ${older}::uuid`;
      await questionChecker.runDue(new Date(MIDNIGHT.getTime() + 86_400_000));
      expect(await doubted()).toEqual([ids[0]]);
    } finally { await db.sql`UPDATE harness.policies SET value = '360'::jsonb WHERE key = 'content_check.bank.per_day'`; }
  });

  it('a label corrected in the middle of a round is no new text: the third objection still reaches a person', async () => {
    for (let n = 0; n < 3; n += 1) {
      await questionChecker.runDue(MIDNIGHT);
      if (n === 2) {
        await db.sql`UPDATE questions SET difficulty = 'hard', updated_at = clock_timestamp() WHERE id = ${ids[5]!}::uuid`;
        await db.sql`UPDATE harness.question_watch w SET seen_at = q.updated_at FROM questions q WHERE q.id = w.question_id AND q.id = ${ids[5]!}::uuid`;
      }
      await answer((checker, q) => (q.id === ids[5] && checker === 'claude' ? { verdict: 'stale', note: 'will change' } : undefined));
      await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    }
    expect((await questionChecker.status()).doubts).toMatchObject([{ id: ids[5] }]);
  });

  it('starts with new questions, then the ones asked longest ago', async () => {
    await db.sql`UPDATE harness.policies SET value = '4'::jsonb WHERE key = 'content_check.bank.per_day'`;
    const night = (n: number) => new Date(MIDNIGHT.getTime() + n * 86_400_000);
    const seen: string[][] = [];
    for (let n = 0; n < 4; n += 1) {
      await db.sql`UPDATE harness.content_rounds SET created_at = created_at - interval '1 day'`;
      await db.sql`DELETE FROM harness.content_rounds WHERE status <> 'checking'`;
      await questionChecker.runDue(night(n));
      seen.push((await round())!.asked.filter((a) => !a.test).map((a) => a.id).sort());
      await answer();
      await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    }
    await db.sql`UPDATE harness.policies SET value = '360'::jsonb WHERE key = 'content_check.bank.per_day'`;
    expect(seen.map((s) => s.map((id) => ids.indexOf(id)).sort((a, b) => a - b))).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11], [0, 1, 2, 3]]);
  });

  /** Read, then pressed. */
  const out = async (id: string, by: string) => questionChecker.takeOut(id, by, (await questionChecker.byHand(id)).version);
  it('a person takes a question out everywhere; no agent mends it, no list asks about it, and only the undo of that very removal brings it back', async () => {
    const id = ids[0]!;
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${id}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qo', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    await db.sql`INSERT INTO partner_content_pool (partner_slug, game_id, question_id) VALUES ('moonbet', 'countdown', ${id}::uuid)`;
    const on = async () => [await statusOf(id), ...(await db.sql`SELECT enabled FROM room_pool WHERE item_id = ${pool}`).map((r) => r.enabled), ...(await db.sql`SELECT active FROM partner_content_pool`).map((r) => r.active)];
    expect(await questionChecker.byHand(id)).toEqual({ id, status: 'published', can: true, why: null, taken: null, version: expect.stringMatching(/^\d+\/\d+\/\d+$/) });
    // Kick Off's list knows it by its copy's id; a number question of Kick Off's own has none here.
    expect(await questionChecker.byHand(pool)).toEqual({ ...(await questionChecker.byHand(id)), reads: { title: 'Which moon club won invented cup 0?', options: OPTIONS.map((text, i) => ({ text, right: i === 1 })) }, copyOn: true });
    await expect(questionChecker.byHand('zq-0123456789abcdef')).rejects.toThrow(/in Kick Off only/);
    // Read by a person, corrected by another one, and only then pressed: it stays in.
    const { version } = await questionChecker.byHand(id);
    await db.sql`UPDATE question_payloads SET payload = payload WHERE question_id = ${id}::uuid`;
    await expect(questionChecker.takeOut(id, 'Ada', version)).rejects.toThrow(/corrected it a moment ago/);
    await expect(questionChecker.takeOut(id, 'Ada', undefined)).rejects.toThrow(/read it again first/);
    const first = await questionChecker.takeOut(id, 'Ada', (await questionChecker.byHand(id)).version);
    expect(first).toMatchObject({ status: 'archived', can: false, taken: { by: 'Ada', at: expect.any(String) } });
    expect(await on()).toEqual(['archived', false, false]);
    await expect(out(id, 'Bo')).rejects.toThrow(/not in the games/);
    // The nights go on without it: nothing is written for it, and it waits for nobody.
    for (let i = 0; i < 3; i += 1) { await questionChecker.runDue(MIDNIGHT); await answer(); }
    expect(await db.sql`SELECT 1 FROM harness.question_repairs WHERE question_id = ${id}::uuid`).toHaveLength(0);
    expect((await questionChecker.status()).off).toEqual([]);
    expect((await questionChecker.status()).counts).toMatchObject({ off: 0, person: 0 });
    expect(await on()).toEqual(['archived', false, false]);
    // The checkers' own way back is not for it.
    await expect(questionChecker.putBack(id, 'Bo')).rejects.toThrow(/Ada took it out/);

    expect(await questionChecker.takeBack(id, first.taken!.at, 'Ada')).toEqual({ id, left: null });
    // An undo is no word about whether the question is right, and it was never asked before.
    expect(await db.sql`SELECT 1 FROM content_checks WHERE item_id IN (${id}, ${pool}) AND checker = 'person'`).toHaveLength(0);
    expect(await on()).toEqual(['published', true, true]);
    expect(await questionChecker.byHand(id)).toMatchObject({ can: true, taken: null });
    // Somebody takes it out again: the undo of the first removal, still open in a window, does nothing.
    const second = await out(id, 'Bo');
    await expect(questionChecker.takeBack(id, first.taken!.at, 'Ada')).rejects.toThrow(/taken out again/);
    expect(await on()).toEqual(['archived', false, false]);
    expect(await questionChecker.takeBack(id, second.taken!.at, 'Bo')).toEqual({ id, left: null });
  });

  it('a copy that waits for its final check waits no more, until the undo; a copy corrected since it was read keeps the question in', async () => {
    const id = ids[0]!;
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${id}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qw', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, false, ARRAY['mcq'])`;
    await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${pool}, ${'a'.repeat(32)})`;
    const waits = async () => (await db.sql`SELECT content_hash FROM content_pending WHERE item_id = ${pool}`).map((r) => r.content_hash);
    const { version } = await questionChecker.byHand(pool);
    await db.sql`UPDATE room_pool SET payload = payload WHERE item_id = ${pool}`;
    await expect(questionChecker.takeOut(id, 'Ada', version)).rejects.toThrow(/corrected it a moment ago/);
    const first = await out(id, 'Ada');
    expect(await waits()).toEqual([]);
    // The log knows it, which is what the next load of the pool goes by, and names no version that was live; the undo takes that back.
    expect((await db.sql`SELECT payload_md5 FROM content_changes WHERE item_id = ${pool} AND action = 'switched_off'`).map((r) => r.payload_md5)).toEqual([null]);
    const off = async () => (await db.sql`SELECT actor FROM content_changes WHERE item_id = ${pool} AND action = 'switched_off'`).map((r) => r.actor);
    expect(await off()).toEqual(['Ada']);
    expect(await questionChecker.takeBack(id, first.taken!.at, 'Ada')).toEqual({ id, left: null });
    expect(await waits()).toEqual(['a'.repeat(32)]); expect(await off()).toEqual([]);
    expect((await questionChecker.byHand(pool)).copyOn).toBe(false);
    // Off without waiting (an earlier load left it out): it is written down as well.
    await db.sql`DELETE FROM content_pending WHERE item_id = ${pool}`;
    const quiet = await out(id, 'Ada');
    expect(await off()).toEqual(['Ada']);
    await questionChecker.takeBack(id, quiet.taken!.at, 'Ada'); expect(await off()).toEqual([]);
    await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${pool}, ${'a'.repeat(32)})`;
    // Changed while it was out: it does not wait again by itself.
    const second = await out(id, 'Ada');
    await db.sql`UPDATE room_pool SET payload = payload WHERE item_id = ${pool}`;
    await questionChecker.takeBack(id, second.taken!.at, 'Ada');
    expect(await waits()).toEqual([]);
  });

  it('the undo leaves alone what somebody else did since: the question, its Kick Off copy, a partner game', async () => {
    const id = ids[0]!;
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${id}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qp', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    await db.sql`INSERT INTO partner_content_pool (partner_slug, game_id, question_id) VALUES ('moonbet', 'countdown', ${id}::uuid), ('moonbet', 'true-false', ${id}::uuid)`;
    // Put back and retired through the ordinary page of a question: the old undo is over.
    const first = await out(id, 'Ada');
    await db.sql`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid`; await db.sql`UPDATE questions SET status = 'archived' WHERE id = ${id}::uuid`;
    await expect(questionChecker.takeBack(id, first.taken!.at, 'Ada')).rejects.toThrow(/changed since/);
    expect(await questionChecker.byHand(id)).toMatchObject({ status: 'archived', can: false, taken: null });
    expect(await statusOf(id)).toBe('archived');
    // Published on its own page: that removal is over, no list asks about it, and it can be taken out anew.
    await db.sql`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid`;
    expect((await questionChecker.status()).doubts).toEqual([]);
    expect(await questionChecker.byHand(id)).toMatchObject({ can: true, taken: null });
    // Only what nobody touched comes back.
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = ${pool}`; await db.sql`UPDATE partner_content_pool SET active = true`;
    const again = await out(id, 'Ada');
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = ${pool}`; await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = ${pool}`;
    await db.sql`UPDATE partner_content_pool SET active = false WHERE game_id = 'countdown'`;
    expect((await questionChecker.takeBack(id, again.taken!.at, 'Ada')).left).toMatch(/not in Kick Off and a partner game/);
    expect(await statusOf(id)).toBe('published');
    expect((await db.sql`SELECT enabled FROM room_pool WHERE item_id = ${pool}`)[0]!.enabled).toBe(false);
    expect((await db.sql`SELECT game_id FROM partner_content_pool WHERE active`).map((r) => r.game_id)).toEqual(['true-false']);
    // Another live question asks the same words by now: Kick Off keeps this copy off, and the undo says so.
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = ${pool}`;
    const third = await out(id, 'Ada');
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'zq-0000000000000abc', 'easy', 'fp-same', ${db.sql.json({ id: 'zq-0000000000000abc', prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    expect((await questionChecker.takeBack(id, third.taken!.at, 'Ada')).left).toMatch(/not in Kick Off: .*asks the same/);
  });

  it('a removal by hand that is over is nobody\'s inheritance: the checkers take off, a person keeps, as if it had never been', async () => {
    const id = ids[0]!;
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${id}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qh', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    await out(id, 'Ada');
    await db.sql`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid`;
    // Doubted three times: a person can still say that it stays.
    await db.sql`UPDATE harness.question_watch SET doubts = 3, asked_at = now(), seen_at = now() + interval '1 minute' WHERE question_id = ${id}::uuid`;
    expect((await questionChecker.status()).doubts).toMatchObject([{ id }]);
    await questionChecker.putBack(id, 'Bo');
    expect((await questionChecker.status()).doubts).toEqual([]);
    // Out by hand and published once more, then taken off as doubtful: only that is put back, not the copy of before.
    await db.sql`UPDATE room_pool SET enabled = true WHERE item_id = ${pool}`; await db.sql`DELETE FROM content_checks WHERE item_id = ${id}`;
    await out(id, 'Ada');
    await db.sql`UPDATE questions SET status = 'published' WHERE id = ${id}::uuid`;
    expect(await db.sql.begin((tx) => takeOffDoubted(tx as never, id, 'untrue'))).toBe('off');
    const [w] = await db.sql<Array<{ off_by: string | null; off_with: { pool: string[] } }>>`SELECT off_by, off_with FROM harness.question_watch WHERE question_id = ${id}::uuid`;
    expect(w).toMatchObject({ off_by: null, off_with: { pool: [] } });
    await questionChecker.putBack(id, 'Bo');
    expect((await db.sql`SELECT enabled FROM room_pool WHERE item_id = ${pool}`)[0]!.enabled).toBe(false);
  });

  it('a repair an older server ordered for a question a person took out never brings it back', async () => {
    const id = ids[0]!;
    const { decideRepair } = await import('../../src/modules/harness/harness.question-repairs.js');
    await out(id, 'Ada');
    const [q] = await db.sql<Array<{ prompt: Record<string, string>; options: Array<{ text: Record<string, string> }> }>>`SELECT q.prompt, p.payload->'options' AS options FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}::uuid`;
    const before = { prompt: q!.prompt, options: q!.options.map((o) => o.text), correctIndex: 1 };
    const [r] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.question_repairs (question_id, state, before, after) VALUES (${id}::uuid, 'proposed', ${db.sql.json(before)}, ${db.sql.json({ ...before, prompt: L('Which moon club won in 2041?') })}) RETURNING id`;
    const hash = contentHash({ ...before, prompt: L('Which moon club won in 2041?'), category: { id: CAT } });
    expect(await db.sql.begin((tx) => decideRepair(tx as never, r!.id, hash, ['codex', 'claude'].map((checker) => ({ checker, model: null, verdict: 'ok' })) as never, randomUUID()))).toBe('failed');
    expect(await statusOf(id)).toBe('archived');
  });

  it('what the checkers took off is no removal of a person, and one they mend later is theirs again', async () => {
    const id = ids[0]!;
    await questionChecker.runDue(MIDNIGHT); await answer((_c, q) => (q.id === id ? { wrong: true } : undefined)); await questionChecker.runDue(MIDNIGHT);
    expect(await questionChecker.byHand(id)).toMatchObject({ status: 'archived', can: false, taken: null });
    const [{ at }] = await db.sql<Array<{ at: Date }>>`SELECT off_at AS at FROM harness.question_watch WHERE question_id = ${id}::uuid`;
    await expect(questionChecker.takeBack(id, at.toISOString(), 'Ada')).rejects.toThrow();
    expect((await questionChecker.status()).off).toMatchObject([{ id }]);
  });

  it('takes no question of a quiz page out, even one that gets there while a person decides, and only questions with options', async () => {
    await db.sql`INSERT INTO campaign_quizzes (slug, title, internal_name, question_set_slug, h1, seo_title, breadcrumb_label, status, question_source, next_refresh_at)
      VALUES ('moon-league', 'Moon', 'Moon', 'moon-league', 'Moon', 'Moon', 'Moon', 'published', 'existing', now() + interval '10 days')`;
    // The page is being published, with the question locked, when the button is pressed.
    let pressed: Promise<unknown> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM questions WHERE id = ${ids[2]!}::uuid FOR UPDATE`;
      pressed = out(ids[2]!, 'Ada').then(() => 'out', (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 300));
      await tx`INSERT INTO campaign_quiz_questions (quiz_slug, question_id, difficulty, display_order) VALUES ('moon-league', ${ids[2]!}::uuid, 'easy', 1)`;
    });
    expect(await pressed).toMatch(/quiz page moon-league/);
    expect(await statusOf(ids[2]!)).toBe('published');
    expect(await questionChecker.byHand(ids[2]!)).toMatchObject({ can: false, why: expect.stringContaining('moon-league') });
    // A page that is not open yet counts too, and so does a question a daily game made.
    await db.sql`UPDATE campaign_quizzes SET status = 'preview' WHERE slug = 'moon-league'`;
    await expect(out(ids[2]!, 'Ada')).rejects.toThrow(/moon-league/);
    await db.sql`INSERT INTO harness.type_drafts (question_id, kind, state, words, before) VALUES (${ids[3]!}::uuid, 'countdown_list', 'published', '{}', '{}')`;
    await expect(out(ids[3]!, 'Ada')).rejects.toThrow(/daily game/);
    const list = await add(77);
    await db.sql`UPDATE questions SET type = 'countdown_list' WHERE id = ${list}::uuid`;
    expect(await questionChecker.byHand(list)).toMatchObject({ can: false, why: expect.stringContaining('options') });
    await expect(out(list, 'Ada')).rejects.toThrow(/options/);
  });

  it('leaves a question of a quiz page on, and puts the page up for its own check', async () => {
    await db.sql`INSERT INTO campaign_quizzes (slug, title, internal_name, question_set_slug, h1, seo_title, breadcrumb_label, status, question_source, next_refresh_at)
      VALUES ('moon-league', 'Moon', 'Moon', 'moon-league', 'Moon', 'Moon', 'Moon', 'published', 'existing', now() + interval '10 days')`;
    await db.sql`INSERT INTO campaign_quiz_questions (quiz_slug, question_id, difficulty, display_order) VALUES ('moon-league', ${ids[2]!}::uuid, 'easy', 1)`;
    await questionChecker.runDue(MIDNIGHT);
    await answer((_c, q) => (q.id === ids[2] ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await last()).toMatchObject({ result: { switchedOff: 0, pages: 1 } });
    expect(await statusOf(ids[2]!)).toBe('published');
    const [{ due }] = await db.sql<Array<{ due: boolean }>>`SELECT next_refresh_at <= now() AS due FROM campaign_quizzes WHERE slug = 'moon-league'`;
    expect(due).toBe(true);
  });

  it('mixes in known wrong questions the checkers cannot tell apart, and switches itself off when they stop noticing them', async () => {
    const planted = async () => new Set((await db.sql<Array<{ id: string }>>`SELECT id FROM harness.question_check_tests`).map((r) => r.id));
    const tests = await planted();
    await questionChecker.runDue(MIDNIGHT);
    const [{ questions }] = (await db.sql<Array<{ input: { questions: Q[] } }>>`SELECT input FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued'`).map((j) => j.input);
    const shapes = new Set(questions.map((q) => Object.keys(q).sort().join()));
    expect([questions.length, shapes.size]).toEqual([14, 1]);
    await answer((_c, q) => (tests.has(q.id) ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await last()).toMatchObject({ status: 'done', result: { confirmed: 12, tests: { planted: 2, caught: 2, codex: 2, claude: 2 } } });
    // From now on they believe every one of them.
    for (let n = 0; n < 12 && (await questionChecker.status()).on; n += 1) { await answer(() => ({})); await questionChecker.runDue(MIDNIGHT); }
    expect((await questionChecker.status()).on).toBe(false);
    expect(await last()).toMatchObject({ status: 'held' });
    expect((await last()).error).toMatch(/one checker \(codex\) noticed only 2 of the last 20/);
    // Looked at and switched on again: the old score does not count any more.
    await questionChecker.switchOn(true, 'a test');
    for (let n = 0; n < 3; n += 1) { await questionChecker.runDue(MIDNIGHT); await answer(); }
    await questionChecker.runDue(MIDNIGHT);
    expect((await questionChecker.status()).on).toBe(true);
  });

  it('cannot be switched on without questions known to be wrong', async () => {
    await questionChecker.switchOn(false, 'a test');
    await db.sql`DELETE FROM harness.question_check_tests`;
    await expect(questionChecker.switchOn(true, 'a test')).rejects.toThrow(/known to be wrong/);
  });

  it('is not held up by pictures, broken questions, kept ones or a round that failed', async () => {
    for (let n = 0; n < 115; n += 1) await add(-1000 - n, { image: true });
    const broken = await add(-2000, { rights: [1, 2] });
    await questionChecker.runDue(MIDNIGHT);
    expect((await round())!.asked.filter((a) => !a.test).map((a) => a.id).sort()).toEqual([...ids].sort());
    expect((await questionChecker.status()).doubts.map((d) => d.id)).toEqual([broken]);
    // The round fails: with other questions waiting, those come first next time.
    await db.sql`UPDATE harness.jobs SET status = 'failed', finished_at = now(), error = 'no account' WHERE kind = 'content_check' AND status = 'queued'`;
    const more: string[] = [];
    for (let n = 0; n < 18; n += 1) more.push(await add(500 + n));
    await questionChecker.runDue(MIDNIGHT);
    expect((await round())!.asked.filter((a) => !a.test).map((a) => a.id).sort()).toEqual([...more].sort());
    // One a person keeps as it reads, one a checker leaves out: both had their turn.
    const text = await db.sql<Array<{ id: string; prompt: Record<string, string>; options: Array<{ text: Record<string, string> }> }>>`SELECT q.id, q.prompt, p.payload->'options' AS options FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${more[0]!}::uuid`;
    await db.sql`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how) VALUES ('bank', ${more[0]!}, 'person', ${contentHash({ prompt: text[0]!.prompt, options: text[0]!.options.map((o) => o.text), correctIndex: 1, category: { id: CAT } })}, 'ok', 'known')`;
    await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${more[0]!}, 'epoch', now(), 1), (${more[1]!}, 'epoch', now(), 1)`;
    await db.sql`UPDATE questions SET prompt = prompt || '{"ka": "changed meanwhile"}' WHERE id = ${more[1]!}`;
    await answer((_c, q) => (q.id === more[0] ? { wrong: true } : undefined));
    await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    expect(await statusOf(more[0]!)).toBe('published');
    // The old doubt goes with the person's word; about a text that was changed meanwhile it stays.
    expect((await db.sql`SELECT doubts FROM harness.question_watch WHERE question_id = ANY(${[more[0]!, more[1]!]}::uuid[]) ORDER BY question_id = ${more[1]!}::uuid`).map((w) => w.doubts)).toEqual([0, 1]);
  });

  it('carries on when the database refuses to let a question go, and leaves it to a person', async () => {
    await db.sql`INSERT INTO campaign_quizzes (slug, title, internal_name, question_set_slug, h1, seo_title, breadcrumb_label, status, question_source)
      VALUES ('moon-league', 'Moon', 'Moon', 'moon-league', 'Moon', 'Moon', 'Moon', 'draft', 'manual')`;
    await db.sql`INSERT INTO campaign_quiz_manual_questions (quiz_slug, question_id) VALUES ('moon-league', ${ids[2]!}::uuid)`;
    await questionChecker.runDue(MIDNIGHT);
    await answer((_c, q) => ([ids[2], ids[3]].includes(q.id) ? { wrong: true } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await last()).toMatchObject({ status: 'done', result: { switchedOff: 1, pages: 1 } });
    expect([await statusOf(ids[2]!), await statusOf(ids[3]!)]).toEqual(['published', 'archived']);
    expect((await questionChecker.status()).doubts.map((d) => d.id)).toEqual([ids[2]]);
  });

  it('leaves a true or false question on when the checkers call its statement false, and shows no language it is not written in', async () => {
    const id = await add(-5, { type: 'true_false' });
    await db.sql`UPDATE questions SET prompt = prompt - 'ar' WHERE id = ${id}::uuid`;
    await questionChecker.runDue(MIDNIGHT);
    const [{ input }] = await db.sql<Array<{ input: { questions: Array<Q & { otherLanguages: Record<string, string> }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'content_check' AND status = 'queued'`;
    expect(Object.keys(input.questions.find((q) => q.id === id)!.otherLanguages)).not.toContain('ar');
    expect(JSON.stringify(input)).not.toContain('undefined');
    await answer((_c, q) => (q.id === id ? { verdict: 'wrong', note: 'the statement is false' } : undefined));
    await questionChecker.runDue(MIDNIGHT);
    expect(await statusOf(id)).toBe('published');
  });

  describe('repairs', () => {
    const W: Record<string, string> = { ka: 'მთვარე', ru: 'луна', el: 'φεγγάρι', ar: 'قمر' };
    const T = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : W[l] ? `${W[l]} “${en}”` : `${l} ${en}`]));
    const fix = (id: string, over: object = {}) => ({ id, action: 'fixed', note: 'The year was missing', source: 'https://moon', question: T(`Which moon club won cup ${id} in 2041?`), options: OPTIONS.map(T), answer: 'C', ...over });
    const poolId = async (id: string) => (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${id}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    const states = async () => Object.fromEntries((await db.sql<Array<{ question_id: string; state: string; note: string | null }>>`SELECT question_id, state, note FROM harness.question_repairs`).map((r) => [r.question_id, r.state]));
    /** Takes the first `n` questions off, and hands in what the repairer says about them. */
    async function repaired(n: number, say: (id: string, i: number) => object) {
      await db.sql`DELETE FROM harness.question_repairs`;
      await questionChecker.runDue(MIDNIGHT);
      await answer((_c, q) => (ids.slice(0, n).includes(q.id) ? { wrong: true } : undefined));
      await questionChecker.runDue(MIDNIGHT);
      const [job] = await db.sql<Array<{ id: string; run: string; input: { questions: Array<{ id: string; answer: string; objections: string }> } }>>`
        UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE kind = 'content_repair' AND status = 'queued' RETURNING id, input`;
      expect(job!.input.questions.map((q) => q.id).sort()).toEqual(ids.slice(0, n).sort());
      expect(job!.input.questions[0]).toMatchObject({ answer: 'B', objections: expect.stringContaining('gave another answer') });
      const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) SELECT id, agent_slug, 'test', 'claude-opus-5-5', 't', 't', 'succeeded', clock_timestamp() FROM harness.jobs WHERE id = ${job!.id}::uuid RETURNING id`;
      const [{ ok }] = await db.sql<Array<{ ok: boolean }>>`SELECT harness.content_repair_done(${job!.id}::uuid, (SELECT lease_token FROM harness.jobs WHERE id = ${job!.id}::uuid), ${run!.id}::uuid, ${db.sql.json(ids.slice(0, n).map(say) as never)}) AS ok`;
      expect(ok).toBe(true);
      await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${job!.id}::uuid`;
      // The round under way ends, and the next one carries what was proposed.
      await answer(); await questionChecker.runDue(MIDNIGHT);
      if (!(await round())!.asked.some((a) => 'repair' in a)) { await answer(); await questionChecker.runDue(MIDNIGHT); }
    }

    it('brings a question back with its new text everywhere, when both checkers agree with it', async () => {
      const pool = await poolId(ids[0]!);
      const category = { id: 'moon-league', name: T('Moon League'), imageUrl: null, icon: null };
      const old = { id: pool, category, prompt: L('Which moon club won invented cup 0?'), options: OPTIONS.map(L), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qr', ${db.sql.json(old)}, ARRAY['mcq'])`;
      for (const checker of ['fable', 'neon']) await db.sql`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how) VALUES ('zone_match', ${pool}, ${checker}, ${contentHash(old)}, 'ok', 'known') ON CONFLICT DO NOTHING`;
      await db.sql`UPDATE questions SET explanation = ${db.sql.json(L('It is Dust United.'))} WHERE id = ${ids[0]!}::uuid`;
      await db.sql`INSERT INTO partner_content_pool (partner_slug, game_id, question_id) VALUES ('moonbet', 'countdown', ${ids[0]!}::uuid)`;
      await repaired(3, (id, i) => (i === 2 ? { id, action: 'leave_off', note: 'It keeps changing' } : fix(id)));
      expect(await states()).toEqual({ [ids[0]!]: 'proposed', [ids[1]!]: 'proposed', [ids[2]!]: 'failed' });
      expect(await statusOf(ids[0]!)).toBe('archived');
      await db.sql`UPDATE harness.question_watch SET off_with = jsonb_set(off_with, '{pool}', (off_with->'pool') || '["zs-made-by-hand"]') WHERE question_id = ${ids[0]!}::uuid`;
      // Both agree with the first; one still objects to the second.
      await answer((checker, q) => (q.id === ids[1] && checker === 'claude' ? { verdict: 'ambiguous', note: 'still two clubs' } : undefined));
      await questionChecker.runDue(MIDNIGHT);
      expect(await last()).toMatchObject({ status: 'done', result: { repaired: 1, stayOff: 1 } });
      expect(await states()).toEqual({ [ids[0]!]: 'back', [ids[1]!]: 'failed', [ids[2]!]: 'failed' });
      const [q] = await db.sql<Array<{ status: string; en: string; right: string; ids: string }>>`SELECT q.status, q.prompt->>'en' AS en, (SELECT string_agg(o->'text'->>'en', ',') FROM jsonb_array_elements(p.payload->'options') o WHERE (o->>'is_correct')::boolean) AS right,
        (SELECT string_agg(o->>'id', '') FROM jsonb_array_elements(p.payload->'options') o) AS ids FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${ids[0]!}::uuid`;
      expect(q).toEqual({ status: 'published', en: `Which moon club won cup ${ids[0]} in 2041?`, right: 'Orbit Town', ids: '0123' });
      const [copy] = await db.sql<Array<{ enabled: boolean; payload: { prompt: { en: string }; correctIndex: number } }>>`SELECT enabled, payload FROM room_pool WHERE item_id = ${pool}`;
      expect(copy).toMatchObject({ enabled: true, payload: { prompt: { en: q!.en }, correctIndex: 2 } });
      // What two reviewers said of the old text no longer lets it in; what the checkers said of the new one does.
      const checks = await db.sql<Array<{ checker: string; content_hash: string; verdict: string; review_run: string | null; checked_at: Date }>>`SELECT checker, content_hash, verdict, review_run, checked_at FROM content_checks WHERE game = 'zone_match' AND item_id = ${pool}`;
      expect(loadable(checks, contentHash(copy!.payload), 'mcq')).toBe(true);
      expect(loadable(checks, contentHash(old), 'mcq')).toBe(false);
      expect((await db.sql`SELECT explanation FROM questions WHERE id = ${ids[0]!}::uuid`)[0]!.explanation).toBeNull();
      expect((await db.sql`SELECT message FROM harness.events WHERE message LIKE ${`%${ids[0]!}%`}`).map((e) => e.message)).toEqual([expect.stringContaining('zs-made-by-hand')]);
      expect((await db.sql`SELECT active FROM partner_content_pool`)[0]!.active).toBe(true);
      const status = await questionChecker.status();
      expect(status.repaired).toMatchObject([{ id: ids[0], before: { prompt: 'Which moon club won invented cup 0?', options: OPTIONS, right: 1 }, after: { prompt: q!.en, right: 2 }, note: 'The year was missing' }]);
      expect(status.counts).toEqual({ off: 2, person: 2, doubts: 0, repaired: 1 });
      expect(status.off.map((o) => [o.id, o.repair]).sort()).toEqual([[ids[1], 'failed'], [ids[2], 'failed']].sort());
      // Not repaired a second time while it stays off.
      await questionChecker.runDue(MIDNIGHT);
      expect(await db.sql`SELECT 1 FROM harness.jobs WHERE kind = 'content_repair' AND status = 'queued'`).toHaveLength(0);
    });

    it('waits for Codex with a new text: two Claudes neither bring it back nor turn it down', async () => {
      await repaired(2, (id) => fix(id));
      const proposed = { [ids[0]!]: 'proposed', [ids[1]!]: 'proposed' };
      codexModel = 'claude-sonnet-5-5';
      try { await answer((_c, q) => (q.id === ids[1] ? { verdict: 'ambiguous', note: 'two clubs' } : undefined)); await questionChecker.runDue(MIDNIGHT); } finally { codexModel = 'gpt-6.3-astra'; }
      expect(await last()).toMatchObject({ status: 'done', result: { repaired: 0, stayOff: 0 } });
      expect(await states()).toEqual(proposed);
      // The next round carries them again.
      expect((await round())!.asked.filter((a) => 'repair' in a)).toHaveLength(2);
      await answer(); await questionChecker.runDue(MIDNIGHT);
      expect(await states()).toEqual({ [ids[0]!]: 'back', [ids[1]!]: 'back' });
    });

    it('leaves alone what a person put back or changed meanwhile', async () => {
      await repaired(2, (id) => fix(id));
      await questionChecker.putBack(ids[0]!, 'Ada');
      await db.sql`UPDATE questions SET prompt = prompt || '{"en": "Rewritten by hand?"}' WHERE id = ${ids[1]!}::uuid`;
      await answer(); await questionChecker.runDue(MIDNIGHT);
      expect(await states()).toEqual({ [ids[0]!]: 'failed', [ids[1]!]: 'failed' });
      expect((await db.sql`SELECT prompt->>'en' AS en FROM questions WHERE id = ANY(${ids.slice(0, 2)}::uuid[]) ORDER BY en`).map((r) => r.en)).toEqual(['Rewritten by hand?', 'Which moon club won invented cup 0?']);
    });

    it('writes nothing over a Kick Off copy a person changed or switched meanwhile, and orders no repair for it', async () => {
      const pools: string[] = [];
      for (const [i, id] of ids.slice(0, 3).entries()) {
        const pool = await poolId(id);
        const payload = { id: pool, category: { id: 'moon-league', name: T('Moon League'), imageUrl: null, icon: null }, prompt: T(`Which moon club won invented cup ${i}?`), options: OPTIONS.map(T), correctIndex: 1 };
        await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', ${`fp-touched-${i}`}, ${db.sql.json(payload)}, ARRAY['mcq'])`;
        pools.push(pool);
      }
      await repaired(3, (id) => fix(id));
      // By hand in the database, where nothing notes the time.
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,en}', '"Corrected by hand?"') WHERE item_id = ${pools[0]!}`;
      // On and off again: it reads as it did, but a person had the last word.
      for (const on of [true, false]) await db.sql`UPDATE room_pool SET enabled = ${on}, updated_at = now() WHERE item_id = ${pools[1]!}`;
      await answer(); await questionChecker.runDue(MIDNIGHT);
      expect(await states()).toEqual({ [ids[0]!]: 'failed', [ids[1]!]: 'failed', [ids[2]!]: 'back' });
      expect(await statusOf(ids[0]!)).toBe('archived');
      expect((await db.sql`SELECT payload->'prompt'->>'en' AS en, enabled FROM room_pool WHERE item_id = ${pools[0]!}`)[0]).toEqual({ en: 'Corrected by hand?', enabled: false });
      expect((await questionChecker.status()).off.map((o) => [o.id, o.repair, o.note]).sort()).toEqual(ids.slice(0, 2).map((id) => [id, 'failed', 'Somebody changed its Kick Off copy meanwhile']).sort());
      // Changed before any repair was ordered: none is, and HQ gives it to a person.
      await db.sql`DELETE FROM harness.question_repairs WHERE question_id = ANY(${ids.slice(0, 2)}::uuid[])`;
      await questionChecker.runDue(MIDNIGHT);
      expect(await db.sql`SELECT 1 FROM harness.jobs WHERE kind = 'content_repair' AND status = 'queued'`).toHaveLength(0);
      expect((await questionChecker.status()).off.map((o) => o.repair)).toEqual(['person', 'person']);
      // The question alone comes back by hand and goes off a second time: the word about its copy still counts.
      await db.sql`UPDATE questions SET status = 'published' WHERE id = ${ids[1]!}::uuid`;
      await db.sql.begin((tx) => takeOffDoubted(tx as never, ids[1]!, 'Wrong again'));
      expect((await questionChecker.status()).off.find((o) => o.id === ids[1])).toMatchObject({ repair: 'person' });
    });

    it('leaves a copy that went off before its version was kept to a person, also when the question goes off once more', async () => {
      const pool = await poolId(ids[0]!);
      const payload = { id: pool, category: { id: 'moon-league', name: T('Moon League'), imageUrl: null, icon: null }, prompt: T('Which moon club won invented cup 0?'), options: OPTIONS.map(T), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-before', ${db.sql.json(payload)}, ARRAY['mcq'])`;
      await db.sql`DELETE FROM harness.question_repairs`;
      const takeOff = () => db.sql.begin((tx) => takeOffDoubted(tx as never, ids[0]!, 'Wrong'));
      await takeOff();
      await db.sql`UPDATE harness.question_watch SET off_with = off_with - 'copies' WHERE question_id = ${ids[0]!}::uuid`;
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,en}', '"Corrected by hand?"'), updated_at = now() WHERE item_id = ${pool}`;
      await db.sql`UPDATE questions SET status = 'published' WHERE id = ${ids[0]!}::uuid`;
      await takeOff();
      const [w] = await db.sql<Array<{ later: boolean }>>`SELECT w.off_at > k.updated_at AS later FROM harness.question_watch w, room_pool k WHERE w.question_id = ${ids[0]!}::uuid AND k.item_id = ${pool}`;
      expect(w!.later).toBe(true);
      await questionChecker.runDue(MIDNIGHT);
      expect(await db.sql`SELECT 1 FROM harness.question_repairs`).toHaveLength(0);
      expect((await questionChecker.status()).off).toMatchObject([{ id: ids[0], repair: 'person' }]);
      expect((await db.sql`SELECT payload->'prompt'->>'en' AS en, enabled FROM room_pool WHERE item_id = ${pool}`)[0]).toEqual({ en: 'Corrected by hand?', enabled: false });
    });

    it('never writes over a copy a person corrected and switched on between two times it went off', async () => {
      const pool = await poolId(ids[0]!);
      const payload = { id: pool, category: { id: 'moon-league', name: T('Moon League'), imageUrl: null, icon: null }, prompt: T('Which moon club won invented cup 0?'), options: OPTIONS.map(T), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-before', ${db.sql.json(payload)}, ARRAY['mcq'])`;
      await db.sql`DELETE FROM harness.question_repairs`;
      const takeOff = () => db.sql.begin((tx) => takeOffDoubted(tx as never, ids[0]!, 'Wrong'));
      const versions = async () => (await db.sql`SELECT off_with->'copies' AS copies FROM harness.question_watch WHERE question_id = ${ids[0]!}::uuid`)[0]!.copies;
      await takeOff();
      const first = await versions();
      expect(Object.keys(first)).toEqual([pool]);
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,en}', '"Corrected by hand?"'), enabled = true, updated_at = now() WHERE item_id = ${pool}`;
      await db.sql`UPDATE questions SET status = 'published' WHERE id = ${ids[0]!}::uuid`;
      await takeOff();
      expect(await versions()).toEqual(first);
      await questionChecker.runDue(MIDNIGHT);
      expect(await db.sql`SELECT 1 FROM harness.question_repairs`).toHaveLength(0);
      expect((await questionChecker.status()).off).toMatchObject([{ id: ids[0], repair: 'person' }]);
      expect((await db.sql`SELECT payload->'prompt'->>'en' AS en, enabled FROM room_pool WHERE item_id = ${pool}`)[0]).toEqual({ en: 'Corrected by hand?', enabled: false });
    });

    it('still repairs a copy whose only change since is how hard it is, which a program sets at night', async () => {
      const pool = await poolId(ids[0]!);
      const payload = { id: pool, category: { id: 'moon-league', name: T('Moon League'), imageUrl: null, icon: null }, prompt: T('Which moon club won invented cup 0?'), options: OPTIONS.map(T), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-label', ${db.sql.json(payload)}, ARRAY['mcq'])`;
      await repaired(1, (id) => fix(id));
      await db.sql`UPDATE room_pool SET difficulty = 'hard' WHERE item_id = ${pool}`;
      await answer(); await questionChecker.runDue(MIDNIGHT);
      expect(await states()).toEqual({ [ids[0]!]: 'back' });
      expect((await db.sql`SELECT enabled, difficulty FROM room_pool WHERE item_id = ${pool}`)[0]).toEqual({ enabled: true, difficulty: 'hard' });
    });

    it('drops a repair round nobody answers, and one the switch ends', async () => {
      await db.sql`DELETE FROM harness.question_repairs`;
      await questionChecker.runDue(MIDNIGHT);
      await answer((_c, q) => (q.id === ids[0] ? { wrong: true } : undefined));
      await questionChecker.runDue(MIDNIGHT);
      expect(await states()).toEqual({ [ids[0]!]: 'writing' });
      await questionChecker.switchOn(false, 'a test');
      expect(await states()).toEqual({});
      expect(await db.sql`SELECT 1 FROM harness.jobs WHERE kind = 'content_repair' AND status IN ('queued', 'running')`).toHaveLength(0);
    });

    /** Both turn these down; nothing else happens to them yet. */
    async function off(which: string[]) {
      await questionChecker.runDue(MIDNIGHT);
      await answer((_c, q) => (which.includes(q.id) ? { wrong: true } : undefined));
      await questionChecker.runDue(MIDNIGHT);
    }
    const failRound = async () => { await db.sql`UPDATE harness.jobs SET status = 'failed', error = 'timed out', finished_at = now() WHERE kind = 'content_repair' AND status = 'queued'`; };

    it('gives a question published by hand and turned down again a new repair, and the next round still opens', async () => {
      await repaired(1, (id) => fix(id));
      expect(await states()).toEqual({ [ids[0]!]: 'proposed' });
      await db.sql`UPDATE questions SET status = 'published', updated_at = now() WHERE id = ${ids[0]!}::uuid`;
      for (let n = 0; n < 6 && (await statusOf(ids[0]!)) === 'published'; n += 1) { await answer((_c, q) => (q.id === ids[0] ? { wrong: true } : undefined)); await questionChecker.runDue(MIDNIGHT); }
      expect(await statusOf(ids[0]!)).toBe('archived');
      expect((await db.sql`SELECT state FROM harness.question_repairs WHERE question_id = ${ids[0]!}::uuid ORDER BY created_at, state`).map((r) => r.state)).toEqual(['failed', 'writing']);
      expect(await round()).toBeDefined();
    });

    it('hands a question to a person once two repair rounds came to nothing, and the others get their turn', async () => {
      await db.sql`DELETE FROM harness.question_repairs`;
      const repairer = (status: string) => db.sql`UPDATE harness.agents SET status = ${status} WHERE slug = 'question-repairer'`;
      await repairer('paused');
      await off(ids.slice(0, 2)); await off(ids.slice(2, 4));
      await repairer('active'); await questionChecker.runDue(MIDNIGHT);
      const asked = async () => (await db.sql<Array<{ asked: Array<{ id: string }> }>>`SELECT asked FROM harness.content_rounds WHERE game = 'bank_repair' ORDER BY number`).map((r) => r.asked.map((a) => a.id).sort());
      for (let n = 0; n < 4; n += 1) { await failRound(); await questionChecker.runDue(MIDNIGHT); }
      const rounds = await asked();
      // Four questions, three to a round: the fourth is first in the second round.
      expect(new Set([...rounds[0]!, ...rounds[1]!])).toEqual(new Set(ids.slice(0, 4)));
      expect(Object.values(await states()).filter((s) => s === 'failed')).toHaveLength(4);
      expect(await db.sql`SELECT 1 FROM harness.jobs WHERE kind = 'content_repair' AND status IN ('queued', 'running')`).toHaveLength(0);
    });

    it('gives the Kick Off copy the text a person corrected before they put the question back, and only a whole one', async () => {
      const pool = [await poolId(ids[0]!), await poolId(ids[1]!)];
      for (const [i, item] of pool.entries()) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('zone_match', ${item}, 'medium', ${item}, ${db.sql.json({ id: item, category: { id: CAT, name: T('Moon League'), imageUrl: null, icon: null }, prompt: T(`Old ${i}?`), options: OPTIONS.map(T), correctIndex: 1 } as never)}, true)`;
      await db.sql`UPDATE harness.agents SET status = 'paused' WHERE slug = 'question-repairer'`;
      await off(ids.slice(0, 2));
      expect((await questionChecker.status()).off.map((o) => o.repair)).toEqual([null, null]);
      await db.sql`UPDATE questions SET prompt = ${db.sql.json(T('Corrected by hand?'))}, updated_at = clock_timestamp() WHERE id = ${ids[0]!}::uuid`;
      await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options}', ${db.sql.json(OPTIONS.map((o, i) => ({ id: String(i), text: T(o), is_correct: i === 3 })))}) WHERE question_id = ${ids[0]!}::uuid`;
      await db.sql`UPDATE questions SET prompt = '{"en": "Corrected in English only?"}', updated_at = clock_timestamp() WHERE id = ${ids[1]!}::uuid`;
      // No repair comes for what a person touched: it is shown as theirs.
      const status = await questionChecker.status();
      expect(status.off.map((o) => o.repair)).toEqual(['person', 'person']);
      expect(status.counts).toMatchObject({ off: 2, person: 2 });
      for (const id of ids.slice(0, 2)) await questionChecker.putBack(id, 'Ada');
      const copies = await db.sql<Array<{ item_id: string; enabled: boolean; payload: { prompt: { en: string }; correctIndex: number } }>>`SELECT item_id, enabled, payload FROM room_pool WHERE game = 'zone_match'`;
      const copy = copies.find((c) => c.item_id === pool[0])!;
      expect(copy).toMatchObject({ enabled: true, payload: { prompt: { en: 'Corrected by hand?' }, correctIndex: 3 } });
      expect(copies.find((c) => c.item_id === pool[1])!.enabled).toBe(false);
      expect(loadable(await db.sql`SELECT checker, content_hash, verdict FROM content_checks WHERE game = 'zone_match' AND item_id = ${pool[0]!}`, contentHash(copy.payload), 'mcq')).toBe(true);
      expect((await db.sql`SELECT 1 FROM harness.events WHERE message LIKE ${`%${ids[1]!}%stays off%`}`)).toHaveLength(1);
      await db.sql`UPDATE harness.agents SET status = 'active' WHERE slug = 'question-repairer'`;
    });

    /** A bank question with all twelve languages and its Kick Off copy, whose Spanish was made better than the question's. */
    async function whole(i: number, copy: { prompt?: object; category?: string; id?: string } = {}) {
      const id = ids[i]!;
      const pool = copy.id ?? await poolId(id);
      await db.sql`UPDATE questions SET prompt = ${db.sql.json(T(`Who lost moon final ${i}?`))} WHERE id = ${id}::uuid`;
      await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options}', ${db.sql.json(OPTIONS.map((o, n) => ({ id: String(n), text: T(o), is_correct: n === 1 })))}) WHERE question_id = ${id}::uuid`;
      const payload = { id: pool, category: { id: CAT, name: T('Moon League'), imageUrl: null, icon: null }, prompt: { ...T(`Who lost moon final ${i}?`), es: `Mejor ${i}`, ...copy.prompt }, options: OPTIONS.map(T), correctIndex: 1 };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('zone_match', ${pool}, 'medium', ${pool}, ${db.sql.json(payload as never)}, true)`;
      return pool;
    }
    const copyOf = async (item: string) => (await db.sql<Array<{ enabled: boolean; payload: { prompt: Record<string, string>; correctIndex: number } }>>`SELECT enabled, payload FROM room_pool WHERE item_id = ${item}`)[0]!;
    const persons = async (...items: string[]) => (await db.sql<Array<{ item_id: string }>>`SELECT item_id FROM content_checks WHERE checker = 'person' AND item_id = ANY(${items}::text[]) ORDER BY 1`).map((r) => r.item_id);
    const repairer = (status: 'active' | 'paused') => db.sql`UPDATE harness.agents SET status = ${status} WHERE slug = 'question-repairer'`;
    const correct = (i: number, prompt: object) => db.sql`UPDATE questions SET prompt = prompt || ${db.sql.json(prompt as never)}, updated_at = clock_timestamp() WHERE id = ${ids[i]!}::uuid`;

    it('leaves the Kick Off copy off while other languages still say the old thing, and brings it back once they do not', async () => {
      const pool = await whole(0);
      await repairer('paused');
      // The third has no Kick Off copy: its old languages are told all the same.
      await whole(2, { id: 'zq-not-its-own' });
      await db.sql`DELETE FROM room_pool WHERE item_id = 'zq-not-its-own'`;
      await off([ids[0]!, ids[2]!]);
      // As the CMS does it: English and Georgian only.
      const [en, ka] = [{ en: 'Who won moon final 0?' }, { ka: 'ვინ მოიგო ფინალი მთვარეზე?' }];
      for (const i of [0, 2]) await correct(i, { ...en, ...ka });
      const first = await questionChecker.putBack(ids[0]!, 'Ada');
      expect(first.left).toMatch(/^the old text is still there in Spanish, .*Arabic\. The checkers read it again; put it back once more after that and Kick Off plays it too$/);
      expect((await questionChecker.putBack(ids[2]!, 'Ada')).left).toMatch(/The checkers read it again$/);
      expect([await statusOf(ids[0]!), await statusOf(ids[2]!)]).toEqual(['published', 'published']);
      expect((await copyOf(pool)).enabled).toBe(false);
      expect(await persons(ids[0]!, ids[2]!, pool)).toEqual([]);
      // It stays in the list; with every language corrected the next try brings the copy back.
      expect((await questionChecker.status()).doubts).toMatchObject([{ id: ids[0], partly: true }]);
      await correct(0, { ...T('Who won moon final 0?'), ...ka });
      expect(await questionChecker.putBack(ids[0]!, 'Ada')).toEqual({ id: ids[0], left: null });
      expect(await copyOf(pool)).toMatchObject({ enabled: true, payload: { prompt: { ...T('Who won moon final 0?'), ...ka } } });
      expect(await persons(ids[0]!, pool)).toEqual([ids[0], pool].sort());
      expect((await questionChecker.status()).doubts).toEqual([]);
      await repairer('active');
    });

    it('keeps the copy as it reads when nothing was corrected, and its own translations when only the answer was', async () => {
      const pool = [await whole(0), await whole(1)];
      await whole(2, { prompt: { es: `${'es'} Who lost moon final 2?` } });
      await repairer('paused');
      await off(ids.slice(0, 3));
      for (const item of pool) await db.sql`INSERT INTO room_item_crowd (game, item_id, picks) VALUES ('zone_match', ${item}, ${[9, 1, 0, 0]})`;
      await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options}', ${db.sql.json(OPTIONS.map((o, n) => ({ id: String(n), text: T(o), is_correct: n === 3 })))}) WHERE question_id = ${ids[1]!}::uuid`;
      for (const id of ids.slice(0, 3)) expect(await questionChecker.putBack(id, 'Ada')).toEqual({ id, left: null });
      expect(await copyOf(pool[0]!)).toMatchObject({ enabled: true, payload: { prompt: { en: 'Who lost moon final 0?', es: 'Mejor 0' }, correctIndex: 1 } });
      expect(await copyOf(pool[1]!)).toMatchObject({ enabled: true, payload: { prompt: { es: 'Mejor 1' }, correctIndex: 3 } });
      // What people answered counts only while the options and the right one are the same.
      expect((await db.sql`DELETE FROM room_item_crowd WHERE game = 'zone_match' RETURNING item_id`).map((r) => r.item_id)).toEqual([pool[0]]);
      // Their word is about the text they read: a copy that says it otherwise only when it got the text from them.
      expect(await persons(...pool, await poolId(ids[2]!))).toEqual([pool[1], await poolId(ids[2]!)].sort());
      await repairer('active');
    });

    it('says why a copy stays off: the same words elsewhere, another category, a number question', async () => {
      const pool = [await whole(0), await whole(1)];
      const [{ zs }] = await db.sql<Array<{ zs: string }>>`SELECT 'zs-' || left(encode(sha256(convert_to('bank:' || ${ids[2]!}::text, 'UTF8')), 'hex'), 16) AS zs`;
      await whole(2, { id: zs });
      await whole(3, { id: 'zs-tmp' }); await db.sql`DELETE FROM room_pool WHERE item_id = 'zs-tmp'`;
      await repairer('paused');
      await off(ids.slice(0, 3));
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) SELECT 'zone_match', 'zq-another', 'medium', 'zq-another', jsonb_set(payload, '{id}', '"zq-another"'), true FROM room_pool WHERE item_id = ${pool[0]!}`;
      const [other] = await db.sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES ('mars-league-qc', '{"en":"Mars League"}') ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`;
      await db.sql`UPDATE questions SET category_id = ${other!.id}::uuid, updated_at = clock_timestamp() WHERE id = ${ids[1]!}::uuid`;
      await correct(2, T('Who won moon final 2?'));
      expect((await questionChecker.putBack(ids[0]!, 'Ada')).left).toMatch(/another live question has the same words/);
      expect((await questionChecker.putBack(ids[1]!, 'Ada')).left).toMatch(/another category/);
      expect((await questionChecker.putBack(ids[2]!, 'Ada')).left).toMatch(/^it stays off in Kick Off: the number question/);
      expect((await db.sql`SELECT enabled FROM room_pool WHERE item_id = ANY(${[...pool, zs]}::text[])`).map((r) => r.enabled)).toEqual([false, false, false]);
      // Only the first can still come back: the others wait for nobody.
      expect((await questionChecker.status()).doubts).toMatchObject([{ id: ids[0], partly: true }]);
      // Its new words were taken as well: it stayed as it was, and with the first words again it comes back with these.
      await correct(0, T('Who won moon final 0?'));
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt}', ${db.sql.json(T('Who won moon final 0?'))}) WHERE item_id = 'zq-another'`;
      expect((await questionChecker.putBack(ids[0]!, 'Ada')).left).toMatch(/another live question has the same words/);
      await correct(0, T('Who lost moon final 0?'));
      expect(await questionChecker.putBack(ids[0]!, 'Ada')).toEqual({ id: ids[0], left: null });
      expect(await copyOf(pool[0]!)).toMatchObject({ enabled: true, payload: { prompt: { en: 'Who lost moon final 0?', es: 'Mejor 0' } } });
      await repairer('active');
    });

    it('promises nothing about a number question, and gives a copy the whole text where a mixed one would leave a language out', async () => {
      const [{ zs }] = await db.sql<Array<{ zs: string }>>`SELECT 'zs-' || left(encode(sha256(convert_to('bank:' || ${ids[0]!}::text, 'UTF8')), 'hex'), 16) AS zs`;
      await whole(0, { id: zs });
      const pool = await whole(1);
      // Its club names are in Latin letters in Georgian, all four: a name may be.
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{options}', ${db.sql.json(OPTIONS.map((o) => ({ ...T(o), ka: o })))}) WHERE item_id = ${pool}`;
      await repairer('paused');
      await off(ids.slice(0, 2));
      await correct(0, { en: 'Who won moon final 0?' });
      expect((await questionChecker.putBack(ids[0]!, 'Ada')).left).toMatch(/The checkers read it again; it stays off in Kick Off: the number question was made from the old text$/);
      expect((await questionChecker.status()).doubts).toEqual([]);
      const options = OPTIONS.map((o, n) => (n === 2 ? { ...T('Rocket Rovers'), ka: 'რაკეტა როვერსი' } : T(o)));
      await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options}', ${db.sql.json(options.map((text, n) => ({ id: String(n), text, is_correct: n === 1 })))}) WHERE question_id = ${ids[1]!}::uuid`;
      expect(await questionChecker.putBack(ids[1]!, 'Ada')).toEqual({ id: ids[1], left: null });
      expect(await copyOf(pool)).toMatchObject({ enabled: true, payload: { options } });
      await repairer('active');
    });

    it('takes a corrected slip in the English for what it is once both checkers agree with all languages', async () => {
      const pool = await whole(0);
      await repairer('paused');
      await off([ids[0]!]);
      await correct(0, { en: 'Who really lost moon final 0?' });
      expect((await questionChecker.putBack(ids[0]!, 'Ada')).left).toMatch(/^the old text is still there/);
      const [q] = await db.sql<Array<{ prompt: Record<string, string> }>>`SELECT prompt FROM questions WHERE id = ${ids[0]!}::uuid`;
      const hash = contentHash({ prompt: q!.prompt, options: OPTIONS.map(T), correctIndex: 1, category: { id: CAT } });
      for (const checker of ['codex', 'claude']) await db.sql`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how) VALUES ('bank', ${ids[0]!}, ${checker}, ${hash}, 'ok', 'known') ON CONFLICT (game, item_id, checker) DO UPDATE SET content_hash = EXCLUDED.content_hash, verdict = 'ok'`;
      expect(await questionChecker.putBack(ids[0]!, 'Ada')).toEqual({ id: ids[0], left: null });
      expect(await copyOf(pool)).toMatchObject({ enabled: true, payload: { prompt: { en: 'Who really lost moon final 0?' } } });
      await repairer('active');
    });

    it('repairs a copy from the text it still has, and not one of a question that was moved', async () => {
      const pool = [await whole(0), await whole(1)];
      // Both were off before and published by hand since: the first with its Georgian corrected, the second in another category.
      const [{ other }] = await db.sql<Array<{ other: string }>>`SELECT gen_random_uuid() AS other`;
      for (const i of [0, 1]) await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, off_with) VALUES (${ids[i]!}::uuid, now() - interval '9 days', now() - interval '9 days',
        ${db.sql.json({ pool: [pool[i]], partner: [], category: i ? other : CAT, text: { prompt: T(`Who lost moon final ${i}?`), options: OPTIONS.map(T), correctIndex: 1 } } as never)}) ON CONFLICT (question_id) DO UPDATE SET off_with = EXCLUDED.off_with`;
      await db.sql`UPDATE room_pool SET enabled = false WHERE item_id = ANY(${pool}::text[])`;
      for (const i of [0, 1]) await db.sql`UPDATE harness.question_watch SET off_with = off_with || (SELECT jsonb_build_object('copies', jsonb_build_object(item_id, ${copyVersion()})) FROM room_pool WHERE item_id = ${pool[i]!}) WHERE question_id = ${ids[i]!}::uuid`;
      await correct(0, { ka: 'სწორი' });
      await repaired(2, (id, i) => fix(id, { question: { ...T(`Who lost moon final ${i}?`), ...(i ? {} : { ka: 'სწორი' }), fr: `Nouveau ${i}` }, answer: 'B' }));
      await answer(); await questionChecker.runDue(MIDNIGHT);
      expect(await last()).toMatchObject({ status: 'done', result: { repaired: 2, stayOff: 0 } });
      expect(await copyOf(pool[0]!)).toMatchObject({ enabled: true, payload: { prompt: { en: 'Who lost moon final 0?', ka: 'სწორი', fr: 'Nouveau 0', es: 'Mejor 0' } } });
      expect((await copyOf(pool[1]!)).enabled).toBe(false);
      expect((await db.sql`SELECT message FROM harness.events WHERE message LIKE ${`%${ids[1]!}%another category%`}`)).toHaveLength(1);
      expect((await questionChecker.status()).doubts).toEqual([]);
    });

    it('still names the old languages of a question without a copy when it goes off a second time, and not those of a copy that goes off only now', async () => {
      await whole(0, { id: 'zq-not-its-own' });
      await db.sql`DELETE FROM room_pool WHERE item_id = 'zq-not-its-own'`;
      const pool = await whole(1);
      await repairer('paused');
      // Both were off before, with no copy to switch off, and were published by hand since.
      for (const i of [0, 1]) await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, off_with) VALUES (${ids[i]!}::uuid, now() - interval '9 days', now() - interval '9 days',
        ${db.sql.json({ pool: [], partner: [], category: CAT, text: { prompt: i ? { ...T('Who lost moon final 1?'), en: 'Who won old final 1?', ka: 'ძველი' } : T('Who won old final 0?'), options: OPTIONS.map(T), correctIndex: 1 } } as never)}) ON CONFLICT (question_id) DO UPDATE SET off_with = EXCLUDED.off_with`;
      await db.sql`UPDATE questions SET prompt = ${db.sql.json({ ...T('Who won old final 0?'), en: 'Who won moon final 0?', ka: 'სწორი' })} WHERE id = ${ids[0]!}::uuid`;
      await off(ids.slice(0, 2));
      expect((await questionChecker.putBack(ids[0]!, 'Ada')).left).toMatch(/^the old text is still there in Spanish, .*Arabic\. The checkers read it again$/);
      expect(await questionChecker.putBack(ids[1]!, 'Ada')).toEqual({ id: ids[1], left: null });
      expect((await copyOf(pool)).enabled).toBe(true);
      await repairer('active');
    });

    it('shows what was published by hand while something is still off, and leaves out one corrected since it was asked', async () => {
      const [{ zs }] = await db.sql<Array<{ zs: string }>>`SELECT 'zs-' || left(encode(sha256(convert_to('bank:' || ${ids[0]!}::text, 'UTF8')), 'hex'), 16) AS zs`;
      await whole(0, { id: zs });
      await repairer('paused');
      await off(ids.slice(0, 2));
      await db.sql`UPDATE questions SET status = 'published', updated_at = clock_timestamp() WHERE id = ANY(${ids.slice(0, 2)}::uuid[])`;
      await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) SELECT q.id, now(), greatest(q.updated_at, p.updated_at), 3 FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ANY(${ids.slice(1, 4)}::uuid[]) ON CONFLICT (question_id) DO UPDATE SET doubts = 3, seen_at = EXCLUDED.seen_at`;
      await db.sql`UPDATE questions SET prompt = prompt || '{"en": "Corrected?"}', updated_at = clock_timestamp() + interval '1 second' WHERE id = ${ids[3]!}::uuid`;
      const { doubts, counts } = await questionChecker.status();
      // (The second went off alone, was published by hand and is doubted again: it waits like any other.)
      expect(doubts.map((d) => [d.id, d.partly]).sort()).toEqual([[ids[0], true], [ids[1], false], [ids[2], false]].sort());
      expect(counts.doubts).toBe(3);
      await expect(questionChecker.putBack(ids[3]!, 'Ada')).rejects.toThrow('changed since');
      for (const id of ids.slice(0, 3)) expect(await questionChecker.putBack(id, 'Ada')).toEqual({ id, left: null });
      expect((await copyOf(zs)).enabled).toBe(true);
      expect((await questionChecker.status()).counts.doubts).toBe(0);
      await repairer('active');
    });

    it('orders no repair for a question a person published and took off again', async () => {
      await db.sql`DELETE FROM harness.question_repairs`;
      await db.sql`UPDATE harness.agents SET status = 'paused' WHERE slug = 'question-repairer'`;
      await off([ids[0]!]);
      await db.sql`UPDATE questions SET status = 'archived', updated_at = clock_timestamp() + interval '1 second' WHERE id = ${ids[0]!}::uuid`;
      await db.sql`UPDATE harness.agents SET status = 'active' WHERE slug = 'question-repairer'`;
      await answer(); await questionChecker.runDue(MIDNIGHT);
      expect(await states()).toEqual({});
    });

    it('gives up a repair round whose hand-in cannot be read', async () => {
      await db.sql`DELETE FROM harness.question_repairs`;
      await off([ids[0]!]);
      const [r] = await db.sql<Array<{ id: string }>>`SELECT id FROM harness.content_rounds WHERE game = 'bank_repair' AND status = 'checking'`;
      await db.sql`INSERT INTO harness.content_round_answers (round_id, checker, model, items) VALUES (${r!.id}, 'repairer', 'm', ${db.sql.json([fix(ids[0]!, { note: 5 })] as never)})`;
      await questionChecker.runDue(MIDNIGHT);
      expect(await round()).toBeDefined();
      await db.sql`UPDATE harness.content_rounds SET created_at = created_at - interval '4 hours' WHERE id = ${r!.id}`;
      await questionChecker.runDue(MIDNIGHT);
      expect((await db.sql`SELECT status FROM harness.content_rounds WHERE id = ${r!.id}`)[0]!.status).toBe('failed');
    });

    it('closes a repair the database refuses', async () => {
      await repaired(1, (id) => fix(id));
      await db.sql.unsafe(`CREATE FUNCTION public.qc_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'published' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$; CREATE TRIGGER qc_refuse BEFORE UPDATE ON questions FOR EACH ROW EXECUTE FUNCTION public.qc_refuse()`);
      try { await answer(); await questionChecker.runDue(MIDNIGHT); } finally { await db.sql.unsafe('DROP TRIGGER qc_refuse ON questions; DROP FUNCTION public.qc_refuse()'); }
      expect(await states()).toEqual({ [ids[0]!]: 'failed' });
      expect((await last()).status).toBe('done');
    });
  });
});
