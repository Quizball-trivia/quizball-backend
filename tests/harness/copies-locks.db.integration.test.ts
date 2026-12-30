import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Whoever changes bank questions takes Kick Off's publish lock before any question, on real Postgres. Invented questions only.
 *   COPIES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_copies
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.COPIES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 6, onnotice: () => undefined });
const { agentsRepo } = await import('../../src/modules/agents/agents.repo.js');
const { agentsService } = await import('../../src/modules/agents/agents.service.js');
const { addFromBank } = await import('../../src/modules/harness/harness.bank-add.js');
const { questionChecker, takeOffDoubted } = await import('../../src/modules/harness/harness.question-checker.js');
const { questionsRepo } = await import('../../src/modules/questions/questions.repo.js');
const { bankChange, contentHash, englishHash, isOldText, kickOffPoolId } = await import('../../src/modules/room/content-checks.js');

type Text = Record<string, string>;
const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const OWN: Record<string, string> = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const L = (en: string): Text => Object.fromEntries(LANGS.map((l) => [l, OWN[l] ? `${OWN[l]} “${en}”` : en]));
const CAT = '6c6c6c6c-6666-4666-8666-66666666c6c6';
const OPTIONS = ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'];
const category = { id: CAT, name: L('Moon'), imageUrl: null, icon: null };

describe('whether a pool file is from before a correction', () => {
  const now = { prompt: L('Which moon club won cup 1 in 2041?'), options: OPTIONS.map(L), correctIndex: 2 };
  const before = { prompt: L('Which moon club won cup 1?'), options: OPTIONS.map(L), correctIndex: 1 };
  it('tells an old English or an old right answer by the bank, also when nobody wrote a correction down', () => {
    expect([isOldText(before, now, now, false), isOldText({ ...now, correctIndex: 1 }, now, now, false), isOldText(now, now, now, false)]).toEqual([true, true, false]);
    // The copy is the one that is behind: the file brings what the bank says.
    expect(isOldText(now, before, now, false)).toBe(false);
    // Neither is as the bank: the copy asks something of its own, and the file is as good as any.
    expect(isOldText(before, before, now, false)).toBe(false);
    expect([isOldText({ prompt: now.prompt, value: 7 }, { prompt: now.prompt, value: 9 }, { prompt: now.prompt, value: 9 }, false), isOldText({ prompt: now.prompt, value: 9 }, { prompt: now.prompt, value: 9 }, { prompt: now.prompt, value: 9 }, false)]).toEqual([true, false]);
  });
  it('lets a file bring better translations, but not over a corrected one', () => {
    const file = { ...now, prompt: { ...now.prompt, ka: 'მთვარე სხვა' } };
    expect([isOldText(file, now, now, false), isOldText(file, now, now, true), isOldText(now, now, now, true)]).toEqual([false, true, false]);
    // Built after the correction, with a text the copy keeps apart from the bank's.
    const copy = { ...now, prompt: { ...now.prompt, es: 'su texto' } };
    expect([isOldText(copy, copy, now, true), isOldText(now, copy, now, true)]).toEqual([false, false]);
  });
});

describe.skipIf(!url)('one order of locks for every change of the bank, on real Postgres', () => {
  afterAll(async () => { await db.sql?.end(); });
  // (The agents' own tables come from their own repository: the columns read here.)
  beforeAll(async () => {
    await db.sql`CREATE SCHEMA IF NOT EXISTS agents`;
    await db.sql`CREATE TABLE IF NOT EXISTS agents.jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text, status text, params jsonb)`;
    await db.sql`CREATE TABLE IF NOT EXISTS agents.tasks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid, published_question_id uuid)`;
  });
  beforeEach(async () => {
    for (const t of ['content_checks', 'content_quality', 'content_changes', "room_pool WHERE game = 'zone_match'", 'agents.tasks', 'agents.jobs']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM questions WHERE category_id = ${CAT}::uuid`;
    await db.sql`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}::uuid, 'moon-locks', ${db.sql.json(L('Moon'))}, true) ON CONFLICT (id) DO NOTHING`;
  });
  const payload = (right = 1) => ({ type: 'mcq_single', options: OPTIONS.map((o, i) => ({ id: String(i), text: L(o), is_correct: i === right })) });
  async function make(en: string, status = 'published', withCopy = true) {
    let id = randomUUID();
    // (Not one that practice deals.)
    while (/^[0-3]/.test(createHash('md5').update(id).digest('hex'))) id = randomUUID();
    await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CAT}::uuid, 'mcq_single', 'easy', ${status}, ${db.sql.json(L(en))})`;
    await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json(payload())})`;
    const [{ zq }] = await db.sql<Array<{ zq: string }>>`SELECT ${kickOffPoolId(db.sql`${id}::uuid`)} AS zq`;
    if (withCopy) await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', ${zq}, 'easy', ${zq}, ${db.sql.json({ id: zq, category, prompt: L(en), options: OPTIONS.map(L), correctIndex: 1 } as never)}, ARRAY['mcq'])`;
    return { id, zq };
  }
  const statusOf = async (id: string) => (await db.sql<Array<{ status: string }>>`SELECT status FROM questions WHERE id = ${id}::uuid`)[0]!.status;
  const enabled = async (zq: string) => (await db.sql<Array<{ enabled: boolean }>>`SELECT enabled FROM room_pool WHERE item_id = ${zq}`)[0]!.enabled;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const code = (e: unknown) => (e as { code?: string }).code;
  /** As every checker works: the publish lock, then the question. */
  const checker = (id: string) => db.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`; await wait(250);
    await tx`SELECT 1 FROM questions WHERE id = ${id}::uuid FOR NO KEY UPDATE`; await wait(50);
    return 'done';
  }).catch(code);

  it('waits behind a checker instead of meeting it, whoever changes a question', async () => {
    const q = await make('Which moon club won cup 1?');
    for (const change of [
      () => questionsRepo.updateStatus(q.id, 'archived'), () => questionsRepo.update(q.id, { categoryId: CAT, prompt: L('Which moon club won cup 2?') as never }), () => questionsRepo.updatePayload(q.id, payload(2) as never),
      () => questionsRepo.updateWithPayload(q.id, { status: 'published' }, payload(3) as never), () => questionsRepo.archiveByCategoryId(CAT), () => questionsRepo.delete(q.id),
    ]) {
      const ended: string[] = [];
      const first = checker(q.id).then((r) => { ended.push(String(r)); });
      await wait(50);
      await change().then(() => { ended.push('changed'); });
      await first;
      expect(ended).toEqual(['done', 'changed']);
    }
  });

  it('does a change again that Postgres undid, three times at most, and nothing else', async () => {
    let tries = 0;
    const undone = (until: number) => bankChange(async () => { tries += 1; if (tries < until) throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); return tries; });
    expect(await undone(3)).toBe(3);
    tries = 0; await expect(undone(9)).rejects.toMatchObject({ code: '40P01' }); expect(tries).toBe(3);
    tries = 0; await expect(bankChange(async () => { tries += 1; throw new Error('other'); })).rejects.toThrow('other'); expect(tries).toBe(1);
  });

  it('the bulk load holds no question while it waits for the locks, and leaves out what was edited meanwhile', async () => {
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('zone_match', 'live-0', 'easy', 'fp-0', ${db.sql.json({ id: 'live-0', category, prompt: L('Which moon club won the Tin Cup?'), options: OPTIONS.map(L), correctIndex: 1 })}, ARRAY['mcq'])`;
    const [stays, edited] = [await make('Which quartz keeper saved the Nebula Shield?', 'published', false), await make('Who lifted the zephyr trophy after beating Nova Rangers?', 'published', false)];
    for (const [q, en] of [[stays, 'Which quartz keeper saved the Nebula Shield?'], [edited, 'Who lifted the zephyr trophy after beating Nova Rangers?']] as const) {
      const of = { id: q.zq, category, prompt: L(en), options: OPTIONS.map(L), correctIndex: 1 };
      await db.sql`INSERT INTO content_quality (game, item_id, text_hash, verdict, models) VALUES ('zone_match', ${q.zq}, ${englishHash(of)}, 'good', ARRAY['a', 'b'])`;
      for (const c of ['fable', 'gpt-pages']) await db.sql`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how) VALUES ('zone_match', ${q.zq}, ${c}, 'm', ${contentHash(of)}, 'ok', 'known')`;
    }
    let holds!: () => void; const held = new Promise<void>((r) => { holds = r; });
    // It has the lock, and only then goes for a question the load has read already.
    const correction = db.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('zone_match:publish'))`; holds(); await wait(400);
      await tx`UPDATE questions SET prompt = prompt || '{"es": "otra"}' WHERE id = ${edited.id}::uuid`;
      return 'done';
    }).catch(code);
    await held;
    const load = db.sql.begin((tx) => addFromBank(tx as never, { run: '20270101-test' })).then((r) => r.categories, code);
    expect(await correction).toBe('done');
    expect(await load).toEqual([expect.objectContaining({ added: 1 })]);
    expect((await db.sql`SELECT item_id FROM room_pool WHERE game = 'zone_match' AND enabled AND item_id LIKE 'zq-%'`).map((r) => r.item_id)).toEqual([stays.zq]);
  });

  describe('a draft of the agents', () => {
    async function draft(en: string) {
      const q = await make(en, 'draft', false);
      const [job] = await db.sql<Array<{ id: string }>>`INSERT INTO agents.jobs (type, status, params) VALUES ('daily_challenge', 'done', '{}') RETURNING id`;
      await db.sql`INSERT INTO agents.tasks (job_id, published_question_id) VALUES (${job!.id}, ${q.id}::uuid)`;
      return q;
    }
    const readsAs = async (id: string) => (await db.sql<Array<{ es: string }>>`SELECT prompt->>'es' AS es FROM questions WHERE id = ${id}::uuid`)[0]!.es;

    it('is published as it was read', async () => {
      const q = await draft('Which moon club won cup 3?');
      await agentsService.approveQuestion(q.id);
      expect(await statusOf(q.id)).toBe('published');
      await expect(agentsService.approveQuestion(q.id)).rejects.toThrow('already reviewed');
    });

    it.each(['the question', 'its answers', 'its answers alone, by a script'])('is not published when %s changed after it was checked', async (what) => {
      const q = await draft('Which moon club won cup 4?');
      const own = agentsRepo.draftAsRead;
      const late = vi.spyOn(agentsRepo, 'draftAsRead').mockImplementation(async (id) => {
        const read = await own.call(agentsRepo, id);
        if (what === 'the question') await agentsService.updateReviewQuestion(q.id, { prompt: L('Which moon club lost cup 4?') as never });
        else if (what === 'its answers') await agentsService.updateReviewQuestion(q.id, { payload: payload(3) });
        else await db.sql`UPDATE question_payloads SET payload = ${db.sql.json(payload(3))} WHERE question_id = ${q.id}::uuid`;
        return read;
      });
      await expect(agentsService.approveQuestion(q.id)).rejects.toThrow('changed or reviewed while you approved it');
      late.mockRestore();
      expect(await statusOf(q.id)).toBe('draft');
      await agentsService.approveQuestion(q.id);
      expect(await statusOf(q.id)).toBe('published');
    });

    it('is not edited once it is published, and a half edit is none', async () => {
      const q = await draft('Which moon club won cup 5?');
      await agentsService.approveQuestion(q.id);
      await expect(agentsService.updateReviewQuestion(q.id, { prompt: { ...L('x'), es: 'tarde' } as never })).rejects.toThrow('already reviewed');
      expect(await readsAs(q.id)).toBe('Which moon club won cup 5?');
      await expect(agentsService.regenerateQuestion(q.id, null)).rejects.toThrow('already reviewed');
      const other = await draft('Which moon club won cup 6?');
      await expect(agentsRepo.updateQuestionContent(other.id, { ...L('x'), es: 'medio' } as never, 'null\u0000' as never)).rejects.toThrow();
      expect(await readsAs(other.id)).toBe('Which moon club won cup 6?');
    });

    it('takes its turn with the checkers', async () => {
      const q = await draft('Which moon club won cup 7?');
      const first = checker(q.id); await wait(50);
      await agentsService.approveQuestion(q.id);
      expect([await first, await statusOf(q.id)]).toEqual(['done', 'published']);
    });
  });

  describe('a copy the daily check had stopped, on the list a later release writes', () => {
    /** Both copies are off with their question: one went off with it, the other was stopped before and stands on a list of its own. */
    async function stopped(en: string, es?: string) {
      const q = await make(en);
      if (es) await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt,es}', to_jsonb(${es}::text)) WHERE item_id = ${q.zq}`;
      await db.sql.begin(async (tx) => { await tx`SELECT set_config('quizball.content_actor', 'daily check', true)`; await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE item_id = ${q.zq}`; });
      expect(await db.sql.begin((tx) => takeOffDoubted(tx as never, q.id, 'both said wrong'))).toBe('off');
      const version = (await db.sql`SELECT md5(payload::text) || '/' || extract(epoch FROM updated_at) AS v FROM room_pool WHERE item_id = ${q.zq}`)[0]!.v as string;
      await db.sql`UPDATE harness.question_watch SET off_with = off_with || ${db.sql.json({ stopped: [q.zq], copies: { [q.zq]: version } })}::jsonb WHERE question_id = ${q.id}::uuid`;
      return q;
    }
    it('comes back on a person’s word when it reads as the question, else it stays and says so; an undo leaves it off', async () => {
      const [same, other, undone] = [await stopped('Which moon club won cup 8?'), await stopped('Which moon club won cup 9?', 'otro texto'), await stopped('Which moon club won cup 10?')];
      expect(await questionChecker.putBack(same.id, 'Ada')).toEqual({ id: same.id, left: null });
      expect((await questionChecker.putBack(other.id, 'Ada')).left).toMatch(/its own check stopped it there, and it reads differently/);
      expect(await db.sql.begin((tx) => questionChecker.putBackIn(tx as never, undone.id, 'Ada', true))).toBeNull();
      expect([await enabled(same.zq), await enabled(other.zq), await enabled(undone.zq)]).toEqual([true, false, false]);
      // What stays off stays on its own list, where a server from before knows nothing of it.
      expect((await db.sql`SELECT off_with->'pool' AS pool, off_with->'stopped' AS stopped FROM harness.question_watch WHERE question_id = ${other.id}::uuid`)[0]).toEqual({ pool: [], stopped: [other.zq] });
    });
  });
});
