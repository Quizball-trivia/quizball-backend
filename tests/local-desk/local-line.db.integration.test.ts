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
  /** What the page of an editor shows against a question now. */
  const against = async (id: string, country = 'ge') => sql<Array<{ id: string; at: string }>>`SELECT id, marked_at::text AS at FROM harness.content_marks WHERE game = 'local-moneyDrop' AND shelf = ${`home:${country}`} AND item_id = ${id} AND mark = 'bad' AND settled_at IS NULL`;
  const back = async (id: string, who = TATO, seen?: Array<{ id: string; at: string }>) => desk.bringBack(id, { game: 'moneyDrop', market: 'ge', text: await seenOf(sql, id), seen: seen ?? [...await against(id)] }, who);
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
      // It waits for nobody's yes: it is out, for everybody, until somebody brings it back.
      expect([await desk.waiting(OTHER), await desk.waiting(TATO)]).toEqual([0, 0]);
      await expect(say(id, 'good', OTHER)).rejects.toThrow(/Orvel Editor said no/);
      await expect(say(id, 'good')).rejects.toThrow(/Orvel Editor said no/);
      await back(id);
      expect([await openFor(id), await desk.waiting(OTHER)]).toEqual([false, 1]);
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
        await sql`UPDATE daily_home_items SET checked = harness.local_parts(question_id) WHERE question_id = ${id}`;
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

      it('a "no" or a wish for a change closes it at once, for everybody and whatever becomes of the text, until somebody brings it back on purpose', async () => {
        for (const act of [() => say(mine, 'not_good', TATO, 'too_hard'), () => desk.review(mine, { game: 'moneyDrop', market: 'ge', action: 'change', note: 'shorter, please' }, TATO)]) {
          await clear(); await sql`DELETE FROM content_checks WHERE game = 'bank'`; await gate('spot_check');
          var mine = await proper(); // eslint-disable-line no-var
          const seen = await seenOf(sql, mine);
          await act();
          expect(await openFor(mine)).toBe(false);
          // The page of another editor, opened before: their "fine" is no answer to it, nor one an old server writes down.
          await expect(desk.review(mine, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen }, OTHER)).rejects.toThrow(/Tarn Editor said no/);
          await sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id, text_seen, marked_at) VALUES ('local-moneyDrop', 'home:ge', ${mine}, 'good', 'x', 'x', harness.local_text_now(${mine}), now() + interval '1 minute')`;
          expect(await openFor(mine)).toBe(false);
          await change(mine, { en: 'Who scored both for Tarnwick?' }); await called(mine); await looks();
          expect((await sql`SELECT checked ->> 'v' = harness.local_parts(question_id) ->> 'v' AS yes FROM daily_home_items WHERE question_id = ${mine}`)[0]!.yes).toBe(true);
          expect(await openFor(mine)).toBe(false);
          const out = await desk.read(OTHER, { country: 'ge', filter: 'out' });
          expect(out).toMatchObject({ reviewTotal: 1, live: { total: 0, out: 1 }, reviewQueue: [{ id: mine, against: [{ by: 'Tarn Editor', since: true }] }] });
          const saw = out.reviewQueue[0]!.against!;
          expect(await back(mine, OTHER, saw)).toMatchObject({ left: 0, desk: { reviewTotal: 0, live: { total: 1, out: 0 } } });
          expect(await openFor(mine)).toBe(true);
          await expect(back(mine, OTHER, saw)).rejects.toThrow(/Already done/);
          expect((await sql`SELECT settled_by FROM harness.content_marks WHERE item_id = ${mine} AND mark = 'bad'`)[0]!.settled_by).toBe('Orvel Editor');
          // And out again, by the one who had taken it out before.
          await say(mine, 'not_good', TATO, 'too_hard');
          expect(await openFor(mine)).toBe(false);
        }
      });

      it('bringing back takes back what was on the page: what somebody else said since, or the same person anew, still stands', async () => {
        const id = await one();
        await say(id, 'not_good', TATO, 'too_hard');
        const saw = (await desk.read(OTHER, { country: 'ge', filter: 'out' })).reviewQueue[0]!.against!;
        expect(saw).toHaveLength(1);
        const seen = await seenOf(sql, id);
        const third = { id: '00000000-0000-4000-8000-00000000d003', name: 'Dunn Editor', isAdmin: false };
        await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'too_hard', note: '', seen }, third);
        expect(await back(id, OTHER, saw)).toMatchObject({ left: 1, desk: { reviewQueue: [{ id, against: [{ by: 'Dunn Editor' }] }] } });
        expect(await openFor(id)).toBe(false);
        // Taken back and said anew: the page of before knows the old one.
        const old = await against(id);
        await back(id, OTHER, [...old]);
        await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'too_hard', note: '', seen }, third);
        await expect(back(id, OTHER, [...old])).rejects.toThrow(/Already done/);
        expect(await openFor(id)).toBe(false);
        expect(await back(id, OTHER)).toMatchObject({ left: 0 });
        expect(await openFor(id)).toBe(true);
      });

      it('whoever may open the page takes out what players may get, also when orders are closed to them', async () => {
        const id = await one();
        await sql`UPDATE harness.policies SET value = '"off"' WHERE key = 'local_desk.orders_on'`;
        const other = await sql`SELECT order_id FROM harness.local_desk_cards WHERE question_id = ${id}`;
        expect(other[0]!.order_id).not.toBeNull();
        expect(await desk.read(OTHER, { country: 'ge' })).toMatchObject({ canOrder: false, live: { total: 1 }, reviewQueue: [{ id }] });
        await say(id, 'not_good', OTHER, 'too_hard');
        expect(await openFor(id)).toBe(false);
        await back(id, OTHER);
        expect(await openFor(id)).toBe(true);
        // The same where a person has to say yes first: live once somebody has, and then taken out by anybody.
        await gate('wait_for_good');
        expect(await desk.read(OTHER, { country: 'ge' })).toMatchObject({ live: { total: 0 }, reviewQueue: [] });
        await expect(say(id, 'good', OTHER)).rejects.toThrow(/not found/i);
        await sql`UPDATE harness.policies SET value = '"editors"' WHERE key = 'local_desk.orders_on'`;
        await say(id, 'good');
        await sql`UPDATE harness.policies SET value = '"off"' WHERE key = 'local_desk.orders_on'`;
        expect(await desk.read(OTHER, { country: 'ge', filter: 'seen' })).toMatchObject({ live: { total: 1 }, reviewQueue: [{ id }] });
        await say(id, 'not_good', OTHER, 'too_hard');
        expect(await openFor(id)).toBe(false);
      });

      it('a clue is checked like the rest: another one closes it, also when both checkers like the question; without one it is as before', async () => {
        const id = await proper();
        const clue = (value: unknown) => sql`UPDATE questions SET explanation = ${value === null ? null : sql.json(value as never)} WHERE id = ${id}`;
        await clue({ en: 'He was born in Orvel' });
        expect(await openFor(id)).toBe(false);
        await called(id); await looks();
        expect(await openFor(id)).toBe(false);
        await clue(null); await looks();
        expect(await openFor(id)).toBe(true);
        // Read by somebody, with the clue.
        await clue({ en: 'He was born in Dunmere' });
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const { seenOf: seen } = await import('../../src/modules/harness/harness.home-checks.rules.js');
        const [q] = await sql`SELECT q.id, q.difficulty, q.prompt, p.payload, harness.local_whole(q.id) AS whole FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
        const check = { game: 'moneyDrop', questionId: id, point: 'a' as const, passed: true, by: 'reader', url: 'https://orvel.example/1', seen: seen('a', q as never)!, whole: String(q!.whole) };
        // One that was made on the question before the clue counts for nothing.
        expect(await homeChecks.save([{ ...check, whole: '0'.repeat(32) }])).toMatchObject({ saved: 0, old: 1 });
        await looks();
        expect(await openFor(id)).toBe(false);
        // Nor one that does not say which text it was, nor one that is handed in once more after the clue was changed again.
        await expect(homeChecks.save([{ ...check, whole: undefined as never }])).rejects.toThrow(/which text/);
        await clue({ en: 'He was born in Tarnwick' });
        expect(await homeChecks.save([check])).toMatchObject({ saved: 0, old: 1 });
        await looks();
        expect(await openFor(id)).toBe(false);
        await clue({ en: 'He was born in Dunmere' });
        expect(await homeChecks.save([check])).toMatchObject({ saved: 1 });
        await looks();
        expect(await openFor(id)).toBe(true);
      });

      describe('"Show why", and "I read it, it is right"', () => {
        const heldNow = () => desk.read(TATO, { country: 'ge', filter: 'held' } as never);
        const card = async (id: string) => (await heldNow()).reviewQueue.find((c) => c.id === id);
        const press = async (id: string, more = {}, who = TATO) => {
          const c = (await card(id))!;
          return desk.readIt(id, { game: c.game, market: 'ge', text: c.textHash, whole: c.held?.read?.whole ?? '0'.repeat(32), parts: c.held?.read?.parts.map((p) => p.part) ?? ['clue'], ...more } as never, who);
        };
        const clue = (id: string, en: string) => sql`UPDATE questions SET explanation = ${sql.json({ en, tr: `tr ${en}` })} WHERE id = ${id}`;
        const checksThere = (id: string) => sql`SELECT * FROM harness.home_item_checks WHERE question_id = ${id} ORDER BY point`;

        it('a changed clue is shown whole, in every language, and opens by the word of who read it; the undo closes it again', async () => {
          const id = await proper();
          expect(await heldNow()).toMatchObject({ live: { held: 0 }, reviewQueue: [] });
          await clue(id, 'He was born in Orvel');
          const before = await sql`SELECT checked FROM daily_home_items WHERE question_id = ${id}`;
          expect(await heldNow()).toMatchObject({ live: { held: 1 }, reviewTotal: 1, openCountsByGame: { moneyDrop: 1 } });
          const c = await card(id);
          expect(c!.held).toMatchObject({ why: 'changed', said: [], read: { parts: [{ part: 'clue' }] } });
          expect(c!.held!.read!.parts[0]!.lines.filter((l) => ['en', 'tr', 'ka'].includes(l.label)).map((l) => [l.label, l.text]).sort()).toEqual([['en', 'He was born in Orvel'], ['ka', '—'], ['tr', 'tr He was born in Orvel']]);
          const done = await press(id);
          expect(done).toMatchObject({ live: true, desk: { live: { held: 0 } } });
          expect(await openFor(id)).toBe(true);
          expect(await checksThere(id)).toMatchObject([{ point: 'a', passed: true, checked_by: `person:${TATO.id}`, note: 'Tarn Editor read it and says it is right (clue)' }]);
          await expect(desk.undoDecision(done.decisionId, OTHER)).rejects.toMatchObject({ statusCode: 403 });
          await desk.undoDecision(done.decisionId, TATO);
          expect(await openFor(id)).toBe(false);
          expect(await checksThere(id)).toEqual([]);
          expect(await sql`SELECT checked FROM daily_home_items WHERE question_id = ${id}`).toEqual(before);
          await looks();
          expect(await openFor(id)).toBe(false);
          await expect(desk.undoDecision(done.decisionId, TATO)).rejects.toMatchObject({ statusCode: 422 });
        });

        it('only for the text on screen: one that is changed again meanwhile, or has more to read by now, is not taken', async () => {
          const id = await proper();
          await clue(id, 'He was born in Orvel');
          const seen = (await card(id))!;
          await clue(id, 'He was born in Dunmere');
          const as = { whole: seen.held!.read!.whole };
          await expect(press(id, as)).rejects.toMatchObject({ statusCode: 409 });
          await expect(press(id, { text: '0'.repeat(32) })).rejects.toMatchObject({ statusCode: 409 });
          // A fact is new too: that has to be on the screen as well.
          await sql`UPDATE question_payloads SET payload = payload || '{"image": "x"}' WHERE question_id = ${id}`;
          expect((await card(id))!.held!.read!.parts).toMatchObject([{ part: 'clue' }, { part: 'facts', lines: [{ label: 'image', text: 'x' }] }]);
          await expect(press(id, { parts: ['clue'] })).rejects.toMatchObject({ statusCode: 409 });
          expect(await checksThere(id)).toEqual([]);
          expect(await press(id)).toMatchObject({ live: true });
          // Changed after it was read: closed.
          await clue(id, 'He was born in Tarnwick');
          expect(await openFor(id)).toBe(false);
          expect((await card(id))!.held!.read!.parts.map((p) => p.part)).toEqual(['clue']);
        });

        it('words, in any language, are for both checkers: no button, whatever else was changed, and their yes opens it', async () => {
          const id = await proper();
          await change(id);
          expect((await card(id))!.held).toEqual({ why: 'checkers', said: [] });
          await expect(press(id, { whole: String((await sql`SELECT harness.local_whole(${id}::uuid) AS w`)[0]!.w) })).rejects.toMatchObject({ statusCode: 409 });
          await clue(id, 'He was born in Orvel');
          expect((await card(id))!.held).toEqual({ why: 'checkers', said: [] });
          await called(id);
          expect((await card(id))!.held).toMatchObject({ why: 'changed', read: { parts: [{ part: 'clue' }] } });
          expect(await press(id)).toMatchObject({ live: true });
          // An option, or which one is right, is one of its words too.
          await sql`UPDATE question_payloads SET payload = jsonb_set(jsonb_set(payload, '{options,1,is_correct}', 'false'), '{options,2,is_correct}', 'true') WHERE question_id = ${id}`;
          expect((await card(id))!.held).toEqual({ why: 'checkers', said: [] });
        });

        it('the undo takes the word back whatever was changed and passed since; only another check that covers it keeps it open', async () => {
          const id = await proper();
          await clue(id, 'He was born in Orvel');
          const done = await press(id);
          // Another level, and the look that opens it again by itself: that rests on the word as well.
          await sql`UPDATE questions SET difficulty = 'medium' WHERE id = ${id}`; await looks();
          expect(await openFor(id)).toBe(true);
          await desk.undoDecision(done.decisionId, TATO);
          expect(await openFor(id)).toBe(false);
          await looks();
          expect(await openFor(id)).toBe(false);
          expect((await card(id))!.held).toMatchObject({ why: 'changed', read: { parts: [{ part: 'clue' }] } });
          // Without the clue it is what had passed, on another level: open.
          const again = await press(id);
          await sql`UPDATE questions SET explanation = NULL WHERE id = ${id}`; await looks();
          await desk.undoDecision(again.decisionId, TATO);
          expect(await openFor(id)).toBe(true);
          // Another reader covers the clue of now.
          await clue(id, 'He was born in Orvel');
          const third = await press(id);
          const [q] = await sql`SELECT q.id, q.difficulty, q.prompt, p.payload, harness.local_whole(q.id) AS whole FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
          const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
          const { seenOf: seen } = await import('../../src/modules/harness/harness.home-checks.rules.js');
          await homeChecks.save([{ game: 'moneyDrop', questionId: id, point: 'b', passed: true, by: 'reader', seen: seen('b', q as never)!, whole: String(q!.whole) }]);
          await desk.undoDecision(third.decisionId, TATO);
          expect(await openFor(id)).toBe(true);
        });

        it('a doubt, letters that are not in order, a "no" and a question that is live are not for one person to open here', async () => {
          const id = await proper();
          await expect(desk.readIt(id, { game: 'moneyDrop', market: 'ge', text: await seenOf(sql, id), whole: String((await sql`SELECT harness.local_whole(${id}::uuid) AS w`)[0]!.w), parts: ['clue'] }, TATO)).rejects.toMatchObject({ statusCode: 409 });
          await clue(id, 'He was born in Orvel');
          await sql`INSERT INTO game_reports (game, place, context, shelf, item_id, kind, locale) VALUES ('ranked', 'daily', 'x', 'bank', ${id}, 'question_wrong', 'ka')`;
          expect((await card(id))!.held).toEqual({ why: 'doubt', said: [] });
          await expect(press(id)).rejects.toMatchObject({ statusCode: 409 });
          await sql`DELETE FROM game_reports`;
          await change(id, { ka: 'Tarnwick again' });
          expect((await card(id))!.held).toMatchObject({ why: 'said', said: [expect.stringMatching(/^ka: /)] });
          expect((await card(id))!.held!.read).toBeUndefined();
          await change(id, { ka: 'ტარნი' });
          await say(id, 'not_good', OTHER, 'too_hard');
          expect(await card(id)).toBeUndefined();
          await expect(desk.readIt(id, { game: 'moneyDrop', market: 'ge', text: await seenOf(sql, id), whole: String((await sql`SELECT harness.local_whole(${id}::uuid) AS w`)[0]!.w), parts: ['clue'] }, TATO)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Bring it back/) });
        });

        it('an undo that comes after somebody else’s check takes nothing back', async () => {
          const id = await proper();
          await clue(id, 'He was born in Orvel');
          const done = await press(id);
          await sql`UPDATE harness.home_item_checks SET checked_by = 'reader', checked_at = now() WHERE question_id = ${id}`;
          await expect(desk.undoDecision(done.decisionId, TATO)).rejects.toMatchObject({ statusCode: 409 });
          expect(await openFor(id)).toBe(true);
        });
      });

      it('handed in twice and changed before it was written down, both count as old', async () => {
        const id = await proper();
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const { seenOf: seen } = await import('../../src/modules/harness/harness.home-checks.rules.js');
        const read = async () => (await sql`SELECT q.id, q.difficulty, q.prompt, p.payload, harness.local_whole(q.id) AS whole FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`)[0]!;
        const check = async (point: 'a' | 'd') => { const q = await read(); return { game: 'moneyDrop', questionId: id, point, passed: true, by: 'reader', url: 'https://orvel.example/1', seen: seen(point, q as never)!, whole: String(q.whole) }; };
        const twice = [await check('a'), { ...await check('a'), by: 'second reader' }, await check('d')];
        const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
        try {
          // The questions are read, the writing has to wait, and by then the text is another one.
          await db`BEGIN`; await db`LOCK TABLE harness.home_item_checks IN SHARE MODE`;
          const saved = homeChecks.save(twice);
          await vi.waitFor(async () => { expect((await db`SELECT 1 FROM pg_locks WHERE relation = 'harness.home_item_checks'::regclass AND NOT granted`).length).toBe(1); }, { timeout: 5000 });
          await db`UPDATE questions SET prompt = prompt || '{"fr": "autre"}' WHERE id = ${id}`;
          await db`COMMIT`;
          expect(await saved).toEqual({ saved: 0, old: 3, unknown: 0 });
        } finally { await db.end(); }
        const again = [await check('a'), { ...await check('a'), by: 'second reader' }, { ...await check('d'), whole: '0'.repeat(32) }];
        expect(await homeChecks.save(again)).toEqual({ saved: 2, old: 1, unknown: 0 });
        expect((await sql`SELECT checked_by FROM harness.home_item_checks WHERE question_id = ${id} AND point = 'a'`)[0]!.checked_by).toBe('second reader');
      });

      it('another level or category alone needs no new check: the next look, within half an hour, opens it again', async () => {
        const id = await proper();
        const [other] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
        for (const [what, moved] of [
          ['the level', () => sql`UPDATE questions SET difficulty = CASE difficulty WHEN 'hard' THEN 'medium' ELSE 'hard' END WHERE id = ${id}`],
          ['the category', () => sql`UPDATE questions SET category_id = ${other!.id} WHERE id = ${id}`],
        ] as const) {
          await moved();
          expect(await openFor(id), what).toBe(false);
          await looks();
          expect(await openFor(id), `${what}, after the look`).toBe(true);
        }
        // With a word of it changed too it waits for the checkers.
        await sql`UPDATE questions SET difficulty = 'easy', prompt = prompt || '{"fr": "autre"}' WHERE id = ${id}`;
        await looks();
        expect(await openFor(id)).toBe(false);
      });

      it('one that is ready to be opened never waits behind hundreds that are not', async () => {
        const ids = [await proper('zorp'), await proper('quax')].sort();
        const last = ids[1]!;
        await change(last); await called(last);
        // Before it by its id, changed too, and nobody has called their new text right.
        const [c] = await sql<Array<{ id: string }>>`SELECT category_id AS id FROM questions WHERE id = ${last}`;
        await sql`INSERT INTO questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt) SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ${c!.id}, 'mcq_single', 'easy', 'published', 'local', false, '{"en": "x"}' FROM generate_series(1, 450) n`;
        await sql`INSERT INTO question_payloads (question_id, payload) SELECT id, '{"type": "mcq_single", "options": []}' FROM questions WHERE prompt = '{"en": "x"}'`;
        await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why, ready_at) SELECT 'moneyDrop', 'ge', id, 'x', now() FROM questions WHERE prompt = '{"en": "x"}'`;
        await sql`UPDATE questions SET difficulty = 'medium' WHERE prompt = '{"en": "x"}'`;
        await sql`UPDATE daily_home_items SET checked = '{"v": "x"}' WHERE question_id IN (SELECT id FROM questions WHERE prompt = '{"en": "x"}')`;
        await looks();
        expect(await openFor(last)).toBe(true);
      });

      it('a round that takes too long leaves nothing behind, not even the day it was done on', async () => {
        const id = await proper();
        await change(id); await called(id);
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const real = Date.now;
        let late = 0;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => { late += 50_000; return real() + late; });
        try { await expect(homeChecks.runDue(new Date('2099-06-10T02:00:00Z'))).rejects.toThrow(/too long/); } finally { clock.mockRestore(); }
        expect(await openFor(id)).toBe(false);
        expect(await sql`SELECT 1 FROM harness.policies WHERE key = 'home-checks.settled_on' AND value = '"2099-06-10"'`).toHaveLength(0);
        await homeChecks.runDue(new Date('2099-06-10T02:00:00Z'));
        expect(await openFor(id)).toBe(true);
      });

      it('one server does it at a time: another one leaves it, and does it when that one is through', async () => {
        const id = await proper();
        await change(id); await called(id);
        const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
        try {
          await db`BEGIN`; await db`SELECT pg_advisory_xact_lock(hashtext('home-checks.round'))`;
          expect(await (await import('../../src/modules/harness/harness.home-checks.js')).homeChecks.runDue(new Date('2099-05-10T02:00:00Z'))).toBeNull();
          expect(await openFor(id)).toBe(false);
          await db`COMMIT`;
        } finally { await db.end(); }
        expect(await (await import('../../src/modules/harness/harness.home-checks.js')).homeChecks.runDue(new Date('2099-05-10T02:00:00Z'))).not.toBeNull();
        expect(await openFor(id)).toBe(true);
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
        const now = async () => (await sql`SELECT q.id, q.difficulty, q.prompt, p.payload, harness.local_whole(q.id) AS whole FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`)[0] as never;
        const pass = async () => homeChecks.save(await Promise.all((['a', 'b', 'c', 'd', 'e'] as const).map(async (point) => ({ game: 'moneyDrop', questionId: id, point, passed: true, by: 'reader', url: point === 'a' ? 'https://orvel.example/1' : null, seen: seen(point, await now())!, whole: (await now() as { whole: string }).whole, ...(point === 'c' ? { market: 'ge' } : {}) }))));
        expect(await openFor(id)).toBe(false);
        await pass();
        expect(await openFor(id)).toBe(true);
        // Only its Greek is another word now: right letters are no proof that it says the same.
        await sql`UPDATE questions SET prompt = prompt || '{"el": "Ορβελ"}' WHERE id = ${id}`;
        await homeChecks.settle();
        expect(await openFor(id)).toBe(false);
        await called(id); await homeChecks.settle();
        expect(await openFor(id)).toBe(true);
        // Released before this was written down: the morning's look says it.
        await sql`UPDATE daily_home_items SET checked = NULL`;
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

    it('nothing is dealt from the desk\'s own shelf, whatever was said of it', async () => {
      const id = randomUUID();
      const q = written('hand');
      await sql`INSERT INTO harness.local_desk_questions (id, country, game, difficulty, state, prompt, options, why_local, writer_maker, writer_model, proof, passage, by_hand) VALUES (${id}, 'ge', 'moneyDrop', 'easy', 'ready', ${sql.json(q.prompt)}, ${sql.json(q.payload.options as never)}, 'x', 'person', 'person',
        ${sql.json({ url: 'https://orvel.example/final', title: 'x', quote: 'Teo Varga scored both goals for Tarnwick.' })}, 'Teo Varga scored both goals for Tarnwick.', ${sql.json({ checks: { source: { state: 'passed' }, blind: { state: 'passed' }, language: { state: 'passed' } } })})`;
      await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, by_hand, difficulty, all_passed, preview_en, preview_ka, proof)
        SELECT 'moneyDrop', 'ge', ${id}, true, 'easy', true, harness.local_card_text(${sql.json(q.prompt)}, ${sql.json(q.payload as never)}, 'en'), harness.local_card_text(${sql.json(q.prompt)}, ${sql.json(q.payload as never)}, 'ka'), '{}'`;
      await say(id, 'good');
      for (const g of ['wait_for_good', 'spot_check']) { await gate(g); expect([await openFor(id), (await sql`SELECT harness.local_desk_approved(${id}) AS yes`)[0]!.yes], g).toEqual([false, false]); }
      // The next round of HQ puts it into the bank, with what was checked: there it is open.
      const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
      await homeChecks.runDue(new Date('2099-04-10T12:00:00Z'));
      expect(await openFor(id)).toBe(true);
      expect(await inBank(id)).toMatchObject({ visibility: 'local', status: 'published' });
    });

    describe('all that a player reads or is scored by is checked, in each of the four games', () => {
      const text = (en: string) => ({ ...Object.fromEntries(['es', 'tr', 'pt', 'de', 'fr', 'it', 'id'].map((l) => [l, `${l} ${en}`])), en, ka: 'ტარნი', ru: 'Тарн', el: 'Ταρν', ar: 'تارن' });
      const slot = (i: number) => ({ id: `s${i}`, position: 'CM', number: i + 1, x: 10 + i, y: 20, name: text(`Moss ${'abcdefghijk'[i]}`), accepted_answers: [`moss ${'abcdefghijk'[i]}`], tm_id: 900 + i });
      const GAMES = {
        moneyDrop: { type: 'mcq_single', payload: { type: 'mcq_single', options: ['Moss', 'Varga', 'Bruck', 'Selik'].map((n, i) => ({ id: String(i), text: text(n), is_correct: i === 1 })) } },
        careerPath: { type: 'career_path', payload: { type: 'career_path', clubs: [text('Tarnwick'), text('Orvel')], display_answer: text('Moss'), accepted_answers: ['moss'] } },
        missingXi: { type: 'missing_xi', payload: { type: 'missing_xi', team: text('Tarnwick'), opponent: text('Orvel'), match_label: text('Final'), formation: '4-3-3', score: '2-1', season: 2001, layout_version: 2, score_checked: 'x', verified: { source: 'uefa', matchId: '1', checkedAt: '2026-01-01' }, slots: Array.from({ length: 11 }, (_, i) => slot(i)) } },
        countdown: { type: 'countdown_list', payload: { type: 'countdown_list', prompt: text('Clubs of Tarn'), answer_groups: ['a', 'b'].map((n) => ({ id: n, display: text(`Orvel ${n}`), accepted_answers: [`orvel ${n}`] })) } },
      } as const;
      type Name = keyof typeof GAMES;
      const make = async (game: Name) => {
        const [c] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name) VALUES (${`orvel-${randomUUID()}`}, '{"en": "Orvel"}') RETURNING id`;
        const [q] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt, explanation) VALUES (${c!.id}, ${GAMES[game].type}, 'easy', 'published', ${sql.json(text('Which one?'))}, ${sql.json(text('A clue'))}) RETURNING id`;
        await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${q!.id}, ${sql.json(GAMES[game].payload as never)})`;
        await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why) VALUES (${game}, 'ge', ${q!.id}, 'x')`;
        return q!.id;
      };
      /** Every point handed in by a reader, on the question as it is now. */
      const pass = async (game: Name, id: string, points: readonly string[] = ['a', 'b', 'c', 'd', 'e', 'g']) => {
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const { HOME_GAMES, seenOf: seen } = await import('../../src/modules/harness/harness.home-checks.rules.js');
        const [q] = await sql`SELECT q.id, q.difficulty, q.prompt, p.payload, harness.local_whole(q.id) AS whole FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
        await homeChecks.save((HOME_GAMES[game].points as readonly string[]).filter((p) => points.includes(p)).map((point) => ({ game, questionId: id, point: point as never, passed: true, by: 'script: football database', url: point === 'a' ? 'https://orvel.example/1' : null, seen: seen(point as never, q as never)!, whole: String(q!.whole), ...(point === 'c' ? { market: 'ge' } : {}) })));
      };
      const at = (path: string, value: unknown) => (id: string) => sql`UPDATE question_payloads SET payload = jsonb_set(payload, ${`{${path}}`}::text[], ${sql.json(value as never)}) WHERE question_id = ${id}`;
      const q = (set: ReturnType<typeof sql>) => (id: string) => sql`UPDATE questions SET ${set} WHERE id = ${id}`;
      const everywhere = (): Array<[string, (id: string) => Promise<unknown>]> => [['the clue', q(sql`explanation = '{"en": "Another clue"}'`)], ['the level', q(sql`difficulty = 'medium'`)], ['the question in Spanish', q(sql`prompt = prompt || '{"es": "Otra"}'`)]];
      const fields: Record<Name, () => Array<[string, (id: string) => Promise<unknown>]>> = {
        moneyDrop: () => [['an option in English', at('options,2,text,en', 'Dunn')], ['an option in Turkish', at('options,2,text,tr', 'Dunn')], ['a picture', at('image', { url: 'x' })],
          ['the right answer', (id) => sql`UPDATE question_payloads SET payload = jsonb_set(jsonb_set(payload, '{options,1,is_correct}', 'false'), '{options,2,is_correct}', 'true') WHERE question_id = ${id}`]],
        careerPath: () => [['a club', at('clubs,1,en', 'Dunmere')], ['a club in Turkish', at('clubs,1,tr', 'Dunmere')], ['the answer', at('display_answer,en', 'Dunn')], ['what counts as right', at('accepted_answers', ['moss', 'somebody else'])]],
        missingXi: () => [['the score', at('score', '3-1')], ['the formation', at('formation', '4-4-2')], ['the season', at('season', 2002)], ['the match', at('match_label,en', 'Semi-final')], ['the opponent in German', at('opponent,de', 'Dunmere')], ['a shirt number', at('slots,3,number', 99)], ['a position', at('slots,3,position', 'GK')],
          ['a place on the pitch', at('slots,3,x', 77)], ['a face', at('slots,3,tm_id', 1)], ['a name', at('slots,3,name,en', 'Dunn')], ['what counts as right', at('slots,3,accepted_answers', ['moss d', 'somebody else'])], ['which way it is drawn', at('verified,source', 'wikipedia')]],
        countdown: () => [['what is asked', at('prompt,en', 'Clubs of Dunmere')], ['an answer', at('answer_groups,1,display,en', 'Dunmere')], ['an answer in French', at('answer_groups,1,display,fr', 'Dunmere')], ['what counts as right', at('answer_groups,1,accepted_answers', ['orvel b', 'somebody else'])]],
      };
      beforeEach(() => gate('spot_check'));

      it.each(Object.keys(GAMES) as Name[])('%s: a change of any one of them closes it at once', async (game) => {
        const id = await make(game);
        await pass(game, id);
        expect(await openFor(id, 'ge', game)).toBe(true);
        for (const [what, change] of [...everywhere(), ...fields[game]()]) {
          await change(id);
          expect(await openFor(id, 'ge', game), what).toBe(false);
          await sql`UPDATE daily_home_items SET checked = harness.local_parts(question_id) WHERE question_id = ${id}`;
          expect(await openFor(id, 'ge', game), what).toBe(true);
        }
        // What the scripts note for themselves is nobody's business.
        await sql`UPDATE question_payloads SET payload = payload || '{"score_checked": "y"}' WHERE question_id = ${id}`;
        if (game === 'missingXi') await at('verified,checkedAt', '2027-01-01')(id);
        expect(await openFor(id, 'ge', game)).toBe(true);
      });

      it('one of everybody: a person who read a changed score opens it, not one whose English is another; the undo gives the check before it back', async () => {
        const id = await make('missingXi');
        await pass('missingXi', id);
        await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, difficulty, all_passed, has_failed, preview_en, preview_ka, proof, checks) VALUES ('missingXi', 'ge', ${id}, 'easy', true, false, '{}', '{}', '{}', '[]')`;
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const held = async () => (await desk.read(TATO, { country: 'ge', filter: 'held' } as never)).reviewQueue[0];
        const before = await sql`SELECT * FROM harness.home_item_checks WHERE question_id = ${id} ORDER BY point`;
        await at('score', '3-1')(id);
        await at('slots,3,number', 99)(id);
        for (const settled of [false, true]) {
          if (settled) await homeChecks.settle();
          const c = (await held())!;
          expect(c.held).toMatchObject({ why: 'changed', read: { parts: [{ part: 'facts' }] } });
          const lines = c.held!.read!.parts[0]!.lines;
          expect(lines).toContainEqual({ label: 'score', text: '3-1' });
          expect(lines.find((l) => l.label === 'Moss d')!.text).toMatch(/number: 99/);
          const done = await desk.readIt(id, { game: 'missingXi', market: 'ge', text: c.textHash, whole: c.held!.read!.whole, parts: ['facts'] }, TATO);
          expect(done.live).toBe(true);
          expect((await sql`SELECT url, checked_by FROM harness.home_item_checks WHERE question_id = ${id} AND point = 'a'`)[0]).toEqual({ url: 'https://orvel.example/1', checked_by: `person:${TATO.id}` });
          await desk.undoDecision(done.decisionId, TATO);
          expect(await sql`SELECT * FROM harness.home_item_checks WHERE question_id = ${id} ORDER BY point`).toEqual(before);
          expect(await openFor(id, 'ge', 'missingXi')).toBe(false);
        }
        // Its words are for others: the points about the English are made again first, and another language is no word of one person.
        await at('match_label,tr', 'Yarı final')(id);
        expect((await held())!.held).toEqual({ why: 'changed', said: [] });
        await at('match_label,en', 'Semi-final')(id);
        const c = (await held())!;
        expect(c.held).toEqual({ why: 'changed', said: [] });
        await expect(desk.readIt(id, { game: 'missingXi', market: 'ge', text: c.textHash, whole: String((await sql`SELECT harness.local_whole(${id}::uuid) AS w`)[0]!.w), parts: ['facts'] }, TATO)).rejects.toMatchObject({ statusCode: 409 });
        // What a check found wrong is said.
        await sql`UPDATE harness.home_item_checks SET passed = false, note = 'It was 2-1' WHERE question_id = ${id} AND point = 'b'`;
        await at('match_label,en', 'Final')(id);
        expect((await held())!.held).toEqual({ why: 'said', said: ['It was 2-1'] });
      });

      it('one that never passed is not "changed": its checks are not finished, whatever was edited', async () => {
        const id = await make('missingXi');
        await sql`INSERT INTO harness.local_desk_cards (challenge_type, market, question_id, difficulty, all_passed, has_failed, preview_en, preview_ka, proof, checks) VALUES ('missingXi', 'ge', ${id}, 'easy', false, false, '{}', '{}', '{}', '[]')`;
        const held = async () => (await desk.read(TATO, { country: 'ge', filter: 'held' } as never)).reviewQueue[0]!.held;
        await pass('missingXi', id, ['c']);
        expect(await held()).toEqual({ why: 'unfinished', said: [] });
        await pass('missingXi', id, ['a', 'c', 'd', 'e']);
        await at('score', '3-1')(id);
        expect(await held()).toEqual({ why: 'unfinished', said: [] });
        await pass('missingXi', id);
        await at('score', '4-1')(id);
        expect(await held()).toMatchObject({ why: 'changed', read: { parts: [{ part: 'facts' }] } });
      });

      it('nothing that is hashed is left out of what is shown', async () => {
        const { linesOf } = await import('../../src/modules/harness/harness.home-checks.rules.js');
        const shown = async (id: string) => {
          const [q] = await sql`SELECT q.id, q.difficulty, q.prompt, q.explanation, p.payload, harness.local_parts(q.id) AS parts FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`;
          return { parts: q!.parts as Record<string, string>, of: Object.fromEntries((['clue', 'facts'] as const).map((p) => [p, JSON.stringify(linesOf(p, q as never))])) };
        };
        for (const game of Object.keys(GAMES) as Name[]) {
          const id = await make(game);
          for (const [what, change] of [...everywhere(), ...fields[game]()]) {
            const a = await shown(id);
            await change(id);
            const b = await shown(id);
            for (const [part, key] of [['clue', 'c'], ['facts', 'r']] as const) if (a.parts[key] !== b.parts[key]) expect(b.of[part], `${game}, ${what}: ${part}`).not.toBe(a.of[part]);
          }
        }
      });

      it.each([['the score', at('score', '3-1')], ['the formation', at('formation', '4-4-2')], ['a shirt number', at('slots,3,number', 99)], ['a position', at('slots,3,position', 'GK')], ['a place on the pitch', at('slots,3,x', 77)], ['a face', at('slots,3,tm_id', 1)], ['a clue', (id: string) => sql`UPDATE questions SET explanation = '{"en": "Another clue"}' WHERE id = ${id}`],
        ['the Turkish of the match', at('match_label,tr', 'Yarı final')]] as Array<[string, (id: string) => Promise<unknown>]>)('a line-up with %s changed: the old checks do not bring it back in the morning, one made on what it is now does', async (_what, change) => {
        const { homeChecks } = await import('../../src/modules/harness/harness.home-checks.js');
        const id = await make('missingXi');
        await pass('missingXi', id);
        await change(id);
        await homeChecks.settle();
        expect((await sql`SELECT ready_at, checked FROM daily_home_items WHERE question_id = ${id}`)[0]).toEqual({ ready_at: null, checked: null });
        // The level says nothing of it.
        await pass('missingXi', id, ['e']);
        expect(await openFor(id, 'ge', 'missingXi')).toBe(false);
        await pass('missingXi', id, ['a']);
        expect(await openFor(id, 'ge', 'missingXi')).toBe(true);
      });
    });
  });

  describe('what the page says of a country whose questions go live after the checks', () => {
    const page = (filter: 'open' | 'seen' | 'out' | 'failed' = 'open', country = 'ge') => desk.read(TATO, { country, filter } as never);
    const ids = (p: Awaited<ReturnType<typeof page>>) => p.reviewQueue.map((c) => c.id);
    const on = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    afterAll(async () => { await sql`DELETE FROM harness.policies WHERE key LIKE 'local-content.market.%' OR key LIKE 'local-content.places.%' OR key = 'local-content.on'`; });

    it('nothing waits: they are live, can be called fine, looked at again and taken out at any time, and brought back', async () => {
      const [a, b] = [await one('ge', 'zorp'), await one('ge', 'quax')];
      const turkish = await one('tr');
      expect(await desk.waiting(TATO)).toBe(3);
      expect(await page()).toMatchObject({ gate: 'wait_for_good', openTotal: 2, openCountsByCountry: { ge: 2, tr: 1 }, openCountsByGame: { moneyDrop: 2 } });
      expect(await page()).toMatchObject({ live: { total: 0, seen: 0, out: 0, held: 0 } });
      await gate('spot_check');
      expect(await desk.waiting(TATO)).toBe(1);
      const now = await page();
      expect(now).toMatchObject({ gate: 'spot_check', openTotal: 2, reviewTotal: 2, live: { total: 2, seen: 0, held: 0 }, openCountsByCountry: { ge: 2, tr: 1 }, openCountsByGame: { moneyDrop: 2 }, hasMore: false });
      expect(now.countries.filter((c) => ['ge', 'tr'].includes(c.code)).map((c) => [c.code, c.gate, c.reviewCount])).toEqual([['ge', 'spot_check', 2], ['tr', 'wait_for_good', 1]]);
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
      expect(await page('seen')).toMatchObject({ live: { total: 1, seen: 1, held: 0, out: 1 }, reviewTotal: 1 });
      // Out, it is decided once.
      await expect(say(b, 'not_good', TATO, 'too_hard')).rejects.toThrow(/Already done/);
      await desk.undoDecision(out.decisionId, TATO);
      expect(await openFor(b)).toBe(true);
      expect(ids(await page('seen'))).toEqual([b, a]);
      // Elsewhere what is live is what somebody approved, and an approval is one.
      expect(await page('seen', 'tr')).toMatchObject({ reviewTotal: 0, live: { total: 0 } });
      await desk.review(turkish, { game: 'moneyDrop', market: 'tr', action: 'good', note: '', seen: await seenOf(sql, turkish, 'tr') }, TATO);
      await expect(desk.review(turkish, { game: 'moneyDrop', market: 'tr', action: 'good', note: '', seen: await seenOf(sql, turkish, 'tr') }, TATO)).rejects.toThrow(/Already done/);
      expect(await page('seen', 'tr')).toMatchObject({ reviewTotal: 1, live: { total: 1 }, openTotal: 0 });
      await desk.review(turkish, { game: 'moneyDrop', market: 'tr', action: 'not_good', reason: 'too_hard', note: '' }, TATO);
      expect(await page('out', 'tr')).toMatchObject({ reviewTotal: 1, live: { total: 0, out: 1 }, reviewQueue: [{ id: turkish, against: [{ by: 'Tarn Editor', change: false, since: false }] }] });
    });

    it('the numbers of the country on screen are those of its list, whatever is looked at', async () => {
      const ids3 = [await one('ge', 'zorp'), await one('ge', 'quax'), await one('ge', 'tarn')];
      await one('tr');
      await gate('spot_check');
      await say(ids3[0]!, 'good');
      const said = async (filter: string, country = 'ge') => { const p = await page(filter as never, country); return [p.reviewQueue.length, p.reviewTotal, p.reviewCountsByCountry[country], p.countries.find((c) => c.code === country)!.reviewCount, p.openCountsByCountry[country], p.hasMore]; };
      expect(await said('open')).toEqual([2, 2, 2, 2, 2, false]);
      expect(await said('seen')).toEqual([1, 1, 1, 1, 2, false]);
      expect(await said('out')).toEqual([0, 0, 0, 0, 2, false]);
      expect(await said('failed')).toEqual([0, 0, 0, 0, 2, false]);
      // All: those this person has said nothing of.
      expect(await said('all')).toEqual([2, 2, 2, 2, 2, false]);
      expect(await said('all', 'tr')).toEqual([1, 1, 1, 1, 1, false]);
      // By game in every list, whatever the gate.
      for (const [filter, country, n] of [['open', 'ge', 2], ['seen', 'ge', 1], ['failed', 'ge', 2], ['open', 'tr', 1], ['failed', 'tr', 1], ['all', 'tr', 1]] as const) expect((await page(filter as never, country)).openCountsByGame, `${filter} ${country}`).toEqual({ moneyDrop: n });
      // Of a country that is not on screen only what waits for a yes is said.
      expect((await page('open', 'tr')).openCountsByCountry).toMatchObject({ ge: 0, tr: 1 });
    });

    describe('looking through a list', () => {
      const look = (over: Record<string, unknown> = {}, who = TATO) => desk.read(who, { country: 'ge', filter: 'open', ...over } as never);
      type Page = Awaited<ReturnType<typeof look>>;
      const on = (p: Page) => p.reviewQueue[p.index]!;
      const many = async (n: number, mark = 'zorp') => {
        const { id } = await desk.createOrder(order(1), TATO);
        await sql`UPDATE harness.briefs SET count = ${n} WHERE order_id = ${id}`;
        return made.all(id, mark);
      };
      /** From one to the next, as the page does it: within its twenty by itself, over their edge by asking. */
      const walk = async (over: Record<string, unknown> = {}, between: (seen: string[]) => Promise<unknown> = async () => undefined) => {
        const seen: string[] = [];
        for (let p = await look(over), i = p.index; ;) {
          seen.push(p.reviewQueue[i]!.id);
          await between(seen);
          if (i + 1 < p.reviewQueue.length) i += 1;
          else {
            const { key, id } = p.reviewQueue[i]!;
            p = await look({ ...over, at: key, step: 'next' });
            if (on(p).id === id) return seen;
            i = p.index;
          }
        }
      };

      it.each(['wait_for_good', 'spot_check'])('to its end, each question once and without a word on any of them, on %s', async (kind) => {
        const all = await many(45);
        await gate(kind);
        const seen = await walk();
        expect(seen).toHaveLength(45);
        expect(new Set(seen)).toEqual(new Set(all));
        const first = await look();
        expect([first.from, first.index, first.reviewTotal, first.hasMore, first.missing]).toEqual([0, 0, 45, true, false]);
        // The 21st, and back over the same edge.
        const next = await look({ at: first.reviewQueue[19]!.key, step: 'next' });
        expect([next.from, next.index, on(next).id]).toEqual([20, 0, seen[20]]);
        expect(on(await look({ at: on(next).key, step: 'previous' })).id).toBe(seen[19]);
        // The first has none before it, the last none after it.
        expect(on(await look({ at: first.reviewQueue[0]!.key, step: 'previous' })).id).toBe(seen[0]);
        const last = await look({ find: seen[44] });
        expect([last.from, last.index, last.hasMore]).toEqual([40, 4, false]);
        expect(on(await look({ at: on(last).key, step: 'next' })).id).toBe(seen[44]);
      });

      it.each(['wait_for_good', 'spot_check'])('while another editor takes some out and others come in, none is left out and none comes twice, on %s', async (kind) => {
        await many(45);
        await gate(kind);
        const before = (await walk());
        const add = async (id: string, hours: string) => { await sql`UPDATE harness.local_desk_cards SET created_at = created_at + ${hours}::interval WHERE question_id = ${id}`; return id; };
        let late = '';
        const seen = await walk({}, async (had) => {
          // Behind the reader: one is taken out, and one comes in, in front of all.
          if (had.length === 20) { await say(before[4]!, 'not_good', OTHER, 'too_hard'); await add(await one('ge', 'early'), '-9 hours'); }
          if (had.length === 30) { late = await add(await one('ge', 'late'), '9 hours'); await say(before[42]!, 'not_good', OTHER, 'too_hard'); }
        });
        expect(seen).toEqual([...before.filter((_, i) => i !== 42), late]);
      });

      it('the one on screen is gone: the next one stands there, and at the end the one before it', async () => {
        const all = await many(3);
        await gate('spot_check');
        const order3 = await walk();
        const { key } = (await look()).reviewQueue[1]!;
        await say(order3[1]!, 'not_good', OTHER, 'too_hard');
        expect(on(await look({ at: key })).id).toBe(order3[2]);
        expect(on(await look({ at: key, step: 'next' })).id).toBe(order3[2]);
        expect(on(await look({ at: key, step: 'previous' })).id).toBe(order3[0]);
        const last = (await look()).reviewQueue[1]!;
        await say(last.id, 'not_good', OTHER, 'too_hard');
        expect(on(await look({ at: last.key })).id).toBe(order3[0]);
        expect(all).toHaveLength(3);
      });

      it('one that is taken away everywhere while the list is being read is not shown, and the next one stands there', async () => {
        await many(4);
        await gate('spot_check');
        const ids = await walk();
        const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
        // The list is read, and waits; by the time its cards are read one of them is out.
        await sql`ALTER FUNCTION harness.local_item_open(text, text, uuid) RENAME TO local_item_open_really`;
        await sql.unsafe(`CREATE FUNCTION harness.local_item_open(g text, c text, q uuid) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4711); RETURN harness.local_item_open_really(g, c, q); END $$`);
        try {
          await db`SELECT pg_advisory_lock(4711)`;
          const reading = look({ find: ids[1] });
          await vi.waitFor(async () => { expect(await db`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 4711 AND NOT granted`).toHaveLength(1); }, { timeout: 5000 });
          await db`UPDATE harness.local_desk_cards SET out_at = now() WHERE question_id = ${ids[1]!}`;
          await db`SELECT pg_advisory_unlock(4711)`;
          const page = await reading;
          expect(page.reviewQueue.map((c) => c.id)).toEqual([ids[0], ids[2], ids[3]]);
          expect(on(page).id).toBe(ids[2]);
        } finally {
          await db.end();
          await sql`DROP FUNCTION harness.local_item_open(text, text, uuid)`;
          await sql`ALTER FUNCTION harness.local_item_open_really(text, text, uuid) RENAME TO local_item_open`;
        }
      });

      it('an undone decision is found by its question, wherever that stands by now, and said to be missing where it is not', async () => {
        await many(25);
        await gate('spot_check');
        const order25 = await walk();
        const { key } = (await look({ find: order25[22] })).reviewQueue[2]!;
        const { decisionId } = await say(order25[22]!, 'not_good', TATO, 'too_hard');
        for (const id of order25.slice(0, 5)) await say(id, 'not_good', OTHER, 'too_hard');
        await desk.undoDecision(decisionId, TATO);
        const found = await look({ find: order25[22], at: key });
        expect([on(found).id, found.from + found.index, found.missing]).toEqual([order25[22], 17, false]);
        const elsewhere = await look({ filter: 'out', find: order25[22] });
        expect([elsewhere.missing, elsewhere.reviewTotal, elsewhere.index]).toEqual([true, 5, 0]);
      });

      it('what was taken out: the last one first, and one that somebody takes out meanwhile comes in front and moves nothing', async () => {
        await many(23);
        await gate('spot_check');
        const ids = await walk();
        for (const id of ids.slice(0, 22)) await say(id, 'not_good', TATO, 'too_hard');
        const seen = await walk({ filter: 'out' }, async (had) => { if (had.length === 5) await say(ids[22]!, 'not_good', OTHER, 'too_hard'); });
        expect(seen).toEqual(ids.slice(0, 22).reverse());
        expect(on(await look({ filter: 'out' })).id).toBe(ids[22]);
      });
    });

    it('nobody decides on a text they did not see, whatever they decide, nor brings one back', async () => {
      const id = await one();
      await gate('spot_check');
      const old = await seenOf(sql, id);
      const change = (en: string) => sql`UPDATE questions SET prompt = prompt || ${sql.json({ en })} WHERE id = ${id}`;
      const decide = (action: string, seen: string) => desk.review(id, { game: 'moneyDrop', market: 'ge', action, note: 'shorter, please', seen, ...(action === 'not_good' ? { reason: 'too_hard' } : {}) } as never, TATO);
      await change('Who scored twice for Tarnwick in the last final?');
      for (const action of ['good', 'change', 'not_good']) await expect(decide(action, old), action).rejects.toThrow(/changed meanwhile/);
      const seen = await seenOf(sql, id);
      await decide('not_good', seen);
      const stands = [...await against(id)];
      await change('Who scored three for Tarnwick in the last final?');
      await expect(desk.bringBack(id, { game: 'moneyDrop', market: 'ge', text: seen, seen: stands }, TATO)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('changed meanwhile') });
      await expect(desk.bringBack(id, { game: 'moneyDrop', market: 'ge', seen: stands }, TATO)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Reload the page') });
      expect(await against(id)).toHaveLength(1);
      expect(await desk.bringBack(id, { game: 'moneyDrop', market: 'ge', text: await seenOf(sql, id), seen: stands }, TATO)).toMatchObject({ left: 0 });
    });

    it('one that is changed, doubted or taken out by somebody is not shown as live', async () => {
      const [a, b, c, d] = [await one('ge', 'zorp'), await one('ge', 'quax'), await one('ge', 'tarn'), await one('ge', 'orvel')];
      await gate('spot_check');
      await sql`UPDATE questions SET prompt = prompt || '{"fr": "autre"}' WHERE id = ${a}`;
      await sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${b}, now(), now(), 1)`;
      await say(c, 'not_good', OTHER, 'too_hard');
      expect(await page()).toMatchObject({ openTotal: 1, live: { total: 1, seen: 0, held: 2, out: 1 } });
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
      await db.unsafe(await file('rollbacks/20270104000000_country_levels_rollback.sql'));
      await db.unsafe(await file('rollbacks/20261231391200_local_topics_rollback.sql'));
      await db.unsafe(await file('rollbacks/20261231390900_local_campaigns_rollback.sql'));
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
      for (const name of ['20261231390000_questions_of_one_country', '20261231390100_questions_of_one_country_validate', '20261231390200_local_questions_by_the_line', '20261231390250_local_cards_follow_the_text', '20261231390300_local_questions_in_four_dailies', '20261231390400_open_by_the_checks', '20261231390500_local_today', '20261231390900_local_campaigns', '20261231391200_local_topics', '20270104000000_country_levels']) await db.begin(async (tx) => { await tx.unsafe(await file(`migrations/${name}.sql`)); });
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
