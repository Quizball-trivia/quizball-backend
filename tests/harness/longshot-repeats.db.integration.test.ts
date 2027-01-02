import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * Longshot never asks the same twice, on real Postgres: the days it builds, a swap, and the Monday show's own pack.
 * Invented places only.
 *   LONGSHOT_REPEATS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_longshot
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.LONGSHOT_REPEATS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { createSkyShotHq } = await import('../../src/modules/sky-shot/sky-shot.questions.js');
const { buildDays } = await import('../../src/modules/sky-shot/sky-shot.seed.js');
const { ensureDefaultShowPack, resetDefaultShowPackMemory } = await import('../../src/modules/weekend-league/show-packs/default-pack.js');
const { readShowQuestions } = await import('../../src/modules/harness/harness.output.js');

const NOW = new Date('2027-01-08T10:00:00Z'); // Friday; the show is on Monday 11 January.
const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const KA = 'აბგდევზთიკლმნოპჟრსტუ', RU = 'абвгдежзиклмнопрстуф', EL = 'αβγδεζηθικλμνξοπρστυ', AR = 'ابتثجحخدذرزسشصضطظعغف';
/** A made-up name out of two numbers, in the letters of the language. */
const word = (n: number, letters: string) => [Math.floor(n / 20) % 20, n % 20, (n * 7) % 20, 0].map((i) => [...letters][i]).join('');
const says = (n: number) => Object.fromEntries(LANGS.map((l) => [l, l === 'ka' ? word(n, KA) : l === 'ru' ? word(n, RU) : l === 'el' ? word(n, EL) : l === 'ar' ? word(n, AR) : `Tal${word(n, 'abcdefghijklmnoprstu')}`]));
const ASK: Record<string, string> = { ka: 'დაასახელე ადგილი', ru: 'Назови место', el: 'Πες ένα μέρος', ar: 'اذكر مكانا' };
/** Eight answers of its own per question; `like` takes those of another one. */
const content = (n: number, like = n) => ({
  kind: 'place', rule: 'Any place.', open: false, question: Object.fromEntries(LANGS.map((l) => [l, `${ASK[l] ?? 'Name a place'} ${n}`])),
  answers: Array.from({ length: 8 }, (_, i) => ({ id: `a${i}`, name: says(like * 8 + i), alt: [], tier: i % 5 })),
});
const hq = () => createSkyShotHq({ sql: db.sql as never, now: () => NOW, contentStale: () => undefined, writeNames: async () => null });
const add = async (from: number, to: number) => { for (let n = from; n < to; n += 1) await hq().createQuestion({ id: `place-${n}`, content: content(n), status: 'ready', source: 'owner', note: '' } as never, null); };
const store = (day: string, number: number, ids: number[]) => db.sql`INSERT INTO sky_shot_days (day, number, content_version, prompts) VALUES (${day}, ${number}, 1, ${db.sql.json({ prompts: ids.map((n) => ({ ...content(n), id: `place-${n}` })) } as never)})`;
const showed = (date: string, ids: number[]) => db.sql`INSERT INTO wl_show_packs (slug, event_date, pack) VALUES ('orshabatoba', ${date}, ${db.sql.json({ slug: 'orshabatoba', eventDate: date, rounds: [{ kind: 'sky_shot', title: { ka: 'x', en: 'x' }, questions: ids.map((n) => ({ prompt: { ka: `ka ${n}`, en: `show ${n}` }, sky: { people: false, answers: content(n).answers.map((a) => ({ n: a.name, a: a.alt, t: a.tier })) } })) }] } as never)})`;
const inDays = async () => new Set((await db.sql<Array<{ id: string }>>`SELECT p->>'id' AS id FROM sky_shot_days, jsonb_array_elements(prompts->'prompts') p`).map((r) => r.id));

describe.skipIf(!url)('Longshot without repeats on real Postgres', () => {
  beforeAll(async () => { await db.sql`SELECT 1`; });
  beforeEach(async () => { resetDefaultShowPackMemory(); await db.sql`TRUNCATE sky_shot_questions, sky_shot_days, sky_shot_changes, wl_show_packs CASCADE`; });
  afterAll(async () => { await db.sql.end(); });

  it('builds no day with a question that asks what a day, a show or another ready one asks', async () => {
    await add(0, 7);
    await store('2027-01-08', 27, [0, 1, 2, 3, 4, 5, 6]);
    await showed('2026-12-14', [20]);
    for (const [id, c] of [['again', content(90, 3)], ['of-the-show', content(91, 20)]] as const) await hq().createQuestion({ id, content: c, status: 'ready', source: 'owner', note: '' } as never, null);
    await add(30, 36);
    await hq().createQuestion({ id: 'side-by-side', content: content(92, 30), status: 'ready', source: 'owner', note: '' } as never, null);
    const short = await buildDays(db.sql as never, { count: 0, ahead: 2, dryRun: false, now: NOW });
    expect(short).toMatchObject({ built: 0, missing: 1, left: 6 });
    expect([...short.repeats].sort()).toEqual(['again', 'of-the-show', 'side-by-side']);
    await add(36, 37);
    expect(await buildDays(db.sql as never, { count: 0, ahead: 2, dryRun: false, now: NOW })).toMatchObject({ built: 1, missing: 0 });
    expect([...(await inDays())].filter((id) => !id.startsWith('place-'))).toEqual([]);
  });

  it('compares with a played question as it was played, not as the library has it now', async () => {
    await add(0, 7);
    await store('2027-01-01', 20, [0, 1, 2, 3, 4, 5, 6]);
    await db.sql`UPDATE sky_shot_questions SET content = ${db.sql.json(content(70) as never)} WHERE id = 'place-3'`;
    await hq().createQuestion({ id: 'old-3', content: content(93, 3), status: 'ready', source: 'owner', note: '' } as never, null);
    expect((await buildDays(db.sql as never, { count: 0, ahead: 1, dryRun: false, now: NOW })).repeats).toEqual(['old-3']);
  });

  it('a day and a show that start together never take the same question', async () => {
    await add(0, 17);
    await Promise.all([buildDays(db.sql as never, { count: 0, ahead: 1, dryRun: false, now: NOW }), ensureDefaultShowPack('orshabatoba', '2027-01-11', NOW)]);
    const [{ ids }] = await db.sql<Array<{ ids: string[] }>>`SELECT ARRAY(SELECT jsonb_array_elements_text(jsonb_path_query_array(pack, '$.rounds[*].questions[*].sky.library_id'))) AS ids FROM wl_show_packs`;
    const days = await inDays();
    expect([ids.length, days.size, ids.filter((id) => days.has(id))]).toEqual([10, 7, []]);
  });

  it('swaps none in that repeats another day, but takes one that repeats only the question it replaces', async () => {
    await add(0, 14);
    await store('2099-01-09', 28, [0, 1, 2, 3, 4, 5, 6]);
    await store('2099-01-10', 29, [7, 8, 9, 10, 11, 12, 13]);
    for (const [id, like] of [['like-3', 3], ['like-8', 8]] as const) await hq().createQuestion({ id, content: content(90 + like, like), status: 'ready', source: 'owner', note: '' } as never, null);
    await expect(hq().swap('2099-01-10', 0, 'like-3', 'place-7')).rejects.toThrow('asks the same as place-3, in the day of 2099-01-09');
    await hq().swap('2099-01-10', 1, 'like-8', 'place-8');
    expect((await inDays()).has('like-8')).toBe(true);
  });

  it('gives the show new questions, repeats the daily only when it must, and never an earlier show', async () => {
    await add(0, 19);
    await store('2027-01-01', 20, [0, 1, 2, 3, 4, 5, 6]);
    await showed('2027-01-04', [2]);
    const pack = async (date: string) => (await db.sql<Array<{ ids: string[] }>>`SELECT ARRAY(SELECT jsonb_array_elements_text(jsonb_path_query_array(pack, '$.rounds[*].questions[*].sky.library_id'))) AS ids FROM wl_show_packs WHERE event_date = ${date}`)[0]?.ids;
    expect(await ensureDefaultShowPack('orshabatoba', '2027-01-11', NOW)).toBe('built');
    expect(await pack('2027-01-11')).toEqual(Array.from({ length: 10 }, (_, i) => `place-${7 + i}`));
    // Two new ones are left: filled up with the oldest daily, without the one a show asked.
    resetDefaultShowPackMemory();
    expect(await ensureDefaultShowPack('orshabatoba', '2027-01-18', NOW)).toBe('short');
    await add(40, 42);
    resetDefaultShowPackMemory();
    expect(await ensureDefaultShowPack('orshabatoba', '2027-01-18', NOW)).toBe('built');
    expect(await pack('2027-01-18')).toEqual(['place-17', 'place-18', 'place-40', 'place-41', 'place-0', 'place-1', 'place-3', 'place-4', 'place-5', 'place-6']);
  });

  it('warns in HQ days before a show that would repeat the daily', async () => {
    const said = (now = NOW) => db.sql.begin((tx) => readShowQuestions(tx as never, now));
    await add(0, 9);
    // Nine new ones, and three that only look new.
    for (const [id, like] of [['like-1', 1], ['like-2', 2], ['like-3', 3]] as const) await hq().createQuestion({ id, content: content(90 + like, like), status: 'ready', source: 'owner', note: '' } as never, null);
    expect(await said()).toContain('only 9 of 10 new ones are left');
    expect(await said(new Date('2027-01-05T10:00:00Z'))).toBeNull();
    await add(9, 10);
    expect(await said()).toBeNull();
    // Loaded by hand, without library ids: known by what it asks.
    await showed('2027-01-11', [30, 31, 32]);
    expect(await said()).toBeNull();
    await store('2027-01-09', 28, [30, 40, 41, 42, 43, 44, 45]);
    expect(await said()).toContain('repeats 1 of 3 questions');
    // The show before asked one of them too. Nobody started it, so nobody has met it; once it has run, it counts.
    await showed('2027-01-04', [31]);
    await db.sql`DELETE FROM wl_tournaments WHERE config->>'event_slug' = 'orshabatoba'`;
    const [show] = await db.sql<Array<{ id: string }>>`INSERT INTO wl_tournaments (status, config) VALUES ('entry_open', ${db.sql.json({ event_slug: 'orshabatoba', event_date: '2027-01-04' })}) RETURNING id`;
    expect(await said()).toContain('repeats 1 of 3 questions');
    await db.sql`UPDATE wl_tournaments SET status = 'completed', qualifier_starts_at = now() WHERE id = ${show!.id}`;
    expect(await said()).toContain('repeats 2 of 3 questions');
    await db.sql`DELETE FROM wl_tournaments WHERE id = ${show!.id}`;
  });
});
