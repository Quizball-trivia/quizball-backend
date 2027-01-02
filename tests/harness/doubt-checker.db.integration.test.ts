import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The Doubt Checker on real Postgres: a doubt is asked, answered through the database function the worker calls, settled,
 * and carried out where the item is played. Invented people and clubs only.
 *   DOUBTS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_doubts   (a database with every migration)
 */
const h = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres>, remake: { planDays: vi.fn(), judgeDays: vi.fn() }, guest: vi.fn(async (_type: string): Promise<string[]> => []) }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return h.sql; } }));
// How a day is drawn and judged has tests of its own (tests/hq/harness.days.remake*). What puts it in its place and back is the real one.
vi.mock('../../src/modules/harness/harness.days.remake.js', async (real) => ({ ...(await real<object>()), ...h.remake }));
vi.mock('../../src/modules/daily-challenges/daily-challenges.service.js', () => ({ dailyChallengesService: { listPublicGuestSetQuestionIds: h.guest, isGuestPuzzleToday: async () => false } }));
const url = process.env.DOUBTS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
h.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined });
const { doubtChecker } = await import('../../src/modules/harness/harness.doubts.js');
const { editorPages } = await import('../../src/modules/harness/harness.editor-pages.js');
const { refusedAnswers } = await import('../../src/modules/harness/harness.refused.js');
const { FIXED_PER_DAY } = await import('../../src/modules/harness/harness.doubts.fix.js');
const { readWhole, wholeText } = await import('../../src/modules/harness/harness.doubts.items.js');
const { topDay } = await import('../../src/modules/harness/harness.days.top10.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { qualityReader } = await import('../../src/modules/harness/harness.quality.js');
const { outputsOf, NOTHING } = await import('../../src/modules/harness/harness.agent-outputs.js');

type J = Record<string, any>;
const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const L = (en: string) => Object.fromEntries(LANGS.map((l) => [l, l === 'en' ? en : `${l} ${en}`]));
const CAT = '7d7d7d7d-7777-4777-8777-7777777d7d7d';
const NOW = new Date();
const inDays = (n: number) => new Date(NOW.getTime() + 4 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);
const FINE = { verdict: 'fine', fault: 'none', why: 'He was mayor.', right: '', was: '', now: '', out: [], add: [], links: [{ url: 'https://mossford.example/mayors', says: 'the list', opened: true, proves: false }] };
const WRONG = { ...FINE, verdict: 'wrong', fault: 'answer', why: 'He was the clerk.', right: 'Only the others', out: ['Pim Dovarel'], links: [{ ...FINE.links[0], proves: true }] };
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
  async function choices(n: number): Promise<J[]> {
    const out: J[] = [];
    for (let i = 0; i < n; i += 1) {
      const [q] = await s()<J[]>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${CAT}, 'mcq_single', 'easy', 'published', ${s().json(L(`Who was mayor ${i}?`) as never)}) RETURNING id`;
      await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q!.id}, ${s().json({ type: 'mcq_single', options: ['Ollo', 'Pim', 'Tarin', 'Zed'].map((o, k) => ({ id: `o${k}`, text: L(o), is_correct: k === 1 })) } as never)})`;
      out.push(q!);
    }
    return out;
  }
  const clear = async () => {
    await s()`DELETE FROM harness.jobs WHERE kind = 'doubt_check'`;
    await s()`DELETE FROM harness.doubt_checks`;
    await s()`DELETE FROM harness.report_items`;
    await set('reports.evidence', false);
    await s()`DELETE FROM harness.quality_readings`;
    await s()`DELETE FROM harness.question_watch WHERE question_id IN (SELECT id FROM questions WHERE category_id = ${CAT})`;
    await s()`DELETE FROM harness.content_marks WHERE member = 'doubt test'`;
    await s()`DELETE FROM questions WHERE category_id = ${CAT}`;
    await s()`DELETE FROM duel_pool WHERE item_id LIKE 'doubt-%'`;
    await s()`DELETE FROM room_pool WHERE item_id LIKE 'doubt-%' OR payload->'category'->>'id' = ${CAT}`;
    await s()`DELETE FROM wordgame_players WHERE release_id = 'doubt-release'`;
    await s()`DELETE FROM wordgame_releases WHERE id = 'doubt-release'`;
    await s()`DELETE FROM users WHERE nickname = 'doubt test'`;
    for (const t of ['tenable_days', 'tenable_runs', 'tenable_content_ledger', 'harness.top_lists', 'harness.replaced_days']) await s()`DELETE FROM ${s()(t)}`;
  };
  beforeEach(async () => {
    for (const f of Object.values(h.remake)) f.mockReset();
    h.guest.mockReset().mockResolvedValue([]);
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

  it('leaves out what only games off the Play page ask, and the same question stays for a partner', async () => {
    const [off, asked] = await list(2);
    await s()`UPDATE questions SET type = 'true_false' WHERE id = ${off!}`;
    await read('daily-challenges', 'types', off!);
    await read('partner-games', 'partner', off!);
    await read('daily-challenges', 'types', asked!);
    await read('squad-spin', 'spins', '7f7f7f7f-7777-4777-8777-7777777d7d7d');
    await read('duels', 'duel', 'ultimo:doubt-1');
    for (const on of [false, true]) {
      await set('doubts.on', on);
      const by = await qualityReader.byGame();
      expect(['daily-challenges', 'partner-games', 'squad-spin', 'duels'].map((g) => by.get(g)!.doubts)).toEqual([1, 1, 0, 0]);
    }
    await run();
    expect((await checks()).map((c) => [c.shelf, c.item_id]).sort()).toEqual([['partner', off], ['types', asked]]);
    expect(await doubtChecker.status()).toMatchObject({ counts: { waiting: 0, checking: 2 }, leftOut: expect.arrayContaining(['Squad Spin', 'True or False']) });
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
    // The same words again, but for a comma: nobody is asked, and it does not count towards the day.
    await read('daily-challenges', 'types', id!, { doubt: 'Pim Dovarel was  never MAYOR.' });
    await run();
    expect(await doubtOf(id!)).toBe('');
    expect(await checks()).toHaveLength(1);
    await read('daily-challenges', 'types', id!, { doubt: 'Mossford has 41 streets, not 14' });
    await run();
    expect(await checks()).toHaveLength(2);
    await both(FINE, FINE); await run();
    // A doubt that only sounds like one before is a new one.
    await read('daily-challenges', 'types', id!, { doubt: 'Pim Dovarel never was mayor of it' });
    await run();
    expect(await checks()).toHaveLength(3);
    await both(FINE, FINE); await run();
    await s()`UPDATE questions SET prompt = ${s().json(L('Name a clerk of Mossford') as never)} WHERE id = ${id!}`;
    await read('daily-challenges', 'types', id!);
    await run();
    expect(await checks()).toHaveLength(4);
  });

  it('takes out what both call wrong, keeps all it takes to undo, and undoes it', async () => {
    const ids = await list(31);
    const id = ids[0]!;
    await s()`INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source, active) SELECT 'doubt', 'countdown', id, 'bank_copy', true FROM questions WHERE category_id = ${CAT}`;
    await read('daily-challenges', 'types', id);
    await run(); await both(WRONG, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'fixed', fix: { way: 'rows', rows: [{ table: 'questions', row: { status: 'published' } }, { table: 'question_payloads' }, { table: 'partner_content_pool', row: { active: true } }] } });
    expect(await live(id)).toBe('archived');
    expect((await qualityReader.byGame()).get('daily-challenges')).toMatchObject({ doubts: 0 });
    const [row] = (await doubtChecker.status()).done;
    expect(row).toMatchObject({ canUndo: true, canOut: false });
    await doubtChecker.decide(row!.id, { action: 'undo' }, 'Tova');
    expect(await live(id)).toBe('published');
    expect(await s()`SELECT 1 FROM partner_content_pool WHERE question_id = ${id} AND active`).toHaveLength(1);
    expect(await only()).toMatchObject({ state: 'fine', decided_by: 'Tova', repaired_at: expect.any(Date) });
    await expect(doubtChecker.decide(row!.id, { action: 'undo' }, 'Tova')).rejects.toThrow(/undone/);
    const events = await s()<J[]>`SELECT message FROM harness.events WHERE type = 'doubt_check' ORDER BY id DESC LIMIT 2`;
    expect(events).toHaveLength(2);
    for (const e of events) expect(e.message).not.toMatch(/Dovarel|Mossford|clerk/);
  });

  it('gives a question of the bank to the Question Repairer', async () => {
    const [q] = await choices(31);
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

  it('keeps enough number questions in a category of Kick Off, whatever it has of the others', async () => {
    const [q] = await choices(31);
    const put = (id: string, tag: string) => s()`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, tags, payload) VALUES ('zone_match', ${id}, 'easy', ${id}, ${[tag]}::text[], ${s().json({ category: { id: CAT }, prompt: L(`Kick Off ${id}`) } as never)})`;
    for (let i = 0; i < 40; i += 1) await put(`doubt-${i}`, 'mcq');
    const [{ copy }] = await s()<[{ copy: string }]>`SELECT 'zs-' || left(encode(sha256(convert_to('bank:' || ${q!.id}::text, 'UTF8')), 'hex'), 16) AS copy`;
    await put(copy, 'stat');
    await read('ranked', 'bank', q!.id);
    await run(); await both(WRONG, WRONG); await run();
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 1 questions of its Kick Off category/) });
    expect(await live(q!.id)).toBe('published');
    await s()`DELETE FROM room_pool WHERE item_id = ${copy}`;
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
    expect(await only()).toMatchObject({ state: 'wrong' });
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

  it('an answer that is saved while its check is given up blocks nobody', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await run();
    const [job] = await jobs();
    const other = postgres(url!, { max: 1 });
    let saved: Promise<unknown> = Promise.resolve();
    await other.begin(async (tx) => {
      await tx`SELECT 1 FROM harness.doubt_checks FOR UPDATE`;
      saved = answer(job!, FINE).catch((e: Error) => e.message);
      await new Promise((r) => { setTimeout(r, 300); });
      await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE id = ${job!.id}`;
      await tx`UPDATE harness.doubt_checks SET state = 'dropped'`;
    });
    expect(await saved).toBe(false);
    await other.end();
  });

  it('counts for the day only what an AI began', async () => {
    for (const id of await list(2)) await read('daily-challenges', 'types', id);
    await run();
    expect((await checks()).map((c) => c.asked_at)).toEqual([null, null]);
    await s()`UPDATE harness.jobs SET started_at = now() - interval '1 hour' WHERE id = ${(await jobs())[0]!.id}`;
    // What waits for an AI holds its place.
    await set('doubts.per_day', 2);
    await read('daily-challenges', 'types', (await list())[0]!);
    await run();
    expect(await checks()).toHaveLength(2);
    await set('doubts.on', false);
    await run();
    expect((await checks()).map((c) => [c.state, c.asked_at !== null]).sort()).toEqual([['dropped', false], ['dropped', true]]);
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
    // Twenty went today already, and somebody put them all back.
    const [more] = await list(3);
    await s()`DELETE FROM harness.doubt_checks`;
    await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, decided_by, repaired_at) SELECT 'x', 'bank', g::text, 't', 'd', now(), 'w', '', 'fine', 'Tova', now() FROM generate_series(1, ${FIXED_PER_DAY}::int) g`;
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
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('good as it reads') });
    expect(await live(id!)).toBe('published');
  });

  it('listens to a Good mark on the same question under another list only when hurt.auto is ON', async () => {
    const [offId, onId] = await list(31);
    await s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) SELECT 'ranked', 'bank', ${offId!}, 'good', 'doubt test', 'm1'`;
    await s()`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
    await read('daily-challenges', 'types', offId!);
    await run(); await both(WRONG, WRONG); await run();
    // With hurt.auto OFF, Good marks from another shelf are NOT honoured (preserves main behavior: question is archived).
    expect(await live(offId!)).toBe('archived');

    await s()`DELETE FROM harness.doubt_checks`;
    await s()`DELETE FROM harness.quality_readings`;
    await s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) SELECT 'ranked', 'bank', ${onId!}, 'good', 'doubt test', 'm1'`;
    await s()`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'hurt.auto'`;
    try {
      await read('daily-challenges', 'types', onId!);
      await run(); await both(WRONG, WRONG); await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('good as it reads') });
      expect(await live(onId!)).toBe('published');
    } finally {
      await s()`UPDATE harness.policies SET value = 'false'::jsonb WHERE key = 'hurt.auto'`;
    }
  });

  it('gives an item that cannot be read three times to a person, and says that no AI was asked', async () => {
    await read('daily-challenges', 'types', randomUUID());
    for (let n = 1; n <= 3; n += 1) {
      await run();
      expect((await checks()).map((c) => c.state)).toEqual(Array(n).fill('dropped'));
      await s()`UPDATE harness.doubt_checks SET updated_at = updated_at - interval '21 hours', created_at = created_at - interval '21 hours'`;
    }
    await run();
    expect((await checks()).at(-1)).toMatchObject({ state: 'person', opinions: [], note: expect.stringContaining('no AI was asked') });
    await run();
    expect(await checks()).toHaveLength(4);
    expect(await jobs()).toHaveLength(0);
  });

  it('takes no "fine" of a person over for an item that cannot be read', async () => {
    const id = randomUUID();
    await read('daily-challenges', 'types', id);
    await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, decided_by, created_at)
      SELECT game, shelf, item_id, title, doubt, read_at - interval '1 day', ${createHash('sha256').update('').digest('hex').slice(0, 32)}, '', 'fine', 'Tova', now() - interval '1 day' FROM harness.quality_readings`;
    await run();
    expect((await checks()).map((c) => c.state)).toEqual(['fine', 'dropped']);
    expect(await doubtOf(id)).not.toBe('');
  });

  it('gives an item too long to be read whole to a person, once, and never half of it to an AI', async () => {
    const [id] = await list();
    await s()`UPDATE questions SET prompt = ${s().json({ en: 'Mossford '.repeat(14_000) })} WHERE id = ${id!}`;
    await read('daily-challenges', 'types', id!);
    await run(); await run();
    expect(await checks()).toMatchObject([{ state: 'person', note: expect.stringContaining('longer than an AI') }]);
    expect(await jobs()).toHaveLength(0);
    expect((await doubtChecker.status()).counts).toMatchObject({ person: 1, waiting: 0 });
  });

  it('shows the same buttons beside a question as in its own list', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state) SELECT game, shelf, item_id, title, doubt, read_at, 'w', 'i', 'person' FROM harness.quality_readings`;
    const [own] = (await doubtChecker.status()).person;
    const [said] = (await SHELVES.judged.items('daily-challenges', { group: 'doubt', page: 0 })).items;
    const page = await qualityReader.onPage('daily-challenges', 'types', await SHELVES.types.items('daily-challenges', { page: 0, ids: [id!] }));
    expect(own).toMatchObject({ canOut: true, canUndo: false });
    expect(said!.quality!.check).toMatchObject({ id: own!.id, canOut: true, canUndo: false });
    // The page of the list, where the reading is still about the same words.
    await s()`UPDATE harness.quality_readings SET title = ${page.items[0]!.title}, lines = ${s().json(page.items[0]!.lines as never)}`;
    expect((await qualityReader.onPage('daily-challenges', 'types', page)).items[0]!.quality!.check).toMatchObject({ canOut: true, canUndo: false });
  });

  it('opens the page of a game when the switch cannot be read', async () => {
    const real = h.sql;
    h.sql = Object.assign((strings: TemplateStringsArray, ...args: unknown[]) => (strings.join('').includes("'doubts.on'") ? Promise.reject(new Error('no answer')) : (real as never as (...a: unknown[]) => unknown)(strings, ...args)), real) as never;
    try { expect(await SHELVES.judged.groups('daily-challenges')).toEqual([]); } finally { h.sql = real; }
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

    it('hands a board of Darts 501 to a person, also one an older version left to the maker', async () => {
      await wrongDay('darts501', inDays(9));
      await read('darts501', 'days', `${inDays(9)}:0`);
      await s()`UPDATE harness.doubt_checks c SET read_at = r.read_at FROM harness.quality_readings r WHERE r.item_id = c.item_id`;
      for (const before of ['wrong', 'maker']) {
        await s()`UPDATE harness.doubt_checks SET state = ${before}, note = ''`;
        await s()`DELETE FROM harness.events WHERE type = 'doubt_check'`;
        await run(NOW);
        await run(NOW);
        expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('by hand') });
        expect(await checks()).toHaveLength(1);
        expect([...await s()`SELECT level FROM harness.events WHERE type = 'doubt_check'`]).toEqual([{ level: 'warn' }]);
      }
      expect((await qualityReader.byGame()).get('darts501')).toMatchObject({ doubts: 1, checking: 0, person: 1, maker: 0 });
      expect(await doubtChecker.status()).toMatchObject({ counts: { maker: 0, person: 1, waiting: 0 }, maker: [], person: [{ state: 'person', canOut: false }] });
      await expect(doubtChecker.decide((await only()).id, { action: 'out' }, 'Tova')).rejects.toThrow(/by hand/);
    });

    it('a person’s day that began has nothing to decide any more', async () => {
      await wrongDay('darts501', inDays(0));
      await s()`UPDATE harness.doubt_checks SET state = 'person', note = 'Look.'`;
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'late' });
    });

    /** A stored Top 10 day, a list that waits, and a check both called wrong that has its plan already. */
    const men = (from: number) => Array.from({ length: 10 }, (_, i) => ({ eid: `doubt-man-${from + i}`, figure: { value: 40 - i, unit: 'goals' as const } }));
    const LIST = (from: number) => ({ kind: 'player' as const, tier: 'medium' as const, title: L(`Invented ten ${from}`) as never, note: null, asOf: null, slots: men(from) });
    async function topTen(day: string, from: number, key: string): Promise<void> {
      const old = topDay(day, 'doubt-release', { key: `old-${from}`, list: LIST(from) });
      const after = topDay(day, 'doubt-release', { key, list: LIST(500) });
      await s()`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day}, ${old.number}, ${old.contentVersion}, ${s().json(old.content as never)})`;
      await s()`INSERT INTO harness.top_lists (topic_key, family, about, list) VALUES (${key}, 'doubt', '{}', ${s().json(LIST(500) as never)}) ON CONFLICT DO NOTHING`;
      const plan = { id: `plan-${day}`, game: 'tenable', other: true, madeAt: NOW.toISOString(), rooms: '', left: [], days: [{ day, state: 'good', before: { number: old.number, version: String(old.contentVersion), content: old.content, apart: null }, after, items: { before: [], after: [] } }] };
      const item = wholeText((await readWhole(s() as never, 'tenable', 'days', `${day}:0`))!);
      await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, fix) VALUES ('tenable', 'days', ${`${day}:0`}, 't', 'd', now(), 'w', ${item}, 'wrong', ${s().json({ way: 'making', plan, tries: 0, since: NOW.toISOString() } as never)})`;
    }
    const listOf = async (day: string) => (await s()<J[]>`SELECT list->>'topicKey' AS key FROM tenable_days WHERE day = ${day}`)[0]!.key;
    /** Somebody has a run of that day, however that came about. */
    const play = (day: string) => s()`WITH u AS (INSERT INTO users (nickname) VALUES ('doubt test') RETURNING id) INSERT INTO tenable_runs (user_id, day, content_version, state, closes_at) SELECT id, ${day}::date, 1, '{}', now() + interval '99 days' FROM u`;
    const stateOf = async (day: string) => (await checks()).find((c) => c.item_id.startsWith(day))!;

    it('asks the two makers about a reported fact of a day, over or not, but never about a country\'s day', async () => {
      const day = inDays(-3);
      await topTen(day, 1, 'new-1');
      await s()`DELETE FROM harness.doubt_checks`;
      for (const item of [`${day}:0`, `${day}:de:0`]) {
        await s()`INSERT INTO harness.report_items (game,shelf,item_id,state,kinds,first_at,last_at,decided_at) VALUES ('tenable','days',${item},'person','{question_wrong}',now(),now(),now())`;
        await s()`INSERT INTO harness.report_complaints (game,shelf,item_id,report_id,class,route,english) VALUES ('tenable','days',${item},gen_random_uuid(),'fact_or_question_wrong','person','private words')`;
      }
      await set('reports.evidence', true);
      await run(NOW);
      const asked = await s()<J[]>`SELECT item_id, report_complaint_id IS NOT NULL AS reported FROM harness.doubt_checks`;
      expect(asked).toEqual([{ item_id: `${day}:0`, reported: true }]);
      expect(await jobs()).toHaveLength(1);
      expect(JSON.stringify((await jobs())[0]!.input)).not.toContain('private words');
      // Its day has begun long ago: both are asked all the same, and what they agree on closes the report.
      await both(FINE, FINE);
      await run(NOW); await run(NOW);
      expect((await s()<J[]>`SELECT state FROM harness.doubt_checks WHERE item_id = ${`${day}:0`}`)[0]!.state).toBe('fine');
      expect((await s()<J[]>`SELECT state FROM harness.report_items WHERE item_id = ${`${day}:0`}`)[0]!.state).toBe('fine');
      const { FACT_DAYS } = await import('../../src/modules/harness/harness.report-evidence.js');
      expect(FACT_DAYS).toContain('tenable');
      for (const g of ['draft', 'football-race', 'codenames']) expect(FACT_DAYS).not.toContain(g);
    });

    it('gives a Top 10 day another list, with its record in the same change, and puts the old one back exactly', async () => {
      const day = inDays(9);
      await topTen(day, 1, 'new-1');
      // The writing down fails: the day stays as it was.
      const stop = await s()`CREATE FUNCTION harness.doubt_test_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state IN ('fixed', 'fine') THEN RAISE EXCEPTION 'stopped by the test'; END IF; RETURN NEW; END $$`;
      expect(stop).toBeDefined();
      const failing = async (work: () => Promise<unknown>) => { await s()`CREATE TRIGGER doubt_test_stop BEFORE UPDATE ON harness.doubt_checks FOR EACH ROW EXECUTE FUNCTION harness.doubt_test_stop()`; try { await work(); } finally { await s()`DROP TRIGGER doubt_test_stop ON harness.doubt_checks`; } };
      try {
        await failing(() => run(NOW));
        expect(await listOf(day)).toBe('old-1');
        expect(await only()).toMatchObject({ state: 'wrong' });
        await run(NOW);
        expect(await only()).toMatchObject({ state: 'fixed', note: expect.stringContaining('another list'), fix: { way: 'day', game: 'tenable', rows: [{ table: 'tenable_days', row: { list: { topicKey: 'old-1' } } }] } });
        expect(await listOf(day)).toBe('new-1');
        const c = await only();
        await failing(() => expect(doubtChecker.decide(c.id, { action: 'undo' }, 'Tova', NOW)).rejects.toThrow(/stopped/));
        expect(await listOf(day)).toBe('new-1');
      } finally { await s()`DROP FUNCTION harness.doubt_test_stop() CASCADE`; }
      const c = await only();
      // On the day before, and once somebody has a run, it stays as it is.
      await expect(doubtChecker.decide(c.id, { action: 'undo' }, 'Tova', new Date(NOW.getTime() + 8 * 86_400_000))).rejects.toThrow(/too late|tomorrow/);
      await play(day);
      await expect(doubtChecker.decide(c.id, { action: 'undo' }, 'Tova', NOW)).rejects.toThrow(/played its day/);
      await s()`DELETE FROM tenable_runs`;
      expect(await doubtChecker.decide(c.id, { action: 'undo' }, 'Tova', NOW)).toMatchObject({ state: 'fine' });
      expect(await listOf(day)).toBe('old-1');
    });

    it('changes no day that has a run, and puts nothing over what a person changed since', async () => {
      const [a, b] = [inDays(9), inDays(10)];
      await topTen(a, 1, 'new-1');
      await play(a);
      await run(NOW);
      expect(await stateOf(a)).toMatchObject({ state: 'late', note: expect.stringContaining('played') });
      expect(await listOf(a)).toBe('old-1');
      await topTen(b, 30, 'new-1');
      await run(NOW);
      expect(await stateOf(b)).toMatchObject({ state: 'fixed' });
      await s()`UPDATE tenable_days SET list = jsonb_set(list, '{title,en}', '"A person put it right"') WHERE day = ${b}`;
      await expect(doubtChecker.decide((await stateOf(b)).id, { action: 'undo' }, 'Tova', NOW)).rejects.toThrow(/changed it|changed since/);
      expect(await listOf(b)).toBe('new-1');
      expect(await stateOf(b)).toMatchObject({ state: 'fixed' });
    });

    it('leaves a day the team called good, and not one of the same date in another game', async () => {
      const [a, b] = [inDays(9), inDays(10)];
      for (const [day, game] of [[a, 'tenable'], [b, 'conexiones']] as const) await s()`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) VALUES (${game}, 'days', ${`${day}:0`}, 'good', 'doubt test', 'm1')`;
      await topTen(a, 1, 'new-1');
      await run(NOW);
      expect(await stateOf(a)).toMatchObject({ state: 'person', note: expect.stringContaining('good as it reads') });
      await topTen(b, 30, 'new-1');
      await run(NOW);
      expect(await stateOf(b)).toMatchObject({ state: 'fixed' });
      expect([await listOf(a), await listOf(b)]).toEqual(['old-1', 'new-1']);
    });

    it('two servers never give one list to two days', async () => {
      const [a, b] = [inDays(9), inDays(10)];
      await topTen(a, 1, 'new-1');
      await topTen(b, 30, 'new-1');
      h.remake.planDays.mockResolvedValue({ plan: { days: [] }, skipped: new Map() });
      await Promise.all([run(NOW), run(NOW), run(NOW)]);
      expect([await listOf(a), await listOf(b)].filter((k) => k === 'new-1')).toHaveLength(1);
      expect((await checks()).map((c) => c.state).sort()).toEqual(['fixed', 'wrong']);
      expect(await s()`SELECT 1 FROM tenable_content_ledger WHERE topic_key = 'new-1'`).toHaveLength(1);
    }, 20_000);

    it('goes on making a day again from where it stood', async () => {
      const day = inDays(9);
      await wrongDay('conexiones', day);
      const plan = (state: string) => ({ id: 'plan-1', game: 'conexiones', madeAt: '', rooms: '', left: [], days: [{ day, state }] });
      await s()`UPDATE harness.doubt_checks SET fix = ${s().json({ way: 'making', plan: plan('new'), tries: 0, since: NOW.toISOString() } as never)}`;
      h.remake.judgeDays.mockImplementationOnce(async (p: J) => { p.days[0].state = 'reading'; return ''; });
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'wrong', fix: { way: 'making', plan: { days: [{ state: 'reading' }] } } });
    });

    it('gives a day to a person after three makings the judge sent back', async () => {
      const day = inDays(9);
      await wrongDay('conexiones', day);
      await s()`UPDATE harness.doubt_checks SET fix = ${s().json({ way: 'making', plan: { id: 'p', game: 'conexiones', madeAt: '', rooms: '', left: [], days: [{ day, state: 'back' }] }, tries: 2, since: NOW.toISOString() } as never)}`;
      await run(NOW);
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('three times') });
    });
  });

  it.each(['fine', 'wrong', 'stand-in', 'manual', 'off', 'picture'])('checks an identified report with two different makers (%s)', async (mode) => {
    const [id] = await list(31);
    await s()`INSERT INTO harness.report_items (game,shelf,item_id,state,kinds,first_at,last_at,decided_at)
      VALUES ('daily-challenges','types',${id!},'person','{question_wrong}',now(),now(),now())`;
    await s()`INSERT INTO harness.report_complaints (game,shelf,item_id,report_id,class,route,english)
      VALUES ('daily-challenges','types',${id!},gen_random_uuid(),'fact_or_question_wrong','person','private words')`;
    await run();
    expect(await jobs()).toHaveLength(0);
    await set('reports.evidence', true);
    await run();
    expect(await jobs()).toHaveLength(1);
    expect(JSON.stringify((await jobs())[0]!.input)).not.toContain('private words');
    if (mode === 'picture') {
      await s()`INSERT INTO harness.report_complaints (game,shelf,item_id,report_id,class,route)
        VALUES ('daily-challenges','types',${id!},gen_random_uuid(),'picture_or_name','person')`;
      const { issueGroups } = await import('../../src/modules/harness/harness.report-evidence.js');
      expect(await issueGroups(s() as never)).toEqual({});
      await set('reports.groups', true);
      expect(await issueGroups(s() as never)).toMatchObject({ issueGroups: [{ reports: 1, picture: null }] });
    }
    const answer = mode === 'wrong' || mode === 'manual' || mode === 'off' ? WRONG : FINE;
    await both(answer, answer, mode === 'stand-in' ? { codex: 'claude-sonnet-5' } : {});
    if (mode === 'manual') await s()`UPDATE harness.report_items SET decided_by='Team', state='fine'`;
    if (mode === 'off') await set('reports.evidence', false);
    await run();
    expect((await s()`SELECT state FROM harness.report_items`)[0]!.state).toBe(mode === 'wrong' ? 'out' : mode === 'fine' || mode === 'manual' ? 'fine' : 'person');
    expect(await live(id!)).toBe(mode === 'wrong' ? 'archived' : 'published');
    if (mode === 'wrong') {
      await doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova');
      expect(await live(id!)).toBe('published');
    }
  });

  it('switches a round of the friend duels off, and on again', async () => {
    for (let i = 0; i < 31; i += 1) await s()`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('pistas', ${`doubt-${i}`}, 'easy', ${`doubt-${i}`}, ${s().json({ id: `doubt-${i}`, answer: 'Pim Dovarel', name: 'Pim Dovarel', clues: ['He was mayor.', 'He lived in Mossford.'].map((x) => L(x)) } as never)})`;
    await read('duels', 'duel', 'pistas:doubt-0');
    await run(); await both(WRONG, WRONG); await run();
    const on = async () => (await s()<J[]>`SELECT enabled FROM duel_pool WHERE item_id = 'doubt-0'`)[0]!.enabled;
    expect(await only()).toMatchObject({ state: 'fixed', fix: { way: 'rows', rows: [{ table: 'duel_pool' }] } });
    expect(await on()).toBe(false);
    await doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova');
    expect(await on()).toBe(true);
    // Its doubt is settled too, or the round would leave again.
    expect(await doubtOf('pistas:doubt-0')).toBe('');
  });

  describe('the record of a change', () => {
    it('puts nothing back when a person changed the item since, not even a part', async () => {
      const [id] = await list(31);
      await s()`INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source, active) SELECT 'doubt', 'countdown', id, 'bank_copy', true FROM questions WHERE category_id = ${CAT}`;
      await read('daily-challenges', 'types', id!);
      await run(); await both(WRONG, WRONG); await run();
      expect(await only()).toMatchObject({ state: 'fixed' });
      await s()`UPDATE question_payloads SET payload = jsonb_set(payload, '{answer_groups,1,display,en}', '"Zib Oolman"') WHERE question_id = ${id!}`;
      await expect(doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova')).rejects.toThrow(/changed since/);
      expect(await live(id!)).toBe('archived');
      expect(await s()`SELECT 1 FROM partner_content_pool WHERE question_id = ${id!} AND active`).toHaveLength(0);
      expect(await only()).toMatchObject({ state: 'fixed', decided_by: null });
    });

    it('puts nothing back over a later word of a person, also when the item reads as the checker left it', async () => {
      const [id] = await list(31);
      await read('daily-challenges', 'types', id!);
      await run(); await both(WRONG, WRONG); await run();
      for (const status of ['published', 'archived']) await s()`UPDATE questions SET status = ${status} WHERE id = ${id!}`;
      await expect(doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova')).rejects.toThrow(/changed since/);
      expect(await live(id!)).toBe('archived');
    });

    it('the same for a round, which keeps no note of who switched it', async () => {
      for (let i = 0; i < 31; i += 1) await s()`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('pistas', ${`doubt-${i}`}, 'easy', ${`doubt-${i}`}, '{}')`;
      const { changing, putBackRows } = await import('../../src/modules/harness/harness.doubts.record.js');
      const row = { table: 'duel_pool' as const, key: ['pistas', 'doubt-0'] };
      const put = (enabled: boolean, db: J = s()) => db`UPDATE duel_pool SET enabled = ${enabled} WHERE item_id = 'doubt-0'`;
      const kept = await s().begin((tx) => changing(tx as never, [row], async () => put(false, tx)));
      const [c] = await s()<J[]>`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, fix) VALUES ('pistas', 'duel', 'pistas:doubt-0', 't', 'd', now(), 'w', 'i', 'fixed', ${`{"way":"rows","rows":${kept!.rows}}`}::text::jsonb) RETURNING id, fix`;
      await put(true); await put(false);
      await expect(s().begin((tx) => putBackRows(tx as never, c!.id, c!.fix.rows))).rejects.toThrow(/changed since/);
    });

    it('waits for a person who is writing it at that moment, and then leaves his word', async () => {
      const [id] = await list(31);
      await read('daily-challenges', 'types', id!);
      await run(); await both(WRONG, WRONG); await run();
      const other = postgres(url!, { max: 1 });
      let undo: Promise<unknown> = Promise.resolve();
      await other.begin(async (tx) => {
        await tx`UPDATE questions SET prompt = ${tx.json(L('Name a clerk of Mossford') as never)} WHERE id = ${id!}`;
        undo = doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova').then(() => 'back', (e: Error) => e.message);
        await new Promise((r) => { setTimeout(r, 300); });
      });
      expect(await undo).toMatch(/changed since/);
      expect(await live(id!)).toBe('archived');
      await other.end();
    });

    it('takes a wrong name off a pair, and puts the list back in its old order', async () => {
      await s()`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES ('doubt-release', 'doubt-test', 1, 4)`;
      const names = ['Ollo Brindle', 'Pim Dovarel', 'Tarin Vexor', 'Zib Oolman'];
      for (const [i, n] of names.entries()) await s()`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame) VALUES ('doubt-release', ${`p${i}`}, ${n}, ${n}, 50)`;
      const club = (key: string, n: string) => ({ key, label: L(n), crest: 'none' });
      await s()`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', 'doubt-pair', 'easy', 'doubt-pair', ${s().json({ id: 'doubt-pair', release: 'doubt-release', a: club('c1', 'Moon Rovers'), b: club('c2', 'Atlantis'), accepted: ['p0', 'p1', 'p2', 'p3'], examples: 2 } as never)})`;
      const accepted = async () => (await s()<J[]>`SELECT payload->'accepted' AS a FROM room_pool WHERE item_id = 'doubt-pair'`)[0]!.a;
      const item = wholeText((await readWhole(s() as never, 'shared-player', 'room', 'shared_player:doubt-pair'))!);
      await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, opinions) VALUES ('shared-player', 'room', 'shared_player:doubt-pair', 't', 'd', now(), 'w', ${item}, 'wrong', ${s().json([{ ...WRONG, round: 1, agent: 'a', model: 'm' }, { ...WRONG, round: 1, agent: 'b', model: 'n' }] as never)})`;
      await run();
      expect((await only()).note).toContain('Pim Dovarel');
      expect(await accepted()).toEqual(['p0', 'p2', 'p3']);
      // Read meanwhile, without the name: that word is about a list that is gone after the undo.
      await read('shared-player', 'room', 'shared_player:doubt-pair', { doubt: '' });
      await doubtChecker.decide((await only()).id, { action: 'undo' }, 'Tova');
      expect(await accepted()).toEqual(['p0', 'p1', 'p2', 'p3']);
      expect(await s()`SELECT 1 FROM harness.quality_readings`).toHaveLength(0);
    });
  });

  it('leaves two footballers of one name in a pair to a person', async () => {
    await s()`INSERT INTO wordgame_releases (id, fingerprint, matcher_version, players) VALUES ('doubt-release', 'doubt-test', 1, 5)`;
    for (const [i, n] of ['Ollo Brindle', 'Pim Dovarel', 'Tarin Vexor', 'Zib Oolman', 'Pim Dovarel'].entries()) await s()`INSERT INTO wordgame_players (release_id, pid, name, game_name, fame) VALUES ('doubt-release', ${`p${i}`}, ${n}, ${n}, 50)`;
    const club = (key: string, n: string) => ({ key, label: L(n), crest: 'none' });
    const accepted = ['p0', 'p1', 'p2', 'p3', 'p4'];
    await s()`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('shared_player', 'doubt-pair', 'easy', 'doubt-pair', ${s().json({ id: 'doubt-pair', release: 'doubt-release', a: club('c1', 'Moon Rovers'), b: club('c2', 'Atlantis'), accepted, examples: 2 } as never)})`;
    const item = wholeText((await readWhole(s() as never, 'shared-player', 'room', 'shared_player:doubt-pair'))!);
    await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, opinions) VALUES ('shared-player', 'room', 'shared_player:doubt-pair', 't', 'd', now(), 'w', ${item}, 'wrong', ${s().json([{ ...WRONG, round: 1, agent: 'a', model: 'm' }, { ...WRONG, round: 1, agent: 'b', model: 'n' }] as never)})`;
    await run();
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('Two footballers'), fix: null });
    expect((await s()<J[]>`SELECT enabled, payload->'accepted' AS a FROM room_pool WHERE item_id = 'doubt-pair'`)[0]).toEqual({ enabled: true, a: accepted });
  });

  it('a Pass Chain puzzle that was given out before it was taken out is played to its end', async () => {
    const { dailyChallengesRepo } = await import('../../src/modules/daily-challenges/daily-challenges.repo.js');
    const ids: string[] = [];
    for (let i = 0; i < 31; i += 1) {
      const [q] = await s()<J[]>`INSERT INTO questions (category_id, type, difficulty, status, prompt) VALUES (${CAT}, 'pass_chain', 'easy', 'published', ${s().json(L(`From Brindle to Vexor ${i}`) as never)}) RETURNING id`;
      await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q!.id}, ${s().json({ type: 'pass_chain', start_tm_id: 1, target_tm_id: 2, par: 2, solution: [{ tm_id: 3, via: L('Moon Rovers') }] } as never)})`;
      ids.push(q!.id);
    }
    await read('daily-challenges', 'types', ids[0]!, { title: 'From Brindle to Vexor' });
    await run(); await both(WRONG, WRONG); await run();
    expect(await live(ids[0]!)).toBe('archived');
    expect(await dailyChallengesRepo.getQuestionPayload(ids[0]!)).toMatchObject({ type: 'pass_chain', payload: { target_tm_id: 2 } });
    await s()`UPDATE questions SET status = 'draft' WHERE id = ${ids[1]!}`;
    expect(await dailyChallengesRepo.getQuestionPayload(ids[1]!)).toBeNull();
  });

  describe('one repair at a time', () => {
    /** Items both call wrong, waiting to be taken out. */
    const agreedOn = async (ids: readonly string[]) => { for (const id of ids) {
      const item = wholeText((await readWhole(s() as never, 'daily-challenges', 'types', id))!);
      await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state) VALUES ('daily-challenges', 'types', ${id}, 't', 'd', now(), 'w', ${item}, 'wrong')`;
    } };
    const states = async () => (await checks()).map((c) => c.state).sort();

    it('keeps the smallest pool and the limit of a day with several servers at once', async () => {
      const ids = await list(31);
      await agreedOn(ids.slice(0, 4));
      await Promise.all([run(), run(), run(), run()]);
      expect(await states()).toEqual(['fixed', 'person', 'person', 'person']);
      await s()`DELETE FROM harness.doubt_checks`;
      const more = await list(10);
      await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state, repaired_at) SELECT 'x', 'bank', g::text, 't', 'd', now(), 'w', '', 'fine', now() FROM generate_series(1, ${FIXED_PER_DAY - 1}::int) g`;
      await agreedOn(more.slice(0, 4));
      await Promise.all([run(), run(), run(), run()]);
      expect((await states()).filter((x) => x !== 'fine')).toEqual(['fixed', 'wrong', 'wrong', 'wrong']);
    }, 30_000);

    it('stops when it is switched off, or marked as good, while it waits for its turn', async () => {
      const ids = await list(33);
      const other = postgres(url!, { max: 1 });
      const meanwhile = async (work: (tx: postgres.TransactionSql) => Promise<unknown>) => {
        let running: Promise<void> = Promise.resolve();
        await other.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtext('harness_doubt_repairs'))`;
          running = run();
          await new Promise((r) => { setTimeout(r, 400); });
          await work(tx);
        });
        await running;
      };
      await agreedOn(ids.slice(0, 1));
      await meanwhile((tx) => tx`UPDATE harness.policies SET value = 'false' WHERE key = 'doubts.on'`);
      expect(await states()).toEqual(['wrong']);
      await set('doubts.on', true);
      await meanwhile((tx) => tx`INSERT INTO harness.content_marks (game, shelf, item_id, mark, member, member_id) SELECT 'daily-challenges', 'types', ${ids[0]!}, 'good', 'doubt test', 'm1'`);
      expect(await states()).toEqual(['person']);
      expect(await live(ids[0]!)).toBe('published');
      await other.end();
    }, 20_000);

    it('leaves a puzzle somebody has today until the day is over', async () => {
      const [id] = await list(31);
      await agreedOn([id!]);
      h.guest.mockResolvedValue([id!]);
      await run();
      expect(await only()).toMatchObject({ state: 'wrong', note: expect.stringContaining('daily puzzles') });
      h.guest.mockResolvedValue([]);
      const [u] = await s()<J[]>`INSERT INTO users (nickname) VALUES ('doubt test') RETURNING id`;
      await s()`INSERT INTO daily_challenge_served_questions (user_id, question_id, answer_keys) VALUES (${u!.id}, ${id!}, '{}')`;
      await run();
      expect(await live(id!)).toBe('published');
      await s()`UPDATE harness.doubt_checks SET round_at = now() - interval '8 days'`;
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('every day') });
      await s()`UPDATE harness.doubt_checks SET state = 'wrong', round_at = now()`;
      await s()`UPDATE daily_challenge_served_questions SET served_at = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 second' WHERE user_id = ${u!.id}`;
      await run();
      expect(await live(id!)).toBe('archived');
      await s()`DELETE FROM users WHERE id = ${u!.id}`;
    });

    it('counts what players get: in each partner game, and in each language', async () => {
      const ids = await list(40);
      await s()`INSERT INTO partner_content_pool (partner_slug, game_id, question_id, source, active) SELECT 'doubt', 'countdown', id, 'bank_copy', true FROM questions WHERE category_id = ${CAT} LIMIT 30`;
      const [{ id }] = await s()<[{ id: string }]>`SELECT question_id AS id FROM partner_content_pool WHERE partner_slug = 'doubt' LIMIT 1`;
      await agreedOn([id]);
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 30 questions of this partner game/) });
      await s()`DELETE FROM partner_content_pool WHERE partner_slug = 'doubt'`;
      await s()`UPDATE questions SET prompt = prompt - 'ka' WHERE id = ANY(${ids.filter((x) => x !== id).slice(0, 12)}::uuid[])`;
      await s()`UPDATE harness.doubt_checks SET state = 'wrong'`;
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 28 questions of this kind/) });
      // The daily game asks one category only, and this one is not of it.
      await s()`UPDATE questions SET prompt = prompt || '{"ka": "k"}' WHERE category_id = ${CAT}`;
      const [before] = await s()<J[]>`SELECT settings FROM daily_challenge_configs WHERE challenge_type = 'countdown'`;
      await s()`INSERT INTO daily_challenge_configs (challenge_type, sort_order, settings) VALUES ('countdown', 1, ${s().json({ categoryIds: ['7e7e7e7e-7777-4777-8777-7777777d7d7d'] })}) ON CONFLICT (challenge_type) DO UPDATE SET settings = EXCLUDED.settings`;
      await s()`UPDATE harness.doubt_checks SET state = 'wrong'`;
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 0 questions of this kind/) });
      await (before ? s()`UPDATE daily_challenge_configs SET settings = ${s().json(before.settings)} WHERE challenge_type = 'countdown'` : s()`DELETE FROM daily_challenge_configs WHERE challenge_type = 'countdown'`);
    });

    it('counts the rounds of friends as a player picks them: how hard and which league together, without those of past days', async () => {
      const put = (from: number, n: number, difficulty: string, tags: string[]) => s()`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, tags, payload) SELECT 'conexiones', 'doubt-' || g, ${difficulty}, 'doubt-' || g, ${tags}::text[], ${s().json({ groups: [{ label: L('Mayors'), players: ['Ollo', 'Pim'] }] } as never)} FROM generate_series(${from}::int, ${from + n - 1}::int) g`;
      await put(1, 12, 'easy', ['moon']);
      await put(101, 40, 'medium', ['moon']);
      await put(201, 40, 'easy', ['sun']);
      await put(301, 40, 'easy', ['moon', 'day:2031-01-01']);
      const whole = (await readWhole(s() as never, 'conexiones', 'room', 'conexiones:doubt-1'))!;
      await s()`INSERT INTO harness.doubt_checks (game, shelf, item_id, title, doubt, read_at, words, item, state) VALUES ('conexiones', 'room', 'conexiones:doubt-1', 't', 'd', now(), 'w', ${wholeText(whole)}, 'wrong')`;
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 12 rounds/) });
      await put(401, 30, 'easy', ['moon']);
      await s()`UPDATE harness.doubt_checks SET state = 'wrong'`;
      await run();
      expect(await only()).toMatchObject({ state: 'fixed' });
    });

    it('counts true and false statements apart, and leaves kinds whose puzzles of the day it cannot see to a person', async () => {
      const ids = await list(45);
      const as = (type: string, some: readonly string[], payload: J) => s().begin(async (tx) => {
        await tx`UPDATE questions SET type = ${type} WHERE id = ANY(${some as string[]}::uuid[])`;
        await tx`UPDATE question_payloads SET payload = ${tx.json(payload as never)} WHERE question_id = ANY(${some as string[]}::uuid[])`;
      });
      const says = (yes: boolean) => ({ type: 'true_false', options: [{ id: 'a', text: L('True'), is_correct: yes }, { id: 'b', text: L('False'), is_correct: !yes }] });
      await as('true_false', ids, says(true));
      await as('true_false', ids.slice(0, 12), says(false));
      await agreedOn([ids[0]!]);
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 12 questions of this kind/) });
      await s()`DELETE FROM harness.doubt_checks`;
      await as('missing_xi', ids, { type: 'missing_xi' });
      await agreedOn([ids[0]!]);
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('whose puzzle it is today') });
      expect(await live(ids[0]!)).toBe('published');
      await read('daily-challenges', 'types', ids[0]!);
      await s()`UPDATE harness.doubt_checks c SET read_at = r.read_at FROM harness.quality_readings r WHERE r.item_id = c.item_id`;
      expect((await doubtChecker.status()).person).toMatchObject([{ state: 'person', canOut: false }]);
      await expect(doubtChecker.decide((await only()).id, { action: 'out' }, 'Tova')).rejects.toThrow(/by hand/);
      // Too short for the daily game: they are no spares.
      await s()`DELETE FROM harness.doubt_checks`;
      const items = (n: number) => ({ type: 'put_in_order', items: Array.from({ length: n }, (_, i) => ({ id: `i${i}` })) });
      await as('put_in_order', ids, items(2));
      await as('put_in_order', ids.slice(0, 14), items(8));
      const [had] = await s()<J[]>`SELECT settings FROM daily_challenge_configs WHERE challenge_type = 'putInOrder'`;
      await s()`INSERT INTO daily_challenge_configs (challenge_type, sort_order, settings) VALUES ('putInOrder', 1, ${s().json({ categoryIds: [], itemsPerRound: 4 })}) ON CONFLICT (challenge_type) DO UPDATE SET settings = EXCLUDED.settings`;
      await agreedOn([ids[0]!]);
      await run();
      expect(await only()).toMatchObject({ state: 'person', note: expect.stringMatching(/Only 14 questions of this kind/) });
      await (had ? s()`UPDATE daily_challenge_configs SET settings = ${s().json(had.settings)} WHERE challenge_type = 'putInOrder'` : s()`DELETE FROM daily_challenge_configs WHERE challenge_type = 'putInOrder'`);
    });
  });

  it('takes nothing out when no page that says so could be opened, and asks a person', async () => {
    const [id] = await list(31);
    const unread = { ...WRONG, links: FINE.links };
    await read('daily-challenges', 'types', id!);
    await run(); await both(WRONG, unread); await run();
    expect(await only()).toMatchObject({ state: 'checking', round: 2 });
    await reply(WRONG, unread); await run();
    expect(await only()).toMatchObject({ state: 'person', note: expect.stringContaining('open a page') });
    expect(await live(id!)).toBe('published');
  });

  it('takes no answer that is not whole', async () => {
    const [id] = await list();
    await read('daily-challenges', 'types', id!);
    await run();
    const [job] = await jobs();
    for (const bad of [{ ...WRONG, fault: 'none' }, { ...WRONG, out: 'Pim' }, { ...WRONG, links: ['https://mossford.example'] }, { verdict: 'fine' }, { ...FINE, more: 1 }, { ...WRONG, fault: 'missing' }, { ...WRONG, out: [['Pim']] }, { ...WRONG, add: [['Pell']] }, { ...WRONG, add: [[]] }, { ...WRONG, add: ['Pell', ['Dru']] }]) expect(await answer(job!, bad)).toBe(false);
    expect(await answer(job!, WRONG)).toBe(true);
  });

  // The page of an editor who is no admin (harness.editor-pages.ts).
  describe('an editor with the right to doubtful answers', () => {
    const TATO = { id: '7a7a7a7a-7777-4777-8777-77777777ed01', name: 'Moss Tato', isAdmin: false }, OTHER = { id: '7a7a7a7a-7777-4777-8777-77777777ed02', name: 'Moss Other', isAdmin: false };
    const page = () => editorPages.answers(TATO);
    const stored = async () => { const { updated_at: _at, ...c } = await only(); return c; };
    /** One the two AIs could not settle. */
    async function waits(others = 0): Promise<string> {
      const [id] = await list(1 + others);
      await read('daily-challenges', 'types', id!);
      await run(); await both(UNSURE, UNSURE); await run(); await both(UNSURE, UNSURE); await run();
      expect(await only()).toMatchObject({ state: 'person' });
      return id!;
    }
    const REF = (n: number) => n.toString(16).padStart(16, '0');
    const refuse = (n: number, over: J = {}) => s()`INSERT INTO harness.refused_answers ${s()({ id: REF(n), day: '2030-01-02', game: 'pebble-toss', question: 'Mossford × Fernland', answer: `Ollo Brindle ${n}`, players: 7, verdict: 'right', reason: 'Two sources', cause: '', action: '', owner: 'person', state: 'held', ...over } as never)}`;
    const refused = async (n: number) => (await s()<J[]>`SELECT state, decided, state_by FROM harness.refused_answers WHERE id = ${REF(n)}`)[0]!;
    beforeEach(async () => { await s()`DELETE FROM harness.editor_decisions`; await s()`DELETE FROM harness.refused_answers`; });
    afterAll(async () => { if (url) { await s()`DELETE FROM harness.editor_decisions`; await s()`DELETE FROM harness.refused_answers`; } });

    it('says that a question is right, wrong or not clear, under their name, and takes each back', async () => {
      const id = await waits(30), before = await stored(), doubt = await doubtOf(id);
      const { id: check } = await only();
      const undo = async () => editorPages.undo('answers', (await page()).last!.id, TATO);
      expect(await page()).toMatchObject({ total: 1, last: null, doubts: [{ id: check, canOut: true }] });
      // Right: the doubt is closed.
      await editorPages.decideDoubt(check, { word: 'yes' }, TATO);
      expect([await only(), await doubtOf(id), await page()]).toMatchObject([{ state: 'fine', decided_by: 'Moss Tato' }, '', { total: 0, doubts: [], last: { word: 'yes' } }]);
      await undo();
      expect([await stored(), await doubtOf(id), (await page()).total]).toEqual([before, doubt, 1]);
      // Wrong: it leaves the game, and comes back.
      await editorPages.decideDoubt(check, { word: 'no' }, TATO);
      expect([await only(), await live(id)]).toMatchObject([{ state: 'fixed', decided_by: 'Moss Tato' }, 'archived']);
      await undo();
      expect([await live(id), await doubtOf(id), await only()]).toMatchObject(['published', doubt, { state: 'person', decided_by: null, note: before.note }]);
      // Not sure: it stays with the team, who read that; off this list.
      await editorPages.decideDoubt(check, { word: 'unsure' }, TATO);
      expect([(await doubtChecker.status()).person, (await page()).total]).toMatchObject([[{ id: check, note: `Moss Tato is not sure. ${before.note}` }], 0]);
      await undo();
      expect([(await only()).note, (await page()).total]).toEqual([before.note, 1]);
    });

    it('leaves with the team what cannot leave the game, and takes that back too', async () => {
      await waits();
      const { id: check, note } = await only();
      // One question is all this game has.
      expect((await editorPages.decideDoubt(check, { word: 'no' }, TATO)).note).toMatch(/too few|Only/i);
      expect([await only(), (await page()).total]).toMatchObject([{ state: 'person', decided_by: 'Moss Tato' }, 0]);
      await editorPages.undo('answers', (await page()).last!.id, TATO);
      expect([await only(), (await page()).total]).toMatchObject([{ state: 'person', decided_by: null, note }, 1]);
    });

    it('tells the team what no program can correct, and never sees the Monday show', async () => {
      await waits();
      await s()`UPDATE harness.doubt_checks SET shelf = 'goals', game = 'guess-the-goal'`; await s()`UPDATE harness.quality_readings SET shelf = 'goals', game = 'guess-the-goal'`;
      const { id: check, note } = await only();
      expect((await page()).doubts).toMatchObject([{ id: check, canOut: false }]);
      expect(await editorPages.decideDoubt(check, { word: 'no' }, TATO)).toEqual({ note: 'Moss Tato says it is wrong. It has to be corrected by hand.' });
      expect([await only(), (await page()).total]).toMatchObject([{ state: 'person', decided_by: null, note: `Moss Tato says it is wrong. It has to be corrected by hand. ${note}` }, 0]);
      await editorPages.undo('answers', (await page()).last!.id, TATO);
      const day = `${inDays(9)}:1`;
      await s()`UPDATE harness.doubt_checks SET shelf = 'show', game = 'orshabatoba', item_id = ${day}`; await s()`UPDATE harness.quality_readings SET shelf = 'show', game = 'orshabatoba', item_id = ${day}`;
      expect((await doubtChecker.status()).person).toHaveLength(1);
      expect(await page()).toMatchObject({ total: 0, doubts: [] });
      await expect(editorPages.decideDoubt(check, { word: 'yes' }, TATO)).rejects.toThrow('Somebody decided it meanwhile');
      expect((await only()).state).toBe('person');
    });

    it('shows the refused answers that wait for a person, without how many typed them, and a yes, a no and a not sure can be taken back', async () => {
      await refuse(1); await refuse(2, { verdict: 'unsure', state: 'found', owner: '' });
      // Wrong, somebody's already, a program's, in the game, and one no game knows.
      await refuse(3, { verdict: 'wrong', state: 'rejected' }); await refuse(4, { state_by: 'Tova' }); await refuse(5, { owner: 'Spelling list' }); await refuse(6, { state: 'added' }); await refuse(7, { action: 'He is not in the games’ own list yet.' });
      const { refused: shown, total } = await page();
      expect([shown.map((a) => a.id), total]).toEqual([[REF(1), REF(2)], 2]);
      expect(Object.keys(shown[0]!).sort()).toEqual(['action', 'answer', 'game', 'id', 'question', 'reason', 'state', 'verdict']);
      for (const [word, state] of [['yes', 'ready'], ['no', 'held'], ['unsure', 'held']] as const) {
        await editorPages.decideRefused(REF(1), { word }, TATO);
        expect([await refused(1), (await page()).refused.map((a) => a.id)], word).toEqual([word === 'unsure' ? { state, decided: null, state_by: null } : { state, decided: state, state_by: 'Moss Tato' }, [REF(2)]]);
        expect((await page()).last).toMatchObject({ word, title: 'Ollo Brindle 1' });
        await editorPages.undo('answers', (await page()).last!.id, TATO);
        expect([await refused(1), (await page()).total], word).toEqual([{ state: 'held', decided: null, state_by: null }, 2]);
      }
      // The night has put it in the game: too late.
      await editorPages.decideRefused(REF(1), { word: 'yes' }, TATO);
      await s()`UPDATE harness.refused_answers SET state = 'added', state_at = now() WHERE id = ${REF(1)}`;
      await expect(editorPages.undo('answers', (await page()).last!.id, TATO)).rejects.toThrow('Somebody worked on this since');
      expect((await page()).last).toMatchObject({ changed: true });
      // Not theirs to decide at all.
      for (const n of [3, 4, 5, 6, 7]) await expect(editorPages.decideRefused(REF(n), { word: 'yes' }, TATO), String(n)).rejects.toThrow('Somebody decided it meanwhile');
    });

    it('leaves nothing behind when a decision or taking it back fails half way, whatever it had done by then', async () => {
      const id = await waits(30), { id: check } = await only(), before = await only();
      await refuse(1);
      const said = () => s()<J[]>`SELECT word, undone_at FROM harness.editor_decisions ORDER BY decided_at`;
      const breaks = vi.spyOn(doubtChecker, 'reads').mockRejectedValueOnce(new Error('the line went dead'));
      // By then the question had left the game.
      await expect(editorPages.decideDoubt(check, { word: 'no' }, TATO)).rejects.toThrow('the line went dead');
      expect([await only(), await live(id), await said(), (await page()).total]).toEqual([before, 'published', [], 2]);
      breaks.mockRestore();
      // Nobody has to clean up: it can be decided at once.
      await editorPages.decideDoubt(check, { word: 'no' }, TATO);
      const left = await only(), real = doubtChecker.putBackIn;
      vi.spyOn(doubtChecker, 'putBackIn').mockImplementationOnce(async (...a) => { await real(...a); throw new Error('the line went dead'); });
      await expect(editorPages.undo('answers', (await page()).last!.id, TATO)).rejects.toThrow('the line went dead');
      expect([await only(), await live(id), await said()]).toEqual([left, 'archived', [{ word: 'no', undone_at: null }]]);
      expect((await page()).last).toMatchObject({ word: 'no', changed: false });
      await editorPages.undo('answers', (await page()).last!.id, TATO);
      expect([await live(id), (await only()).state]).toEqual(['published', 'person']);
    });

    it('gives an item to the next one only when it is back', async () => {
      await refuse(1);
      await editorPages.decideRefused(REF(1), { word: 'yes' }, TATO);
      const real = refusedAnswers.putBackIn;
      let meanwhile = '';
      vi.spyOn(refusedAnswers, 'putBackIn').mockImplementationOnce(async (...a) => {
        await real(...a);
        // It is back, and not yet for others: whoever wants it now is told, and nothing of theirs is written.
        meanwhile = await editorPages.decideRefused(REF(1), { word: 'no' }, OTHER).then(() => 'decided', (e: Error) => e.message);
      });
      await editorPages.undo('answers', (await page()).last!.id, TATO);
      expect([meanwhile, await refused(1), (await page()).last]).toEqual([expect.stringContaining('meanwhile'), { state: 'held', decided: null, state_by: null }, null]);
      await editorPages.decideRefused(REF(1), { word: 'no' }, OTHER);
      expect(await refused(1)).toEqual({ state: 'held', decided: 'held', state_by: 'Moss Other' });
    });

    it('takes nothing back that somebody worked on since: the doubt, its question, or the answer', async () => {
      const id = await waits(30), { id: check } = await only();
      const work: Array<[string, 'yes' | 'no' | 'unsure', () => PromiseLike<unknown>]> = [
        ['the team put it back', 'no', () => doubtChecker.decide(check, { action: 'undo' }, 'Tova')],
        ['the question was corrected', 'yes', () => s()`UPDATE question_payloads SET payload = jsonb_set(payload, '{answer_groups,0,display,en}', '"Ollo Brindle the Elder"') WHERE question_id = ${id}`],
        ['a note was written', 'unsure', () => s()`UPDATE harness.doubt_checks SET note = 'Tova looks at it'`],
        ['it was read again', 'yes', () => s()`UPDATE harness.quality_readings SET verdict = verdict`],
      ];
      for (const [what, word, change] of work) {
        await editorPages.decideDoubt(check, { word }, TATO);
        const last = (await page()).last!;
        expect(last.changed, what).toBe(false);
        await change();
        const now = await only();
        expect((await page()).last, what).toMatchObject({ id: last.id, changed: true });
        await expect(editorPages.undo('answers', last.id, TATO), what).rejects.toThrow('Somebody worked on this since. Ask the team.');
        expect(await only(), what).toEqual(now);
        // The next one: as if nobody had said anything.
        await s()`DELETE FROM harness.editor_decisions`;
        await s()`UPDATE harness.doubt_checks SET state = 'person', decided_by = NULL, fix = NULL, note = 'Asked twice.'`; await s()`UPDATE harness.quality_readings SET doubt = 'Pim Dovarel was never mayor.'`; await s()`UPDATE questions SET status = 'published' WHERE id = ${id}`;
      }
      await refuse(1); await editorPages.decideRefused(REF(1), { word: 'unsure' }, TATO);
      await refusedAnswers.decideAs(REF(1), { state: 'held' }, 'Tova');
      await expect(editorPages.undo('answers', (await page()).last!.id, TATO)).rejects.toThrow('Ask the team');
      expect(await refused(1)).toMatchObject({ state: 'held', state_by: 'Tova' });
    });

    it('gives back what somebody of the team had said before, not only the note', async () => {
      await waits(30);
      const fix = { way: 'rows', rows: [{ table: 'room_pool', key: ['x', 'y'], before: 'a', after: 'b' }] };
      await s()`UPDATE harness.doubt_checks SET decided_by = 'Tova', note = 'Tova says it is wrong, and no program could change it.', fix = ${s().json(fix as never)}`;
      const before = await stored(), { id: check } = await only();
      for (const word of ['yes', 'no', 'unsure'] as const) {
        await editorPages.decideDoubt(check, { word }, TATO);
        await editorPages.undo('answers', (await page()).last!.id, TATO);
        expect(await stored(), word).toEqual(before);
      }
    });

    it('leaves a day that has to be made again to the next round, which takes minutes, and that can be taken back until then', async () => {
      await waits();
      const day = inDays(9);
      const stand = topDay(day, 'doubt-release', { key: 'moss-ten', list: { kind: 'player' as const, tier: 'medium' as const, title: L('Invented ten of Mossford') as never, note: null, asOf: null, slots: Array.from({ length: 10 }, (_, k) => ({ eid: `doubt-man-${k}`, figure: { value: 40 - k, unit: 'goals' as const } })) } });
      await s()`INSERT INTO tenable_days (day, number, content_version, list) VALUES (${day}, ${stand.number}, ${stand.contentVersion}, ${s().json(stand.content as never)})`;
      h.remake.planDays.mockResolvedValue({ plan: { days: [] }, skipped: new Map() });
      await s()`UPDATE harness.doubt_checks SET shelf = 'days', game = 'tenable', item_id = ${`${day}:0`}`; await s()`UPDATE harness.quality_readings SET shelf = 'days', game = 'tenable', item_id = ${`${day}:0`}`;
      const whole = await readWhole(s() as never, 'tenable', 'days', `${day}:0`);
      expect(whole).toBeTruthy();
      await s()`UPDATE harness.doubt_checks SET item = ${wholeText(whole!)}`;
      const before = await stored(), { id: check } = await only();
      expect(await editorPages.decideDoubt(check, { word: 'no' }, TATO)).toEqual({ note: 'Moss Tato says it is wrong.' });
      expect(await only()).toMatchObject({ state: 'wrong', decided_by: 'Moss Tato', fix: null });
      expect(h.remake.planDays).not.toHaveBeenCalled();
      await editorPages.undo('answers', (await page()).last!.id, TATO);
      expect(await stored()).toEqual(before);
      // The next round begins with one that stands, and from then on it is not to be taken back.
      await editorPages.decideDoubt(check, { word: 'no' }, TATO);
      await run();
      expect(h.remake.planDays).toHaveBeenCalled();
      expect((await page()).last).toMatchObject({ word: 'no', changed: true });
    });

    it('of two who decide at once one is told, whoever the other is', async () => {
      const id = await waits(), { id: check } = await only();
      const told = async (work: Array<Promise<unknown>>) => { const all = await Promise.allSettled(work); expect(all.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']); expect((all.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason.message).toMatch(/meanwhile/); };
      await told([editorPages.decideDoubt(check, { word: 'yes' }, TATO), editorPages.decideDoubt(check, { word: 'no' }, OTHER)]);
      await refuse(1); await told([editorPages.decideRefused(REF(1), { word: 'yes' }, TATO), editorPages.decideRefused(REF(1), { word: 'unsure' }, OTHER)]);
      // Somebody of the team, on the whole page.
      await refuse(2); await refusedAnswers.decideAs(REF(2), { state: 'held' }, 'Tova');
      await expect(editorPages.decideRefused(REF(2), { word: 'yes' }, TATO)).rejects.toThrow('meanwhile');
      // Also in the moment between the look and the word.
      vi.spyOn(refusedAnswers, 'waitingOne').mockResolvedValueOnce({ id: REF(2), answer: 'Ollo Brindle 2', state: 'held' } as never);
      await expect(editorPages.decideRefused(REF(2), { word: 'yes' }, TATO)).rejects.toThrow('meanwhile');
      expect(await refused(2)).toMatchObject({ state: 'held', state_by: 'Tova' });
      expect(await s()`SELECT 1 FROM harness.editor_decisions WHERE item_id = ${REF(2)}`).toHaveLength(0);
      expect(['published', 'archived']).toContain(await live(id));
    });
  });
});
