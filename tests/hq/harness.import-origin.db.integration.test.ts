import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { IMPORTED_MAKER, isImported, notImportedDraftRaw, notImportedItemRaw } from '../../src/modules/harness/harness.import-origin.js';
import { countdown, inAll, statement } from '../harness/daily-types.fixtures.js';
import { wordsOf } from '../../src/modules/harness/harness.daily-types.rules.js';

/**
 * Real-Postgres proof that imported questions (`scope.import_origin` / `said.import_origin`) stay out of
 * "written today / made by HQ agents / agent-made / 7-day fill" while genuine "went live" counts and real
 * check costs stay intact. Invented Moon-league words only.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) {
  throw new Error('Isolated local test database required');
}
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });

const { madeToday, dayInGeorgia } = await import('../../src/modules/harness/harness.made.js');
const { gameLineCounts } = await import('../../src/modules/harness/harness.game-lines.js');
const { DAILY_MAKER, SHELVES, lineNote } = await import('../../src/modules/harness/harness.game-shelves.js');
const { harnessRepo } = await import('../../src/modules/harness/harness.repo.js');
const { dailyTypes } = await import('../../src/modules/harness/harness.daily-types.js');

const CAT = '7b7b7b7b-7777-4777-8777-7777777b7b01';
const ORIGIN = { source: 'moon-archive', batch: 1, writer: 'old-bank' };

const mcqPayload = (label: string) => ({
  prompt: { en: `Which moon club won ${label}?` },
  options: [
    { text: { en: 'Crater City' }, is_correct: true },
    { text: { en: 'Dust United' }, is_correct: false },
    { text: { en: 'Orbit Town' }, is_correct: false },
    { text: { en: 'Comet Rovers' }, is_correct: false },
  ],
});

describe('import_origin shared predicate (pure)', () => {
  it('distinguishes imported scope/said objects from ordinary ones', () => {
    expect(isImported(null)).toBe(false);
    expect(isImported(undefined)).toBe(false);
    expect(isImported({})).toBe(false);
    expect(isImported({ kind: 'global' })).toBe(false);
    expect(isImported({ import_origin: null })).toBe(false);
    expect(isImported({ import_origin: ORIGIN })).toBe(true);
    expect(notImportedItemRaw('i')).toBe(`coalesce(jsonb_typeof(i.scope -> 'import_origin'), 'null') = 'null'`);
    expect(notImportedDraftRaw('d')).toBe(`coalesce(jsonb_typeof(d.said -> 'import_origin'), 'null') = 'null'`);
    expect(() => notImportedItemRaw('i; DROP TABLE users')).toThrow(/Invalid SQL alias/);
  });

  it('shows imported count as a small note only when non-zero', () => {
    const at = new Date('2026-12-29T10:00:00Z');
    expect(lineNote({ waiting: 2, checking: 1, live: 3, imported: 0, refused: 0, lastLive: at })).not.toContain('imported');
    expect(lineNote({ waiting: 2, checking: 1, live: 3, imported: 4, refused: 0, lastLive: at })).toContain('3 put in by the Daily questions maker');
    expect(lineNote({ waiting: 2, checking: 1, live: 3, imported: 4, refused: 0, lastLive: at })).toContain('4 imported');
  });
});

describe.skipIf(!url)('import_origin HQ accounting on real Postgres', () => {
  const s = () => db.sql;

  const clean = async () => {
    await s()`DELETE FROM harness.runs`;
    await s()`DELETE FROM harness.jobs`;
    await s()`DELETE FROM harness.verdicts`;
    await s()`DELETE FROM harness.events`;
    await s()`DELETE FROM harness.items`;
    await s()`DELETE FROM harness.type_drafts`;
    await s()`DELETE FROM harness.quality_readings WHERE game = 'daily-challenges'`;
    await s()`DELETE FROM questions WHERE category_id = ${CAT}`;
  };

  beforeAll(async () => {
    await s()`INSERT INTO categories (id, slug, name, is_active) VALUES (${CAT}, 'moon-import-test', ${s().json({ en: 'Moon Import Cup' })}, true) ON CONFLICT (id) DO NOTHING`;
    await s()`INSERT INTO harness.contracts (mode, version, body) VALUES ('classic', 1, '{}') ON CONFLICT DO NOTHING`;
    await s()`INSERT INTO harness.accounts (id, provider, label, secret_ref) VALUES ('moon-acc', 'codex', 'Moon', 'MOON_ACC') ON CONFLICT DO NOTHING`;
    await s()`INSERT INTO harness.agents (slug, name, team, provider, model, primary_account) VALUES ('fact-checker', 'Fact Checker', 'checking', 'codex', 'gpt-9-sol', 'moon-acc') ON CONFLICT DO NOTHING`;
  });

  beforeEach(async () => {
    await clean();
    madeToday.clearCache();
  });

  afterAll(async () => {
    await clean();
    await s()`DELETE FROM categories WHERE id = ${CAT}`;
    await s().end();
  });

  async function seedBankQuestion(label: string, opts: { stage: string; imported: boolean; released?: boolean }) {
    const scope = opts.imported ? { kind: 'global', import_origin: ORIGIN } : { kind: 'global' };
    let questionId: string | null = null;
    if (opts.stage === 'live') {
      const [q] = await s()<[{ id: string }]>`
        INSERT INTO questions (category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
        VALUES (${CAT}, 'mcq_single', 'medium', 'published', 'public', true, ${s().json(inAll(`Which moon club won ${label}?`))})
        RETURNING id`;
      questionId = q.id;
      await s()`
        INSERT INTO question_payloads (question_id, payload)
        VALUES (${questionId}, ${s().json({
          type: 'mcq_single',
          options: [
            { id: 'a', text: inAll('Crater City'), is_correct: true },
            { id: 'b', text: inAll('Dust United'), is_correct: false },
          ],
        })})`;
    }
    const [item] = await s()<[{ id: string }]>`
      INSERT INTO harness.items (mode, contract_version, category_id, difficulty, stage, payload, scope, question_id, released_at)
      VALUES ('classic', 1, ${CAT}, 'medium', ${opts.stage}, ${s().json(mcqPayload(label))}, ${s().json(scope)}, ${questionId}, ${opts.released ? s()`now()` : null})
      RETURNING id`;
    return { itemId: item.id, questionId };
  }

  async function seedDailyDraft(label: string, opts: { state: 'published' | 'judge' | 'refused'; imported: boolean }) {
    const d = countdown(['Crater City', 'Dust United', 'Orbit Town', 'Comet Rovers', 'Vega FC', 'Nova SC'], `Which clubs won ${label}?`);
    const prompt = inAll((d.prompt as { en: string }).en);
    const payload = {
      ...(d.payload as Record<string, unknown>),
      prompt,
      answer_groups: ((d.payload as { answer_groups: Array<{ id: string; display: { en: string }; accepted_answers: string[] }> }).answer_groups).map((g) => ({
        ...g,
        display: inAll(g.display.en),
      })),
    };
    const [q] = await s()<[{ id: string }]>`
      INSERT INTO questions (category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
      VALUES (${CAT}, 'countdown_list', 'medium', ${opts.state === 'published' ? 'published' : 'draft'}, 'public', true, ${s().json(prompt)})
      RETURNING id`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q.id}, ${s().json(payload)})`;
    const said = opts.imported ? { import_origin: ORIGIN, ...(opts.state === 'refused' ? { ended: 'judge' } : {}) } : (opts.state === 'refused' ? { ended: 'judge' } : {});
    const [draft] = await s()<[{ id: string }]>`
      INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said, reason, published_at)
      VALUES (
        ${q.id}, 'countdown_list', ${opts.state}, ${wordsOf(d)},
        ${s().json({ prompt: d.prompt, payload: d.payload, explanation: null, category_id: CAT, difficulty: 'medium' })},
        ${s().json({ prompt, payload, category_id: CAT })},
        ${s().json(said)},
        ${opts.state === 'refused' ? 'Not good enough' : ''},
        ${opts.state === 'published' ? s()`now()` : null}
      )
      RETURNING id`;
    return { draftId: draft.id, questionId: q.id };
  }

  it('keeps imported items and daily drafts out of written-today counts, line, rejections, and 14-day chart', async () => {
    await seedBankQuestion('Ordinary Live Cup', { stage: 'live', imported: false, released: true });
    await seedBankQuestion('Imported Live Cup', { stage: 'live', imported: true, released: true });
    await seedBankQuestion('Ordinary Moving Cup', { stage: 'validated', imported: false });
    await seedBankQuestion('Imported Moving Cup', { stage: 'validated', imported: true });
    await seedBankQuestion('Ordinary Rejected Cup', { stage: 'rejected', imported: false });
    await seedBankQuestion('Imported Rejected Cup', { stage: 'rejected', imported: true });

    await seedDailyDraft('Ordinary Live Countdown', { state: 'published', imported: false });
    await seedDailyDraft('Imported Live Countdown', { state: 'published', imported: true });
    await seedDailyDraft('Ordinary Moving Countdown', { state: 'judge', imported: false });
    await seedDailyDraft('Imported Moving Countdown', { state: 'judge', imported: true });
    await seedDailyDraft('Ordinary Refused Countdown', { state: 'refused', imported: false });
    await seedDailyDraft('Imported Refused Countdown', { state: 'refused', imported: true });

    const today = dayInGeorgia(new Date());
    const view = await madeToday.view({ page: 0, day: today });

    // Only the 6 ordinary questions (3 bank + 3 daily-challenges) are counted as written today.
    expect(view.counts).toEqual({ all: 6, moving: 2, live: 2, out: 2, person: 0 });
    expect(view.total).toBe(6);
    expect(view.items.every((i) => !i.item.title.includes('Imported'))).toBe(true);
    expect(view.games).toEqual(expect.arrayContaining([
      { key: 'zone-match', name: 'Kick Off', n: 3, live: 1 },
      { key: 'daily-challenges', name: 'Daily challenges', n: 3, live: 1 },
    ]));
    // In-flight line: only the 2 ordinary moving items (1 validated bank + 1 judge daily -> both at quality).
    expect(view.line).toEqual({ write: 0, quality: 2, facts: 0, languages: 0, game: 0 });
    // Out breakdown: only 1 ordinary bank rule rejection + 1 ordinary daily quality refusal.
    expect(view.out).toEqual(expect.arrayContaining([{ by: 'rule', n: 1 }, { by: 'quality', n: 1 }]));
    expect(view.out.reduce((sum, r) => sum + r.n, 0)).toBe(2);
    // 14-day written history: today's row counts only the 6 ordinary questions.
    expect(view.days.find((d) => d.day === today)).toEqual({ day: today, n: 6, live: 2, out: 2 });
  });

  it('labels imported questions honestly on shelves and separates them from Daily questions maker counts', async () => {
    const ordBank = await seedBankQuestion('Ordinary Shelf Cup', { stage: 'live', imported: false, released: true });
    const impBank = await seedBankQuestion('Imported Shelf Cup', { stage: 'live', imported: true, released: true });
    const ordRef = await seedBankQuestion('Ordinary Refused Cup', { stage: 'rejected', imported: false });
    const impRef = await seedBankQuestion('Imported Refused Cup', { stage: 'rejected', imported: true });

    const ordDaily = await seedDailyDraft('Ordinary Shelf Countdown', { state: 'published', imported: false });
    const impDaily = await seedDailyDraft('Imported Shelf Countdown', { state: 'published', imported: true });
    const ordStop = await seedDailyDraft('Ordinary Stopped Countdown', { state: 'refused', imported: false });
    const impStop = await seedDailyDraft('Imported Stopped Countdown', { state: 'refused', imported: true });

    const bankPage = await SHELVES.bank.items('ranked', { page: 0, group: CAT });
    const bankById = new Map(bankPage.items.map((i) => [i.id, i.madeBy]));
    expect(bankById.get(ordBank.questionId!)).toBe('HQ agents');
    expect(bankById.get(impBank.questionId!)).toBe(IMPORTED_MAKER);

    const refPage = await SHELVES.refused.items('ranked', { page: 0, group: CAT });
    const refById = new Map(refPage.items.map((i) => [i.id, i.madeBy]));
    expect(refById.get(ordRef.itemId)).toBe('HQ agents');
    expect(refById.get(impRef.itemId)).toBe(IMPORTED_MAKER);

    const typesPage = await SHELVES.types.items('daily-challenges', { page: 0, group: 'countdown_list' });
    const typesById = new Map(typesPage.items.map((i) => [i.id, i.madeBy]));
    expect(typesById.get(ordDaily.questionId)).toBe(DAILY_MAKER);
    expect(typesById.get(impDaily.questionId)).toBe(IMPORTED_MAKER);

    const stoppedPage = await SHELVES.stopped.items('daily-challenges', { page: 0, group: 'countdown_list' });
    const stoppedById = new Map(stoppedPage.items.map((i) => [i.id, i.madeBy]));
    expect(stoppedById.get(ordStop.questionId)).toBe('A waiting draft');
    expect(stoppedById.get(impStop.questionId)).toBe(IMPORTED_MAKER);

    const kindStats = (await dailyTypes.byKind()).get('countdown_list');
    expect(kindStats).toMatchObject({ live: 1, imported: 1, refused: 1 });
    const [cdGroup] = (await SHELVES.types.groups('daily-challenges')).filter((g) => g.key === 'countdown_list');
    expect(cdGroup!.note).toContain(`1 put in by the ${DAILY_MAKER}`);
    expect(cdGroup!.note).toContain('1 imported');
  });

  it('excludes imports from agent-made byAgents and 7-day fill rate while keeping genuine stock, went-live, and check costs', async () => {
    const ordBank = await seedBankQuestion('Ordinary Live Stat', { stage: 'live', imported: false, released: true });
    const impBank = await seedBankQuestion('Imported Live Stat', { stage: 'live', imported: true, released: true });
    await seedDailyDraft('Ordinary Live Daily Stat', { state: 'published', imported: false });
    await seedDailyDraft('Imported Live Daily Stat', { state: 'published', imported: true });

    // Two real checker runs today (one for ordinary, one for imported): both costs must stay.
    for (const [itemId, cents] of [[ordBank.itemId, 15], [impBank.itemId, 25]] as const) {
      const [job] = await s()<[{ id: string }]>`
        INSERT INTO harness.jobs (kind, agent_slug, item_id, status, finished_at)
        VALUES ('fact_check', 'fact-checker', ${itemId}, 'done', now()) RETURNING id`;
      await s()`
        INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status, cost_cents, started_at, ended_at)
        VALUES (${job.id}, 'fact-checker', 'codex', 'gpt-9-sol', 'v1', 'w1', 'succeeded', ${cents}, now(), now())`;
    }

    const today = dayInGeorgia(new Date());
    const counted = await gameLineCounts();
    const bank = counted.get('bank')!;
    const types = counted.get('types')!;

    // Genuine total stock and today's went-live count include BOTH ordinary and imported.
    expect(bank.stock).toBe(2);
    expect(bank.byDay.get(today)).toBe(2);
    expect(types.stock).toBe(2);
    expect(types.byDay.get(today)).toBe(2);

    // Agent-made counts exclude imports.
    expect(bank.byAgents).toBe(1);
    expect(types.byAgents).toBe(1);

    // 7-day fill rate excludes imports.
    const fill = await harnessRepo.liveLast7d();
    expect(fill.find((r) => r.category_id === CAT)?.n).toBe('1');

    // Genuine liveToday and real checker run costs stay intact.
    expect(await harnessRepo.liveToday()).toBe(2);
    const totals = await harnessRepo.todayTotals();
    expect(Number(totals?.runs)).toBe(2);
    expect(Number(totals?.cost_cents)).toBe(40);
  });

  it('does not let imported daily drafts consume ordinary types.per_day intake', async () => {
    await seedDailyDraft('Imported Today Draft', { state: 'judge', imported: true });
    const d = statement('Orbit Town won the 2048 Moon Cup final.');
    const [q] = await s()<[{ id: string }]>`
      INSERT INTO questions (category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
      VALUES (${CAT}, 'true_false', 'easy', 'draft', 'public', true, ${s().json(d.prompt as never)})
      RETURNING id`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q.id}, ${s().json(d.payload as never)})`;
    await s()`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'types.on'`;
    await s()`UPDATE harness.policies SET value = '1'::jsonb WHERE key = 'types.per_day'`;

    const lateToday = new Date(`${dayInGeorgia(new Date())}T19:30:00Z`);
    const taken = await dailyTypes.takeDay({ on: true, perDay: 1, partner: false, off: [] }, lateToday);
    expect(taken).toBe(1);
  });

  it('records Imported from old bank as made_by in quality_readings when publishOne publishes an imported draft', async () => {
    const d = countdown(['Crater City', 'Dust United', 'Orbit Town', 'Comet Rovers', 'Vega FC', 'Nova SC'], 'Which clubs won the Moon Quality Shield?');
    const prompt = inAll((d.prompt as { en: string }).en);
    const payload = {
      ...(d.payload as Record<string, unknown>),
      prompt,
      answer_groups: ((d.payload as { answer_groups: Array<{ id: string; display: { en: string }; accepted_answers: string[] }> }).answer_groups).map((g) => ({
        ...g,
        display: inAll(g.display.en),
      })),
    };
    const [q] = await s()<[{ id: string }]>`
      INSERT INTO questions (category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
      VALUES (${CAT}, 'countdown_list', 'medium', 'draft', 'public', true, ${s().json(d.prompt as never)})
      RETURNING id`;
    await s()`INSERT INTO question_payloads (question_id, payload) VALUES (${q.id}, ${s().json(d.payload as never)})`;
    await s()`
      INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said)
      VALUES (
        ${q.id}, 'countdown_list', 'ready', ${wordsOf(d)},
        ${s().json({ prompt: d.prompt, payload: d.payload, explanation: null, category_id: CAT, difficulty: 'medium' })},
        ${s().json({ prompt, payload })},
        ${s().json({ import_origin: ORIGIN, judge: { reasons: ['interesting'], right: 60, why: 'Good one', model: 'model-judge' } })}
      )`;
    await s()`UPDATE harness.policies SET value = 'true'::jsonb WHERE key = 'types.on'`;
    expect(await dailyTypes.publish()).toEqual(['countdown_list']);
    const [reading] = await s()<Array<{ made_by: string }>>`SELECT made_by FROM harness.quality_readings WHERE game = 'daily-challenges' AND shelf = 'types' AND item_id = ${q.id}`;
    expect(reading?.made_by).toBe(IMPORTED_MAKER);
  });
});
