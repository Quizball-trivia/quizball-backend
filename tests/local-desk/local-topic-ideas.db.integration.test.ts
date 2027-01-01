import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadTopics, removeTopic, topicsFileSchema, type TopicsFile } from '../../scripts/local-topics-load.lib.js';
import { ordinaryLine } from './local-line.js';
import { LANGS, noIdeasToday, open, throwaway, wipe } from './desk-line.js';

const TEST_DB = process.env.LOCAL_TOPIC_IDEAS_TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = throwaway(TEST_DB);

const TATO = { id: '00000000-0000-4000-8000-00000000d001', name: 'Tarn Editor', isAdmin: false };
const OTHER = { id: '00000000-0000-4000-8000-00000000d002', name: 'Orvel Editor', isAdmin: false };
const OWN: Record<string, string> = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, OWN[l] ? `${OWN[l]} “${en}”` : en]));
const NEW = '77777777-7777-4777-8777-777777777701';
const number = (n: number, topic: string) => ({ prompt: L(`How many cups did ${topic} number ${'abcdefghijklmnopqrstuvwxyz'[n % 26]!.repeat(3 + Math.floor(n / 26))} win?`), unit: L('cups'), value: 100 + n, precision: 0, kind: 'cups', source: 'Moon records', difficulty: 'medium', fact: `cups|${topic}|${n}` });
const topic = (slug: string, over: Record<string, unknown> = {}) => ({
  slug, country: 'ge', newCategory: null, names: L(`Topic ${slug}`), why: { en: 'Fans ask for it.', ka: 'გულშემატკივრები ითხოვენ.' }, direction: 'Cups and heroes of Tarnwick.', imageUrl: 'https://pictures.example/ge.webp',
  numbers: Array.from({ length: 30 }, (_, n) => number(n, slug)), ...over,
});
const file = (...topics: unknown[]): TopicsFile => topicsFileSchema.parse({ topics });

(TEST_DB ? describe : describe.skip)('Kick Off topics of one country, on Postgres', () => {
  let sql: typeof import('../../src/db/index.js').sql;
  let desk: typeof import('../../src/modules/harness/harness.local-desk.js').localDesk;
  let topics: typeof import('../../src/modules/harness/harness.local-topics.js').localTopics;
  let care: typeof import('../../src/modules/harness/harness.content-care.js').contentCare;
  let catalog: typeof import('../../src/modules/room/games/zone-match/zone-match.categories.js').zoneCategoryCatalog;
  const set = (key: string, value: unknown) => sql`INSERT INTO harness.policies (key, value) VALUES (${key}, ${sql.json(value as never)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const load = (f: TopicsFile, only?: string) => sql.begin((tx) => loadTopics(tx as never, f, only));
  const next = async () => (await sql<Array<{ value: string[] }>>`SELECT value FROM harness.policies WHERE key = 'classic.kick_off.next'`)[0]!.value;
  const category = async (slug: string) => (await sql<Array<{ id: string; is_active: boolean; market: string | null; market_only: boolean; image_url: string | null }>>`SELECT id, is_active, market, market_only, image_url FROM categories WHERE slug = ${slug}`)[0];
  const oldOne = (slug: string, over: Record<string, unknown> = {}) => sql`INSERT INTO categories ${sql({ slug, name: sql.json({ en: slug }), is_active: false, ...over } as never)}`;
  const live = async (id: string, questions: number, from = 0) => {
    for (let n = from; n < from + questions; n += 1) {
      const payload = { id: `mcq-${id}-${n}`, category: { id, name: L('Topic'), imageUrl: null, icon: null }, prompt: L(`Which club of ${id.slice(-2)} won invented cup ${'abcdefghijklmnopqrstuvwxyz'[n % 26]!.repeat(4 + Math.floor(n / 26))}?`), options: ['Tarnwick', 'Orvel', 'Mirek', 'Varga'].map(L), correctIndex: 1 };
      await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${payload.id}, 'easy', ${payload.id}, ${sql.json(payload)}, ARRAY['mcq'])`;
    }
  };
  const ideas = async () => (await desk.read(TATO)).ideas as Array<{ id: string; kind: string; title: { en: string }; back?: boolean }>;
  const yes = async (slug = 'orvel-cups') => { await topics.runDue(); const [i] = (await ideas()).filter((x) => x.title.en === `Topic ${slug}`); return desk.confirmIdea(i!.id, {}, TATO); };
  /** Both checkers answer the round that is under way; `refuse`: they get another number for these. */
  const round = async (refuse: (n: number) => boolean = () => false) => {
    await care.runDue();
    const jobs = await sql<Array<{ id: string; input: { questions: Array<{ id: string }> } }>>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = now() + interval '5 min', started_at = clock_timestamp() WHERE kind = 'content_check' AND status = 'queued' RETURNING id, input`;
    const [{ asked }] = await sql<Array<{ asked: Array<{ id: string; order: number[] | null; correctIndex: number; value?: number | null }> }>>`SELECT asked FROM harness.content_rounds WHERE status = 'checking'`;
    for (const [i, job] of jobs.entries()) {
      const items = job.input.questions.map((q) => {
        const a = asked.find((x) => x.id === q.id)!;
        return { id: q.id, answer: a.order ? 'ABCD'[a.order.indexOf(a.correctIndex)] : null, value: typeof a.value === 'number' ? a.value + (refuse(a.value) ? 1 : 0) : null, verdict: 'ok', how: 'web', note: null, url: 'https://stats.moonleague.org/proof', translations: [] };
      });
      const [run] = await sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) SELECT id, agent_slug, 'test', ${job.input && (job.input as { checker?: string }).checker === 'codex' ? 'gpt-6.3-astra' : 'claude-opus-5-5'}, 't', 't', 'succeeded', clock_timestamp() FROM harness.jobs WHERE id = ${job.id}::uuid RETURNING id`;
      await sql`SELECT harness.content_check_done(${job.id}::uuid, (SELECT lease_token FROM harness.jobs WHERE id = ${job.id}::uuid), ${run!.id}::uuid, ${sql.json(items as never)})`;
      await sql`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${job.id}::uuid`;
      expect(i).toBeLessThan(2);
    }
    return jobs;
  };
  const settle = async () => { await care.runDue(); await sql`UPDATE harness.jobs SET status = 'cancelled' WHERE kind = 'content_check' AND status = 'queued'`; await sql`DELETE FROM harness.content_rounds WHERE status = 'checking'`; await sql`UPDATE harness.content_write_items SET status = 'waiting' WHERE status = 'asked'`; };

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ localDesk: desk } = await import('../../src/modules/harness/harness.local-desk.js'));
    ({ localTopics: topics } = await import('../../src/modules/harness/harness.local-topics.js'));
    ({ contentCare: care } = await import('../../src/modules/harness/harness.content-care.js'));
    ({ zoneCategoryCatalog: catalog } = await import('../../src/modules/room/games/zone-match/zone-match.categories.js'));
  });
  beforeEach(async () => {
    await sql`DELETE FROM harness.jobs`; await sql`DELETE FROM harness.items`; await sql`DELETE FROM harness.briefs`; await sql`DELETE FROM question_payloads`; await sql`DELETE FROM questions`;
    await wipe(sql); await open(sql); await noIdeasToday(sql);
    // Whole: a topic somebody said yes to gives its row to nobody one by one.
    await sql`TRUNCATE harness.local_topics CASCADE`; await sql`DELETE FROM harness.report_items`; await sql`DELETE FROM harness.content_rounds`; await sql`DELETE FROM content_checks`; await sql`DELETE FROM content_changes`; await sql`DELETE FROM harness.content_write_requests`;
    await sql`DELETE FROM room_pool WHERE game = 'zone_match'`; await sql`DELETE FROM harness.steering`; await sql`DELETE FROM categories WHERE slug LIKE 'orvel-%'`;
    for (const [k, v] of [['local_desk.ideas.by_country', true], ['local_desk.ideas.topics', true], ['local_topics.at_once', 2], ['local_topics.numbers', 20], ['local_topics.numbers_per_day', 40], ['content_check.zone_match.on', true], ['content_check.zone_match.per_day', 300], ['content_check.zone_match.written_per_round', 10], ['classic.kick_off.next', ['somebody-elses']]] as const) await set(k, v);
    await sql`UPDATE harness.settings SET paused = false`; await sql`UPDATE harness.agents SET status = 'active' WHERE slug LIKE 'answer-checker-%'`;
    catalog.forget();
  });
  afterAll(async () => (await import('../../src/db/index.js')).disconnectDb());

  it('the same file twice changes nothing; one topic can be taken out again; a file with a language missing is refused', async () => {
    const f = file(topic('orvel-cups'), topic('orvel-abroad', { newCategory: NEW }));
    expect(await load(f)).toEqual([{ slug: 'orvel-cups', topic: 'new', added: 30, there: 0 }, { slug: 'orvel-abroad', topic: 'new', added: 30, there: 0 }]);
    const all = () => sql`SELECT t.slug, t.names, n.place, n.item, n.key FROM harness.local_topics t JOIN harness.local_topic_numbers n ON n.topic_id = t.id ORDER BY t.slug, n.place`;
    const before = await all();
    expect(await load(f)).toMatchObject([{ added: 0, there: 30 }, { added: 0, there: 30 }]);
    expect(await all()).toEqual(before);
    // Shown to somebody: what they see is what a yes gets, whatever a later file says.
    await oldOne('orvel-cups'); await topics.runDue();
    const later = file(topic('orvel-cups', { names: L('Another name'), imageUrl: 'https://pictures.example/other.webp' }), topic('orvel-abroad', { newCategory: NEW, names: L('Abroad') }));
    expect((await load(later)).map((r) => r.topic)).toEqual(['as the file has it', 'shown to somebody or begun, left as it is']);
    expect(await sql`SELECT names->>'en' AS name FROM harness.local_topics ORDER BY slug`).toEqual([{ name: 'Topic orvel-abroad' }, { name: 'Another name' }]);
    expect(() => file(topic('orvel-cups', { names: L('x'.repeat(121)) }))).toThrow();
    expect(await sql`SELECT count(*)::int AS n FROM harness.local_topic_numbers WHERE fact LIKE 'cups|%' AND NOT item ? 'fact'`).toEqual([{ n: 60 }]);
    expect(await sql.begin((tx) => removeTopic(tx as never, 'orvel-cups'))).toMatch(/taken out whole/);
    expect((await sql`SELECT slug FROM harness.local_topics`).map((r) => r.slug)).toEqual(['orvel-abroad']);
    const { ka: _ka, ...noGeorgian } = L('x');
    expect(() => file(topic('orvel-cups', { names: noGeorgian }))).toThrow();
    expect(() => file(topic('orvel-cups', { numbers: [{ ...number(1, 'x'), prompt: noGeorgian }] }))).toThrow();
    expect(() => file(topic('orvel-cups', { numbers: [{ ...number(1, 'x'), unit: { ...L('cups'), ka: '' } }] }))).toThrow();
    file(topic('orvel-cups', { numbers: [{ ...number(1, 'x'), unit: Object.fromEntries(LANGS.map((l) => [l, ''])) }] }));
  });

  it('is suggested only when picture, category and twelve numbers are there, one a country; a no is a no', async () => {
    await oldOne('orvel-open', { is_active: true }); await oldOne('orvel-spain', { market: 'es' }); await oldOne('orvel-few'); await oldOne('orvel-plain'); await oldOne('orvel-cups'); await oldOne('orvel-later');
    await load(file(topic('orvel-gone'), topic('orvel-open'), topic('orvel-spain'), topic('orvel-few', { numbers: [number(1, 'few')] }), topic('orvel-plain', { imageUrl: null }), topic('orvel-cups'), topic('orvel-later')));
    await topics.runDue(); await topics.runDue();
    const [one, ...more] = await ideas();
    expect([one, more]).toMatchObject([{ kind: 'topic', title: { en: 'Topic orvel-cups' }, back: true, needs: { questions: 30, numbers: 12 } }, []]);
    await desk.declineIdea(one!.id, {}, TATO);
    await topics.runDue();
    expect((await ideas()).map((i) => i.title.en)).toEqual(['Topic orvel-later']);
    // Off: neither shown nor taken.
    const [later] = await ideas();
    await set('local_desk.ideas.topics', false);
    expect(await ideas()).toEqual([]);
    await expect(desk.confirmIdea(later!.id, {}, TATO)).rejects.toThrow(/switched off/);
  });

  it('a yes makes an old category the country’s own, closed, and gives it to the line; a second yes finds the same', async () => {
    await oldOne('orvel-cups', { image_url: 'https://pictures.example/old.webp' });
    await load(file(topic('orvel-cups')));
    await topics.runDue();
    const [i] = await ideas();
    const [a, b] = await Promise.all([desk.confirmIdea(i!.id, {}, TATO), desk.confirmIdea(i!.id, {}, OTHER)]);
    expect(a.topic!.id).toBe(b.topic!.id);
    expect(await category('orvel-cups')).toMatchObject({ is_active: false, market: 'ge', market_only: true, image_url: 'https://pictures.example/ge.webp' });
    expect(await next()).toEqual(['somebody-elses', 'orvel-cups']);
    const [due] = await sql`SELECT needed::int AS needed FROM harness.kick_off_health(120, 60, ARRAY['orvel-cups'])`;
    expect(due).toEqual({ needed: 60 });
    expect(await sql`SELECT direction FROM harness.steering`).toEqual([{ direction: 'Cups and heroes of Tarnwick.' }]);
    expect((await desk.read(TATO)).topics).toMatchObject([{ state: 'filling', questions: 0, numbers: 0, needs: { questions: 30, numbers: 20 }, title: { en: 'Topic orvel-cups' } }]);
  });

  it('a new one gets the id its facts know; two of one country, or three at once, are not filled together', async () => {
    await load(file(topic('orvel-abroad', { newCategory: NEW }), topic('orvel-two', { newCategory: NEW.replace(/1$/, '2') }), topic('orvel-uk', { newCategory: NEW.replace(/1$/, '3'), country: 'uk' }), topic('orvel-es', { newCategory: NEW.replace(/1$/, '4'), country: 'es' })));
    await topics.runDue();
    const open_ = await sql<Array<{ id: string; country: string }>>`SELECT id, country FROM harness.local_desk_ideas WHERE status = 'new' ORDER BY country`;
    expect(open_.map((o) => o.country)).toEqual(['es', 'ge', 'uk']);
    const of = (c: string) => open_.find((o) => o.country === c)!.id;
    await desk.confirmIdea(of('ge'), {}, TATO);
    expect(await category('orvel-abroad')).toMatchObject({ id: NEW, is_active: false, market: 'ge', market_only: true });
    await topics.runDue();
    expect((await sql`SELECT 1 FROM harness.local_desk_ideas WHERE status = 'new' AND country = 'ge'`)).toHaveLength(0);
    await desk.confirmIdea(of('uk'), {}, TATO);
    await expect(desk.confirmIdea(of('es'), {}, TATO)).rejects.toThrow(/being filled now/);
    expect(await category('orvel-es')).toBeUndefined();
  });

  it('its numbers go to both checkers without our answer; what they refuse stays out with the reason, and the next ones follow', async () => {
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
    const { id } = (await category('orvel-cups'))!;
    await topics.runDue();
    expect(await sql`SELECT 1 FROM harness.content_write_requests`).toHaveLength(0);
    // Enough live ones to tell a checker gone wrong, and one of the topic, whose name they get with it.
    await live(randomUUID(), 14); await live(id, 1);
    await topics.runDue(); await topics.runDue();
    expect(await sql`SELECT kind, wanted, written, status, requested_by FROM harness.content_write_requests`).toEqual([{ kind: 'stat', wanted: 20, written: 20, status: 'checking', requested_by: 'country topics' }]);
    const jobs = await round((v) => v === 103);
    for (const j of jobs) {
      const numbers = j.input.questions.filter((q) => 'numberQuestion' in q);
      expect(numbers).toHaveLength(10);
      expect(j.input.questions.length - numbers.length).toBeGreaterThanOrEqual(10);
      expect(JSON.stringify(numbers)).not.toMatch(/"value"|\b1[01]\d\b/);
      expect(numbers[0]).toMatchObject({ category: 'Topic', otherLanguages: { ka: expect.stringContaining('მთვარე') } });
    }
    await settle(); await round((v) => v === 103); await settle();
    const [refused] = await sql<Array<{ note: string }>>`SELECT note FROM harness.content_write_items WHERE status = 'turned_down'`;
    expect(refused!.note).toMatch(/\S/);
    expect((await desk.read(TATO)).topics).toMatchObject([{ questions: 1, numbers: 19, state: 'filling' }]);
    // Nobody can choose it: it is closed. One more number is wanted.
    catalog.forget();
    expect([(await catalog.get()).own, (await category('orvel-cups'))!.is_active]).toEqual([[], false]);
    await topics.runDue();
    expect((await sql`SELECT wanted FROM harness.content_write_requests ORDER BY requested_at`).map((r) => r.wanted)).toEqual([20, 1]);
  });

  it('so many a day, and none while nobody checks; the round gives them as many places as the setting says', async () => {
    await set('local_topics.numbers_per_day', 15); await set('content_check.zone_match.written_per_round', 4);
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
    await live(randomUUID(), 14); await live((await category('orvel-cups'))!.id, 1);
    await set('content_check.zone_match.on', false);
    await topics.runDue();
    expect(await sql`SELECT 1 FROM harness.content_write_requests`).toHaveLength(0);
    await set('content_check.zone_match.on', true);
    await topics.runDue();
    expect(await sql`SELECT wanted FROM harness.content_write_requests`).toEqual([{ wanted: 15 }]);
    const [job] = await round();
    expect(job!.input.questions.filter((q) => 'numberQuestion' in q)).toHaveLength(4);
    await sql`UPDATE harness.content_write_requests SET status = 'done'`;
    await topics.runDue();
    expect(await sql`SELECT 1 FROM harness.content_write_requests`).toHaveLength(1);
  });

  it('one that Kick Off asks already is left out, and it says so', async () => {
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
    const { id } = (await category('orvel-cups'))!;
    await live(id, 1);
    await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'stat-x', 'easy', 'stat-x', ${sql.json({ id: 'stat-x', category: { id: NEW }, ...number(2, 'orvel-cups') } as never)}, ARRAY['stat'])`;
    await topics.runDue();
    expect(await sql`SELECT place, left_out FROM harness.local_topic_numbers WHERE left_out IS NOT NULL`).toEqual([{ place: 3, left_out: 'Kick Off asks this already' }]);
  });

  it('opens by itself when it is whole, for its country alone, and leaves the line’s list', async () => {
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups', { numbers: Array.from({ length: 13 }, (_, n) => number(n, 'orvel-cups')) }))); await yes();
    const { id } = (await category('orvel-cups'))!;
    const numbers = (n: number, from = 0) => Promise.all(Array.from({ length: n }, (_, i) => sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`s-${from + i}`}, 'easy', ${`s-${from + i}`}, ${sql.json({ id: `s-${from + i}`, category: { id }, ...number(40 + from + i, 'orvel-cups') } as never)}, ARRAY['stat'])`));
    await live(id, 29); await numbers(11);
    await topics.runDue();
    // Nine more are with the checkers: it waits for them, up to twenty.
    expect([(await category('orvel-cups'))!.is_active, (await desk.read(TATO)).topics[0]!.needs.numbers]).toEqual([false, 20]);
    // All refused, and four are left: fifteen is all it can get.
    await sql`UPDATE harness.content_write_items SET status = 'turned_down'`; await sql`UPDATE harness.content_write_requests SET status = 'done'`;
    expect((await desk.read(TATO)).topics[0]!.needs.numbers).toBe(15);
    await numbers(1, 11);
    await sql`UPDATE harness.local_topic_numbers SET request_id = gen_random_uuid() WHERE request_id IS NULL`;
    // Numbers enough, and one question with four options too few.
    await topics.runDue();
    expect((await category('orvel-cups'))!.is_active).toBe(false);
    await live(id, 1, 29);
    await Promise.all([topics.runDue(), topics.runDue()]);
    expect((await category('orvel-cups'))!).toMatchObject({ is_active: true, market_only: true });
    expect(await next()).toEqual(['somebody-elses']);
    expect((await desk.read(TATO)).topics).toMatchObject([{ state: 'open', questions: 30, numbers: 12, canStop: false }]);
    const now = await catalog.get();
    expect([now.categories.map((c) => c.id), now.own!.map((c) => [c.id, c.market])]).toEqual([[], [[id, 'ge']]]);
    expect(await sql`SELECT 1 FROM harness.events WHERE type = 'local_topics' AND message LIKE '%is open%'`).toHaveLength(1);
  });

  const full = async (id: string) => {
    await live(id, 30); await sql`UPDATE harness.local_topic_numbers SET request_id = gen_random_uuid()`;
    for (let i = 0; i < 12; i += 1) await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`s-${i}`}, 'easy', ${`s-${i}`}, ${sql.json({ id: `s-${i}`, category: { id }, ...number(40 + i, 'orvel-cups') } as never)}, ARRAY['stat'])`;
  };
  const drawn = async (market: string | null) => (await (await import('../../src/modules/room/room.repo.js')).roomRepo.pickPool('zone_match', [randomUUID()], { easy: 50 }, 'mcq', null, null, 'pool', false, market)).length;

  it('the database keeps its category the country’s own, in every state, whoever writes; HQ and the CMS say it in clear words', async () => {
    const { categoriesService } = await import('../../src/modules/categories/index.js');
    const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');
    const { countryTopicHolds } = await import('../../src/modules/categories/country-topic.js');
    const states: string[] = [];
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups')));
    const { id } = (await category('orvel-cups'))!;
    // Nobody said yes yet: a category like any other.
    await categoriesService.update(id, { name: L('Cups'), market: 'tr' } as never); await categoriesService.update(id, { name: L('Cups'), market: null } as never);
    const holds = async (state: string, mayBeOn: boolean) => {
      states.push(state);
      expect((await sql<Array<{ state: string }>>`SELECT state FROM harness.local_topics WHERE slug = 'orvel-cups'`)[0]!.state).toBe(state);
      const name = L('Cups');
      for (const change of [{ market: null, marketOnly: false }, { market: 'tr' }, { marketOnly: false }, { slug: 'orvel-other' }]) await expect(categoriesService.update(id, { name, ...change } as never), `${state} ${JSON.stringify(change)}`).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Kick Off topic for one country\. Who sees it cannot be changed/) });
      for (const change of [{ market: 'all' }, { market: 'tr' }, { only: false }]) await expect(countryTopicHolds(() => harnessRepo.setCategoryMarket(id, change)), `${state} ${JSON.stringify(change)}`).rejects.toThrow(/Who sees it cannot be changed/);
      await expect(categoriesService.delete(id, { cascade: true })).rejects.toThrow(/cannot be deleted/);
      for (const q of [sql`UPDATE categories SET market_only = false WHERE id = ${id}`, sql`UPDATE categories SET market = 'tr' WHERE id = ${id}`, sql`UPDATE categories SET campaign_only = true WHERE id = ${id}`, sql`DELETE FROM categories WHERE id = ${id}`, sql`DELETE FROM harness.local_topics`, sql`UPDATE harness.local_topics SET state = 'ready'`, sql`UPDATE harness.local_topics SET country = 'tr'`]) await expect(q).rejects.toMatchObject({ constraint_name: 'country_topic' });
      // What says nothing about who sees it stays free.
      await categoriesService.update(id, { name: L(`Cups ${state}`), description: L('x') } as never);
      if (!mayBeOn) await expect(categoriesService.update(id, { name, isActive: true } as never)).rejects.toThrow(/cannot be switched on by hand/);
      else for (const isActive of [false, true]) { await categoriesService.update(id, { name, isActive } as never); catalog.forget(); expect([(await catalog.get()).own!.length, await drawn('ge')]).toEqual(isActive ? [1, 30] : [0, 0]); }
      expect([await drawn('tr'), await drawn(null)]).toEqual([0, 0]);
    };
    await yes();
    await live(id, 1); await holds('filling', false);
    await sql`DELETE FROM room_pool WHERE game = 'zone_match'`; await full(id); await topics.runDue();
    await holds('open', true);
    expect(states).toEqual(['filling', 'open']);
    // Closest Wins reads no category of one market.
    await set('closest_wins.kick_off', true);
    await (await import('../../src/modules/harness/harness.closest-wins.js')).closestWins.sync();
    expect(await sql`SELECT 1 FROM room_pool WHERE game = 'aproximado' AND payload::text LIKE '%orvel-cups%'`).toHaveLength(0);
  });

  it('stopped, it is held the same; a yes and a change of the same moment: one of them gives way', async () => {
    const { categoriesService } = await import('../../src/modules/categories/index.js');
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await topics.runDue();
    const { id } = (await category('orvel-cups'))!;
    const [i] = await ideas();
    const own = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    try {
      let taken: Promise<unknown>;
      await own.begin(async (tx) => {
        await tx`UPDATE categories SET market = 'tr' WHERE id = ${id}`;
        taken = desk.confirmIdea(i!.id, {}, TATO).catch((e: unknown) => e);
        await expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0]!.n).toBeGreaterThan(0);
      });
      expect(await taken!).toMatchObject({ message: expect.stringMatching(/changed meanwhile/) });
      await sql`UPDATE categories SET market = NULL WHERE id = ${id}`;
      // The other way round: the change waits for the yes, and is refused.
      let change: Promise<unknown>;
      await own.begin(async (tx) => {
        await tx`UPDATE categories SET market = 'ge', market_only = true WHERE id = ${id}`;
        await tx`UPDATE harness.local_topics SET state = 'filling', category_id = ${id}, idea_id = ${i!.id}, editor_id = ${TATO.id}, editor_name = 'x', started_at = now()`;
        change = sql`UPDATE categories SET market = 'tr' WHERE id = ${id}`.then(() => 'done', (e: unknown) => e);
        await expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0]!.n).toBeGreaterThan(0);
      });
      expect(await change!).toMatchObject({ constraint_name: 'country_topic' });
    } finally { await own.end(); }
    await desk.stopTopic((await desk.read(TATO)).topics[0]!.id, TATO);
    for (const over of [{ market: 'tr' }, { isActive: true }]) await expect(categoriesService.update(id, { name: L('Cups'), ...over } as never)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a yes and a hidden question on its way into the category: whoever comes second sees the first', async () => {
    await oldOne('orvel-cups'); await oldOne('orvel-free'); await load(file(topic('orvel-cups'))); await topics.runDue();
    const { id } = (await category('orvel-cups'))!; const free = (await category('orvel-free'))!.id; const [i] = await ideas();
    const [q] = await sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt, visibility, ranked_eligible) VALUES (${free}, 'mcq_single', 'easy', 'published', '{"en": "x"}', 'local', false) RETURNING id`;
    const own = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    const waits = () => expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0]!.n).toBeGreaterThan(0);
    try {
      // The move first: the yes waits for it, and finds the question.
      let taken: Promise<unknown>;
      await own.begin(async (tx) => {
        await tx`UPDATE questions SET category_id = ${id} WHERE id = ${q!.id}`;
        taken = desk.confirmIdea(i!.id, {}, TATO).catch((e: unknown) => e);
        await waits();
      });
      expect(await taken!).toMatchObject({ message: expect.stringMatching(/changed meanwhile/) });
      await sql`UPDATE questions SET category_id = ${free} WHERE id = ${q!.id}`;
      // The yes first, held up at its last steps: the move waits, and is refused.
      let move: Promise<unknown>; let said: Promise<unknown>;
      await own.begin(async (tx) => {
        await tx`SELECT 1 FROM harness.policies WHERE key = 'classic.kick_off.next' FOR UPDATE`;
        said = desk.confirmIdea(i!.id, {}, TATO).then(() => 'yes', (e: unknown) => e);
        await waits();
        move = sql`UPDATE questions SET category_id = ${id} WHERE id = ${q!.id}`.then(() => 'moved', (e: unknown) => e);
        await expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0]!.n).toBeGreaterThan(1);
      });
      expect(await said!).toBe('yes');
      expect(await move!).toMatchObject({ constraint_name: 'country_topic', message: expect.stringMatching(/cannot be moved/) });
      expect(await sql`SELECT category_id FROM questions WHERE id = ${q!.id}`).toEqual([{ category_id: free }]);
    } finally { await own.end(); }
  });

  it('a category on the list of topics is not deleted with its questions; off the list it is', async () => {
    const { categoriesService } = await import('../../src/modules/categories/index.js');
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups')));
    const { id } = (await category('orvel-cups'))!;
    await sql`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${id}, 'mcq_single', 'easy', 'published', '{"en": "x"}')`;
    await expect(categoriesService.delete(id, { cascade: true })).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Take it off that list/) });
    expect(await sql`SELECT status FROM questions WHERE category_id = ${id}`).toEqual([{ status: 'published' }]);
    await sql.begin((tx) => removeTopic(tx as never, 'orvel-cups'));
    await categoriesService.delete(id, { cascade: true });
    expect([await category('orvel-cups'), (await sql`SELECT 1 FROM questions WHERE category_id = ${id}`).length]).toEqual([undefined, 0]);
  });

  it('an order of HQ waits for a stop and is refused; one that was first is taken back by it; ids that are no UUID work as before', async () => {
    const { harnessRepo, placeBrief } = await import('../../src/modules/harness/harness.repo.js');
    const { rankedRunway } = await import('../../src/modules/harness/harness.ranked-runway.js');
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
    const { id } = (await category('orvel-cups'))!; const [t] = (await desk.read(TATO)).topics;
    const order = { categoryId: id, difficulty: 'easy', count: 10, topic: 'Cups of Orvel', deadline: null, by: 'x' };
    const own = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    const waits = () => expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)[0]!.n).toBeGreaterThan(0);
    try {
      let stop: Promise<unknown>;
      await own.begin(async (tx) => { await placeBrief(tx as never, order); stop = desk.stopTopic(t!.id, TATO); await waits(); });
      await stop!;
      expect(await sql`SELECT status FROM harness.briefs`).toEqual([{ status: 'cancelled' }]);
      await sql`UPDATE harness.local_topics SET state = 'filling'`;
      let late: Promise<unknown>;
      await own.begin(async (tx) => { await tx`UPDATE harness.local_topics SET state = 'stopped'`; late = harnessRepo.createRequest(order).catch((e: unknown) => e); await waits(); });
      expect(await late!).toMatchObject({ statusCode: 409, message: expect.stringMatching(/Nothing more is written/) });
    } finally { await own.end(); }
    await expect(harnessRepo.createEvent({ title: 'Cups day', happensOn: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10), notes: '', categoryIds: [id], perCategory: 10, difficulty: 'mixed', by: 'x' })).rejects.toThrow(/Nothing more is written/);
    expect(await sql`SELECT 1 FROM harness.briefs WHERE status = 'open'`).toHaveLength(0);
    await live('orvel-finals', 1);
    expect(await rankedRunway.ask({ categoryId: 'orvel-finals', kind: 'mcq', wanted: 10 } as never, 'x')).toMatchObject({ status: 'waiting' });
  });

  it('Kick Off deals as today without the table of the topics', async () => {
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
    await full((await category('orvel-cups'))!.id); await topics.runDue();
    const all = randomUUID();
    await sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${all}, 'orvel-everybody', '{"en": "x"}', true)`; await live(all, 12);
    const { roomRepo } = await import('../../src/modules/room/room.repo.js');
    const deal = async () => { catalog.forget(); const c = await catalog.get(); return [c.own!.map((x) => x.market), c.filling!.map((x) => x.id), await drawn('ge'), await drawn('tr'), await drawn(null), (await roomRepo.pickPool('zone_match', [], { easy: 50 }, 'stat', null, null, 'pool', false, 'ge')).length]; };
    const before = await deal();
    expect(before).toEqual([['ge'], [all], 42, 12, 12, 12]);
    await sql`ALTER TABLE harness.local_topics RENAME TO local_topics_gone`;
    try { expect(await deal()).toEqual(before); } finally { await sql`ALTER TABLE harness.local_topics_gone RENAME TO local_topics`; }
  });

  it('the place of a country’s solo games never becomes a topic, neither by the file nor by a yes', async () => {
    expect(() => file(topic('local-football-ge'))).toThrow();
    await expect(sql`INSERT INTO harness.local_topics (country, slug, names, why) VALUES ('ge', 'local-football-ge', '{"en": "x"}', '{"en": "x", "ka": "x"}')`).rejects.toThrow(/slug/);
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await topics.runDue();
    const { id } = (await category('orvel-cups'))!; const [i] = await ideas();
    // Hidden questions of a solo game stand in it since the idea came.
    await sql`INSERT INTO questions (category_id, type, difficulty, status, prompt, visibility, ranked_eligible) VALUES (${id}, 'mcq_single', 'easy', 'published', '{"en": "x"}', 'local', false)`;
    await expect(desk.confirmIdea(i!.id, {}, TATO)).rejects.toThrow(/changed meanwhile/);
    await sql`DELETE FROM harness.local_desk_ideas`; await topics.runDue();
    expect(await ideas()).toEqual([]);
    // A public one that Money Drop shows too is no reason.
    await sql`UPDATE questions SET visibility = 'public'`;
    await sql`INSERT INTO daily_home_items (challenge_type, market, question_id, why) SELECT 'moneyDrop', 'ge', id, 'x' FROM questions`;
    await topics.runDue();
    expect(await ideas()).toHaveLength(1);
    await sql`DELETE FROM daily_home_items`;
  });

  it('an address of a picture is as long in the file as on the page, and taking a topic out waits for a yes instead of crossing it', async () => {
    const long = (n: number) => `https://pictures.example/${'x'.repeat(n - 25)}`;
    expect(() => file(topic('orvel-cups', { imageUrl: long(501) }))).toThrow();
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups', { imageUrl: long(500), names: L('x'.repeat(100)) }))); await topics.runDue();
    const [i] = await ideas();
    expect(i).toBeTruthy();
    const [took, out] = await Promise.allSettled([desk.confirmIdea(i!.id, {}, TATO), sql.begin((tx) => removeTopic(tx as never, 'orvel-cups'))]);
    expect([took.status, out.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
    expect(JSON.stringify([took, out])).not.toMatch(/deadlock/);
  });

  it('with too few numbers left it is "not enough": it says so and makes room; what nobody checked in time goes again', async () => {
    await oldOne('orvel-cups'); await oldOne('orvel-next');
    await load(file(topic('orvel-cups', { numbers: Array.from({ length: 12 }, (_, n) => number(n, 'orvel-cups')) }))); await yes();
    await live((await category('orvel-cups'))!.id, 30);
    await topics.runDue();
    // Seven days without a check: given up, unseen.
    await sql`UPDATE harness.content_write_items SET status = 'turned_down', note = 'Not checked in time'`; await sql`UPDATE harness.content_write_requests SET status = 'failed'`;
    await topics.runDue();
    expect(await sql`SELECT status, written FROM harness.content_write_requests ORDER BY requested_at`).toEqual([{ status: 'failed', written: 12 }, { status: 'checking', written: 12 }]);
    expect((await desk.read(TATO)).topics).toMatchObject([{ state: 'filling' }]);
    // One refused by the checkers: eleven is all it can have.
    await sql`UPDATE harness.content_write_items SET status = 'turned_down', note = 'Both gave another answer' WHERE item_id = (SELECT min(item_id) FROM harness.content_write_items WHERE status = 'waiting')`;
    await topics.runDue();
    expect((await desk.read(TATO)).topics).toMatchObject([{ state: 'short', canStop: false }]);
    expect([await next(), (await category('orvel-cups'))!.is_active]).toEqual([['somebody-elses'], false]);
    await load(file(topic('orvel-next'))); await yes('orvel-next');
    expect((await desk.read(TATO)).topics[0]).toMatchObject({ state: 'filling', title: { en: 'Topic orvel-next' } });
  });

  describe('what the line writes for a topic', () => {
    const brief = async (id: string) => (await sql<Array<{ id: string; category_id: string; difficulty: string }>>`
      INSERT INTO harness.briefs (mode, contract_version, category_id, difficulty, count, reason, source, topic, requested_by) VALUES ('classic', 1, ${id}, 'easy', 3, 'short', 'health', 'Cups', 'health') RETURNING id, category_id, difficulty`)[0]!;
    const inBank = async (id: string) => (await sql`SELECT status, visibility, ranked_eligible FROM questions WHERE id = ${id}`)[0];
    const asked = async () => (await sql<Array<{ bank: string | null }>>`SELECT a->'candidate'->>'bankId' AS bank FROM harness.content_rounds r, jsonb_array_elements(r.asked) a`).flatMap((r) => (r.bank ? [r.bank] : []));
    /** In letters of every language, as the daily check wants it. */
    const asked4 = (mark: string) => ({ prompt: L(`${mark}?`), payload: { type: 'mcq_single', options: ['Tarnwick', 'Orvel', 'Mirek', 'Varga'].map((name, i) => ({ id: String(i), text: L(name), is_correct: i === 1 })) } });
    const words = async (id: string, mark: string) => {
      const q = asked4(mark);
      await sql`UPDATE harness.items SET payload = ${sql.json({ prompt: q.prompt, options: q.payload.options } as never)} WHERE id = ${id}`;
      await sql`UPDATE questions SET prompt = ${sql.json(q.prompt)} WHERE id = ${id}`; await sql`UPDATE question_payloads SET payload = ${sql.json(q.payload as never)} WHERE question_id = ${id}`;
    };
    let made: ReturnType<typeof ordinaryLine>;
    beforeEach(async () => {
      made = ordinaryLine(sql);
      await sql`UPDATE harness.contracts SET body = body || '{"bar": 1}' WHERE mode = 'classic' AND version = 1`;
      // On, as in production: then no item gets an id of the quarter that belongs to the practice games.
      await set('classic.release_status', 'published'); await set('classic.kick_off.on', true);
    });

    it('goes into the bank hidden, and only the daily check of Kick Off finds it there, only while its topic is filled or open', async () => {
      await oldOne('orvel-cups'); await oldOne('orvel-free');
      const free = (await category('orvel-free'))!.id;
      // One from before, for everybody, and one of a category that is no topic.
      const old = await made.write(await brief((await category('orvel-cups'))!.id)); await made.publish(old, 'old');
      const other = await made.write(await brief(free)); await made.publish(other, 'free');
      await load(file(topic('orvel-cups'))); await yes();
      const { id } = (await category('orvel-cups'))!;
      const b = await brief(id);
      const item = await made.write(b);
      expect(await made.publish(item, 'draft', 'draft')).toBeUndefined();
      expect(await made.publish(item, 'hidden')).toBe('live');
      expect([await inBank(old.id), await inBank(other.id), await inBank(item.id)]).toEqual([{ status: 'published', visibility: 'public', ranked_eligible: true }, { status: 'published', visibility: 'public', ranked_eligible: true }, { status: 'published', visibility: 'local', ranked_eligible: false }]);
      // Neither a solo game nor a card for an editor.
      expect([await sql`SELECT 1 FROM daily_home_items WHERE question_id = ${item.id}`, await sql`SELECT 1 FROM harness.local_desk_cards WHERE question_id = ${item.id}`].map((r) => r.length)).toEqual([0, 0]);
      const { freeKicksRepo } = await import('../../src/modules/free-kicks/free-kicks.repo.js');
      const { triviaMinesRepo } = await import('../../src/modules/trivia-mines/trivia-mines.repo.js');
      const dealt = [...(await sql.begin((tx) => freeKicksRepo.pickQuestionCandidates(tx, []))), ...(await triviaMinesRepo.pickQuestionCandidates([]))].map((q) => q.id);
      expect(new Set(dealt)).toEqual(new Set([old.id, other.id]));
      await words(old.id, 'Which club lost the very first crater derby'); await words(item.id, 'Whose hidden goalkeeper never conceded on Mars'); await words(other.id, 'Where did the comet cup end');
      const [health] = await sql`SELECT pool::int AS pool FROM harness.kick_off_health(120, 60, ARRAY['orvel-cups'])`;
      expect(health).toEqual({ pool: 2 });
      await care.runDue();
      expect((await asked()).sort()).toEqual([old.id, item.id].sort());
      // Both checkers agree: it is in Kick Off, and still hidden in the bank.
      await round(); await care.runDue();
      const [inPool] = await sql`SELECT enabled FROM room_pool WHERE payload->'category'->>'id' = ${id} AND payload->'prompt'->>'en' LIKE '%hidden%'`;
      expect([inPool, (await inBank(item.id))!.visibility]).toEqual([{ enabled: true }, 'local']);
    });

    it('after a stop nothing waits or is begun, what was being written stays hidden and is never asked', async () => {
      await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
      const { id } = (await category('orvel-cups'))!;
      await live(id, 1); await live(randomUUID(), 14);
      const [waits, writes, done] = [await brief(id), await brief(id), await brief(id)];
      await sql`UPDATE harness.briefs SET status = 'done' WHERE id = ${done.id}`;
      await sql`INSERT INTO harness.jobs (kind, agent_slug, brief_id) VALUES ('plan', 'content-planner', ${waits.id})`;
      await sql`INSERT INTO harness.jobs (kind, agent_slug, brief_id, status, lease_owner, lease_token, lease_until) VALUES ('make', 'question-maker', ${writes.id}, 'running', 'w', gen_random_uuid(), now() + interval '5 min')`;
      const [checked, checking] = [await made.write(done, 'draft'), await made.write(done, 'draft')];
      await sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version) VALUES ('fact_check', 'fact-checker', ${checked.id}, ${checked.version})`;
      await sql`INSERT INTO harness.jobs (kind, agent_slug, item_id, item_version, status, lease_owner, lease_token, lease_until) VALUES ('fact_check', 'fact-checker', ${checking.id}, ${checking.version}, 'running', 'w', gen_random_uuid(), now() + interval '5 min')`;
      await topics.runDue();
      expect(await sql`SELECT status FROM harness.content_write_requests`).toEqual([{ status: 'checking' }]);
      const [t] = (await desk.read(TATO)).topics;
      // Also when orders are off meanwhile.
      await set('local_desk.orders_on', 'off');
      expect((await desk.read(TATO)).topics).toMatchObject([{ id: t!.id, canStop: true }]);
      expect((await desk.read(OTHER)).topics).toEqual([]);
      await desk.stopTopic(t!.id, TATO);
      const now = async () => [(await sql`SELECT kind, status FROM harness.jobs WHERE kind <> 'content_check' ORDER BY kind, status`).map((j) => `${j.kind} ${j.status}`), (await sql`SELECT status FROM harness.briefs WHERE id IN (${waits.id}, ${writes.id}) ORDER BY id = ${writes.id}`).map((b) => b.status), (await sql`SELECT stage FROM harness.items WHERE id IN (${checked.id}, ${checking.id}) ORDER BY id = ${checking.id}`).map((i) => i.stage)];
      expect(await now()).toEqual([['fact_check cancelled', 'fact_check running', 'make running', 'plan cancelled'], ['cancelled', 'open'], ['rejected', 'draft']]);
      expect((await sql`SELECT status FROM harness.content_write_requests`)[0]).toEqual({ status: 'cancelled' });
      // Those two finish; the next step takes what they left, with the topics switched off too.
      await sql`UPDATE harness.jobs SET status = 'done', lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE status = 'running'`;
      await set('local_desk.ideas.topics', false);
      await topics.runDue();
      expect((await now()).slice(1)).toEqual([['cancelled', 'cancelled'], ['rejected', 'rejected']]);
      // One that was on its last step all the same.
      const last = await made.write(done);
      expect(await made.publish(last, 'late')).toBe('live'); await words(last.id, 'Who scored the latest goal under the green dome');
      expect(await inBank(last.id)).toMatchObject({ visibility: 'local', ranked_eligible: false });
      await sql`DELETE FROM harness.content_rounds`; await care.runDue();
      expect(await asked()).toEqual([]);
      expect(await sql`SELECT 1 FROM harness.content_rounds`).toHaveLength(1);
      // Nor does one that is live already take a place of the rechecks.
      expect(await sql`SELECT 1 FROM harness.content_rounds r, jsonb_array_elements(r.asked) a WHERE a->>'id' LIKE ${`mcq-${id}%`}`).toHaveLength(0);
      const { rankedRunway } = await import('../../src/modules/harness/harness.ranked-runway.js');
      for (const kind of ['mcq', 'stat'] as const) await expect(rankedRunway.ask({ categoryId: id, kind, wanted: 10 } as never, 'x')).rejects.toThrow(/stopped\. Nothing more is written/);
      // One that came in beside the stop.
      await sql`INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by) VALUES ('zone_match', ${id}, 'mcq', 5, 'x')`;
      await topics.runDue();
      expect((await sql`SELECT DISTINCT status FROM harness.content_write_requests`).map((r) => r.status)).toEqual(['cancelled']);
      // Nor the one place for copies that read differently, though it waits longer there.
      const { contentHash } = await import('../../src/modules/room/content-checks.js');
      const inPool = await sql<Array<{ item_id: string; payload: never }>>`SELECT item_id, payload FROM room_pool WHERE game = 'zone_match' AND enabled ORDER BY payload->'category'->>'id' = ${id} DESC, item_id LIMIT 2`;
      for (const [n, p] of inPool.entries()) await sql`INSERT INTO harness.kick_off_copies (item_id, of_bank, found, languages, content_hash, found_at) VALUES (${p.item_id}, true, 'wording', '{en}', ${contentHash(p.payload)}, now() - ${`${2 - n} hours`}::interval)`;
      await set('copies.mode', 'on'); await set('copies.checks_per_day', 1);
      await sql`DELETE FROM harness.content_rounds`; await care.runDue();
      expect(inPool[0]!.item_id).toContain(id);
      expect((await sql`SELECT a->>'id' AS id FROM harness.content_rounds r, jsonb_array_elements(r.asked) a WHERE a->'listed' = 'true'`).map((r) => r.id)).toEqual([inPool[1]!.item_id]);
      await set('copies.mode', 'off'); await sql`DELETE FROM harness.kick_off_copies`;
      // It would be asked, were its topic still filled.
      await sql`UPDATE harness.local_topics SET state = 'filling'`; await sql`DELETE FROM harness.content_rounds`; await care.runDue();
      expect(await asked()).toEqual([last.id]);
    });

    it('a complaint about a question of an open topic is looked into, and a hidden question stays in its topic', async () => {
      const { handToChecker } = await import('../../src/modules/harness/harness.player-reports.js');
      const { questionsService } = await import('../../src/modules/questions/questions.service.js');
      await oldOne('orvel-cups'); await oldOne('orvel-free'); await load(file(topic('orvel-cups'))); await yes();
      const { id } = (await category('orvel-cups'))!; const free = (await category('orvel-free'))!.id;
      const item = await made.write(await brief(id)); await made.publish(item, 'x'); await words(item.id, 'Whose hidden goalkeeper never conceded on Mars');
      await set('content_check.bank.on', true);
      const report = { game: 'zone-match', shelf: 'kickoff', item_id: 'zq-x', state: 'waiting', kinds: ['question_wrong'], players: 1, tries: 0, asked_at: null };
      const complain = async () => {
        await sql`DELETE FROM harness.report_items`; await sql`DELETE FROM harness.question_watch`;
        await sql`INSERT INTO harness.report_items (game, shelf, item_id, state, kinds, players, first_at, last_at) VALUES ('zone-match', 'kickoff', 'zq-x', 'waiting', ARRAY['question_wrong'], 1, now(), now())`;
        await sql.begin((tx) => handToChecker(tx as never, [report] as never, new Map([['zone-match|kickoff|zq-x', item.id]]), new Date(Date.now() - 3_600_000)));
        return (await sql<Array<{ state: string; said: string }>>`SELECT state, said FROM harness.report_items`)[0]!;
      };
      expect(await complain()).toMatchObject({ state: 'gone' });
      // Open: its copy in Kick Off reads like the question, so the checker gets it.
      await full(id); await topics.runDue();
      const q = asked4('Whose hidden goalkeeper never conceded on Mars');
      await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'zq-x', 'easy', 'zq-x', ${sql.json({ id: 'zq-x', category: { id }, prompt: q.prompt, options: q.payload.options.map((o) => o.text), correctIndex: 1 } as never)}, ARRAY['mcq'])`;
      const open = await complain();
      expect(open.said ?? '').not.toMatch(/no longer in the game/);
      expect(open.state).toBe('asked');
      await sql`UPDATE categories SET is_active = false WHERE id = ${id}`;
      expect(await complain()).toMatchObject({ state: 'gone' });
      // Out of its topic, and a hidden one of elsewhere into it: neither.
      await expect(questionsService.update(item.id, { categoryId: free, prompt: q.prompt } as never)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/only for the players of one country/) });
      const other = await made.write(await brief(free)); await made.publish(other, 'y');
      await sql`UPDATE questions SET visibility = 'local', ranked_eligible = false WHERE id = ${other.id}`;
      await expect(sql`UPDATE questions SET category_id = ${id} WHERE id = ${other.id}`).rejects.toMatchObject({ constraint_name: 'country_topic' });
      await sql`UPDATE questions SET visibility = 'public' WHERE id = ${other.id}`;
      await sql`UPDATE questions SET category_id = ${id} WHERE id = ${other.id}`;
    });

    it('the switch counts at the moment of the step: off while it waited, nothing opens and no yes is taken', async () => {
      await oldOne('orvel-cups'); await load(file(topic('orvel-cups', { numbers: Array.from({ length: 12 }, (_, n) => number(n, 'orvel-cups')) })));
      await topics.runDue(); const [i] = await ideas();
      const own = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
      const whileHeld = async (work: () => Promise<unknown>) => {
        let going: Promise<unknown>;
        await own.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('local-topics'))`;
          going = work().catch((e: unknown) => e);
          await expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)[0]!.n).toBeGreaterThan(0);
          await tx`UPDATE harness.policies SET value = 'false' WHERE key = 'local_desk.ideas.topics'`;
        });
        return going!;
      };
      try {
        expect(await whileHeld(() => desk.confirmIdea(i!.id, {}, TATO))).toMatchObject({ message: expect.stringMatching(/switched off/) });
        await set('local_desk.ideas.topics', true); await desk.confirmIdea(i!.id, {}, TATO);
        const { id } = (await category('orvel-cups'))!;
        await live(id, 30); await sql`UPDATE harness.local_topic_numbers SET request_id = gen_random_uuid()`;
        for (let n = 0; n < 12; n += 1) await sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${`s-${n}`}, 'easy', ${`s-${n}`}, ${sql.json({ id: `s-${n}`, category: { id }, ...number(40 + n, 'orvel-cups') } as never)}, ARRAY['stat'])`;
        await whileHeld(() => topics.runDue());
        expect((await category('orvel-cups'))!.is_active).toBe(false);
        // One goes off while it waits for the publishers' lock: it counts again and stays closed.
        await set('local_desk.ideas.topics', true);
        let going: Promise<unknown>;
        await own.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`;
          going = topics.runDue();
          await expect.poll(async () => (await sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)[0]!.n).toBeGreaterThan(0);
          await tx`UPDATE room_pool SET enabled = false WHERE item_id = 's-3'`;
        });
        await going!;
        expect((await category('orvel-cups'))!.is_active).toBe(false);
      } finally { await own.end(); }
    });
  });

  it('can be stopped by whoever began it while it is filled: nothing more is made, and it does not open', async () => {
    await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
    const [t] = (await desk.read(TATO)).topics;
    expect([t!.canStop, (await desk.read(OTHER)).topics[0]!.canStop]).toEqual([true, false]);
    await expect(sql.begin((tx) => removeTopic(tx as never, 'orvel-cups'))).rejects.toThrow(/stop it/);
    await expect(desk.stopTopic(t!.id, OTHER)).rejects.toThrow(/your own/);
    await desk.stopTopic(t!.id, TATO); await desk.stopTopic(t!.id, TATO);
    expect(await next()).toEqual(['somebody-elses']);
    const { id } = (await category('orvel-cups'))!;
    await live(id, 30);
    await topics.runDue();
    expect([(await category('orvel-cups'))!.is_active, (await sql`SELECT 1 FROM harness.content_write_requests`).length]).toEqual([false, 0]);
    expect((await desk.read(TATO)).topics).toMatchObject([{ state: 'stopped', canStop: false }]);
    expect(await sql.begin((tx) => removeTopic(tx as never, 'orvel-cups'))).toMatch(/30 number questions/);
  });

  it('back and forth: the undo refuses while one is filled, and leaves the database as it was', async () => {
    const up = await readFile(new URL('../../supabase/migrations/20261231391200_local_topics.sql', import.meta.url), 'utf8');
    const back = await readFile(new URL('../../supabase/rollbacks/20261231391200_local_topics_rollback.sql', import.meta.url), 'utf8');
    const own = postgres(TEST_DB!, { max: 1, onnotice: () => undefined });
    try {
      await oldOne('orvel-cups'); await load(file(topic('orvel-cups'))); await yes();
      await expect(own.unsafe(back)).rejects.toThrow(/said yes/);
      await own.unsafe('ROLLBACK');
      // A stopped one may hold hidden questions as well.
      await desk.stopTopic((await desk.read(TATO)).topics[0]!.id, TATO);
      await expect(own.unsafe(back)).rejects.toThrow(/said yes/);
      await own.unsafe('ROLLBACK');
      await sql`TRUNCATE harness.local_topics CASCADE`; await load(file(topic('orvel-cups')));
      await own.unsafe(back);
      expect(await own`SELECT to_regclass('harness.local_topics') AS t, to_regproc('harness.local_topics_on') AS f, (SELECT count(*)::int FROM harness.policies WHERE key LIKE 'local_topics.%' OR key = 'local_desk.ideas.topics') AS n, (SELECT count(*)::int FROM harness.local_desk_ideas WHERE kind = 'topic') AS i`).toEqual([{ t: null, f: null, n: 0, i: 0 }]);
      // The new server's loop, should it still run: nothing.
      await topics.runDue();
      await own.unsafe(`BEGIN; ${up} COMMIT;`);
      expect((await desk.read(TATO)).topics).toEqual([]);
    } finally { await own.end(); }
  });
});
