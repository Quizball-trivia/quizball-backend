import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { idea, line, noIdeasToday, open, order, throwaway, wipe, seenOf } from './desk-line.js';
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
  const say = async (id: string, action: 'good' | 'not_good', who = TATO, reason?: 'fact_wrong' | 'too_hard') => desk.review(id, { game: 'moneyDrop', market: 'ge', action, note: '', seen: await seenOf(sql, id), ...(reason ? { reason } : {}) } as never, who);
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

    it('taken back, only what nobody has written yet goes, and it goes on saying what comes', async () => {
      const show = async (id: string) => (await desk.read(TATO)).orders.find((x) => x.id === id)!;
      const o = await desk.createOrder(order(5, { difficulty: 'mixed' }), TATO);
      const [easy, medium] = await made.briefsOf(o.id);
      const items = [await made.write(easy!), await made.write(easy!, 'localized'), await made.write(easy!)];
      await sql`UPDATE harness.briefs SET status = 'done' WHERE id = ${easy!.id}`;
      expect(await desk.cancelOrder(o.id, TATO)).toMatchObject({ state: 'running' });
      expect((await sql`SELECT status FROM harness.briefs WHERE id = ${medium!.id}`)[0]!.status).toBe('cancelled');
      expect(await show(o.id)).toMatchObject({ ready: 0, takenBack: 2, canCancel: false, state: 'running' });
      await made.publish(items[0]!, 'zorp a'); await made.publish(items[2]!, 'zorp b');
      expect(await show(o.id)).toMatchObject({ ready: 2, state: 'running' });
      await sql`UPDATE harness.items SET stage = 'approved' WHERE id = ${items[1]!.id}`;
      await made.publish(items[1]!, 'zorp c');
      expect(await show(o.id)).toMatchObject({ ready: 3, stage: 'done', takenBack: 2 });
      // What was written of a part that is taken back afterwards was written: only the rest counts as taken back, and one that was thrown away leaves the order short.
      await sql`UPDATE harness.briefs SET status = 'cancelled' WHERE id = ${easy!.id}`;
      expect(await show(o.id)).toMatchObject({ ready: 3, stage: 'done', takenBack: 2 });
      await sql`UPDATE harness.items SET stage = 'rejected' WHERE id = ${items[1]!.id}`;
      expect(await show(o.id)).toMatchObject({ ready: 2, stage: 'short', takenBack: 2, wanted: 5 });
      // Taken back whole, it keeps its numbers.
      const whole = await desk.createOrder(order(2, { market: 'es' }), TATO);
      await desk.cancelOrder(whole.id, TATO);
      expect((await sql`SELECT state FROM harness.local_desk_orders WHERE id = ${whole.id}`)[0]!.state).toBe('cancelled');
      expect(await show(whole.id)).toMatchObject({ stage: 'cancelled', state: 'cancelled', wanted: 2, ready: 0, takenBack: 2, canCancel: false });
      // Somebody writes it right now: it is left to finish.
      const p = await desk.createOrder(order(1, { market: 'tr' }), TATO);
      const [b] = await made.briefsOf(p.id);
      await sql`UPDATE harness.jobs SET status = 'done', finished_at = now() WHERE brief_id = ${b!.id}`;
      await sql`INSERT INTO harness.jobs (kind, agent_slug, brief_id, status, started_at, lease_owner, lease_token, lease_until) VALUES ('make', 'content-planner', ${b!.id}, 'running', now(), 'w', gen_random_uuid(), now() + interval '9 minutes')`;
      expect(await show(p.id)).toMatchObject({ stage: 'making', canCancel: false });
      await expect(desk.cancelOrder(p.id, TATO)).rejects.toThrow(/being written/);
    });

    it('HQ\'s own order for the solo games of one country goes to its players alone; one for Kick Off or for everybody is as before', async () => {
      const { hqService } = await import('../../src/modules/hq/index.js');
      const { contentWishes } = await import('../../src/modules/harness/harness.wishes.js');
      const acting = vi.spyOn(hqService, 'actingMember').mockResolvedValue({ kind: 'human', status: 'active', name: 'Milo' } as never);
      const [c] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
      try {
        // Also when a page from before sends a category everybody has.
        const asked = await contentWishes.create({ game: 'daily-challenges', market: 'ge', amount: 40, about: 'Tarnwick cup finals', difficulty: 'mixed', categoryId: c!.id } as never, 'x');
        expect(asked).toMatchObject({ game: 'daily-challenges', market: 'ge', wanted: 40, category: 'Local football: Georgia', by: 'Milo' });
        const briefs = await sql`SELECT b.local_game, b.market, b.difficulty, c.slug FROM harness.briefs b JOIN categories c ON c.id = b.category_id WHERE order_id = ${asked.id} ORDER BY difficulty`;
        expect(briefs).toEqual(['easy', 'medium'].map((difficulty) => ({ local_game: 'moneyDrop', market: 'ge', difficulty, slug: 'local-football-ge' })));
        const item = await made.write((await made.briefsOf(asked.id))[0]!);
        expect(await made.publish(item, 'zorp')).toBe('live');
        expect(await inBank(item.id)).toMatchObject({ visibility: 'local', ranked_eligible: false });
        await gate('spot_check');
        expect([await openFor(item.id), await openFor(item.id, 'tr')]).toEqual([true, false]);
        await expect(contentWishes.create({ game: 'daily-challenges', market: 'gr', amount: 10, about: 'Tarnwick', difficulty: 'easy' } as never, 'x')).rejects.toThrow(/no questions of their own|not found/i);
        const everybody = await contentWishes.create({ game: 'daily-challenges', market: null, amount: 10, about: 'Tarnwick', difficulty: 'easy', categoryId: c!.id } as never, 'x');
        expect(await sql`SELECT local_game, market FROM harness.briefs WHERE order_id = ${everybody.id}`).toEqual([{ local_game: null, market: null }]);
        // Whoever writes the row.
        await expect(sql`UPDATE harness.briefs SET for_game = 'daily-challenges', market = 'ge' WHERE order_id = ${everybody.id}`).rejects.toThrow(/briefs_daily_of_a_country/);
      } finally { acting.mockRestore(); }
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

    it('a question nobody ordered for a country is everybody\'s, as ever, and so is one ordered for a Kick Off category', async () => {
      const [c] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
      for (const [market, game] of [[null, null], ['ge', 'kick-off']] as const) {
        const [b] = await sql<Array<{ id: string; category_id: string; difficulty: string }>>`INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason, source, market, for_game, order_id) VALUES ('classic', 1, ${c!.id}, 'easy', 1, 'x', 'request', ${market}, ${game}, ${market ? randomUUID() : null}) RETURNING id, category_id, difficulty`;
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

    it('while questions are released as drafts one waits, says why, and comes by itself afterwards', async () => {
      const o = await desk.createOrder(order(1), TATO);
      const item = await made.write((await made.briefsOf(o.id))[0]!);
      await made.close(o.id);
      await sql`UPDATE harness.jobs SET status = 'done', finished_at = now()`;
      expect(await made.publish(item, 'zorp', 'draft')).toBeUndefined();
      expect(await sql`SELECT 1 FROM questions WHERE id = ${item.id}`).toHaveLength(0);
      const [waits] = await sql<Array<{ id: string; version: number; stage: string; question_id: string | null; last_issues: unknown }>>`SELECT id, version, stage, question_id, last_issues FROM harness.items WHERE id = ${item.id}`;
      expect(waits).toMatchObject({ stage: 'approved', question_id: null, last_issues: [{ code: 'release-is-draft', message: expect.stringContaining('waits until') }] });
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'waiting', waitsFor: 'drafts' });
      // The worker's next sweep takes it as it stands.
      expect(await made.publish(waits!, 'zorp')).toBe('live');
      expect(await inBank(item.id)).toMatchObject({ status: 'published', visibility: 'local' });
      expect((await sql`SELECT last_issues FROM harness.items WHERE id = ${item.id}`)[0]!.last_issues).toEqual([]);
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'done', waitsFor: null });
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
    // Back in the bank, and after a server from before cleared it: the next night it is ready again. One taken out stays out.
    await sql`UPDATE questions SET status = 'published' WHERE id = ${id}`;
    await homeChecks.settle();
    expect(await ready()).toBe(true);
    await sql`UPDATE daily_home_items SET ready_at = NULL`;
    await homeChecks.settle([randomUUID()]);
    expect(await ready()).toBe(false);
    // In the morning, by itself, once a day.
    expect(await homeChecks.runDue(new Date('2099-03-10T00:59:00Z'))).toBeNull();
    expect(await homeChecks.runDue(new Date('2099-03-10T01:01:00Z'))).not.toBeNull();
    expect(await ready()).toBe(true);
    expect(await homeChecks.runDue(new Date('2099-03-10T02:00:00Z'))).toBeNull();
    await sql`UPDATE daily_home_items SET ready_at = NULL, out_at = now()`;
    await homeChecks.settle();
    expect(await ready()).toBe(false);
  });

  describe('a "good" is for the text the person saw', () => {
    const card = async () => (await desk.read(TATO, { country: 'ge' })).reviewQueue[0];
    const TEXT = 'Who scored twice for Tarnwick in the last final?';
    const changes: Array<[string, (id: string) => Promise<unknown>]> = [
      ['the question', (id) => sql`UPDATE questions SET prompt = prompt || ${sql.json({ en: TEXT })} WHERE id = ${id}`],
      ['only the Georgian', (id) => sql`UPDATE questions SET prompt = prompt || ${sql.json({ ka: 'სხვა' })} WHERE id = ${id}`],
      ['an option', (id) => sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options,3,text,en}', '"Somebody Else"') WHERE question_id = ${id}`],
      ['the right answer', (id) => sql`UPDATE question_payloads SET payload = jsonb_set(jsonb_set(payload, '{options,1,is_correct}', 'false'), '{options,2,is_correct}', 'true') WHERE question_id = ${id}`],
    ];
    it.each(changes)('%s is another one: it waits again, with the new text on its card, and a new good opens it', async (_what, change) => {
      const id = await one();
      const old = (await card())!;
      await say(id, 'good');
      expect([await openFor(id), await card()]).toEqual([true, undefined]);
      await change(id);
      expect(await openFor(id)).toBe(false);
      expect(await desk.waiting(TATO)).toBe(1);
      const now = (await card())!;
      expect(now.textHash).not.toBe(old.textHash);
      expect([now.previewEn, now.previewKa]).not.toEqual([old.previewEn, old.previewKa]);
      const again = await say(id, 'good');
      expect([await openFor(id), await card()]).toEqual([true, undefined]);
      await expect(say(id, 'good')).rejects.toThrow(/Already done/);
      // Undone, what was said of the old text is there again, and opens nothing.
      await desk.undoDecision(again.decisionId, TATO);
      expect([await openFor(id), (await card())!.textHash]).toEqual([false, now.textHash]);
    });

    it('a change nobody sees on the card leaves it as it was: another language, a spelling', async () => {
      const id = await one();
      await say(id, 'good');
      await sql`UPDATE questions SET prompt = prompt || '{"fr": "autre"}' WHERE id = ${id}`;
      await sql`UPDATE question_payloads SET payload = payload || '{"note": "x"}' WHERE question_id = ${id}`;
      expect(await openFor(id)).toBe(true);
    });

    it('a page that still shows the old text cannot say it, a server from before says nothing that opens, and a no stays a no', async () => {
      const id = await one();
      const { textHash } = (await card())!;
      await changes[0]![1](id);
      await expect(desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: textHash }, TATO)).rejects.toThrow(/changed meanwhile/);
      // Nor one that does not say which text it showed. A no and a wish may come from it.
      await expect(desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '' }, TATO)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Reload the page') });
      const { decisionId } = await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'change', note: 'shorter, please' }, TATO);
      await desk.undoDecision(decisionId, TATO);
      const now = (await card())!.textHash;
      await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: now }, TATO);
      expect(await openFor(id)).toBe(true);
      await sql`UPDATE harness.content_marks SET text_seen = NULL`;
      expect([await openFor(id), await desk.waiting(TATO)]).toEqual([false, 1]);
      await gate('spot_check');
      expect(await openFor(id)).toBe(false);
      await gate('wait_for_good');
      await say(id, 'not_good', OTHER, 'too_hard');
      await changes[2]![1](id);
      expect(await openFor(id)).toBe(false);
      expect(await desk.waiting(OTHER)).toBe(1);
      await say(id, 'good', OTHER);
      expect(await openFor(id)).toBe(true);
    });

    it('a card that cannot be written never holds up the change, and opens nothing', async () => {
      const id = await one();
      await say(id, 'good');
      await sql`ALTER TABLE harness.local_desk_cards ADD CONSTRAINT nobody_writes CHECK (preview_en ->> 'prompt' NOT LIKE '%last final%')`;
      try { await changes[0]![1](id); } finally { await sql`ALTER TABLE harness.local_desk_cards DROP CONSTRAINT nobody_writes`; }
      const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
      expect((await sql`SELECT prompt ->> 'en' AS en FROM questions WHERE id = ${id}`)[0]!.en).toBe(TEXT);
      expect([await openFor(id), await desk.waiting(TATO)]).toEqual([false, 0]);
      // The nightly look puts the card right.
      await homeChecks.settle();
      expect((await card())!.previewEn.prompt).toBe(TEXT);
      await say(id, 'good');
      expect(await openFor(id)).toBe(true);
    });

    it('the database and the page make the same card of a question, in every game', async () => {
      const { buildPlayerPreview } = await import('../../src/modules/harness/harness.local-desk.pure.js');
      const both = (en: string, ka?: string) => ({ en, ...(ka === undefined ? {} : { ka }) });
      const payloads: Array<Record<string, unknown>> = [
        written('x').payload,
        { type: 'mcq_single', options: [{ text: both(' Arlan\u00a0', ' '), is_correct: 'true' }, { text: both('') }, { text: both('Teo', 'თეო'), is_correct: true }, 'odd', null] },
        { type: 'mcq_single', options: { a: 1 } },
        { type: 'career_path', clubs: [both('Tarnwick', 'ტარნვიკი'), both('\u3000Orvel\ufeff'), both('')], display_answer: both('Moss') },
        { type: 'missing_xi', team: both('Tarnwick', 'ტარნვიკი'), opponent: both('Orvel'), match_label: both('Final'), slots: [{ name: both('One', 'ერთი') }, { name: both('Two') }, { name: 3 }] },
        { type: 'missing_xi', team: both('Tarnwick'), opponent: both('Orvel'), match_label: both(''), slots: [] },
        { type: 'countdown_list', prompt: both('Clubs of Tarn', 'კლუბები'), answer_groups: [{ display: both('A') }, { display: both('B', 'ბ') }] },
        { type: 'countdown_list', prompt: both(''), answer_groups: null },
        { type: 'other' },
      ];
      const prompt = both('  Which one?\n', 'რომელი?');
      for (const payload of payloads) for (const lang of ['en', 'ka'] as const) {
        const [{ t }] = await sql<Array<{ t: unknown }>>`SELECT harness.local_card_text(${sql.json(prompt)}, ${sql.json(payload as never)}, ${lang}) AS t`;
        expect(t, JSON.stringify([payload, lang])).toEqual(JSON.parse(JSON.stringify(buildPlayerPreview({ id: 'x', difficulty: 'easy', prompt, payload } as never, lang))));
      }
    });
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

    describe('spot_check: the regular checks open it, and only for the text they were made on', () => {
      const FR: Record<string, string> = { fr: 'autre' };
      /** The line's question in the letters of its languages, as the line writes it. */
      const proper = async (mark = 'zorp') => {
        const id = await one('ge', mark);
        const own = { ka: 'ტარნი', ru: 'Тарн', el: 'Ταρν', ar: 'تارن' };
        await sql`UPDATE questions SET prompt = prompt || ${sql.json(own)} WHERE id = ${id}`;
        await sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options}', (SELECT jsonb_agg(jsonb_set(o, '{text}', (o -> 'text') || ${sql.json(own)}) ORDER BY n) FROM jsonb_array_elements(payload -> 'options') WITH ORDINALITY AS x (o, n))) WHERE question_id = ${id}`;
        await sql`UPDATE daily_home_items h SET checked_version = harness.local_version(q.prompt, p.payload) FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = h.question_id AND q.id = ${id}`;
        return id;
      };
      const change = (id: string, more = FR) => sql`UPDATE questions SET prompt = prompt || ${sql.json(more)} WHERE id = ${id}`;
      const looks = async () => (await import('../../src/modules/harness/harness.home-checks.js')).homeChecks.runDue(new Date('2099-04-10T12:00:00Z'));
      /** What the Question Checker writes down when both call this text right. */
      const called = async (id: string, checkers: Array<[string, string]> = [['codex', 'gpt-x'], ['claude', 'claude-x']], verdict = 'ok') => {
        const { contentHash } = await import('../../src/modules/room/content-checks.js');
        const { closedQuestion } = await import('../../src/modules/harness/harness.question-repairs.js');
        const [q] = await sql<Array<Parameters<typeof closedQuestion>[0]>>`SELECT q.category_id, q.prompt, p.payload -> 'options' AS options FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
        for (const [checker, model] of checkers) await sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('bank', ${id}, ${checker}, ${model}, ${contentHash({ ...closedQuestion(q!)! })}, ${verdict}, 'web')
          ON CONFLICT (game, item_id, checker) DO UPDATE SET content_hash = EXCLUDED.content_hash, verdict = EXCLUDED.verdict, model = EXCLUDED.model, checked_at = now()`;
      };
      beforeEach(async () => { await sql`DELETE FROM content_checks WHERE game = 'bank'`; await gate('spot_check'); });

      it('one nobody has read yet is open, and closed the moment any word of it is another one, until both checkers call the new text right', async () => {
        expect(await openFor(await one('ge', 'orvel'))).toBe(true);
        const id = await proper();
        expect(await openFor(id)).toBe(true);
        await called(id);
        await change(id);
        expect(await openFor(id)).toBe(false);
        // What was said of the old text opens nothing, nor does one checker alone, nor two of one opinion.
        await looks();
        expect(await openFor(id)).toBe(false);
        await called(id, [['codex', 'gpt-x']]);
        await looks();
        expect(await openFor(id)).toBe(false);
        await called(id); await called(id, [['claude', 'claude-x']], 'translation');
        await looks();
        expect(await openFor(id)).toBe(false);
        await called(id);
        expect(await openFor(id)).toBe(false);
        await looks();
        expect(await openFor(id)).toBe(true);
        // Another option, and a text with a language missing, which no checker makes good.
        await sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options,3,text,en}', '"Somebody Else"') WHERE question_id = ${id}`;
        expect(await openFor(id)).toBe(false);
        await change(id, { el: '' });
        await called(id); await looks();
        expect(await openFor(id)).toBe(false);
      });

      it('the old text put back is the checked one', async () => {
        const id = await one();
        const [{ prompt }] = await sql<Array<{ prompt: never }>>`SELECT prompt FROM questions WHERE id = ${id}`;
        await change(id);
        await sql`UPDATE questions SET prompt = ${sql.json(prompt)} WHERE id = ${id}`;
        expect(await openFor(id)).toBe(true);
      });

      it('"take it out" closes it at once and for good; a wish for another wording until there is one that passed', async () => {
        const id = await proper();
        await say(id, 'not_good', TATO, 'too_hard');
        expect(await openFor(id)).toBe(false);
        await change(id, { en: 'Who scored both for Tarnwick?' }); await called(id); await looks();
        expect(await openFor(id)).toBe(false);
        const other = await proper('quax');
        await desk.review(other, { game: 'moneyDrop', market: 'ge', action: 'change', note: 'shorter, please' }, TATO);
        expect(await openFor(other)).toBe(false);
        // Not by another French word: nobody has touched what was asked for.
        await change(other); await called(other); await looks();
        expect(await openFor(other)).toBe(false);
        await change(other, { en: 'Who scored both for Tarnwick?' });
        expect(await openFor(other)).toBe(false);
        await called(other); await looks();
        expect(await openFor(other)).toBe(true);
      });

      it('a question of everybody is open for the text its seven points passed, from the first look on', async () => {
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const { seenOf: seen } = await import('../../src/modules/harness/harness.home-checks.rules.js');
        const [c] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
        const q = written('open');
        const letters = JSON.parse(JSON.stringify(q).replace(/"(ka|ru|el|ar)":"[^"]*"/g, (_m, l: string) => `"${l}":"${({ ka: 'ტარნი', ru: 'Тарн', el: 'Ταρν', ar: 'تارن' } as Record<string, string>)[l]}"`)) as typeof q;
        const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${c!.id}, 'mcq_single', 'easy', 'published', ${sql.json(letters.prompt)}) RETURNING id`;
        await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json(letters.payload as never)})`;
        await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why) VALUES ('moneyDrop', 'ge', ${id}, 'x')`;
        const now = async () => (await sql`SELECT q.id, q.difficulty, q.prompt, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`)[0] as never;
        const pass = async () => homeChecks.save(await Promise.all((['a', 'b', 'c', 'd', 'e'] as const).map(async (point) => ({ game: 'moneyDrop', questionId: id, point, passed: true, by: 'reader', url: point === 'a' ? 'https://orvel.example/1' : null, seen: seen(point, await now())!, ...(point === 'c' ? { market: 'ge' } : {}) }))));
        expect(await openFor(id)).toBe(false);
        await pass();
        expect(await openFor(id)).toBe(true);
        // Released before this was written down: the morning's look says it.
        await sql`UPDATE daily_home_items SET checked_version = NULL`;
        expect(await openFor(id)).toBe(false);
        await homeChecks.settle();
        expect(await openFor(id)).toBe(true);
        await sql`UPDATE questions SET prompt = prompt || '{"en": "Who scored both for Tarnwick?"}' WHERE id = ${id}`;
        expect(await openFor(id)).toBe(false);
        await homeChecks.settle();
        expect(await openFor(id)).toBe(false);
        await pass();
        expect(await openFor(id)).toBe(true);
      });

      it('wait_for_good asks as before: a person\'s good is for what the card shows', async () => {
        const id = await one();
        await gate('wait_for_good');
        await say(id, 'good');
        await change(id);
        expect(await openFor(id)).toBe(true);
      });
    });

    it('the desk\'s own shelf asks the same gate', async () => {
      const id = randomUUID();
      const q = written('hand');
      await sql`INSERT INTO harness.local_desk_questions (id, country, game, difficulty, state, prompt, options, why_local, writer_maker, writer_model, proof, passage, by_hand) VALUES (${id}, 'ge', 'moneyDrop', 'easy', 'ready', ${sql.json(q.prompt)}, ${sql.json(q.payload.options as never)}, 'x', 'person', 'person',
        ${sql.json({ url: 'https://orvel.example/final', title: 'x', quote: 'Teo Varga scored both goals for Tarnwick.' })}, 'Teo Varga scored both goals for Tarnwick.', ${sql.json({ checks: { source: { state: 'passed' }, blind: { state: 'passed' }, language: { state: 'passed' } } })})`;
      await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, by_hand, difficulty, all_passed, preview_en, preview_ka, proof)
        SELECT 'moneyDrop', 'ge', ${id}, true, 'easy', true, harness.local_card_text(${sql.json(q.prompt)}, ${sql.json(q.payload as never)}, 'en'), harness.local_card_text(${sql.json(q.prompt)}, ${sql.json(q.payload as never)}, 'ka'), '{}'`;
      const approved = async () => (await sql<Array<{ yes: boolean }>>`SELECT harness.local_desk_approved(${id}) AS yes`)[0]!.yes;
      expect(await approved()).toBe(false);
      await gate('spot_check');
      expect(await approved()).toBe(true);
      await gate('wait_for_good');
      await say(id, 'good');
      expect(await approved()).toBe(true);
    });
  });

  describe('what the page says of a country whose questions go live after the checks', () => {
    const page = (filter: 'open' | 'seen' | 'failed' = 'open', country = 'ge') => desk.read(TATO, { country, filter } as never);
    const ids = (p: Awaited<ReturnType<typeof page>>) => p.reviewQueue.map((c) => c.id);
    const on = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    afterAll(async () => { await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.market.%' OR key LIKE 'local-content.places.%' OR key = 'local-content.on'`; });

    it('nothing waits: they are live, can be called fine, looked at again and taken out at any time, and brought back', async () => {
      const [a, b] = [await one('ge', 'zorp'), await one('ge', 'quax')];
      const turkish = await one('tr');
      expect(await desk.waiting(TATO)).toBe(3);
      expect(await page()).toMatchObject({ gate: 'wait_for_good', openTotal: 2, openCountsByCountry: { ge: 2, tr: 1 } });
      expect(await page()).not.toHaveProperty('live');
      await gate('spot_check');
      expect(await desk.waiting(TATO)).toBe(1);
      const now = await page();
      expect(now).toMatchObject({ gate: 'spot_check', openTotal: 2, reviewTotal: 2, live: { total: 2, seen: 0, held: 0 }, openCountsByCountry: { ge: 0, tr: 1 }, openCountsByGame: { moneyDrop: 2 } });
      expect(now.countries.filter((c) => ['ge', 'tr'].includes(c.code)).map((c) => [c.code, c.gate, c.reviewCount])).toEqual([['ge', 'spot_check', 0], ['tr', 'wait_for_good', 1]]);
      expect(ids(now).sort()).toEqual([a, b].sort());
      expect((await desk.read(TATO)).selectedCountry).toBe('tr');
      // Called fine it stays live and goes to the other list, the one looked at last at its end.
      await say(a, 'good'); await say(b, 'good');
      expect(await page()).toMatchObject({ openTotal: 0, reviewQueue: [], live: { total: 2, seen: 2 } });
      expect(ids(await page('seen'))).toEqual([a, b]);
      await say(a, 'good');
      expect(ids(await page('seen'))).toEqual([b, a]);
      expect([await openFor(a), await openFor(b)]).toEqual([true, true]);
      const out = await say(b, 'not_good', TATO, 'too_hard');
      expect([await openFor(b), await openFor(a)]).toEqual([false, true]);
      expect(await page('seen')).toMatchObject({ live: { total: 1, seen: 1, held: 0 }, reviewTotal: 1 });
      // Out, it is decided once.
      await expect(say(b, 'not_good', TATO, 'too_hard')).rejects.toThrow(/Already done/);
      await desk.undoDecision(out.decisionId, TATO);
      expect(await openFor(b)).toBe(true);
      expect(ids(await page('seen'))).toEqual([b, a]);
      // Elsewhere there is no second list, and a decision is one.
      expect(await page('seen', 'tr')).toMatchObject({ filter: 'open', reviewTotal: 1 });
      await desk.review(turkish, { game: 'moneyDrop', market: 'tr', action: 'good', note: '', seen: await seenOf(sql, turkish, 'tr') }, TATO);
      await expect(desk.review(turkish, { game: 'moneyDrop', market: 'tr', action: 'good', note: '', seen: await seenOf(sql, turkish, 'tr') }, TATO)).rejects.toThrow(/Already done/);
    });

    it('one that is changed, doubted or taken out by somebody is not shown as live', async () => {
      const [a, b, c, d] = [await one('ge', 'zorp'), await one('ge', 'quax'), await one('ge', 'tarn'), await one('ge', 'orvel')];
      await gate('spot_check');
      await sql`UPDATE questions SET prompt = prompt || '{"fr": "autre"}' WHERE id = ${a}`;
      await sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${b}, now(), now(), 1)`;
      await say(c, 'not_good', OTHER, 'too_hard');
      expect(await page()).toMatchObject({ openTotal: 1, live: { total: 1, seen: 0, held: 2 } });
      expect(ids(await page())).toEqual([d]);
    });

    it('says whether players of the country get them at all', async () => {
      const live = async () => (await page()).countries.find((c) => c.code === 'ge')!.ownerLive;
      expect(await live()).toBe(false);
      await on('local-content.on', true); await on('local-content.market.ge.on', true);
      expect(await live()).toBe(false);
      await on('local-content.places.money-drop', 1);
      expect(await live()).toBe(true);
      await on('local-content.on', false);
      expect(await live()).toBe(false);
    });

    it('an idea waits for a yes, whatever the gate', async () => {
      await gate('spot_check');
      expect(await desk.waiting(TATO)).toBe(0);
      await sql`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'tr', 'Tarnwick', ${sql.json({ ...idea(1, 'tr'), game: 'moneyDrop' })})`;
      expect(await desk.waiting(TATO)).toBe(1);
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
      // Two of the desk's own shelf that joined the bank; one of them was corrected there.
      const shelf = [randomUUID(), randomUUID()];
      for (const [i, id] of shelf.entries()) {
        const q = written(`shelf ${i}`);
        await sql`INSERT INTO harness.local_desk_questions (id, country, game, difficulty, state, prompt, options, why_local, writer_maker, writer_model, proof, passage, by_hand) VALUES (${id}, 'ge', 'moneyDrop', 'easy', 'ready', ${sql.json(q.prompt)}, ${sql.json(q.payload.options as never)}, 'x', 'person', 'person',
          ${sql.json({ url: 'https://orvel.example/final', title: 'x', quote: 'Teo Varga scored both goals for Tarnwick.' })}, 'Teo Varga scored both goals for Tarnwick.', ${sql.json({ checks: { source: { state: 'passed' }, blind: { state: 'passed' }, language: { state: 'passed' } } })})`;
        await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, by_hand, difficulty, all_passed, preview_en, preview_ka, proof) VALUES ('moneyDrop', 'ge', ${id}, true, 'easy', true, '{}', '{}', '{}')`;
      }
      expect((await sql<Array<{ n: number }>>`SELECT harness.local_shelf_joins() AS n`)[0]!.n).toBe(2);
      await sql`UPDATE questions SET prompt = prompt || '{"en": "Corrected by a person?"}' WHERE id = ${shelf[1]!}`;
      const o = await desk.createOrder(order(1, { market: 'tr' }), TATO);
      const half = await made.write((await made.briefsOf(o.id))[0]!);
      // Turned down by the second reader of translations: HQ offers "Use it" for such a one.
      const down = await made.write((await made.briefsOf(o.id))[0]!, 'rejected');
      await sql`UPDATE harness.items SET last_issues = '[{"code": "second-reader", "path": "ka", "message": "x"}]' WHERE id = ${down.id}`;
      await db.unsafe(await file('rollbacks/20261231390500_local_today_rollback.sql'));
      await db.unsafe(await file('rollbacks/20261231390400_open_by_the_checks_rollback.sql'));
      await db.unsafe(await file('rollbacks/20261231390300_local_questions_in_four_dailies_rollback.sql'));
      await db.unsafe(await file('rollbacks/20261231390250_local_cards_follow_the_text_rollback.sql'));
      await db.unsafe(await file('rollbacks/20261231390200_local_questions_by_the_line_rollback.sql'));
      const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');
      for (const item of [half, down]) {
        const [is] = await db<Array<{ stage: string; version: number }>>`SELECT stage, version FROM harness.items WHERE id = ${item.id}`;
        expect(is!.stage).toBe('retired');
        for (const action of ['use', 'approve', 'again'] as const) expect(await harnessRepo.itemAction({ itemId: item.id, version: is!.version, action, note: '', by: 'Milo' })).toMatchObject({ ok: false });
        expect(await made.publish({ id: item.id, version: is!.version }, 'zorp')).toBeUndefined();
      }
      await db.unsafe(await file('rollbacks/20261231390000_questions_of_one_country_rollback.sql'));
      expect((await db`SELECT DISTINCT status, visibility, count(*)::int AS n FROM questions GROUP BY 1, 2`)).toEqual([{ status: 'archived', visibility: 'wl_private', n: 3 }]);
      // No word is lost, and the corrected one is not dealt from the shelf with its old words.
      expect((await db`SELECT prompt ->> 'en' AS en FROM questions WHERE id = ${shelf[1]!}`)[0]!.en).toBe('Corrected by a person?');
      expect((await db`SELECT question_id, out_at IS NULL AS stands FROM harness.local_desk_cards WHERE question_id = ANY(${shelf}::uuid[]) ORDER BY out_at NULLS FIRST`)).toEqual([{ question_id: shelf[0], stands: true }, { question_id: shelf[1], stands: false }]);
      expect(live).toBeTruthy();
      for (const name of ['20261231390000_questions_of_one_country', '20261231390100_questions_of_one_country_validate', '20261231390200_local_questions_by_the_line', '20261231390250_local_cards_follow_the_text', '20261231390300_local_questions_in_four_dailies', '20261231390400_open_by_the_checks', '20261231390500_local_today']) await db.begin(async (tx) => { await tx.unsafe(await file(`migrations/${name}.sql`)); });
      expect(await shape()).toBe(before);
    } finally { await db.end(); }
  });
});

it('the migrations pass the release runner\'s rules; the bank is locked for a catalog write only, and read in a file of its own', async () => {
  const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
  const file = (name: string) => readFile(new URL(`../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
  const [first, second, third, fourth] = [await file('20261231390000_questions_of_one_country'), await file('20261231390100_questions_of_one_country_validate'), await file('20261231390200_local_questions_by_the_line'), await file('20261231390250_local_cards_follow_the_text')];
  for (const body of [first, second, third, fourth]) expect(classifyMigration(body).nonTransactional).toBe(false);
  expect(first.match(/^ALTER TABLE/gm)).toHaveLength(1);
  expect(first.match(/ADD CONSTRAINT .*/g)!.every((l) => /NOT VALID[;,]$/.test(l))).toBe(true);
  expect(first).toContain("lock_timeout = '2s'");
  expect(second.match(/^ALTER TABLE public\.questions VALIDATE CONSTRAINT/gm)).toHaveLength(2);
  expect(third).not.toMatch(/ALTER TABLE public\.|CREATE TRIGGER/);
  expect(fourth).toContain("lock_timeout = '2s'");
  expect(fourth.match(/^CREATE TRIGGER/gm)).toHaveLength(2);
});
