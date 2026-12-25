import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
// The repo builds a fragment while it is read: the client is there from the start, and connects only when it is asked.
db.sql = postgres(url ?? 'postgresql://postgres@127.0.0.1:1/none', { max: 3 });
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (fn: (tx: unknown) => Promise<unknown>) => db.sql.begin(fn as never) }));
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { brokenStep, MOST_TRIES, tryAgain, wayBack } = await import('../../src/modules/harness/harness.try-again.js');
const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');

describe('where a question goes back to', () => {
  it('reads the step from what the database wrote when the job gave up', () => {
    expect(brokenStep([{ code: 'job-failed', path: 'locale_check', message: 'exit 137' }])).toBe('locale_check');
    expect([brokenStep([{ code: 'duplicate', path: 'prompt' }]), brokenStep([]), brokenStep(null), brokenStep('x')]).toEqual([null, null, null, null]);
  });
  it('repeats the step that broke off, and both checks where that is not known', () => {
    for (const step of ['fact_check', 'quality_judge', null]) expect(wayBack(step, null)).toMatchObject({ to: 'validated', jobs: [{ kind: 'fact_check' }, { kind: 'quality_judge' }] });
    expect(wayBack('localize', null)).toMatchObject({ to: 'verified', jobs: [{ kind: 'localize', input: { attempt: 1 } }] });
  });
  it('tells the step what the broken one was told: objections, accepted languages, the attempt', () => {
    const issues = [{ code: 'wrong', path: 'prompt', message: 'another year' }];
    expect(wayBack('make', { revise: true, issues })).toEqual({ to: 'draft', issues, jobs: [{ kind: 'make', agent_slug: 'question-maker', input: { revise: true, issues } }] });
    expect(wayBack('locale_check', { attempt: 2, checking: ['ka'] })).toMatchObject({ to: 'localized', jobs: [{ input: { attempt: 2, checking: ['ka'] } }] });
    // A rewrite without its reason would send a text that was turned down to the checkers as it stands.
    expect(wayBack('make', null)).toBeNull();
  });
});

describe.skipIf(!url)('questions whose check broke off, in the database', () => {
  const ids: string[] = [];
  const stuck = async (path: string, { hours = 2, code = 'job-failed' } = {}) => {
    const [item] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.items (mode, contract_version, difficulty, payload, stage, version, last_issues, updated_at)
      VALUES ('moon', 1, 'easy', '{}', 'escalated', 5, ${db.sql.json([{ code, path, message: 'exit 137' }])}, now() - make_interval(hours => ${hours})) RETURNING id`;
    ids.push(item!.id);
    return item!.id;
  };
  const now = async (id: string) => {
    const [i] = await db.sql<Array<{ stage: string; version: number }>>`SELECT stage, version FROM harness.items WHERE id = ${id}`;
    const jobs = await db.sql<Array<{ kind: string }>>`SELECT kind FROM harness.jobs WHERE item_id = ${id} AND status = 'queued' ORDER BY kind`;
    return [i!.stage, i!.version, jobs.map((j) => j.kind).join(' ')];
  };
  const giveUp = (id: string) => db.sql`UPDATE harness.items SET stage = 'escalated', last_issues = ${db.sql.json([{ code: 'job-failed', path: 'fact_check', message: 'x' }])}, updated_at = now() - interval '2 hours' WHERE id = ${id}`;
  const clean = async () => {
    await db.sql`DELETE FROM harness.jobs WHERE item_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.events WHERE item_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.items WHERE id = ANY(${ids}::uuid[])`;
    await db.sql`UPDATE harness.settings SET paused = false`;
    ids.length = 0;
  };
  const agents = ['question-maker', 'fact-checker', 'quality-judge', 'localizer', 'locale-checker'];
  beforeAll(async () => {
    await db.sql`INSERT INTO harness.settings (id, paused) VALUES (true, false) ON CONFLICT (id) DO UPDATE SET paused = false`;
    await db.sql`INSERT INTO harness.contracts (mode, version, body) VALUES ('moon', 1, '{}') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-again', 'codex', 'Moon', 'MOON_AGAIN') ON CONFLICT DO NOTHING`;
    for (const slug of agents) await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES (${slug}, ${slug}, 'checking', 'codex', 'gpt-9-sol', 'moon-again') ON CONFLICT DO NOTHING`;
  });
  afterEach(clean);
  afterAll(async () => {
    await db.sql`DELETE FROM harness.agents WHERE primary_account = 'moon-again'`;
    await db.sql`DELETE FROM harness.accounts WHERE id = 'moon-again'`;
    await db.sql.end();
  });

  it('sends each back to its own step, and leaves what was judged or broke off just now', async () => {
    const [facts, words, language] = [await stuck('fact_check'), await stuck('localize'), await stuck('locale_check')];
    const [judged, fresh] = [await stuck('prompt', { code: 'duplicate' }), await stuck('fact_check', { hours: 0 })];
    expect(await tryAgain.runDue()).toBe(3);
    expect(await now(facts)).toEqual(['validated', 6, 'fact_check quality_judge']);
    expect(await now(words)).toEqual(['verified', 6, 'localize']);
    expect(await now(language)).toEqual(['localized', 6, 'locale_check']);
    expect([(await now(judged))[0], (await now(fresh))[0]]).toEqual(['escalated', 'escalated']);
  });

  it('rewrites what was to be rewritten, and leaves it to a person when nobody knows why', async () => {
    const [known, unknown] = [await stuck('make'), await stuck('make')];
    const issues = [{ code: 'wrong', path: 'prompt', message: 'another year' }];
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, finished_at, input) VALUES ('make', 'question-maker', ${known}, 4, 'failed', now(), ${db.sql.json({ revise: true, issues })})`;
    expect(await tryAgain.runDue()).toBe(1);
    expect(await now(known)).toEqual(['draft', 6, 'make']);
    expect(await db.sql`SELECT input FROM harness.jobs WHERE item_id = ${known} AND status = 'queued'`).toEqual([{ input: { revise: true, issues } }]);
    expect(await db.sql`SELECT last_issues FROM harness.items WHERE id = ${known}`).toEqual([{ last_issues: issues }]);
    expect((await now(unknown))[0]).toBe('escalated');
    expect(await harnessRepo.itemAction({ itemId: unknown, version: 5, action: 'again', note: '', by: 'Tester' })).toEqual({ ok: false, reason: 'cannot_repeat' });
  });

  it('stops after three tries, and starts nothing while the agents are paused', async () => {
    const id = await stuck('fact_check');
    await db.sql`UPDATE harness.settings SET paused = true`;
    expect(await tryAgain.runDue()).toBe(0);
    await db.sql`UPDATE harness.settings SET paused = false`;
    for (let i = 0; i < MOST_TRIES; i += 1) { expect(await tryAgain.runDue()).toBe(1); await giveUp(id); }
    expect(await tryAgain.runDue()).toBe(0);
    expect((await harnessRepo.needsYou()).find((x) => x.id === id)?.tries).toBe(MOST_TRIES);
    // A person can still send it, and that does not count as one of HQ's own tries.
    const [{ version }] = await db.sql<[{ version: number }]>`SELECT version FROM harness.items WHERE id = ${id}`;
    expect(await harnessRepo.itemAction({ itemId: id, version, action: 'again', note: '', by: 'Tester' })).toEqual({ ok: true, stage: 'validated' });
    expect(await harnessRepo.itemAction({ itemId: id, version, action: 'again', note: '', by: 'Tester' })).toEqual({ ok: false, reason: 'moved' });
  });

  it('gives two servers different questions', async () => {
    for (let i = 0; i < 4; i += 1) await stuck('fact_check');
    const sent = await Promise.all([tryAgain.runDue(), tryAgain.runDue()]);
    expect(sent[0]! + sent[1]!).toBe(4);
  });
});
