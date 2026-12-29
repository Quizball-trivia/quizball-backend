import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DB = process.env.LOCAL_DESK_TEST_DATABASE_URL;
if (TEST_DB) {
  process.env.DATABASE_URL = TEST_DB;
}

const describeDb = TEST_DB ? describe : describe.skip;

const EDITOR_1_ID = '00000000-0000-4000-8000-00000000e101';
const EDITOR_2_ID = '00000000-0000-4000-8000-00000000e102';
const PLAIN_USER_ID = '00000000-0000-4000-8000-00000000e103';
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
  let setLocalDeskIdeaPlanner: typeof import('../../src/modules/harness/harness.local-desk.js').setLocalDeskIdeaPlanner;

  beforeAll(async () => {
    const dbMod = await import('../../src/db/index.js');
    sql = dbMod.sql;
    disconnectDb = dbMod.disconnectDb;
    const deskMod = await import('../../src/modules/harness/harness.local-desk.js');
    localDesk = deskMod.localDesk;
    setLocalDeskIdeaPlanner = deskMod.setLocalDeskIdeaPlanner;

    await sql`
      INSERT INTO public.users (id, email, nickname, role)
      VALUES
        (${EDITOR_1_ID}::uuid, 'tato-test@example.invalid', 'Tato Test', 'user'),
        (${EDITOR_2_ID}::uuid, 'other-editor@example.invalid', 'Other Editor', 'user'),
        (${PLAIN_USER_ID}::uuid, 'plain-player@example.invalid', 'Plain Player', 'user')
      ON CONFLICT (id) DO NOTHING`;

    await sql`
      INSERT INTO public.categories (id, slug, name, is_active, market, market_only)
      VALUES (${CAT_ID}::uuid, 'local-desk-test-ge', ${sql.json({ en: 'Test Georgia' })}, true, 'ge', false)
      ON CONFLICT (id) DO NOTHING`;
  });

  beforeEach(async () => {
    setLocalDeskIdeaPlanner(null);
    await sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'local_desk.on'`;
    await sql`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'local_desk.report_live'`;
    await sql`UPDATE harness.policies SET value = 'null'::jsonb WHERE key = 'local_desk.agent_seat'`;
    await sql`
      INSERT INTO harness.local_desk_editors (user_id, active, note)
      VALUES
        (${EDITOR_1_ID}::uuid, true, 'test local editor 1'),
        (${EDITOR_2_ID}::uuid, true, 'test local editor 2')
      ON CONFLICT (user_id) DO UPDATE SET active = true`;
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
    await disconnectDb();
  });

  const actor1 = { id: EDITOR_1_ID, name: 'Tato Test', isAdmin: false };
  const actor2 = { id: EDITOR_2_ID, name: 'Other Editor', isAdmin: false };

  async function seedPreparedCard(market: string, questionId: string, opts?: { outAt?: string | null; sortOrder?: number }) {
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
        'moneyDrop', ${market}, ${questionId}::uuid, 'easy', ${opts?.sortOrder ?? 1}, false, false,
        ${sql.json(SAMPLE_PREVIEW)}, ${sql.json(SAMPLE_PREVIEW)},
        ${sql.json({ quote: 'Invented proof', sourceTitle: 'Local record', sourceUrl: '' })},
        ${sql.json([{ key: 'b', state: 'passed', detail: 'Passed (gpt)' }])},
        true,
        ${opts?.outAt ? sql`${opts.outAt}::timestamptz` : sql`NULL`}
      )
      ON CONFLICT (market, challenge_type, question_id) DO UPDATE SET out_at = EXCLUDED.out_at`;
    await sql`
      INSERT INTO harness.local_desk_summaries (market, game, places, items_total, items_ready, items_open, items_failed, missing_items)
      VALUES (${market}, 'moneyDrop', 1, 1, 0, 1, 0, 29)
      ON CONFLICT (market, game) DO UPDATE SET items_total = harness.local_desk_summaries.items_total + 1, items_open = harness.local_desk_summaries.items_open + 1`;
  }

  it('Decisions 1-3: ordinary user gets /local-desk/me + /local-desk, 403 on EVERY other admin route, 0 hq.members, and revocation takes effect on the VERY NEXT CLICK', async () => {
    const authMod = await import('../../src/modules/auth/index.js');
    const usersMod = await import('../../src/modules/users/index.js');
    const { routes } = await import('../../src/http/routes/index.js');
    const { errorHandler } = await import('../../src/http/middleware/error-handler.js');

    const app = express();
    app.use(express.json());
    app.use(routes);
    app.use(errorHandler);

    const tokenToUser = new Map<string, { id: string; email: string; role: string; nickname: string }>([
      ['tok-editor', { id: EDITOR_1_ID, email: 'tato-test@example.invalid', role: 'user', nickname: 'Tato Test' }],
      ['tok-plain', { id: PLAIN_USER_ID, email: 'plain-player@example.invalid', role: 'user', nickname: 'Plain Player' }],
    ]);

    const spyAuth = vi.spyOn(authMod, 'getAuthProvider').mockReturnValue({
      verifyToken: async (token: string) => ({ provider: 'supabase', subject: token }),
    } as never);
    const spyUser = vi.spyOn(usersMod.usersService, 'getOrCreateFromIdentity').mockImplementation(async (identity) => {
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

    try {
      // Granted ordinary user -> /local-desk/me returns 200 { localEditor: true }
      const meRes = await request(app).get('/api/v1/admin/harness/local-desk/me').set('Authorization', 'Bearer tok-editor');
      expect(meRes.status).toBe(200);
      expect(meRes.body).toEqual({ localEditor: true, role: 'local_editor' });

      // Granted ordinary user -> /local-desk returns 200
      const deskRes = await request(app).get('/api/v1/admin/harness/local-desk?country=ge').set('Authorization', 'Bearer tok-editor');
      expect(deskRes.status).toBe(200);

      // Plain user without grant -> 403 on BOTH /me and /
      expect((await request(app).get('/api/v1/admin/harness/local-desk/me').set('Authorization', 'Bearer tok-plain')).status).toBe(403);
      expect((await request(app).get('/api/v1/admin/harness/local-desk').set('Authorization', 'Bearer tok-plain')).status).toBe(403);

      // EVERY other admin / HQ / CMS route returns 403 for the granted ordinary user
      for (const [method, url] of [
        ['get', '/api/v1/admin/harness/overview'],
        ['put', '/api/v1/admin/harness/policies/local_desk.on'],
        ['get', '/api/v1/admin/users'],
        ['get', '/api/v1/admin/daily-challenges'],
        ['get', '/api/v1/admin/hq/members'],
        ['get', '/api/v1/admin/stats/overview'],
        ['post', '/api/v1/questions'],
      ] as const) {
        const res = await request(app)[method](url).set('Authorization', 'Bearer tok-editor').send({});
        expect(res.status, `${method.toUpperCase()} ${url} must be 403`).toBe(403);
      }

      // ZERO hq.members created
      expect(await sql`SELECT id FROM hq.members WHERE user_id = ${EDITOR_1_ID}::uuid`).toHaveLength(0);

      // Instant revocation (no cache!): revoke right -> VERY NEXT CLICK returns 403!
      await sql`UPDATE harness.local_desk_editors SET active = false WHERE user_id = ${EDITOR_1_ID}::uuid`;
      expect((await request(app).get('/api/v1/admin/harness/local-desk/me').set('Authorization', 'Bearer tok-editor')).status).toBe(403);
      expect((await request(app).get('/api/v1/admin/harness/local-desk').set('Authorization', 'Bearer tok-editor')).status).toBe(403);
    } finally {
      spyAuth.mockRestore();
      spyUser.mockRestore();
    }
  });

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
      { game: 'moneyDrop', market: 'ge', action: 'good', note: '' },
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

  it('Step 3 & Step 4: enforces 5/game+country and 20/night order caps, refuses Missing XI, cancels cleanly, and ideas wait for connected seat', async () => {
    await expect(
      localDesk.createOrder({ game: 'missingXi', market: 'ge', count: 3, difficulty: 'mixed', topic: '' }, actor1),
    ).rejects.toThrow(/no HQ maker/i);

    const o1 = await localDesk.createOrder({ game: 'moneyDrop', market: 'ge', count: 5, difficulty: 'easy', topic: 'Test GE' }, actor1);
    await expect(
      localDesk.createOrder({ game: 'moneyDrop', market: 'ge', count: 1, difficulty: 'easy', topic: '' }, actor1),
    ).rejects.toThrow(/max 5/i);
    await localDesk.cancelOrder(o1.id, actor1);

    await localDesk.createOrder({ game: 'moneyDrop', market: 'ge', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await localDesk.createOrder({ game: 'countdown', market: 'ge', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await localDesk.createOrder({ game: 'careerPath', market: 'ge', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await localDesk.createOrder({ game: 'moneyDrop', market: 'tr', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await expect(
      localDesk.createOrder({ game: 'countdown', market: 'tr', count: 1, difficulty: 'mixed', topic: '' }, actor1),
    ).rejects.toThrow(/max 20/i);

    const noSeat = await localDesk.createIdea({ prompt: '5 easy Tarnwick questions', country: 'ge' }, actor1);
    expect(noSeat.seatConnected).toBe(false);
    expect(noSeat.message).toBe('Your agent has no AI account yet');
  });
});
