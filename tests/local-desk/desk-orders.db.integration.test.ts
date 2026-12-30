import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GAMES, idea, line, noIdeasToday, open, order, proof, question, texts, wipe, type Job } from './desk-line.js';

const TEST_DB = process.env.DESK_ORDERS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const OTHER = { id: '00000000-0000-4000-8000-00000000d002', name: 'Orvel Editor', isAdmin: false };

(TEST_DB ? describe : describe.skip)('desk orders on Postgres', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let w: ReturnType<typeof line>;

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    w = line(sql);
    await open(sql);
  });
  beforeEach(async () => { await wipe(sql); await open(sql); await noIdeasToday(sql); });
  afterAll(async () => (await import('../../src/db/index.js')).disconnectDb());

  const orderRow = async (id: string) => (await sql`SELECT * FROM harness.local_desk_orders WHERE id = ${id}`)[0]!;
  const questions = (id: string) => sql`SELECT * FROM harness.local_desk_questions WHERE order_id = ${id} ORDER BY created_at, id`;

  describe('from an idea to a checked card', () => {
    it('ideas come once a morning, one click makes one order, and its questions come back to the desk', async () => {
      await sql`DELETE FROM harness.local_desk_jobs`;
      const early = (await sql<Array<{ h: number }>>`SELECT extract(hour FROM now() AT TIME ZONE 'Asia/Tbilisi')::int AS h`)[0]!.h < 7;
      if (early) await sql`INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day) VALUES ('local_ideas', 'local-helper', 'moneyDrop', (now() AT TIME ZONE 'Asia/Tbilisi')::date)`;
      expect((await w.step('x'))!.kind).toBe('local_ideas');
      expect(await w.claim()).toBeUndefined();

      const morning = await desk.read(TATO);
      expect(morning.ideas).toHaveLength(3);
      expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(0);

      const first = morning.ideas[0]!;
      const made = await desk.confirmIdea(first.id, { count: 2, wish: 'only finals' }, TATO);
      expect(made.order).toMatchObject({ wanted: 2, market: first.country, stage: 'waiting', ready: 0 });
      expect((await orderRow(made.order.id)).topic).toContain('only finals');

      expect(await w.all('zorp', 2)).toEqual(['local_write', 'local_check', 'local_check', 'local_translate', 'local_translate', 'local_read', 'local_read']);
      const after = await desk.read(TATO, { country: first.country });
      expect(after.orders[0]).toMatchObject({ stage: 'done', ready: 2, wanted: 2 });
      expect(after.reviewQueue).toHaveLength(2);
      expect(after.reviewQueue[0]).toMatchObject({ game: 'moneyDrop', order: { by: 'Tarn Editor' }, previewKa: { expected: 'ka zorp 2' }, proof: { sourceUrl: 'https://orvel.example/final' } });
      expect(after.reviewQueue[0]!.checks.map((c) => c.state)).toEqual(Array(6).fill('passed'));
    });

    it('good, "this fact is wrong" and undo work on such a card, and the stock counts it', async () => {
      const made = await desk.createOrder(order(1), TATO);
      await w.all('zorp');
      const card = (await desk.read(TATO, { country: 'ge' })).reviewQueue[0]!;
      const need = async () => (await desk.read(TATO, { country: 'ge' })).needs.find((n) => n.country === 'ge' && n.game === 'moneyDrop')?.have ?? 0;
      expect(await need()).toBe(1);
      const wrong = await desk.review(card.id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, TATO);
      expect(await need()).toBe(0);
      await desk.undoDecision(wrong.decisionId, TATO);
      expect(await need()).toBe(1);
      expect((await desk.review(card.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '' }, TATO)).desk!.reviewQueue).toHaveLength(0);
      expect((await orderRow(made.id)).state).toBe('done');
    });

    it('what falls through is written again, at most three rounds, and the order says how many came', async () => {
      const made = await desk.createOrder(order(2), TATO);
      const refuse = { pass: false, why: 'fact', note: 'another option is right' };
      for (let round = 1; round <= 3; round += 1) {
        const write = (await w.claim())!;
        expect(write.kind).toBe('local_write');
        await w.run(write);
        await w.done(write, { questions: [question(`r${round}a`), question(`r${round}b`)] });
        for (let i = 0; i < (round === 1 ? 2 : 1); i += 1) {
          const check = (await w.claim())!;
          await w.run(check);
          await w.done(check, round === 1 && i === 0 ? { pass: true, proof: proof('r1'), compared: 5 } : refuse);
        }
        if (round === 1) for (let i = 0; i < 2; i += 1) await w.step('r1');
      }
      expect(await w.claim()).toBeUndefined();
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ id: made.id, stage: 'short', ready: 1, wanted: 2, refused: { fact: 3 } });
      // The second and third round asked only for the one that was missing.
      expect((await sql`SELECT wanted FROM harness.local_desk_briefs WHERE order_id = ${made.id} ORDER BY round`).map((b) => b.wanted)).toEqual([2, 1, 1]);
    });

    it('an order from which nothing came is not called done', async () => {
      const made = await desk.createOrder(order(1), TATO);
      for (let i = 0; i < 3; i += 1) { const job = (await w.claim())!; await w.run(job); await w.done(job, { questions: [] }); }
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ id: made.id, state: 'failed', stage: 'nothing', ready: 0 });
    });
  });

  describe('1: the country is kept by the database, and nothing gets into the question bank', () => {
    it('no brief, question or job can have another country than its order', async () => {
      const made = await desk.createOrder(order(1, { market: 'tr' }), TATO);
      await w.all('zorp');
      const [q] = await questions(made.id);
      expect(q).toMatchObject({ country: 'tr', state: 'ready' });
      for (const change of [
        sql`UPDATE harness.local_desk_orders SET market = 'ge' WHERE id = ${made.id}`,
        sql`UPDATE harness.local_desk_briefs SET country = 'ge' WHERE order_id = ${made.id}`,
        sql`UPDATE harness.local_desk_questions SET country = 'ge' WHERE order_id = ${made.id}`,
        sql`UPDATE harness.local_desk_jobs SET country = 'ge' WHERE order_id = ${made.id}`,
      ]) await expect(change).rejects.toThrow(/foreign key/);
    });

    it('a ready question is refused by the bank until its country is on, and leaves it when the country goes off', async () => {
      const made = await desk.createOrder(order(1), TATO);
      const cat = randomUUID();
      await sql`INSERT INTO categories (id, slug, name) VALUES (${cat}, ${`tarnwick-${cat}`}, '{"en": "Tarnwick"}')`;
      const put = (id: string, status = 'published') => sql`
        INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${cat}, 'mcq_single', 'easy', ${status}, '{"en": "x"}') ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status`;
      const on = (key: string, value: boolean) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      const status = async (id: string) => (await sql`SELECT status FROM questions WHERE id = ${id}`)[0]?.status;

      await w.step('zorp');
      const [{ id }] = await questions(made.id);
      await on('local-content.on', true); await on('local-content.market.ge.on', true);
      await expect(put(id)).rejects.toThrow(/not switched on, or it is not ready/);
      await w.all('zorp');
      await on('local-content.market.ge.on', false); await on('local-content.market.tr.on', true);
      await expect(put(id)).rejects.toThrow(/not switched on/);
      await expect(put(id, 'draft')).rejects.toThrow(/not switched on/);
      await on('local-content.market.ge.on', true); await on('local-content.on', false);
      await expect(put(id)).rejects.toThrow(/not switched on/);
      // The status of the desk is none of the bank's.
      await expect(put(randomUUID(), 'ready')).rejects.toThrow(/chk_questions_status/);

      await on('local-content.on', true);
      await put(id);
      expect(await status(id)).toBe('published');
      const ordinary = randomUUID();
      await put(ordinary);
      await on('local-content.market.tr.on', false);
      expect(await status(id)).toBe('published');
      await on('local-content.market.ge.on', false);
      expect([await status(id), await status(ordinary)]).toEqual(['archived', 'published']);
      await expect(put(id)).rejects.toThrow(/not switched on/);

      await on('local-content.market.ge.on', true);
      await put(id);
      await sql`DELETE FROM harness.policies WHERE key = 'local-content.on'`;
      expect(await status(id)).toBe('archived');

      // Taken out at the desk: no way in, with the country on.
      await on('local-content.on', true);
      await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, TATO);
      await expect(put(id)).rejects.toThrow(/not switched on/);
      await sql`DELETE FROM questions WHERE category_id = ${cat}`;
      await on('local-content.on', false); await on('local-content.market.ge.on', false);
    });
  });

  describe('4: who wrote, who checked, and what stands behind a card', () => {
    const upTo = async (kind: string): Promise<Job> => {
      await desk.createOrder(order(1), TATO);
      for (;;) { const job = (await w.claim())!; if (job.kind === kind) return job; await w.run(job); await w.done(job, w.good(job, 'zorp')); }
    };

    it('the database starts no check on the maker whose work it is, in either direction', async () => {
      await expect(w.run(await upTo('local_check'), 'claude')).rejects.toThrow(/another maker/);
      await wipe(sql); await noIdeasToday(sql);
      await expect(w.run(await upTo('local_read'), 'claude')).rejects.toThrow(/another maker/);

      await wipe(sql); await noIdeasToday(sql);
      await desk.createOrder(order(1), TATO);
      const write = (await w.claim())!;
      await w.run(write, 'codex');
      await w.done(write, w.good(write, 'zorp'));
      await expect(w.run((await w.claim())!, 'codex')).rejects.toThrow(/another maker/);
    });

    it('maker and model come from the run: a result cannot say them, and an account cannot pose as the other maker', async () => {
      const check = await upTo('local_check');
      await expect(sql`SELECT harness.start_local_desk_run(${check.id}, ${check.lease_token}, 'local-checker', 'claude-premium-4', 'codex', 'gpt-test', 'v', 'w')`).rejects.toThrow(/not of maker/);
      await w.run(check);
      await w.done(check, { ...w.good(check, 'zorp'), checker_maker: 'claude', checker_model: 'invented' });
      const [q] = await questions(check.order_id!);
      expect(q).toMatchObject({ writer_maker: 'claude', writer_model: 'claude-test', checker_maker: 'codex', checker_model: 'gpt-test' });
      await expect(sql`UPDATE harness.local_desk_questions SET checker_maker = 'claude' WHERE id = ${q!.id}`).rejects.toThrow(/checked_by_another_maker/);
    });

    it('nothing counts without a run that ended well', async () => {
      const check = await upTo('local_check');
      await expect(w.done(check, w.good(check, 'zorp'))).rejects.toThrow(/no finished run/);
      await sql`UPDATE harness.runs SET status = 'failed' WHERE id = ${await w.run(check)}`;
      await expect(w.done(check, w.good(check, 'zorp'))).rejects.toThrow(/no finished run/);
    });

    it('no pass without a page and its sentence, nor without the repeat check', async () => {
      const check = await upTo('local_check');
      await w.run(check);
      for (const bad of [{ pass: true, compared: 9 }, { pass: true, compared: 9, proof: { url: 'orvel', title: '', quote: proof('zorp').quote } }, { pass: true, compared: 9, proof: { ...proof('zorp'), quote: 'short' } }, { pass: true, proof: proof('zorp') }]) {
        await expect(w.done(check, bad)).rejects.toThrow(/violates check constraint/);
      }
      expect(await w.done(check, w.good(check, 'zorp'))).toBe('ok');
    });

    it('no card with a language missing, and a translation changes neither the English nor the right option', async () => {
      const translate = await upTo('local_translate');
      await w.run(translate);
      const { ar: _gone, ...eleven } = texts('zorp');
      await w.done(translate, { texts: { ...eleven, en: { prompt: 'changed', options: ['a', 'b', 'c', 'd'] } } });
      const [q] = await questions(translate.order_id!);
      expect(q!.prompt.en).toContain('Who scored twice');
      expect(q!.options.map((o: { is_correct: boolean }) => o.is_correct)).toEqual([false, true, false, false]);
      const read = (await w.claim())!;
      await w.run(read);
      await expect(w.done(read, { pass: true })).rejects.toThrow(/local_desk_questions_ready/);
      expect(await sql`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
    });

    it('a refused translation is written again with what was wrong, three times at most', async () => {
      const first = await upTo('local_read');
      let read = first;
      for (let i = 0; i < 3; i += 1) {
        await w.run(read);
        await w.done(read, { pass: false, problems: { tr: 'asks something else' } });
        const next = await w.claim();
        if (i === 2) { expect(next!.kind).toBe('local_write'); break; }
        expect(next).toMatchObject({ kind: 'local_translate', input: { problems: { tr: 'asks something else' } } });
        await w.run(next!);
        await w.done(next!, { texts: texts('zorp') });
        read = (await w.claim())!;
      }
      expect((await questions(first.order_id!))[0]).toMatchObject({ state: 'refused', refused_why: 'language' });
    });

    it('the same question is kept once, whatever order it comes from', async () => {
      await desk.createOrder(order(1), TATO);
      await w.all('zorp');
      const again = await desk.createOrder(order(1, { market: 'tr' }), TATO);
      const write = (await w.claim())!;
      await w.run(write);
      await w.done(write, w.good(write, 'zorp'));
      expect(await questions(again.id)).toHaveLength(0);
    });
  });

  describe('5: one worker a job, one order a click, cancel means stop, and the night is counted right', () => {
    it('ten workers at once get ten different jobs or none', async () => {
      await desk.createOrder(order(5), TATO);
      const write = (await w.claim())!;
      await w.run(write);
      await w.done(write, w.good(write, 'zorp', 5));
      const got = (await Promise.all(Array.from({ length: 10 }, (_, i) => w.claim(GAMES, `w${i}`)))).filter((j) => j !== undefined);
      expect(got).toHaveLength(5);
      expect(new Set(got.map((j) => j!.id)).size).toBe(5);
    });

    it('confirming an idea many times, also by two people at once, makes one order', async () => {
      const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'ge', 'Tarnwick', ${sql.json({ ...idea(1), game: 'moneyDrop' })}) RETURNING id`;
      const all = await Promise.all([TATO, OTHER, TATO, OTHER, TATO].map((who) => desk.confirmIdea(id, {}, who)));
      expect(new Set(all.map((a) => a.order.id)).size).toBe(1);
      expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(1);
      expect(await sql`SELECT 1 FROM harness.local_desk_jobs WHERE kind = 'local_write'`).toHaveLength(1);
      await expect(desk.declineIdea(id, {}, TATO)).rejects.toThrow(/no longer open/);
    });

    it('a declined idea becomes no order, and its reason may follow', async () => {
      const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'ge', 'Tarnwick', ${sql.json({ ...idea(1), game: 'moneyDrop' })}) RETURNING id`;
      await desk.declineIdea(id, {}, TATO);
      await desk.declineIdea(id, { reason: 'club_history' }, TATO);
      expect((await sql`SELECT status, decline_reason FROM harness.local_desk_ideas`)[0]).toEqual({ status: 'declined', decline_reason: 'club_history' });
      await expect(desk.confirmIdea(id, {}, TATO)).rejects.toThrow(/no longer open/);
      expect((await desk.read(TATO)).ideas).toHaveLength(0);
    });

    it('the same press of the order button is one order', async () => {
      const press = order(2);
      const all = await Promise.all([1, 2, 3, 4].map(() => desk.createOrder(press, TATO)));
      expect(new Set(all.map((o) => o.id)).size).toBe(1);
      expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(1);
    });

    it('a cancelled order takes no late answer, at any step', async () => {
      for (const kind of ['local_write', 'local_check', 'local_translate', 'local_read']) {
        await wipe(sql); await noIdeasToday(sql);
        const made = await desk.createOrder(order(1), TATO);
        let job = (await w.claim())!;
        while (job.kind !== kind) { await w.run(job); await w.done(job, w.good(job, 'zorp')); job = (await w.claim())!; }
        await w.run(job);
        await desk.cancelOrder(made.id, TATO);
        expect(await w.done(job, w.good(job, 'zorp'))).toBe('stale');
        expect(await w.run(job)).toBeNull();
        expect(await w.claim()).toBeUndefined();
        expect((await orderRow(made.id)).state).toBe('cancelled');
        expect((await questions(made.id)).filter((q) => q.state !== 'refused')).toHaveLength(0);
        expect(await sql`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
      }
    });

    it('cancel and the last answer at the same moment leave one of the two, never both', async () => {
      for (let i = 0; i < 8; i += 1) {
        await wipe(sql); await noIdeasToday(sql);
        const made = await desk.createOrder(order(1), TATO);
        let job = (await w.claim())!;
        while (job.kind !== 'local_read') { await w.run(job); await w.done(job, w.good(job, 'zorp')); job = (await w.claim())!; }
        await w.run(job);
        const [said] = await Promise.all([w.done(job, { pass: true }), desk.cancelOrder(made.id, TATO).catch(() => 'finished')]);
        const cards = (await sql`SELECT 1 FROM harness.local_desk_cards`).length;
        expect([(await orderRow(made.id)).state, cards]).toEqual(said === 'ok' ? ['done', 1] : ['cancelled', 0]);
      }
    });

    it('only the one who ordered, or an admin, cancels', async () => {
      const made = await desk.createOrder(order(1), TATO);
      expect((await desk.read(OTHER)).orders[0]!.canCancel).toBe(false);
      await expect(desk.cancelOrder(made.id, OTHER)).rejects.toThrow(/your own/);
      await desk.cancelOrder(made.id, { ...OTHER, isAdmin: true });
    });

    it('what has begun counts for the night, cancelled or not; what never began does not', async () => {
      const first = await desk.createOrder(order(5), TATO);
      await expect(desk.createOrder(order(1), TATO)).rejects.toThrow(/max 5/);
      await desk.cancelOrder(first.id, TATO);
      const second = await desk.createOrder(order(5), TATO);
      await w.run((await w.claim())!);
      await desk.cancelOrder(second.id, TATO);
      await expect(desk.createOrder(order(1), TATO)).rejects.toThrow(/max 5/);
      expect((await desk.read(TATO)).nightlyCap).toMatchObject({ usedTotal: 5, usedByGameCountry: { 'moneyDrop:ge': 5 } });
      for (const market of ['tr', 'es', 'it']) await desk.createOrder(order(5, { market }), TATO);
      await expect(desk.createOrder(order(1, { market: 'fr' }), TATO)).rejects.toThrow(/max 20/);
    });

    it('orders pressed at the same moment do not get past the limit together', async () => {
      const all = await Promise.allSettled(Array.from({ length: 6 }, () => desk.createOrder(order(2), TATO)));
      expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    });

    it('a worker that stopped gives its job back, and an old lease counts no more', async () => {
      await desk.createOrder(order(1), TATO);
      const lost = (await w.claim())!;
      await w.run(lost);
      expect((await desk.read(TATO)).orders[0]!.stage).toBe('making');
      await sql`UPDATE harness.local_desk_jobs SET lease_until = now() - interval '1 minute' WHERE id = ${lost.id}`;
      expect((await desk.read(TATO)).orders[0]!.stage).toBe('waiting');
      const again = (await w.claim())!;
      expect([again.id === lost.id, again.attempts]).toEqual([true, 2]);
      expect(await w.done(lost, w.good(lost, 'zorp'))).toBe('stale');
      await w.run(again);
      expect(await w.done(again, w.good(again, 'zorp'))).toBe('ok');
    });

    it('waiting for an account costs no try; three real tries end the round', async () => {
      const made = await desk.createOrder(order(1), TATO);
      const back = async (job: Job, status: string) => { await sql`SELECT harness.local_desk_job_back(${job.id}, ${job.lease_token}, ${status}, 'no account')`; await sql`UPDATE harness.local_desk_jobs SET not_before = now() WHERE status = 'queued'`; };
      for (let i = 0; i < 5; i += 1) await back((await w.claim())!, 'defer');
      expect((await sql`SELECT attempts, status FROM harness.local_desk_jobs WHERE order_id = ${made.id}`)[0]).toEqual({ attempts: 0, status: 'queued' });
      for (let i = 0; i < 9; i += 1) await back((await w.claim())!, 'retry');
      expect(await w.claim()).toBeUndefined();
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'nothing', ready: 0 });
    });

    it('nothing is handed out while orders are shut or the harness is paused', async () => {
      await desk.createOrder(order(1), TATO);
      await sql`UPDATE harness.policies SET value = 'false' WHERE key = 'local_desk.orders_on'`;
      expect(await w.claim()).toBeUndefined();
      await sql`DELETE FROM harness.policies WHERE key = 'local_desk.orders_on'`;
      expect(await w.claim()).toBeUndefined();
      await open(sql);
      await sql`UPDATE harness.settings SET paused = true`;
      expect(await w.claim()).toBeUndefined();
      await open(sql);
      expect((await w.claim())!.kind).toBe('local_write');
    });
  });

  describe('3 and 7: only what can be made is offered, and an older worker can take none of it', () => {
    it('without a running maker no order is taken; other games never', async () => {
      await expect(desk.createOrder(order(1, { game: 'careerPath' }) as never, TATO)).rejects.toThrow(/nothing makes it/);
      await expect(sql`INSERT INTO harness.local_desk_orders (name, game, market, wanted, night_day, editor_id, editor_name) VALUES ('x', 'countdown', 'ge', 1, current_date, ${TATO.id}, 'x')`).rejects.toThrow(/has_maker/);
      await sql`UPDATE harness.worker_skills SET seen_at = now() - interval '1 hour'`;
      expect(await desk.read(TATO)).toMatchObject({ canOrder: true, makers: [] });
      await expect(desk.createOrder(order(1), TATO)).rejects.toThrow(/not running/);
    });

    it('the claims of older workers, and a new one that knows other games, find nothing', async () => {
      const made = await desk.createOrder(order(1), TATO);
      expect(await sql`SELECT * FROM harness.claim_job('old', 600)`).toHaveLength(0);
      expect(await sql`SELECT * FROM harness.claim_job('old', 600, ARRAY['pistas', 'ultimo', 'minuto', 'moneyDrop'])`).toHaveLength(0);
      expect(await w.claim(['countdown'])).toBeUndefined();
      expect(await w.claim([])).toBeUndefined();
      for (const kind of ['local_ideas', 'local_write', 'local_check', 'local_translate', 'local_read']) {
        await expect(sql`INSERT INTO harness.jobs (kind, agent_slug, brief_id) VALUES (${kind}, 'local-helper', ${made.id})`).rejects.toThrow(/harness_jobs_kind/);
      }
      expect((await sql`SELECT status, attempts FROM harness.local_desk_jobs WHERE order_id = ${made.id}`)[0]).toEqual({ status: 'queued', attempts: 0 });
    });

    it('both migrations go back and forth, with work in them', async () => {
      await desk.createOrder(order(1), TATO);
      await w.all('zorp');
      const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
      const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
      const shape = async () => JSON.stringify(await db`
        SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'harness' AND table_name LIKE 'local_desk%' ORDER BY 1, 2`)
        + JSON.stringify(await db`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid::regclass::text LIKE 'harness.local_desk%' ORDER BY 1, 2`)
        + JSON.stringify(await db`SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace AND p.proname LIKE '%local_%' ORDER BY 1`)
        + JSON.stringify(await db`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'local_%' ORDER BY 1`);
      try {
        const now = await shape();
        await db.unsafe(await file('rollbacks/20261231280100_desk_questions_stay_out_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231280000_desk_orders_rollback.sql'));
        expect((await db`SELECT to_regclass('harness.local_desk_questions') AS t`)[0]!.t).toBeNull();
        expect(await db`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
        // The desk as it is live today still works on it.
        await db`INSERT INTO harness.local_desk_orders (name, game, market, wanted, night_day, editor_id, editor_name) VALUES ('x', 'countdown', 'ge', 1, current_date, ${TATO.id}, 'x')`;
        await db`DELETE FROM harness.local_desk_orders`;
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231280000_desk_orders.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231280100_desk_questions_stay_out.sql')); });
        expect(await shape()).toBe(now);
        expect((await db`SELECT status FROM harness.agents WHERE slug = 'local-helper'`)[0]!.status).toBe('active');
      } finally { await db.end(); }
    });
  });
});
