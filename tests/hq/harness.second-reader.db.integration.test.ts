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
const { dailyTypes } = await import('../../src/modules/harness/harness.daily-types.js');
const { writersOf } = await import('../../src/modules/harness/harness.daily-types.rules.js');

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
  const setSwitch = (on: boolean) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(on)} WHERE key = 'classic.second_reader.on'`;
  afterEach(async () => {
    await setSwitch(false);
    await db.sql`DELETE FROM harness.jobs WHERE item_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.events WHERE item_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM harness.verdicts WHERE item_id = ANY(${ids}::uuid[])`;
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
  });

  // The rewritten Georgian nobody has read: the check with the second reader's turn gave up.
  const gaveUp = async (kind: string, input: object, result: unknown = null) => {
    const id = await item('escalated', [{ code: 'job-failed', path: kind, message: 'no answer' }]);
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, finished_at, input, result)
      VALUES (${kind}, 'locale-checker', ${id}, 4, 'failed', now(), ${db.sql.json(input as never)}, ${db.sql.json(result as never)})`;
    return id;
  };
  const next = async (id: string) => (await db.sql`SELECT kind, item_version, input, result FROM harness.jobs WHERE item_id = ${id} AND status = 'queued'`)[0];
  const press = (itemId: string, action: 'approve' | 'again') => harnessRepo.itemAction({ itemId, version: 5, action, note: '', by: 'Tato' });

  it('B1: Approve keeps today\'s behaviour while OFF, and requeues open language checks only while ON', async () => {
    const input = { attempt: 2, locales: [], reread: ['ka'], wrote: { ka: 'claude-y' } };
    // OFF: Approve goes straight to approved without requeuing locale_check.
    await setSwitch(false);
    const offCheck = await gaveUp('locale_check', input);
    expect(await press(offCheck, 'approve')).toEqual({ ok: true, stage: 'approved' });
    expect(await next(offCheck)).toBeUndefined();

    // ON: Approve requeues open locale_check and localize jobs.
    await setSwitch(true);
    const check = await gaveUp('locale_check', input);
    expect(await press(check, 'approve')).toEqual({ ok: true, stage: 'localized' });
    expect(await next(check)).toMatchObject({ kind: 'locale_check', item_version: 6, input });
    // The translator gave up: the text in the question is the refused one.
    const again = { attempt: 2, locales: ['ka'], reread: ['ka'], issues: REFUSED };
    const words = await gaveUp('localize', again);
    expect(await press(words, 'approve')).toEqual({ ok: true, stage: 'verified' });
    expect(await next(words)).toMatchObject({ kind: 'localize', input: again });
    // Nothing is open about its languages: a person's word is enough, as before.
    const other = await item('escalated', [{ code: 'release-failed', path: 'release', message: 'x' }]);
    expect(await press(other, 'approve')).toEqual({ ok: true, stage: 'approved' });
  });
  it('a rewrite that breaks off does not close the reading: Approve still goes back to it while ON', async () => {
    await setSwitch(true);
    const input = { attempt: 2, locales: [], reread: ['ka'], wrote: { ka: 'claude-y' } };
    const stop = async (id: string) => {
      const [make] = await db.sql<Array<{ id: string }>>`UPDATE harness.jobs SET status = 'failed', finished_at = now() WHERE item_id = ${id} AND kind = 'make' AND status = 'queued' RETURNING id`;
      await db.sql`SELECT harness.job_gave_up(${make!.id}, 'no answer')`;
      return (await db.sql<[{ stage: string; version: number }]>`SELECT stage, version FROM harness.items WHERE id = ${id}`)[0];
    };
    const act = (itemId: string, version: number, action: 'approve' | 'send_back') => harnessRepo.itemAction({ itemId, version, action, note: 'another year', by: 'Tato' });
    const id = await gaveUp('locale_check', input);
    // Twice, so that the mark does not depend on the last step alone.
    for (const version of [5, 7]) {
      expect(await act(id, version, 'send_back')).toEqual({ ok: true, stage: 'draft' });
      expect(await stop(id)).toEqual({ stage: 'escalated', version: version + 2 });
    }
    expect(await act(id, 9, 'approve')).toEqual({ ok: true, stage: 'localized' });
    expect(await next(id)).toMatchObject({ kind: 'locale_check', item_version: 10, input });
    // Its languages were read to the end: a person's word is enough.
    const read = await gaveUp('locale_check', input);
    await db.sql`UPDATE harness.jobs SET status = 'done' WHERE item_id = ${read}`;
    await db.sql`UPDATE harness.items SET last_issues = ${db.sql.json([{ code: 'release-failed', path: 'release', message: 'x' }])} WHERE id = ${read}`;
    expect(await act(read, 5, 'send_back')).toEqual({ ok: true, stage: 'draft' });
    await stop(read);
    expect(await act(read, 7, 'approve')).toEqual({ ok: true, stage: 'approved' });
  });
  it('a check that is done again finds what was read while ON, and does not alter OFF behaviour', async () => {
    const result = { read: { ka: 'another year' }, waiting_since: '2026-12-01T00:00:00.000Z' };
    await setSwitch(false);
    const offId = await gaveUp('locale_check', { attempt: 1 }, result);
    await db.sql`UPDATE harness.jobs SET item_version = 4 WHERE item_id = ${offId}`;
    await db.sql`INSERT INTO harness.verdicts (item_id, item_version, agent_slug, kind, decision, sources) VALUES (${offId}, 4, 'locale-checker', 'locale', 'pass', '[{"wrote":"gpt-x"}]')`;
    expect(await press(offId, 'again')).toEqual({ ok: true, stage: 'localized' });
    expect((await next(offId))!.result).toBeNull();
    expect(await db.sql`SELECT decision FROM harness.verdicts WHERE item_id = ${offId} AND item_version = 6`).toEqual([]);

    await setSwitch(true);
    for (const [version, kept] of [[4, true], [3, false]] as const) {
      const id = await gaveUp('locale_check', { attempt: 1 }, result);
      await db.sql`UPDATE harness.jobs SET item_version = ${version} WHERE item_id = ${id}`;
      await db.sql`INSERT INTO harness.verdicts (item_id, item_version, agent_slug, kind, decision, sources) VALUES (${id}, ${version}, 'locale-checker', 'locale', 'pass', '[{"wrote":"gpt-x"}]')`;
      expect(await press(id, 'again')).toEqual({ ok: true, stage: 'localized' });
      expect((await next(id))!.result).toEqual(kept ? result : null);
      expect(await db.sql`SELECT decision, sources FROM harness.verdicts WHERE item_id = ${id} AND item_version = 6`).toEqual(kept ? [{ decision: 'pass', sources: [{ wrote: 'gpt-x' }] }] : []);
    }
  });
  it('B4: claim_job with ON refuses protected jobs to old workers without second_reader capability, and allows them when OFF', async () => {
    await db.sql`UPDATE harness.settings SET paused = false WHERE id`;
    const id = await item('localized');
    const [j] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, priority, status)
      VALUES ('locale_check', 'locale-checker', ${id}, 5, 0, 'queued') RETURNING id`;
    try {
      await setSwitch(true);
      // Old 3-arg worker cannot claim protected job while ON.
      expect(await db.sql`SELECT id FROM harness.claim_job('old-worker', 600, ARRAY['pistas','ultimo','minuto'])`).toEqual([]);
      // Empty capabilities cannot claim it either.
      expect(await db.sql`SELECT id FROM harness.claim_job('old-worker-2', 600, ARRAY['pistas','ultimo','minuto'], ARRAY[]::text[])`).toEqual([]);
      // New worker with 'second_reader' claims it.
      const claimed = await db.sql<Array<{ id: string }>>`SELECT id FROM harness.claim_job('new-worker', 600, ARRAY['pistas','ultimo','minuto'], ARRAY['second_reader'])`;
      expect(claimed.map((r) => r.id)).toEqual([j!.id]);

      // Reset to queued and turn OFF: old 3-arg worker claims it normally.
      await db.sql`UPDATE harness.jobs SET status = 'queued', lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${j!.id}`;
      await setSwitch(false);
      const claimedOff = await db.sql<Array<{ id: string }>>`SELECT id FROM harness.claim_job('old-worker', 600, ARRAY['pistas','ultimo','minuto'])`;
      expect(claimedOff.map((r) => r.id)).toEqual([j!.id]);
    } finally {
      await db.sql`UPDATE harness.settings SET paused = true WHERE id`;
    }
  });
  it('B3 + B5: Daily Challenges 36h timeout sets draft aside when ON (no anyone), and timedOut counts items, rounds, and drafts', async () => {
    expect(writersOf({ anyone: true, fixed: { by: 'claude-x', texts: [['c1', 'ka']] } }, true)).toEqual([]);
    expect(writersOf({ anyone: true, fixed: { by: 'claude-x', texts: [['c1', 'ka']] } }, false)).toEqual(['claude-x']);

    // Create a stuck types_read job (> 36h) + type_draft.
    const [cat] = await db.sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active) VALUES ('moon-cat-b3', ${db.sql.json({ en: 'Moon Cat B3' })}, true) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`;
    const [q] = await db.sql<Array<{ id: string }>>`
      INSERT INTO questions (category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
      VALUES (${cat!.id}, 'true_false', 'easy', 'draft', 'public', true, ${db.sql.json({ en: 'Club Kavo won?' })}) RETURNING id`;
    const [j] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, status, error, input, created_at)
      VALUES ('types_read', 'locale-checker', 'queued', 'waiting for an account: busy', ${db.sql.json({ items: [], wrote: ['claude-x'] })}, now() - interval '37 hours') RETURNING id`;
    const [draft] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said, job_id)
      VALUES (${q!.id}, 'true_false', 'read', 'w', ${db.sql.json({ prompt: { en: 'Q' }, payload: {}, explanation: null, category_id: cat!.id, difficulty: 'easy' })}, NULL, ${db.sql.json({ fixed: { by: 'claude-x', texts: [['p', 'ka']] } })}, ${j!.id}) RETURNING id`;
    // Also a timed-out Classic item and timed-out round.
    const toItem = await item('rejected', [{ code: 'second-reader-timeout', field: 'ka', problem: 'ka: waited 48 hours' }]);
    const [toRound] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status, note)
      VALUES ('pistas', 'easy', 'Vexor B5', 'vexorb5timeout', 'dropped', 'dropped: waited 48 hours for a second reader of the other AI maker') RETURNING id`;
    try {
      await setSwitch(true);
      await dailyTypes.give();
      const [afterDraft] = await db.sql<Array<{ state: string; said: Record<string, unknown>; job_id: string | null }>>`SELECT state, said, job_id FROM harness.type_drafts WHERE id = ${draft!.id}`;
      expect(afterDraft).toMatchObject({ state: 'dropped', job_id: null, said: expect.objectContaining({ second_reader_timeout: true }) });
      expect(afterDraft!.said.anyone).toBeUndefined();
      // timedOut() counts item + round + type_draft = 3.
      expect(await secondReaderRepo.timedOut()).toBeGreaterThanOrEqual(3);
      // "Use it" refuses a timed-out unread item.
      expect(await harnessRepo.itemAction({ itemId: toItem, version: 5, action: 'use', note: '', by: 'Tato' })).toEqual({ ok: false, reason: 'moved' });
    } finally {
      await db.sql`DELETE FROM harness.type_drafts WHERE id = ${draft!.id}`;
      await db.sql`DELETE FROM harness.jobs WHERE id = ${j!.id}`;
      await db.sql`DELETE FROM harness.day_rounds WHERE id = ${toRound!.id}`;
      await db.sql`DELETE FROM questions WHERE id = ${q!.id}`;
      await db.sql`DELETE FROM categories WHERE id = ${cat!.id}`;
    }
  });
  it('B7 + LATER: round_step_done stores localized_by atomically, and round_send_back is atomic and lease-checked', async () => {
    const [round] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status)
      VALUES ('pistas', 'easy', 'Arlan B7', 'arlanb7', 'checked') RETURNING id`;
    const tok1 = '00000000-0000-4000-8000-000000000011';
    const tok2 = '00000000-0000-4000-8000-000000000022';
    const badTok = '00000000-0000-4000-8000-000000000099';
    try {
      const [locJob] = await db.sql<Array<{ id: string }>>`
        INSERT INTO harness.jobs (kind, agent_slug, day_round_id, status, lease_token, lease_owner, lease_until)
        VALUES ('round_localize', 'locale-checker', ${round!.id}, 'running', ${tok1}, 'w', now() + interval '5 minutes') RETURNING id`;
      const writer = { model: 'claude-y', provider: 'claude' };
      const [done] = await db.sql<Array<{ ok: boolean }>>`
        SELECT harness.round_step_done(${locJob!.id}, ${tok1}, ${db.sql.json({ display: { en: 'Arlan' } })}, '', false, 'locale-checker', ${db.sql.json(writer)}) AS ok`;
      expect(done!.ok).toBe(true);
      const [afterLoc] = await db.sql<Array<{ status: string; localized_by: unknown }>>`SELECT status, localized_by FROM harness.day_rounds WHERE id = ${round!.id}`;
      expect(afterLoc).toEqual({ status: 'localized', localized_by: writer });
      await db.sql`UPDATE harness.jobs SET status = 'done' WHERE id = ${locJob!.id}`;

      const [chkJob] = await db.sql<Array<{ id: string }>>`
        UPDATE harness.jobs SET status = 'running', lease_token = ${tok2}, lease_owner = 'w', lease_until = now() + interval '5 minutes'
         WHERE day_round_id = ${round!.id} AND kind = 'round_locale_check' RETURNING id`;
      // Wrong lease token returns 'stale' and leaves round at localized.
      const [staleRes] = await db.sql<Array<{ res: string }>>`
        SELECT harness.round_send_back(${chkJob!.id}, ${badTok}, ${db.sql.json({ display: { en: 'Arlan' } })}, ${db.sql.json({ again: ['de'] })}, now()) AS res`;
      expect(staleRes!.res).toBe('stale');

      // Correct token atomically inserts round_localize and moves round back to checked.
      const [okRes] = await db.sql<Array<{ res: string }>>`
        SELECT harness.round_send_back(${chkJob!.id}, ${tok2}, ${db.sql.json({ display: { en: 'Arlan 2' } })}, ${db.sql.json({ again: ['de'] })}, now()) AS res`;
      expect(okRes!.res).toBe('ok');
      const [afterBack] = await db.sql<Array<{ status: string; localized: unknown }>>`SELECT status, localized FROM harness.day_rounds WHERE id = ${round!.id}`;
      expect(afterBack).toEqual({ status: 'checked', localized: { display: { en: 'Arlan 2' } } });

      // Calling again when an open round_localize already exists returns 'busy' (after simulating localized state).
      await db.sql`UPDATE harness.day_rounds SET status = 'localized' WHERE id = ${round!.id}`;
      const [busyRes] = await db.sql<Array<{ res: string }>>`
        SELECT harness.round_send_back(${chkJob!.id}, ${tok2}, ${db.sql.json({ display: { en: 'Arlan 3' } })}, ${db.sql.json({ again: ['de'] })}, now()) AS res`;
      expect(busyRes!.res).toBe('busy');
    } finally {
      await db.sql`DELETE FROM harness.jobs WHERE day_round_id = ${round!.id}`;
      await db.sql`DELETE FROM harness.day_rounds WHERE id = ${round!.id}`;
    }
  });
  it('is turned on only when both checkers have a model and an account of both makers, and no old worker runs', async () => {
    const why = () => secondReaderRepo.notReady();
    const set = async (slug: string, alt: string | null, accounts: string[]) => { await db.sql`UPDATE harness.agents SET provider = 'codex', alt_provider = ${alt ? 'claude' : null}, alt_model = ${alt}, primary_account = 'moon-reader', fallback_accounts = ${accounts} WHERE slug = ${slug}`; };
    const worker = (name: string, data: object, minutes = 0) => db.sql`INSERT INTO harness.events (type, message, data, created_at) VALUES ('worker', ${`worker ${name} started`}, ${db.sql.json(data as never)}, now() - make_interval(mins => ${minutes}))`;
    await db.sql.begin(async (t) => {
      const real = db.sql;
      db.sql = t as never;
      try {
        await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-claude', 'claude', 'Moon', 'MOON_CLAUDE')`;
        await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('fact-checker', 'Fact Checker', 'checking', 'codex', 'gpt-9', 'moon-reader') ON CONFLICT (slug) DO NOTHING`;
        const knows = { second_reader: true, accounts: ['moon-reader', 'moon-claude'] };
        await worker('new-1', knows);
        await set('locale-checker', 'claude-x', ['moon-claude']);
        await set('fact-checker', null, ['moon-claude']);
        expect(await why()).toMatch(/Fact Checker has no model of Claude/);
        await set('fact-checker', 'claude-x', []);
        expect(await why()).toMatch(/Fact Checker has no account of Claude/);
        await set('fact-checker', 'claude-x', ['moon-claude']);
        expect(await why()).toBeNull();
        // At its limit it only waits; with its login lost or switched off it is none.
        await db.sql`UPDATE harness.accounts SET state = 'limit', blocked_until = now() + interval '2 hours' WHERE id = 'moon-claude'`;
        expect(await why()).toBeNull();
        for (const bad of [{ state: 'auth' }, { state: 'ok', status: 'disabled' }]) {
          await db.sql`UPDATE harness.accounts SET ${db.sql(bad as never)} WHERE id = 'moon-claude'`;
          expect(await why()).toMatch(/no account of Claude/);
        }
        await db.sql`UPDATE harness.accounts SET status = 'active' WHERE id = 'moon-claude'`;
        // An older worker that still does something; then the newest one is an older one.
        await worker('old-1', {}, 60);
        expect(await why()).toBeNull();
        await db.sql`INSERT INTO harness.runs (agent_slug, provider, model, prompt_version, worker) VALUES ('locale-checker', 'codex', 'gpt-9', 'v', 'old-1')`;
        expect(await why()).toMatch(/older worker/);
        await db.sql`UPDATE harness.runs SET started_at = now() - interval '21 minutes' WHERE worker = 'old-1'`;
        expect(await why()).toBeNull();
        // One whose start is not written down, or lies long back, is an old one as well: nothing says that it knows.
        for (const silent of ['lost-1', 'long-1']) {
          await worker('long-1', {}, 40 * 24 * 60);
          await db.sql`INSERT INTO harness.runs (agent_slug, provider, model, prompt_version, worker) VALUES ('locale-checker', 'codex', 'gpt-9', 'v', ${silent})`;
          expect(await why()).toMatch(/older worker/);
          await db.sql`DELETE FROM harness.runs WHERE worker = ${silent}`;
        }
        // A new one that has been running for long still counts as new.
        await worker('new-0', knows, 40 * 24 * 60);
        await db.sql`INSERT INTO harness.runs (agent_slug, provider, model, prompt_version, worker) VALUES ('locale-checker', 'codex', 'gpt-9', 'v', 'new-0')`;
        expect(await why()).toBeNull();
        // Active here, but the worker has no login for it.
        await db.sql`UPDATE harness.events SET data = ${db.sql.json({ second_reader: true, accounts: ['moon-reader'] })} WHERE message = 'worker new-0 started'`;
        expect(await why()).toMatch(/new-0 has no login for an account of Claude/);
        await db.sql`DELETE FROM harness.runs WHERE worker = 'new-0'`;
        expect(await why()).toBeNull();
        await db.sql`UPDATE harness.events SET data = ${db.sql.json({ second_reader: true })} WHERE message = 'worker new-1 started'`;
        expect(await why()).toMatch(/new-1 has no login/);
        await db.sql`INSERT INTO harness.events (type, message, created_at) VALUES ('worker', 'worker old-2 started', now() + interval '1 second')`;
        expect(await why()).toMatch(/older worker/);
      } finally { db.sql = real; }
      throw new Error('undo');
    }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
  });
});
