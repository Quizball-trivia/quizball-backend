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

  it('lists what was set aside, refuses "Use it" while OFF, and puts one into the game once when ON', async () => {
    const id = await item('rejected', REFUSED);
    const other = await item('rejected', [{ field: 'answer', problem: 'wrong year' }]);
    const listed = await secondReaderRepo.setAside();
    expect(listed.rows.map((r) => r.id)).toEqual([id]);
    expect({ total: listed.total, capped: listed.capped }).toEqual({ total: 1, capped: false });
    const use = (itemId: string, version = 5) => harnessRepo.itemAction({ itemId, version, action: 'use', note: '', by: 'Tato' });
    // train-1e blocker 2: "Use it" is refused by the server while classic.second_reader.on is OFF (stale HQ screen cannot approve).
    await setSwitch(false);
    expect(await use(id)).toEqual({ ok: false, reason: 'second_reader_off' });
    expect((await db.sql`SELECT stage FROM harness.items WHERE id = ${id}`)[0]).toEqual({ stage: 'rejected' });

    await setSwitch(true);
    expect(await use(other)).toEqual({ ok: false, reason: 'moved' });
    expect(await use(id, 4)).toEqual({ ok: false, reason: 'moved' });
    expect(await use(id)).toEqual({ ok: true, stage: 'approved' });
    // The release sweep of the agents takes an approved question without one in the game.
    const [now] = await db.sql`SELECT stage, last_issues, question_id, released_at FROM harness.items WHERE id = ${id}`;
    expect(now).toMatchObject({ stage: 'approved', last_issues: [], question_id: null, released_at: null });
    expect(await use(id, 6)).toEqual({ ok: false, reason: 'moved' });
    expect(await secondReaderRepo.setAside()).toEqual({ rows: [], total: 0, capped: false });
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
  it('Point 3 + Point 1: claim_job carries authoritative second_reader flag atomically, and schema_ok passes', async () => {
    const [ok] = await db.sql<Array<{ ok: boolean }>>`SELECT harness.second_reader_schema_ok() AS ok`;
    expect(ok!.ok).toBe(true);
    await db.sql`UPDATE harness.settings SET paused = false WHERE id`;
    const id = await item('localized');
    const [j] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, priority, status)
      VALUES ('locale_check', 'locale-checker', ${id}, 5, 0, 'queued') RETURNING id`;
    try {
      await setSwitch(false);
      const offClaim = await db.sql<Array<{ id: string; second_reader: boolean }>>`SELECT id, second_reader FROM harness.claim_job('w-1', 600, ARRAY['pistas','ultimo','minuto'])`;
      expect(offClaim).toEqual([{ id: j!.id, second_reader: false }]);

      await db.sql`UPDATE harness.jobs SET status = 'queued', lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${j!.id}`;
      await setSwitch(true);
      const onClaim = await db.sql<Array<{ id: string; second_reader: boolean }>>`SELECT id, second_reader FROM harness.claim_job('w-1', 600, ARRAY['pistas','ultimo','minuto'])`;
      expect(onClaim).toEqual([{ id: j!.id, second_reader: true }]);
    } finally {
      await db.sql`UPDATE harness.settings SET paused = true WHERE id`;
    }
  });
  it('Point 4 + Point 7: unknown-writer never goes through plain Approve (even after send_back), and OFF Try Again selects failed by finished_at', async () => {
    await setSwitch(true);
    // Escalated with unknown-writer from a completed locale_check job -> plain Approve sends to fresh localize (verified), never approved!
    const unk = await item('escalated', [{ code: 'unknown-writer', path: 'localize', field: 'ka', problem: 'unknown writer' }]);
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, finished_at, result)
      VALUES ('locale_check', 'locale-checker', ${unk}, 4, 'done', now(), ${db.sql.json({ decision: 'pass', unknown_writer: true })})`;
    expect(await press(unk, 'approve')).toEqual({ ok: true, stage: 'verified' });
    expect(await next(unk)).toMatchObject({ kind: 'localize', item_version: 6, input: { attempt: 1 } });

    // Point 7: OFF Try Again ignores newer cancelled jobs and selects failed jobs ordered by finished_at DESC (exact base behaviour).
    await setSwitch(false);
    const offItem = await item('escalated', [{ code: 'job-failed', path: 'locale_check', message: 'err' }]);
    await db.sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, created_at, finished_at, input)
      VALUES ('locale_check', 'locale-checker', ${offItem}, 4, 'failed', now() - interval '2 hours', now() - interval '1 hour', ${db.sql.json({ attempt: 2, locales: ['ka'] })}),
             ('locale_check', 'locale-checker', ${offItem}, 4, 'cancelled', now() - interval '10 minutes', now() - interval '5 minutes', ${db.sql.json({ attempt: 3, locales: ['tr'] })})`;
    expect(await press(offItem, 'again')).toEqual({ ok: true, stage: 'localized' });
    expect((await next(offItem))!.input).toEqual({ attempt: 2, locales: ['ka'] });
  });
  it('Point 6 + Point 8 + BEFORE-ON 3: sweepTimeouts() settles >48h waiting items, rounds, and stored-day translations without dropping used rounds', async () => {
    const expired = new Date(Date.now() - 49 * 3_600_000).toISOString();
    const waitItem = await item('localized');
    await job(waitItem, { read: {}, waiting_since: expired });
    const [waitRound] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status)
      VALUES ('pistas', 'easy', 'Vexor Sweep', 'vexorsweep48', 'localized') RETURNING id`;
    const [roundJob] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, day_round_id, status, result)
      VALUES ('round_locale_check', 'locale-checker', ${waitRound!.id}, 'queued', ${db.sql.json({ waiting_since: expired })}) RETURNING id`;
    const [usedRound] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.day_rounds (game, difficulty, subject, subject_key, status, used_on)
      VALUES ('pistas', 'easy', 'Zorba Stored', 'zorbastored48', 'used', '2031-06-01') RETURNING id`;
    const [storedJob] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, day_round_id, status, input, result)
      VALUES ('round_locale_check', 'locale-checker', ${usedRound!.id}, 'queued', ${db.sql.json({ stored: true })}, ${db.sql.json({ waiting_since: expired })}) RETURNING id`;
    try {
      // Sweep does nothing while OFF.
      await setSwitch(false);
      expect(await secondReaderRepo.sweepTimeouts()).toEqual({ items: 0, rounds: 0, stored: 0 });

      // While ON, sweep sets aside the expired item, drops the expired round, and fails the stored-day job WITHOUT dropping the used round.
      await setSwitch(true);
      expect(await secondReaderRepo.sweepTimeouts()).toEqual({ items: 1, rounds: 1, stored: 1 });
      const [itemAfter] = await db.sql<Array<{ stage: string; last_issues: Array<{ code: string }> }>>`SELECT stage, last_issues FROM harness.items WHERE id = ${waitItem}`;
      expect(itemAfter).toMatchObject({ stage: 'rejected', last_issues: [{ code: 'second-reader-timeout' }] });
      const [roundAfter] = await db.sql<Array<{ status: string; note: string }>>`SELECT status, note FROM harness.day_rounds WHERE id = ${waitRound!.id}`;
      expect(roundAfter).toMatchObject({ status: 'dropped', note: expect.stringContaining('48 hours') });
      const [usedRoundAfter] = await db.sql<Array<{ status: string }>>`SELECT status FROM harness.day_rounds WHERE id = ${usedRound!.id}`;
      expect(usedRoundAfter).toEqual({ status: 'used' });
      const [storedJobAfter] = await db.sql<Array<{ status: string; error: string }>>`SELECT status, error FROM harness.jobs WHERE id = ${storedJob!.id}`;
      expect(storedJobAfter).toMatchObject({ status: 'failed', error: expect.stringContaining('48 hours') });
      expect(await secondReaderRepo.timedOut()).toBeGreaterThanOrEqual(3);
      // "Use it" refuses a timed-out unread item.
      expect(await harnessRepo.itemAction({ itemId: waitItem, version: 6, action: 'use', note: '', by: 'Tato' })).toEqual({ ok: false, reason: 'moved' });
    } finally {
      await db.sql`DELETE FROM harness.jobs WHERE id IN (${roundJob!.id}, ${storedJob!.id})`;
      await db.sql`DELETE FROM harness.day_rounds WHERE id IN (${waitRound!.id}, ${usedRound!.id})`;
    }
  });
  it('train-1d point 4: sweepTimeouts() settles at most 25 rows per round in short per-row transactions, leaving the rest for the next round', async () => {
    const expired = new Date(Date.now() - 49 * 3_600_000).toISOString();
    for (let k = 0; k < 27; k += 1) {
      const id = await item('localized');
      await job(id, { read: {}, waiting_since: expired });
    }
    await setSwitch(true);
    expect(await secondReaderRepo.sweepTimeouts()).toEqual({ items: 25, rounds: 0, stored: 0 });
    expect(await secondReaderRepo.sweepTimeouts()).toEqual({ items: 2, rounds: 0, stored: 0 });
    expect(await secondReaderRepo.sweepTimeouts()).toEqual({ items: 0, rounds: 0, stored: 0 });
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
  it('Point 6: enable() atomically refuses while a protected job is running and switches ON once none is running', async () => {
    const runningItem = await item('localized');
    await db.sql`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-claude-p6', 'claude', 'Moon P6', 'MOON_CLAUDE_P6') ON CONFLICT DO NOTHING`;
    await db.sql`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('fact-checker', 'Fact Checker', 'checking', 'codex', 'gpt-9', 'moon-reader') ON CONFLICT (slug) DO NOTHING`;
    await db.sql`UPDATE harness.agents SET status = 'active', provider = 'codex', alt_provider = 'claude', alt_model = 'claude-x', primary_account = 'moon-reader', fallback_accounts = ARRAY['moon-claude-p6'] WHERE slug IN ('locale-checker', 'fact-checker')`;
    const [ev] = await db.sql<Array<{ id: number }>>`INSERT INTO harness.events (type, message, data) VALUES ('worker', 'worker p6-new started', ${db.sql.json({ second_reader: true, accounts: ['moon-reader', 'moon-claude-p6'] })}) RETURNING id`;
    const [rj] = await db.sql<Array<{ id: string }>>`
      INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, lease_token, lease_owner, lease_until)
      VALUES ('locale_check', 'locale-checker', ${runningItem}, 5, 'running', '00000000-0000-4000-8000-000000000077', 'p6-new', now() + interval '5 minutes') RETURNING id`;
    try {
      await setSwitch(false);
      expect(await secondReaderRepo.enable()).toMatch(/still running/);
      expect(await secondReaderRepo.isOn()).toBe(false);
      await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now() WHERE id = ${rj!.id}`;
      expect(await secondReaderRepo.enable()).toBeNull();
      expect(await secondReaderRepo.isOn()).toBe(true);
    } finally {
      await setSwitch(false);
      await db.sql`DELETE FROM harness.jobs WHERE id = ${rj!.id}`;
      await db.sql`DELETE FROM harness.events WHERE id = ${ev!.id}`;
      await db.sql`DELETE FROM harness.agents WHERE slug = 'fact-checker' AND primary_account = 'moon-reader'`;
      await db.sql`UPDATE harness.agents SET alt_provider = NULL, alt_model = NULL, fallback_accounts = '{}' WHERE slug = 'locale-checker'`;
      await db.sql`DELETE FROM harness.accounts WHERE id = 'moon-claude-p6'`;
    }
  });
});
