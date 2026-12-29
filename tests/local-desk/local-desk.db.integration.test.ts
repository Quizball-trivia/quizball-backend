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
  let setLocalDeskIdeaPlanner: typeof import('../../src/modules/harness/harness.local-desk.js').setLocalDeskIdeaPlanner;
  let marks: typeof import('../../src/modules/harness/harness.marks.js').contentMarks;

  beforeAll(async () => {
    const dbMod = await import('../../src/db/index.js');
    sql = dbMod.sql;
    disconnectDb = dbMod.disconnectDb;
    const deskMod = await import('../../src/modules/harness/harness.local-desk.js');
    localDesk = deskMod.localDesk;
    setLocalDeskIdeaPlanner = deskMod.setLocalDeskIdeaPlanner;
    const marksMod = await import('../../src/modules/harness/harness.marks.js');
    marks = marksMod.contentMarks;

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
      { game: 'moneyDrop', market: 'ge', action: 'good', note: '' },
      actor1,
    );
    expect(first.reviewedToday).toBe(1);
    await expect(
      localDesk.review(Q_GE_TR_ID, { game: 'moneyDrop', market: 'ge', action: 'good', note: '' }, actor1),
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
});
