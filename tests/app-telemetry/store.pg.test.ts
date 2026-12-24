import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({
  get sql() { return db.sql; },
  withStatementTimeout: (fn: (tx: unknown) => Promise<unknown>) => db.sql.begin(fn as never),
}));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => null }));
const { storeBatches } = await import('../../src/modules/app-telemetry/app-telemetry.store.js');
const { checkDiskUse, oldestKept, sweepAppTelemetry } = await import('../../src/modules/app-telemetry/app-telemetry.sweeper.js');
const { appHealthService } = await import('../../src/modules/app-telemetry/app-health.service.js');
const { buildBatch } = await import('../../src/modules/app-telemetry/app-telemetry.rows.js');
const { telemetrySchema } = await import('../../src/modules/app-telemetry/app-telemetry.schemas.js');
const { groupsQuerySchema, overviewQuerySchema, sessionsQuerySchema, versionsQuerySchema } = await import('../../src/modules/app-telemetry/app-health.schemas.js');
import { batch, phone, problem } from './fixtures.js';

// Real Postgres, opt-in like the other suites here: ANALYTICS_BOARD_TEST_DB_URL = a superuser URL of a THROWAWAY server.
const ADMIN_URL = process.env.ANALYTICS_BOARD_TEST_DB_URL;
const DB_NAME = 'app_telemetry_test';
const ADMIN = randomUUID();

const rows = (input: unknown, subject: string | null = null) => buildBatch(telemetrySchema.parse(input), { receivedAt: Date.now(), login: subject ? { provider: 'supabase', subject } : null, country: 'GE', bytes: 1 });
const send = (...inputs: unknown[]) => storeBatches(inputs.map((i) => rows(i)));
const overview = (q: object = {}) => appHealthService.overview(overviewQuerySchema.parse(q));
const groups = (q: object = {}) => appHealthService.groups(groupsQuerySchema.parse(q));
const install = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe.skipIf(!ADMIN_URL)('app telemetry (real Postgres)', () => {
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
    for (const role of ['anon', 'authenticated']) {
      await admin.unsafe(`DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
    }
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB_NAME}`;
    sql = postgres(url.toString(), { max: 4, onnotice: () => {} });
    db.sql = sql;
    await sql.unsafe('CREATE SCHEMA analytics; CREATE TABLE users (id uuid PRIMARY KEY, nickname text, is_deleted boolean NOT NULL DEFAULT false); CREATE TABLE user_identities (provider text, subject text, user_id uuid, UNIQUE (provider, subject))');
    for (const file of ['20261224200000_app_telemetry', '20261224200020_app_telemetry_account_deleted', '20261224200030_app_telemetry_account_deleted_lock']) {
      const migration = await readFile(new URL(`../../supabase/migrations/${file}.sql`, import.meta.url), 'utf8');
      await sql.begin((tx) => tx.unsafe(migration));
    }
  }, 60_000);

  beforeEach(async () => {
    await sql.unsafe('TRUNCATE analytics.app_sessions, analytics.app_steps, analytics.app_problems, analytics.app_problem_groups, analytics.app_counts, users, user_identities');
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.end();
  }, 60_000);

  const everything = async () => ({
    sessions: await sql`SELECT * FROM analytics.app_sessions ORDER BY id`,
    steps: await sql`SELECT * FROM analytics.app_steps ORDER BY session_id, seq`,
    problems: await sql`SELECT * FROM analytics.app_problems ORDER BY id`,
    groups: await sql`SELECT * FROM analytics.app_problem_groups ORDER BY fingerprint`,
    counts: await sql`SELECT * FROM analytics.app_counts ORDER BY bucket, kind, at, screen, name`,
  });

  /** Rolled back and given back whatever happens, or every later test would wait for it. */
  const withOpenTransaction = async (work: (tx: Awaited<ReturnType<typeof sql.reserve>>) => Promise<void>) => {
    const tx = await sql.reserve();
    try {
      await tx`BEGIN`;
      await work(tx);
    } finally {
      await tx`ROLLBACK`.catch(() => {});
      tx.release();
    }
  };

  const account = async (nickname: string) => {
    const id = randomUUID();
    await sql`INSERT INTO users (id, nickname) VALUES (${id}, ${nickname})`;
    await sql`INSERT INTO user_identities VALUES ('supabase', ${nickname}, ${id})`;
    return id;
  };

  it('the same batch again changes nothing: later, in the same write, or from two servers at once', async () => {
    const session = phone();
    const first = batch({ session, problems: [problem(session.id, { fatal: true })] });
    await send(first, first);
    const stored = await everything();
    expect(stored.sessions[0]).toMatchObject({ screens: 1, taps: 1, problems: 1, crashed: true });
    expect(stored.counts.find((c) => c.bucket === 'd' && c.kind === 't')).toMatchObject({ screen: '/play', name: 'Play', n: 1 });
    await send(first);
    expect(await everything()).toEqual(stored);

    const next = { ...first, seq: 1, problems: [] };
    await Promise.all([send(next), send(next), send(next)]);
    expect((await everything()).sessions[0]).toMatchObject({ taps: 2, problems: 1 });
  });

  it('a problem sent again in another batch is counted once', async () => {
    const session = phone();
    const p = problem(session.id);
    await send(batch({ session, problems: [p] }));
    await send(batch({ session, seq: 1, problems: [p] }));
    expect((await everything()).sessions[0]).toMatchObject({ screens: 2, problems: 1, crashed: false });
  });

  it('batches in any order give one session, and taps fall on the screen left open by the batch before', async () => {
    const session = phone();
    await send(batch({ session, seq: 0, steps: [[10, 's', '/store']] }));
    await send(batch({ session: { ...session, locale: 'ka' }, seq: 2, steps: [[30_000, 't', 'Close']] }), batch({ session, seq: 1, steps: [[20_000, 't', 'Buy']] }));
    const { sessions, counts } = await everything();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ taps: 2, locale: 'ka', last_seq: 2 });
    expect(sessions[0]!.last_at - sessions[0]!.started_at).toBe(30_000);
    expect(counts.filter((c) => c.bucket === 'd' && c.kind === 't').map((c) => c.screen)).toEqual(['/store', '/store']);
  });

  it('a crash told by the next session belongs to the one it happened in, known before or after', async () => {
    const crashed = phone();
    const now = phone();
    const p = problem(crashed.id, { kind: 'native_crash', fatal: true, version: { appVersion: '1.0.9', build: '40', update: null } });
    await send(batch({ session: now, problems: [p] }));
    const find = async (id: string) => (await sql`SELECT * FROM analytics.app_sessions WHERE id = ${id}`)[0];
    expect(await find(crashed.id)).toMatchObject({ crashed: true, problems: 1, last_seq: -1, app_version: '1.0.9', screens: 0 });
    expect(await find(now.id)).toMatchObject({ crashed: false, problems: 0 });
    await send(batch({ session: crashed }));
    expect(await find(crashed.id)).toMatchObject({ crashed: true, problems: 1, last_seq: 0, app_version: '1.1.0', screens: 1 });
  });

  it('a session ends at the last moment known of it, whichever report came first', async () => {
    const started = Date.now() - 20 * 60_000;
    for (const crashFirst of [true, false]) {
      const session = phone({ started });
      const own = batch({ session, steps: [[120_000, 's', '/play']] });
      const crash = batch({ problems: [problem(session.id, { kind: 'native_crash', fatal: true, at: started + 600_000 })] });
      for (const input of crashFirst ? [crash, own] : [own, crash]) await send(input);
      const [row] = await sql`SELECT extract(epoch FROM last_at - started_at)::int AS seconds FROM analytics.app_sessions WHERE id = ${session.id}`;
      expect(row!.seconds).toBe(600);
    }
  });

  it('nothing another phone sends changes a session', async () => {
    const session = phone({ install: install(1), model: 'Moonphone 3' });
    await send(batch({ session }));
    const before = await everything();
    const other = { ...session, install: install(2), model: 'Otherphone' };
    await send(batch({ session: other, seq: 1, problems: [problem(session.id, { fatal: true })] }));
    await send(batch({ session: phone({ install: install(2) }), steps: [], problems: [problem(session.id, { fatal: true })] }));
    const after = await everything();
    expect(after.sessions.find((s) => s.id === session.id)).toEqual(before.sessions[0]);
    expect(after.steps.filter((s) => s.session_id === session.id)).toHaveLength(1);
    expect(after.problems.map((p) => [p.session_id, p.user_id, p.install])).toEqual([[null, null, install(2)], [null, null, install(2)]]);
  });

  it('two phones that name a new session at the same moment: only one gets in, with everything it sent', async () => {
    const ids = Array.from({ length: 15 }, () => randomUUID());
    await Promise.all(ids.flatMap((id) => [1, 2, 3].map((n) => {
      const session = phone({ id, install: install(n) });
      return send(batch({ session, seq: n, steps: [[1, 't', `Phone ${n}`]], problems: [problem(id, { message: `phone ${n}` })] }));
    })));
    const { sessions, steps, problems } = await everything();
    expect(sessions).toHaveLength(15);
    for (const s of sessions) {
      const n = Number(s.install.slice(-1));
      expect(steps.filter((x) => x.session_id === s.id).map((x) => x.steps)).toEqual([[[1, 't', `Phone ${n}`]]]);
      expect(problems.filter((x) => x.session_id === s.id).map((x) => x.install)).toEqual([s.install]);
      expect(s).toMatchObject({ taps: 1, problems: 1, last_seq: n });
    }
    expect(problems).toHaveLength(45);
  });

  it('a session and its problems have the same player, in whatever order two accounts arrive', async () => {
    const first = await account('Zorblax');
    await account('Quixel');
    const session = phone();
    const own = (seq: number) => batch({ session, seq, problems: [problem(session.id)] });
    await storeBatches([rows(own(2), 'Zorblax'), rows(own(1), 'Quixel')]);
    const { sessions, problems } = await everything();
    expect([sessions[0]!.user_id, ...problems.map((p) => p.user_id)]).toEqual([first, first, first]);
  });

  it('a test run that tells the crash of a player does not make a test of it', async () => {
    const played = phone();
    const crash = () => problem(played.id, { kind: 'native_crash', fatal: true });
    await send(batch({ session: played }));
    await send(batch({ session: phone({ test: true }), problems: [crash()] }));
    expect(await overview()).toMatchObject({ sessions: 1, sessionsWithCrash: 1 });
    expect((await groups()).groups[0]).toMatchObject({ count: 1 });
    // Also when the player's session is heard of only afterwards, or in the same write.
    for (const together of [false, true]) {
      await sql.unsafe('TRUNCATE analytics.app_sessions, analytics.app_steps, analytics.app_problems, analytics.app_problem_groups');
      const inputs = [batch({ session: phone({ test: true }), problems: [crash()] }), batch({ session: played })];
      if (together) await send(...inputs);
      else for (const input of inputs) await send(input);
      expect((await everything()).sessions.find((s) => s.id === played.id)).toMatchObject({ test: false, crashed: true });
    }
  });

  it('a problem already stored leaves no empty session behind', async () => {
    const p = problem(randomUUID());
    await send(batch({ problems: [p] }));
    await send(batch({ problems: [{ ...p, session: randomUUID() }] }));
    expect((await everything()).sessions).toHaveLength(3);
  });

  it('a crash belongs to who played, not to who is signed in when it is told', async () => {
    const first = await account('Zorblax');
    const second = await account('Quixel');
    const crashed = phone({ model: 'Moonphone 3', graphics: '3d' });
    const now = phone({ model: 'Moonphone 3 after an update', graphics: '2d' });
    const guest = randomUUID();
    await storeBatches([rows(batch({ session: crashed }), 'Zorblax')]);
    await storeBatches([rows(batch({
      session: now, problems: [problem(crashed.id, { fatal: true }), problem(guest, { fatal: true, message: 'nobody' }), problem(now.id, { message: 'own' })],
    }), 'Quixel')]);
    const { problems, sessions } = await everything();
    const of = (message: string) => problems.find((p) => p.message === message)!;
    expect(of('zorb is not a function')).toMatchObject({ user_id: first, model: 'Moonphone 3', graphics: '3d', session_id: crashed.id });
    expect(of('nobody')).toMatchObject({ user_id: null, session_id: guest });
    expect(of('own')).toMatchObject({ user_id: second });
    expect(sessions.map((s) => [s.id, s.user_id]).sort()).toEqual([[crashed.id, first], [guest, null], [now.id, second]].sort());

    // What was still waiting of the first session, sent by the second player.
    await storeBatches([rows(batch({ session: crashed, seq: 1, problems: [problem(crashed.id, { message: 'late' })] }), 'Quixel')]);
    const later = await everything();
    expect(later.problems.find((p) => p.message === 'late')).toMatchObject({ user_id: first });
    expect(later.sessions.find((s) => s.id === crashed.id)).toMatchObject({ user_id: first, taps: 2 });
  });

  it('looks accounts up and makes none', async () => {
    await storeBatches([rows(batch(), 'nobody-we-know')]);
    expect((await everything()).sessions[0]).toMatchObject({ user_id: null });
    expect(await sql`SELECT 1 FROM users`).toHaveLength(0);
  });

  it('a problem of a run the app cannot name belongs to nobody and says nothing about versions', async () => {
    await account('Zorblax');
    const session = phone({ install: install(1), test: true });
    const unmatched = (test: boolean) => batch({ session: phone({ install: install(2), test }), problems: [problem(session.id, {
      kind: 'exit', fatal: true, at: Date.now(), version: { appVersion: 'older', build: '', update: null }, info: { unmatched: true, reason: 'signaled' } })] });
    await send(unmatched(true));
    const { fingerprint } = (await appHealthService.groups(groupsQuerySchema.parse({ includeTest: 'true' }))).groups[0]!;
    await appHealthService.setGroupState(fingerprint, 'fixed', ADMIN);
    await storeBatches([rows(unmatched(false), 'Zorblax')]);
    const { problems, sessions, groups: held } = await everything();
    expect(problems.map((p) => [p.session_id, p.user_id, p.app_version, p.build])).toEqual([[null, null, 'older', null], [null, null, 'older', null]]);
    expect(sessions.map((s) => [s.problems, s.crashed])).toEqual([[0, false], [0, false]]);
    expect(held.map((g) => g.state)).toEqual(['fixed']);
  });

  it('a guess of the system about the version does not hide that a fixed problem is back', async () => {
    const hit = (version: string, info = {}) => {
      const session = phone({ install: randomUUID() });
      return batch({ session, problems: [problem(session.id, { at: Date.now(), info, version: { appVersion: version, build: '1', update: null } })] });
    };
    await send(hit('1.1.0'), hit('1.3.0', { unmatched: true }));
    const { fingerprint } = (await groups()).groups[0]!;
    await appHealthService.setGroupState(fingerprint, 'fixed', ADMIN);
    await send(hit('1.2.0'));
    expect((await appHealthService.group(fingerprint, false)).state).toBe('came_back');
  });

  it('tells the total also on a page past the end', async () => {
    const session = phone();
    await send(batch({ session, problems: [problem(session.id)] }));
    expect(await groups({ offset: 50 })).toEqual({ total: 1, groups: [] });
  });

  it('lists the versions in use for the filter', async () => {
    await send(batch({ session: phone({ appVersion: '1.2.0' }) }), batch(), batch(), batch({ session: phone({ appVersion: '9.9.9', test: true }) }));
    expect(await appHealthService.versions(versionsQuerySchema.parse({}))).toEqual({ versions: ['1.1.0', '1.2.0'] });
  });

  it('gives up a write that takes too long as a whole, and lets go of its connection', async () => {
    const session = phone();
    await send(batch({ session }));
    await withOpenTransaction(async (blocker) => {
      await blocker`UPDATE analytics.app_sessions SET taps = 9 WHERE id = ${session.id}`;
      const started = Date.now();
      await expect(send(batch({ session, seq: 1 }))).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_500);
    });
    expect((await everything()).steps).toHaveLength(1);
  }, 15_000);

  it('adds up the overview, without test sessions unless asked', async () => {
    const one = phone({ install: install(1) });
    await send(
      batch({ session: one, steps: [[1, 's', '/store'], [2, 't', 'Buy'], [3, 'd', '(nothing)'], [4, 'r', '(nothing)'], [5, 'n', 'GET /x', '500']], problems: [problem(one.id, { fatal: true, screen: '/store' })] }),
      batch({ session: phone({ install: install(1) }) }), batch({ session: phone({ install: install(2), platform: 'ios', appVersion: '1.2.0' }) }),
      batch({ session: phone({ install: install(3), test: true }) }),
    );
    for (const range of ['24h', '7d', '30d']) {
      const o = await overview({ range });
      expect(o).toMatchObject({ sessions: 3, players: 2, sessionsWithCrash: 1, playersWithCrash: 1, crashFreeSessions: 66.6, crashFreePlayers: 50 });
      expect(o.worstScreens).toEqual([{ screen: '/store', opens: 1, problems: 1, deadTaps: 1, angryTaps: 1, badRequests: 1 }]);
      expect(o.topScreens).toEqual([{ screen: '/play', opens: 2 }, { screen: '/store', opens: 1 }]);
      expect(o.topButtons).toEqual([{ screen: '/play', button: 'Play', taps: 2 }, { screen: '/store', button: 'Buy', taps: 1 }]);
      expect(o.days.reduce((n, d) => n + (d.problems.js_error ?? 0), 0)).toBe(1);
    }
    expect(await overview({ includeTest: 'true' })).toMatchObject({ sessions: 4, players: 3 });
    expect(await overview({ platform: 'ios' })).toMatchObject({ sessions: 1, crashFreeSessions: 100, topScreens: [{ screen: '/play', opens: 1 }] });
    const filtered = await overview({ version: '1.2.0' });
    expect(filtered.sessions).toBe(1);
    expect(filtered.versions.map((v) => v.version).sort()).toEqual(['1.1.0', '1.2.0']);
  });

  it('groups problems by players hit, and a fixed one comes back only in something newer', async () => {
    const hit = (n: number, version = '1.1.0', message = 'zorb is not a function') => {
      const session = phone({ install: install(n), appVersion: version });
      return batch({ session, problems: [problem(session.id, { message, at: Date.now(), version: { appVersion: version, build: '42', update: null } })] });
    };
    await send(hit(1), hit(2), hit(3, '1.1.0', 'moon is full'), hit(3, '1.1.0', 'moon is full'), hit(3, '1.1.0', 'moon is full'));
    const list = await groups();
    expect(list.groups.map((g) => [g.message, g.state, g.count, g.players])).toEqual([['zorb is not a function', 'new', 2, 2], ['moon is full', 'new', 3, 1]]);
    expect(list.groups[0]).toMatchObject({ platforms: [{ name: 'android', count: 2 }], versions: [{ name: '1.1.0', count: 2 }], phones: [{ name: 'Moonphone 3', count: 2 }], screens: [{ name: '/zorb', count: 2 }] });
    const { fingerprint } = list.groups[0]!;
    const state = async () => (await appHealthService.group(fingerprint, false)).state;

    await appHealthService.setGroupState(fingerprint, 'fixed', ADMIN);
    expect(await state()).toBe('fixed');
    expect((await groups()).total).toBe(1);
    await send(hit(4));
    expect(await state()).toBe('fixed');
    await send(hit(5, '1.2.0'));
    expect(await state()).toBe('came_back');
    expect((await groups({ state: 'came_back' })).total).toBe(1);

    await appHealthService.setGroupState(fingerprint, 'ignored', ADMIN);
    await send(hit(6, '1.3.0'));
    expect(await state()).toBe('ignored');
    await appHealthService.setGroupState(fingerprint, 'open', ADMIN);
    expect(await state()).toBe('new');
    await sql`UPDATE analytics.app_problem_groups SET first_seen = now() - interval '3 days'`;
    expect(await state()).toBe('open');

    const detail = await appHealthService.group(fingerprint, false);
    expect(detail.occurrences[0]).toMatchObject({ trail: [[900, 't', 'Spin']], info: { round: 3 }, model: 'Moonphone 3' });
    await expect(appHealthService.setGroupState('f'.repeat(20), 'fixed', ADMIN)).rejects.toMatchObject({ statusCode: 404 });
    await expect(appHealthService.group('f'.repeat(20), false)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a build only test phones have does not hide that a problem is back', async () => {
    const hit = (version: string, test = false) => {
      const session = phone({ install: randomUUID(), appVersion: version, test });
      return batch({ session, problems: [problem(session.id, { at: Date.now(), version: { appVersion: version, build: '1', update: null } })] });
    };
    await send(hit('1.1.0'), hit('1.3.0', true));
    const { fingerprint } = (await groups()).groups[0]!;
    await appHealthService.setGroupState(fingerprint, 'fixed', ADMIN);
    await send(hit('1.3.0', true));
    expect((await appHealthService.group(fingerprint, false)).state).toBe('fixed');
    await send(hit('1.2.0'));
    expect((await appHealthService.group(fingerprint, false)).state).toBe('came_back');
  });

  it('shows the start of a very long session and says that it was cut', async () => {
    const session = phone();
    await send(...Array.from({ length: 14 }, (_, seq) => batch({ session, seq, steps: Array.from({ length: 400 }, (_s, i) => [seq * 400 + i, 'e', 'spin']) })));
    const replay = await appHealthService.session(session.id);
    expect(replay).toMatchObject({ stepsCut: true, problemsCut: false });
    expect([replay.steps.length, replay.steps[0]![0], replay.steps.at(-1)![0]]).toEqual([5_000, 0, 4_999]);

    // Just as many as are shown, and a last batch with none: nothing is missing.
    const whole = phone();
    await send(...Array.from({ length: 13 }, (_, seq) => batch({ session: whole, seq, steps: Array.from({ length: seq === 12 ? 200 : 400 }, (_s, i) => [seq * 400 + i, 'e', 'spin']) })), batch({ session: whole, seq: 13, steps: [] }));
    const complete = await appHealthService.session(whole.id);
    expect([complete.steps.length, complete.stepsCut]).toEqual([5_000, false]);
  });

  it('finds sessions by player, phone and problems, page by page, and replays one', async () => {
    const user = await account('Zorblax');
    const mine = phone({ install: install(1), started: Date.now() - 30_000 });
    await storeBatches([
      rows(batch({ session: mine, seq: 1, steps: [[9000, 't', 'Later']], problems: [problem(mine.id)] }), 'Zorblax'), rows(batch({ session: mine }), null),
      ...Array.from({ length: 4 }, (_, i) => rows(batch({ session: phone({ install: install(9), started: Date.now() - (i + 2) * 60_000 }) }))),
    ]);
    const find = (q: object) => appHealthService.sessions(sessionsQuerySchema.parse(q));
    for (const q of [{ user }, { user: 'zorblax' }, { install: install(1) }, { problems: 'true' }]) {
      expect((await find(q)).sessions.map((s) => [s.id, s.nickname])).toEqual([[mine.id, 'Zorblax']]);
    }
    expect((await find({ user: 'nobody' })).sessions).toEqual([]);
    const seen: string[] = [];
    let cursor: { before: string; beforeId: string } | null = null;
    do {
      const page = await find({ limit: 2, ...(cursor ?? {}) });
      seen.push(...page.sessions.map((s) => s.id));
      cursor = page.next;
    } while (cursor);
    expect([seen.length, new Set(seen).size]).toEqual([5, 5]);

    const replay = await appHealthService.session(mine.id);
    expect(replay.steps.map((s) => s[2])).toEqual(['/play', 'Play', 'Later']);
    expect(replay).toMatchObject({ stepsExpired: false, stepsCut: false, problems: [{ kind: 'js_error' }] });
  });

  it('alerts at the third player of a new crash and on a bad hour, with keys that hold for the day', async () => {
    const crash = (n: number, fatal = true) => {
      const session = phone({ install: install(n), started: Date.now() - 1000 });
      return batch({ session, problems: [problem(session.id, { fatal })] });
    };
    await send(crash(1), crash(1), crash(2));
    expect((await appHealthService.alerts()).alerts).toEqual([]);
    await send(crash(3));
    const { alerts } = await appHealthService.alerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: 'new_crash', text: expect.stringMatching(/^Android app: a new crash hit 3 players/) });
    await send(crash(4));
    expect((await appHealthService.alerts()).alerts[0]!.key).toBe(alerts[0]!.key);

    const vanished = [21, 22, 23].map((n) => {
      const session = phone({ install: install(n), started: Date.now() - 1000 });
      return batch({ session, problems: [problem(session.id, { kind: 'exit', fatal: true, name: '', message: '', stack: '' })] });
    });
    await send(...vanished);
    expect((await appHealthService.alerts()).alerts.map((a) => a.text)).toContainEqual(expect.stringContaining('hit 3 players. exit. Screen'));

    await send(...Array.from({ length: 60 }, (_, i) => batch({ session: phone({ install: install(100 + i), started: Date.now() - 1000 }) })));
    const low = (await appHealthService.alerts()).alerts.find((a) => a.type === 'crash_free_low');
    expect(low?.text).toMatch(/^Android app: 8 of 68 sessions/);
  });

  it('writes what a phone sent as plain words, and names only the phones that crashed', async () => {
    const crash = (n: number, fatal = true, extra = {}) => {
      const session = phone({ install: install(n), started: Date.now() - 1000, ...extra });
      return batch({ session, problems: [problem(session.id, { fatal, message: 'go to\nhttps://zorb.example/now @zorblax' })] });
    };
    await send(crash(1), crash(2), crash(3), crash(4, false, { platform: 'ios' }));
    const [alert] = (await appHealthService.alerts()).alerts;
    expect(alert!.text).toMatch(/^Android app: /);
    expect(alert!.text).not.toMatch(/\n|https:\/\/|zorb\.example|@zorblax/);
  });

  const owners = async () => (await sql`SELECT user_id FROM analytics.app_sessions UNION ALL SELECT user_id FROM analytics.app_problems`).map((r) => r.user_id);

  it('forgets a player whose account is deleted while a report is written, whoever comes first', async () => {
    const user = await account('Zorblax');
    const session = phone();
    const report = () => storeBatches([rows(batch({ session, problems: [problem(session.id)] }), 'Zorblax')]);
    const remove = (db: typeof sql) => db`UPDATE users SET is_deleted = true WHERE id = ${user}`;

    await withOpenTransaction(async (deletion) => {
      await remove(deletion as unknown as typeof sql);
      // Told to come back, which the queue does.
      await expect(report()).rejects.toMatchObject({ code: '55P03' });
    });
    expect(await owners()).toEqual([]);

    const waiting = async (what: string) => vi.waitFor(async () => {
      const [row] = await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${DB_NAME} AND wait_event_type = 'Lock' AND wait_event = ${what}`;
      expect(row!.n).toBeGreaterThan(0);
    }, 3_000);
    let writing: Promise<void>;
    let deleting: Promise<unknown>;
    await withOpenTransaction(async (blocker) => {
      await blocker`INSERT INTO analytics.app_sessions (id, install, platform, app_version, test, started_at, last_at, last_seq) VALUES (${session.id}, ${session.install}, 'ios', '1', false, now(), now(), 0)`;
      writing = report();
      await waiting('transactionid');
      deleting = Promise.resolve(remove(sql));
      await waiting('advisory');
    });
    await Promise.all([writing!, deleting!]);
    expect(await owners()).toEqual([null, null]);
    await report();
    expect(new Set(await owners())).toEqual(new Set([null]));
  });

  it('knows the screen of a batch from the nearest one before it, stored or not', async () => {
    const session = phone();
    await send(batch({ session, seq: 3, steps: [[3000, 's', '/store']] }));
    await send(batch({ session, seq: 1, steps: [[1000, 's', '/play']] }), batch({ session, seq: 5, steps: [[5000, 't', 'Buy']] }), batch({ session, seq: 6, steps: [[6000, 't', 'Buy']] }));
    expect((await everything()).counts.filter((c) => c.kind === 't').map((c) => [c.screen, c.name, c.n])).toEqual([['/store', 'Buy', 2]]);
  });

  it('forgets whose phone it was once the account is deleted', async () => {
    const user = await account('Zorblax');
    const session = phone();
    await storeBatches([rows(batch({ session, problems: [problem(session.id)] }), 'Zorblax')]);
    expect(await owners()).toEqual([user, user]);
    await sql`UPDATE users SET is_deleted = true WHERE id = ${user}`;
    expect(await owners()).toEqual([null, null]);
  });

  it('sweeps only what is past its time', async () => {
    const session = phone();
    await send(batch({ session, problems: [problem(session.id)] }));
    expect(Object.values(await sweepAppTelemetry())).toEqual([0, 0, 0, 0, 0, 0]);
    await sql`UPDATE analytics.app_steps SET received_at = now() - interval '46 days'`;
    await sql`UPDATE analytics.app_counts SET at = at - interval '4 days'`;
    expect(await sweepAppTelemetry()).toMatchObject({ steps: 1, hourlyCounts: 2, dailyCounts: 0, problems: 0, sessions: 0, groups: 0 });
    await sql`UPDATE analytics.app_counts SET at = at - interval '46 days'`;
    await sql`UPDATE analytics.app_sessions SET started_at = now() - interval '181 days'`;
    await sql`UPDATE analytics.app_problems SET happened_at = now() - interval '181 days'`;
    expect(await sweepAppTelemetry()).toMatchObject({ dailyCounts: 3, problems: 1, sessions: 1, groups: 1 });
  });

  it('sweeps on until it has caught up, keeps ignored groups, and tells the oldest rows', async () => {
    await sql`INSERT INTO analytics.app_steps SELECT gen_random_uuid(), 0, '[]', 0, NULL, now() - interval '50 days' FROM generate_series(1, 3500)`;
    await sql`INSERT INTO analytics.app_problem_groups (fingerprint, first_seen, state) VALUES ('a', now(), 'ignored'), ('b', now(), 'fixed')`;
    expect((await oldestKept()).steps!.getTime()).toBeLessThan(Date.now() - 49 * 86_400_000);
    expect(await sweepAppTelemetry(1)).toMatchObject({ steps: 3500, groups: 1 });
    expect((await oldestKept()).steps).toBeNull();
    expect((await everything()).groups.map((g) => g.fingerprint)).toEqual(['a']);
  });

  it('knows how much disk its tables take', async () => {
    const before = await checkDiskUse();
    expect(before).toBeGreaterThan(0);
    await sql`INSERT INTO analytics.app_steps SELECT gen_random_uuid(), 0, '[]', 0, NULL, now() FROM generate_series(1, 3000)`;
    expect(await checkDiskUse()).toBeGreaterThan(before + 100_000);
  });

  it('cleans the other tables when one fails', async () => {
    await sql`INSERT INTO analytics.app_steps VALUES (gen_random_uuid(), 0, '[]', 0, NULL, now() - interval '50 days')`;
    await sql`INSERT INTO analytics.app_counts VALUES ('h', 's', now() - interval '9 days', 'ios', '1', false, '/play', '', 1), ('d', 's', now() - interval '50 days', 'ios', '1', false, '/play', '', 1)`;
    await sql.unsafe(`CREATE FUNCTION analytics.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$;
      CREATE TRIGGER refuse BEFORE DELETE ON analytics.app_counts FOR EACH ROW WHEN (OLD.bucket = 'h') EXECUTE FUNCTION analytics.refuse()`);
    try {
      expect(await sweepAppTelemetry(1)).toMatchObject({ steps: 1, hourlyCounts: 0, dailyCounts: 1 });
    } finally {
      await sql.unsafe('DROP FUNCTION analytics.refuse() CASCADE');
    }
  });
});
