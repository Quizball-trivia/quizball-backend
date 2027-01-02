import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL: an EMPTY local database this test fills itself (the Sky Shot migrations over a stub of what
 * they refer to), e.g. createdb quizball_room_test_sky_shot, then
 *   SKY_SHOT_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/quizball_room_test_sky_shot
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ sql: new Proxy(function () {}, { apply: (_t, _s, args) => (db.sql as unknown as (...a: unknown[]) => unknown)(...args), get: (_t, key) => Reflect.get(db.sql, key) }) }));

import { config } from '../../src/core/config.js';
import { takeCheck } from '../../src/modules/open-answers/open-answers.budget.js';
import { judge, judgementStore, takeFrom } from '../../src/modules/sky-shot/sky-shot.judge.js';
import { buildMatcher } from '../../src/modules/sky-shot/sky-shot.match.js';
import { createLookups, type LookupDeps } from '../../src/modules/sky-shot/sky-shot.lookups.js';
import { learn } from '../../src/modules/sky-shot/sky-shot.learn.js';
import { reviewedVersion } from '../../src/modules/sky-shot/sky-shot.origin.js';
import { askBuilder, builderView } from '../../src/modules/sky-shot/sky-shot.builder.js';
import { createSkyShotHq } from '../../src/modules/sky-shot/sky-shot.questions.js';
import { buildDays, contentHash } from '../../src/modules/sky-shot/sky-shot.seed.js';
import { LOCALES, type SkyShotPrompt } from '../../src/modules/sky-shot/sky-shot.rules.js';

const url = process.env.SKY_SHOT_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^/]+@127\.0\.0\.1:5432\/quizball_room_test_sky_shot$/.test(url)) throw new Error('Isolated local Sky Shot test database required');

const NOW = new Date('2026-12-21T15:00:00Z');
// Invented clubs only: the repository is public.
const inEvery = (text: string) => Object.fromEntries(LOCALES.map((locale) => [locale, text])) as Record<(typeof LOCALES)[number], string>;
const content = (n: number) => ({
  kind: 'club', question: inEvery(`Name a club of league ${n}`), rule: 'Any club.', open: true,
  answers: ['Northfield', 'Varen', 'Ostra'].map((en, tier) => ({ id: en.toLowerCase(), name: inEvery(en), alt: [], tier })),
});
const migration = (name: string) => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');

describe.skipIf(!url)('Sky Shot content on real Postgres', () => {
  const hq = () => createSkyShotHq({ sql: db.sql as never, now: () => NOW, contentStale: () => undefined, writeNames: async (_question, name) => inEvery(name) });

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 4, onnotice: () => undefined });
    await db.sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE TABLE IF NOT EXISTS public.users (id uuid PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS public.guest_sessions (id uuid PRIMARY KEY);
      CREATE OR REPLACE FUNCTION public.trigger_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.updated_at = now(); RETURN NEW; END';`);
    for (const name of ['20261210120000_sky_shot_daily.sql', '20261213120000_sky_shot_questions.sql', '20261219210000_open_answer_checks.sql', '20261220010000_sky_shot_origin.sql', '20261220020000_sky_shot_builder.sql', '20261231120000_sky_shot_lookups.sql', '20270104180000_sky_shot_no_overtaken.sql']) {
      await db.sql.begin((tx) => tx.unsafe(migration(name)));
    }
  });
  beforeEach(async () => { await db.sql`TRUNCATE sky_shot_lookups, sky_shot_questions, sky_shot_days, sky_shot_judgements, open_answer_checks, sky_shot_build_requests, sky_shot_builder_status CASCADE`; });
  afterAll(async () => { await db.sql?.end(); });

  it('counts a stored no that was not said, and leaves it as it is', async () => {
    await hq().createQuestion({ id: 'league-0', content: content(0), status: 'ready', source: 'owner', note: '' } as never, null);
    await db.sql`INSERT INTO sky_shot_judgements (question_id, key, typed, fits, name, model) VALUES ('league-0', 'town', 'Town', false, 'Town United', 'a model')`;
    await judgementStore.overtaken!('league-0', 'town');
    await judgementStore.overtaken!('league-0', 'town');
    expect(await db.sql`SELECT fits, name, asked, overtaken FROM sky_shot_judgements`).toMatchObject([{ fits: false, name: 'Town United', asked: 1, overtaken: 2 }]);
  });

  it('builds days from today on after a gap, numbered by the calendar, and says what HQ needs to know', async () => {
    for (let n = 0; n < 21; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    const pack = { prompts: Array.from({ length: 7 }, (_, n) => ({ ...content(n), id: `league-${n}` })) };
    await db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES ('2026-12-13', 1, 1, ${db.sql.json(pack)})`;
    expect(await hq().buildDays(5)).toMatchObject({ built: 2, from: '2026-12-21', through: '2026-12-22' });
    expect((await hq().days()).days.map((d) => [d.day, d.number, d.kicks.length])).toEqual([['2026-12-21', 9, 7], ['2026-12-22', 10, 7]]);
    const [question] = (await hq().questions()).questions;
    expect(question).toMatchObject({ usedOn: '2026-12-13', tiers: [1, 1, 1, 0, 0] });
    expect(question.missingLanguages).toEqual([]);
  });

  it('keeps a number of days ahead: builds only what is missing, once, and deals builder questions both reviewers approved', async () => {
    for (let n = 0; n < 14; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    const long = 'x'.repeat(900);
    const approved = { reviews: [
      { by: 'Opus 5.5 (facts)', verdict: 'approved', note: long, at: '2026-12-20T01:00:00Z', slot: 'facts' },
      { by: 'Opus 5.5 (players and languages)', verdict: 'approved', note: long, at: '2026-12-20T02:00:00Z', slot: 'players' },
    ] };
    for (let n = 14; n < 21; n += 1) await db.sql`INSERT INTO sky_shot_questions (id, status, source, content, origin) VALUES (${`league-${n}`}, 'ready', 'agent', ${db.sql.json(content(n))}, ${db.sql.json(approved as never)})`;
    const ahead = () => buildDays(db.sql as never, { count: 0, ahead: 3, dryRun: false, now: NOW });
    expect(await ahead()).toMatchObject({ built: 3, from: '2026-12-21', through: '2026-12-23' });
    expect(await ahead()).toMatchObject({ built: 0 });
    const [day] = await db.sql<Array<{ ids: string[] }>>`SELECT ARRAY(SELECT p->>'id' FROM jsonb_array_elements(prompts->'prompts') p) AS ids FROM sky_shot_days WHERE day = '2026-12-23'`;
    expect(day.ids).toEqual(Array.from({ length: 7 }, (_, i) => `league-${14 + i}`));
  });

  it('fills a missing day inside the days ahead, and never deals a builder question whose review log is damaged', async () => {
    for (let n = 0; n < 14; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    const pack = (from: number) => ({ prompts: Array.from({ length: 7 }, (_, i) => ({ ...content(from + i), id: `league-${from + i}` })) });
    await db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES ('2026-12-21', 9, 1, ${db.sql.json(pack(0))}), ('2026-12-23', 11, 2, ${db.sql.json(pack(7))})`;
    const damaged = { reviews: [
      { by: 'Opus 5.5 (facts)', verdict: 'approved', note: null, at: '2026-12-20T01:00:00Z', slot: 'facts' },
      { by: 'Opus 5.5 (players and languages)', verdict: 'approved', note: '', at: '2026-12-20T02:00:00Z', slot: 'players' },
    ] };
    for (let n = 14; n < 21; n += 1) await db.sql`INSERT INTO sky_shot_questions (id, status, source, content, origin) VALUES (${`league-${n}`}, 'ready', 'agent', ${db.sql.json(content(n))}, ${db.sql.json(damaged as never)})`;
    const ahead = () => buildDays(db.sql as never, { count: 0, ahead: 3, dryRun: false, now: NOW });
    expect(await ahead()).toMatchObject({ built: 0, ready: 0 });
    for (let n = 21; n < 28; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    expect(await ahead()).toMatchObject({ built: 1, from: '2026-12-22', through: '2026-12-22' });
    const days = await db.sql<Array<{ day: string }>>`SELECT day::text AS day FROM sky_shot_days ORDER BY day`;
    expect(days.map((d) => d.day)).toEqual(['2026-12-21', '2026-12-22', '2026-12-23']);
  });

  it('fills what it can when fewer questions are ready than the days ahead need, and says how many are missing', async () => {
    for (let n = 0; n < 16; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    const ahead = () => buildDays(db.sql as never, { count: 0, ahead: 30, dryRun: false, now: NOW });
    expect(await ahead()).toMatchObject({ built: 2, from: '2026-12-21', through: '2026-12-22', left: 2, missing: 28 });
    expect(await ahead()).toMatchObject({ built: 0, ready: 2, left: 2, missing: 28 });
    for (let n = 16; n < 21; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    expect(await ahead()).toMatchObject({ built: 1, from: '2026-12-23', left: 0, missing: 27 });
  });

  it('never deals a builder question nobody reviewed, even one Ready since before the review rule', async () => {
    for (let n = 0; n < 7; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    expect(await hq().buildDays(5)).toMatchObject({ built: 1 });
    for (let n = 9; n < 16; n += 1) await db.sql`INSERT INTO sky_shot_questions (id, status, source, content) VALUES (${`league-${n}`}, 'ready', 'agent', ${db.sql.json(content(n))})`;
    expect(await hq().buildDays(5)).toMatchObject({ built: 0 });
    await db.sql`UPDATE sky_shot_days SET day = '2026-12-25'`;
    await expect(hq().swap('2026-12-25', 0, 'league-9', 'league-0')).rejects.toThrow(/not ready/);
  });

  it('plays nothing that lacks a language: it cannot be approved, built into a day or swapped into one', async () => {
    for (let n = 0; n < 7; n += 1) await hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);
    expect(await hq().buildDays(5)).toMatchObject({ built: 1 });
    const english = { ...content(9), question: { en: 'Name a club of league 9' } };
    await expect(hq().createQuestion({ id: 'league-9', content: english, status: 'ready', source: 'owner', note: '' } as never, null)).rejects.toThrow(/Missing in ka/);
    // Ready in the library since before the rule.
    for (let n = 9; n < 16; n += 1) await db.sql`INSERT INTO sky_shot_questions (id, status, source, content) VALUES (${`league-${n}`}, 'ready', 'owner', ${db.sql.json(english)})`;
    expect((await hq().questions()).questions.at(-1)!.missingLanguages).toHaveLength(LOCALES.length - 1);
    expect(await hq().buildDays(5)).toMatchObject({ built: 0 });
    await db.sql`UPDATE sky_shot_days SET day = '2026-12-25'`;
    await expect(hq().swap('2026-12-25', 0, 'league-9', 'league-0')).rejects.toThrow(/not ready/);
  });

  describe('the background checks', () => {
    const RUNS = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
    const right = { verdict: { fits: true as const, answer: null, name: 'Brenmoor', tier: 3 } };
    const lookup = (runId: string, key = 'brenmoor', ranked = false) => ({ questionId: 'league-0', key, typed: key, day: '2026-12-21', runId, ranked });
    const server = (over: Partial<LookupDeps> = {}) => {
      const given: string[] = [];
      const deps: LookupDeps = {
        sql: db.sql as never, question: async () => ({ prompt: { ...content(0), id: 'league-0' } as SkyShotPrompt, matcher: buildMatcher(content(0).answers, false) }),
        settle: async () => right, give: async (run, _q, key, verdict) => { given.push(`${RUNS.indexOf(run)}:${key}:${verdict ? verdict.fits : 'open'}`); return 'done'; }, ...over,
      };
      return { given, lookups: createLookups(deps) };
    };
    const left = async () => db.sql<Array<{ key: string; tries: number; runs: string[]; busy: boolean }>>`SELECT key, tries, runs, busy_until IS NOT NULL AS busy FROM sky_shot_lookups ORDER BY key`;
    const due = () => db.sql`UPDATE sky_shot_lookups SET due_at = now()`;
    beforeEach(async () => { await hq().createQuestion({ id: 'league-0', content: content(0), status: 'ready', source: 'owner', note: '' } as never, null); });

    it('looks an answer up once for everybody who typed it, also those who come while it runs, on any server', async () => {
      let end = (_: typeof right) => {};
      const settle = vi.fn(() => new Promise<typeof right>((resolve) => { end = resolve; }));
      const [a, b] = [server({ settle }), server({ settle })];
      await a.lookups.add(lookup(RUNS[0]));
      await vi.waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
      await b.lookups.add(lookup(RUNS[1]));
      await b.lookups.add(lookup(RUNS[1]));
      await b.lookups.run();
      expect(settle).toHaveBeenCalledTimes(1);
      end(right);
      await vi.waitFor(async () => expect(await left()).toEqual([]));
      expect([...a.given, ...b.given]).toEqual(['0:brenmoor:true', '1:brenmoor:true']);
    });

    it('tries again when it could not be done, and gives up after three times', async () => {
      const settle = vi.fn(async () => null);
      const { given, lookups } = server({ settle });
      await lookups.add(lookup(RUNS[0]));
      for (const tries of [1, 2]) {
        await vi.waitFor(async () => expect(await left()).toMatchObject([{ tries, busy: false }]));
        expect(given).toEqual([]);
        await due();
        await lookups.run();
      }
      await vi.waitFor(async () => expect(await left()).toEqual([]));
      expect(given).toEqual(['0:brenmoor:open']);
      expect(settle).toHaveBeenCalledTimes(3);
    });

    it('never turns a verdict it could not deliver into "nobody knows", and drops the row once the check is too old', async () => {
      const { given, lookups } = server();
      const broken = server({ give: async () => { throw new Error('no database'); } });
      await db.sql`INSERT INTO sky_shot_lookups (question_id, key, typed, day, runs) VALUES ('league-0', 'brenmoor', 'brenmoor', '2026-12-21', ${[RUNS[0]]}::uuid[])`;
      for (let tries = 1; tries <= 5; tries += 1) {
        await broken.lookups.run();
        expect(await left()).toMatchObject([{ tries, busy: false }]);
        await due();
      }
      await lookups.run();
      expect(given).toEqual(['0:brenmoor:true']);
      expect(await left()).toEqual([]);
      await db.sql`INSERT INTO sky_shot_lookups (question_id, key, typed, day, runs, created_at) VALUES ('league-0', 'ostra', 'ostra', '2026-12-21', ${[RUNS[0]]}::uuid[], now() - interval '11 minutes')`;
      await broken.lookups.run();
      expect(await left()).toEqual([]);
    });

    it('gives a run its verdict again when it is put in line again while the verdict is handed out', async () => {
      const given: string[] = [];
      let again = true;
      const { lookups } = server({ give: async (run) => {
        given.push(run);
        if (run === RUNS[1] && again) { again = false; await lookups.add(lookup(RUNS[0])); }
        return 'done';
      } });
      await db.sql`INSERT INTO sky_shot_lookups (question_id, key, typed, day, runs) VALUES ('league-0', 'brenmoor', 'brenmoor', '2026-12-21', ${[RUNS[0], RUNS[1]]}::uuid[])`;
      await lookups.run();
      expect(given).toEqual([RUNS[0], RUNS[1], RUNS[0]]);
      expect(await left()).toEqual([]);
    });

    it('tells each run once while more keep coming, and keeps the one that is held', async () => {
      const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      const given: string[] = [];
      const { lookups } = server({ give: async (run) => {
        given.push(run);
        if (given.length < 12) await db.sql`UPDATE sky_shot_lookups SET runs = runs || ${[id(given.length + 1)]}::uuid[]`;
        return run === id(2) ? 'held' : 'done';
      } });
      await db.sql`INSERT INTO sky_shot_lookups (question_id, key, typed, day, runs) VALUES ('league-0', 'brenmoor', 'brenmoor', '2026-12-21', ${[id(1)]}::uuid[])`;
      await lookups.run();
      expect(given).toEqual(Array.from({ length: 12 }, (_, i) => id(i + 1)));
      expect(await left()).toMatchObject([{ runs: [id(2)], busy: false }]);
    });

    it('leaves a row alone that another server took over, also when it looks the same again', async () => {
      let given = 0;
      const { lookups } = server({ give: async () => {
        given += 1;
        // Typed again, taken over after the lease, held there and written back.
        if (given === 1) await db.sql`UPDATE sky_shot_lookups SET tries = tries + 1, busy_until = NULL, due_at = now() + interval '1 minute'`;
        return 'done';
      } });
      await db.sql`INSERT INTO sky_shot_lookups (question_id, key, typed, day, runs) VALUES ('league-0', 'brenmoor', 'brenmoor', '2026-12-21', ${[RUNS[0]]}::uuid[])`;
      await lookups.run();
      expect(given).toBe(1);
      expect(await left()).toMatchObject([{ runs: [RUNS[0]], tries: 2 }]);
    });

    it('goes on after a server that stopped in the middle, and keeps a run whose kick is with the judge', async () => {
      const gone = server({ settle: () => new Promise(() => {}) });
      await gone.lookups.add(lookup(RUNS[0]));
      await vi.waitFor(async () => expect(await left()).toMatchObject([{ busy: true }]));
      await db.sql`UPDATE sky_shot_lookups SET busy_until = now() - interval '1 second', runs = runs || ${[RUNS[2]]}::uuid[]`;
      let held = true;
      const { lookups } = server({ give: async (run) => (run === RUNS[2] && held ? 'held' : 'done') });
      await lookups.run();
      expect(await left()).toMatchObject([{ runs: [RUNS[2]], busy: false }]);
      held = false;
      await due();
      await lookups.run();
      expect(await left()).toEqual([]);
    });

    it('runs four at a time over all servers, the ranked ones first', async () => {
      const seen: string[] = [];
      const ends: Array<() => void> = [];
      const settle: LookupDeps['settle'] = (_p, _m, typed) => { seen.push(typed); return new Promise((resolve) => { ends.push(() => resolve(right)); }); };
      const [a, b] = [server({ settle }), server({ settle })];
      for (const [n, key] of ['one', 'two', 'three', 'four', 'five', 'six'].entries()) {
        await db.sql`INSERT INTO sky_shot_lookups (question_id, key, typed, day, ranked, runs) VALUES ('league-0', ${key}, ${key}, '2026-12-21', ${n > 3}, ${[RUNS[0]]}::uuid[])`;
      }
      const all = Promise.all([a, b, a, b, a, b].map((s) => s.lookups.run()));
      await vi.waitFor(() => expect(seen).toHaveLength(4));
      await new Promise((r) => setTimeout(r, 100));
      expect(seen).toHaveLength(4);
      expect(seen).toEqual(expect.arrayContaining(['five', 'six', 'one', 'two']));
      while (ends.length || (await left()).length) { ends.splice(0).forEach((end) => end()); await new Promise((r) => setTimeout(r, 20)); }
      await all;
      expect(seen).toHaveLength(6);
    });
  });

  it('stores a searched verdict once, reuses it, and shows it in HQ with its page', async () => {
    await hq().createQuestion({ id: 'league-0', content: content(0), status: 'ready', source: 'owner', note: '' } as never, null);
    const prompt = { ...content(0), id: 'league-0' } as SkyShotPrompt;
    const deps = {
      store: judgementStore, enabled: () => true, take: (step: 'recall' | 'search') => takeFrom('ranked', step),
      recall: vi.fn(async () => ({ verdict: 'unsure' as const, name: 'Brenmoor', rarity: 2, source: null })),
      search: vi.fn(async () => ({ verdict: 'yes' as const, name: 'Brenmoor', rarity: 3, source: 'https://example.test/page' })),
    };
    const matcher = buildMatcher(prompt.answers, false);
    for (const typed of ['brenmoor', 'Brenmoor']) expect(await judge(prompt, matcher, typed, { pool: 'ranked', waitMs: 5_000 }, deps)).toEqual({ fits: true, answer: null, name: 'Brenmoor', tier: 3 });
    expect(deps.search).toHaveBeenCalledTimes(1);
    const { judgements } = await hq().judgements({ review: 'pending' });
    expect(judgements).toMatchObject([{ typed: 'brenmoor', fits: true, unsure: false, searched: true, source: 'https://example.test/page', asked: 2 }]);
    await hq().decideJudgement(judgements[0].id, { action: 'merge', rev: judgements[0].rev }, null);
    // A second person, with the list as it was before: their older decision changes nothing.
    await expect(hq().decideJudgement(judgements[0].id, { action: 'set', fits: false, rev: judgements[0].rev }, null)).rejects.toThrow(/decided meanwhile/);
    const { answers } = (await hq().question('league-0')).content as SkyShotPrompt;
    expect(answers).toHaveLength(4);
    expect(Object.keys(answers[3].name)).toHaveLength(LOCALES.length);
  });

  it('learns from what players typed: a second look agrees, disagrees or settles, and HQ sees each step', async () => {
    await hq().createQuestion({ id: 'league-0', content: content(0), status: 'ready', source: 'owner', note: '' } as never, null);
    await db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES ('2099-12-25', 13, 1, ${db.sql.json({ prompts: Array.from({ length: 7 }, (_, n) => ({ ...content(n), id: `league-${n}` })) })})`;
    const typed = async (key: string, row: { name: string | null; fits?: boolean; unsure?: boolean; answerId?: string }) => judgementStore.put('league-0', key, {
      typed: key, fits: row.fits ?? false, name: row.name, tier: row.fits ? 3 : null, answerId: row.answerId ?? null, unsure: row.unsure ?? false, refused: false, searched: false, source: null, model: 'test',
    });
    await typed('brenmor', { name: 'Brenmoor', fits: true });
    await typed('northfild', { name: 'Northfield', fits: true, answerId: 'northfield' });
    await typed('tarnwick', { name: 'Tarnwick', fits: true });
    await typed('oldcross', { name: 'Oldcross', unsure: true });
    await typed('a wrong one', { name: 'Nobody' });
    const said: Record<string, [string, 'yes' | 'no']> = { brenmor: ['Brenmoor', 'yes'], northfild: ['Northfield', 'yes'], tarnwick: ['Tarnwick', 'no'], oldcross: ['Oldcross', 'yes'] };
    const deps = {
      sql: db.sql as never, take: async () => true, open: () => true, takeIn: hq().learned, now: () => NOW,
      search: vi.fn(async (_question: unknown, text: string) => ({ name: said[text][0], verdict: said[text][1], rarity: 4, source: 'https://example.test/proof' })),
    };
    expect(await learn(deps)).toEqual({ looked: 4, answers: 1, spellings: 1, settled: 1, disputed: 1, spent: false });
    // Not again the same day, by this server or another.
    expect(await learn(deps)).toMatchObject({ looked: 0 });
    const question = await hq().question('league-0');
    const { answers } = question.content as SkyShotPrompt;
    expect(answers.map((a) => [a.id, a.tier, a.alt])).toEqual([['northfield', 0, ['northfild']], ['varen', 1, []], ['ostra', 2, []], ['brenmoor', 3, ['brenmor']]]);
    expect(Object.keys(answers[3].name)).toHaveLength(LOCALES.length);
    expect(question.origin.answers.brenmoor).toMatchObject({ from: ['players'], check: 'Two separate looks agree: https://example.test/proof' });
    const [day] = await db.sql`SELECT prompts->'prompts'->0->'answers' AS answers FROM sky_shot_days`;
    expect(day.answers).toHaveLength(4);
    // What the two looks disagree on is not given to the next player and waits for a person.
    expect(await judgementStore.get('league-0', 'tarnwick')).toMatchObject({ fits: false, unsure: true });
    expect(await judgementStore.get('league-0', 'oldcross')).toMatchObject({ fits: true, unsure: false });
    const progress = await hq().progress();
    expect(progress.perDay).toHaveLength(14);
    expect(progress.perDay[0]).toMatchObject({ unknown: 5, answers: 1, spellings: 1, questions: 1, edits: 0 });
    expect(progress.changes.map((c) => c.kind).sort()).toEqual(['answer', 'disputed', 'question', 'settled', 'spelling']);
    expect(progress.total).toMatchObject({ questions: 1, answers: 4, waiting: 1 });
  });

  const learner = (look: (typed: string) => [name: string, verdict: 'yes' | 'no'], now = NOW) => ({
    sql: db.sql as never, take: async () => true, open: () => true, takeIn: hq().learned, now: () => now,
    search: async (_question: unknown, typed: string) => ({ name: look(typed)[0], verdict: look(typed)[1], rarity: 1, source: 'https://example.test/proof' }),
  });
  const verdict = (over: object) => ({ typed: 'x', fits: true, name: 'Brenmoor', tier: 3, answerId: null, unsure: false, refused: false, searched: false, source: null, model: 'test', ...over });
  const add = async (n: number) => hq().createQuestion({ id: `league-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null);

  it('lets a searched verdict replace only the doubt of the model, never a decided or searched one', async () => {
    await add(0);
    await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor', fits: false, name: 'Brenmoor', tier: null, unsure: true }));
    expect(await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor', searched: true, source: 'https://example.test/c' }))).toMatchObject({ fits: true, unsure: false, searched: true });
    expect(await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor', fits: false, searched: true }))).toMatchObject({ fits: true });
    await judgementStore.put('league-0', 'oldcross', verdict({ typed: 'oldcross', fits: false, name: 'Oldcross', tier: null, unsure: true }));
    await db.sql`UPDATE sky_shot_judgements SET review = 'confirmed' WHERE key = 'oldcross'`;
    expect(await judgementStore.put('league-0', 'oldcross', verdict({ typed: 'oldcross', name: 'Oldcross', searched: true }))).toMatchObject({ fits: false, unsure: true });
    // Another server's search settled what this one's search could not: the settled verdict wins, an unsure one never does.
    await judgementStore.put('league-0', 'tarnwick', verdict({ typed: 'tarnwick', fits: false, name: 'Tarnwick', tier: null, unsure: true, searched: true }));
    expect(await judgementStore.put('league-0', 'tarnwick', verdict({ typed: 'tarnwick', fits: false, name: 'Tarnwick', tier: null, unsure: true, searched: true }))).toMatchObject({ unsure: true });
    expect(await judgementStore.put('league-0', 'tarnwick', verdict({ typed: 'tarnwick', name: 'Tarnwick', searched: true, source: 'https://example.test/t' }))).toMatchObject({ fits: true, unsure: false });
    const [row] = await db.sql<Array<{ asked: number }>>`SELECT asked FROM sky_shot_judgements WHERE key = 'tarnwick'`;
    expect(row.asked).toBe(3);
    // The model's doubt gives way to another reading that names a listed answer (no search needed for that).
    await judgementStore.put('league-0', 'nrthfield', verdict({ typed: 'nrthfield', fits: false, name: 'Nrthfield', tier: null, unsure: true }));
    expect(await judgementStore.put('league-0', 'nrthfield', verdict({ typed: 'nrthfield', name: 'Northfield', answerId: 'northfield' }))).toMatchObject({ fits: true, unsure: false, searched: false });
    // Also when an inconclusive search was stored first: the reading of a listed answer still settles it, and the row keeps
    // the search that did run.
    await judgementStore.put('league-0', 'nrthfld', verdict({ typed: 'nrthfld', fits: false, name: 'Nrthfld', tier: null, unsure: true, searched: true }));
    expect(await judgementStore.put('league-0', 'nrthfld', verdict({ typed: 'nrthfld', name: 'Northfield', answerId: 'northfield' }))).toMatchObject({ fits: true, unsure: false, searched: true });
  });

  it('keeps one verdict for an answer, whatever its spelling: a search settles the earlier ones, HQ\'s stay', async () => {
    await add(0);
    const no = { fits: false, tier: null, name: 'Brenmoor' };
    await judgementStore.put('league-0', 'brenmor', verdict({ typed: 'brenmor', ...no }));
    await judgementStore.put('league-0', 'brenmur', verdict({ typed: 'brenmur', ...no, unsure: true }));
    // A no from memory alone covers no other spelling, and settles no doubt; a yes settles the doubt only.
    expect(await judgementStore.named('league-0', 'BRENMOOR')).toBeNull();
    expect(await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor', name: 'Brenmoor' }))).toMatchObject({ fits: true });
    const all = async () => (await db.sql`SELECT key, fits, unsure FROM sky_shot_judgements ORDER BY created_at`).map((r) => [r.key, r.fits, r.unsure]);
    expect(await all()).toEqual([['brenmor', false, false], ['brenmur', true, false], ['brenmoor', true, false]]);
    expect(await judgementStore.put('league-0', 'brenmoore', verdict({ typed: 'brenmoore', name: 'Brenmoor', searched: true }))).toMatchObject({ fits: true });
    expect((await db.sql`SELECT DISTINCT fits, unsure FROM sky_shot_judgements`).map((r) => ({ ...r }))).toEqual([{ fits: true, unsure: false }]);
    await db.sql`UPDATE sky_shot_judgements SET fits = false, review = 'changed' WHERE key = 'brenmoor'`;
    expect(await judgementStore.put('league-0', 'brenmooor', verdict({ typed: 'brenmooor', name: 'Brenmoor', searched: true }))).toMatchObject({ fits: false });
  });

  it('on a closed list HQ adds an answer to the list instead of accepting it beside the list', async () => {
    await hq().createQuestion({ id: 'league-0', content: { ...content(0), open: false }, status: 'ready', source: 'owner', note: '' } as never, null);
    await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor', fits: false, name: 'Brenmoor', tier: null }));
    const [j] = (await hq().judgements({ review: 'pending' })).judgements;
    await expect(hq().decideJudgement(j.id, { action: 'set', rev: j.rev, fits: true, name: 'Brenmoor', tier: 2 } as never, null)).rejects.toThrow(/closed list/);
    // Added to the library after its day started: that day still scores without it, so accepting a spelling of it is refused too.
    await db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES ('2026-12-21', 1, 1, ${db.sql.json({ prompts: [{ ...content(0), open: false, id: 'league-0' }] })})`;
    await db.sql`UPDATE sky_shot_questions SET content = ${db.sql.json({ ...content(0), open: false, answers: [...content(0).answers, { ...content(0).answers[0], id: 'brenmoor', name: inEvery('Brenmoor'), alt: [] }] } as never)} WHERE id = 'league-0'`;
    await expect(hq().decideJudgement(j.id, { action: 'set', rev: j.rev, fits: true, name: 'Brenmoor', tier: 2 } as never, null)).rejects.toThrow(/closed list/);
  });

  it('never teaches the list a spelling or an answer the second look reads as something else', async () => {
    await add(0);
    await judgementStore.put('league-0', 'a', verdict({ typed: 'a', name: 'Northfield', answerId: 'northfield' }));
    await judgementStore.put('league-0', 'b', verdict({ typed: 'b', name: 'Brenmoor' }));
    // Both second looks name another club, one the list holds.
    expect(await learn(learner(() => ['Varen', 'yes']))).toMatchObject({ looked: 2, answers: 0, spellings: 0, disputed: 2 });
    expect(((await hq().question('league-0')).content as SkyShotPrompt).answers).toEqual(content(0).answers);
    // A disagreement is a person's to settle: never looked at again by itself.
    await db.sql`UPDATE sky_shot_judgements SET learned_at = now() - interval '2 days'`;
    expect(await learn(learner(() => ['Brenmoor', 'yes']))).toMatchObject({ looked: 0 });
  });

  it('makes a question built by agents ready only as two reviewers approved the version it is', async () => {
    await expect(hq().createQuestion({ id: 'league-0', content: content(0), status: 'ready', source: 'agent', note: '' } as never, null)).rejects.toThrow(/reviews/);
    await hq().createQuestion({ id: 'league-0', content: content(0), status: 'draft', source: 'agent', note: '' } as never, null);
    const ready = async () => hq().updateQuestion('league-0', { version: (await hq().question('league-0')).version, status: 'ready' }, null);
    await expect(ready()).rejects.toThrow(/two reviewers/);
    const review = (by: string, verdict: string, read: string) => ({ by, verdict, note: 'read', at: '2026-12-20T00:00:00Z', read });
    const setReviews = (reviews: object[]) => db.sql`UPDATE sky_shot_questions SET origin = ${db.sql.json({ reviews } as never)} WHERE id = 'league-0'`;
    const now = reviewedVersion(content(0) as never);
    await setReviews([review('Fable 5.2', 'approved', now), review('Neon', 'changes', now)]);
    await expect(ready()).rejects.toThrow(/two reviewers/);
    await setReviews([review('Fable 5.2', 'approved', now), review('Neon', 'approved', 'older')]);
    await expect(ready()).rejects.toThrow(/two reviewers/);
    await setReviews([review('Neon', 'changes', 'older'), review('Fable 5.2', 'approved', now), review('Neon', 'approved', now)]);
    // A name in another language is a correction the approval keeps.
    const renamed = { ...content(0), answers: content(0).answers.map((a, i) => (i ? a : { ...a, name: { ...a.name, ka: 'სხვა' } })) };
    await hq().updateQuestion('league-0', { version: (await hq().question('league-0')).version, content: renamed as never }, null);
    await ready();
    expect((await hq().question('league-0')).status).toBe('ready');
    // Ready: a person may correct spellings and take answers out, but not turn the list open or change what it asks.
    const save = async (change: object) => hq().updateQuestion('league-0', { version: (await hq().question('league-0')).version, content: { ...renamed, ...change } as never }, null);
    await expect(save({ open: !renamed.open })).rejects.toThrow(/two reviewers/);
    // Not through a draft either: the approval is of the closed or open list too.
    await hq().updateQuestion('league-0', { version: (await hq().question('league-0')).version, status: 'draft', content: { ...renamed, open: !renamed.open } as never }, null);
    await expect(ready()).rejects.toThrow(/two reviewers/);
    await hq().updateQuestion('league-0', { version: (await hq().question('league-0')).version, content: renamed as never }, null);
    await ready();
    await expect(save({ rule: `${renamed.rule} again` })).rejects.toThrow(/two reviewers/);
    await expect(save({ answers: [...renamed.answers, { ...renamed.answers[0], id: 'added', name: inEvery('Added Town') }] })).rejects.toThrow(/two reviewers/);
    await save({ answers: renamed.answers.map((a, i) => (i ? a : { ...a, alt: [...a.alt, 'A spelling, with a comma'] })) });
    expect(((await hq().question('league-0')).content as SkyShotPrompt).answers[0].alt).toContain('A spelling, with a comma');
  });

  it('counts only the newest review in each place when a reviewer is replaced by another model', async () => {
    await hq().createQuestion({ id: 'league-0', content: content(0), status: 'draft', source: 'agent', note: '' } as never, null);
    const now = reviewedVersion(content(0) as never);
    const review = (by: string, verdict: string, at: string) => ({ by, verdict, note: 'read', at, read: now });
    const setReviews = (reviews: object[]) => db.sql`UPDATE sky_shot_questions SET origin = ${db.sql.json({ reviews } as never)} WHERE id = 'league-0'`;
    const ready = async () => hq().updateQuestion('league-0', { version: (await hq().question('league-0')).version, status: 'ready' }, null);
    await setReviews([review('Fable 5.2', 'changes', '2026-12-19T00:00:00Z'), review('Opus 5.5 (facts)', 'approved', '2026-12-20T00:00:00Z'), review('Neon', 'changes', '2026-12-19T00:00:00Z')]);
    await expect(ready()).rejects.toThrow(/two reviewers/);
    await setReviews([review('Fable 5.2', 'changes', '2026-12-19T00:00:00Z'), review('Opus 5.5 (facts)', 'approved', '2026-12-20T00:00:00Z'), review('Neon', 'changes', '2026-12-19T00:00:00Z'), review('Opus 5.5 (players and languages)', 'approved', '2026-12-20T01:00:00Z')]);
    await ready();
    expect((await hq().question('league-0')).status).toBe('ready');
  });

  it('takes one request for the builder at a time and shows what is left', async () => {
    for (let n = 0; n < 7; n += 1) await add(n);
    expect(await builderView(db.sql as never, NOW)).toMatchObject({ unused: 7, daysInLibrary: 1, status: null, request: null });
    await db.sql`INSERT INTO open_answer_checks (day, game, step, used) VALUES ((now() AT TIME ZONE 'UTC')::date, 'sky_shot_ranked', 'recall', 3),
      ((now() AT TIME ZONE 'UTC')::date, 'sky_shot_practice', 'recall', 2), ((now() AT TIME ZONE 'UTC')::date - 2, 'sky_shot_ranked', 'search', 4), ((now() AT TIME ZONE 'UTC')::date - 9, 'sky_shot_ranked', 'recall', 50)`;
    expect((await builderView(db.sql as never, NOW)).liveCheck).toMatchObject({ today: { recall: 5, search: 0 }, week: { recall: 5, search: 4 } });
    await askBuilder(7, null, db.sql as never);
    await expect(askBuilder(7, null, db.sql as never)).rejects.toThrow(/already/);
    expect((await builderView(db.sql as never, NOW)).request).toMatchObject({ questions: 7, state: 'waiting' });
    await db.sql`UPDATE sky_shot_build_requests SET state = 'done'`;
    await askBuilder(14, null, db.sql as never);
  });

  it('publishes a spelling only on a second "yes" that names the listed answer exactly', async () => {
    await add(0);
    await judgementStore.put('league-0', 'nf', verdict({ typed: 'nf', name: 'Northfield', answerId: 'northfield' }));
    await judgementStore.put('league-0', 'nfc', verdict({ typed: 'nfc', name: 'Northfield', answerId: 'northfield' }));
    const look = (typed: string): [string, 'yes' | 'no'] => (typed === 'nf' ? ['Northfield', 'no'] : ['Northfeld', 'yes']);
    expect(await learn(learner(look))).toMatchObject({ looked: 2, spellings: 0, disputed: 2 });
    expect(((await hq().question('league-0')).content as SkyShotPrompt).answers).toEqual(content(0).answers);
  });

  it('leaves what it could not look at first in line when the searches run out', async () => {
    await add(0);
    await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor' }));
    expect(await learn({ ...learner(() => ['Brenmoor', 'yes']), take: async () => false })).toMatchObject({ looked: 0 });
    const [row] = await db.sql`SELECT learned_at, learn_tries FROM sky_shot_judgements`;
    expect(row).toMatchObject({ learned_at: null, learn_tries: 0 });
    let open = true;
    const search = async () => { open = false; return null; };
    expect(await learn({ ...learner(() => ['Brenmoor', 'yes']), open: () => open, search })).toMatchObject({ looked: 0, spent: true });
    expect((await db.sql`SELECT learned_at, learn_tries FROM sky_shot_judgements`)[0]).toMatchObject({ learned_at: null, learn_tries: 0 });
    expect(await learn(learner(() => ['Brenmoor', 'yes']))).toMatchObject({ looked: 1, answers: 1 });
  });

  it('leaves the questions of today alone, looks again at a refusal many ran into, and drops a verdict on a question HQ changed', async () => {
    for (let n = 0; n < 7; n += 1) await add(n);
    await hq().buildDays(1);
    await judgementStore.put('league-0', 'brenmoor', verdict({ typed: 'brenmoor' }));
    expect(await learn(learner(() => ['Brenmoor', 'yes']))).toMatchObject({ looked: 0 });
    const tomorrow = new Date('2026-12-22T15:00:00Z');
    const slow = learner(() => ['Brenmoor', 'yes'], tomorrow);
    const search = async (question: unknown, typed: string) => {
      await db.sql`UPDATE sky_shot_questions SET content = jsonb_set(content, '{rule}', '"Only clubs of the north."') WHERE id = 'league-0'`;
      return slow.search(question, typed);
    };
    expect(await learn({ ...slow, search })).toMatchObject({ looked: 1, answers: 0 });
    await add(8);
    for (let n = 0; n < 3; n += 1) await judgementStore.put('league-8', 'tarnwick', verdict({ typed: 'tarnwick', fits: false, name: null, tier: null }));
    expect(await learn(learner(() => ['Tarnwick', 'yes'], tomorrow))).toMatchObject({ looked: 1, disputed: 1 });
    expect(await judgementStore.get('league-8', 'tarnwick')).toMatchObject({ fits: false, unsure: true, name: 'Tarnwick' });
  });

  it('gives a new answer one rarity, also when two spellings of it arrive together', async () => {
    await add(0);
    const stored = await Promise.all([1, 4, 2].map((tier, n) => judgementStore.put('league-0', `brenmoor${n}`, verdict({ tier }))));
    expect(new Set(stored.map((row) => row.tier)).size).toBe(1);
  });

  it('swaps only the question the editor saw, and never a day that has begun', async () => {
    for (let n = 0; n < 8; n += 1) await add(n);
    await hq().buildDays(1);
    await db.sql`UPDATE sky_shot_days SET day = '2099-01-01'`;
    await expect(hq().swap('2099-01-01', 0, 'league-7', 'league-3')).rejects.toThrow(/changed this day/);
    await hq().swap('2099-01-01', 0, 'league-7', 'league-0');
    // The server's clock says tomorrow, the database's says it has begun.
    await db.sql`UPDATE sky_shot_days SET day = '2020-01-01'`;
    const early = createSkyShotHq({ sql: db.sql as never, now: () => new Date('2019-12-31T12:00:00Z'), contentStale: () => undefined, writeNames: async () => null });
    await expect(early.swap('2020-01-01', 0, 'league-0', 'league-7')).rejects.toThrow(/has begun/);
  });

  it('shows who reviewed a question, and that it changed since', async () => {
    const read = content(0);
    const origin = { reviews: [{ by: 'A reviewer', verdict: 'approved', note: '', at: '2026-12-20', hash: contentHash(read) }] };
    await db.sql`INSERT INTO sky_shot_questions (id, status, source, content, origin) VALUES ('league-0', 'draft', 'agent', ${db.sql.json(read)}, ${db.sql.json(origin)})`;
    expect((await hq().questions()).questions[0].reviews).toEqual([{ by: 'A reviewer', verdict: 'approved', note: '', at: '2026-12-20', changedSince: false }]);
    await hq().updateQuestion('league-0', { version: 1, content: { ...read, answers: read.answers.slice(1).map((a, tier) => ({ ...a, tier })) } } as never, null);
    const after = await hq().question('league-0');
    expect(after.origin.reviews[0].changedSince).toBe(true);
    expect(after.changes).toMatchObject([{ actor: 'hq', kind: 'edit', detail: 'removed Northfield; changed Varen, Ostra' }]);
    const [kept] = await db.sql`SELECT before FROM sky_shot_changes`;
    expect(kept.before).toEqual(read);
  });

  it('stops at the daily allowance, also when many ask at once', async () => {
    const cap = config.ANSWER_CHECK_DAILY_SEARCHES;
    await db.sql`INSERT INTO open_answer_checks (day, game, step, used) VALUES ((now() AT TIME ZONE 'UTC')::date, 'sky_shot', 'search', ${cap - 3})`;
    const taken = await Promise.all(Array.from({ length: 10 }, () => takeCheck('sky_shot', 'search')));
    expect(taken.filter(Boolean)).toHaveLength(3);
    expect(await takeCheck('another_game', 'search')).toBe(true);
    expect(await takeCheck('a_small_share', 'search', 0)).toBe(false);
  });
});
