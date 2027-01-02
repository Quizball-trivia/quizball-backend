import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GAMES, beginMorning, idea, line, noIdeasToday, oldOrder, open, order, passage, proof, question, texts, throwaway, wipe, type Job, seenOf } from './desk-line.js';

const TEST_DB = process.env.DESK_ORDERS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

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
    it('ideas come once a morning, and one click makes one order', async () => {
      await beginMorning(sql, 'all', ['ge', 'tr']);
      expect((await w.step('x'))!.kind).toBe('local_ideas');
      expect(await w.claim()).toBeUndefined();

      const morning = await desk.read(TATO);
      expect(morning.ideas).toHaveLength(3);
      expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(0);

      const first = morning.ideas.find((i) => i.topic.endsWith('1'))!;
      const made = await desk.confirmIdea(first.id, { count: 2, note: 'only finals' }, TATO);
      expect(made.order).toMatchObject({ wanted: 2, market: first.country, stage: 'waiting', ready: 0 });
      expect(await orderRow(made.order.id)).toMatchObject({ topic: 'Tarnwick cup finals 1', note: 'only finals', state: 'line' });
      // What makes its questions is the ordinary line (local-line.db.integration.test.ts); this queue has nothing more to do.
      expect(await w.claim()).toBeUndefined();
    });

    it('good, "this fact is wrong" and undo work on such a card, and the stock counts it', async () => {
      const made = await oldOrder(sql, order(1), TATO);
      await w.all('zorp');
      const card = (await desk.read(TATO, { country: 'ge' })).reviewQueue[0]!;
      const need = async () => (await desk.read(TATO, { country: 'ge' })).needs.find((n) => n.country === 'ge' && n.game === 'moneyDrop')?.have ?? 0;
      expect(await need()).toBe(1);
      const wrong = await desk.review(card.id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, TATO);
      expect(await need()).toBe(0);
      await desk.undoDecision(wrong.decisionId, TATO);
      expect(await need()).toBe(1);
      expect((await desk.review(card.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, card.id) }, TATO)).desk!.reviewQueue).toHaveLength(0);
      expect((await orderRow(made.id)).state).toBe('done');
    });

    it('what falls through is written again, at most three rounds, and the order says how many came', async () => {
      const made = await oldOrder(sql, order(2), TATO);
      const refuse = { pass: false, why: 'fact', note: 'another option is right' };
      for (let round = 1; round <= 3; round += 1) {
        const write = (await w.claim())!;
        expect(write.kind).toBe('local_write');
        await w.run(write);
        await w.done(write, { questions: [question(`r${round}a`), question(`r${round}b`)] });
        for (let i = 0; i < (round === 1 ? 2 : 1); i += 1) {
          const check = (await w.claim())!;
          await w.run(check);
          await w.done(check, round === 1 && i === 0 ? w.good(check, 'r1') : refuse);
        }
        if (round === 1) for (let i = 0; i < 4; i += 1) await w.step('r1');
      }
      expect(await w.claim()).toBeUndefined();
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ id: made.id, stage: 'short', ready: 1, wanted: 2 });
      expect((await sql`SELECT count(*)::int AS n FROM harness.local_desk_questions WHERE refused_why = 'fact'`)[0]!.n).toBe(3);
      // The second and third round asked only for the one that was missing.
      expect((await sql`SELECT wanted FROM harness.local_desk_briefs WHERE order_id = ${made.id} ORDER BY round`).map((b) => b.wanted)).toEqual([2, 1, 1]);
    });

    it('an order from which nothing came is not called done', async () => {
      const made = await oldOrder(sql, order(1), TATO);
      for (let i = 0; i < 3; i += 1) { const job = (await w.claim())!; await w.run(job); await w.done(job, { questions: [] }); }
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ id: made.id, state: 'failed', stage: 'nothing', ready: 0 });
    });
  });

  describe('1: the country is kept by the database, and nothing gets into the question bank', () => {
    it('no brief, question or job can have another country than its order', async () => {
      const made = await oldOrder(sql, order(1, { market: 'tr' }), TATO);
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

    it('no question of the desk gets into the question bank, whatever is switched on, approved or written', async () => {
      const made = await oldOrder(sql, order(1), TATO);
      const cat = randomUUID();
      await sql`INSERT INTO categories (id, slug, name) VALUES (${cat}, ${`tarnwick-${cat}`}, '{"en": "Tarnwick"}')`;
      const put = (id: string, status = 'published') => sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}, ${cat}, 'mcq_single', 'easy', ${status}, '{"en": "x"}')`;
      const on = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      await w.all('zorp');
      const [{ id }] = await questions(made.id);
      const refused = async () => { for (const status of ['published', 'draft', 'archived']) await expect(put(id, status)).rejects.toThrow(/stays out of the question bank/); };
      await refused();
      await on('local-content.on', true); await on('local-content.market.ge.on', true); await on('local-content.places.money-drop', 5);
      await desk.review(id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, id) }, TATO);
      await refused();
      // Nor by giving a row of the bank its id, and an ordinary question goes in as ever.
      const ordinary = randomUUID();
      await put(ordinary);
      await expect(sql`UPDATE questions SET id = ${id} WHERE id = ${ordinary}`).rejects.toThrow(/stays out/);
      await sql`UPDATE questions SET status = 'archived' WHERE id = ${ordinary}`;
      await sql`DELETE FROM questions WHERE category_id = ${cat}`;
      await sql`DELETE FROM harness.policies WHERE key IN ('local-content.on', 'local-content.market.ge.on', 'local-content.places.money-drop')`;
    });
  });

  describe('4: who wrote, who checked, and what stands behind a card', () => {
    const upTo = async (kind: string): Promise<Job> => {
      await oldOrder(sql, order(1), TATO);
      for (;;) { const job = (await w.claim())!; if (job.kind === kind) return job; await w.run(job); await w.done(job, w.good(job, 'zorp')); }
    };

    it('the database starts no check on the maker whose work it is, in either direction', async () => {
      await expect(w.run(await upTo('local_check'), 'claude')).rejects.toThrow(/another maker/);
      await wipe(sql); await noIdeasToday(sql);
      await expect(w.run(await upTo('local_read'), 'claude')).rejects.toThrow(/another maker/);

      await wipe(sql); await noIdeasToday(sql);
      await oldOrder(sql, order(1), TATO);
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

    it('no pass without a page, and only with a sentence that stands in the passage the next reader gets', async () => {
      const check = await upTo('local_check');
      await w.run(check);
      const whole = { pass: true, proof: proof('zorp'), passage: passage('zorp') };
      for (const bad of [{ ...whole, proof: undefined }, { ...whole, passage: undefined }, { ...whole, passage: 'The cup went home by train.' }, { ...whole, proof: { ...whole.proof, url: 'orvel' } }, { ...whole, proof: { ...whole.proof, quote: 'It rained' } }]) {
        await expect(w.done(check, bad)).rejects.toThrow(/violates check constraint|only with its page/);
      }
      expect(await w.done(check, whole)).toBe('ok');
    });

    it('nothing goes on without the blind reading of the passage and the look at what was asked before, each by another maker than the writer', async () => {
      const prove = await upTo('local_prove');
      const [q] = await questions(prove.order_id!);
      await expect(sql`UPDATE harness.local_desk_questions SET state = 'checked', compared = 9 WHERE id = ${q!.id}`).rejects.toThrow(/local_desk_questions_checked/);
      await expect(w.run(prove, 'claude')).rejects.toThrow(/another maker/);
      await w.run(prove);
      // The reader says yes or no to the words it was given. It cannot put others on the card.
      const shown = (await questions(prove.order_id!))[0]!.proof;
      await w.done(prove, { pass: true, quote: 'The cup went home by train.', proof: { quote: 'The cup went home by train.' } });
      expect((await questions(prove.order_id!))[0]!.proof).toEqual(shown);
      const compare = (await w.claim())!;
      expect(compare.kind).toBe('local_compare');
      await expect(w.run(compare, 'claude')).rejects.toThrow(/another maker/);
      await w.run(compare);
      await w.done(compare, { pass: false, note: 'asked already' });
      expect((await questions(prove.order_id!))[0]).toMatchObject({ state: 'refused', refused_why: 'repeat' });
    });

    it('a row of a table is shown with the line that heads it, which has to be of the page too', async () => {
      const check = await upTo('local_check');
      await w.run(check);
      const row = { ...proof('zorp'), heading: 'Year Winner Scorer' };
      await expect(w.done(check, { pass: true, proof: row, passage: passage('zorp') })).rejects.toThrow(/local_desk_questions_proof/);
      await w.done(check, { pass: true, proof: row, passage: `Year Winner Scorer\n${passage('zorp')}` });
      await w.all('zorp');
      expect((await sql`SELECT proof ->> 'quote' AS q FROM harness.local_desk_cards`)[0]!.q).toBe(`Year Winner Scorer\n${proof('zorp').quote}`);
    });

    it('a page that takes its own sentence back elsewhere ends the question as a wrong fact, not as a repeat', async () => {
      const compare = await upTo('local_compare');
      await w.run(compare);
      await w.done(compare, { pass: false, why: 'fact', note: 'corrected further down' });
      expect((await questions(compare.order_id!))[0]).toMatchObject({ state: 'refused', refused_why: 'fact' });
    });

    it('a passage from which the answer cannot be read is no proof: another page, three in all, then no card', async () => {
      const made = (await upTo('local_prove'));
      let prove = made;
      for (let i = 1; i <= 3; i += 1) {
        await w.run(prove);
        await w.done(prove, { pass: false, note: 'the passage is about another match' });
        const [q] = await questions(made.order_id!);
        if (i === 3) { expect(q).toMatchObject({ state: 'refused', refused_why: 'page' }); break; }
        expect(q).toMatchObject({ state: 'written', proof: null, passage: null });
        const again = (await w.claim())!;
        expect(again).toMatchObject({ kind: 'local_check', input: { failed: 'the passage is about another match' } });
        await w.run(again);
        await w.done(again, w.good(again, 'zorp'));
        prove = (await w.claim())!;
      }
      expect(await sql`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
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
      await oldOrder(sql, order(1), TATO);
      await w.all('zorp');
      const again = await oldOrder(sql, order(1, { market: 'tr' }), TATO);
      const write = (await w.claim())!;
      await w.run(write);
      await w.done(write, w.good(write, 'zorp'));
      expect(await questions(again.id)).toHaveLength(0);
    });
  });

  describe('5: one worker a job, one order a click, cancel means stop, and the night is counted right', () => {
    it('ten workers at once get ten different jobs or none', async () => {
      await oldOrder(sql, order(5), TATO);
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
      expect(await sql`SELECT 1 FROM harness.briefs WHERE local_game IS NOT NULL`).toHaveLength(1);
      // Nothing of it goes to the desk's own line.
      expect(await sql`SELECT 1 FROM harness.local_desk_jobs WHERE kind <> 'local_ideas'`).toHaveLength(0);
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

    it('sent again after its answer was lost it gives back the order that is there, also when the worker is away by then; a new one is refused', async () => {
      const press = order(2);
      const made = await desk.createOrder(press, TATO);
      await sql`UPDATE harness.worker_skills SET seen_at = now() - interval '1 hour'`;
      expect(await desk.createOrder(press, TATO)).toMatchObject({ id: made.id });
      await expect(desk.createOrder(order(1), TATO)).rejects.toThrow(/helper is not running/);
      // The same key of somebody else is a press of their own.
      await expect(desk.createOrder(press, OTHER)).rejects.toThrow(/helper is not running/);
      expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(1);
      // Orders are shut: that comes first.
      await sql`UPDATE harness.policies SET value = '"off"' WHERE key = 'local_desk.orders_on'`;
      await expect(desk.createOrder(press, TATO)).rejects.toThrow(/not open yet/);
    });

    it('a press whose answer was lost: its order is found by its key alone; looking changes nothing, and only given up it never makes one, however late it comes', async () => {
      const press = order(1);
      const made = await desk.createOrder(press, TATO);
      // Out of the list of the page: forty later ones, and older than two weeks.
      await sql`UPDATE harness.local_desk_orders SET created_at = now() - interval '20 days', state = 'done' WHERE id = ${made.id}`;
      expect((await desk.read(TATO)).orders).toHaveLength(0);
      expect(await desk.press(press.requestKey, TATO)).toMatchObject({ order: { id: made.id }, givenUp: false });
      expect(await desk.giveUpPress(press.requestKey, TATO)).toMatchObject({ order: { id: made.id }, givenUp: false });
      // Somebody else's key is nobody's here.
      expect((await desk.press(press.requestKey, OTHER)).order).toBeNull();

      // Another tab looks for it, more than once, before it has arrived: it arrives all the same.
      const slow = order(1);
      for (let i = 0; i < 3; i += 1) expect(await desk.press(slow.requestKey, TATO)).toEqual({ order: null, givenUp: false });
      expect(await sql`SELECT 1 FROM harness.local_desk_void_presses WHERE request_key = ${slow.requestKey}`).toHaveLength(0);
      const arrived = await desk.createOrder(slow, TATO);
      expect(await desk.press(slow.requestKey, TATO)).toMatchObject({ order: { id: arrived.id }, givenUp: false });

      const late = order(1);
      // Somebody else gives up what is not theirs: that is nothing to this one.
      await desk.giveUpPress(late.requestKey, OTHER);
      expect(await desk.press(late.requestKey, TATO)).toEqual({ order: null, givenUp: false });
      expect(await desk.giveUpPress(late.requestKey, TATO)).toEqual({ order: null, givenUp: true });
      expect(await desk.press(late.requestKey, TATO)).toEqual({ order: null, givenUp: true });
      await expect(desk.createOrder(late, TATO)).rejects.toThrow(/given up already/);
      expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(2);
      // Given up at the very moment it is placed: one of the two, and both say the same.
      for (let i = 0; i < 6; i += 1) {
        await wipe(sql); await noIdeasToday(sql);
        const both = order(1);
        const [placed, asked] = await Promise.all([desk.createOrder(both, TATO).then(() => true, () => false), desk.giveUpPress(both.requestKey, TATO)]);
        expect(asked.order !== null).toBe(placed);
        expect(await sql`SELECT 1 FROM harness.local_desk_orders`).toHaveLength(placed ? 1 : 0);
      }
      await sql`DELETE FROM harness.policies WHERE key = 'local_desk.orders_on'`;
      await expect(desk.press(press.requestKey, TATO)).rejects.toThrow(/not open yet/);
      await expect(desk.giveUpPress(press.requestKey, TATO)).rejects.toThrow(/not open yet/);
    });

    it('a cancelled order takes no late answer, at any step', async () => {
      for (const kind of ['local_write', 'local_check', 'local_prove', 'local_compare', 'local_translate', 'local_read']) {
        await wipe(sql); await noIdeasToday(sql);
        const made = await oldOrder(sql, order(1), TATO);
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
        const made = await oldOrder(sql, order(1), TATO);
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
      await sql`UPDATE harness.jobs SET status = 'running', started_at = now(), lease_owner = 'w', lease_token = gen_random_uuid(), lease_until = now() + interval '9 minutes' WHERE brief_id = (SELECT id FROM harness.briefs WHERE order_id = ${second.id})`;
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
      await oldOrder(sql, order(1), TATO);
      const lost = (await w.claim())!;
      await w.run(lost);
      await sql`UPDATE harness.local_desk_jobs SET lease_until = now() - interval '1 minute' WHERE id = ${lost.id}`;
      const again = (await w.claim())!;
      expect([again.id === lost.id, again.attempts]).toEqual([true, 2]);
      expect(await w.done(lost, w.good(lost, 'zorp'))).toBe('stale');
      await w.run(again);
      expect(await w.done(again, w.good(again, 'zorp'))).toBe('ok');
    });

    it('taken back while a worker is dead: its jobs end also with orders off, and nothing new is handed out', async () => {
      const [first, last] = [await oldOrder(sql, order(1), TATO), await oldOrder(sql, order(1), TATO)];
      const [one, two] = [(await w.claim())!, (await w.claim())!];
      await w.run(one);
      await sql`UPDATE harness.local_desk_jobs SET attempts = max_attempts WHERE id = ${two.id}`;
      await sql`UPDATE harness.policies SET value = '"off"' WHERE key = 'local_desk.orders_on'`;
      const running = async () => (await sql`SELECT 1 FROM harness.local_desk_jobs WHERE status = 'running'`).length;
      // A living worker keeps its job until its lease is over.
      expect(await w.claim()).toBeUndefined();
      expect(await running()).toBe(2);
      await sql`UPDATE harness.local_desk_jobs SET lease_until = now() - interval '1 second' WHERE status = 'running'`;
      expect(await w.claim()).toBeUndefined();
      expect(await running()).toBe(0);
      const state = async (id: string) => (await sql`SELECT j.status AS job, o.state AS "order" FROM harness.local_desk_jobs j JOIN harness.local_desk_orders o ON o.id = j.order_id WHERE o.id = ${id}`)[0];
      expect([await state(one.order_id!), await state(two.order_id!)]).toEqual([{ job: 'queued', order: 'running' }, { job: 'failed', order: 'failed' }]);
      expect(new Set([one.order_id, two.order_id])).toEqual(new Set([first.id, last.id]));
      expect(await sql`SELECT 1 FROM harness.local_desk_jobs WHERE kind = 'local_ideas' AND status = 'queued'`).toHaveLength(0);
    });

    const back = async (job: Job, error = 'waiting for an account: x', why = 'broken') => {
      await sql`SELECT harness.local_desk_job_back(${job.id}, ${job.lease_token}, ${error}, ${why})`;
      await sql`UPDATE harness.local_desk_jobs SET not_before = now() WHERE status = 'queued'`;
    };
    const spent = async () => (await sql<Array<{ n: number }>>`SELECT coalesce(sum(n), 0)::int AS n FROM harness.daily_claims`)[0]!.n;

    it('only waiting costs nothing; a call that was made is counted and never given back, and three of them are the end', async () => {
      await sql`DELETE FROM harness.daily_claims`;
      const made = await oldOrder(sql, order(1), TATO);
      for (let i = 0; i < 5; i += 1) await back((await w.claim())!);
      expect((await sql`SELECT attempts, status FROM harness.local_desk_jobs WHERE order_id = ${made.id}`)[0]).toEqual({ attempts: 0, status: 'queued' });
      expect(await spent()).toBe(0);
      // The provider was asked and said "limit": the same words, but not the same thing.
      for (let i = 0; i < 3; i += 1) { const job = (await w.claim())!; await w.run(job); await back(job); }
      expect(await spent()).toBe(3);
      expect(await w.claim()).toBeUndefined();
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'trouble', endedBy: 'fault', ready: 0, refused: {} });
    });

    it('waiting between two calls loses no try when the first went well, and does when it did not', async () => {
      await oldOrder(sql, order(1), TATO);
      await sql`UPDATE harness.local_desk_jobs SET attempts = 2 WHERE kind = 'local_write'`;
      const last = (await w.claim())!;
      expect(last.attempts).toBe(3);
      await w.run(last);
      await back(last, 'waiting for its turn: the harness is paused', 'waits');
      expect((await sql`SELECT status, attempts FROM harness.local_desk_jobs WHERE id = ${last.id}`)[0]).toEqual({ status: 'queued', attempts: 2 });
      const again = (await w.claim())!;
      await sql`UPDATE harness.runs SET status = 'failed' WHERE id = ${await w.run(again)}`;
      await back(again, 'waiting for an account: limit', 'waits');
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ stage: 'trouble', endedBy: 'fault' });
    });

    it('a fault of ours is not called a refusal of the question', async () => {
      const check = await upToCheck();
      for (let i = 0, job = check; i < 3; i += 1) { await w.run(job); await back(job, 'the program stopped'); if (i < 2) job = (await w.claim())!; }
      expect((await questions(check.order_id!))[0]).toMatchObject({ refused_why: 'broken' });
      await wipe(sql); await noIdeasToday(sql);
      const proofless = await upToCheck();
      for (let i = 0, job = proofless; i < 3; i += 1) { await w.run(job); await back(job, 'the page answered 404', 'page'); if (i < 2) job = (await w.claim())!; }
      expect((await questions(proofless.order_id!))[0]).toMatchObject({ refused_why: 'page' });
    });
    const upToCheck = async () => { await oldOrder(sql, order(1), TATO); const write = (await w.claim())!; await w.run(write); await w.done(write, w.good(write, 'zorp')); return (await w.claim())!; };

    it('nobody waits longer than two days, and ideas of another day are not made', async () => {
      const made = await oldOrder(sql, order(1), TATO);
      await sql`UPDATE harness.local_desk_orders SET created_at = now() - interval '49 hours' WHERE id = ${made.id}`;
      await sql`INSERT INTO harness.local_desk_jobs (kind, agent_slug, game, idea_day) VALUES ('local_ideas', 'local-helper', 'moneyDrop', current_date - 2)`;
      expect(await w.claim()).toBeUndefined();
      expect((await desk.read(TATO)).orders[0]).toMatchObject({ state: 'failed', stage: 'trouble', endedBy: 'waited' });
      expect((await sql`SELECT status FROM harness.local_desk_jobs WHERE idea_day = current_date - 2`)[0]!.status).toBe('failed');
    });

    it('every run asks again for the switch, the pause, the day\'s budget and the places of the moment, and two at once cannot share the last', async () => {
      await oldOrder(sql, order(1), TATO); await oldOrder(sql, order(1, { market: 'tr' }), TATO);
      await sql`UPDATE harness.runs SET status = 'succeeded' WHERE status = 'running'`;
      await sql`UPDATE harness.accounts SET max_parallel = 9`;
      const jobs = [(await w.claim())!, (await w.claim())!];
      const start = (job: Job) => sql`SELECT harness.start_local_desk_run(${job.id}, ${job.lease_token}, 'local-helper', 'claude-premium-4', 'claude', 'x', 'x', 'x') AS id`;
      const shut = async (why: RegExp) => { await expect(start(jobs[0]!)).rejects.toThrow(why); expect(await spent()).toBe(0); };
      await sql`DELETE FROM harness.daily_claims`;
      await sql`UPDATE harness.policies SET value = '"off"' WHERE key = 'local_desk.orders_on'`; await shut(/desk waits: orders are off/);
      await open(sql); await sql`UPDATE harness.settings SET paused = true`; await shut(/desk waits: the harness is paused/);
      await open(sql); await sql`UPDATE harness.settings SET daily_run_limit = 0`; await shut(/desk waits: the runs of the day/);
      await open(sql); await sql`UPDATE harness.agents SET status = 'paused' WHERE slug = 'local-helper'`; await shut(/desk waits: its agent is paused/);
      await sql`UPDATE harness.agents SET status = 'active' WHERE slug = 'local-helper'`;

      for (const last of [sql`UPDATE harness.settings SET daily_run_limit = 1`, sql`UPDATE harness.settings SET max_concurrent_runs = 1`]) {
        await open(sql); await sql`DELETE FROM harness.daily_claims`; await sql`UPDATE harness.runs SET status = 'succeeded' WHERE status = 'running'`;
        await last;
        const all = await Promise.allSettled(jobs.map(start));
        expect(all.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await spent()).toBe(1);
      }
      await sql`UPDATE harness.runs SET status = 'succeeded' WHERE status = 'running'`;
      await sql`UPDATE harness.accounts SET max_parallel = 2`;
    });

    it('each run begins the lease anew, and after its end nothing starts, counts or goes back', async () => {
      await oldOrder(sql, order(1), TATO);
      const job = (await w.claim())!;
      const left = async () => Number((await sql`SELECT extract(epoch FROM lease_until - now()) AS s FROM harness.local_desk_jobs WHERE id = ${job.id}`)[0]!.s);
      await sql`UPDATE harness.local_desk_jobs SET lease_until = now() + interval '20 seconds' WHERE id = ${job.id}`;
      await w.run(job);
      expect(await left()).toBeGreaterThan(590);
      await sql`UPDATE harness.local_desk_jobs SET lease_until = now() - interval '1 second' WHERE id = ${job.id}`;
      const calls = await spent();
      expect(await w.run(job)).toBeNull();
      expect(await spent()).toBe(calls);
      expect(await w.done(job, w.good(job, 'zorp'))).toBe('stale');
      expect((await sql`SELECT harness.local_desk_job_back(${job.id}, ${job.lease_token}, 'x') AS ok`)[0]!.ok).toBe(false);
      expect((await w.claim())!.id).toBe(job.id);
    });

    it('a seat takes no more desk runs than its places, beside those of the ordinary line, also when two ask at once', async () => {
      await sql`UPDATE harness.accounts SET max_parallel = 2 WHERE id = 'claude-premium-4'`;
      await sql`UPDATE harness.runs SET status = 'succeeded' WHERE status = 'running'`;
      const [{ id: ordinary }] = await sql<Array<{ id: string }>>`INSERT INTO harness.runs (agent_slug, account_id, provider, model, prompt_version, worker) VALUES ('question-maker', 'claude-premium-4', 'claude', 'x', 'x', 'x') RETURNING id`;
      await oldOrder(sql, order(1), TATO); await oldOrder(sql, order(1, { market: 'tr' }), TATO);
      const jobs = [(await w.claim())!, (await w.claim())!];
      const start = (job: Job) => sql`SELECT harness.start_local_desk_run(${job.id}, ${job.lease_token}, 'local-helper', 'claude-premium-4', 'claude', 'x', 'x', 'x') AS id`;
      const all = await Promise.allSettled(jobs.map(start));
      expect(all.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(String((all.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/seat full/);
      await sql`UPDATE harness.runs SET status = 'succeeded' WHERE id = ${ordinary}`;
      await start(jobs[all.findIndex((r) => r.status === 'rejected')]!);
      await sql`UPDATE harness.runs SET status = 'succeeded' WHERE status = 'running'`;
    });

    it('nothing is handed out while orders are shut or the harness is paused', async () => {
      await oldOrder(sql, order(1), TATO);
      for (const shut of ['off', true, false, 'everybody']) {
        await sql`UPDATE harness.policies SET value = ${sql.json(shut)} WHERE key = 'local_desk.orders_on'`;
        expect(await w.claim()).toBeUndefined();
      }
      await sql`DELETE FROM harness.policies WHERE key = 'local_desk.orders_on'`;
      expect(await w.claim()).toBeUndefined();
      await open(sql);
      await sql`UPDATE harness.settings SET paused = true`;
      expect(await w.claim()).toBeUndefined();
      await open(sql);
      expect((await w.claim())!.kind).toBe('local_write');
    });
  });

  describe('2: who may see and order', () => {
    const ADMIN = { ...OTHER, isAdmin: true };
    const cards = async (who: typeof TATO) => (await desk.read(who, { country: 'ge' })).reviewQueue.length;

    it('off, admins, editors: for reading and for every press', async () => {
      const made = await oldOrder(sql, order(1), ADMIN);
      await w.all('zorp');
      const newIdea = async () => (await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'ge', 'Tarnwick', ${sql.json({ ...idea(1), game: 'moneyDrop' })}) RETURNING id`)[0]!.id;
      const id = await newIdea();
      const shut = async (who: typeof TATO) => {
        const page = await desk.read(who, { country: 'ge' });
        expect(page).toMatchObject({ canOrder: false, makers: [], ideas: [], orders: [], reviewQueue: [], openTotal: 0, nightlyCap: { usedTotal: 0 } });
        expect(JSON.stringify(page)).not.toMatch(/zorp|Tarnwick/);
        for (const press of [() => desk.createOrder(order(1), who), () => desk.confirmIdea(id, {}, who), () => desk.declineIdea(id, {}, who), () => desk.cancelOrder(made.id, who)]) await expect(press()).rejects.toThrow(/not open yet/);
        const card = (await questions(made.id))[0]!;
        await expect(desk.review(card.id, { game: 'moneyDrop', market: 'ge', action: 'good', note: '', seen: await seenOf(sql, card.id) }, who)).rejects.toThrow(/not found/i);
      };
      await open(sql, 'admins');
      await shut(TATO);
      expect([(await desk.read(ADMIN)).orders.length, await cards(ADMIN)]).toEqual([1, 1]);
      await sql`UPDATE harness.policies SET value = '"off"' WHERE key = 'local_desk.orders_on'`;
      await shut(TATO); await shut(ADMIN);
      await sql`DELETE FROM harness.policies WHERE key = 'local_desk.orders_on'`;
      await shut(ADMIN);
      await open(sql, 'editors');
      expect([(await desk.read(TATO)).orders.length, await cards(TATO)]).toEqual([1, 1]);
    });

    it('a no belongs to whoever said it: only they or an admin give the reason, and it stays theirs', async () => {
      const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_ideas (status, day, country, prompt, plan) VALUES ('new', current_date, 'ge', 'Tarnwick', ${sql.json({ ...idea(1), game: 'moneyDrop' })}) RETURNING id`;
      await desk.declineIdea(id, { reason: 'wrong_level' }, TATO);
      await expect(desk.declineIdea(id, { reason: 'not_local' }, OTHER)).rejects.toThrow(/somebody else/i);
      await desk.declineIdea(id, { reason: 'club_history' }, ADMIN);
      expect((await sql`SELECT editor_id, editor_name, decline_reason FROM harness.local_desk_ideas`)[0]).toEqual({ editor_id: TATO.id, editor_name: TATO.name, decline_reason: 'club_history' });
    });
  });

  describe('9: what was asked before', () => {
    it('is read whole, a page at a time, in the order of the ids', async () => {
      const cat = randomUUID();
      await sql`INSERT INTO categories (id, slug, name) VALUES (${cat}, ${`t-${cat}`}, '{"en": "x"}')`;
      for (let i = 0; i < 7; i += 1) {
        const [{ id }] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${cat}, 'mcq_single', 'easy', ${i === 6 ? 'archived' : 'published'}, ${sql.json({ en: `bank ${i}` })}) RETURNING id`;
        await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json({ type: 'mcq_single', options: [{ id: 'a', text: { en: 'no' }, is_correct: false }, { id: 'b', text: { en: `right ${i}` }, is_correct: true }] })})`;
        await sql`INSERT INTO room_pool (game, difficulty, fingerprint, item_id, payload, tags, enabled) VALUES ('zone_match', 'easy', ${`kick-${i}`}, ${`kick-${i}`}, ${sql.json({ prompt: { en: `kick ${i}` }, options: [{ en: 'no' }, { en: `right ${i}` }], correctIndex: 1 })}, ARRAY['mcq'], ${i !== 6})`;
      }
      await oldOrder(sql, order(3), TATO);
      const write = (await w.claim())!; await w.run(write); await w.done(write, w.good(write, 'zorp', 3));
      const read = async (part: string, size: number) => {
        const got: Array<{ id: string; prompt: string; answer: string }> = [];
        for (let after = ''; ;) {
          const [{ page }] = await sql<Array<{ page: typeof got }>>`SELECT harness.local_desk_asked(${part}, ${after}, ${size}) AS page`;
          got.push(...page);
          if (page.length < size) return got;
          after = page.at(-1)!.id;
        }
      };
      for (const [part, n] of [['bank', 6], ['kick-off', 6], ['desk', 3], ['line', 0]] as const) {
        const all = await read(part, 2);
        expect([part, all.length, new Set(all.map((x) => x.id)).size]).toEqual([part, n, n]);
        expect(all.map((x) => x.id)).toEqual([...all.map((x) => x.id)].sort());
        expect(await read(part, 5000)).toEqual(all);
      }
      expect((await read('bank', 2)).map((x) => `${x.prompt} ${x.answer}`).sort()[0]).toBe('bank 0 right 0');
      await sql`DELETE FROM question_payloads`; await sql`DELETE FROM questions WHERE category_id = ${cat}`; await sql`DELETE FROM room_pool`;
    });
  });

  describe('3 and 7: only what can be made is offered, and an older worker can take none of it', () => {
    it('without a running maker no order is taken; other games never', async () => {
      await expect(desk.createOrder(order(1, { game: 'careerPath' }) as never, TATO)).rejects.toThrow(/nothing makes it/);
      await expect(sql`INSERT INTO harness.local_desk_orders (name, game, market, wanted, night_day, editor_id, editor_name, request_key) VALUES ('x', 'countdown', 'ge', 1, current_date, ${TATO.id}, 'x', gen_random_uuid())`).rejects.toThrow(/has_maker/);
      await sql`UPDATE harness.worker_skills SET seen_at = now() - interval '1 hour'`;
      expect(await desk.read(TATO)).toMatchObject({ canOrder: true, makers: [] });
      await expect(desk.createOrder(order(1), TATO)).rejects.toThrow(/not running/);
    });

    it('the claims of older workers, and a new one that knows other games, find nothing', async () => {
      const made = await oldOrder(sql, order(1), TATO);
      expect(await sql`SELECT * FROM harness.claim_job('old', 600)`).toHaveLength(0);
      expect(await sql`SELECT * FROM harness.claim_job('old', 600, ARRAY['pistas', 'ultimo', 'minuto', 'moneyDrop'])`).toHaveLength(0);
      expect(await w.claim(['countdown'])).toBeUndefined();
      expect(await w.claim([])).toBeUndefined();
      for (const kind of ['local_ideas', 'local_write', 'local_check', 'local_prove', 'local_compare', 'local_translate', 'local_read']) {
        await expect(sql`INSERT INTO harness.jobs (kind, agent_slug, brief_id) VALUES (${kind}, 'local-helper', ${made.id})`).rejects.toThrow(/harness_jobs_kind/);
      }
      expect((await sql`SELECT status, attempts FROM harness.local_desk_jobs WHERE order_id = ${made.id}`)[0]).toEqual({ status: 'queued', attempts: 0 });
    });

    it('an older server places no order, and an order it cancels does not come back to life', async () => {
      // What main's server writes: neither the key of a press nor an idea, and no job.
      await expect(sql`INSERT INTO harness.local_desk_orders (name, game, market, wanted, difficulty, topic, state, night_day, brief_id, editor_id, editor_name) VALUES ('x', 'moneyDrop', 'ge', 1, 'easy', '', 'queued', current_date, NULL, ${TATO.id}, 'x')`).rejects.toThrow(/from_a_press/);
      const oldCancel = (id: string) => sql`UPDATE harness.local_desk_orders SET state = 'cancelled', cancelled_at = now() WHERE id = ${id}`;

      const queued = await oldOrder(sql, order(1), TATO);
      await oldCancel(queued.id);
      expect(await w.claim()).toBeUndefined();
      expect((await sql`SELECT status FROM harness.local_desk_jobs WHERE order_id = ${queued.id}`)[0]!.status).toBe('cancelled');

      const claimed = await oldOrder(sql, order(1), TATO);
      const job = (await w.claim())!;
      await oldCancel(claimed.id);
      expect(await w.run(job)).toBeNull();
      expect((await orderRow(claimed.id)).state).toBe('cancelled');

      const running = await oldOrder(sql, order(1), TATO);
      const write = (await w.claim())!;
      await w.run(write);
      await oldCancel(running.id);
      expect(await w.done(write, w.good(write, 'zorp'))).toBe('stale');
      expect(await questions(running.id)).toHaveLength(0);
      // The policy of today's server is a plain true: it stays shut for "admins" and "editors", and true opens nothing here.
      expect((await sql`SELECT value = 'true' AS opens FROM harness.policies WHERE key = 'local_desk.orders_on'`)[0]!.opens).toBe(false);
    });

    it('the game step taken back and put in again gives nobody a question twice', async () => {
      const made = await oldOrder(sql, order(1), TATO);
      await w.all('zorp');
      const [q] = await questions(made.id);
      await sql`INSERT INTO harness.local_desk_served (user_id, question_id, day) VALUES (${TATO.id}, ${q!.id}, current_date)`;
      const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
      const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
      try {
        await db.unsafe(await file('rollbacks/20261231290000_desk_questions_in_money_drop_rollback.sql'));
        expect(await db`SELECT 1 FROM pg_proc WHERE proname = 'local_desk_draw'`).toHaveLength(0);
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231290000_desk_questions_in_money_drop.sql')); });
        expect(await db`SELECT user_id, question_id FROM harness.local_desk_served`).toEqual([{ user_id: TATO.id, question_id: q!.id }]);
      } finally { await db.end(); }
    });

    it('no question becomes ready, and no card is made, without exactly one right option', async () => {
      for (const [mark, right] of [['none', []], ['two', [0, 1]]] as const) {
        await wipe(sql); await noIdeasToday(sql);
        const made = await oldOrder(sql, order(1), TATO);
        const write = (await w.claim())!;
        await w.run(write);
        const q = question(mark);
        await w.done(write, { questions: [{ ...q, options: q.options.map((o, i) => ({ ...o, is_correct: (right as readonly number[]).includes(i) })) }] });
        for (let i = 0; i < 4; i += 1) await w.step(mark);
        const read = (await w.claim())!;
        expect(read.kind).toBe('local_read');
        await w.run(read);
        await expect(w.done(read, { pass: true }), mark).rejects.toThrow(/one_right/);
        expect((await questions(made.id)).map((x) => x.state)).toEqual(['translated']);
        expect(await sql`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
      }
    });

    it('the rule of one right option comes over a question that breaks it, leaves that one alone, and holds for the next', async () => {
      const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
      const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
      const valid = async () => (await db`SELECT convalidated FROM pg_constraint WHERE conname = 'local_desk_questions_one_right'`)[0]?.convalidated as boolean | undefined;
      const put = () => db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231290200_desk_question_one_right.sql')); });
      const back = async () => { await db.unsafe(await file('rollbacks/20261231290200_desk_question_one_right_rollback.sql')); };
      try {
        const made = await oldOrder(sql, order(2), TATO);
        await w.all('zorp', 2);
        const [old, other] = await questions(made.id);
        expect(await valid()).toBe(true);
        await back();
        expect(await valid()).toBeUndefined();
        const bad = db`(SELECT jsonb_agg(o || '{"is_correct": false}') FROM jsonb_array_elements(options) AS o)`;
        await db`UPDATE harness.local_desk_questions SET options = ${bad} WHERE id = ${old!.id}`;
        const before = JSON.stringify(await db`SELECT * FROM harness.local_desk_questions ORDER BY id`);
        await put();
        expect(await valid()).toBe(false);
        expect(JSON.stringify(await db`SELECT * FROM harness.local_desk_questions ORDER BY id`)).toBe(before);
        for (const wrong of [bad, db`(SELECT jsonb_agg(o - 'is_correct') FROM jsonb_array_elements(options) AS o)`, db`(SELECT jsonb_agg(o || '{"is_correct": true}') FROM jsonb_array_elements(options) AS o)`])
          await expect(db`UPDATE harness.local_desk_questions SET options = ${wrong} WHERE id = ${other!.id}`).rejects.toThrow(/one_right/);
        // The old one can still be taken out.
        await db`UPDATE harness.local_desk_questions SET state = 'refused', refused_why = 'broken' WHERE id = ${old!.id}`;
        await back(); await put();
        expect(await valid()).toBe(true);
      } finally {
        if ((await valid()) === undefined) await put();
        await db.end();
      }
    });

    it('the migrations go back and forth, with work in them and with orders from before', async () => {
      const trial = await oldOrder(sql, order(1), TATO);
      await w.all('zorp');
      // Said of the trial's question, and of one of the bank.
      const [asked] = await questions(trial.id);
      const wrong = await desk.review(asked!.id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, TATO);
      await desk.undoDecision(wrong.decisionId, TATO);
      await desk.review(asked!.id, { game: 'moneyDrop', market: 'ge', action: 'not_good', reason: 'fact_wrong', note: '' }, TATO);
      const bank = '00000000-0000-4000-8000-0000000000aa';
      await sql`INSERT INTO harness.local_desk_decisions (editor_id, editor_name, game, market, question_id, action) VALUES (${TATO.id}, 'x', 'moneyDrop', 'ge', ${bank}, 'good')`;
      await sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('local-moneyDrop', 'home:ge', ${bank}, 'good', 'x', 'x')`;
      await sql`INSERT INTO harness.home_item_checks (challenge_type, question_id, point, passed, checked_by, seen) VALUES ('moneyDrop', ${bank}, 'b', true, 'x', ${'0'.repeat(32)}) ON CONFLICT DO NOTHING`;
      const said = async () => (await sql`
        SELECT (SELECT array_agg(DISTINCT question_id::text) FROM harness.local_desk_decisions) AS decisions, (SELECT array_agg(DISTINCT question_id::text) FROM harness.local_desk_fact_flags) AS flags,
               (SELECT array_agg(item_id) FROM harness.content_marks) AS marks, (SELECT array_agg(question_id::text) FROM harness.home_item_checks WHERE question_id IN (${bank}, ${asked!.id})) AS checks`)[0]!;
      expect((await said()).checks).toHaveLength(2);
      // From before the migration, whose rules are for new rows only.
      await sql`ALTER TABLE harness.local_desk_orders DROP CONSTRAINT local_desk_orders_from_a_press`;
      const before = (await sql<Array<{ id: string }>>`INSERT INTO harness.local_desk_orders (name, game, market, wanted, night_day, editor_id, editor_name, state)
        SELECT 'old', 'moneyDrop', 'ge', 1, current_date, ${TATO.id}, 'x', s FROM unnest(ARRAY['done', 'cancelled']) s RETURNING id`).map((x) => x.id).sort();
      await sql`ALTER TABLE harness.local_desk_orders ADD CONSTRAINT local_desk_orders_from_a_press CHECK (request_key IS NOT NULL OR idea_id IS NOT NULL) NOT VALID`;
      const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
      const db = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
      const shape = async () => JSON.stringify(await db`
        SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'harness' AND table_name LIKE 'local_desk%' ORDER BY 1, 2`)
        + JSON.stringify(await db`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid::regclass::text LIKE 'harness.local_desk%' ORDER BY 1, 2`)
        + JSON.stringify(await db`SELECT p.oid::regprocedure::text AS f, CASE WHEN p.proname <> 'local_desk_approved' THEN md5(p.prosrc) END AS body FROM pg_proc p WHERE p.pronamespace = 'harness'::regnamespace AND p.proname LIKE '%local_%' ORDER BY 1`)
        + JSON.stringify(await db`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'local_%' ORDER BY 1`);
      try {
        const now = await shape();
        // The ordinary line, and the draw of the dailies, stand on all of these: they go first, and come back last.
        await db.unsafe(await file('rollbacks/20270104000000_country_levels_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231391200_local_topics_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390900_local_campaigns_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390800_local_ideas_by_country_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390500_local_today_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390400_open_by_the_checks_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390300_local_questions_in_four_dailies_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390250_local_cards_follow_the_text_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231390200_local_questions_by_the_line_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231290200_desk_question_one_right_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231290100_desk_questions_by_hand_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231290000_desk_questions_in_money_drop_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231280100_desk_questions_stay_out_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231280000_desk_orders_rollback.sql'));
        for (const gone of ['questions', 'jobs', 'briefs', 'void_presses', 'served']) expect((await db`SELECT to_regclass(${`harness.local_desk_${gone}`}) AS t`)[0]!.t, gone).toBeNull();
        expect(await db`SELECT 1 FROM harness.local_desk_cards`).toHaveLength(0);
        expect(await said()).toEqual({ decisions: [bank], flags: null, marks: [bank], checks: [bank] });
        // The orders of the trial are known by name, and the ones from before stay when those go: the line of the runbook.
        expect(await db`SELECT id FROM harness.local_desk_orders ORDER BY id`).toHaveLength(3);
        expect((await db`SELECT order_id FROM harness.desk_trial_orders`).map((x) => x.order_id)).toEqual([trial.id]);
        await db`DELETE FROM harness.local_desk_orders WHERE id IN (SELECT order_id FROM harness.desk_trial_orders)`;
        expect((await db`SELECT id FROM harness.local_desk_orders ORDER BY id`).map((x) => x.id)).toEqual(before);
        // The desk as it is live today still works on it.
        await db`DELETE FROM harness.local_desk_orders`;
        await db`INSERT INTO harness.local_desk_orders (name, game, market, wanted, night_day, editor_id, editor_name, state)
                 SELECT 'x', g, 'ge', 1, current_date, ${TATO.id}, 'x', s FROM unnest(ARRAY['countdown', 'careerPath']) g, unnest(ARRAY['queued', 'running', 'done']) s`;
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231280000_desk_orders.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231280100_desk_questions_stay_out.sql')); });
        expect((await db`SELECT state, count(*)::int AS n FROM harness.local_desk_orders GROUP BY 1 ORDER BY 1`).map((x) => [x.state, x.n])).toEqual([['cancelled', 4], ['done', 2]]);
        // And back again with those rows in it.
        await db.unsafe(await file('rollbacks/20261231280100_desk_questions_stay_out_rollback.sql'));
        await db.unsafe(await file('rollbacks/20261231280000_desk_orders_rollback.sql'));
        expect((await db`SELECT count(*)::int AS n FROM harness.local_desk_orders`)[0]!.n).toBe(6);
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231280000_desk_orders.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231280100_desk_questions_stay_out.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231290000_desk_questions_in_money_drop.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231290100_desk_questions_by_hand.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231290200_desk_question_one_right.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390200_local_questions_by_the_line.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390250_local_cards_follow_the_text.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390300_local_questions_in_four_dailies.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390400_open_by_the_checks.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390500_local_today.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390800_local_ideas_by_country.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231390900_local_campaigns.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20261231391200_local_topics.sql')); });
        await db.begin(async (tx) => { await tx.unsafe(await file('migrations/20270104000000_country_levels.sql')); });
        expect(await shape()).toBe(now);
        expect((await db`SELECT status FROM harness.agents WHERE slug = 'local-helper'`)[0]!.status).toBe('active');
      } finally { await db.end(); }
    });
  });
});

it('these suites run on nothing but a throwaway database of this machine', () => {
  for (const url of ['postgresql://x@db.orvel.example:5432/quizball_room_test_ci_run', 'postgresql://x@127.0.0.1:5432/postgres', 'postgresql://x@127.0.0.1:5432/quizball', 'postgresql://x@127.0.0.1:5432/quizball_room_test_a?host=db.orvel.example']) expect(() => throwaway(url)).toThrow(/Refused/);
  expect(throwaway('postgresql://x@127.0.0.1:5432/quizball_room_test_ci_run')).toContain('ci_run');
});

it('the migrations pass the release runner\'s rules, and none waits long for a table the game reads', async () => {
  const { classifyMigration } = await import('../../scripts/migration-safety.mjs' as string) as { classifyMigration: (body: string) => { nonTransactional: boolean } };
  const file = (path: string) => readFile(new URL(`../../supabase/${path}`, import.meta.url), 'utf8');
  for (const name of ['20261231280000_desk_orders', '20261231280100_desk_questions_stay_out', '20261231290000_desk_questions_in_money_drop', '20261231290100_desk_questions_by_hand', '20261231290200_desk_question_one_right']) {
    expect(classifyMigration(await file(`migrations/${name}.sql`)).nonTransactional, name).toBe(false);
  }
  for (const body of [await file('migrations/20261231280100_desk_questions_stay_out.sql'), await file('rollbacks/20261231280100_desk_questions_stay_out_rollback.sql')]) {
    expect(body.match(/lock_timeout = '(\w+)'/g)).toEqual(["lock_timeout = '2s'"]);
    // Before the first statement that takes the lock.
    expect(body.indexOf('lock_timeout')).toBeLessThan(body.search(/CREATE TRIGGER|DROP TRIGGER/));
  }
});
