import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The Doubt Checker on real Postgres: a doubt is asked, answered through the database function the worker calls, settled,
 * and carried out where the item is played. Invented people and clubs only.
 *   DOUBTS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_doubts   (a database with every migration)
 */
const h = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres>, remake: { planDays: vi.fn(), judgeDays: vi.fn(), loadDays: vi.fn(), undoPlan: vi.fn() } }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return h.sql; } }));
// How a day is made again has tests of its own (tests/hq/harness.days.remake*).
vi.mock('../../src/modules/harness/harness.days.remake.js', async (real) => ({ ...(await real<object>()), ...h.remake }));
const url = process.env.DOUBTS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
h.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 5, onnotice: () => undefined });
const { doubtChecker, FIXED_PER_DAY } = await import('../../src/modules/harness/harness.doubts.js');
const { qualityReader } = await import('../../src/modules/harness/harness.quality.js');
const { outputsOf, NOTHING } = await import('../../src/modules/harness/harness.agent-outputs.js');

type J = Record<string, any>;
const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
const CAT = '7d7d7d7d-7777-4777-8777-7777777d7d7d';
const NOW = new Date();
const inDays = (n: number) => new Date(NOW.getTime() + 4 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);
const FINE = { verdict: 'fine', fault: 'none', why: 'He was mayor.', right: '', out: [], add: [], links: [{ url: 'https://mossford.example/mayors', says: 'the list' }] };
const WRONG = { ...FINE, verdict: 'wrong', fault: 'answer', why: 'He was the clerk.', right: 'Only the others', out: ['Pim Dovarel'] };
const UNSURE = { ...FINE, verdict: 'unsure', links: [] };

describe.skipIf(!url)('the Doubt Checker on real Postgres', () => {
  const s = () => h.sql;
  const set = (key: string, value: unknown) => s()`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${s().json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const checks = () => s()<J[]>`SELECT * FROM harness.doubt_checks ORDER BY created_at, id`;
  const only = async () => (await checks())[0]!;
  const jobs = (status = 'queued') => s()<J[]>`SELECT * FROM harness.jobs WHERE kind = 'doubt_check' AND status = ${status} ORDER BY agent_slug`;
  const run = (now = new Date()) => doubtChecker.runDue(now);
  const live = async (id: string) => (await s()<J[]>`SELECT status FROM questions WHERE id = ${id}`)[0]!.status;
  const doubtOf = async (item: string) => (await s()<J[]>`SELECT doubt FROM harness.quality_readings WHERE item_id = ${item}`)[0]?.doubt;

  /** As the worker does it. */
  async function answer(job: J, said: J, { model = job.agent_slug.endsWith('codex') ? 'gpt-6.3-astra' : 'claude-opus-5-6', lease = '5 min' } = {}): Promise<boolean> {
    const [j] = await s()<J[]>`UPDATE harness.jobs SET status = 'running', lease_owner = 't', lease_token = gen_random_uuid(), lease_until = clock_timestamp() + ${lease}::interval, started_at = clock_timestamp() WHERE id = ${job.id} RETURNING *`;
    const [r] = await s()<J[]>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, started_at) VALUES (${j!.id}, ${j!.agent_slug}, 'test', ${model}, 'v1', 't', 'succeeded', clock_timestamp()) RETURNING id`;
    const [{ ok }] = await s()<[{ ok: boolean }]>`SELECT harness.doubt_check_done(${j!.id}, ${j!.lease_token}, ${r!.id}, ${s().json(said as never)}) AS ok`;
    return ok;
  }
  const finish = (job: J, status = 'done') => s()`UPDATE harness.jobs SET status = ${status}, result = '{"saved": true}', lease_owner = NULL, lease_token = NULL, lease_until = NULL, finished_at = now() WHERE id = ${job.id}`;
  /** Those who are asked now answer. */
  async function reply(codex: J, claude: J, models: { codex?: string; claude?: string } = {}): Promise<void> {
    for (const job of await jobs()) {
      const who = job.agent_slug.endsWith('codex') ? 'codex' : 'claude';
      expect(await answer(job, who === 'codex' ? codex : claude, models[who] ? { model: models[who]! } : {})).toBe(true);
      await finish(job);
    }
  }
  /** Both answer the round that waits: in the first one the second is asked when the first has answered. */
  async function both(...said: Parameters<typeof reply>): Promise<void> {
    await reply(...said);
    await run();
    if ((await only()).round === 1 || (await checks()).some((c) => c.state === 'checking' && c.round === 1)) await reply(...said);
  }
  async function read(game: string, shelf: string, id: string, over: J = {}): Promise<void> {
    await s()`INSERT INTO harness.quality_readings (game, shelf, item_id, title, lines, tags, verdict, doubt, model) VALUES (${game}, ${shelf}, ${id}, ${over.title ?? 'Name a mayor of Mossford'}, ${s().json((over.lines ?? []) as never)}, ${over.tags ?? []}, 'medium', ${over.doubt ?? 'Pim Dovarel was never mayor.'}, 'm')
      ON CONFLICT (game, shelf, item_id) DO UPDATE SET title = EXCLUDED.title, lines = EXCLUDED.lines, doubt = EXCLUDED.doubt, read_at = clock_timestamp()`;
  }
  async function list(n = 1): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const [q] = await s()<J[]>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${CAT}, 'countdown_list', 'easy', 'published', ${s().json(L(`Name a mayor of Mossford ${i}`) as never)}) RETURNING id`;
      await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q!.id}, ${s().json({ type: 'countdown_list', prompt: L('Name a mayor of Mossford'), answer_groups: ['Ollo Brindle', 'Pim Dovarel'].map((x, k) => ({ id: `g${k}`, display: L(x), accepted_answers: [x] })) } as never)})`;
      ids.push(q!.id);
    }
    return ids;
  }
  const clear = async () => {
    await s()`DELETE FROM harness.jobs WHERE kind = 'doubt_check'`;
    await s()`DELETE FROM harness.doubt_checks`;
    await s()`DELETE FROM harness.quality_readings`;
    await s()`DELETE FROM harness.question_watch WHERE question_id IN (SELECT id FROM questions WHERE category_id = ${CAT})`;
    await s()`DELETE FROM harness.content_marks WHERE member = 'doubt test'`;
    await s()`DELETE FROM questions WHERE category_id = ${CAT}`;
    await s()`DELETE FROM duel_pool WHERE item_id LIKE 'doubt-%'`;
    await s()`DELETE FROM shared_player_days WHERE day > current_date + 100`;
  };
  beforeEach(async () => {
    for (const f of Object.values(h.remake)) f.mockReset();
    await clear();
    await s()`INSERT INTO categories (id, slug, name) VALUES (${CAT}, 'doubt-test', ${s().json(L('Doubt test') as never)}) ON CONFLICT (id) DO NOTHING`;
    await set('doubts.on', true);
    await set('doubts.per_day', 30);
  });
  afterAll(async () => { if (url) { await clear(); await set('doubts.on', false); } await s().end(); });

  it('does nothing while the switch is off, and HQ does not say anybody checks', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await set('doubts.on', false);
    await run();
    expect(await checks()).toHaveLength(0);
    expect((await qualityReader.byGame()).get('daily-challenges')).toMatchObject({ doubts: 1, checking: 0, person: 0 });
    await set('doubts.on', true);
    expect((await qualityReader.byGame()).get('daily-challenges')).toMatchObject({ doubts: 1, checking: 1, person: 0 });
  });

  it('asks one after the other with the whole item, the second about the doubt alone, and closes the doubt when both call it fine, with their reasons kept', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!, { tags: ['Countdown'] });
    await run();
    const [first, ...none] = await jobs();
    expect(none).toEqual([]);
    expect(first).toMatchObject({ agent_slug: 'doubt-checker-claude', priority: 8, input: { round: 1, strict: false, point: false, doubt: 'Pim Dovarel was never mayor.', item: expect.stringContaining('Ollo Brindle') } });
    await run();
    expect(await jobs()).toHaveLength(1);
    await reply(FINE, FINE);
    await run(); await run();
    const [second, ...more] = await jobs();
    expect(more).toEqual([]);
    expect(second).toMatchObject({ agent_slug: 'doubt-checker-codex', input: { round: 1, strict: false, point: true, item: first!.input.item } });
    expect(JSON.stringify(second!.input)).not.toContain('mayors');
    expect(await only()).toMatchObject({ state: 'checking' });
    await reply(FINE, FINE);
    await run();
    expect(await only()).toMatchObject({ state: 'fine', opinions: [expect.objectContaining({ why: 'He was mayor.' }), expect.anything()] });
    expect(await doubtOf(id!)).toBe('');
    expect(await live(id!)).toBe('published');
    expect((await qualityReader.byGame()).get('daily-challenges')).toMatchObject({ read: 1, doubts: 0 });
    const page = await qualityReader.onPage('daily-challenges', 'types', { total: 1, items: [{ id: id!, title: 'Name a mayor of Mossford', lines: [], tags: [], missing: [], madeBy: '', madeAt: null, live: true, sources: [], note: '' }] });
    expect(page.items[0]!.quality!.check).toMatchObject({ state: 'fine', opinions: [{ links: [{ url: 'https://mossford.example/mayors' }] }, {}] });
    // What an agent did, for its page in HQ.
    const [job] = await jobs('done');
    const [c] = await checks();
    expect(outputsOf({ ...(job as any), at: new Date() }, { ...NOTHING, doubts: [c as any] })).toMatchObject([{ verdict: 'Fine', game: 'daily-challenges', item: { id } }]);
  });

  it('does not ask again about the same words, and does when they changed or the doubt is another one', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await run(); await both(FINE, FINE); await run();
    await read('daily-challenges', 'types', id!, { doubt: 'Pim Dovarel never was mayor of it' });
    await run();
    expect(await doubtOf(id!)).toBe('');
    expect(await checks()).toHaveLength(1);
    await read('daily-challenges', 'types', id!, { doubt: 'Mossford has 41 streets, not 14' });
    await run();
    expect(await checks()).toHaveLength(2);
    await both(FINE, FINE); await run();
    await read('daily-challenges', 'types', id!, { title: 'Name a clerk of Mossford' });
    await run();
    expect(await checks()).toHaveLength(3);
  });

  it('takes out what both call wrong, keeps all it takes to undo, and undoes it', async () => {
    const ids = await list(31);
    const id = ids[0]!;
    await s()`INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source, active) SELECT partner_slug, game_id, ${id}, source, true FROM (VALUES ('doubt', 'countdown', 'bank_copy')) v(partner_slug, game_id, source) ON CONFLICT DO NOTHING`.catch(() => undefined);
    await read('daily-challenges', 'types', id);
    await run(); await both(WRONG, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'fixed', busy_until: null, fix: { way: 'question', question: id } });
    expect(await live(id)).toBe('archived');
    expect((await qualityReader.byGame()).get('daily-challenges')).toMatchObject({ doubts: 0 });
    const [row] = (await doubtChecker.status()).done;
    expect(row).toMatchObject({ canUndo: true, canOut: false });
    await doubtChecker.decide(row!.id, { action: 'undo' }, 'Tova');
    expect(await live(id)).toBe('published');
    expect(await only()).toMatchObject({ state: 'fine', decided_by: 'Tova' });
    await expect(doubtChecker.decide(row!.id, { action: 'undo' }, 'Tova')).rejects.toThrow(/undone/);
    const events = await s()<J[]>`SELECT message FROM harness.events WHERE type = 'doubt_check' ORDER BY id DESC LIMIT 2`;
    expect(events).toHaveLength(2);
    for (const e of events) expect(e.message).not.toMatch(/Dovarel|Mossford|clerk/);
  });

  it('gives a question of the bank to the Question Repairer', async () => {
    const [q] = await s()<J[]>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${CAT}, 'mcq_single', 'easy', 'published', ${s().json(L('Who was mayor?') as never)}) RETURNING id`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q!.id}, ${s().json({ type: 'mcq_single', options: ['Ollo', 'Pim', 'Tarin', 'Zed'].map((o, i) => ({ id: `o${i}`, text: L(o), is_correct: i === 1 })) } as never)})`;
    await read('ranked', 'bank', q!.id);
    await run(); await both(WRONG, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'fixed', fix: { way: 'bank' } });
    expect(await live(q!.id)).toBe('archived');
    const [w] = await s()<J[]>`SELECT off_at, off_reason FROM harness.question_watch WHERE question_id = ${q!.id}`;
    expect(w!.off_at).not.toBeNull();
    expect(w!.off_reason).toContain('He was the clerk.');
    await doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova');
    expect(await live(q!.id)).toBe('published');
  });

  it('asks once more, strictly, when they disagree, and then a person, who can say fine or out', async () => {
    const [id] = await list(31);
    await read('daily-challenges', 'types', id!);
    await run(); await reply(FINE, WRONG); await run();
    // The first calls it wrong: the second gets the whole question too.
    expect((await jobs())[0]).toMatchObject({ agent_slug: 'doubt-checker-codex', input: { point: false } });
    await reply(FINE, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'checking', round: 2 });
    expect((await jobs()).map((j) => j.input.strict)).toEqual([true, true]);
    await reply(UNSURE, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'person' });
    expect((await only()).opinions).toHaveLength(4);
    expect((await qualityReader.byGame()).get('daily-challenges')).toMatchObject({ doubts: 1, checking: 0, person: 1 });
    const { person, counts } = await doubtChecker.status();
    expect(counts).toMatchObject({ person: 1, waiting: 0 });
    expect(person[0]).toMatchObject({ canOut: true });
    // The switch is about what happens without a person.
    await set('doubts.on', false);
    expect(await doubtChecker.decide(person[0]!.id, { action: 'out' }, 'Tova')).toMatchObject({ state: 'fixed' });
    expect(await live(id!)).toBe('archived');
    await expect(doubtChecker.decide(person[0]!.id, { action: 'fine' }, 'Tova')).rejects.toThrow(/meanwhile/);
  });

  it('asks both once more at once when the first cannot say', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await run(); await reply(FINE, UNSURE); await run();
    expect((await jobs()).map((j) => [j.agent_slug, j.input.round, j.input.strict])).toEqual([['doubt-checker-claude', 2, true], ['doubt-checker-codex', 2, true]]);
    await reply(FINE, FINE); await run();
    expect(await only()).toMatchObject({ state: 'fine', round: 2 });
  });

  it('takes nothing out on the word of one maker, or of one model twice', async () => {
    const [id] = await list(31);
    await read('daily-challenges', 'types', id!);
    await run(); await both(WRONG, WRONG, { codex: 'claude-sonnet-5-6' }); await run();
    expect(await only()).toMatchObject({ state: 'dropped' });
    expect(await live(id!)).toBe('published');
    await run();
    expect(await checks()).toHaveLength(1);
    // Asked again after a rest; the third time that comes to nothing, a person gets it.
    for (let i = 0; i < 2; i += 1) {
      await s()`UPDATE harness.doubt_checks SET updated_at = now() - interval '21 hours'`;
      await run(); await both(FINE, FINE, { codex: 'claude-opus-5-6' }); await run();
    }
    await s()`UPDATE harness.doubt_checks SET updated_at = now() - interval '21 hours'`;
    await run();
    expect((await checks()).map((c) => c.state)).toEqual(['dropped', 'dropped', 'dropped', 'person']);
  });

  it('counts no word about a text that changed meanwhile, before or after the two agreed', async () => {
    const [id] = await list(31);
    await read('daily-challenges', 'types', id!);
    await run(); await both(WRONG, WRONG);
    await s()`UPDATE questions SET prompt = ${s().json(L('Name a clerk of Mossford') as never)} WHERE id = ${id!}`;
    await run();
    expect(await only()).toMatchObject({ state: 'dropped' });
    await s()`UPDATE harness.doubt_checks SET state = 'wrong'`;
    await run();
    expect(await only()).toMatchObject({ state: 'dropped' });
    expect(await live(id!)).toBe('published');
  });

  it('changes nothing once it is switched off, and takes no answer that comes late', async () => {
    const [id] = await list(31);
    await read('daily-challenges', 'types', id!);
    await run();
    const [one] = await jobs();
    await s()`UPDATE harness.doubt_checks SET opinions = '[]'`;
    await set('doubts.on', false);
    await run();
    expect(await only()).toMatchObject({ state: 'dropped' });
    expect(await jobs('cancelled')).toHaveLength(1);
    expect(await answer(one!, WRONG)).toBe(false);
    // Both had agreed already: it waits for the switch.
    await s()`UPDATE harness.doubt_checks SET state = 'wrong'`;
    await run();
    expect(await live(id!)).toBe('published');
    expect(await only()).toMatchObject({ state: 'wrong', busy_until: null });
    await set('doubts.on', true);
    await run();
    expect(await live(id!)).toBe('archived');
  });

  it('saves one word per agent and round, only under a lease that still runs', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await run();
    const [job] = await jobs();
    expect(await answer(job!, FINE, { lease: '-1 second' })).toBe(false);
    expect(await answer(job!, { ...FINE, verdict: 'maybe' })).toBe(false);
    expect(await answer(job!, FINE)).toBe(true);
    // The job is tried again after its word was saved.
    expect(await answer(job!, WRONG)).toBe(false);
    expect((await only()).opinions).toHaveLength(1);
    await finish(job!);
    await run();
    await finish((await jobs())[0]!, 'failed');
    await run();
    expect(await only()).toMatchObject({ state: 'dropped' });
  });

  it('two servers at once start, settle and carry out everything once', async () => {
    const [id] = await list(31);
    await read('daily-challenges', 'types', id!);
    await Promise.all([run(), run(), run()]);
    expect(await jobs()).toHaveLength(1);
    await reply(WRONG, WRONG);
    await Promise.all([run(), run(), run()]);
    expect(await jobs()).toHaveLength(1);
    await reply(WRONG, WRONG);
    await Promise.all([run(), run(), run()]);
    expect(await only()).toMatchObject({ state: 'fixed' });
    expect(await checks()).toHaveLength(1);
  }, 20_000);

  it('keeps to the limits of a day, and never empties a game', async () => {
    const ids = await list(30);
    for (const id of ids.slice(0, 8)) await read('daily-challenges', 'types', id);
    await set('doubts.per_day', 3);
    await run();
    expect(await jobs()).toHaveLength(3);
    await both(WRONG, WRONG); await run();
    expect((await checks()).map((c) => c.state)).toEqual(['person', 'person', 'person']);
    expect((await only()).note).toMatch(/Only 30/);
    expect(await jobs()).toHaveLength(0);
    // Twenty went today already.
    const [more] = await list(3);
    await s()`DELETE FROM harness.doubt_checks`;
    await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state) SELECT 'x', 'bank', g::text, 't', 'd', now(), 'w', '', 'fixed' FROM generate_series(1, ${FIXED_PER_DAY}::int) g`;
    await set('doubts.per_day', 100);
    await read('daily-challenges', 'types', more!);
    await s()`DELETE FROM harness.quality_readings WHERE item_id <> ${more!}`;
    await run(); await both(WRONG, WRONG); await run();
    expect(await live(more!)).toBe('published');
    expect((await s()<J[]>`SELECT state FROM harness.doubt_checks WHERE item_id = ${more!}`)[0]).toMatchObject({ state: 'wrong' });
  });

  it('listens to the team: what somebody marked as good stays', async () => {
    const [id] = await list(31);
    await s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) SELECT 'daily-challenges', 'types', ${id!}, 'good', 'doubt test', 'm1'`;
    await read('daily-challenges', 'types', id!);
    await run(); await both(WRONG, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('marked it as good') });
    expect(await live(id!)).toBe('published');
  });

  describe('days', () => {
    const wrongDay = async (game: string, day: string) => {
      await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, opinions) VALUES (${game}, 'days', ${`${day}:0`}, 't', 'd', now(), 'w', 'the whole day', 'wrong', ${s().json([{ ...WRONG, round: 1, agent: 'doubt-checker-codex', model: 'gpt' }, { ...WRONG, round: 1, agent: 'doubt-checker-claude', model: 'claude' }] as never)})`;
    };

    it('never touches a day that is played, today or tomorrow, whatever a list says', async () => {
      for (const n of [-1, 0, 1]) await wrongDay('conexiones', inDays(n));
      await run(NOW);
      const states = Object.fromEntries((await checks()).map((c) => [c.item_id.slice(0, 10), c.state]));
      expect(states).toEqual({ [inDays(-1)]: 'late', [inDays(0)]: 'late', [inDays(1)]: 'person' });
      expect(h.remake.planDays).not.toHaveBeenCalled();
    });

    it('hands a board of Darts 501 to its maker, and to a person when its day is near', async () => {
      await wrongDay('darts501', inDays(9));
      await read('darts501', 'days', `${inDays(9)}:0`);
      await s()`UPDATE harness.doubt_checks c SET read_at = r.read_at FROM harness.quality_readings r WHERE r.item_id = c.item_id`;
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'maker', note: expect.stringContaining('Darts maker') });
      expect((await qualityReader.byGame()).get('darts501')).toMatchObject({ doubts: 1, checking: 0, person: 0, maker: 1 });
      expect(await doubtChecker.status()).toMatchObject({ counts: { maker: 1, person: 0, waiting: 0 }, maker: [{ state: 'maker', canOut: false }], person: [] });
      await run(NOW);
      expect(await checks()).toHaveLength(1);
      await run(new Date(NOW.getTime() + 7 * 86_400_000));
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('its day is near') });
      await expect(doubtChecker.decide((await only()).id, { action: 'out' }, 'Tova')).rejects.toThrow(/by hand/);
    });

    it('gives a Top 10 day another list that waits', async () => {
      const day = inDays(9);
      await wrongDay('tenable', day);
      const plan = { id: 'plan-2', game: 'tenable', other: true, madeAt: '', rooms: '', left: [], days: [{ day, state: 'good' }] };
      await s()`UPDATE harness.doubt_checks SET fix = ${s().json({ way: 'making', plan, tries: 0, since: NOW.toISOString() } as never)}`;
      h.remake.loadDays.mockResolvedValueOnce([{ day, done: true, why: 'made again' }]);
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'fixed', note: expect.stringContaining('another list'), fix: { way: 'day', game: 'tenable', plan: 'plan-2' } });
    });

    it('a person’s day that began has nothing to decide any more', async () => {
      await wrongDay('darts501', inDays(0));
      await s()`UPDATE harness.doubt_checks SET state = 'person', note = 'Look.'`;
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'late' });
    });

    it('goes on making a day again from where it stood, and undoes it by its plan', async () => {
      const day = inDays(9);
      await wrongDay('conexiones', day);
      const plan = (state: string) => ({ id: 'plan-1', game: 'conexiones', madeAt: '', rooms: '', left: [], days: [{ day, state }] });
      // The item itself is not in this database: a check that has its plan already asks the plan.
      await s()`UPDATE harness.doubt_checks SET fix = ${s().json({ way: 'making', plan: plan('new'), tries: 0, since: NOW.toISOString() } as never)}`;
      h.remake.judgeDays.mockImplementationOnce(async (p: J) => { p.days[0].state = 'reading'; return ''; });
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'wrong', fix: { way: 'making', plan: { days: [{ state: 'reading' }] } }, busy_until: null });
      expect(h.remake.loadDays).not.toHaveBeenCalled();
      h.remake.judgeDays.mockImplementationOnce(async (p: J) => { p.days[0].state = 'good'; return ''; });
      h.remake.loadDays.mockResolvedValueOnce([{ day, done: true, why: 'made again' }]);
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'fixed', fix: { way: 'day', game: 'conexiones', day, plan: 'plan-1' } });
      h.remake.undoPlan.mockResolvedValueOnce([{ day, done: false, why: 'changed again since' }]);
      await expect(doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova')).rejects.toThrow(/changed again since/);
      expect(await only()).toMatchObject({ state: 'fixed', busy_until: null });
      h.remake.undoPlan.mockResolvedValueOnce([{ day, done: true, why: '' }]);
      expect(await doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova')).toMatchObject({ state: 'fine' });
    });

    it('gives a day to a person after three makings the judge sent back', async () => {
      const day = inDays(9);
      await wrongDay('conexiones', day);
      await s()`UPDATE harness.doubt_checks SET fix = ${s().json({ way: 'making', plan: { id: 'p', game: 'conexiones', madeAt: '', rooms: '', left: [], days: [{ day, state: 'back' }] }, tries: 2, since: NOW.toISOString() } as never)}`;
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('three times') });
    });
  });

  it('switches a round of the friend duels off, and on again', async () => {
    for (let i = 0; i < 31; i += 1) await s()`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('ultimo', ${`doubt-${i}`}, 'easy', ${`doubt-${i}`}, ${s().json({ id: `doubt-${i}`, title: L('Mayors of Mossford'), hint: L('All of them'), answers: ['Ollo Brindle', 'Pim Dovarel'].map((x, k) => ({ id: `a${k}`, display: L(x), aliases: [] })) } as never)})`;
    await read('duels', 'duel', 'ultimo:doubt-0');
    await run(); await both(WRONG, WRONG); await run();
    const on = async () => (await s()<J[]>`SELECT enabled FROM duel_pool WHERE item_id = 'doubt-0'`)[0]!.enabled;
    expect(await only()).toMatchObject({ state: 'fixed', fix: { way: 'pool', table: 'duel_pool' } });
    expect(await on()).toBe(false);
    await doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova');
    expect(await on()).toBe(true);
    // Its doubt is settled too, or the round would leave again.
    expect(await doubtOf('ultimo:doubt-0')).toBe('');
  });
});
