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
const { secondReaderRepo } = await import('../../src/modules/harness/harness.second-reader.js');
const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');

describe.skipIf(!url)('the second reader, in the database', () => {
  const ids: string[] = [];
  const item = async (stage: string, issues: unknown[] = []) => {
    const [i] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.items (mode, contract_version, difficulty, payload, stage, version, last_issues)
      VALUES ('moon', 1, 'easy', ${db.sql.json({ prompt: { en: 'Q?', ka: 'Q ka?' } })}, ${stage}, 5, ${db.sql.json(issues as never)}) RETURNING id`;
    ids.push(i!.id);
    return i!.id;
  };
  const job = (id: string, result: unknown, over: { kind?: string; status?: string; version?: number } = {}) => db.sql`
    INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, result)
    VALUES (${over.kind ?? 'locale_check'}, 'locale-checker', ${id}, ${over.version ?? 5}, ${over.status ?? 'queued'}, ${db.sql.json(result as never)})`;
  const REFUSED = [{ code: 'second-reader', field: 'ka', problem: 'ka, refused by the second reader: another year' }];

  beforeAll(async () => {
    await db.sql`INSERT INTO harness.contracts (mode, version, body) VALUES ('moon', 1, '{}') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-reader', 'codex', 'Moon', 'MOON_READER') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('locale-checker', 'locale-checker', 'checking', 'codex', 'gpt-9-sol', 'moon-reader') ON CONFLICT DO NOTHING`;
  });
  afterEach(async () => {
    await db.sql`DELETE FROM harness.jobs WHERE item_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.events WHERE item_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.items WHERE id = ANY(${ids}::uuid[])`;
    ids.length = 0;
  });
  afterAll(async () => {
    await db.sql`DELETE FROM harness.agents WHERE primary_account = 'moon-reader'`;
    await db.sql`DELETE FROM harness.accounts WHERE id = 'moon-reader'`;
    await db.sql.end();
  });

  it('keeps with a failed job what was read and since when it waits', async () => {
    const id = await item('verified');
    const read = { read: { ka: '' }, waiting_since: '2026-12-01T00:00:00.000Z' };
    await job(id, read);
    const token = '00000000-0000-4000-8000-000000000001';
    const [j] = await db.sql<Array<{ id: string }>>`UPDATE harness.jobs SET status = 'running', lease_token = ${token}, lease_owner = 'w', lease_until = now() + interval '1 minute', attempts = 1, started_at = now() WHERE item_id = ${id} RETURNING id`;
    await db.sql`SELECT harness.finish_job(${j!.id}, ${token}, 'retry', ${db.sql.json(read)}, 'no answer', NULL)`;
    const [after] = await db.sql`SELECT status, result FROM harness.jobs WHERE id = ${j!.id}`;
    expect(after).toEqual({ status: 'queued', result: read });
  });
  it('counts only the questions and rounds that wait for the other maker, with the oldest', async () => {
    expect(await secondReaderRepo.waiting()).toEqual([]);
    await job(await item('localized'), { read: {}, waiting_since: '2026-12-25T10:00:00.000Z' });
    await job(await item('localized'), { read: { ka: '' }, waiting_since: '2026-12-24T10:00:00.000Z' });
    await job(await item('localized'), null);
    await job(await item('localized'), { waiting_since: '2026-12-01T10:00:00.000Z' }, { status: 'cancelled' });
    await job(await item('localized'), { waiting_since: '2026-12-01T10:00:00.000Z' }, { version: 4 });
    expect(await secondReaderRepo.waiting()).toEqual([{ category_id: null, n: 2, since: new Date('2026-12-24T10:00:00.000Z') }]);
    // A round of a daily game waits as well.
    const [round] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status) VALUES ('pistas', 'easy', 'Berko Tarn', 'berkotarnwaits', 'localized') RETURNING id`;
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, day_round_id, result) VALUES ('round_locale_check', 'locale-checker', ${round!.id}, ${db.sql.json({ waiting_since: '2026-12-23T10:00:00.000Z' })})`;
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, day_round_id, result) VALUES ('round_check', 'locale-checker', ${round!.id}, ${db.sql.json({ waiting_since: '2026-12-23T11:00:00.000Z' })})`;
    const waits = await secondReaderRepo.waiting();
    await db.sql`DELETE FROM harness.day_rounds WHERE id = ${round!.id}`;
    expect(waits).toEqual([{ category_id: null, n: 4, since: new Date('2026-12-23T10:00:00.000Z') }]);
  });

  it('lists what was set aside, and puts one into the game once when a person says so', async () => {
    const id = await item('rejected', REFUSED);
    const other = await item('rejected', [{ field: 'answer', problem: 'wrong year' }]);
    expect((await secondReaderRepo.setAside()).map((r) => [r.id, r.total])).toEqual([[id, 1]]);
    const use = (itemId: string, version = 5) => harnessRepo.itemAction({ itemId, version, action: 'use', note: '', by: 'Tato' });
    expect(await use(other)).toEqual({ ok: false, reason: 'moved' });
    expect(await use(id, 4)).toEqual({ ok: false, reason: 'moved' });
    expect(await use(id)).toEqual({ ok: true, stage: 'approved' });
    // The release sweep of the agents takes an approved question without one in the game.
    const [now] = await db.sql`SELECT stage, last_issues, question_id, released_at FROM harness.items WHERE id = ${id}`;
    expect(now).toMatchObject({ stage: 'approved', last_issues: [], question_id: null, released_at: null });
    expect(await use(id, 6)).toEqual({ ok: false, reason: 'moved' });
    expect(await secondReaderRepo.setAside()).toEqual([]);
    await db.sql`UPDATE harness.agents SET alt_provider = 'claude', alt_model = 'claude-x' WHERE slug = 'locale-checker'`;
    expect(await secondReaderRepo.bothMakers()).toBe(true);
    await db.sql`UPDATE harness.agents SET alt_provider = NULL, alt_model = NULL WHERE slug = 'locale-checker'`;
    expect(await secondReaderRepo.bothMakers()).toBe(false);
  });
});
