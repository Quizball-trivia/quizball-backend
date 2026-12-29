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
const Q_RED_ID = '00000000-0000-4000-8000-00000000a102';
const Q_STALE_PROOF_ID = '00000000-0000-4000-8000-00000000a103';

const ALL_12_A = {
  en: 'FC Tarnwick',
  es: 'FC Tarnwick',
  ka: 'ფკ ტარნვიკი',
  tr: 'FC Tarnwick',
  ru: 'ФК Тарнвик',
  pt: 'FC Tarnwick',
  de: 'FC Tarnwick',
  fr: 'FC Tarnwick',
  el: 'ΦΚ Τάρνβικ',
  it: 'FC Tarnwick',
  id: 'FC Tarnwick',
  ar: 'نادي تارنويك',
};

const ALL_12_B = {
  en: 'FC Orvel',
  es: 'FC Orvel',
  ka: 'ფკ ორველი',
  tr: 'FC Orvel',
  ru: 'ФК Орвель',
  pt: 'FC Orvel',
  de: 'FC Orvel',
  fr: 'FC Orvel',
  el: 'ΦΚ Όρβελ',
  it: 'FC Orvel',
  id: 'FC Orvel',
  ar: 'نادي أورفيل',
};

const PROMPT_12 = {
  en: 'Which club won the 1998 Tarnwick Shield?',
  es: '¿Qué club ganó el Escudo Tarnwick 1998?',
  ka: 'რომელმა კლუბმა მოიგო 1998 წლის ტარნვიკის ფარი?',
  tr: '1998 Tarnwick Kalkanını hangi kulüp kazandı?',
  ru: 'Какой клуб выиграл Щит Тарнвика 1998?',
  pt: 'Qual clube venceu o Escudo Tarnwick de 1998?',
  de: 'Welcher Klub gewann den Tarnwick-Schild 1998?',
  fr: 'Quel club a remporté le Bouclier Tarnwick 1998 ?',
  el: 'Ποιος σύλλογος κέρδισε την Ασπίδα Τάρνβικ το 1998;',
  it: 'Quale club ha vinto lo Scudo Tarnwick 1998?',
  id: 'Klub mana yang memenangi Perisai Tarnwick 1998?',
  ar: 'أي نادٍ فاز بدرع تارنويك عام 1998؟',
};

describeDb('local-desk DB integration (B1, B2, B3, B5, L3, L5, Step 3, Step 4)', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let disconnectDb: typeof import('../../src/db/index.js').disconnectDb;
  let localDesk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let setLocalDeskIdeaPlanner: typeof import('../../src/modules/harness/harness.local-desk.js').setLocalDeskIdeaPlanner;
  let clearLocalEditorCache: typeof import('../../src/modules/harness/local-editor.js').clearLocalEditorCache;
  let seenOf: typeof import('../../src/modules/harness/harness.home-checks.rules.js').seenOf;

  beforeAll(async () => {
    const dbMod = await import('../../src/db/index.js');
    sql = dbMod.sql;
    disconnectDb = dbMod.disconnectDb;
    const deskMod = await import('../../src/modules/harness/harness.local-desk.js');
    localDesk = deskMod.localDesk;
    setLocalDeskIdeaPlanner = deskMod.setLocalDeskIdeaPlanner;
    clearLocalEditorCache = (await import('../../src/modules/harness/local-editor.js')).clearLocalEditorCache;
    seenOf = (await import('../../src/modules/harness/harness.home-checks.rules.js')).seenOf;

    await sql`
      INSERT INTO public.users (id, email, nickname, role)
      VALUES
        (${EDITOR_1_ID}::uuid, 'tato-test@example.invalid', 'Tato Test', 'user'),
        (${EDITOR_2_ID}::uuid, 'other-editor@example.invalid', 'Other Editor', 'user'),
        (${PLAIN_USER_ID}::uuid, 'plain-player@example.invalid', 'Plain Player', 'user')
      ON CONFLICT (id) DO NOTHING`;

    await sql`
      INSERT INTO harness.local_desk_editors (user_id, active, note)
      VALUES
        (${EDITOR_1_ID}::uuid, true, 'test local editor 1'),
        (${EDITOR_2_ID}::uuid, true, 'test local editor 2')
      ON CONFLICT (user_id) DO UPDATE SET active = true`;

    await sql`
      INSERT INTO public.categories (id, slug, name, is_active, market, market_only)
      VALUES (${CAT_ID}::uuid, 'local-desk-test-ge', ${sql.json({ en: 'Test Georgia' })}, true, 'ge', false)
      ON CONFLICT (id) DO NOTHING`;

    const payloadOk = {
      type: 'mcq_single',
      options: [
        { text: ALL_12_A, is_correct: true },
        { text: ALL_12_B, is_correct: false },
      ],
    };

    for (const qId of [Q_GE_TR_ID, Q_RED_ID, Q_STALE_PROOF_ID]) {
      await sql`
        INSERT INTO public.questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
        VALUES (${qId}::uuid, ${CAT_ID}::uuid, 'mcq_single', 'easy', 'published', 'public', true, ${sql.json(PROMPT_12)})
        ON CONFLICT (id) DO NOTHING`;
      await sql`
        INSERT INTO public.question_payloads (question_id, payload)
        VALUES (${qId}::uuid, ${sql.json(payloadOk)})
        ON CONFLICT (question_id) DO NOTHING`;
    }
  });

  beforeEach(async () => {
    clearLocalEditorCache();
    setLocalDeskIdeaPlanner(null);
    await sql`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'local_desk.on'`;
    await sql`UPDATE harness.policies SET value = 'null'::jsonb WHERE key = 'local_desk.agent_seat'`;
    await sql`DELETE FROM harness.local_desk_decisions WHERE editor_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.local_desk_orders WHERE editor_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.local_desk_ideas WHERE editor_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.content_marks WHERE member_id IN (${EDITOR_1_ID}, ${EDITOR_2_ID})`;
    await sql`DELETE FROM public.game_reports WHERE user_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid)`;
    await sql`DELETE FROM harness.home_item_checks WHERE question_id IN (${Q_GE_TR_ID}::uuid, ${Q_RED_ID}::uuid, ${Q_STALE_PROOF_ID}::uuid)`;
    await sql`DELETE FROM daily_home_items WHERE question_id IN (${Q_GE_TR_ID}::uuid, ${Q_RED_ID}::uuid, ${Q_STALE_PROOF_ID}::uuid)`;
    await sql`DELETE FROM hq.members WHERE user_id IN (${EDITOR_1_ID}::uuid, ${EDITOR_2_ID}::uuid, ${PLAIN_USER_ID}::uuid)`;
  });

  afterAll(async () => {
    await disconnectDb();
  });

  const actor1 = { id: EDITOR_1_ID, name: 'Tato Test', role: 'local_editor' };
  const actor2 = { id: EDITOR_2_ID, name: 'Other Editor', role: 'local_editor' };

  it('B1: local_editor opens ONLY /local-desk endpoints, gets 403 on every other admin route, and never creates hq.members', async () => {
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
      // Allowed: Local Desk read
      const deskRes = await request(app)
        .get('/api/v1/admin/harness/local-desk?country=ge')
        .set('Authorization', 'Bearer tok-editor');
      expect(deskRes.status).toBe(200);

      // Plain user gets 403 on Local Desk
      const plainDeskRes = await request(app)
        .get('/api/v1/admin/harness/local-desk')
        .set('Authorization', 'Bearer tok-plain');
      expect(plainDeskRes.status).toBe(403);

      // B1: EVERY other admin / HQ / CMS route returns 403 for local_editor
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

      // B1: ZERO hq.members row was auto-created for local_editor
      const hqRows = await sql`SELECT id FROM hq.members WHERE user_id = ${EDITOR_1_ID}::uuid`;
      expect(hqRows).toHaveLength(0);
    } finally {
      spyAuth.mockRestore();
      spyUser.mockRestore();
    }
  });

  it('B2 & B3: fact_wrong withdraws local items, reports to public.game_reports, and Undo restores exact prior check and ONLY withdrawn markets', async () => {
    const payload = {
      type: 'mcq_single',
      options: [
        { text: ALL_12_A, is_correct: true },
        { text: ALL_12_B, is_correct: false },
      ],
    };
    const seenB = seenOf('b', { id: Q_GE_TR_ID, difficulty: 'easy', prompt: PROMPT_12, payload })!;

    // Seed: active in GE, ALREADY independently withdrawn in TR!
    await sql`
      INSERT INTO daily_home_items (challenge_type, market, question_id, why, out_at)
      VALUES
        ('moneyDrop', 'ge', ${Q_GE_TR_ID}::uuid, 'GE Tarnwick', NULL),
        ('moneyDrop', 'tr', ${Q_GE_TR_ID}::uuid, 'TR Tarnwick', now() - interval '2 days')`;

    // Seed: existing second-reader point-b check (passed by GPT)
    await sql`
      INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, note, seen)
      VALUES ('moneyDrop', ${Q_GE_TR_ID}::uuid, 'b', '', true, 'blind readers: gpt', 'solved blind', ${seenB})`;

    // Mark fact_wrong on GE
    const rev = await localDesk.review(
      Q_GE_TR_ID,
      { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: 'Wrong year 1998' },
      actor1,
    );
    expect(rev.hardStop).toBe(true);
    expect(rev.decisionId).toBeTruthy();
    expect(rev.removedMarkets).toEqual(['ge']);
    expect(rev.reportedToCheckLine).toBe(true);
    expect(rev.reportId).toBeTruthy();

    // Verify B2: public.game_reports has the report with editor + reason
    const [rep] = await sql<Array<{ game: string; shelf: string; item_id: string; kind: string; comment: string; user_id: string }>>`
      SELECT game, shelf, item_id, kind, comment, user_id FROM public.game_reports WHERE id = ${rev.reportId}::uuid`;
    expect(rep).toMatchObject({
      game: 'ranked',
      shelf: 'bank',
      item_id: Q_GE_TR_ID,
      kind: 'question_wrong',
      user_id: EDITOR_1_ID,
    });
    expect(rep!.comment).toContain('Tato Test');
    expect(rep!.comment).toContain('Wrong year 1998');

    // Verify B3: another editor CANNOT undo editor 1's decision
    await expect(localDesk.undoDecision(rev.decisionId, actor2)).rejects.toThrow(/only undo your own/i);

    // Editor 1 undoes by immutable decisionId
    const undo = await localDesk.undoDecision(rev.decisionId, actor1);
    expect(undo.undone).toBe(true);
    expect(undo.restoredMarkets).toEqual(['ge']);

    // Verify B3: GE is restored (out_at IS NULL), TR STAYS independently withdrawn (out_at IS NOT NULL)!
    const itemsAfter = await sql<Array<{ market: string; out_at: Date | null }>>`
      SELECT market, out_at FROM daily_home_items WHERE challenge_type = 'moneyDrop' AND question_id = ${Q_GE_TR_ID}::uuid ORDER BY market`;
    expect(itemsAfter.find((r) => r.market === 'ge')?.out_at).toBeNull();
    expect(itemsAfter.find((r) => r.market === 'tr')?.out_at).not.toBeNull();

    // Verify B3: previous GPT point-b check is RESTORED verbatim!
    const [checkAfter] = await sql<Array<{ passed: boolean; checked_by: string; note: string }>>`
      SELECT passed, checked_by, note FROM harness.home_item_checks
       WHERE challenge_type = 'moneyDrop' AND question_id = ${Q_GE_TR_ID}::uuid AND point = 'b' AND market = ''`;
    expect(checkAfter).toMatchObject({ passed: true, checked_by: 'blind readers: gpt', note: 'solved blind' });

    // Unread game_reports row was cleaned up
    const reportsAfter = await sql`SELECT id FROM public.game_reports WHERE id = ${rev.reportId}::uuid`;
    expect(reportsAfter).toHaveLength(0);
  });

  it('B5, L3 & L5: Georgian Good does not hide Turkish copy, counts are per-country, and stale proof is hidden', async () => {
    await sql`
      INSERT INTO daily_home_items (challenge_type, market, question_id, why)
      VALUES
        ('moneyDrop', 'ge', ${Q_GE_TR_ID}::uuid, 'Shared club in GE'),
        ('moneyDrop', 'tr', ${Q_GE_TR_ID}::uuid, 'Shared club in TR'),
        ('moneyDrop', 'ge', ${Q_STALE_PROOF_ID}::uuid, 'Stale proof item')`;

    // L5: insert a point-a check with a STALE seen hash (different from current text)
    await sql`
      INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, note, url, seen)
      VALUES ('moneyDrop', ${Q_STALE_PROOF_ID}::uuid, 'a', '', true, 'question line', 'OLD QUOTE THAT MUST NOT SHOW', 'https://example.com/old', '00000000000000000000000000000000')`;

    // Before review: GE has 2, TR has 1
    const beforeGe = await localDesk.read(actor1, { country: 'ge' });
    expect(beforeGe.selectedCountry).toBe('ge');
    expect(beforeGe.reviewTotal).toBe(2);
    expect(beforeGe.reviewCountsByCountry.ge).toBe(2);
    expect(beforeGe.reviewCountsByCountry.tr).toBe(1);

    // L5: stale proof must NOT appear
    const staleCard = beforeGe.reviewQueue.find((i) => i.id === Q_STALE_PROOF_ID)!;
    expect(staleCard.proof.quote).not.toContain('OLD QUOTE');
    expect(staleCard.proof.sourceUrl).toBe('');

    // B5: mark Good in GE
    await localDesk.review(Q_GE_TR_ID, { game: 'moneyDrop', market: 'ge', action: 'good', note: '' }, actor1);

    const afterGe = await localDesk.read(actor1, { country: 'ge' });
    const afterTr = await localDesk.read(actor1, { country: 'tr' });
    expect(afterGe.reviewQueue.some((i) => i.id === Q_GE_TR_ID)).toBe(false);
    expect(afterGe.reviewTotal).toBe(1);
    expect(afterGe.reviewedToday).toBe(1);
    // B5: still visible in TR!
    expect(afterTr.reviewQueue.some((i) => i.id === Q_GE_TR_ID)).toBe(true);
    expect(afterTr.reviewTotal).toBe(1);
  });

  it('Step 3 & Step 4: enforces 5/game+country and 20/night order caps, refuses Missing XI, cancels cleanly, and ideas wait for connected seat', async () => {
    // Missing XI honestly refused
    await expect(
      localDesk.createOrder({ game: 'missingXi', market: 'ge', count: 3, difficulty: 'mixed', topic: '' }, actor1),
    ).rejects.toThrow(/no HQ maker/i);

    // Create 5 for moneyDrop/ge (hits per-game+country cap of 5)
    const o1 = await localDesk.createOrder({ game: 'moneyDrop', market: 'ge', count: 5, difficulty: 'easy', topic: 'Test GE' }, actor1);
    expect(o1.state).toBe('queued');
    expect(o1.wanted).toBe(5);

    // 6th item for moneyDrop/ge refused
    await expect(
      localDesk.createOrder({ game: 'moneyDrop', market: 'ge', count: 1, difficulty: 'easy', topic: '' }, actor1),
    ).rejects.toThrow(/max 5/i);

    // Cancel frees cap
    const cancelled = await localDesk.cancelOrder(o1.id, actor1);
    expect(cancelled.state).toBe('cancelled');

    // Fill up to 20 total across 4 game+country pairs (5 each)
    await localDesk.createOrder({ game: 'moneyDrop', market: 'ge', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await localDesk.createOrder({ game: 'countdown', market: 'ge', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await localDesk.createOrder({ game: 'careerPath', market: 'ge', count: 5, difficulty: 'mixed', topic: '' }, actor1);
    await localDesk.createOrder({ game: 'moneyDrop', market: 'tr', count: 5, difficulty: 'mixed', topic: '' }, actor1);

    // 21st item tonight refused
    await expect(
      localDesk.createOrder({ game: 'countdown', market: 'tr', count: 1, difficulty: 'mixed', topic: '' }, actor1),
    ).rejects.toThrow(/max 20/i);

    // Step 4: without connected seat, returns honest "Your agent has no AI account yet"
    const noSeat = await localDesk.createIdea({ prompt: '10 easy questions about Tarnwick league', country: 'ge' }, actor1);
    expect(noSeat.seatConnected).toBe(false);
    expect(noSeat.status).toBe('no_seat');
    expect(noSeat.message).toBe('Your agent has no AI account yet');
  });
});
