import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The log of a job that gave up: handed in by the data server, read by one AI, taken back. On real Postgres.
 *   REFUSED_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_refusals   (a database with every migration)
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.REFUSED_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { jobCauses, jobCausesBodySchema } = await import('../../src/modules/harness/harness.job-causes.js');

type J = Record<string, any>;
const ID = (n: number) => n.toString(16).padStart(32, '0');
const one = (n: number, over = {}) => ({ id: ID(n), unit: `pebble-count-${n}`, about: 'Counts pebbles', ended: 'it ended with error 1', log: 'pebble 7 has no weight', ...over });
const go = (body: unknown) => jobCauses.exchange(jobCausesBodySchema.parse(body));

it('takes only what the data server sends: a name of a job, a run, and a log that is not empty', () => {
  const ok = (over: object) => jobCausesBodySchema.safeParse({ ask: [one(1, over)] }).success;
  expect([ok({}), ok({ log: ' ' }), ok({ unit: 'a; rm' }), ok({ id: 'x' }), ok({ log: 'x'.repeat(14_001) }), ok({ more: 1 })]).toEqual([true, false, false, false, false, false]);
});

describe.skipIf(!url)('the cause of a broken job on real Postgres', () => {
  const s = () => db.sql;
  const set = (key: string, value: unknown) => s()`UPDATE harness.policies SET value = ${s().json(value as never)} WHERE key = ${key}`;
  const jobs = () => s()<J[]>`SELECT * FROM harness.jobs WHERE kind = 'job_cause' ORDER BY created_at, id`;
  const clear = async () => { await s()`DELETE FROM harness.job_causes`; await s()`DELETE FROM harness.jobs WHERE kind = 'job_cause'`; };
  const close = (id: string, status = 'done') => s()`UPDATE harness.jobs SET status = ${status}, lease_token = NULL, lease_owner = NULL, lease_until = NULL, finished_at = now() WHERE id = ${id}`;
  /** As the worker does it. */
  async function answer(job: J, cause: string, mend: string, { lease = '5 min', status = 'succeeded' } = {}): Promise<boolean> {
    const [j] = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = clock_timestamp() + ${lease}::interval, started_at = clock_timestamp() WHERE id = ${job.id} RETURNING *`;
    const [run] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${j!.id}, ${j!.agent_slug}, 'test', 'model-one', 'v1', 't', ${status}, clock_timestamp()) RETURNING id`;
    const [{ ok }] = await s()<[{ ok: boolean }]>`SELECT harness.job_cause_done(${j!.id}, ${j!.lease_token}, ${run!.id}, ${cause}, ${mend}) AS ok`;
    return ok;
  }
  beforeEach(async () => { await clear(); await set('causes.on', true); await set('causes.per_day', 12); });
  afterAll(async () => { if (url) { await clear(); await set('causes.on', false); } await db.sql.end(); });

  it('takes nothing while the switch is off', async () => {
    await set('causes.on', false);
    expect(await go({ ask: [one(1)], take: [ID(1)] })).toEqual({ on: false, taken: [], causes: [] });
    expect(await jobs()).toHaveLength(0);
  });

  it('has the same failure read once, and gives the answer back', async () => {
    expect(await go({ ask: [one(1), one(1)] })).toMatchObject({ on: true, taken: [ID(1), ID(1)] });
    await go({ ask: [one(1)] });
    const [job, more] = await jobs();
    expect(more).toBeUndefined();
    expect(job).toMatchObject({ agent_slug: 'job-doctor', priority: 3, input: { unit: 'pebble-count-1', log: 'pebble 7 has no weight' } });
    expect((await go({ take: [ID(1), ID(9)] })).causes).toEqual([{ id: ID(1), state: 'waiting', cause: null, mend: null }]);
    expect(await answer(job!, ` ${'A pebble has no weight. '.repeat(9)}`, 'Weigh pebble 7.')).toBe(true);
    const [said] = (await go({ take: [ID(1)] })).causes;
    expect([said!.state, said!.cause!.length, said!.mend]).toEqual(['answered', 130, 'Weigh pebble 7.']);
  });

  it('saves nothing without a lease, a good run or both halves, and says when nobody will answer', async () => {
    await go({ ask: [one(2)] });
    const [job] = await jobs();
    expect([await answer(job!, 'a', 'b', { lease: '-1 second' }), await answer(job!, 'a', 'b', { status: 'failed' }), await answer(job!, 'a', ' ')]).toEqual([false, false, false]);
    await close(job!.id, 'failed');
    expect((await go({ take: [ID(2)] })).causes[0]!.state).toBe('lost');
  });

  it('reads one job at most twice a day', async () => {
    const same = (n: number) => one(n, { unit: 'pebble-count' });
    expect((await go({ ask: [same(6), same(7), same(8), one(9)] })).taken).toEqual([ID(6), ID(7), ID(9)]);
    await s()`UPDATE harness.job_causes SET asked_at = now() - interval '25 hours' WHERE id = ${ID(6)}`;
    expect((await go({ ask: [same(8)] })).taken).toEqual([ID(8)]);
  });

  it('stores no key, address, email or long quotation, neither of the log nor of the answer', async () => {
    const hidden = [
      'postgres://pebble:not-a-real-one@db.pebble.invalid:5432/stones', 'https://pebble.invalid/a?x=1', 'quarry@pebble.invalid', '10.20.30.40', 'fe80:0:0:1::7',
      'PEBBLE_API_KEY=abc123', 'password: "grey stone"', 'Bearer abc.def.ghi', 'sk-pebble0123456789', 'a1'.repeat(20), `${'1'.repeat(9)}:${'Ab-_'.repeat(9)}`, `${'a1'.repeat(12)}-${'b2'.repeat(10)}`, 'stones.rlwy.net:5432', `'${'grey stone '.repeat(9)}'`, `"${'flat stone '.repeat(9)}"`,
    ];
    const kept = "KeyError: 'weight' at 15:40:12, pebble 7 doesn't weigh anything in the quarry's book: quizball-country-careers-prod.service, quizball-pebble-lists-staging-nightly-2027-01-02.log";
    await go({ ask: [one(10, { log: `${kept}\n${hidden.join('\n')}`, about: 'Mails quarry@pebble.invalid', ended: 'at 10.20.30.40' })] });
    const [job] = await jobs();
    expect(job!.input).toMatchObject({ about: 'Mails ***', ended: 'at ***' });
    expect(job!.input.log).toBe([kept, ...hidden.map(() => '***')].join('\n'));
    expect(await answer(job!, 'quarry@pebble.invalid was refused by 10.20.30.40.', 'Set PEBBLE_TOKEN=abc123 again.')).toBe(true);
    expect((await go({ take: [ID(10)] })).causes[0]).toMatchObject({ cause: '*** was refused by ***.', mend: 'Set *** again.' });
  });

  it('reads no more than the day allows, and throws a log away after two weeks', async () => {
    await set('causes.per_day', 2);
    expect((await go({ ask: [one(3), one(4), one(5)] })).taken).toEqual([ID(3), ID(4)]);
    for (const j of await jobs()) await close(j.id);
    await s()`UPDATE harness.job_causes SET asked_at = now() - interval '15 days'`;
    await jobCauses.forgetOld();
    expect((await go({ take: [ID(3)] })).causes).toEqual([]);
    expect((await jobs()).map((j) => j.input)).toEqual([{ log: '' }, { log: '' }]);
  });
});
