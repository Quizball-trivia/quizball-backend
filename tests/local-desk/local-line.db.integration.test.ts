import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { idea, line, noIdeasToday, open, order, throwaway, wipe } from './desk-line.js';
import { ordinaryLine, written } from './local-line.js';

// Orders of the local desk through the ordinary question line: what an order becomes, how its questions stand in the bank, who
// may get one (the gate), and how one is taken out again.

const TEST_DB = process.env.LOCAL_LINE_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const OTHER = { id: '00000000-0000-4000-8000-00000000d002', name: 'Orvel Editor', isAdmin: false };

(TEST_DB ? describe : describe.skip)('local questions by the ordinary line', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let made: ReturnType<typeof ordinaryLine>;

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    made = ordinaryLine(sql);
    await sql`INSERT INTO harness.contracts (mode, version, body, active, created_by) VALUES ('classic', 1, '{}', true, 'test') ON CONFLICT DO NOTHING`.catch(() => undefined);
  });
  const clear = async () => {
    await sql`DELETE FROM public.daily_home_items`;
    await sql`DELETE FROM harness.question_repairs`; await sql`DELETE FROM harness.question_watch`; await sql`DELETE FROM harness.quality_readings`; await sql`DELETE FROM harness.doubt_checks`; await sql`DELETE FROM harness.report_items`; await sql`DELETE FROM game_reports`;
    await sql`DELETE FROM harness.jobs`; await sql`DELETE FROM harness.verdicts`; await sql`DELETE FROM harness.items`; await sql`DELETE FROM harness.briefs`;
    await sql`DELETE FROM question_payloads`; await sql`DELETE FROM questions`;
    await wipe(sql); await open(sql); await noIdeasToday(sql);
    await sql`UPDATE harness.policies SET value = '"wait_for_good"' WHERE key LIKE 'local_desk.gate.%'`;
  };
  beforeEach(clear);
  afterAll(async () => { await clear(); await (await import('../../src/db/index.js')).disconnectDb(); });

  const inBank = async (id: string) => (await sql`SELECT q.status, q.visibility, q.ranked_eligible, c.slug, c.is_active, c.market_only FROM questions q JOIN categories c ON c.id = q.category_id WHERE q.id = ${id}`)[0];
  const openFor = async (id: string, country = 'ge', game = 'moneyDrop') => (await sql<Array<{ yes: boolean }>>`SELECT harness.local_item_open(${game}, ${country}, ${id}::uuid) AS yes`)[0]!.yes;
  const say = (id: string, action: 'good' | 'not_good', who = TATO, reason?: 'fact_wrong' | 'too_hard') => desk.review(id, { game: 'moneyDrop', market: 'ge', action, note: '', ...(reason ? { reason } : {}) } as never, who);
  const gate = (value: unknown, country = 'ge') => sql`INSERT INTO harness.policies (key, value) VALUES (${`local_desk.gate.${country}`}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const one = async (country = 'ge', mark = 'zorp') => (await made.all((await desk.createOrder(order(1, { market: country }), TATO)).id, mark))[0]!;

  describe('an order is an ordinary order', () => {
    it('with its country, game, subject, count and level, and a planner\'s job for each brief', async () => {
      const o = await desk.createOrder(order(5, { difficulty: 'mixed', topic: 'Tarnwick cup finals', note: 'no penalties' }), TATO);
      const briefs = await sql`SELECT b.market, b.for_game, b.local_game, b.difficulty, b.count, b.topic, b.source, b.requested_by, b.mode, c.slug, (SELECT string_agg(j.kind || ' ' || j.agent_slug, ',') FROM harness.jobs j WHERE j.brief_id = b.id) AS jobs
        FROM harness.briefs b JOIN categories c ON c.id = b.category_id WHERE b.order_id = ${o.id} ORDER BY b.difficulty`;
      const same = { market: 'ge', for_game: 'daily-challenges', local_game: 'moneyDrop', topic: 'For players in Georgia: Tarnwick cup finals. The editor adds: no penalties', source: 'request', requested_by: 'Tarn Editor', mode: 'classic', slug: 'local-football-ge', jobs: 'plan content-planner' };
      expect(briefs).toEqual([{ ...same, difficulty: 'easy', count: 3 }, { ...same, difficulty: 'medium', count: 2 }]);
      expect(await sql`SELECT 1 FROM harness.local_desk_jobs WHERE kind <> 'local_ideas'`).toHaveLength(0);
      expect(await line(sql).claim()).toBeUndefined();
      // The longest subject and note there can be.
      await desk.createOrder(order(1, { market: 'uk', topic: 'x'.repeat(300), note: 'y'.repeat(300) }), TATO);
    });

    it('a yes to an idea is one too', async () => {
      const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'tr', 'Tarnwick', ${sql.json({ ...idea(1, 'tr'), game: 'moneyDrop' })}) RETURNING id`;
      const { order: o } = await desk.confirmIdea(id, { count: 2, difficulty: 'medium' }, TATO);
      expect(await sql`SELECT market, difficulty, count, topic FROM harness.briefs WHERE order_id = ${o.id}`).toEqual([{ market: 'tr', difficulty: 'medium', count: 2, topic: 'For players in Turkey: Tarnwick cup finals 1' }]);
      expect((await sql`SELECT status, order_id FROM harness.local_desk_ideas WHERE id = ${id}`)[0]).toEqual({ status: 'ordered', order_id: o.id });
    });

    it('the page says how far it is: waiting, being made, done, and what the checks threw away', async () => {
      const o = await desk.createOrder(order(3), TATO);
      const now = async () => (await desk.read(TATO)).orders.find((x) => x.id === o.id)!;
      expect(await now()).toMatchObject({ stage: 'waiting', ready: 0, waitsFor: null });
      await sql`UPDATE harness.jobs SET error = 'waiting for an account: codex-1: busy' WHERE brief_id IN (SELECT id FROM harness.briefs WHERE order_id = ${o.id})`;
      expect(await now()).toMatchObject({ stage: 'waiting', waitsFor: 'account' });
      await sql`UPDATE harness.jobs SET status = 'running', error = NULL, started_at = now(), lease_owner = 'w', lease_token = gen_random_uuid(), lease_until = now() + interval '9 minutes'`;
      expect(await now()).toMatchObject({ stage: 'making' });
      await sql`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL`;
      const [b] = await made.briefsOf(o.id);
      const [first, second, third] = [await made.write(b!), await made.write(b!), await made.write(b!, 'localized')];
      await made.publish(first, 'zorp');
      await sql`UPDATE harness.items SET stage = 'rejected' WHERE id = ${second.id}`;
      await sql`INSERT INTO harness.verdicts (item_id, item_version, agent_slug, kind, decision) VALUES (${second.id}, 1, 'fact-checker', 'fact', 'reject')`;
      await made.close(o.id);
      expect(await now()).toMatchObject({ stage: 'waiting', ready: 1, refused: { fact: 1 } });
      await sql`UPDATE harness.items SET stage = 'rejected', last_issues = '[{"code": "same-fact"}]' WHERE id = ${third.id}`;
      expect(await now()).toMatchObject({ stage: 'short', ready: 1, wanted: 3, refused: { fact: 1, repeat: 1 } });
      expect((await now()).finishedAt).not.toBeNull();
    });

    it('nothing came: that is said, and an order taken back stops what was not written', async () => {
      const o = await desk.createOrder(order(1), TATO);
      await made.close(o.id);
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'nothing', ready: 0 });
      const p = await desk.createOrder(order(1), TATO);
      await desk.cancelOrder(p.id, TATO);
      expect(await sql`SELECT b.status AS brief, j.status AS job FROM harness.briefs b JOIN harness.jobs j ON j.brief_id = b.id WHERE b.order_id = ${p.id}`).toEqual([{ brief: 'cancelled', job: 'cancelled' }]);
      expect((await desk.read(TATO)).orders.find((x) => x.id === p.id)).toMatchObject({ stage: 'cancelled', canCancel: false });
      const w = await desk.createOrder(order(1), TATO);
      await made.all(w.id, 'zorp');
      await expect(desk.cancelOrder(w.id, TATO)).rejects.toThrow(/written already/);
    });

    it('it stands among all other orders of HQ, and is taken back there too', async () => {
      const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');
      const { orderView } = await import('../../src/modules/harness/harness.country-orders.js');
      const o = await desk.createOrder(order(2, { topic: 'Tarnwick' }), TATO);
      expect((await harnessRepo.orders('ge')).map(orderView)).toMatchObject([{ id: o.id, about: 'Tarnwick', category: 'Local football: Georgia', wanted: 2, status: 'planned' }]);
      await harnessRepo.cancelOrder(o.id, 'Milo');
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'cancelled' });
    });

    it('a worker that does not know local questions is given none', async () => {
      await sql`DELETE FROM harness.worker_skills`;
      await sql`INSERT INTO harness.worker_skills (skill) VALUES ('local_desk:moneyDrop')`;
      await expect(desk.createOrder(order(1), TATO)).rejects.toThrow(/not running/);
    });
  });

  describe('its questions in the bank', () => {
    it('are of the country alone, with its game and a card, in one step', async () => {
      const id = await one();
      expect(await inBank(id)).toEqual({ status: 'published', visibility: 'local', ranked_eligible: false, slug: 'local-football-ge', is_active: false, market_only: true });
      expect(await sql`SELECT challenge_type, market, ready_at IS NOT NULL AS ready, out_at, why FROM daily_home_items WHERE question_id = ${id}`).toEqual([{ challenge_type: 'moneyDrop', market: 'ge', ready: true, out_at: null, why: 'Tarnwick' }]);
      const page = await desk.read(TATO, { country: 'ge' });
      expect(page.reviewQueue).toHaveLength(1);
      expect(page.reviewQueue[0]).toMatchObject({ id, game: 'moneyDrop', level: 'easy', order: { by: 'Tarn Editor', topic: 'Tarnwick' }, previewKa: { expected: 'ka Teo Varga zorp 0', prompt: expect.stringContaining('ka Who') }, previewEn: { options: expect.arrayContaining(['Teo Varga zorp 0']) },
        proof: { quote: 'Teo Varga scored both goals for Tarnwick in the final.', sourceTitle: 'orvel.example', sourceUrl: 'https://www.orvel.example/final' } });
      expect(page.reviewQueue[0]!.checks.every((c) => c.state === 'passed')).toBe(true);
      expect(page.orders[0]).toMatchObject({ stage: 'done', ready: 1 });
    });

    it('a question nobody ordered for a country is everybody\'s, as ever', async () => {
      const [c] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
      for (const market of [null, 'ge']) {
        const [b] = await sql<Array<{ id: string; category_id: string; difficulty: string }>>`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason, source, market, order_id) VALUES ('classic', 1, ${c!.id}, 'easy', 1, 'x', 'request', ${market}, ${market ? randomUUID() : null}) RETURNING id, category_id, difficulty`;
        const item = await made.write(b!);
        expect(await made.publish(item, 'plain')).toBe('live');
        expect(await inBank(item.id)).toMatchObject({ visibility: 'public', ranked_eligible: true, status: 'published' });
        expect(await sql`SELECT 1 FROM daily_home_items WHERE question_id = ${item.id}`).toHaveLength(0);
      }
      const [none] = await sql<Array<{ id: string; version: number }>>`INSERT INTO harness.items (mode, contract_version, category_id, difficulty, payload, stage) VALUES ('classic', 1, ${c!.id}, 'easy', '{}', 'approved') RETURNING id, version`;
      expect(await made.publish(none!, 'free')).toBe('live');
      expect(await inBank(none!.id)).toMatchObject({ visibility: 'public', ranked_eligible: true });
    });

    it('never come out for everybody: not over an ordinary question of the same id, not open to ranked play, not by a form', async () => {
      const o = await desk.createOrder(order(1), TATO);
      const [b] = await made.briefsOf(o.id);
      const item = await made.write(b!);
      await sql`INSERT INTO questions (id, category_id, type, difficulty, prompt) VALUES (${item.id}, ${b!.category_id}, 'mcq_single', 'easy', '{"en": "x"}')`;
      await expect(made.publish(item, 'zorp')).rejects.toThrow(/ordered for one country/);
      const id = await one('tr');
      await expect(sql`UPDATE questions SET ranked_eligible = true WHERE id = ${id}`).rejects.toThrow(/never_ranked/);
      const { questionsService } = await import('../../src/modules/questions/questions.service.js');
      await expect(questionsService.update(id, { visibility: 'public' })).rejects.toThrow(/one country/);
      expect((await inBank(id))!.visibility).toBe('local');
      const { toQuestionResponse } = await import('../../src/modules/questions/questions.schemas.js');
      expect(toQuestionResponse((await questionsService.getById(id)) as never)).toMatchObject({ visibility: 'local' });
      const { createQuestionSchema } = await import('../../src/modules/questions/questions.schemas.js');
      expect(createQuestionSchema.safeParse({ category_id: id, type: 'mcq_single', difficulty: 'easy', visibility: 'local', prompt: { en: 'x' }, payload: written('x').payload }).success).toBe(false);
    });

    it('a release that keeps drafts keeps these too, and nothing is filed for one', async () => {
      const o = await desk.createOrder(order(1), TATO);
      const item = await made.write((await made.briefsOf(o.id))[0]!);
      expect(await made.publish(item, 'zorp', 'draft')).toBe('approved');
      expect(await inBank(item.id)).toMatchObject({ status: 'draft', visibility: 'local' });
      expect(await sql`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
      // The next sweep finishes it.
      const [again] = await sql<Array<{ id: string; version: number }>>`SELECT id, version FROM harness.items WHERE id = ${item.id}`;
      expect(await made.publish(again!, 'zorp')).toBe('live');
      expect(await sql`SELECT 1 FROM harness.local_desk_cards WHERE question_id = ${item.id}`).toHaveLength(1);
    });
  });

  it('the nightly look at older home items leaves them ready while they are in the bank', async () => {
    const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
    const id = await one();
    const ready = async () => (await sql`SELECT ready_at IS NOT NULL AS yes FROM daily_home_items WHERE question_id = ${id}`)[0]!.yes;
    await homeChecks.settle();
    expect(await ready()).toBe(true);
    await sql`UPDATE questions SET status = 'archived' WHERE id = ${id}`;
    await homeChecks.settle();
    expect(await ready()).toBe(false);
  });

  describe('the gate, read in one place', () => {
    it('missing, unknown or broken counts as wait_for_good', async () => {
      const read = async (c: string) => (await sql<Array<{ g: string }>>`SELECT harness.local_gate(${c}) AS g`)[0]!.g;
      expect(await read('ar')).toBe('wait_for_good');
      for (const v of ['spot-check', 'SPOT_CHECK', true, { gate: 'spot_check' }, ['spot_check']]) { await gate(v); expect(await read('ge'), JSON.stringify(v)).toBe('wait_for_good'); }
      await gate('spot_check');
      expect([await read('ge'), await read('tr')]).toEqual(['spot_check', 'wait_for_good']);
    });

    it('wait_for_good: nobody gets it before a person says good, and the last word counts', async () => {
      const id = await one();
      expect(await openFor(id)).toBe(false);
      await say(id, 'good');
      expect([await openFor(id), await openFor(id, 'tr'), await openFor(id, 'ge', 'careerPath')]).toEqual([true, false, false]);
      await say(id, 'not_good', OTHER, 'too_hard');
      expect(await openFor(id)).toBe(false);
    });

    it('spot_check: in after the checks, and out by one word, one doubt or one report that says the fact is wrong', async () => {
      const id = await one();
      await gate('spot_check');
      expect(await openFor(id)).toBe(true);
      const against: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
        ['a doubt of the Question Checker', () => sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${id}, now(), now(), 1)`, () => sql`UPDATE harness.question_watch SET doubts = 0`],
        ['a doubt of the Quality Reader', () => sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, verdict, doubt, model) VALUES ('ranked', 'bank', ${id}, 'x', '[]', 'good', 'another man', 'x')`, () => sql`UPDATE harness.quality_readings SET doubt = ''`],
        ['a report not read yet', () => sql`INSERT INTO game_reports (game, place, context, shelf, item_id, kind, locale) VALUES ('ranked', 'daily', 'x', 'bank', ${id}, 'question_wrong', 'ka')`, () => sql`UPDATE game_reports SET read_at = now()`],
        ['a report that waits', () => sql`INSERT INTO harness.report_items (game, shelf, item_id, kinds, players, first_at, last_at, state) VALUES ('ranked', 'bank', ${id}, '{question_wrong}', 1, now(), now(), 'person')`, () => sql`UPDATE harness.report_items SET state = 'fine'`],
        ['a person\'s bad mark on the question itself', () => sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('ranked', 'bank', ${id}, 'bad', 'Milo', 'milo')`, () => sql`DELETE FROM harness.content_marks WHERE shelf = 'bank'`],
      ];
      for (const [what, happens, settled] of against) {
        await happens(); expect(await openFor(id), what).toBe(false);
        await settled(); expect(await openFor(id), `${what}, settled`).toBe(true);
      }
      // A report that a word is badly translated says nothing of the fact.
      await sql`INSERT INTO game_reports (game, place, context, shelf, item_id, kind, locale) VALUES ('ranked', 'daily', 'y', 'bank', ${id}, 'translation_wrong', 'ka')`;
      expect(await openFor(id)).toBe(true);
      await say(id, 'not_good', TATO, 'too_hard');
      expect(await openFor(id)).toBe(false);
    });

    it('the desk\'s own shelf asks the same gate', async () => {
      const id = randomUUID();
      const q = written('hand');
      await sql`INSERT INTO harness.local_desk_questions (id, country, game, difficulty, state, prompt, options, why_local, writer_maker, writer_model, proof, passage, by_hand) VALUES (${id}, 'ge', 'moneyDrop', 'easy', 'ready', ${sql.json(q.prompt)}, ${sql.json(q.payload.options as never)}, 'x', 'person', 'person',
        ${sql.json({ url: 'https://orvel.example/final', title: 'x', quote: 'Teo Varga scored both goals for Tarnwick.' })}, 'Teo Varga scored both goals for Tarnwick.', ${sql.json({ checks: { source: { state: 'passed' }, blind: { state: 'passed' }, language: { state: 'passed' } } })})`;
      await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, by_hand, difficulty, all_passed, preview_en, preview_ka, proof) VALUES ('moneyDrop', 'ge', ${id}, true, 'easy', true, '{}', '{}', '{}')`;
      const approved = async () => (await sql<Array<{ yes: boolean }>>`SELECT harness.local_desk_approved(${id}) AS yes`)[0]!.yes;
      expect(await approved()).toBe(false);
      await gate('spot_check');
      expect(await approved()).toBe(true);
      await gate('wait_for_good');
      await say(id, 'good');
      expect(await approved()).toBe(true);
    });
  });

  describe('taken out, it is out', () => {
    it('for its country at the desk, and back by an undo', async () => {
      const id = await one();
      await say(id, 'good');
      const wrong = await say(id, 'not_good', OTHER, 'fact_wrong');
      expect(await openFor(id)).toBe(false);
      await gate('spot_check');
      expect(await openFor(id)).toBe(false);
      await desk.undoDecision(wrong.decisionId, OTHER);
      expect(await openFor(id)).toBe(true);
    });

    it('by a person in HQ, and by the Question Checker, which asks about these too', async () => {
      const { questionChecker } = await import('../../src/modules/harness/harness.question-checker.js');
      const id = await one();
      await gate('spot_check');
      const seen = await questionChecker.byHand(id);
      expect(seen).toMatchObject({ can: true, status: 'published' });
      const off = await questionChecker.takeOut(id, 'Milo', seen.version);
      expect([await openFor(id), (await inBank(id))!.status]).toEqual([false, 'archived']);
      await questionChecker.takeBack(id, off.taken!.at, 'Milo');
      expect([await openFor(id), (await inBank(id))!.status]).toEqual([true, 'published']);
      expect((await questionChecker.status()).total).toBe(1);
    });
  });

  it('HQ counts a repeat among them too, and shows them for what they are', async () => {
    const { readBankQuestions } = await import('../../src/modules/harness/harness.repeats.js');
    const { GAME_SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
    const id = await one();
    expect((await readBankQuestions(sql as never)).map((q) => q.id)).toEqual([id]);
    expect(Object.keys(GAME_SHELVES).length).toBeGreaterThan(0);
  });

  it('Kick Off, the rooms, the partners, the shows and the daily makers find nothing to take', async () => {
    const id = await one();
    await say(id, 'good');
    const { rankedBankSql } = await import('../../src/modules/room/room.repo.js');
    // An ordinary question of the same shape is let through by the same rule.
    const [c] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
    const plain: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const q = written(`plain ${i}`);
      const [{ id: other }] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${c!.id}, 'mcq_single', 'easy', 'published', ${sql.json(q.prompt)}) RETURNING id`;
      await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${other}, ${sql.json(q.payload as never)})`;
      plain.push(other);
    }
    const taken = await sql<Array<{ id: string }>>`SELECT q.id FROM questions q JOIN question_payloads qp ON qp.question_id = q.id WHERE ${rankedBankSql(true).open}`;
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.every((q) => plain.includes(q.id))).toBe(true);
    const { addFromBank } = await import('../../src/modules/harness/harness.bank-add.js');
    const { kickOffPoolId } = await import('../../src/modules/room/content-checks.js');
    // Called good by everybody whose word opens Kick Off.
    const [{ copy }] = await sql<Array<{ copy: string }>>`SELECT ${kickOffPoolId(sql`${id}::uuid`)} AS copy`;
    await sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, reasons, models, judged_at) VALUES ('zone_match', ${copy}, md5('x'), 'good', '{}', '{claude-x,gpt-x}', now())`;
    await sql.begin(async (tx) => { await addFromBank(tx as never, { run: '20261231-test' }); });
    expect(await sql`SELECT 1 FROM room_pool WHERE item_id = ${copy}`).toHaveLength(0);
    // The show's source, with every right to use everybody's questions.
    expect(await sql`SELECT 1 FROM questions q WHERE q.id = ${id} AND q.visibility IN ('wl_private', 'public')`).toHaveLength(0);
    const { questionsRepo } = await import('../../src/modules/questions/questions.repo.js');
    expect(JSON.stringify(await questionsRepo.list({ visibility: 'public' }, 1, 50))).not.toContain(id);
    await sql`DELETE FROM content_quality WHERE item_id = ${copy}`;
  });

  it('taken back, nothing under way comes out for everybody, and put in again all is as before', async () => {
    const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
    const shape = async () => JSON.stringify(await db`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d, convalidated FROM pg_constraint WHERE conrelid IN ('harness.local_desk_orders'::regclass, 'harness.briefs'::regclass, 'public.questions'::regclass) ORDER BY 1, 2`)
      + JSON.stringify(await db`SELECT p.oid::regprocedure::text AS f, md5(p.prosrc) AS s FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace ORDER BY 1`);
    try {
      const before = await shape();
      const live = await one();
      const o = await desk.createOrder(order(1, { market: 'tr' }), TATO);
      const half = await made.write((await made.briefsOf(o.id))[0]!);
      await db.unsafe(await file('rollbacks/20261231390200_local_questions_by_the_line_rollback.sql'));
      expect((await db`SELECT stage FROM harness.items WHERE id = ${half.id}`)[0]!.stage).toBe('rejected');
      expect(await made.publish(half, 'zorp')).toBeUndefined();
      await db.unsafe(await file('rollbacks/20261231390000_questions_of_one_country_rollback.sql'));
      expect((await db`SELECT status, visibility FROM questions`)).toEqual([{ status: 'archived', visibility: 'wl_private' }]);
      expect(live).toBeTruthy();
      for (const name of ['20261231390000_questions_of_one_country', '20261231390100_questions_of_one_country_validate', '20261231390200_local_questions_by_the_line']) await db.begin(async (tx) => { await tx.unsafe(await file(`migrations/${name}.sql`)); });
      expect(await shape()).toBe(before);
    } finally { await db.end(); }
  });
});

it('the migrations pass the release runner\'s rules; the bank is locked for a catalog write only, and read in a file of its own', async () => {
  const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
  const file = (name: string) => readFile(new URL(`../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
  const [first, second, third] = [await file('20261231390000_questions_of_one_country'), await file('20261231390100_questions_of_one_country_validate'), await file('20261231390200_local_questions_by_the_line')];
  for (const body of [first, second, third]) expect(classifyMigration(body).nonTransactional).toBe(false);
  expect(first.match(/^ALTER TABLE/gm)).toHaveLength(1);
  expect(first.match(/ADD CONSTRAINT .*/g)!.every((l) => /NOT VALID[;,]$/.test(l))).toBe(true);
  expect(first).toContain("lock_timeout = '2s'");
  expect(second.match(/^ALTER TABLE public\.questions VALIDATE CONSTRAINT/gm)).toHaveLength(2);
  expect(third).not.toMatch(/ALTER TABLE public\./);
});
