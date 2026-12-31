import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Refused answers handed to the outside readers and taken back, on real Postgres.
 *   REFUSED_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_refusals   (a database with every migration)
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.REFUSED_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { makerFor, refusalReads, refusalReadsBodySchema } = await import('../../src/modules/harness/harness.refusal-reads.js');

type J = Record<string, any>;
const ID = (n: number) => n.toString(16).padStart(16, '0');
const batch = (n: number, reader = 'first', avoid = reader === 'second' ? ['model-one'] : [] as string[]) => ({ id: ID(n), reader, avoid, questions: [{ ask: 'Name a mayor of Mossford.', answers: [{ id: ID(900 + n), typed: 'Ollo Brindle' }] }] });
const go = (body: unknown) => refusalReads.exchange(refusalReadsBodySchema.parse(body));

describe.skipIf(!url)('refused answers for the outside readers on real Postgres', () => {
  const s = () => db.sql;
  const set = (key: string, value: unknown) => s()`UPDATE harness.policies SET value = ${s().json(value as never)} WHERE key = ${key}`;
  const jobs = () => s()<J[]>`SELECT * FROM harness.jobs WHERE kind = 'refusal_read' ORDER BY created_at, id`;
  const clear = async () => { await s()`DELETE FROM harness.refusal_reads`; await s()`DELETE FROM harness.jobs WHERE kind = 'refusal_read'`; };
  /** As the worker does it: takes the job, runs a reader, saves what it said. */
  async function answer(job: J, said: unknown, { lease = '5 min', status = 'succeeded' } = {}): Promise<boolean> {
    const [j] = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = clock_timestamp() + ${lease}::interval, started_at = clock_timestamp() WHERE id = ${job.id} RETURNING *`;
    const [run] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${j!.id}, ${j!.agent_slug}, 'test', 'model-one', 'v1', 't', ${status}, clock_timestamp()) RETURNING id`;
    const [{ ok }] = await s()<[{ ok: boolean }]>`SELECT harness.refusal_read_done(${j!.id}, ${j!.lease_token}, ${run!.id}, ${s().json(said as never)}) AS ok`;
    return ok;
  }
  beforeEach(async () => { await clear(); await set('refusals.on', true); await set('refusals.per_day', 320); });
  afterAll(async () => { if (url) { await clear(); await set('refusals.on', false); await set('refusals.per_day', 320); } await db.sql.end(); });

  it('takes nothing while the switch is off', async () => {
    await set('refusals.on', false);
    expect(await go({ ask: [batch(1)] })).toEqual({ on: false, room: 0, rooms: { claude: 0, gpt: 0 }, taken: [], reads: [] });
    expect(await jobs()).toHaveLength(0);
  });

  it('gives a batch to its reader once, and the answers back when they are there', async () => {
    expect(await go({ ask: [batch(1), batch(2, 'second')] })).toMatchObject({ on: true, room: 23, rooms: { claude: 23, gpt: 11 }, taken: [ID(1), ID(2)] });
    expect((await go({ ask: [batch(1)] })).taken).toEqual([ID(1)]);
    const [one, two] = (await jobs()).sort((a, b) => b.agent_slug.localeCompare(a.agent_slug));
    expect(one).toMatchObject({ agent_slug: 'refusal-reader-codex', input: { items: batch(1).questions, avoid: [] } });
    expect(two).toMatchObject({ agent_slug: 'refusal-reader-claude', input: { avoid: ['model-one'] } });
    expect((await go({ take: [ID(1)] })).reads).toEqual([{ id: ID(1), state: 'waiting', model: null, answers: [] }]);
    const said = [{ id: ID(901), verdict: 'no' }];
    expect(await answer(one!, said)).toBe(true);
    expect((await go({ take: [ID(1), ID(77)] })).reads).toEqual([{ id: ID(1), state: 'answered', model: 'model-one', answers: said }]);
  });

  it('saves nothing for a job that lost its lease or a reader that failed, and says when a batch is lost', async () => {
    await go({ ask: [batch(3)] });
    const [job] = await jobs();
    expect(await answer(job!, [], { lease: '-1 second' })).toBe(false);
    expect(await answer(job!, [], { status: 'failed' })).toBe(false);
    await s()`UPDATE harness.jobs SET status = 'failed', lease_token = NULL, lease_owner = NULL, lease_until = NULL, finished_at = now() WHERE id = ${job!.id}`;
    expect((await go({ take: [ID(3)] })).reads[0]!.state).toBe('lost');
  });

  it('a full reader does not stop the other: 24 that wait for Claude, 12 for GPT', async () => {
    const many = (from: number, n: number, reader = 'first', avoid?: string[]) => Array.from({ length: n }, (_, i) => batch(from + i, reader, avoid));
    // Seventeen second readings and seven first ones that GPT failed: as it was on 31 December.
    const all = async (ask: unknown[]) => { const taken: string[] = []; for (let i = 0; i < ask.length; i += 4) taken.push(...(await go({ ask: ask.slice(i, i + 4) })).taken); return taken; };
    await all([...many(100, 17, 'second', ['gpt-9-sol']), ...many(200, 7, 'first', ['gpt-9-sol'])]);
    expect(await go({})).toMatchObject({ room: 12, rooms: { claude: 0, gpt: 12 } });
    const mixed = await go({ ask: [batch(300, 'second'), batch(301), batch(302, 'first', ['gpt-9-sol']), batch(303)] });
    expect(mixed).toMatchObject({ taken: [ID(301), ID(303)], rooms: { claude: 0, gpt: 10 } });
    expect(await all(many(400, 15))).toHaveLength(10);
    expect(await go({})).toMatchObject({ room: 0, rooms: { claude: 0, gpt: 0 } });
    // One that is read makes room for its own kind alone.
    const [read] = (await jobs()).filter((j) => j.agent_slug === 'refusal-reader-claude');
    await answer(read!, []);
    await s()`UPDATE harness.jobs SET status = 'done', lease_token = NULL, lease_owner = NULL, lease_until = NULL, finished_at = now() WHERE id = ${read!.id}`;
    expect(await go({})).toMatchObject({ room: 1, rooms: { claude: 1, gpt: 0 } });
  });

  it('goes to a reader who may read it, also one that stood with the wrong one', async () => {
    expect([makerFor(batch(1) as never), makerFor(batch(1, 'second') as never), makerFor({ reader: 'first', avoid: ['gpt-9-sol'] }), makerFor({ reader: 'second', avoid: ['claude-opus-9'] }), makerFor({ reader: 'first', avoid: ['who-knows'] })]).toEqual(['gpt', 'claude', 'claude', 'gpt', 'gpt']);
    await go({ ask: [batch(500, 'first', ['gpt-9-sol']), batch(501, 'second', ['claude-opus-9']), batch(502), batch(503, 'first', ['gpt-9-sol', 'claude-opus-9'])] });
    const where = async () => Object.fromEntries((await s()<J[]>`SELECT r.id, j.agent_slug, j.status FROM harness.refusal_reads r JOIN harness.jobs j ON j.id = r.job_id`).map((r) => [r.id, r.agent_slug]));
    expect(await where()).toMatchObject({ [ID(500)]: 'refusal-reader-claude', [ID(501)]: 'refusal-reader-codex', [ID(502)]: 'refusal-reader-codex' });
    // As the server before this one gave them out: by "first" and "second" alone.
    await s()`UPDATE harness.jobs SET agent_slug = CASE agent_slug WHEN 'refusal-reader-codex' THEN 'refusal-reader-claude' ELSE 'refusal-reader-codex' END, not_before = now() + interval '1 hour', error = 'waiting for an account: gpt-1: would run on the writer''s own model' WHERE kind = 'refusal_read' AND input -> 'avoid' <> '[]'`;
    await go({});
    expect(await where()).toMatchObject({ [ID(500)]: 'refusal-reader-claude', [ID(501)]: 'refusal-reader-codex', [ID(502)]: 'refusal-reader-codex' });
    expect(await s()`SELECT 1 FROM harness.jobs j JOIN harness.refusal_reads r ON r.job_id = j.id WHERE r.id = ANY(${[ID(500), ID(501)]}) AND (j.not_before > now() OR j.error IS NOT NULL)`).toHaveLength(0);
  });

  it('never takes more than the day allows', async () => {
    await set('refusals.per_day', 2);
    expect(await go({ ask: [batch(4), batch(5), batch(6)] })).toMatchObject({ room: 0, taken: [ID(4), ID(5)] });
  });

  it('forgets after two weeks what players typed, in the old job too', async () => {
    await go({ ask: [batch(7)] });
    const [job] = await jobs();
    await answer(job!, []);
    await s()`UPDATE harness.jobs SET status = 'done', lease_token = NULL, lease_owner = NULL, lease_until = NULL, finished_at = now() WHERE id = ${job!.id}`;
    await s()`UPDATE harness.refusal_reads SET asked_at = now() - interval '15 days'`;
    expect((await go({ take: [ID(7)] })).reads).toHaveLength(1);
    expect((await go({ take: [ID(7)] })).reads).toEqual([]);
    expect((await jobs())[0]!.input).toEqual({ items: [] });
  });

  it('keeps the row of a batch whose job still waits, so its answers are saved and forgotten later', async () => {
    await go({ ask: [batch(8)] });
    const [job] = await jobs();
    await s()`UPDATE harness.refusal_reads SET asked_at = now() - interval '15 days'`;
    await go({});
    expect((await go({ take: [ID(8)] })).reads).toMatchObject([{ id: ID(8), state: 'waiting' }]);
    expect(await answer(job!, [])).toBe(true);
    await s()`UPDATE harness.jobs SET status = 'done', lease_token = NULL, lease_owner = NULL, lease_until = NULL, finished_at = now() WHERE id = ${job!.id}`;
    await go({});
    expect((await go({ take: [ID(8)] })).reads).toEqual([]);
    expect((await jobs())[0]!.input).toEqual({ items: [] });
  });
});
