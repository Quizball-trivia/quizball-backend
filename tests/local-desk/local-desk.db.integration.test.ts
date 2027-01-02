import { createServer } from 'node:http';
import { seenOf } from './desk-line.js';
import type { AddressInfo } from 'node:net';
import { Server as SocketIoServer } from 'socket.io';
import { io as connectSocket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { throwaway } from './desk-line.js';
import {
  assertOwnServerAnswer,
  discoverAdminRoutes,
  startGuardedTestServer,
  type GuardedTestServer,
} from './local-desk.test-server.js';

const TEST_DB = process.env.LOCAL_DESK_TEST_DATABASE_URL;
if (TEST_DB) {
  process.env.DATABASE_URL = throwaway(TEST_DB);
}

const describeDb = TEST_DB ? describe : describe.skip;

const EDITOR_1_ID = '00000000-0000-4000-8000-00000000e101';
const EDITOR_2_ID = '00000000-0000-4000-8000-00000000e102';
const PLAIN_USER_ID = '00000000-0000-4000-8000-00000000e103';
const HQ_ADMIN_ID = '00000000-0000-4000-8000-00000000e104';
const CAT_ID = '00000000-0000-4000-8000-00000000c101';
const Q_GE_TR_ID = '00000000-0000-4000-8000-00000000a101';
const Q_OTHER_ID = '00000000-0000-4000-8000-00000000a102';

const SAMPLE_PREVIEW = {
  heading: 'Money Drop',
  prompt: 'Which club won the 1998 Tarnwick Shield?',
  options: ['FC Tarnwick', 'FC Orvel'],
  expected: 'FC Tarnwick',
};

describeDb('local-desk DB integration (Decisions 1-7)', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let disconnectDb: typeof import('../../src/db/index.js').disconnectDb;
  let localDesk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let marks: typeof import('../../src/modules/harness/harness.marks.js').contentMarks;
  let routes: typeof import('../../src/http/routes/index.js').routes;
  let guarded: GuardedTestServer;
  let spyAuth: ReturnType<typeof vi.spyOn>;
  let spyUser: ReturnType<typeof vi.spyOn>;

  const tokenToUser = new Map<string, { id: string; email: string; role: string; nickname: string }>([
    ['tok-admin', { id: HQ_ADMIN_ID, email: 'hq-admin-test@example.invalid', role: 'admin', nickname: 'HQ Admin' }],
    ['tok-editor', { id: EDITOR_1_ID, email: 'tato-test@example.invalid', role: 'user', nickname: 'Tato Test' }],
    ['tok-plain', { id: PLAIN_USER_ID, email: 'plain-player@example.invalid', role: 'user', nickname: 'Plain Player' }],
  ]);

  beforeAll(async () => {
    const dbMod = await import('../../src/db/index.js');
    sql = dbMod.sql;
    disconnectDb = dbMod.disconnectDb;
    const deskMod = await import('../../src/modules/harness/harness.local-desk.js');
    localDesk = deskMod.localDesk;
    const marksMod = await import('../../src/modules/harness/harness.marks.js');
    marks = marksMod.contentMarks;
    const routesMod = await import('../../src/http/routes/index.js');
    routes = routesMod.routes;
    const { errorHandler } = await import('../../src/http/middleware/error-handler.js');
    const authMod = await import('../../src/modules/auth/index.js');
    const usersMod = await import('../../src/modules/users/index.js');

    spyAuth = vi.spyOn(authMod, 'getAuthProvider').mockReturnValue({
      verifyToken: async (token: string) => ({ provider: 'supabase', subject: token }),
    } as never);
    spyUser = vi.spyOn(usersMod.usersService, 'getOrCreateFromIdentity').mockImplementation(async (identity) => {
      const u = tokenToUser.get(identity.subject);
      if (!u) throw new Error('unknown');
      return {
        ...u,
        phone_number: null,
        phone_verified_at: null,
        country: 'GE',
        avatar_url: null,
        avatar_customization: null,
        favorite_club: null,
        preferred_language: 'en',
        onboarding_complete: true,
        total_xp: 0,
        created_at: new Date().toISOString(),
        partner_slug: null,
      } as never;
    });

    // ONE server for the entire file, bound explicitly to 127.0.0.1 with random per-run header + request ledger.
    guarded = await startGuardedTestServer(routes, errorHandler);

    await sql`
      INSERT INTO public.users (id, email, nickname, role)
      VALUES
        (${EDITOR_1_ID}::uuid, 'tato-test@example.invalid', 'Tato Test', 'user'),
        (${EDITOR_2_ID}::uuid, 'other-editor@example.invalid', 'Other Editor', 'user'),
        (${PLAIN_USER_ID}::uuid, 'plain-player@example.invalid', 'Plain Player', 'user'),
        (${HQ_ADMIN_ID}::uuid, 'hq-admin-test@example.invalid', 'HQ Admin', 'admin')
      ON CONFLICT (id) DO NOTHING`;

    await sql`
      INSERT INTO hq.members (id, slug, name, kind, runtime, status, user_id)
      VALUES ('00000000-0000-4000-8000-00000000d104'::uuid, 'hq-admin-test', 'HQ Admin', 'human', 'none', 'active', ${HQ_ADMIN_ID}::uuid)
      ON CONFLICT (id) DO UPDATE SET status = 'active', user_id = ${HQ_ADMIN_ID}::uuid`;

    await sql`
      INSERT INTO public.categories (id, slug, name, is_active, market, market_only)
      VALUES (${CAT_ID}::uuid, 'local-desk-test-ge', ${sql.json({ en: 'Test Georgia' })}, true, 'ge', false)
      ON CONFLICT (id) DO NOTHING`;

    await sql`
      INSERT INTO public.questions (id, category_id, type, difficulty, status, prompt)
      VALUES
        (${Q_GE_TR_ID}::uuid, ${CAT_ID}::uuid, 'mcq_single', 'easy', 'published', ${sql.json({ en: 'Which club won the 1998 Tarnwick Shield?' })}),
        (${Q_OTHER_ID}::uuid, ${CAT_ID}::uuid, 'mcq_single', 'hard', 'published', ${sql.json({ en: 'Which town hosts FC Alazani?' })})
      ON CONFLICT (id) DO NOTHING`;
  }, 45_000);

  beforeEach(async () => {
    await sql`DELETE FROM harness.policies WHERE key = 'local_desk.orders_on'`;
    await sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'local_desk.on'`;
    await sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'local_desk.report_live'`;
    await sql`UPDATE harness.policies SET value = 'null'::jsonb WHERE key = 'local_desk.agent_seat'`;
    await sql`
      INSERT INTO harness.local_desk_editors (user_id, active, note)
      VALUES
        (${EDITOR_1_ID}::uuid, true, 'test local editor 1'),
        (${EDITOR_2_ID}::uuid, true, 'test local editor 2')
      ON CONFLICT (user_id) DO UPDATE SET active = true, desk = true, goals = false, answers = false`;
    await sql`DELETE FROM harness.editor_decisions`;
    await sql`DELETE FROM harness.local_desk_fact_flags`;
    await sql`DELETE FROM harness.local_desk_decisions WHERE editor_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.local_desk_orders WHERE editor_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.local_desk_ideas WHERE editor_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.content_marks WHERE member_id IN (${EDITOR_1_ID}, ${EDITOR_2_ID})`;
    await sql`DELETE FROM public.game_reports WHERE user_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.home_item_checks WHERE question_id IN (${Q_GE_TR_ID}::uuid, ${Q_OTHER_ID}::uuid)`;
    await sql`DELETE FROM daily_home_items WHERE question_id IN (${Q_GE_TR_ID}::uuid, ${Q_OTHER_ID}::uuid)`;
    await sql`DELETE FROM harness.local_desk_cards WHERE question_id IN (${Q_GE_TR_ID}::uuid, ${Q_OTHER_ID}::uuid)`;
    await sql`DELETE FROM harness.local_desk_summaries WHERE market IN ('ge', 'tr')`;
    await sql`DELETE FROM hq.members WHERE user_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid, ${PLAIN_USER_ID}::uuid)`;
  });

  afterAll(async () => {
    if (guarded) await guarded.close();
    spyAuth?.mockRestore();
    spyUser?.mockRestore();
    await disconnectDb();
  });

  const actor1 = { id: EDITOR_1_ID, name: 'Tato Test', isAdmin: false };
  const actor2 = { id: EDITOR_2_ID, name: 'Other Editor', isAdmin: false };

  async function seedPreparedCard(
    market: string,
    questionId: string,
    opts?: { outAt?: string | null; sortOrder?: number; difficulty?: 'easy' | 'medium' | 'hard'; allPassed?: boolean; summarySoft?: number },
  ) {
    const diff = opts?.difficulty ?? 'easy';
    const allPassed = opts?.allPassed ?? false;
    await sql`
      INSERT INTO daily_home_items (challenge_type, market, question_id, why, out_at)
      VALUES ('moneyDrop', ${market}, ${questionId}::uuid, 'Invented local reason', ${opts?.outAt ? sql`${opts.outAt}::timestamptz` : sql`NULL`})
      ON CONFLICT (challenge_type, market, question_id) DO UPDATE SET out_at = EXCLUDED.out_at`;
    await sql`
      INSERT INTO harness.local_desk_cards (
        challenge_type, market, question_id, difficulty, sort_order, all_passed, has_failed,
        preview_en, preview_ka, proof, checks, live_for_all, out_at
      )
      VALUES (
        'moneyDrop', ${market}, ${questionId}::uuid, ${diff}, ${opts?.sortOrder ?? 1}, ${allPassed}, false,
        ${sql.json(SAMPLE_PREVIEW)}, ${sql.json(SAMPLE_PREVIEW)},
        ${sql.json({ quote: 'Invented proof', sourceTitle: 'Local record', sourceUrl: '' })},
        ${sql.json([{ key: 'b', state: 'passed', detail: 'Passed (gpt)' }])},
        true,
        ${opts?.outAt ? sql`${opts.outAt}::timestamptz` : sql`NULL`}
      )
      ON CONFLICT (market, challenge_type, question_id) DO UPDATE SET out_at = EXCLUDED.out_at`;
    const initSoft = opts?.summarySoft ?? (diff === 'hard' ? 0 : 1);
    const initHard = diff === 'hard' ? 1 : 0;
    const initTotal = opts?.summarySoft ?? 1;
    await sql`
      INSERT INTO harness.local_desk_summaries (
        market, game, places, items_total, items_ready, items_open, items_failed, items_soft, items_hard
      )
      VALUES (
        ${market}, 'moneyDrop', 1, ${initTotal}, ${allPassed ? initTotal : 0}, ${allPassed ? 0 : initTotal}, 0, ${initSoft}, ${initHard}
      )
      ON CONFLICT (market, game) DO UPDATE SET
        items_total = harness.local_desk_summaries.items_total + 1,
        items_ready = harness.local_desk_summaries.items_ready + ${allPassed ? 1 : 0},
        items_open = harness.local_desk_summaries.items_open + ${allPassed ? 0 : 1},
        items_soft = harness.local_desk_summaries.items_soft + ${diff === 'hard' ? 0 : 1},
        items_hard = harness.local_desk_summaries.items_hard + ${diff === 'hard' ? 1 : 0}`;
  }

  it('Decisions 1-3 (exhaustive router walk + guarded 127.0.0.1 server): EVERY /api/v1/admin route (non-local-desk) answers 401 unauth & 403 for editor, never 2xx, plus instant revocation', async () => {
    const { adminRoutes, localDeskRoutes } = discoverAdminRoutes(routes);
    expect(adminRoutes.length).toBeGreaterThan(200);
    expect(localDeskRoutes.length).toBeGreaterThanOrEqual(9);

    // Granted ordinary user -> /local-desk/me & /local-desk return 200 (guarded header + record verified!)
    const meRes = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-editor' });
    expect(meRes.status).toBe(200);
    expect(meRes.body).toEqual({ localEditor: true, role: 'local_editor', rights: { desk: true, goals: false, answers: false }, waiting: { desk: expect.any(Number), goals: null, answers: null } });
    expect(meRes.record.role).toBe('user');
    expect(meRes.record.outcome).toBe('allowed');

    const deskRes = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk?country=ge', token: 'tok-editor' });
    expect(deskRes.status).toBe(200);
    expect(deskRes.record.role).toBe('user');
    // Whose AI account the helper runs on, and how much of it is used, is for admins.
    expect(deskRes.text).not.toMatch(/seatLabel|weekly|"agent"/);
    expect((await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk?country=ge', token: 'tok-admin' })).body).toHaveProperty('agent.weeklyUsed');

    // Plain user without grant -> 403 on BOTH /me and /
    const plainMe = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-plain' });
    expect(plainMe.status).toBe(403);
    expect(plainMe.record.outcome).toBe('forbidden');
    const plainDesk = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk', token: 'tok-plain' });
    expect(plainDesk.status).toBe(403);

    // EVERY SINGLE GET/POST/PUT/DELETE route under /api/v1/admin (except local-desk), walked directly from Express router:
    // must answer 401 without login and 403 for the desk editor, NEVER 2xx!
    // (An editor with every right there is.)
    await sql`UPDATE harness.local_desk_editors SET goals = true, answers = true WHERE user_id = ${EDITOR_1_ID}::uuid`;
    expect(adminRoutes.map((r) => `${r.method} ${r.template}`)).toEqual(expect.arrayContaining(['PATCH /api/v1/admin/harness/settings', 'PUT /api/v1/admin/harness/local-desk-editors/:userId/right', 'GET /api/v1/admin/goal-boards', 'PUT /api/v1/admin/doubt-checker/:id/decision', 'PUT /api/v1/admin/harness/refused/:id/state', 'PUT /api/v1/admin/harness/makers/:id/on']));
    for (const r of adminRoutes) {
      const unauth = await guarded.send({ method: r.method, path: r.samplePath });
      expect(unauth.status, `UNAUTH ${r.method} ${r.template} (${r.samplePath})`).toBe(401);
      expect(unauth.record.role).toBeNull();
      expect(unauth.record.outcome).toBe('unauthenticated');

      const asEditor = await guarded.send({ method: r.method, path: r.samplePath, token: 'tok-editor' });
      expect(asEditor.status, `EDITOR ${r.method} ${r.template} (${r.samplePath})`).toBe(403);
      expect(asEditor.record.role).toBe('user');
      expect(asEditor.record.outcome).toBe('forbidden');
    }

    // ZERO hq.members created for the local editor
    expect(await sql`SELECT id FROM hq.members WHERE user_id = ${EDITOR_1_ID}::uuid`).toHaveLength(0);

    // Instant revocation (no cache!): revoke right -> VERY NEXT CLICK returns 403!
    await sql`UPDATE harness.local_desk_editors SET active = false WHERE user_id = ${EDITOR_1_ID}::uuid`;
    const revokedMe = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-editor' });
    expect(revokedMe.status).toBe(403);
    const revokedDesk = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk', token: 'tok-editor' });
    expect(revokedDesk.status).toBe(403);
  }, 30_000);

  it('gives each page by a right of its own, for reading and for deciding, from the very next click', async () => {
    const { localDeskRoutes } = discoverAdminRoutes(routes);
    const DOOR = '/api/v1/admin/harness/local-desk';
    const pageOf = (template: string) => (template === `${DOOR}/me` ? 'me' : template.startsWith(`${DOOR}/goals`) ? 'goals' : template.startsWith(`${DOOR}/answers`) ? 'answers' : 'desk');
    const seen = new Map<string, number>();
    for (const [desk, goals, answers] of [[true, false, false], [false, true, false], [false, false, true], [true, true, true], [false, false, false]] as const) {
      const rights = { me: desk || goals || answers, desk, goals, answers };
      await sql`UPDATE harness.local_desk_editors SET desk = ${desk}, goals = ${goals}, answers = ${answers} WHERE user_id = ${EDITOR_1_ID}::uuid`;
      for (const r of localDeskRoutes) {
        const page = pageOf(r.template), at = `${JSON.stringify(rights)} ${r.method} ${r.template}`;
        const { status } = await guarded.send({ method: r.method, path: r.samplePath, token: 'tok-editor' });
        // Behind the door the sample is answered in some other way: it names nothing that is there.
        if (rights[page]) { expect([401, 403, 500], at).not.toContain(status); seen.set(page, (seen.get(page) ?? 0) + 1); } else expect(status, at).toBe(403);
        expect((await guarded.send({ method: r.method, path: r.samplePath })).status, at).toBe(401);
        expect((await guarded.send({ method: r.method, path: r.samplePath, token: 'tok-plain' })).status, at).toBe(403);
      }
      const me = await guarded.send({ method: 'GET', path: `${DOOR}/me`, token: 'tok-editor' });
      if (rights.me) expect(me.body, String(me.status)).toEqual({ localEditor: true, role: 'local_editor', rights: { desk, goals, answers }, waiting: { desk: desk ? expect.any(Number) : null, goals: goals ? expect.any(Number) : null, answers: answers ? expect.any(Number) : null } });
    }
    expect([...seen.keys()].sort()).toEqual(['answers', 'desk', 'goals', 'me']);
    // Switched off as a person, no right counts; and an admin has pages of their own for goals and answers, where a founder decides.
    await sql`UPDATE harness.local_desk_editors SET active = false, desk = true, goals = true, answers = true WHERE user_id = ${EDITOR_1_ID}::uuid`;
    for (const path of ['/me', '', '/goals', '/answers']) expect((await guarded.send({ method: 'GET', path: `${DOOR}${path}`, token: 'tok-editor' })).status, path).toBe(403);
    expect((await guarded.send({ method: 'GET', path: `${DOOR}/me`, token: 'tok-admin' })).body).toMatchObject({ role: 'admin', rights: { desk: true, goals: false, answers: false } });
    for (const path of ['/goals', '/answers']) expect((await guarded.send({ method: 'GET', path: `${DOOR}${path}`, token: 'tok-admin' })).status, path).toBe(403);
    expect((await guarded.send({ method: 'GET', path: DOOR, token: 'tok-admin' })).status).toBe(200);
  }, 60_000);

  it('asks the database for two things at a time at most on each page, whatever there is on it', async () => {
    const { dbPoolStats } = await import('../../src/db/index.js');
    await sql`UPDATE harness.local_desk_editors SET goals = true, answers = true WHERE user_id = ${EDITOR_1_ID}::uuid`;
    await seedPreparedCard('ge', Q_GE_TR_ID);
    // (A last decision on both pages, so that it is looked up too.)
    await sql`INSERT INTO harness.editor_decisions (user_id, member, kind, item_id, word, before, after) VALUES (${EDITOR_1_ID}, 'Tato Test', 'goal', gen_random_uuid()::text, 'no', '{}', 'x'), (${EDITOR_1_ID}, 'Tato Test', 'doubt', gen_random_uuid()::text, 'no', '{}', 'x')`;
    for (const path of ['', '/goals', '/answers', '/me']) {
      let most = 0, on = true;
      const watch = (async () => { while (on) { most = Math.max(most, dbPoolStats().active); await new Promise((r) => { setImmediate(r); }); } })();
      for (let i = 0; i < 5; i += 1) expect((await guarded.send({ method: 'GET', path: `/api/v1/admin/harness/local-desk${path}`, token: 'tok-editor' })).status, path).toBe(200);
      on = false; await watch;
      expect(most, path).toBeGreaterThan(0);
      expect(most, path).toBeLessThanOrEqual(2);
    }
  });

  it('an editor decides under their own name, is no member of HQ by it, and loses a page while it is open', async () => {
    const answersAt = '/api/v1/admin/harness/local-desk/answers', id = 'e'.repeat(16), rightAt = `/api/v1/admin/harness/local-desk-editors/${EDITOR_1_ID}/right`;
    await sql`DELETE FROM harness.refused_answers`;
    await sql`INSERT INTO harness.refused_answers (id, day, game, question, answer, players, verdict, state) VALUES (${id}, '2030-01-02', 'pebble-toss', 'Mossford × Fernland', 'Ollo Brindle', 7, 'right', 'held')`;
    const give = (body: Record<string, unknown>, token = 'tok-admin') => guarded.send({ method: 'PUT', path: rightAt, token, body });
    // Nobody gives rights to themselves, and one is changed at a time.
    expect((await give({ right: 'goals', on: true }, 'tok-editor')).status).toBe(403);
    for (const wrong of [{ desk: true, goals: true, answers: true }, { right: 'active', on: true }, { right: 'goals' }, { right: 'goals', on: true, desk: true }]) expect((await give(wrong)).status, JSON.stringify(wrong)).toBe(422);
    expect((await give({ right: 'goals', on: true })).body).toEqual({ userId: EDITOR_1_ID, rights: { desk: true, goals: true, answers: false } });
    // Two admins at once, and one with an old page: each changes what they ticked and nothing else.
    await Promise.all([give({ right: 'answers', on: true }), give({ right: 'goals', on: false })]);
    expect((await give({ right: 'desk', on: false })).body).toEqual({ userId: EDITOR_1_ID, rights: { desk: false, goals: false, answers: true } });
    const list = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk-editors', token: 'tok-admin' });
    expect((list.body as { items: Array<{ userId: string }> }).items.find((e) => e.userId === EDITOR_1_ID)).toMatchObject({ rights: { desk: false, goals: false, answers: true } });
    const page = await guarded.send({ method: 'GET', path: answersAt, token: 'tok-editor' });
    expect(page.body).toMatchObject({ total: 1, refused: [{ id, answer: 'Ollo Brindle' }] });
    expect(page.text).not.toMatch(/players|"by"/);
    expect((await guarded.send({ method: 'POST', path: `${answersAt}/refused/${id}`, token: 'tok-editor', body: { word: 'maybe' } })).status).toBe(422);
    expect((await guarded.send({ method: 'POST', path: `${answersAt}/refused/${id}`, token: 'tok-editor', body: { word: 'yes' } })).status).toBe(200);
    expect((await sql`SELECT state, state_by FROM harness.refused_answers WHERE id = ${id}`)[0]).toMatchObject({ state: 'ready', state_by: 'Tato Test' });
    expect((await sql`SELECT user_id, member, kind, word FROM harness.editor_decisions`).map((d) => ({ ...d }))).toEqual([{ user_id: EDITOR_1_ID, member: 'Tato Test', kind: 'refused', word: 'yes' }]);
    expect(await sql`SELECT id FROM hq.members WHERE user_id = ${EDITOR_1_ID}::uuid`).toHaveLength(0);
    const { last } = (await guarded.send({ method: 'GET', path: answersAt, token: 'tok-editor' })).body as { last: { id: string } };
    // The right is taken: the next click is refused, and changes nothing.
    await give({ right: 'answers', on: false });
    expect((await guarded.send({ method: 'DELETE', path: `${answersAt}/decisions/${last.id}`, token: 'tok-editor' })).status).toBe(403);
    expect((await sql`SELECT state FROM harness.refused_answers WHERE id = ${id}`)[0]).toMatchObject({ state: 'ready' });
    await give({ right: 'answers', on: true });
    expect((await guarded.send({ method: 'DELETE', path: `${answersAt}/decisions/${last.id}`, token: 'tok-editor' })).status).toBe(200);
    expect((await sql`SELECT state, state_by FROM harness.refused_answers WHERE id = ${id}`)[0]).toMatchObject({ state: 'held', state_by: null });
    expect(await sql`SELECT 1 FROM public.audit_logs WHERE action = 'local_desk_editor.right' AND entity_id = ${EDITOR_1_ID}::uuid`).not.toHaveLength(0);
    // Somebody who was switched off gets nothing, and who comes back has local questions alone.
    await sql`UPDATE harness.local_desk_editors SET active = false WHERE user_id = ${EDITOR_1_ID}::uuid`;
    expect((await give({ right: 'goals', on: true })).status).toBe(404);
    await sql`DELETE FROM harness.refused_answers`;
  });

  it('Guarded server helper detects a foreign server response with "answer of a foreign server", headers, and body', async () => {
    const foreign = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-impostor': 'yes' });
      res.end('foreign-ok-body');
    });
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', () => resolve()));
    try {
      const res = await request(foreign).get('/api/v1/admin/hq/analytics/main');
      expect(() =>
        assertOwnServerAnswer({
          runId: guarded.runId,
          reqId: 'req-foreign-1',
          expectedPath: '/api/v1/admin/hq/analytics/main',
          res: { status: res.status, headers: res.headers as Record<string, string | string[] | undefined>, text: res.text },
          records: guarded.records,
        }),
      ).toThrow(/answer of a foreign server.*x-impostor.*foreign-ok-body/i);
    } finally {
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

  it('Realtime isolation: local editor authenticates as ordinary user, joins no HQ/admin room, and receives no HQ or admin event', async () => {
    const { socketAuthMiddleware } = await import('../../src/realtime/socket-auth.js');
    const httpServer = createServer();
    const ioServer = new SocketIoServer(httpServer);
    ioServer.use((socket, next) => {
      void socketAuthMiddleware(socket, next);
    });

    const serverSideSeen: { role?: string; rooms?: string[]; events: string[] } = { events: [] };
    ioServer.on('connection', (socket) => {
      const u = socket.data.user as { id: string; role: string };
      socket.join(`user:${u.id}`);
      serverSideSeen.role = u.role;
      serverSideSeen.rooms = [...socket.rooms];
      socket.onAny((eventName: string) => serverSideSeen.events.push(eventName));
      socket.on('test:done', (answer: () => void) => answer());
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const { port } = httpServer.address() as AddressInfo;

    const receivedEvents: string[] = [];
    const client = connectSocket(`http://127.0.0.1:${port}`, {
      auth: { token: 'tok-editor' },
      transports: ['websocket'],
      forceNew: true,
    });
    client.onAny((eventName: string) => receivedEvents.push(eventName));

    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve());
        client.once('connect_error', reject);
      });

      // Emit hypothetical HQ/admin events -> editor must receive ZERO HQ/admin events back
      client.emit('admin:overview');
      client.emit('hq:members');
      client.emit('harness:status');
      // One socket keeps the order: once this is answered, the server had all three and whatever it said to them is here.
      await client.emitWithAck('test:done');
      expect(serverSideSeen.events).toEqual(['admin:overview', 'hq:members', 'harness:status', 'test:done']);

      expect(serverSideSeen.role).toBe('user');
      expect(serverSideSeen.rooms?.every((r) => !/admin|hq|harness/i.test(r))).toBe(true);
      expect(serverSideSeen.rooms).toContain(`user:${EDITOR_1_ID}`);
      expect(receivedEvents.filter((e) => /admin|hq|harness/i.test(e))).toEqual([]);
    } finally {
      client.disconnect();
      await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    }
  });

  it('Mixed concurrency (50 simultaneous requests across admin, editor, player): zero identity mix-up across guarded 127.0.0.1 server', async () => {
    const adminPaths = [
      '/api/v1/admin/hq/analytics/main',
      '/api/v1/admin/harness/overview',
      '/api/v1/admin/announcements',
    ];
    const tasks = Array.from({ length: 50 }, (_, idx) => {
      const mod = idx % 6;
      if (mod === 0) {
        return guarded
          .send({ method: 'GET', path: adminPaths[idx % adminPaths.length]!, token: 'tok-editor' })
          .then((r) => ({ kind: 'editor-admin', r }));
      }
      if (mod === 1) {
        return guarded
          .send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-editor' })
          .then((r) => ({ kind: 'editor-desk', r }));
      }
      if (mod === 2) {
        return guarded
          .send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-admin' })
          .then((r) => ({ kind: 'admin-desk', r }));
      }
      if (mod === 3) {
        return guarded
          .send({ method: 'GET', path: '/api/v1/admin/announcements', token: 'tok-admin' })
          .then((r) => ({ kind: 'admin-admin', r }));
      }
      if (mod === 4) {
        return guarded
          .send({ method: 'GET', path: adminPaths[idx % adminPaths.length]!, token: 'tok-plain' })
          .then((r) => ({ kind: 'player-admin', r }));
      }
      return guarded
        .send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-plain' })
        .then((r) => ({ kind: 'player-desk', r }));
    });

    const results = await Promise.all(tasks);
    for (const { kind, r } of results) {
      if (kind === 'editor-admin') {
        expect(r.status).toBe(403);
        expect(r.record.role).toBe('user');
        expect(r.record.outcome).toBe('forbidden');
      } else if (kind === 'editor-desk') {
        expect(r.status).toBe(200);
        expect(r.record.role).toBe('user');
        expect(r.body).toMatchObject({ localEditor: true, role: 'local_editor', rights: { desk: true, goals: false, answers: false } });
      } else if (kind === 'admin-desk') {
        expect(r.status).toBe(200);
        expect(r.record.role).toBe('admin');
        expect(r.body).toMatchObject({ localEditor: true, role: 'admin' });
      } else if (kind === 'admin-admin') {
        expect(r.status).toBe(200);
        expect(r.record.role).toBe('admin');
        expect(r.record.outcome).toBe('allowed');
      } else {
        expect(r.status).toBe(403);
        expect(r.record.role).toBe('user');
        expect(r.record.outcome).toBe('forbidden');
      }
    }
  }, 15_000);

  it('Decision 5: fact_wrong writes to desk flag log ONLY while local_desk.report_live is OFF, and writes public.game_reports ONLY when ON', async () => {
    await seedPreparedCard('ge', Q_GE_TR_ID);

    // Default: local_desk.report_live = false -> ZERO public.game_reports row!
    const offRes = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: 'Wrong year' },
      actor1,
    );
    expect(offRes.hardStop).toBe(true);
    expect(offRes.reportedToCheckLine).toBe(false);
    expect(await sql`SELECT id FROM public.game_reports WHERE item_id = ${Q_GE_TR_ID}`).toHaveLength(0);
    expect(await sql`SELECT id FROM harness.local_desk_fact_flags WHERE decision_id = ${offRes.decisionId}::uuid`).toHaveLength(1);

    // Undo cleanly, flip local_desk.report_live = true -> NOW writes public.game_reports
    await localDesk.undoDecision(offRes.decisionId, actor1);
    await sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'local_desk.report_live'`;

    const onRes = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: 'Wrong year live' },
      actor1,
    );
    expect(onRes.reportedToCheckLine).toBe(true);
    expect(await sql`SELECT id FROM public.game_reports WHERE id = ${onRes.reportId}::uuid`).toHaveLength(1);
  });

  it('Decision 7: Undo restores exact prior state when unchanged, and refuses with 409 "Changed since, not undone." if any row changed', async () => {
    await seedPreparedCard('ge', Q_GE_TR_ID);
    await seedPreparedCard('tr', Q_GE_TR_ID, { outAt: new Date(Date.now() - 86_400_000).toISOString() });
    await sql`
      INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, note, seen)
      VALUES ('moneyDrop', ${Q_GE_TR_ID}::uuid, 'b', '', true, 'blind readers: gpt', 'solved blind', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')`;

    const rev = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: 'Bad fact' },
      actor1,
    );
    expect(rev.removedMarkets).toEqual(['ge']);

    // Other editor cannot undo
    await expect(localDesk.undoDecision(rev.decisionId, actor2)).rejects.toThrow(/only undo your own/i);

    // Clean undo restores GE + prior GPT check, leaves TR withdrawn!
    const undone = await localDesk.undoDecision(rev.decisionId, actor1);
    expect(undone.undone).toBe(true);
    expect(undone.restoredMarkets).toEqual(['ge']);
    const [gptCheck] = await sql<Array<{ checked_by: string; passed: boolean }>>`
      SELECT checked_by, passed FROM harness.home_item_checks WHERE challenge_type = 'moneyDrop' AND question_id = ${Q_GE_TR_ID}::uuid AND point = 'b' AND market = ''`;
    expect(gptCheck).toEqual({ checked_by: 'blind readers: gpt', passed: true });

    // Now test Decision 7: mark Good, then simulate a newer edit to content_marks -> Undo MUST refuse!
    const goodRev = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, Q_GE_TR_ID) },
      actor1,
    );
    await sql`
      UPDATE harness.content_marks
         SET note = 'edited later', marked_at = marked_at + interval '5 seconds'
       WHERE game = 'local-moneyDrop' AND shelf = 'home:ge' AND item_id = ${Q_GE_TR_ID} AND member_id = ${EDITOR_1_ID}`;

    await expect(localDesk.undoDecision(goodRev.decisionId, actor1)).rejects.toThrow(/Changed since, not undone/i);

    // Newer mark stayed untouched!
    const [stillThere] = await sql<Array<{ note: string }>>`
      SELECT note FROM harness.content_marks WHERE game = 'local-moneyDrop' AND shelf = 'home:ge' AND item_id = ${Q_GE_TR_ID} AND member_id = ${EDITOR_1_ID}`;
    expect(stillThere?.note).toBe('edited later');
  });

  it('orders and ideas are shut until somebody opens them, for editors and for admins', async () => {
    const wants = { game: 'moneyDrop', market: 'ge', count: 1, difficulty: 'mixed', topic: '', requestKey: '00000000-0000-4000-8000-00000000f101' } as const;
    for (const actor of [actor1, { ...actor1, isAdmin: true }]) {
      expect(await localDesk.read(actor)).toMatchObject({ canOrder: false, makers: [], ideas: [], reportsLive: false, selectedGame: null });
      await expect(localDesk.createOrder(wants, actor)).rejects.toThrow(/not open yet/i);
      await expect(localDesk.confirmIdea(wants.requestKey, {}, actor)).rejects.toThrow(/not open yet/i);
    }
    expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(0);
  });

  it('Decisions 6A, 6B, 6D: refuses duplicate decision with 409 "Already done.", returns 0 for finished countries, and derives shortages live from inventory counters', async () => {
    // 6D: Start with exactly 30 easy questions in GE moneyDrop (zero shortage!)
    await seedPreparedCard('ge', Q_GE_TR_ID, { difficulty: 'easy', allPassed: true, summarySoft: 30 });
    await seedPreparedCard('tr', Q_OTHER_ID, { difficulty: 'easy', allPassed: false, summarySoft: 1 });

    const before = await localDesk.read(actor1, { country: 'ge' });
    expect(before.needs.find((n) => n.country === 'ge' && n.game === 'moneyDrop')).toBeUndefined();
    expect(before.reviewCountsByCountry).toMatchObject({ ge: 1, tr: 1, es: 0, it: 0, uk: 0, fr: 0, de: 0, br: 0 });

    // 6D: Withdraw 1 easy question (fact_wrong) -> shortage IMMEDIATELY becomes 1 (29 of 30)!
    // 6B: And GE finished its last pending card -> reviewCountsByCountry explicitly returns ge: 0!
    const withdrawn = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: 'Wrong year' },
      actor1,
    );
    expect(withdrawn.reviewCountsByCountry).toMatchObject({ ge: 0, tr: 1, es: 0, br: 0 });
    expect(withdrawn.reviewedToday).toBe(1);
    // Rule 2: review returns the complete fresh desk view for its country (needs already updated to count: 1!)
    expect(withdrawn.desk.selectedCountry).toBe('ge');
    expect(withdrawn.desk.reviewQueue).toHaveLength(0);
    expect(withdrawn.desk.needs.find((n) => n.country === 'ge' && n.game === 'moneyDrop')).toMatchObject({
      have: 29,
      target: 30,
      count: 1,
    });

    // 6D: Undo -> complete fresh desk view immediately removes the shortage back to 0 and restores the card!
    const undone = await localDesk.undoDecision(withdrawn.decisionId, actor1);
    expect(undone.market).toBe('ge');
    expect(undone.reviewCountsByCountry).toMatchObject({ ge: 1, tr: 1, es: 0 });
    expect(undone.desk.selectedCountry).toBe('ge');
    expect(undone.desk.reviewQueue).toHaveLength(1);
    expect(undone.desk.needs.find((n) => n.country === 'ge' && n.game === 'moneyDrop')).toBeUndefined();

    // 6A: Decide Good once, then try deciding the SAME card again -> 409 "Already done." (never double-counted!)
    const first = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, Q_GE_TR_ID) },
      actor1,
    );
    expect(first.reviewedToday).toBe(1);
    await expect(
      localDesk.review(Q_GE_TR_ID, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, Q_GE_TR_ID) }, actor1),
    ).rejects.toThrow(/Already done/i);
    const checkCount = await localDesk.read(actor1, { country: 'ge' });
    expect(checkCount.reviewedToday).toBe(1);
  });

  it('Decision 7 regressions: refuses Undo when HQ settles the mark between decision & undo, OR when a touched daily_home_items row is missing', async () => {
    await seedPreparedCard('ge', Q_GE_TR_ID);

    // 7A: Tato marks bad -> HQ admin settles the mark (marked_at unchanged, settled_by/settled_at set) -> Undo MUST refuse!
    const badDec = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'too_hard', note: 'Too obscure' },
      actor1,
    );
    const [markRow] = await sql<Array<{ id: string }>>`
      SELECT id FROM harness.content_marks
       WHERE game = 'local-moneyDrop' AND shelf = 'home:ge' AND item_id = ${Q_GE_TR_ID} AND member_id = ${EDITOR_1_ID}`;
    expect(markRow?.id).toBeTruthy();

    await marks.settle(markRow!.id, true, HQ_ADMIN_ID);

    await expect(localDesk.undoDecision(badDec.decisionId, actor1)).rejects.toThrow(/Changed since, not undone/i);

    // Settlement stays intact
    const [settled] = await sql<Array<{ settled_by: string | null; settled_at: Date | null }>>`
      SELECT settled_by, settled_at FROM harness.content_marks WHERE id = ${markRow!.id}::uuid`;
    expect(settled?.settled_by).toBe('HQ Admin');
    expect(settled?.settled_at).not.toBeNull();

    // 7B: Missing daily_home_items row between fact_wrong decision and Undo -> Undo MUST refuse and NOT restore card/summary!
    await seedPreparedCard('tr', Q_OTHER_ID);
    const fwDec = await localDesk.review(
      Q_OTHER_ID,
      { game: 'moneyDrop', market: 'tr', action: 'not_good', reason: 'fact_wrong', note: 'Wrong club' },
      actor1,
    );
    await sql`DELETE FROM daily_home_items WHERE challenge_type = 'moneyDrop' AND market = 'tr' AND question_id = ${Q_OTHER_ID}::uuid`;

    await expect(localDesk.undoDecision(fwDec.decisionId, actor1)).rejects.toThrow(/Changed since, not undone/i);

    // Card stayed withdrawn and summary stayed at 0
    const [stillOut] = await sql<Array<{ out_at: Date | null }>>`
      SELECT out_at FROM harness.local_desk_cards WHERE challenge_type = 'moneyDrop' AND market = 'tr' AND question_id = ${Q_OTHER_ID}::uuid`;
    expect(stillOut?.out_at).not.toBeNull();
    const [sumRow] = await sql<Array<{ items_total: number }>>`
      SELECT items_total FROM harness.local_desk_summaries WHERE market = 'tr' AND game = 'moneyDrop'`;
    expect(sumRow?.items_total).toBe(0);
  });

  it('Failed-items filter: default queue serves ONLY open/ready items first; failed items appear ONLY behind filter=failed with their reason', async () => {
    await seedPreparedCard('ge', Q_GE_TR_ID, { sortOrder: 1 });
    await sql`
      INSERT INTO daily_home_items (challenge_type, market, question_id, why)
      VALUES ('moneyDrop', 'ge', ${Q_OTHER_ID}::uuid, 'Failed local item')
      ON CONFLICT (challenge_type, market, question_id) DO NOTHING`;
    await sql`
      INSERT INTO harness.local_desk_cards (
        challenge_type, market, question_id, difficulty, sort_order, all_passed, has_failed,
        blocked_reason, blocked_reason_ka, preview_en, preview_ka, proof, checks, live_for_all
      )
      VALUES (
        'moneyDrop', 'ge', ${Q_OTHER_ID}::uuid, 'medium', 2, false, true,
        'Failed automatic check (d): almost the same question',
        'ავტომატური შემოწმება ჩავარდა (d)',
        ${sql.json(SAMPLE_PREVIEW)}, ${sql.json(SAMPLE_PREVIEW)},
        ${sql.json({ quote: 'Invented proof', sourceTitle: 'Local record', sourceUrl: '' })},
        ${sql.json([{ key: 'd', state: 'failed', detail: 'almost the same question' }])},
        true
      )
      ON CONFLICT (market, challenge_type, question_id) DO UPDATE SET has_failed = true`;

    // Default read (`filter = 'open'`): returns ONLY the open card, exposes failedTotal = 1 behind filter
    const openView = await localDesk.read(actor1, { country: 'ge' });
    expect(openView.filter).toBe('open');
    expect(openView.reviewTotal).toBe(1);
    expect(openView.failedTotal).toBe(1);
    expect(openView.failedCountsByCountry.ge).toBe(1);
    expect(openView.reviewQueue.map((c) => c.id)).toEqual([Q_GE_TR_ID]);

    // Behind the filter (`filter = 'failed'`): returns ONLY the failed card with its reason
    const failedView = await localDesk.read(actor1, { country: 'ge', filter: 'failed' });
    expect(failedView.filter).toBe('failed');
    expect(failedView.reviewTotal).toBe(1);
    expect(failedView.openTotal).toBe(1);
    expect(failedView.failedTotal).toBe(1);
    expect(failedView.reviewQueue.map((c) => c.id)).toEqual([Q_OTHER_ID]);
    expect(failedView.reviewQueue[0]?.blockedReason).toContain('almost the same question');
    expect(failedView.reviewQueue[0]?.checks[0]).toMatchObject({ key: 'd', state: 'failed' });
  });

  it('Post-commit refresh failure: review stays saved and returns desk=null + refreshFailed=true (never throws 500)', async () => {
    await seedPreparedCard('ge', Q_GE_TR_ID, { sortOrder: 1 });
    const spyRead = vi.spyOn(localDesk, 'read').mockRejectedValueOnce(new Error('transient read error'));
    try {
      const res = await localDesk.review(
        Q_GE_TR_ID,
        { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, Q_GE_TR_ID) },
        actor1,
      );
      expect(res.decisionId).toBeTruthy();
      expect(res.desk).toBeNull();
      expect(res.refreshFailed).toBe(true);
      // Decision is genuinely committed in DB
      expect(await sql`SELECT id FROM harness.local_desk_decisions WHERE id = ${res.decisionId}::uuid`).toHaveLength(1);
    } finally {
      spyRead.mockRestore();
    }
  });

  it('Admin-only local desk editors API: enforces confirmed Supabase ownership (rejects unconfirmed linked account, stale public email, unlinked auth owner, two auth matches, contradictions, guest/bot/banned/deleted/admin), marks unverified list emails, handles parallel switch-off, preserves role/coins, audits, and revokes on next request', async () => {
    // Ensure Supabase auth.users has email, email_confirmed_at, and last_sign_in_at columns in the test DB.
    await sql`ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email text`;
    await sql`ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz`;
    await sql`ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS last_sign_in_at timestamptz`;

    const linkSupabase = async (
      authId: string,
      userId: string,
      authEmail: string,
      identityEmail: string | null = authEmail,
      confirmed = true,
    ) => {
      await sql`
        INSERT INTO auth.users (id, email, email_confirmed_at, last_sign_in_at)
        VALUES (${authId}::uuid, ${authEmail}, ${confirmed ? sql`now()` : null}, now())
        ON CONFLICT (id) DO UPDATE
           SET email = EXCLUDED.email,
               email_confirmed_at = EXCLUDED.email_confirmed_at,
               last_sign_in_at = EXCLUDED.last_sign_in_at`;
      await sql`
        INSERT INTO public.user_identities (user_id, provider, subject, email)
        VALUES (${userId}::uuid, 'supabase', ${authId}, ${identityEmail})
        ON CONFLICT (provider, subject) DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email`;
    };

    // 1. Local editor MUST get 403 on all three admin-only endpoints
    const edGet = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk-editors', token: 'tok-editor' });
    expect(edGet.status).toBe(403);

    const edPost = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-editor',
      body: { email: 'plain-player@example.invalid' },
    });
    expect(edPost.status).toBe(403);

    const edDel = await guarded.send({
      method: 'DELETE',
      path: `/api/v1/admin/harness/local-desk-editors/${EDITOR_2_ID}`,
      token: 'tok-editor',
    });
    expect(edDel.status).toBe(403);

    // 2. Completely unknown email -> 404 "Ask this person to sign in to Quizball once, then try again."
    const unknownRes = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: 'never-signed-in@example.invalid' },
    });
    expect(unknownRes.status).toBe(404);
    expect(JSON.stringify(unknownRes.body)).toContain('Ask this person to sign in to Quizball once, then try again.');

    // 3. Stale public.users.email / user_identities.email with NO current auth.users match -> MUST REFUSE (409)!
    const staleUserId = '00000000-0000-4000-8000-00000000b301';
    const staleAuthId = '00000000-0000-4000-8000-00000000a301';
    await sql`
      INSERT INTO public.users (id, email, nickname, role)
      VALUES (${staleUserId}::uuid, 'old-email@example.invalid', 'Stale User', 'user')
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`;
    // User changed their Supabase email to new-email@example.invalid, leaving old-email stale in public tables:
    await linkSupabase(staleAuthId, staleUserId, 'new-email@example.invalid', 'old-email@example.invalid');
    const staleRes = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: 'old-email@example.invalid' },
    });
    expect(staleRes.status).toBe(409);

    // 4. Email now owned by a NEW confirmed Supabase auth.users account WITHOUT a Quizball identity -> MUST REFUSE (404), NEVER grant to staleUserId!
    const newOwnerAuthId = '00000000-0000-4000-8000-00000000a302';
    await sql`
      INSERT INTO auth.users (id, email, email_confirmed_at, last_sign_in_at)
      VALUES (${newOwnerAuthId}::uuid, 'old-email@example.invalid', now(), now())
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, email_confirmed_at = EXCLUDED.email_confirmed_at`;
    const unlinkedRes = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: 'old-email@example.invalid' },
    });
    expect(unlinkedRes.status).toBe(404);
    expect(JSON.stringify(unlinkedRes.body)).toContain('Ask this person to sign in to Quizball once, then try again.');
    expect(await sql`SELECT 1 FROM harness.local_desk_editors WHERE user_id = ${staleUserId}::uuid`).toHaveLength(0);

    // 4b. Linked Quizball account whose Supabase email is NOT confirmed (email_confirmed_at IS NULL) -> MUST REFUSE (422)!
    const unconfUserId = '00000000-0000-4000-8000-00000000b307';
    const unconfAuthId = '00000000-0000-4000-8000-00000000a307';
    const unconfEmail = 'unconfirmed-linked@example.invalid';
    await sql`
      INSERT INTO public.users (id, email, nickname, role)
      VALUES (${unconfUserId}::uuid, ${unconfEmail}, 'Unconfirmed User', 'user')
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`;
    await linkSupabase(unconfAuthId, unconfUserId, unconfEmail, unconfEmail, false);
    const unconfRes = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: unconfEmail },
    });
    expect(unconfRes.status).toBe(422);
    expect(JSON.stringify(unconfRes.body)).toContain('This person has not confirmed their email yet.');
    expect(await sql`SELECT 1 FROM harness.local_desk_editors WHERE user_id = ${unconfUserId}::uuid`).toHaveLength(0);

    // 5. Two auth.users matches for the same email (even if only one is confirmed!) -> counts ALL matches first and MUST REFUSE (409)!
    const twoAuth1 = '00000000-0000-4000-8000-00000000a303';
    const twoAuth2 = '00000000-0000-4000-8000-00000000a304';
    const twoAuthEmail = 'two-auth@example.invalid';
    await sql`
      INSERT INTO auth.users (id, email, email_confirmed_at, last_sign_in_at)
      VALUES (${twoAuth1}::uuid, ${twoAuthEmail}, now(), now()), (${twoAuth2}::uuid, ${twoAuthEmail}, NULL, now())
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, email_confirmed_at = EXCLUDED.email_confirmed_at`;
    const twoAuthRes = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: twoAuthEmail },
    });
    expect(twoAuthRes.status).toBe(409);

    // 6. Contradiction: auth.users -> targetUser, while ANOTHER Quizball account still holds that email in public.users -> MUST REFUSE (409)!
    const contraUser1 = '00000000-0000-4000-8000-00000000b305';
    const contraUser2 = '00000000-0000-4000-8000-00000000b306';
    const contraAuth = '00000000-0000-4000-8000-00000000a305';
    const contraEmail = 'contra@example.invalid';
    await sql`
      INSERT INTO public.users (id, email, nickname, role)
      VALUES
        (${contraUser1}::uuid, ${contraEmail}, 'Contra One', 'user'),
        (${contraUser2}::uuid, ${contraEmail}, 'Contra Two', 'user')
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`;
    await linkSupabase(contraAuth, contraUser1, contraEmail);
    const contraRes = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: contraEmail },
    });
    expect(contraRes.status).toBe(409);

    // 7. Guest, bot, banned, deleted, pending-deletion, and admin accounts (even with valid Supabase auth!) are ALL refused (422)
    const badUsers = [
      { id: '00000000-0000-4000-8000-00000000b101', authId: '00000000-0000-4000-8000-00000000a101', email: 'guest-ed@example.invalid', extra: 'is_guest = true' },
      { id: '00000000-0000-4000-8000-00000000b102', authId: '00000000-0000-4000-8000-00000000a102', email: 'bot-ed@example.invalid', extra: "is_ai = true, ai_kind = 'persistent'" },
      { id: '00000000-0000-4000-8000-00000000b103', authId: '00000000-0000-4000-8000-00000000a103', email: 'banned-ed@example.invalid', extra: 'is_banned = true' },
      { id: '00000000-0000-4000-8000-00000000b104', authId: '00000000-0000-4000-8000-00000000a104', email: 'deleted-ed@example.invalid', extra: 'is_deleted = true' },
      { id: '00000000-0000-4000-8000-00000000b105', authId: '00000000-0000-4000-8000-00000000a105', email: 'pending-ed@example.invalid', extra: 'pending_deletion_at = now()' },
    ];
    for (const u of badUsers) {
      await sql`
        INSERT INTO public.users (id, email, nickname, role)
        VALUES (${u.id}::uuid, ${u.email}, ${`Bad ${u.id.slice(-4)}`}, 'user')
        ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`;
      await sql.unsafe(`UPDATE public.users SET ${u.extra} WHERE id = '${u.id}'::uuid`);
      await linkSupabase(u.authId, u.id, u.email);
      const res = await guarded.send({
        method: 'POST',
        path: '/api/v1/admin/harness/local-desk-editors',
        token: 'tok-admin',
        body: { email: u.email },
      });
      expect(res.status).toBe(422);
    }

    const adminAuthId = '00000000-0000-4000-8000-00000000a109';
    await linkSupabase(adminAuthId, HQ_ADMIN_ID, 'hq-admin-test@example.invalid');
    const adminSelf = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: 'hq-admin-test@example.invalid' },
    });
    expect(adminSelf.status).toBe(422);

    // 8. Normal case: valid player with current verified Supabase auth email (even when public.users.email differs!)
    const plainAuthId = '00000000-0000-4000-8000-00000000a110';
    const verifiedPlainEmail = 'plain-verified@example.invalid';
    await sql`DELETE FROM harness.local_desk_editors WHERE user_id = ${PLAIN_USER_ID}::uuid`;
    await sql`DELETE FROM public.audit_logs WHERE entity_type = 'local_desk_editor' AND entity_id = ${PLAIN_USER_ID}::uuid`;
    await sql`UPDATE public.users SET coins = 777, role = 'user', email = 'plain-old-public@example.invalid' WHERE id = ${PLAIN_USER_ID}::uuid`;
    await linkSupabase(plainAuthId, PLAIN_USER_ID, verifiedPlainEmail, null);

    const beforeMe = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-plain' });
    expect(beforeMe.status).toBe(403);

    const add1 = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: 'PLAIN-VERIFIED@EXAMPLE.INVALID' },
    });
    expect(add1.status).toBe(201);
    const add1Body = add1.body as { alreadyActive: boolean; editor: { userId: string; email: string } };
    expect(add1Body.alreadyActive).toBe(false);
    expect(add1Body.editor.userId).toBe(PLAIN_USER_ID);
    expect(add1Body.editor.email).toBe(verifiedPlainEmail);

    // Role, coins, and partner_operator_memberships untouched
    const [playerAfter] = await sql<Array<{ role: string; coins: number }>>`
      SELECT role, coins FROM public.users WHERE id = ${PLAIN_USER_ID}::uuid`;
    expect(playerAfter).toEqual({ role: 'user', coins: 777 });
    const [partnerMem] = await sql<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM partner_operator_memberships WHERE user_id = ${PLAIN_USER_ID}::uuid`;
    expect(partnerMem?.cnt).toBe(0);

    // Immediately gains access on next request
    const afterAddMe = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-plain' });
    expect(afterAddMe.status).toBe(200);

    // List displays the current verified Supabase email (NOT the stale public.users.email),
    // and marks any active editor without a confirmed Supabase email as "(not verified)" rather than silently showing stale public email.
    const listRes = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk-editors', token: 'tok-admin' });
    expect(listRes.status).toBe(200);
    const listBody = listRes.body as { items: Array<{ userId: string; email: string | null }> };
    const listedPlain = listBody.items.find((i) => i.userId === PLAIN_USER_ID);
    expect(listedPlain?.email).toBe(verifiedPlainEmail);
    const listedUnverifiedEditor = listBody.items.find((i) => i.userId === EDITOR_1_ID);
    expect(listedUnverifiedEditor?.email).toMatch(/\(not verified\)$/);

    // 9. Second add is harmless (200, alreadyActive: true)
    const add2 = await guarded.send({
      method: 'POST',
      path: '/api/v1/admin/harness/local-desk-editors',
      token: 'tok-admin',
      body: { email: verifiedPlainEmail },
    });
    expect(add2.status).toBe(200);
    expect((add2.body as { alreadyActive: boolean }).alreadyActive).toBe(true);

    // 9b. Parallel switch-off immediately after add commit MUST NOT turn a successful add into an error
    const partnerStaffMod = await import('../../src/modules/partners/partner-staff.service.js');
    const spySignIn = vi.spyOn(partnerStaffMod, 'fetchStaffLastSignIns').mockImplementationOnce(async (ids) => {
      // Simulate another admin switching this editor off right after add()'s transaction commits
      await sql`UPDATE harness.local_desk_editors SET active = false WHERE user_id = ${PLAIN_USER_ID}::uuid`;
      return new Map(ids.map((id) => [id, new Date()]));
    });
    try {
      // (They had everything before, and come back with local questions alone.)
      await sql`UPDATE harness.local_desk_editors SET active = false, goals = true, answers = true WHERE user_id = ${PLAIN_USER_ID}::uuid`;
      const addWithRace = await guarded.send({
        method: 'POST',
        path: '/api/v1/admin/harness/local-desk-editors',
        token: 'tok-admin',
        body: { email: verifiedPlainEmail },
      });
      expect(spySignIn).toHaveBeenCalledTimes(1);
      expect(addWithRace.status).toBe(201);
      expect((addWithRace.body as { editor: { userId: string; email: string } }).editor).toMatchObject({
        userId: PLAIN_USER_ID,
        email: verifiedPlainEmail,
        rights: { desk: true, goals: false, answers: false },
      });
      expect((await sql`SELECT desk, goals, answers FROM harness.local_desk_editors WHERE user_id = ${PLAIN_USER_ID}::uuid`)[0]).toMatchObject({ desk: true, goals: false, answers: false });
      // Confirm the parallel switch-off actually took effect while add() still succeeded
      const [postRaceRow] = await sql<Array<{ active: boolean }>>`
        SELECT active FROM harness.local_desk_editors WHERE user_id = ${PLAIN_USER_ID}::uuid`;
      expect(postRaceRow?.active).toBe(false);
    } finally {
      spySignIn.mockRestore();
      // Restore active = true and remove the extra race audit row before testing step 10 cleanly
      await sql`UPDATE harness.local_desk_editors SET active = true WHERE user_id = ${PLAIN_USER_ID}::uuid`;
      await sql`
        DELETE FROM public.audit_logs
         WHERE id = (
           SELECT id FROM public.audit_logs
            WHERE entity_type = 'local_desk_editor' AND entity_id = ${PLAIN_USER_ID}::uuid AND action = 'local_desk_editor.add'
            ORDER BY created_at DESC LIMIT 1
         )`;
    }

    // 10. Switch off works immediately on the very next request + writes audit row
    const delRes = await guarded.send({
      method: 'DELETE',
      path: `/api/v1/admin/harness/local-desk-editors/${PLAIN_USER_ID}`,
      token: 'tok-admin',
    });
    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ userId: PLAIN_USER_ID, active: false, changed: true });

    const afterOffMe = await guarded.send({ method: 'GET', path: '/api/v1/admin/harness/local-desk/me', token: 'tok-plain' });
    expect(afterOffMe.status).toBe(403);

    const audits = await sql<Array<{ action: string; user_id: string }>>`
      SELECT action, user_id FROM public.audit_logs
       WHERE entity_type = 'local_desk_editor' AND entity_id = ${PLAIN_USER_ID}::uuid
       ORDER BY created_at ASC`;
    expect(audits).toEqual([
      { action: 'local_desk_editor.add', user_id: HQ_ADMIN_ID },
      { action: 'local_desk_editor.disable', user_id: HQ_ADMIN_ID },
    ]);

    // Cleanup extra test rows
    const extraAuthIds = [
      staleAuthId,
      newOwnerAuthId,
      unconfAuthId,
      twoAuth1,
      twoAuth2,
      contraAuth,
      adminAuthId,
      plainAuthId,
      ...badUsers.map((u) => u.authId),
    ];
    const extraUserIds = [staleUserId, unconfUserId, contraUser1, contraUser2, ...badUsers.map((u) => u.id)];
    await sql`DELETE FROM public.user_identities WHERE subject = ANY(${sql.array(extraAuthIds)}::text[])`;
    await sql`DELETE FROM auth.users WHERE id = ANY(${sql.array(extraAuthIds)}::uuid[])`;
    await sql`DELETE FROM public.users WHERE id = ANY(${sql.array(extraUserIds)}::uuid[])`;
    await sql`UPDATE public.users SET email = 'plain-player@example.invalid' WHERE id = ${PLAIN_USER_ID}::uuid`;
  });
});
