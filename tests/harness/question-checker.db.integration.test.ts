import { randomUUID } from 'node:crypto';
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
const url = process.env.QUESTION_CHECKER_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { questionChecker, closedQuestion, nightOf } = await import('../../src/modules/harness/harness.question-checker.js');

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
  it('takes four options or true and false, with exactly one right', () => {
    const options = (n: number, right: number[]) => Array.from({ length: n }, (_, i) => ({ text: L(`o${i}`), is_correct: right.includes(i) }));
    expect(closedQuestion({ category_id: CAT, prompt: L('Who?'), options: options(4, [2]) })).toMatchObject({ correctIndex: 2 });
    expect(closedQuestion({ category_id: CAT, prompt: L('True?'), options: options(2, [0]) })).toMatchObject({ correctIndex: 0 });
    for (const bad of [options(4, []), options(4, [1, 2]), options(1, [0]), [{ text: {}, is_correct: true }, { text: L('b') }]]) expect(closedQuestion({ category_id: CAT, prompt: L('Who?'), options: bad })).toBeNull();
  });
});

describe.skipIf(!url)('the Question Checker on real Postgres', () => {
  afterAll(async () => { await db.sql?.end(); });
  const ids: string[] = [];
  const add = async (n: number, over: { type?: string; image?: boolean } = {}) => {
    const id = randomUUID();
    const options = over.type === 'true_false' ? ['True', 'False'] : OPTIONS;
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt, created_at) VALUES (${id}::uuid, ${CAT}::uuid, ${over.type ?? 'mcq_single'}, 'easy', 'published', ${db.sql.json(L(`Which moon club won invented cup ${n}?`))}, now() - make_interval(hours => ${n}))`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: over.type ?? 'mcq_single', options: options.map((en, i) => ({ id: String(i), text: L(en), is_correct: i === 1 })), ...(over.image ? { image: { url: 'x' } } : {}) })})`;
    return id;
  };
  beforeEach(async () => {
    await db.sql`DELETE FROM harness.content_rounds`; await db.sql`DELETE FROM content_checks WHERE game = 'bank'`; await db.sql`DELETE FROM harness.question_check_tests`;
    await db.sql`DELETE FROM campaign_quizzes WHERE slug = 'moon-league'`; await db.sql`DELETE FROM partner_content_pool`; await db.sql`DELETE FROM room_pool WHERE game = 'zone_match'`;
    await db.sql`UPDATE questions SET status = 'archived' WHERE status = 'published'`; await db.sql`DELETE FROM questions WHERE category_id = ${CAT}::uuid`;
    await db.sql`INSERT INTO categories (id, slug, name) VALUES (${CAT}::uuid, 'moon-league-check', ${db.sql.json(L('Moon League'))}) ON CONFLICT (id) DO NOTHING`;
    ids.length = 0;
    for (let n = 0; n < 12; n += 1) ids.push(await add(n));
    await questionChecker.switchOn(true, 'a test');
  });
  const round = async () => (await db.sql<Array<{ asked: Array<{ id: string; order: number[]; correctIndex: number; test?: boolean }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`)[0];
  const last = async () => (await db.sql<Array<{ status: string; result: Record<string, unknown>; error: string | null }>>`SELECT status, result, error FROM harness.content_rounds WHERE status <> 'checking' ORDER BY number DESC LIMIT 1`)[0]!;
  const statusOf = async (id: string) => (await db.sql<Array<{ status: string }>>`SELECT status FROM questions WHERE id = ${id}::uuid`)[0]!.status;
  /** Both agents answer through the function the worker calls; without `say` they know the right answer. */
  async function answer(say: Say = () => undefined) {
    const jobs = await db.sql<Array<{ id: string; input: { checker: string; questions: Q[] } }>>`
      UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE kind = 'content_check' AND status = 'queued' RETURNING id, input`;
    const { asked } = (await round())!;
    for (const job of jobs) {
      const items = job.input.questions.map((q) => {
        const a = asked.find((x) => x.id === q.id)!;
        const said = say(job.input.checker, q);
        const right = a.order.indexOf(a.correctIndex);
        return { id: q.id, answer: 'ABCD'[said?.wrong ? (right + 1) % a.order.length : right], value: null, verdict: said?.verdict ?? 'ok', how: 'web', note: said?.note ?? null, url: 'https://stats.moonleague.org/proof', translations: [] };
      });
      const model = job.input.checker === 'codex' ? 'gpt-6.3-astra' : 'claude-opus-5-5';
      const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) SELECT id, agent_slug, 'test', ${model}, 't', 't', 'succeeded', clock_timestamp() FROM harness.jobs WHERE id = ${job.id}::uuid RETURNING id`;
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
    expect(jobs[0]!.input.questions.map((q) => q.id).sort()).toEqual([...ids].sort());
    expect(jobs[0]!.input.questions[0]!.category).toBe('Moon League');
    expect(JSON.stringify(jobs[0]!.input)).not.toMatch(/correctIndex|"order"|"test"|is_correct/);
  });

  it('takes a question both turn down off everywhere, keeps one only one turns down, and a person can put it back', async () => {
    const pool = (await db.sql<Array<{ id: string }>>`SELECT 'zq-' || left(encode(sha256(convert_to(${ids[0]!}, 'UTF8')), 'hex'), 16) AS id`)[0]!.id;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${pool}, 'easy', 'fp-qc', ${db.sql.json({ id: pool, prompt: L('Which moon club won invented cup 0?') })}, ARRAY['mcq'])`;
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

  it('asks a doubted question again first, and after three single objections leaves it for a person', async () => {
    for (let n = 0; n < 3; n += 1) {
      await questionChecker.runDue(MIDNIGHT);
      expect((await round())!.asked.some((a) => a.id === ids[5])).toBe(true);
      await answer((checker, q) => (q.id === ids[5] && checker === 'claude' ? { verdict: 'stale', note: 'will change' } : undefined));
      await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    }
    const { doubts } = await questionChecker.status();
    expect(doubts).toMatchObject([{ id: ids[5], reason: 'claude: stale (will change)' }]);
    expect(await statusOf(ids[5]!)).toBe('published');
  });

  it('starts with new questions, then the ones asked longest ago', async () => {
    await db.sql`UPDATE harness.policies SET value = '4'::jsonb WHERE key = 'content_check.bank.per_day'`;
    const night = (n: number) => new Date(MIDNIGHT.getTime() + n * 86_400_000);
    const seen: string[][] = [];
    for (let n = 0; n < 4; n += 1) {
      await db.sql`UPDATE harness.content_rounds SET created_at = created_at - interval '1 day'`;
      await db.sql`DELETE FROM harness.content_rounds WHERE status <> 'checking'`;
      await questionChecker.runDue(night(n));
      seen.push((await round())!.asked.map((a) => a.id).sort());
      await answer();
      await questionChecker.runDue(new Date('2026-12-26T12:00:00Z'));
    }
    await db.sql`UPDATE harness.policies SET value = '360'::jsonb WHERE key = 'content_check.bank.per_day'`;
    expect(seen.map((s) => s.map((id) => ids.indexOf(id)).sort((a, b) => a - b))).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11], [0, 1, 2, 3]]);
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
    for (let n = 0; n < 2; n += 1) await db.sql`INSERT INTO harness.question_check_tests (category, payload, fault) VALUES ('Moon League', ${db.sql.json({ prompt: L(`Which club won wrong cup ${n}?`), options: OPTIONS.map(L), correctIndex: 0 })}, 'the wrong club is marked')`;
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
    for (let n = 0; n < 12 && (await questionChecker.status()).on; n += 1) { await answer(); await questionChecker.runDue(MIDNIGHT); }
    expect((await questionChecker.status()).on).toBe(false);
    expect(await last()).toMatchObject({ status: 'held' });
    expect((await last()).error).toMatch(/noticed only 2 of the last 20/);
  });
});
