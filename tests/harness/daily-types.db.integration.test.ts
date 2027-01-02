import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { ONE_OF_EACH, career, chain, clues, countdown, inAll, lineUp, statement } from './daily-types.fixtures.js';
import { wordsOf, type Step, type TypeDraft } from '../../src/modules/harness/harness.daily-types.rules.js';

/**
 * The Daily questions maker on real Postgres: a day's drafts go through every step, answered through the function the
 * worker calls, are published, shared with a partner and taken out again. Invented questions only.
 *   DAILY_TYPES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_types
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres>, shown: [] as string[] }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (work: (tx: unknown) => Promise<unknown>) => db.sql.begin((tx) => work(tx)) }));
vi.mock('../../src/modules/partners/games/dailies/content-pool.js', () => ({ publicDailyQuestionIds: async () => db.shown }));
const url = process.env.DAILY_TYPES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { dailyTypes } = await import('../../src/modules/harness/harness.daily-types.js');

type J = Record<string, any>;
const HOME = '7a7a7a7a-7777-4777-8777-7777777a7a01';
const OPEN = '7a7a7a7a-7777-4777-8777-7777777a7a02';
const CLOSED = '7a7a7a7a-7777-4777-8777-7777777a7a03';
const PARTNER = 'moon-partner';
/** Late in the evening of a day in Tbilisi, `days` after today. */
const late = (days = 0) => new Date(`${new Date(Date.now() + days * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' })}T19:30:00Z`);

/** The game keeps its footballers for a minute: every test comes a minute after the last one. */
const clock = Date.now.bind(Date);
let ahead = 0;
vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);

describe.skipIf(!url)('the Daily questions maker on real Postgres', () => {
  let perDay = 40;
  const s = () => db.sql;
  const set = (key: string, value: unknown) => s()`UPDATE harness.policies SET value = ${s().json(value as never)} WHERE key = ${key}`;
  async function add(d: TypeDraft, over: { status?: string; category?: string; payload?: J; age?: number } = {}): Promise<string> {
    const [q] = await s()<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt, created_at, updated_at) SELECT ${over.category ?? OPEN}, ${d.kind}, ${d.difficulty}, ${over.status ?? 'draft'}, ${s().json(d.prompt as never)}, t, t FROM (SELECT now() - make_interval(hours => ${over.age ?? 0}) AS t) at RETURNING id`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q!.id}, ${s().json((over.payload ?? d.payload) as never)})`;
    return q!.id;
  }
  const question = async (id: string) => (await s()<J[]>`SELECT q.status, q.category_id, q.prompt, q.explanation, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}`)[0]!;
  const line = async (id: string) => (await s()<J[]>`SELECT * FROM harness.type_drafts WHERE question_id = ${id} ORDER BY created_at DESC LIMIT 1`)[0]!;

  /** What a checker who knows everything says of one question in one step. */
  async function right(step: Step, item: J): Promise<J> {
    const [r] = await s()<J[]>`SELECT * FROM harness.type_drafts WHERE id = ${item.id}`;
    const p = r!.after.payload; const ask = item.ask;
    const letter = (names: string[]) => names.map((n) => Object.entries((ask.items ?? ask.options) as Record<string, string>).find(([, t]) => t === n)![0]);
    switch (step) {
      case 'judge': return { verdict: 'good', reasons: ['interesting'], right: 55, doubt: '', why: 'A nice one' };
      case 'answer': return { verdict: 'ok', how: 'known', also: [], answer:
        r!.kind === 'career_path' || r!.kind === 'clue_chain' ? p.display_answer.en : r!.kind === 'true_false' ? String(p.options[0].is_correct)
        : r!.kind === 'put_in_order' ? letter(p.items.map((i: J) => i.label.en)) : r!.kind === 'imposter_multi_select' ? letter(p.options.filter((o: J) => o.is_correct).map((o: J) => o.text.en))
        : r!.kind === 'high_low' ? p.matchups.map((m: J) => [m.left_value, m.right_value]) : r!.kind === 'missing_xi' ? p.slots.map((m: J) => m.name.en) : r!.kind === 'pass_chain' ? [] : p.answer_groups.map((g: J) => g.display.en) };
      case 'facts': return { problem: '', claims: item.claims.map((c: J, i: number) => ({ c: i + 1, verdict: 'true', is: r!.kind === 'put_in_order' ? String(2040 + i) : '', url: 'https://records.moonleague.org/cup', seen: true })) };
      case 'write': return { texts: Object.fromEntries(Object.entries(item.texts as Record<string, string>).map(([k, t]) => [k, inAll(t)])) };
      case 'read': return { fixes: [], cannot: '' };
    }
  }
  type Say = (step: Step, item: J, r: J) => J | null | undefined;
  /** Every waiting job is done as the worker does it; `say` changes an answer, or leaves it out with null. */
  async function work(say: Say = () => undefined): Promise<Step[]> {
    const jobs = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE starts_with(kind, 'types_') AND status = 'queued' RETURNING id, kind, input, lease_token, agent_slug`;
    for (const job of jobs) {
      const step = job.kind.slice(6) as Step;
      const items: J[] = [];
      for (const item of job.input.items) { const known = await right(step, item); const said = say(step, item, known); if (said !== null) items.push({ id: item.id, ...known, ...said }); }
      const [run] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${job.id}, ${job.agent_slug}, 'test', ${`model-${step}`}, 't', 't', 'succeeded', clock_timestamp()) RETURNING id`;
      const [{ ok }] = await s()<[{ ok: boolean }]>`SELECT harness.types_done(${job.id}, ${job.lease_token}, ${run!.id}, ${s().json(items as never)}) AS ok`;
      expect(ok).toBe(true);
      await s()`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_token = NULL, result = ${s().json({ saved: true, answered: items.length })} WHERE id = ${job.id}`;
    }
    return jobs.map((j) => j.kind.slice(6) as Step);
  }
  /** Rounds of the loop until nothing moves. */
  async function through(say?: Say, now = late()): Promise<Step[]> {
    const steps: Step[] = [];
    for (let i = 0; i < 14; i += 1) { await dailyTypes.runDue(now); const done = await work(say); if (!done.length) break; steps.push(...done); }
    return steps;
  }

  beforeAll(async () => {
    for (const [slug, provider] of [['quality-reader', 'claude'], ['answer-checker-claude', 'claude'], ['fact-checker', 'codex'], ['localizer', 'claude'], ['locale-checker', 'codex']] as const) await s().begin(async (tx) => {
      // The agents' accounts are not in a test database.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO harness.agents (slug, name, team, description, provider, model, primary_account, fallback_accounts) VALUES (${slug}, ${slug}, 'foundation', 'test', ${provider}, 'test-model', 'none', '{}') ON CONFLICT (slug) DO NOTHING`;
    });
  });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    ahead += 61_000;
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'types_')`; await s()`DELETE FROM harness.type_drafts`; await s()`DELETE FROM harness.content_marks`; await s()`DELETE FROM partner_content_pool`;
    await s()`DELETE FROM harness.quality_readings WHERE game = 'daily-challenges'`; await s()`DELETE FROM harness.events WHERE type = 'daily_types'`;
    await s()`DELETE FROM questions WHERE category_id = ANY(${[HOME, OPEN, CLOSED]}::uuid[])`; await s()`DELETE FROM daily_challenge_configs`;
    for (const [id, slug, active] of [[HOME, 'moon-careers', true], [OPEN, 'moon-cups', true], [CLOSED, 'moon-closed', false]] as const) await s()`INSERT INTO categories (id, slug, name, is_active) VALUES (${id}, ${slug}, ${s().json({ en: slug })}, ${active}) ON CONFLICT (id) DO NOTHING`;
    await s()`INSERT INTO daily_challenge_configs (challenge_type, is_active, settings) VALUES ('careerPath', true, ${s().json({ categoryIds: [HOME] })}), ('clues', true, ${s().json({ categoryIds: [] })})`;
    // The footballers of the chain in the fixtures, as the game links them.
    await s()`DELETE FROM pass_chain_players WHERE tm_id BETWEEN 700 AND 702`;
    for (const [id, name, clubs] of [[700, 'Zed Quill', ['Crater City']], [701, 'Ada Moon', ['Crater City', 'Orbit Town']], [702, 'Orin Vale', ['Orbit Town']]] as const) await s()`INSERT INTO pass_chain_players (id, tm_id, name, clubs) VALUES (gen_random_uuid(), ${id}, ${s().json(inAll(name))}, ${s().json(clubs.map((en) => ({ key: en, en })))})`;
    // Another number each time: a server looks for a day's drafts once.
    perDay += 1;
    await set('types.on', true); await set('types.per_day', perDay); await set('types.partner', false); await set('types.missing_xi', true); await set('types.pass_chain', true);
    db.shown = [];
  });

  describe('what HQ orders for one country', () => {
    const PLACE = 'local-football-ge';
    let refill: typeof import('../../src/modules/harness/harness.refill.js').refill;
    const on = (value: boolean) => s()`INSERT INTO harness.policies (key, value) VALUES ('local-content.refill.on', ${s().json(value)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    const lasts = (game: string, market: string, days: number | null, at = late()) => s()`
      INSERT INTO harness.local_desk_summaries (market, game, days_left, days_players, days_counted_at) VALUES (${market}, ${game}, ${days}, 1, ${days === null ? null : at})
      ON CONFLICT (market, game) DO UPDATE SET days_left = EXCLUDED.days_left, days_counted_at = EXCLUDED.days_counted_at`;
    const orders = () => s()<J[]>`SELECT game, market, wanted, days_left, state, reason FROM harness.refill_orders ORDER BY created_at, days_left, game`;
    const orderOf = async (market = 'ge') => (await s()<Array<{ id: string }>>`SELECT id FROM harness.refill_orders WHERE market = ${market} ORDER BY created_at DESC LIMIT 1`)[0]!.id;
    const item = (d: TypeDraft, over: J = {}) => ({ id: crypto.randomUUID(), difficulty: d.difficulty, prompt: d.prompt, payload: d.payload, why: 'Is from Georgia', quote: 'Senior career: Crater City, Orbit Town', source_title: 'Moon records', source_url: 'https://records.moonleague.org/zed', ...over });
    const handIn = (order: string, items: J[], reason = '') => s()`SELECT harness.refill_hand_in(${order}, ${s().json(items as never)}, ${reason}) AS n`;
    beforeEach(async () => {
      ({ refill } = await import('../../src/modules/harness/harness.refill.js'));
      await s()`DELETE FROM harness.refill_orders`; await s()`DELETE FROM harness.local_desk_summaries`; await s()`DELETE FROM harness.local_desk_cards`; await s()`DELETE FROM daily_home_items`; await s()`DELETE FROM harness.events WHERE type = 'local_refill'`;
      await s()`DELETE FROM questions WHERE visibility = 'local'`; await s()`DELETE FROM harness.policies WHERE key IN ('local-content.refill.day', 'local_desk.per_night', 'local_desk.per_country_night')`;
      expect(await s()`SELECT 1 FROM categories WHERE slug = ${PLACE} AND market_only`).toHaveLength(1);
      await on(true);
      await s()`UPDATE harness.settings SET paused = false`;
      await s()`UPDATE harness.policies SET value = '["careerPath","missingXi"]' WHERE key = 'local-content.refill.games'`;
    });
    afterAll(async () => { if (url) { await on(false); await s()`DELETE FROM questions WHERE visibility = 'local'`; } });

    it('comes switched off, and off it orders nothing, takes nothing in and publishes nothing', async () => {
      expect(await (await import('node:fs/promises')).readFile('supabase/migrations/20270103181000_country_refill.sql', 'utf8')).toMatch(/\('local-content\.refill\.on', 'false'/);
      await lasts('careerPath', 'ge', 3);
      await on(false);
      expect(await refill.runDue(late())).toBeNull();
      await on(true); await refill.runDue(late());
      const draft = item(career());
      await on(false);
      await expect(handIn(await orderOf(), [draft])).rejects.toThrow(/switched off/);
      await on(true); await handIn(await orderOf(), [draft]);
      await on(false);
      expect(await through()).toEqual([]);
      await on(true);
      // Switched off while it is being read: it waits, ready, until somebody switches it on again.
      const steps: Step[] = [];
      while (!steps.includes('read')) { await dailyTypes.runDue(late()); steps.push(...await work()); }
      // A hundred of them waiting like this must not stand in the way of the day's own.
      const plain = await add(statement());
      await s()`INSERT INTO questions (category_id, type, difficulty, status, prompt, visibility, ranked_eligible) SELECT id, 'career_path', 'easy', 'draft', '{"en":"x"}', 'local', false FROM categories, generate_series(1, 100) WHERE slug = ${PLACE}`;
      await s()`INSERT INTO question_payloads (question_id, payload) SELECT id, '{}' FROM questions WHERE visibility = 'local' AND prompt = '{"en":"x"}'`;
      await s()`INSERT INTO harness.type_drafts (question_id, kind, state, words, before, said, updated_at) SELECT id, 'career_path', 'ready', id::text, '{}', '{"home":"ge"}', now() - interval '1 day' FROM questions WHERE visibility = 'local' AND prompt = '{"en":"x"}'`;
      await on(false); await set('types.per_day', perDay + 1); await through();
      expect((await question(plain)).status).toBe('published');
      await s()`DELETE FROM questions WHERE visibility = 'local' AND prompt = '{"en":"x"}'`;
      expect((await line(draft.id)).state).toBe('ready');
      await on(true); await through();
      expect((await question(draft.id)).status).toBe('published');
    });

    it('once an evening, after the editors, the emptiest places first, inside the night\'s limits, and never a second order while one is under way', async () => {
      for (const [game, market, days] of [['missingXi', 'ge', 13], ['careerPath', 'ge', 16], ['careerPath', 'es', 29], ['careerPath', 'it', 30], ['missingXi', 'tr', null], ['moneyDrop', 'fr', 2]] as const) await lasts(game, market, days);
      // Before nine in the evening in Georgia the day is the editors'.
      expect(await refill.runDue(new Date(late().toISOString().replace('T19:30', 'T16:30')))).toBeNull();
      expect(await orders()).toEqual([]);
      await refill.runDue(late());
      expect(await orders()).toMatchObject([{ game: 'missingXi', market: 'ge', wanted: 5, days_left: 13 }, { game: 'careerPath', market: 'ge', wanted: 5, days_left: 16 }, { game: 'careerPath', market: 'es', wanted: 1, days_left: 29 }]);
      expect(await refill.runDue(late())).toBeNull();
      // The next evening: what is ordered is on its way.
      for (const g of ['missingXi', 'careerPath']) await lasts(g, 'ge', 13, late(1));
      await lasts('careerPath', 'es', 28, late(1)); await lasts('careerPath', 'it', 12, late(1));
      // Five places of the night stay with people.
      await s()`INSERT INTO harness.policies (key, value) VALUES ('local_desk.per_night', '8')`;
      expect(await refill.runDue(late(1))).toEqual([{ game: 'careerPath', market: 'it', wanted: 3, days: 12 }]);
      // More than one order may hold, whatever the limits say.
      await s()`INSERT INTO harness.policies (key, value) VALUES ('local_desk.per_country_night', '200') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      await s()`UPDATE harness.policies SET value = '200' WHERE key = 'local_desk.per_night'`;
      await lasts('careerPath', 'br', 0, late(2));
      expect(await refill.runDue(late(2))).toContainEqual({ game: 'careerPath', market: 'br', wanted: 20, days: 0 });
      // An old number orders nothing.
      await s()`UPDATE harness.local_desk_summaries SET days_counted_at = ${late(2)}`;
      expect(await refill.runDue(late(3))).toBeNull();
    });

    it('a draft goes through every check as one for that country, and comes out its own: with its place, its card, and nobody else\'s', async () => {
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const mine = item(career()); const world = await add(career('Orla Dust'), { category: HOME });
      await handIn(await orderOf(), [mine]);
      await through();
      const judged = (await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_judge'`).map((j) => j.input);
      const told = judged.flatMap((i) => i.items as Array<{ text: string }>).map((x) => x.text);
      expect(told.filter((x) => /ONLY FOR PLAYERS IN GEORGIA/.test(x))).toEqual([expect.stringContaining('Vexo Lunardi')]);
      expect(told.some((x) => x.includes('Orla Dust'))).toBe(true);
      const [q] = await s()<J[]>`SELECT q.status, q.visibility, q.ranked_eligible, c.slug FROM questions q JOIN categories c ON c.id = q.category_id WHERE q.id = ${mine.id}`;
      expect(q).toEqual({ status: 'published', visibility: 'local', ranked_eligible: false, slug: PLACE });
      expect((await question(world)).status).toBe('published');
      expect(await s()`SELECT market, why, ready_at IS NOT NULL AS ready, checked ->> 'v' = harness.local_whole(question_id) AS whole FROM daily_home_items`).toEqual([{ market: 'ge', why: 'Is from Georgia', ready: true, whole: true }]);
      const [card] = await s()<J[]>`SELECT market, challenge_type, all_passed, by_hand, proof, checks, preview_en FROM harness.local_desk_cards`;
      expect(card).toMatchObject({ market: 'ge', challenge_type: 'careerPath', all_passed: true, by_hand: false, proof: { sourceTitle: 'Moon records', sourceUrl: 'https://records.moonleague.org/zed' } });
      expect(card!.checks.map((c: J) => c.key).join('')).toBe('abcdefg');
      expect((await refill.shown()).lines).toMatchObject([{ game: 'careerPath', market: 'ge', ordered: 5, waiting: 0, short: 4, checking: 0, live: 1, refused: 0, ended: null, open: null }]);
      // Taken out on the desk the question stays in the bank, and is not live for anybody.
      await s()`UPDATE daily_home_items SET out_at = now()`;
      expect((await refill.shown()).lines).toMatchObject([{ live: 0, refused: 1 }]);
      await s()`UPDATE daily_home_items SET out_at = NULL`;
      // Taken out by a person: no player gets it any more, and its card goes with it.
      await dailyTypes.undo({ ids: [mine.id] }, 'Tarn');
      expect(await s()`SELECT 1 FROM daily_home_items WHERE out_at IS NULL`).toHaveLength(0);
      expect(await s()`SELECT 1 FROM harness.local_desk_cards WHERE out_at IS NULL`).toHaveLength(0);
    });

    it('takes nothing from the day\'s own share, and one the game has already costs no call', async () => {
      await add(career(), { category: HOME, status: 'published' });
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const twin = item(career()); const fresh = item(career('Orla Dust'));
      await handIn(await orderOf(), [twin, fresh]);
      await set('types.per_day', 0);
      await through();
      expect(await line(twin.id)).toMatchObject({ state: 'refused', reason: expect.stringMatching(/has it already/) });
      expect((await question(fresh.id)).status).toBe('published');
    });

    it('the editors and HQ have one limit, and HQ gets what the editors left', async () => {
      const { usedOn } = await import('../../src/modules/harness/harness.refill.js');
      const day = late().toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' });
      await s()`DELETE FROM harness.local_desk_orders`;
      await s()`INSERT INTO harness.local_desk_orders (name, game, market, wanted, difficulty, topic, state, night_day, editor_id, editor_name, request_key) SELECT 'ge', 'moneyDrop', m, n, 'easy', '', 'line', ${day}::date, gen_random_uuid(), 'Tarn', gen_random_uuid() FROM (VALUES ('ge', 5), ('tr', 5), ('es', 2)) AS x(m, n)`;
      await lasts('careerPath', 'ge', 16); await lasts('missingXi', 'ge', 13);
      expect(await refill.runDue(late())).toEqual([{ game: 'missingXi', market: 'ge', wanted: 3, days: 13 }]);
      // And what HQ ordered is gone from the editors' share of that night.
      expect((await usedOn(db.sql as never, day)).reduce((n, r) => n + r.total, 0)).toBe(15);
      await refill.cancel(await orderOf(), 'Tarn');
      expect((await usedOn(db.sql as never, day)).reduce((n, r) => n + r.total, 0)).toBe(12);
      await s()`DELETE FROM harness.local_desk_orders`;
    });

    it('when no draft of an order passes, it is said once and the place rests: a week with more to choose from, a month without', async () => {
      const refuse = (_s: Step, _i: J, r: J) => ({ ...r, verdict: 'bad', reasons: ['too obscure'] });
      const ends = () => s()<J[]>`SELECT message FROM harness.events WHERE type = 'local_refill' ORDER BY id`;
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const handed = [item(career()), item(career('Orla Dust'))];
      await s()`SELECT harness.refill_hand_in(${await orderOf()}, ${s().json(handed as never)}, '', 3)`;
      await refill.runDue(late());
      expect(await ends()).toEqual([]);
      await through(refuse);
      await refill.runDue(late()); await refill.runDue(late());
      expect(await orders()).toMatchObject([{ state: 'refused', reason: 'None of the 2 drafts is in the game: the checks refused them, or somebody took them out' }]);
      expect(await ends()).toEqual([{ message: 'Career Path in Georgia: None of the 2 drafts is in the game: the checks refused them, or somebody took them out. HQ orders none for it for 7 days.' }]);
      expect((await refill.shown()).lines).toMatchObject([{ ordered: 5, short: 3, refused: 2, checking: 0, live: 0, waiting: 0, ended: { state: 'refused' } }]);
      for (const [days, n] of [[1, 0], [6, 0], [8, 1]] as const) { await lasts('careerPath', 'ge', 16, late(days)); expect(await refill.runDue(late(days)), String(days)).toHaveLength(n); }
      // This time there is nothing more to choose from.
      await handIn(await orderOf(), [item(career('Nemo Flint'))]);
      await through(refuse);
      await refill.runDue(late(8));
      for (const [days, n] of [[20, 0], [39, 1]] as const) { await lasts('careerPath', 'ge', 16, late(days)); expect(await refill.runDue(late(days)), String(days)).toHaveLength(n); }
      expect(await ends()).toHaveLength(2);
    });

    it('an order nobody brings anything for ends by itself after three days, or a person takes it back; neither comes again the next evening', async () => {
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const id = await orderOf();
      expect((await refill.shown()).lines).toMatchObject([{ waiting: 5, short: 0, open: id, ended: null }]);
      await lasts('careerPath', 'ge', 16, late(2)); expect(await refill.runDue(late(2))).toEqual([]);
      await lasts('careerPath', 'ge', 16, late(4)); expect(await refill.runDue(late(4))).toEqual([]);
      expect(await orders()).toMatchObject([{ state: 'expired' }]);
      await expect(handIn(id, [item(career())])).rejects.toThrow(/closed/);
      await expect(refill.cancel(id, 'Tarn')).rejects.toThrow(/over already/);
      await lasts('careerPath', 'ge', 16, late(12)); expect(await refill.runDue(late(12))).toHaveLength(1);
      await refill.cancel(await orderOf(), 'Tarn', late(12));
      await lasts('careerPath', 'ge', 16, late(13)); expect(await refill.runDue(late(13))).toEqual([]);
      expect((await s()<J[]>`SELECT message FROM harness.events WHERE type = 'local_refill' ORDER BY id`).map((e) => e.message)).toEqual([
        'Career Path in Georgia: Nobody brought any within 3 days. Does the football database’s server run? HQ orders none for it for 7 days.', 'Career Path in Georgia: Tarn took HQ’s order back. HQ orders none for it for 7 days.']);
    });

    it('switched off on their way its drafts cost no call any more, and the day\'s own beside them go on', async () => {
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const mine = item(career()); const plain = await add(career('Orla Dust'), { category: HOME });
      await handIn(await orderOf(), [mine]);
      // Both are in one call to the judge, which nobody has begun.
      await dailyTypes.runDue(late());
      await on(false);
      await through();
      expect((await question(plain)).status).toBe('published');
      expect(await line(mine.id)).toMatchObject({ state: 'judge', job_id: null });
      const asked = (await s()<J[]>`SELECT input FROM harness.jobs WHERE starts_with(kind, 'types_') AND status = 'done'`).flatMap((j) => j.input.items.map((x: J) => x.id));
      expect(asked).not.toContain((await line(mine.id)).id);
      await on(true); await through();
      expect((await question(mine.id)).status).toBe('published');
    });

    it('one that came to nothing for no fault of its own is tried once more after a week, and not for ever', async () => {
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const mine = item(career()); await handIn(await orderOf(), [mine]);
      const rows = async () => (await s()<J[]>`SELECT state FROM harness.type_drafts WHERE question_id = ${mine.id} ORDER BY created_at`).map((r) => r.state);
      await dailyTypes.runDue(late());
      const drop = (days: number) => s()`UPDATE harness.type_drafts SET state = 'dropped', job_id = NULL, updated_at = now() - make_interval(days => ${days}) WHERE question_id = ${mine.id}`;
      await drop(6); await dailyTypes.runDue(late());
      expect(await rows()).toEqual(['dropped']);
      await drop(8); await dailyTypes.runDue(late());
      expect(await rows()).toEqual(['dropped', 'judge']);
      await drop(8); await dailyTypes.runDue(late());
      expect(await rows()).toEqual(['dropped', 'dropped']);
    });

    it('orders only what a job makes, says how many soft and hard ones are lacking, and takes nothing for an old order or while HQ is paused', async () => {
      await s()`UPDATE harness.policies SET value = '["careerPath"]' WHERE key = 'local-content.refill.games'`;
      await lasts('careerPath', 'ge', 16); await lasts('missingXi', 'ge', 3);
      // One a day for thirty days, of which ten may be hard; 12 soft and 4 hard are there.
      await s()`INSERT INTO harness.policies (key, value) VALUES ('local-content.places.career-path', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      await s()`UPDATE harness.local_desk_summaries SET days_soft = 12, days_hard = 4`;
      await refill.runDue(late());
      expect(await s()`SELECT game, soft, hard FROM harness.refill_orders`).toEqual([{ game: 'careerPath', soft: 8, hard: 6 }]);
      const id = await orderOf();
      await s()`UPDATE harness.settings SET paused = true`;
      await expect(handIn(id, [item(career())])).rejects.toThrow(/paused/);
      await s()`UPDATE harness.settings SET paused = false`;
      await s()`UPDATE harness.refill_orders SET created_at = now() - interval '4 days'`;
      await expect(handIn(id, [item(career())])).rejects.toThrow(/too old/);
    });

    it('takes in only what was ordered, as drafts; with nothing to make it says why once, and is not asked again for a month', async () => {
      await lasts('careerPath', 'ge', 16); await refill.runDue(late());
      const order = await orderOf();
      await expect(handIn(order, [item(clues())])).rejects.toThrow(/Another kind/);
      await expect(handIn(order, Array.from({ length: 6 }, () => item(career())))).rejects.toThrow(/Ordered were 5/);
      await expect(handIn(order, [])).rejects.toThrow();
      await handIn(order, [], 'No footballer is left whose path two sources agree on');
      await expect(handIn(order, [item(career())])).rejects.toThrow(/closed/);
      expect(await s()`SELECT level, message FROM harness.events WHERE type = 'local_refill'`).toEqual([{ level: 'info', message: 'Nothing new for Career Path in GE: No footballer is left whose path two sources agree on' }]);
      await s()`UPDATE harness.refill_orders SET closed_at = ${late()}`;
      expect((await refill.shown()).lines).toMatchObject([{ ordered: 5, waiting: 0, short: 5, checking: 0, live: 0, refused: 0, ended: { state: 'nothing' } }]);
      await lasts('careerPath', 'ge', 15, late(20));
      expect(await refill.runDue(late(20))).toEqual([]);
      await lasts('careerPath', 'ge', 15, late(31));
      expect(await refill.runDue(late(31))).toMatchObject([{ market: 'ge', wanted: 5 }]);
      expect(await s()`SELECT 1 FROM harness.events WHERE type = 'local_refill'`).toHaveLength(1);
    });
  });

  it('does nothing while its switch is off, which is how it comes', async () => {
    const migration = await (await import('node:fs/promises')).readFile('supabase/migrations/20261226190000_harness_type_drafts.sql', 'utf8');
    expect(migration).toMatch(/\('types\.on', 'false'::jsonb/); expect(migration).toMatch(/\('types\.partner', 'false'::jsonb/);
    const id = await add(statement());
    await set('types.on', false);
    expect(await dailyTypes.runDue(late())).toBeNull();
    expect(await line(id)).toBeUndefined();
  });

  it('takes a line-up only once its own switch is on, and at once then', async () => {
    const migration = await (await import('node:fs/promises')).readFile('supabase/migrations/20261230260000_types_missing_xi.sql', 'utf8');
    expect(migration).toMatch(/\('types\.missing_xi', 'false'::jsonb/);
    await set('types.missing_xi', false);
    const [id, other] = [await add(lineUp()), await add(statement(), { age: 1 })];
    await dailyTypes.runDue(late());
    expect(await line(id)).toBeUndefined();
    expect((await line(other)).state).toBe('judge');
    await set('types.missing_xi', true);
    await dailyTypes.runDue(late());
    expect((await line(id)).state).toBe('judge');
  });

  it('takes a puzzle of Pass Chain only once its own switch is on, and at once then', async () => {
    const migration = await (await import('node:fs/promises')).readFile('supabase/migrations/20261230270000_types_pass_chain.sql', 'utf8');
    expect(migration).toMatch(/\('types\.pass_chain', 'false'::jsonb/);
    await set('types.pass_chain', false);
    const [id, other] = [await add(chain()), await add(statement(), { age: 1 })];
    await dailyTypes.runDue(late());
    expect(await line(id)).toBeUndefined();
    expect((await line(other)).state).toBe('judge');
    await set('types.pass_chain', true);
    await dailyTypes.runDue(late());
    expect((await line(id)).state).toBe('judge');
  });

  it('one made for a country is judged for its fans, and never goes into everybody’s game', async () => {
    const id = await add(career());
    await dailyTypes.runDue(late());
    await s()`UPDATE harness.type_drafts SET said = '{"home": "br"}', job_id = NULL WHERE question_id = ${id}`;
    await s()`DELETE FROM harness.jobs WHERE kind = 'types_judge'`;
    const refillOn = (value: boolean) => s()`UPDATE harness.policies SET value = ${s().json(value)} WHERE key = 'local-content.refill.on'`;
    // While nothing is made for countries, nobody is asked about it.
    await refillOn(false);
    expect(await through()).toEqual([]);
    await refillOn(true);
    let asked = '';
    await through((step, _item) => { if (step === 'judge') asked = 'yes'; return undefined; });
    expect(asked).toBe('yes');
    expect(await line(id)).toMatchObject({ state: 'ready', said: { home: 'br' } });
    expect((await question(id)).status).toBe('draft');
    const jobs = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_judge'`;
    expect(JSON.stringify(jobs)).toContain('ONLY FOR PLAYERS IN BRAZIL');
    await refillOn(false);
    // No country after all: it is everybody's.
    await s()`UPDATE harness.type_drafts SET said = said || '{"home": null}' WHERE question_id = ${id}`;
    await dailyTypes.publish();
    expect((await question(id)).status).toBe('published');
  });

  it('a kind switched off on its way waits where it stands, and the others in its call go on without it', async () => {
    const [id, other] = [await add(lineUp()), await add(statement(), { age: 1 })];
    await dailyTypes.runDue(late());
    await set('types.missing_xi', false);
    await dailyTypes.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'judge', job_id: null, lost: 0 });
    const [job] = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_judge' AND status = 'queued'`;
    expect(job!.input.items).toHaveLength(1);
    await through();
    expect((await line(other)).state).toBe('published');
    // Through all its steps, but not into the game while the switch is off.
    await s()`UPDATE harness.type_drafts SET state = 'ready' WHERE question_id = ${id}`;
    await dailyTypes.runDue(late());
    expect((await line(id)).state).toBe('ready');
    expect((await question(id)).status).toBe('draft');
    await s()`UPDATE harness.type_drafts SET state = 'judge' WHERE question_id = ${id}`;
    await set('types.missing_xi', true);
    await through();
    expect((await line(id)).state).toBe('published');
  });

  it('refuses a line-up the game has already, by its team and its day', async () => {
    await add(lineUp(), { status: 'published' });
    const again = await add(lineUp(undefined, { match_label: { en: 'Moon Cup 2041, the last match' } }));
    const other = await add(lineUp(undefined, { date: '2041-06-20' }), { age: 1 });
    await dailyTypes.runDue(late());
    expect(await line(again)).toMatchObject({ state: 'refused', reason: expect.stringContaining('The game has it already') });
    expect((await line(other)).state).toBe('judge');
  });

  it('a puzzle switched off on its way waits where it stands, and one whose two men met meanwhile never goes live', async () => {
    const id = await add(chain());
    await dailyTypes.runDue(late());
    await set('types.pass_chain', false);
    await dailyTypes.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'judge', job_id: null, lost: 0 });
    await set('types.pass_chain', true);
    await s()`UPDATE pass_chain_players SET clubs = clubs || '[{"key":"Orbit Town","en":"Orbit Town"}]' WHERE tm_id = 700`;
    await through();
    expect(await line(id)).toMatchObject({ state: 'refused', reason: expect.stringContaining('share a club') });
    expect((await question(id)).status).toBe('draft');
  });

  it('a puzzle whose footballer the game writes in another way by now is not put live with the old name', async () => {
    const id = await add(chain());
    await dailyTypes.runDue(late());
    await s()`UPDATE pass_chain_players SET name = name || '{"de":"Ada Mohn"}' WHERE tm_id = 701`;
    await through();
    expect(await line(id)).toMatchObject({ state: 'dropped', reason: expect.stringContaining('in another way now') });
    expect((await question(id)).status).toBe('draft');
  });

  it('a puzzle taken back is only put away: whoever has it in the day plays it to its end', async () => {
    const id = await add(chain());
    await through();
    const live = await question(id);
    expect(live.status).toBe('published');
    expect(await dailyTypes.undo({ ids: [id] }, 'Nino')).toMatchObject({ undone: 1 });
    expect(await question(id)).toEqual({ ...live, status: 'archived' });
    expect(await line(id)).toMatchObject({ state: 'undone', undone_by: 'Nino' });
    expect(await through(undefined, late(8))).toEqual([]);
  });

  it('puts nothing live any more from the moment its switch goes off, also in the middle of a round', async () => {
    const ids = [await add(lineUp()), await add(chain(), { age: 1 })];
    await through((step) => (step === 'read' ? null : undefined));
    await s()`UPDATE harness.jobs SET status = 'cancelled', lease_token = NULL WHERE starts_with(kind, 'types_') AND status IN ('queued', 'running')`;
    await s()`UPDATE harness.type_drafts SET state = 'ready', job_id = NULL, created_at = now() - make_interval(mins => CASE WHEN question_id = ${ids[0]!} THEN 2 ELSE 1 END)`;
    // The first one that goes live takes both switches with it.
    await s().unsafe(`CREATE OR REPLACE FUNCTION test_switch_off() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE harness.policies SET value = 'false' WHERE key IN ('types.missing_xi', 'types.pass_chain'); RETURN NEW; END $$;
      CREATE TRIGGER test_switch_off AFTER UPDATE ON questions FOR EACH ROW WHEN (NEW.status = 'published') EXECUTE FUNCTION test_switch_off()`);
    try { await dailyTypes.runDue(late()); } finally { await s().unsafe('DROP TRIGGER test_switch_off ON questions; DROP FUNCTION test_switch_off()'); }
    expect((await Promise.all(ids.map(question))).map((q) => q.status).sort()).toEqual(['draft', 'published']);
    expect((await Promise.all(ids.map(line))).map((l) => l.state).sort()).toEqual(['published', 'ready']);
  });

  it('tells the agent which switches a call hangs on', async () => {
    await add(lineUp()); await add(statement(), { age: 1 });
    await dailyTypes.runDue(late());
    const inputs = async () => (await s()<J[]>`SELECT input FROM harness.jobs WHERE starts_with(kind, 'types_') AND status = 'queued'`).map((j) => j.input.switches);
    expect(await inputs()).toEqual([['types.missing_xi']]);
    await s()`DELETE FROM harness.jobs WHERE starts_with(kind, 'types_')`; await s()`DELETE FROM harness.type_drafts`; await s()`DELETE FROM questions WHERE type = 'missing_xi'`;
    await set('types.per_day', perDay += 1);
    await dailyTypes.runDue(late());
    expect(await inputs()).toEqual([undefined]);
  });

  it('an older backend can come back: the rows it cannot read are laid aside, and are there again afterwards', async () => {
    const { readFile } = await import('node:fs/promises');
    const [xi, puzzle, other] = [await add(lineUp()), await add(chain(), { age: 1 }), await add(statement(), { age: 2 })];
    await dailyTypes.runDue(late());
    const were = await s()<J[]>`SELECT id, question_id, state FROM harness.type_drafts ORDER BY id`;
    const one = await s().reserve();
    const texts = await Promise.all(['20261230260000_types_missing_xi', '20261230270000_types_pass_chain'].map((f) => readFile(`supabase/rollbacks/${f}_rollback.sql`, 'utf8')));
    try {
      // Twice: whoever is not sure that it ran runs it again.
      for (const text of [...texts, ...texts]) await one.unsafe(text);
      expect((await s()<J[]>`SELECT question_id FROM harness.type_drafts`).map((r) => r.question_id)).toEqual([other]);
      expect(await s()`SELECT value FROM harness.policies WHERE key IN ('types.missing_xi', 'types.pass_chain')`).toEqual([{ value: false }, { value: false }]);
      expect(await s()`SELECT 1 FROM harness.jobs WHERE starts_with(kind, 'types_') AND status = 'queued'`).toHaveLength(0);
      for (const id of [xi, puzzle, other]) expect((await question(id)).status).toBe('draft');
      // The way forward, as each file's header says it.
      for (const text of texts) await one.unsafe(text.split('\n').filter((l) => l.startsWith('--   ')).map((l) => l.slice(5)).join('\n'));
      expect(await s()`SELECT id, question_id, state FROM harness.type_drafts ORDER BY id`).toEqual(were);
      expect(await s()`SELECT 1 FROM harness.type_drafts_aside`).toHaveLength(0);
      await set('types.missing_xi', true); await set('types.pass_chain', true);
      await through();
      for (const id of [xi, puzzle, other]) expect((await question(id)).status).toBe('published');
    } finally { one.release(); await s()`DROP TABLE IF EXISTS harness.type_drafts_aside`; }
  });

  it('refuses a puzzle with two footballers the game has already, also the other way round', async () => {
    await add(chain(), { status: 'published' });
    const again = await add(chain({}, ['Orin Vale', 'Bo Crater', 'Zed Quill']));
    const other = await add(chain({}, ['Zed Quill', 'Ada Moon', 'Bo Crater']), { age: 1 });
    await dailyTypes.runDue(late());
    expect(await line(again)).toMatchObject({ state: 'refused', reason: expect.stringContaining('The game has it already') });
    expect((await line(other)).state).toBe('judge');
  });

  it('goes on to its next step between two rounds, and into the game, but no new draft is taken then', async () => {
    const id = await add(statement());
    expect(await dailyTypes.moveOn()).toBe(0);
    expect(await line(id)).toBeUndefined();
    await dailyTypes.runDue(late());
    const steps: Step[] = [];
    for (let i = 0; i < 8; i += 1) { steps.push(...await work()); await dailyTypes.moveOn(); }
    expect(steps).toEqual(['judge', 'answer', 'facts', 'write', 'read']);
    expect((await line(id)).state).toBe('published');
  });

  it('gives one whose job came to nothing again only at the half-hour round', async () => {
    const id = await add(statement());
    await dailyTypes.runDue(late());
    await work(() => null);
    await dailyTypes.moveOn();
    expect(await line(id)).toMatchObject({ state: 'judge', lost: 1, job_id: null });
    await dailyTypes.runDue(late());
    expect(await work()).toEqual(['judge']);
  });

  it('keeps the others back for one that is asked again at the half-hour round, so that they go together', async () => {
    const ids = [await add(career()), await add(clues('Quillon Astra'), { age: 1 })];
    await dailyTypes.runDue(late());
    const [first] = await s()<J[]>`SELECT id FROM harness.type_drafts WHERE question_id = ${ids[0]!}`;
    await work((_, item) => (item.id === first!.id ? null : undefined));
    await dailyTypes.settle();
    // The other one stands at the same step again, without a loss of its own.
    await s()`UPDATE harness.type_drafts SET state = 'judge', job_id = NULL, lost = 0 WHERE question_id = ${ids[1]!}`;
    expect((await line(ids[0]!)).lost).toBe(1);
    expect(await dailyTypes.give(false)).toBe(0);
    await dailyTypes.runDue(late());
    const [job] = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_judge' AND status = 'queued'`;
    expect(job!.input.items).toHaveLength(2);
  });

  it('takes one of each kind through every step into the game, in twelve languages', async () => {
    const ids: string[] = [];
    for (const d of Object.values(ONE_OF_EACH)) ids.push(await add(d, { category: d.kind === 'career_path' ? CLOSED : OPEN }));
    const steps = await through();
    expect([...new Set(steps)]).toEqual(['judge', 'answer', 'facts', 'write', 'read']);
    // Nine questions: one call to judge them all, two for the facts.
    expect(steps.filter((x) => x === 'judge')).toHaveLength(1);
    expect(steps.filter((x) => x === 'facts')).toHaveLength(2);
    for (const id of ids) {
      const q = await question(id);
      expect(q).toMatchObject({ status: 'published', explanation: null });
      expect(Object.keys(q.prompt)).toHaveLength(12);
      expect(await line(id)).toMatchObject({ state: 'published', said: { facts: { model: 'model-facts' }, sources: ['https://records.moonleague.org/cup'] } });
    }
    // A daily that asks one category only gets it there.
    expect((await question(ids[0]!)).category_id).toBe(HOME);
    const read = await s()<J[]>`SELECT * FROM harness.quality_readings WHERE game = 'daily-challenges' AND shelf = 'types'`;
    expect(read).toHaveLength(9);
    expect(read[0]).toMatchObject({ verdict: 'good', right_share: 55, made_by: 'Daily questions maker', model: 'model-judge' });
    const [e] = await s()<J[]>`SELECT message FROM harness.events WHERE type = 'daily_types' ORDER BY id DESC LIMIT 1`;
    expect(e!.message).toMatch(/9 new questions are live/);
    // The reader is told who wrote, so that it is somebody else.
    const [job] = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_read'`;
    expect(job!.input.wrote).toEqual(['model-write']);
  });

  it('keeps a refused one out with a reason, and offers it again only with other words', async () => {
    const id = await add(statement());
    await through((step) => (step === 'judge' ? { verdict: 'bad', reasons: ['boring'], why: 'Nobody cares' } : undefined));
    expect(await question(id)).toMatchObject({ status: 'draft' });
    expect(await line(id)).toMatchObject({ state: 'refused', reason: 'Not good enough: boring. Nobody cares' });
    // A translation was added: the same question.
    await s()`UPDATE questions SET prompt = prompt || '{"de": "Etwas"}' WHERE id = ${id}`;
    expect(await through(undefined, late(1))).toEqual([]);
    await s()`UPDATE questions SET prompt = '{"en": "Orbit Town won the 2043 Moon Cup final."}' WHERE id = ${id}`;
    expect(await through(undefined, late(2))).toHaveLength(5);
    expect((await question(id)).status).toBe('published');
  });

  it('stops repeats before any agent is asked, and takes the next in their place', async () => {
    await add(career(), { status: 'published', category: HOME });
    const repeat = await add(career('Vexo Lunardi', ['Nova SC', 'Vega FC', 'Orbit Town']));
    const twice = await add(clues('Quillon Astra'));
    const again = await add(clues('Quillon Astra'), { age: 1 });
    const other = await add(career('Ada Moon'), { age: 2 });
    await set('types.per_day', 2);
    await dailyTypes.runDue(late(3));
    expect(await line(repeat)).toMatchObject({ state: 'refused', reason: 'The game has it already: “Vexo Lunardi”' });
    expect((await line(other)).state).toBe('judge');
    expect((await line(twice)).state).toBe('judge');
    expect(await line(again)).toBeUndefined();
  });

  it('takes no more than the number of a day, once a day, and not before the morning', async () => {
    for (let i = 0; i < 6; i += 1) await add(statement(`Orbit Town won the ${2050 + i} Moon Cup final.`));
    await set('types.per_day', 3);
    const taken = async () => (await s()<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.type_drafts`)[0].n;
    await dailyTypes.runDue(new Date(`${late(4).toISOString().slice(0, 10)}T00:30:00Z`)); // 04:30
    expect(await taken()).toBe(0);
    await dailyTypes.runDue(late()); await dailyTypes.runDue(late());
    expect(await taken()).toBe(3);
  });

  it('takes an answer only from the job that holds the question, under its lease', async () => {
    const id = await add(statement());
    await dailyTypes.runDue(late());
    const [job] = await s()<J[]>`SELECT * FROM harness.jobs WHERE kind = 'types_judge'`;
    const row = await line(id);
    const items = s().json([{ id: row.id, verdict: 'good' }] as never);
    const call = async (token: string, run: string) => (await s()<[{ ok: boolean }]>`SELECT harness.types_done(${job!.id}, ${token}, ${run}, ${items}) AS ok`)[0].ok;
    const nobody = '00000000-0000-4000-8000-000000000000';
    expect(await call(nobody, nobody)).toBe(false);
    await s()`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = ${nobody}, lease_until = now() + interval '5 min', started_at = now() WHERE id = ${job!.id}`;
    // No run that succeeded.
    expect(await call(nobody, nobody)).toBe(false);
    expect((await line(id)).answer).toBeNull();
  });

  it('asks again when a job brings nothing, lets go after three, and tries a week later', async () => {
    const id = await add(statement());
    await through(() => null);
    expect(await line(id)).toMatchObject({ state: 'dropped', lost: 3 });
    expect(await through(undefined, late(1))).toEqual([]);
    await s()`UPDATE harness.type_drafts SET updated_at = now() - interval '8 days'`;
    await through(undefined, late(5));
    expect((await question(id)).status).toBe('published');
  });

  it('is not paid for a third time when it came to nothing twice, until a person changes it', async () => {
    const id = await add(clues());
    const rows = async () => (await s()<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.type_drafts WHERE question_id = ${id}`)[0].n;
    for (let week = 0; week < 4; week += 1) {
      await through(() => null, late(10 + 8 * week));
      await s()`UPDATE harness.type_drafts SET updated_at = updated_at - interval '8 days', seen_at = now()`;
    }
    expect(await rows()).toBe(2);
    expect((await dailyTypes.byKind()).get('clue_chain')).toMatchObject({ waiting: 0 });
    // Moved to another place, but not a word of it is new.
    await s()`UPDATE questions SET updated_at = now() + interval '1 minute' WHERE id = ${id}`;
    expect(await through(undefined, late(43))).toEqual([]);
    await s()`UPDATE question_payloads SET payload = jsonb_set(payload, '{accepted_answers}', '["Vexo Lunardi", "Lunardi", "Vexi"]'), updated_at = now() + interval '2 minutes' WHERE question_id = ${id}`;
    await through(undefined, late(44));
    expect((await question(id)).status).toBe('published');
  });

  it('does not write over what a person changed in the answers it takes while it was being checked', async () => {
    const id = await add(clues());
    for (let i = 0; i < 5; i += 1) { await dailyTypes.runDue(late()); await work(); }
    await s()`UPDATE question_payloads SET payload = jsonb_set(payload, '{accepted_answers}', '["Vexo Lunardi", "Vexi"]') WHERE question_id = ${id}`;
    await dailyTypes.runDue(late());
    expect(await line(id)).toMatchObject({ state: 'dropped', reason: 'Somebody changed it while it was being checked' });
    expect(await question(id)).toMatchObject({ status: 'draft', payload: { accepted_answers: ['Vexo Lunardi', 'Vexi'] } });
  });

  it('has what a reader put right read by another model, and says in the job whose words they are', async () => {
    const id = await add(statement());
    let reads = 0;
    const steps = await through((step) => (step === 'read' && (reads += 1) === 1 ? { fixes: [{ key: 'q', lang: 'ka', text: 'მთვარის თასი 2041' }] } : undefined));
    expect(steps).toEqual(['judge', 'answer', 'facts', 'write', 'read', 'read']);
    const jobs = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_read' ORDER BY created_at`;
    expect(jobs.map((j) => j.input.wrote)).toEqual([['model-write'], ['model-read']]);
    expect(jobs[1]!.input.items[0].texts).toEqual({ q: { en: 'Dust United won the 2041 Moon Cup final.', ka: 'მთვარის თასი 2041' } });
    expect((await question(id)).prompt.ka).toBe('მთვარის თასი 2041');
  });

  it('gives a corrected question to any model when no other one was free for a day and a half', async () => {
    const id = await add(statement());
    for (let i = 0; i < 5; i += 1) { await dailyTypes.runDue(late()); await work((step) => (step === 'read' ? { fixes: [{ key: 'q', lang: 'ka', text: 'მთვარის თასი 2041' }] } : undefined)); }
    await dailyTypes.runDue(late());
    const waits = () => s()<J[]>`SELECT id, status, input -> 'wrote' AS wrote FROM harness.jobs WHERE kind = 'types_read' AND status = 'queued'`;
    expect((await waits())[0]).toMatchObject({ status: 'queued', wrote: ['model-read'] });
    // The agents were paused all that time: nobody has looked for a reader yet.
    await s()`UPDATE harness.jobs SET created_at = now() - interval '37 hours' WHERE status = 'queued'`;
    await dailyTypes.runDue(late()); await dailyTypes.runDue(late());
    expect((await waits())[0]).toMatchObject({ status: 'queued', wrote: ['model-read'] });
    await s()`UPDATE harness.jobs SET error = 'waiting for an account: codex-1: used up' WHERE status = 'queued'`;
    await dailyTypes.runDue(late()); await dailyTypes.runDue(late());
    expect((await waits())[0]).toMatchObject({ status: 'queued', wrote: [] });
    await through();
    expect((await question(id)).status).toBe('published');
  });

  it('leaves alone what a person took out before the line ever saw it, and what players have had', async () => {
    const [touched, played, plain] = [await add(statement(), { age: 5 }), await add(clues(), { age: 5 }), await add(career(), { age: 5, category: HOME })];
    await s()`UPDATE questions SET status = 'draft' WHERE id = ${touched}`;
    const [u] = await s()<J[]>`INSERT INTO users (nickname) VALUES ('Moon player') RETURNING id`;
    await s()`INSERT INTO daily_challenge_served_questions (user_id, question_id) VALUES (${u!.id}, ${played})`;
    await through();
    expect([await line(touched), await line(played), (await line(plain)).state]).toEqual([undefined, undefined, 'published']);
    await s()`DELETE FROM users WHERE id = ${u!.id}`;
  });

  it('leaves alone what a person put in the game and took out again after the line had let go of it', async () => {
    const [inPlay, unseen, plain] = [await add(statement(), { age: 5 }), await add(clues(), { age: 5 }), await add(career(), { age: 5, category: HOME })];
    await through(() => null);
    const [u] = await s()<J[]>`INSERT INTO users (nickname) VALUES ('Moon player') RETURNING id`;
    for (const id of [inPlay, unseen]) for (const status of ['published', 'draft']) await s()`UPDATE questions SET status = ${status}, updated_at = now() + interval '1 second' WHERE id = ${id}`;
    await s()`INSERT INTO daily_challenge_served_questions (user_id, question_id) VALUES (${u!.id}, ${inPlay})`;
    await s()`UPDATE harness.type_drafts SET updated_at = now() - interval '8 days'`;
    await through(undefined, late(9));
    expect([(await line(inPlay)).state, (await line(plain)).state]).toEqual(['dropped', 'published']);
    expect(await line(unseen)).toMatchObject({ state: 'undone', undone_by: 'by hand' });
    expect([(await question(inPlay)).status, (await question(unseen)).status]).toEqual(['draft', 'draft']);
    await s()`DELETE FROM users WHERE id = ${u!.id}`;
  });

  it('is not stopped by a question whose list is no list', async () => {
    await add(countdown(['Zeta', 'Eta', 'Theta', 'Iota', 'Kappa'], 'Which clubs won the Broken Shield?'), { status: 'published', payload: { answer_groups: null } });
    const id = await add(statement());
    await through();
    expect((await question(id)).status).toBe('published');
  });

  it('cuts the fact check by what has to be looked up', async () => {
    const long = (n: number) => countdown(Array.from({ length: 18 }, (_, i) => `${['Zeta', 'Ypsilon', 'Xenon'][n]} ${'ABCDEFGHIJKLMNOPQR'[i]}lpha`), `Which clubs won the ${['Zeta', 'Ypsilon', 'Xenon'][n]} Shield in the ${2040 + n * 10}s?`);
    for (const n of [0, 1, 2]) await add(long(n));
    const steps = await through();
    expect(steps.filter((x) => x === 'judge')).toHaveLength(1);
    const facts = await s()<J[]>`SELECT input FROM harness.jobs WHERE kind = 'types_facts'`;
    expect(facts.map((j) => j.input.items.length)).toEqual([1, 1, 1]);
  });

  it('publishes nothing that a person changed meanwhile, and nothing while the switch is off', async () => {
    const [changed, kept] = [await add(statement()), await add(clues())];
    for (let i = 0; i < 5; i += 1) { await dailyTypes.runDue(late()); await work(); }
    await set('types.on', false);
    await dailyTypes.runDue(late());
    // OFF freezes drafts where they are: completed jobs are NOT settled while types.on is OFF.
    expect((await line(kept)).state).toBe('read');
    expect((await question(kept)).status).toBe('draft');
    await s()`UPDATE questions SET prompt = '{"en": "Somebody wrote this anew."}' WHERE id = ${changed}`;
    await set('types.on', true);
    await dailyTypes.runDue(late());
    expect((await question(kept)).status).toBe('published');
    expect((await question(changed)).status).toBe('draft');
    expect(await line(changed)).toMatchObject({ state: 'dropped', reason: expect.stringContaining('Somebody changed it') });
  });

  it('freezes completed jobs during settle() when a kind or types.on is OFF, and stops draft intake when switched OFF mid-round', async () => {
    const [xi, pc, tf] = [await add(lineUp()), await add(chain(), { age: 1 }), await add(statement(), { age: 2 })];
    await dailyTypes.runDue(late());
    // Finish the judge job while switches were ON (answer stored on draft, job status = done).
    await work();
    // Switch OFF missing_xi and pass_chain BEFORE settle(): their drafts must freeze where they stand while true_false settles.
    await set('types.missing_xi', false);
    await set('types.pass_chain', false);
    expect(await dailyTypes.settle()).toBe(1);
    expect((await line(tf)).state).toBe('answer');
    expect((await line(xi)).state).toBe('judge');
    expect((await line(xi)).job_id).not.toBeNull();
    expect((await line(pc)).state).toBe('judge');
    expect((await line(pc)).job_id).not.toBeNull();

    // Turning types.on OFF freezes everything (even true_false).
    await set('types.missing_xi', true);
    await set('types.pass_chain', true);
    await set('types.on', false);
    expect(await dailyTypes.settle()).toBe(0);
    expect((await line(xi)).state).toBe('judge');
    expect((await line(pc)).state).toBe('judge');

    // Turning back ON resumes settlement cleanly.
    await set('types.on', true);
    expect(await dailyTypes.settle()).toBe(2);
    expect((await line(xi)).state).toBe('answer');
    expect((await line(pc)).state).toBe('answer');

    // Mid-intake switch OFF barrier: first inserted draft flips types.missing_xi OFF -> second missing_xi draft is NOT inserted.
    const [m1, m2] = [await add(lineUp(undefined, { date: '2042-07-01' }), { age: 3 }), await add(lineUp(undefined, { date: '2042-07-02' }), { age: 4 })];
    await s().unsafe(`CREATE OR REPLACE FUNCTION test_intake_off() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE harness.policies SET value = 'false' WHERE key = 'types.missing_xi'; RETURN NEW; END $$;
      CREATE TRIGGER test_intake_off AFTER INSERT ON harness.type_drafts FOR EACH ROW WHEN (NEW.kind = 'missing_xi') EXECUTE FUNCTION test_intake_off()`);
    try { await dailyTypes.runDue(late(10)); } finally { await s().unsafe('DROP TRIGGER test_intake_off ON harness.type_drafts; DROP FUNCTION test_intake_off()'); }
    const inserted = await s()<Array<{ question_id: string }>>`SELECT question_id FROM harness.type_drafts WHERE question_id = ANY(${[m1, m2]}::uuid[])`;
    expect(inserted).toHaveLength(1);
  });

  const bad = (id: string, shelf = 'types') => s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES ('daily-challenges', ${shelf}, ${id}, 'bad', 'Lena', 'm1')`;
  it('takes out what a person calls bad, as it was before, and never offers it again', async () => {
    const id = await add(statement());
    const was = await question(id);
    await through();
    expect((await question(id)).status).toBe('published');
    await bad(id);
    expect(await dailyTypes.tidy()).toMatchObject({ out: 1 });
    expect(await question(id)).toEqual(was);
    expect(await line(id)).toMatchObject({ state: 'undone', undone_by: 'Lena called it bad' });
    expect(await through(undefined, late(6))).toEqual([]);
    // Nor the same thing in other words.
    const twin = await add(statement('The 2041 Moon Cup final was won by Dust United.'));
    await through(undefined, late(7));
    expect(await line(twin)).toMatchObject({ state: 'refused' });
  });
  it('stops one on its way when a person calls it bad', async () => {
    const id = await add(statement());
    await dailyTypes.runDue(late());
    await bad(id);
    await dailyTypes.tidy();
    await through();
    expect(await line(id)).toMatchObject({ state: 'refused', reason: 'Lena called it bad' });
    expect((await question(id)).status).toBe('draft');
  });

  const pool = () => s()<J[]>`SELECT game_id, question_id, active, source FROM partner_content_pool WHERE partner_slug = ${PARTNER} AND source = 'bank_copy' ORDER BY game_id`;
  it('gives a partner the ones that fit, behind a switch of its own, and takes them back', async () => {
    const old = await add(statement('Nova SC never won a cup.'), { status: 'published' });
    await s()`INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source) VALUES (${PARTNER}, 'true-false', ${old}, 'bank_copy'), (${PARTNER}, 'career-path', ${old}, 'dedicated')`;
    const [a, b, c] = [await add(statement()), await add(statement('Vega FC won the 2047 Moon Cup final.')), await add(career())];
    await through();
    await dailyTypes.tidy();
    expect(await pool()).toHaveLength(1);
    await set('types.partner', true);
    db.shown = [b];
    expect(await dailyTypes.tidy()).toEqual({ out: 0, shared: 1 });
    // One in today's free set waits; a pool with content of its own gets none of ours.
    expect((await pool()).map((r) => r.question_id).sort()).toEqual([old, a].sort());
    expect((await line(c)).partner).toEqual([]);
    db.shown = [];
    expect((await dailyTypes.tidy()).shared).toBe(1);
    expect((await dailyTypes.tidy()).shared).toBe(0);
    expect(await dailyTypes.undo({ ids: [a], partnerOnly: true }, 'Nino')).toEqual({ undone: 1, heldBack: 0, note: '' });
    expect((await pool()).find((r) => r.question_id === a)).toMatchObject({ active: false });
    expect((await question(a)).status).toBe('published');
    expect((await dailyTypes.tidy()).shared).toBe(0);
    await dailyTypes.undo({ all: true }, 'Nino');
    expect((await pool()).filter((r) => r.active).map((r) => r.question_id)).toEqual([old]);
    expect((await question(b)).status).toBe('draft');
    expect((await question(old)).status).toBe('published');
  });

  it('keeps also those out of the partner games that had not got there yet', async () => {
    const old = await add(statement('Nova SC never won a cup.'), { status: 'published' });
    await s()`INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source) VALUES (${PARTNER}, 'true-false', ${old}, 'bank_copy')`;
    const [a, b] = [await add(statement()), await add(statement('Vega FC won the 2047 Moon Cup final.'))];
    await through();
    await set('types.partner', true);
    db.shown = [b];
    expect((await dailyTypes.tidy()).shared).toBe(1);
    expect(await dailyTypes.undo({ all: true, partnerOnly: true }, 'Nino')).toMatchObject({ undone: 1, heldBack: 1 });
    db.shown = [];
    expect((await dailyTypes.tidy()).shared).toBe(0);
    expect((await pool()).filter((r) => r.active).map((r) => r.question_id)).toEqual([old]);
    for (const id of [a, b]) expect((await question(id)).status).toBe('published');
    await expect(dailyTypes.undo({ all: true, partnerOnly: true }, 'Nino')).rejects.toThrow(/none of these/);
  });

  it('undoes a day in one step, and keeps words a person wrote since', async () => {
    const [a, b] = [await add(statement()), await add(clues())];
    const was = await question(a);
    await through();
    const [{ n }] = await s()<[{ n: string }]>`SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date::text AS n`;
    // Only an answer it takes: that is a person's work too.
    await s()`UPDATE question_payloads SET payload = jsonb_set(payload, '{accepted_answers}', '["Vexo Lunardi", "Lunardi", "Vexi"]') WHERE question_id = ${b}`;
    await expect(dailyTypes.undo({ day: '2020-01-01' }, 'Nino')).rejects.toThrow(/none of these/);
    await expect(dailyTypes.undo({}, 'Nino')).rejects.toThrow(/Say which/);
    expect(await dailyTypes.undo({ day: n }, 'Nino')).toMatchObject({ undone: 2, note: expect.stringContaining('until 04:00') });
    expect(await question(a)).toEqual(was);
    const edited = await question(b);
    expect(edited.status).toBe('draft');
    expect(edited.payload.accepted_answers).toEqual(['Vexo Lunardi', 'Lunardi', 'Vexi']);
    expect(await line(a)).toMatchObject({ state: 'undone', undone_by: 'Nino' });
    // Said where a person looks: players without an account keep today's set.
    const { SHELVES, guestsMayHaveIt } = await import('../../src/modules/harness/harness.game-shelves.js');
    expect((await SHELVES.stopped.items('daily-challenges', { page: 0, group: 'true_false' })).items[0]!.note).toMatch(/^Taken out of the game: Nino\. Players without an account may still get it until 04:00/);
    expect(guestsMayHaveIt(new Date('2041-05-01T23:50:00Z'), new Date('2041-05-02T00:10:00Z'))).toBe(false);
  });

  it('lets go of one a person took out by hand, also when they changed it', async () => {
    const id = await add(statement());
    await through();
    await s()`UPDATE questions SET status = 'draft' WHERE id = ${id}`;
    await dailyTypes.tidy();
    expect((await line(id)).state).toBe('undone');
    expect(await through(undefined, late(8))).toEqual([]);
  });

  it('shows in HQ what was added when and by whom, what waits, and what was turned down and why', async () => {
    const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
    const { qualityReader } = await import('../../src/modules/harness/harness.quality.js');
    // Written long ago, live since today.
    const [good, no] = [await add(statement(), { age: 24 * 200 }), await add(clues())];
    await add(statement('Nova SC lost the 2046 Moon Cup final.'), { status: 'published', age: 24 });
    await through((step, item) => (step === 'facts' && item.question.startsWith('Who am I') ? { problem: 'Two men fit all clues' } : undefined));
    const [kind] = await SHELVES.types.groups('daily-challenges');
    expect(kind).toMatchObject({ key: 'true_false', live: 2, fresh: 2, note: expect.stringMatching(/^0 drafts wait, 1 put in by the Daily questions maker, the last on \d+ \w+$/) });
    const page = await SHELVES.types.items('daily-challenges', { page: 0 });
    expect(page.items.map((i) => [i.id === good, i.madeBy])).toEqual([[true, 'Daily questions maker'], [false, 'Loaded by a person']]);
    expect(page.items[0]).toMatchObject({ live: true, missing: [], sources: ['https://records.moonleague.org/cup'], note: expect.stringContaining('checked on web pages') });
    expect(clock() - Date.parse(page.items[0]!.madeAt!)).toBeLessThan(120_000);
    // The judge's word stands at the question as HQ reads it now.
    expect((await qualityReader.onPage('daily-challenges', 'types', page)).items[0]!.quality).toMatchObject({ verdict: 'good', right: 55 });
    expect(await SHELVES.stopped.groups('daily-challenges')).toMatchObject([{ key: 'clue_chain', name: 'Who Am I?', off: 1 }]);
    expect((await SHELVES.stopped.items('daily-challenges', { page: 0, group: 'clue_chain' })).items).toMatchObject([{ id: no, live: false, note: 'Unfair as it is: Two men fit all clues', tags: ['medium', 'Who Am I?', 'turned down'] }]);
  });

  it('shows them among the day’s questions, and with the agent that had them', async () => {
    const [{ madeToday }, { agentWork }] = [await import('../../src/modules/harness/harness.made.js'), await import('../../src/modules/harness/harness.agent-work.js')];
    const [good, no, person, twin] = [await add(statement()), await add(clues()), await add(countdown()), await add(statement(), { age: 48 })];
    await through((step, item) => (step === 'facts' && item.question.startsWith('Who am I') ? { problem: 'Two men fit all clues' } : undefined));
    await dailyTypes.undo({ ids: [person] }, 'Bo');
    const view = await madeToday.view({ page: 0, game: 'daily-challenges' });
    // The same statement again was stopped by our program: no agent saw it, so it is not in the day's list.
    expect((await line(twin)).said).toEqual({ code: true });
    expect(view.counts).toEqual({ all: 3, moving: 0, live: 1, out: 2, person: 0 });
    expect(view.games.find((g) => g.key === 'daily-challenges')).toMatchObject({ n: 3, live: 1 });
    expect(view.out).toEqual(expect.arrayContaining([{ by: 'facts', n: 1 }, { by: 'person', n: 1 }]));
    const byId = new Map(view.items.map((i) => [i.item.id, i]));
    expect(byId.get(good)).toMatchObject({ state: 'live', shelf: 'types', steps: [{ key: 'write' }, { state: 'done', model: 'model-judge' }, { state: 'done', model: 'model-facts' }, { state: 'done', model: 'model-read' }, { state: 'done' }] });
    expect(byId.get(no)).toMatchObject({ state: 'out', shelf: 'stopped' });
    expect(byId.get(no)!.steps.map((x) => x.state)).toEqual(['done', 'done', 'out', 'next', 'next']);
    expect(byId.get(person)!.steps[4]).toMatchObject({ state: 'out', says: 'Taken out: Bo' });
    const { outputs } = await agentWork.latest('fact-checker');
    expect(outputs.map((o) => [o.item.id, o.verdict]).sort()).toEqual([[good, 'Passed'], [no, 'Thrown out'], [person, 'Passed']].sort());
    expect((await agentWork.view()).agents.find((a) => a.agent === 'fact-checker')!.made).toEqual([{ sort: 'check', n: 3, word: 'questions checked' }]);
  });

  it('counts what waits, is checked, is live and was refused, by kind', async () => {
    await add(statement()); await add(statement('Sun SK won the 2049 Moon Cup final.'), { category: CLOSED });
    expect((await dailyTypes.byKind()).get('true_false')).toMatchObject({ waiting: 1, checking: 0, live: 0 });
    await through();
    expect((await dailyTypes.byKind()).get('true_false')).toMatchObject({ waiting: 0, live: 1, lastLive: expect.any(Date) });
  });

  it('publishes a remapped countdown into said.import_origin.target_category_id and native undo restores the original category and content', async () => {
    const d = countdown();
    const id = await add(d, { category: CLOSED });
    await s()`UPDATE questions SET explanation = ${s().json({ en: 'Original moon note' })} WHERE id = ${id}`;
    const orig = await question(id);
    const localizedPrompt = inAll((d.prompt as J).en);
    const localizedPayload = {
      ...(d.payload as J),
      prompt: localizedPrompt,
      answer_groups: ((d.payload as J).answer_groups as J[]).map((g) => ({ ...g, display: inAll(g.display.en) })),
    };
    await s()`
      INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said)
      VALUES (
        ${id}, 'countdown_list', 'judge', ${wordsOf(d)},
        ${s().json({ prompt: orig.prompt, payload: orig.payload, explanation: orig.explanation, category_id: CLOSED, difficulty: d.difficulty })},
        ${s().json({ prompt: localizedPrompt, payload: localizedPayload })},
        ${s().json({ wrote: ['model-external'], import_origin: { source: 'moon-archive', original_category_id: CLOSED, target_category_id: OPEN } })}
      )`;

    const steps = await through();
    expect(steps).toEqual(['judge', 'answer', 'facts', 'read']);

    const live = await question(id);
    expect(live.status).toBe('published');
    expect(live.category_id).toBe(OPEN);
    expect(live.explanation).toBeNull();
    expect(Object.keys(live.prompt)).toHaveLength(12);
    expect(await line(id)).toMatchObject({
      state: 'published',
      before: { category_id: CLOSED, explanation: { en: 'Original moon note' } },
      after: { category_id: OPEN },
    });

    expect(await dailyTypes.undo({ ids: [id] }, 'Nino')).toMatchObject({ undone: 1 });
    expect(await question(id)).toEqual(orig);
    expect(await line(id)).toMatchObject({ state: 'undone', undone_by: 'Nino' });
  });

  it('refuses invalid, inactive, market-only, featured, or non-drawn import target_category_id instead of publishing elsewhere', async () => {
    const MARKET_ONLY = '7a7a7a7a-7777-4777-8777-7777777a7a04';
    const FEATURED = '7a7a7a7a-7777-4777-8777-7777777a7a05';
    const MISSING = '7a7a7a7a-7777-4777-8777-7777777a7a99';
    await s()`INSERT INTO categories (id, slug, name, is_active, market, market_only) VALUES (${MARKET_ONLY}, 'moon-local', ${s().json({ en: 'moon-local' })}, true, 'ge', true) ON CONFLICT (id) DO NOTHING`;
    await s()`INSERT INTO categories (id, slug, name, is_active) VALUES (${FEATURED}, 'moon-featured', ${s().json({ en: 'moon-featured' })}, true) ON CONFLICT (id) DO NOTHING`;
    await s()`INSERT INTO featured_categories (category_id, sort_order) VALUES (${FEATURED}, 1) ON CONFLICT (category_id) DO NOTHING`;

    const seedReady = async (d: TypeDraft, origCat: string, target: unknown) => {
      const id = await add(d, { category: origCat });
      const orig = await question(id);
      const p = d.payload as J;
      const localizedPrompt = inAll((d.prompt as J).en);
      const localizedPayload = d.kind === 'career_path'
        ? { ...p, clubs: (p.clubs as J[]).map((c) => inAll(c.en)), display_answer: inAll(p.display_answer.en) }
        : { ...p, prompt: localizedPrompt, answer_groups: (p.answer_groups as J[]).map((g) => ({ ...g, display: inAll(g.display.en) })) };
      await s()`
        INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said)
        VALUES (
          ${id}, ${d.kind}, 'ready', ${wordsOf(d)},
          ${s().json({ prompt: orig.prompt, payload: orig.payload, explanation: orig.explanation, category_id: origCat, difficulty: d.difficulty })},
          ${s().json({ prompt: localizedPrompt, payload: localizedPayload })},
          ${s().json({ import_origin: { source: 'moon-archive', target_category_id: target } })}
        )`;
      return id;
    };

    try {
      const badId = await seedReady(countdown(['Crater A', 'Crater B', 'Crater C', 'Crater D', 'Crater E', 'Crater F'], 'Which clubs won Crater Shield 2041?'), CLOSED, 'not-a-uuid');
      const missingId = await seedReady(countdown(['Dust A', 'Dust B', 'Dust C', 'Dust D', 'Dust E', 'Dust F'], 'Which clubs won Dust Shield 2042?'), CLOSED, MISSING);
      const closedId = await seedReady(countdown(['Orbit A', 'Orbit B', 'Orbit C', 'Orbit D', 'Orbit E', 'Orbit F'], 'Which clubs won Orbit Shield 2043?'), OPEN, CLOSED);
      const marketId = await seedReady(countdown(['Comet A', 'Comet B', 'Comet C', 'Comet D', 'Comet E', 'Comet F'], 'Which clubs won Comet Shield 2044?'), CLOSED, MARKET_ONLY);
      const featuredId = await seedReady(countdown(['Vega A', 'Vega B', 'Vega C', 'Vega D', 'Vega E', 'Vega F'], 'Which clubs won Vega Shield 2045?'), CLOSED, FEATURED);
      // careerPath only draws from [HOME], so targeting OPEN must be refused instead of silently re-homing to HOME.
      const wrongGameId = await seedReady(career('Luma Solari'), CLOSED, OPEN);

      expect(await dailyTypes.publish()).toEqual([]);

      const cases: Array<[string, string, RegExp]> = [
        [badId, CLOSED, /not a valid category ID/i],
        [missingId, CLOSED, /does not exist/i],
        [closedId, OPEN, /not live for daily games/i],
        [marketId, CLOSED, /not live for daily games/i],
        [featuredId, CLOSED, /not live for daily games/i],
        [wrongGameId, CLOSED, /not drawn by Career Path/i],
      ];
      for (const [id, origCat, rx] of cases) {
        expect(await line(id)).toMatchObject({ state: 'refused', reason: expect.stringMatching(rx) });
        expect(await question(id)).toMatchObject({ status: 'draft', category_id: origCat });
      }
    } finally {
      await s()`DELETE FROM featured_categories WHERE category_id = ${FEATURED}`;
      await s()`DELETE FROM questions WHERE category_id = ANY(${[MARKET_ONLY, FEATURED]}::uuid[])`;
      await s()`DELETE FROM categories WHERE id = ANY(${[MARKET_ONLY, FEATURED]}::uuid[])`;
    }
  });

  it('refuses daily undo with a clear reason when a question category changed after publication, preserving the editor category', async () => {
    const EDITED_CAT = '7a7a7a7a-7777-4777-8777-7777777a7a06';
    await s()`INSERT INTO categories (id, slug, name, is_active) VALUES (${EDITED_CAT}, 'moon-editor-cat', ${s().json({ en: 'Moon Editor Cat' })}, true) ON CONFLICT (id) DO NOTHING`;

    const seedAndPublish = async (label: string) => {
      const d = countdown([`${label} A`, `${label} B`, `${label} C`, `${label} D`, `${label} E`, `${label} F`], `Which clubs won ${label} Shield?`);
      const id = await add(d, { category: CLOSED });
      const orig = await question(id);
      const localizedPrompt = inAll((d.prompt as J).en);
      const localizedPayload = {
        ...(d.payload as J),
        prompt: localizedPrompt,
        answer_groups: ((d.payload as J).answer_groups as J[]).map((g) => ({ ...g, display: inAll(g.display.en) })),
      };
      await s()`
        INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said)
        VALUES (
          ${id}, 'countdown_list', 'ready', ${wordsOf(d)},
          ${s().json({ prompt: orig.prompt, payload: orig.payload, explanation: orig.explanation, category_id: CLOSED, difficulty: d.difficulty })},
          ${s().json({ prompt: localizedPrompt, payload: localizedPayload })},
          ${s().json({ import_origin: { source: 'moon-archive', original_category_id: CLOSED, target_category_id: OPEN } })}
        )`;
      return { id, orig };
    };

    try {
      const moved = await seedAndPublish('Crater Drift');
      const untouched = await seedAndPublish('Orbit Keep');
      expect(await dailyTypes.publish()).toEqual(['countdown_list', 'countdown_list']);

      // An editor moves the first published question to another category.
      await s()`UPDATE questions SET category_id = ${EDITED_CAT} WHERE id = ${moved.id}`;

      // Single-item undo refuses the category-changed question with a reason and leaves it untouched.
      const single = await dailyTypes.undo({ ids: [moved.id] }, 'Nino');
      expect(single).toEqual({
        undone: 0,
        heldBack: 0,
        note: '',
        refused: [{ id: moved.id, reason: expect.stringMatching(/Category changed after publication/i) }],
      });
      expect(await question(moved.id)).toMatchObject({ status: 'published', category_id: EDITED_CAT });
      expect(await line(moved.id)).toMatchObject({ state: 'published' });

      // Mixed batch undo restores the untouched question while refusing only the category-changed one.
      const mixed = await dailyTypes.undo({ ids: [moved.id, untouched.id] }, 'Nino');
      expect(mixed).toMatchObject({
        undone: 1,
        heldBack: 0,
        refused: [{ id: moved.id, reason: expect.stringMatching(/Category changed after publication/i) }],
      });
      expect(await question(moved.id)).toMatchObject({ status: 'published', category_id: EDITED_CAT });
      expect(await line(moved.id)).toMatchObject({ state: 'published' });
      expect(await question(untouched.id)).toEqual(untouched.orig);
      expect(await line(untouched.id)).toMatchObject({ state: 'undone', undone_by: 'Nino' });
    } finally {
      await s()`DELETE FROM questions WHERE category_id = ${EDITED_CAT}`;
      await s()`DELETE FROM categories WHERE id = ${EDITED_CAT}`;
    }
  });
});
