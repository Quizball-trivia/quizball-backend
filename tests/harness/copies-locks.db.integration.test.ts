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
const translator = vi.hoisted(() => ({ questions: vi.fn() }));
vi.mock('../../src/modules/questions/translation.provider.js', () => ({ getTranslationProvider: () => ({ isConfigured: () => true, translateQuestions: translator.questions, translateCategories: async () => [] }) }));
const url = process.env.COPIES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 6, onnotice: () => undefined });
const { agentsRepo } = await import('../../src/modules/agents/agents.repo.js');
const { agentsService } = await import('../../src/modules/agents/agents.service.js');
const { addFromBank } = await import('../../src/modules/harness/harness.bank-add.js');
const { questionChecker, takeOffDoubted } = await import('../../src/modules/harness/harness.question-checker.js');
const { questionsRepo } = await import('../../src/modules/questions/questions.repo.js');
const { questionsService } = await import('../../src/modules/questions/questions.service.js');
const { translationService, withLanguage } = await import('../../src/modules/questions/translation.service.js');
const { approveQuestionBodySchema } = await import('../../src/modules/agents/agents.schemas.js');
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
    await db.sql`ALTER TABLE agents.tasks ADD COLUMN IF NOT EXISTS verdicts jsonb, ADD COLUMN IF NOT EXISTS warnings jsonb`;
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

  it('changes one thing of a question and leaves the rest, its text too', async () => {
    const q = await make('Which moon club won cup 1?');
    const was = await questionsRepo.getById(q.id);
    expect(await questionsRepo.update(q.id, { difficulty: 'hard' })).toMatchObject({ difficulty: 'hard', prompt: was!.prompt, status: was!.status, category_id: was!.category_id });
  });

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

    it('is not approved when it is not what the person had on the screen, and is without a screen that says so', async () => {
      for (const what of ['question', 'answers'] as const) {
        const q = await draft(`Which moon club won the ${what} cup?`);
        const onScreen = async () => approveQuestionBodySchema.parse(JSON.parse(JSON.stringify({ seen: (await agentsService.reviewQueue()).groups.flatMap((g) => g.items).find((i) => i.id === q.id)!.seen }))).seen;
        const before = await onScreen();
        // Somebody else corrects it while the first one is still reading.
        await agentsService.updateReviewQuestion(q.id, what === 'question' ? { prompt: L('Which moon club lost the cup?') as never } : { payload: payload(3) });
        await expect(agentsService.approveQuestion(q.id, before)).rejects.toThrow('look at it again');
        expect(await statusOf(q.id)).toBe('draft');
        await agentsService.approveQuestion(q.id, await onScreen());
        expect(await statusOf(q.id)).toBe('published');
      }
      // Today's CMS sends nothing with it.
      expect([approveQuestionBodySchema.parse(undefined), approveQuestionBodySchema.parse({})]).toEqual([{}, {}]);
      expect(approveQuestionBodySchema.safeParse({ seen: { questionAt: 'yesterday', payloadAt: null } }).success).toBe(false);
      const old = await draft('Which moon club won the plain cup?');
      await agentsService.approveQuestion(old.id);
      expect(await statusOf(old.id)).toBe('published');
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

  describe('a question changed by somebody else in the meantime', () => {
    /** Something else happens between what the service read and what it writes. */
    const between = (work: () => Promise<unknown>) => {
      const own = questionsRepo.getById;
      return vi.spyOn(questionsRepo, 'getById').mockImplementationOnce(async (id) => { const read = await own.call(questionsRepo, id); await work(); return read; });
    };
    const promptOf = async (id: string) => (await db.sql<Array<{ en: string }>>`SELECT prompt->>'en' AS en FROM questions WHERE id = ${id}::uuid`)[0]!.en;
    const byScript = (id: string) => db.sql`UPDATE question_payloads SET payload = ${db.sql.json(payload(3))} WHERE question_id = ${id}::uuid`;

    it('does not go live by the ordinary route with answers nobody checked, and goes off all the same', async () => {
      const q = await make('Which moon club won cup 21?', 'draft');
      between(() => byScript(q.id));
      await expect(questionsService.updateStatus(q.id, 'published')).rejects.toThrow('changed by somebody else');
      expect(await statusOf(q.id)).toBe('draft');
      await questionsService.updateStatus(q.id, 'published');
      expect(await statusOf(q.id)).toBe('published');
      between(() => byScript(q.id));
      await questionsService.updateStatus(q.id, 'archived');
      expect(await statusOf(q.id)).toBe('archived');
    });

    it('keeps the other correction, whichever way it is edited', async () => {
      const q = await make('Which moon club won cup 22?');
      const edits = [{ prompt: L('Which moon club won cup 23?') as never }, { prompt: L('Which moon club won cup 23?') as never, payload: { ...payload(2), type: 'mcq_single' } as never }, { status: 'published' }];
      for (const edit of edits) {
        between(() => db.sql`UPDATE questions SET prompt = ${db.sql.json(L('Which moon club won the right cup?'))} WHERE id = ${q.id}::uuid`);
        await expect(questionsService.update(q.id, edit)).rejects.toThrow('changed by somebody else');
        expect(await promptOf(q.id)).toBe('Which moon club won the right cup?');
      }
      await questionsService.update(q.id, edits[0]!);
      expect(await promptOf(q.id)).toBe('Which moon club won cup 23?');
      // Published meanwhile: an edit that was read as one of a draft passed no check.
      const d = await make('Which moon club won cup 24?', 'draft');
      between(() => questionsRepo.updateStatus(d.id, 'published'));
      await expect(questionsService.update(d.id, { prompt: L('?') as never })).rejects.toThrow('changed by somebody else');
    });
  });

  describe('the Georgian of a question', () => {
    const noKa = (t: Text): Text => { const { ka: _, ...rest } = t; return rest; };
    async function untranslated(en: string, status = 'published') {
      const q = await make(en, status, false);
      await db.sql`UPDATE questions SET prompt = ${db.sql.json(noKa(L(en)))} WHERE id = ${q.id}::uuid`;
      await db.sql`UPDATE question_payloads SET payload = ${db.sql.json({ ...payload(), note: { kept: [1] }, options: payload().options.map((o) => ({ ...o, text: noKa(o.text), extra: 'stays' })) })} WHERE question_id = ${q.id}::uuid`;
      return q;
    }
    const stored = async (id: string) => (await db.sql<Array<{ prompt: Text; payload: { note: unknown; options: Array<{ text: Text; is_correct: boolean; extra?: string }> } }>>`SELECT q.prompt, p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id WHERE q.id = ${id}::uuid`)[0]!;
    const KA = ['კრატერი', 'მტვერი', 'ორბიტა', 'მთვარე'];
    const answer = (ids: string[]) => ids.map((id) => ({ id, prompt: 'რომელმა მოიგო?', options: KA }));

    it('is added alone: nothing else of what is stored moves', async () => {
      const q = await untranslated('Which moon club won cup 31?');
      const before = await stored(q.id);
      translator.questions.mockResolvedValueOnce(answer([q.id]));
      expect(await translationService.translateQuestions([q.id])).toEqual({ translated: 1, skipped: 0, failed: 0 });
      const after = await stored(q.id);
      expect(after.prompt).toEqual({ ...before.prompt, ka: 'რომელმა მოიგო?' });
      expect(after.payload).toEqual({ ...before.payload, options: before.payload.options.map((o, i) => ({ ...o, text: { ...o.text, ka: KA[i] } })) });
      // Answers accepted in the new language are added at the end; one that is there stays.
      expect(withLanguage({ display: { en: 'x' }, accepted_answers: ['x'], other: { en: 'y', ka: 'old' } }, { display: { en: 'x', ka: 'new' }, accepted_answers: ['x', 'new'], other: { en: 'y', ka: 'newer' } }, 'ka'))
        .toEqual({ display: { en: 'x', ka: 'new' }, accepted_answers: ['x', 'new'], other: { en: 'y', ka: 'old' } });
    });

    it('is not written over a correction made while it was translated, and comes with the next round', async () => {
      const [a, b, c] = [await untranslated('Which moon club won cup 32?'), await untranslated('Which moon club won cup 33?'), await untranslated('Which moon club won cup 34?')];
      translator.questions.mockImplementationOnce(async () => {
        await db.sql`UPDATE questions SET prompt = prompt || '{"es": "corregido"}' WHERE id = ${a.id}::uuid`;
        await db.sql`UPDATE question_payloads SET payload = jsonb_set(payload, '{options,0,is_correct}', 'true') WHERE question_id = ${b.id}::uuid`;
        return answer([a.id, b.id, c.id]);
      });
      expect(await translationService.translateQuestions([a.id, b.id, c.id])).toEqual({ translated: 1, skipped: 2, failed: 0 });
      expect([(await stored(a.id)).prompt.es, (await stored(a.id)).prompt.ka, (await stored(b.id)).payload.options[0]!.is_correct, (await stored(b.id)).prompt.ka]).toEqual(['corregido', undefined, true, undefined]);
      translator.questions.mockResolvedValueOnce(answer([a.id, b.id]));
      expect(await translationService.translateQuestions([a.id, b.id, c.id])).toEqual({ translated: 2, skipped: 1, failed: 0 });
      expect([(await stored(a.id)).prompt.es, (await stored(a.id)).prompt.ka]).toEqual(['corregido', 'რომელმა მოიგო?']);
    });

    it('is cleared for a new translation only while the question is a draft as it was read', async () => {
      const drafts = [];
      for (const n of [41, 42, 43]) {
        const q = await make(`Which moon club won cup ${n}?`, 'draft', false); drafts.push(q);
        const [job] = await db.sql<Array<{ id: string }>>`INSERT INTO agents.jobs (type, status, params) VALUES ('daily_challenge', 'done', '{}') RETURNING id`;
        await db.sql`INSERT INTO agents.tasks (job_id, published_question_id) VALUES (${job!.id}, ${q.id}::uuid)`;
      }
      const [published, corrected, plain] = drafts as [typeof drafts[0], typeof drafts[0], typeof drafts[0]];
      // The walk has read all three; before it comes to them one is approved and one corrected.
      const begin = db.sql.begin.bind(db.sql) as (work: unknown) => Promise<unknown>;
      const late = vi.spyOn(db.sql, 'begin').mockImplementationOnce((async (work: unknown) => {
        await db.sql`UPDATE questions SET status = 'published' WHERE id = ${published.id}::uuid`;
        await db.sql`UPDATE question_payloads SET payload = payload || '{"note": 1}' WHERE question_id = ${corrected.id}::uuid`;
        return begin(work);
      }) as never);
      expect(await translationService.clearDraftGeorgian()).toEqual([plain.id]);
      late.mockRestore();
      const ka = async (id: string) => { const s = await stored(id); return [s.prompt.ka, ...s.payload.options.map((o) => o.text.ka)].filter(Boolean).length; };
      expect([await ka(published.id), await ka(corrected.id), await ka(plain.id)]).toEqual([5, 5, 0]);
      expect((await stored(plain.id)).prompt.es).toBe('Which moon club won cup 43?');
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
