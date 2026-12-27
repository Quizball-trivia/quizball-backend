import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { inventedPack } from '../draft/draft.fixture.js';

/**
 * Opt-in, real PostgreSQL with every migration applied. Everything in it is invented, and the three games' tables are emptied first:
 *   DAY_READERS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_<name>
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read) }));
const url = process.env.DAY_READERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { dayReaders, daysForPerson, planBadDays, readerNotes } = await import('../../src/modules/harness/harness.days.readers.js');
const { loadDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { BIG_NATIONS, raceDay, tiredNations } = await import('../../src/modules/harness/harness.days.race.js');
const { BOARD_LANGUAGES } = await import('../../src/modules/harness/harness.days.checks.js');
const { boardsVersion } = await import('../../src/modules/codenames/codenames.word-days.js');
const { dealDaily } = await import('../../src/modules/codenames/codenames.words.js');
const { raceTournamentDataSchema } = await import('../../src/modules/room/games/football-race/football-race.rules.js');

const NOW = new Date('2027-03-01T10:00:00Z');
const [TODAY, OPEN, NEXT] = ['2027-03-01', '2027-03-03', '2027-03-04'];

const LETTERS: Record<string, string> = { ar: 'بتثجحخدذرز', el: 'αβγδεζηθικ', ka: 'აბგდევზთიკ', ru: 'абвгдежзик' };
const wordOf = (lang: string, i: number) => { const a = LETTERS[lang] ?? 'bcdfghjklm'; return `${a[0]}${a[Math.floor(i / 100)]}${a[Math.floor(i / 10) % 10]}${a[i % 10]}${LETTERS[lang] ? a[1] : lang}`; };
const deckOf = (lang: string) => Array.from({ length: 160 }, (_, i) => ({ id: `${lang}-${i}`, lang, word: wordOf(lang, i), football: `pitch ${i}`, other: `home ${i}`, clues: [`Quib${Math.floor(i / 4)}k`, `Vlem${i % 40}k`] }));
let seed = 11;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

const L = (en: string) => ({ en, es: en, ka: en, tr: en });
const names = [...[...BIG_NATIONS].slice(0, 8), 'Moon', 'Mars', 'Venus', 'Pluto', 'Ceres', 'Io', 'Rhea', 'Titan', 'Dione', 'Eris'];
const metrics = Array.from({ length: 24 }, (_, m) => ({ id: `m${m}`, family: `f${m % 5}`, dir: m % 3 === 0 ? 'low' : 'high', unwanted: false, decimals: 0, kind: 'count', label: L(`Kind ${m}`), keywords: '' }));
const cup = (id: string, turn: number) => raceTournamentDataSchema.parse({
  release: 'test-r1', cutoff: '2026-01-01', source: L('Invented'), tournament: { id, label: L(`Cup ${id}`) }, nations: names.map((n, i) => ({ id: n, code: `C${i}`, flag: 'xx', name: L(n), tier: i })),
  scopes: [{ id: 'all', label: L('All') }, { id: 'late', label: L('Late') }], families: Array.from({ length: 5 }, (_, f) => ({ id: `f${f}`, label: L(`Family ${f}`) })), metrics,
  stats: metrics.flatMap((m, mi) => ['all', 'late'].map((scope, si) => ({ id: `${scope}.${m.id}`, scope, metric: m.id, values: Object.fromEntries(names.map((n, ni) => [n, (ni * (mi + 3) * 7 + mi * 11 + si * 5 + ni * ni * (mi % 4) + turn * ni) % 97])) }))),
});

describe.skipIf(!url)('stored days of Horserace, Codenames and Football Draft, on real Postgres', { timeout: 60_000 }, () => {
  const set = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const readOf = async (game: string, day: string) => (await db.sql<Array<{ state: string; note: string; parts: Array<{ part: string; hard?: true }> }>>`SELECT state, note, parts FROM harness.day_reads WHERE game = ${game} AND day = ${day}`)[0];
  const boardsOn = async (day: string) => (await db.sql<Array<{ boards: Record<string, { cards: Array<{ id: string; word: string; kind: string }> }> }>>`SELECT boards FROM codenames_word_days WHERE day = ${day}`)[0]!.boards;
  /** The judge's answer to the open reading; returns the languages he was given. */
  const answer = (weak: Record<string, { reasons: string[]; words?: string[] }> = {}) => db.sql.begin(async (tx) => {
    const [r] = await tx<Array<{ id: string; items: Array<{ id: string }>; made: Array<{ items: Array<{ key: string }> }> }>>`SELECT r.id, r.made, j.input->'items' AS items FROM harness.day_readings r JOIN harness.jobs j ON j.input->>'reading' = r.id::text WHERE r.status = 'reading' AND r.game = 'codenames'`;
    const langs = r!.made[0]!.items.map((i) => i.key);
    await tx`UPDATE harness.day_readings SET answer = ${tx.json(r!.items.map((i, n) => ({ id: i.id, verdict: weak[langs[n]!] ? 'weak' : 'good', reasons: [], right: 50, doubt: '', why: 'invented', ...weak[langs[n]!] })) as never)} WHERE id = ${r!.id}`;
    return langs;
  });
  const storeBoards = async (day: string, number: number) => {
    const boards = Object.fromEntries(BOARD_LANGUAGES.map((lang) => [lang, dealDaily(deckOf(lang) as never, random)!]));
    await db.sql`INSERT INTO codenames_word_days (day, number, content_version, boards) VALUES (${day}, ${number}, ${boardsVersion(boards as never)}, ${db.sql.json(boards as never)})`;
  };
  const tournaments = [cup('WC', 0), cup('EURO', 5)];
  const storeRace = async (day: string, number: number, racers?: string[]) => {
    const row = (await raceDay(day, tournaments, new Set(), number * 31))!;
    await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${number}, ${row.contentVersion}, ${db.sql.json((racers ? { ...row.content, racers } : row.content) as never)})`;
    return row.content.racers;
  };
  const clean = async () => {
    for (const t of ['football_race_days', 'football_race_tournaments', 'football_race_releases', 'codenames_word_days', 'draft_days', 'draft_packs', 'harness.day_reads', 'harness.replaced_days']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM room_pool WHERE game = 'codenames'`;
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'day_judge'`;
    await db.sql`DELETE FROM harness.day_readings WHERE game = 'codenames'`;
    await db.sql`DELETE FROM harness.events WHERE type = 'day_judge'`;
  };
  let switches: Array<{ key: string; value: unknown }> = [];
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 4, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never });
    switches = await db.sql`SELECT key, value FROM harness.policies WHERE key LIKE 'days.%'`;
  });
  beforeEach(async () => {
    await clean();
    for (const game of ['football-race', 'codenames', 'draft']) { await set(`days.${game}.store`, true); await set(`days.${game}.judge`, true); }
    await set('days.readers.stored', false); await set('days.readers.per_day', 40); await set('days.readers.tries', 2);
    await db.sql`INSERT INTO room_pool ${db.sql(BOARD_LANGUAGES.flatMap((lang) => deckOf(lang).map((w) => ({ game: 'codenames', item_id: w.id, difficulty: 'easy', fingerprint: w.id, payload: db.sql.json(w) as never, tags: [`word-${lang}`] }))))}`;
    await db.sql`INSERT INTO football_race_releases (release, cutoff) VALUES ('test-r1', '2026-01-01')`;
    for (const t of tournaments) await db.sql`INSERT INTO football_race_tournaments (release, tournament, payload, checksum) VALUES ('test-r1', ${t.tournament.id}, ${db.sql.json(t as never)}, ${'0'.repeat(64)})`;
  });
  afterAll(async () => { if (db.sql) { await clean(); for (const s of switches) await set(s.key, s.value); await db.sql.end(); } });

  it('Codenames: every language is read, only the word that spoils a board leaves, and only that board is read again', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    const read: string[] = [];
    expect(await dayReaders.round('codenames', NOW)).toEqual([]);
    const out = before.ka!.cards.find((c) => c.kind === 'owngoal')!.word;
    for (let i = 0; i < 3; i += 1) { read.push(...await answer({ ka: { reasons: ['forbidden word'], words: [out] } })); if (i < 2) expect(await dayReaders.round('codenames', NOW)).toEqual([]); }
    expect(read.sort()).toEqual([...BOARD_LANGUAGES].sort());
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    const after = await boardsOn(OPEN);
    expect(BOARD_LANGUAGES.filter((l) => JSON.stringify(after[l]) !== JSON.stringify(before[l]))).toEqual(['ka']);
    expect(after.ka!.cards.filter((c, i) => c.id !== before.ka!.cards[i]!.id)).toHaveLength(1);
    expect(after.ka!.cards.some((c) => c.word === out)).toBe(false);
    await dayReaders.round('codenames', NOW);
    expect(await answer()).toEqual(['ka']);
    await dayReaders.round('codenames', NOW);
    expect((await readOf('codenames', OPEN))!.state).toBe('good');
    expect([...(await readerNotes('codenames', OPEN)).values()]).toContain('Day Judge: good. invented');
  });

  it('Codenames: after two tries a person is asked, unless a word only tempts; what a person puts back stays', async () => {
    const toTheEnd = async (day: string, reasons: string[], now: Date) => {
      await storeBoards(day, 1);
      for (let i = 0; i < 12; i += 1) {
        await dayReaders.round('codenames', now);
        if (['good', 'person'].includes((await readOf('codenames', day))?.state ?? '')) return;
        const word = (await boardsOn(day)).el!.cards.find((c) => c.kind === 'theirs')!.word;
        if ((await db.sql`SELECT 1 FROM harness.day_readings WHERE status = 'reading' AND answer IS NULL`).length) await answer({ el: { reasons, words: [word] } });
      }
    };
    await toTheEnd(OPEN, ['clue leads nowhere'], NOW);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: 'it was made again 2 times already' });
    expect((await daysForPerson(NOW)).get('codenames')).toEqual([OPEN]);
    expect((await readerNotes('codenames', OPEN)).get(0)).toContain('Waits for a person');
    const plans = await db.sql<Array<{ plan: string }>>`SELECT plan FROM harness.replaced_days WHERE game = 'codenames' ORDER BY id`;
    expect(plans).toHaveLength(2);
    // The newest first, as with every plan.
    for (const { plan } of [...plans].reverse()) expect(await undoPlan('codenames', plan, true, NOW)).toMatchObject([{ day: OPEN, done: true }]);
    await set('days.readers.per_day', 0);
    await dayReaders.round('codenames', NOW);
    expect(await db.sql`SELECT 1 FROM harness.replaced_days WHERE undone_at IS NULL`).toHaveLength(0);
    await set('days.readers.per_day', 40);
  });

  it('Codenames: after two tries a board where a word only tempts is played, with the note beside it', async () => {
    await storeBoards(OPEN, 1);
    for (let i = 0; i < 12 && (await readOf('codenames', OPEN))?.state !== 'good'; i += 1) {
      await dayReaders.round('codenames', NOW);
      const word = (await boardsOn(OPEN)).el!.cards.find((c) => c.kind === 'theirs')!.word;
      if ((await db.sql`SELECT 1 FROM harness.day_readings WHERE game = 'codenames' AND status = 'reading' AND answer IS NULL`).length) await answer({ el: { reasons: ['trap word'], words: [word] } });
    }
    expect((await readOf('codenames', OPEN))!.state).toBe('good');
    expect(await db.sql`SELECT 1 FROM harness.replaced_days WHERE game = 'codenames'`).toHaveLength(2);
    expect((await daysForPerson(NOW)).size).toBe(0);
    expect([...(await readerNotes('codenames', OPEN)).values()]).toContain('Day Judge: weak. invented');
  });

  it('a day the team marked meanwhile is not replaced and takes no other day\'s turn; a judgment of another board counts for nothing', async () => {
    await storeBoards(OPEN, 3);
    const [{ v }] = await db.sql<[{ v: string }]>`SELECT content_version::text AS v FROM codenames_word_days`;
    const { cards } = (await boardsOn(OPEN)).en!;
    const plan = async (words: string[]) => (await planBadDays('codenames', { from: OPEN, to: OPEN, now: NOW, judged: { [OPEN]: { en: { why: 'invented', words } } } })).plan.days.length;
    expect(await plan([cards[0]!.word])).toBe(1);
    expect(await plan(['Nowhere'])).toBe(0);
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state, parts) VALUES ('codenames', ${OPEN}, ${v}, 'again', ${db.sql.json([{ part: 'en', print: 'x', said: { id: '', verdict: 'weak', reasons: [], right: null, doubt: '', why: '' } }])})`;
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, title, mark, member, member_id) VALUES ('codenames', 'days', ${`${OPEN}:0`}, 'invented', 'bad', 'test', 'test')`;
    try {
      expect(await dayReaders.round('codenames', NOW)).toEqual([]);
      expect((await readOf('codenames', OPEN))!.state).toBe('reading');
    } finally { await db.sql`DELETE FROM harness.content_marks WHERE game = 'codenames' AND member_id = 'test'`; }
  });

  it('never changes today or tomorrow, marks what goes out unread, and leaves days from before alone until the switch is on', async () => {
    await storeBoards(TODAY, 1); await storeBoards(OPEN, 3); await storeBoards(NEXT, 4);
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state) SELECT 'codenames', day, content_version, 'old' FROM codenames_word_days WHERE day <> ${TODAY}`;
    expect(await dayReaders.round('codenames', NOW)).toEqual([]);
    expect((await readOf('codenames', TODAY))!.state).toBe('late');
    expect(await db.sql`SELECT 1 FROM harness.day_readings WHERE game = 'codenames'`).toHaveLength(0);
    await set('days.readers.stored', true);
    await dayReaders.round('codenames', NOW);
    expect(await db.sql`SELECT made->0->>'day' AS day FROM harness.day_readings WHERE game = 'codenames'`).toEqual([{ day: OPEN }]);
    await db.sql`DELETE FROM harness.day_readings WHERE game = 'codenames'`;
    await set('days.codenames.judge', false);
    await dayReaders.round('codenames', NOW);
    expect(await db.sql`SELECT 1 FROM harness.day_readings WHERE game = 'codenames'`).toHaveLength(0);
  });

  it('Horserace: a race with a tired nation is made again until code finds no fault, and the plan can be undone', async () => {
    const racers = await storeRace(OPEN, 3);
    for (const [i, day] of ['2027-02-27', '2027-02-28'].entries()) await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${i + 1}, 1, ${db.sql.json({ racers: [racers[0]!, `A${i}`, `B${i}`, `C${i}`] })})`;
    const all = () => db.sql`SELECT day::text AS day, content_version, race FROM football_race_days ORDER BY day`;
    const before = await all();
    const { plan, bad, read } = await planBadDays('football-race', { from: OPEN, to: NEXT, now: NOW });
    expect({ read, bad }).toEqual({ read: 1, bad: [{ day: OPEN, faults: [{ part: 'race', why: `${racers[0]}: more than 2 races in 7 days` }] }] });
    expect(await all()).toEqual(before);
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ done: true }]);
    expect((await planBadDays('football-race', { from: OPEN, to: NEXT, now: NOW })).bad).toEqual([]);
    await undoPlan('football-race', plan.id, true, NOW);
    expect(await all()).toEqual(before);
    // What a person put back is not taken away again.
    expect(await dayReaders.round('football-race', NOW)).toEqual([]);
    expect(await readOf('football-race', OPEN)).toMatchObject({ state: 'person', note: 'a person put it back' });

    await db.sql`DELETE FROM harness.replaced_days`; await db.sql`DELETE FROM harness.day_reads`;
    expect(await dayReaders.round('football-race', NOW)).toEqual([OPEN]);
    // Undone before the next round has looked at it: it stays as the person left it.
    const [{ plan: own }] = await db.sql<[{ plan: string }]>`SELECT plan FROM harness.replaced_days WHERE undone_at IS NULL`;
    await undoPlan('football-race', own, true, NOW);
    expect(await dayReaders.round('football-race', NOW)).toEqual([]);
    expect(await all()).toEqual(before);
    expect(await readOf('football-race', OPEN)).toMatchObject({ state: 'person', note: 'a person put it back' });

    await db.sql`DELETE FROM harness.replaced_days`; await db.sql`DELETE FROM harness.day_reads`;
    expect(await dayReaders.round('football-race', NOW)).toEqual([OPEN]);
    await dayReaders.round('football-race', NOW);
    expect((await readOf('football-race', OPEN))!.state).toBe('good');
    const now = await all() as unknown as Array<{ day: string; race: { racers: string[] } }>;
    const mine = now.find((r) => r.day === OPEN)!.race.racers;
    expect(mine.some((n) => tiredNations(OPEN, now.map((r) => ({ day: r.day, racers: r.race.racers }))).has(n))).toBe(false);
  });

  it('Horserace: a good day is checked again when one before it changed, by whatever hand', async () => {
    const racers = await storeRace('2027-03-06', 6);
    await dayReaders.round('football-race', NOW);
    expect((await readOf('football-race', '2027-03-06'))!.state).toBe('good');
    for (const [i, day] of ['2027-03-01', '2027-03-02'].entries()) await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${i + 1}, 1, ${db.sql.json({ racers: [racers[0]!, `A${i}`, `B${i}`, `C${i}`] })})`;
    expect(await dayReaders.round('football-race', NOW)).toEqual(['2027-03-06']);
  });

  it('Codenames: with the tries used up, a fault code finds is mended and nothing else', async () => {
    await set('days.readers.tries', 0);
    await storeBoards(OPEN, 3);
    const boards = await boardsOn(OPEN);
    boards.ka!.cards[1]!.word = boards.ka!.cards[0]!.word;
    await db.sql`UPDATE codenames_word_days SET boards = ${db.sql.json(boards as never)}`;
    for (let i = 0; i < 3; i += 1) { await dayReaders.round('codenames', NOW); await answer({ en: { reasons: ['forbidden word'], words: [boards.en!.cards[0]!.word] } }); }
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    const after = await boardsOn(OPEN);
    expect(BOARD_LANGUAGES.filter((l) => JSON.stringify(after[l]!.cards) !== JSON.stringify(boards[l]!.cards))).toEqual(['ka']);
  });

  it('Codenames: a board the judge keeps leaving out does not hold up the others', async () => {
    await storeBoards(OPEN, 3);
    const boards = await boardsOn(OPEN);
    for (let i = 0; i < 8; i += 1) {
      await dayReaders.round('codenames', NOW);
      const now = await boardsOn(OPEN);
      if (JSON.stringify(now.ar) !== JSON.stringify(boards.ar)) break;
      if (!(await db.sql`SELECT 1 FROM harness.day_readings WHERE game = 'codenames' AND status = 'reading' AND answer IS NULL`).length) continue;
      await answer();
      await db.sql`UPDATE harness.day_readings r SET answer = (SELECT coalesce(jsonb_agg(a), '[]') FROM jsonb_array_elements(r.answer) a WHERE a->>'id' <> ${`${OPEN}:`} || (SELECT n - 1 FROM jsonb_array_elements(r.made->0->'items') WITH ORDINALITY x(i, n) WHERE i->>'key' = 'ar')::text) WHERE status = 'reading' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.made->0->'items') i WHERE i->>'key' = 'ar')`;
    }
    const after = await boardsOn(OPEN);
    expect(BOARD_LANGUAGES.filter((l) => JSON.stringify(after[l]) !== JSON.stringify(boards[l]))).toEqual(['ar']);
  });

  it('Codenames: a reading nobody answers is given up after a day', async () => {
    await storeBoards(OPEN, 3);
    await dayReaders.round('codenames', NOW);
    await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours' WHERE game = 'codenames'`;
    await dayReaders.round('codenames', NOW);
    expect(await db.sql`SELECT status FROM harness.day_readings WHERE game = 'codenames' ORDER BY created_at`).toEqual([{ status: 'failed' }, { status: 'reading' }]);
  });

  it('Football Draft: a day code cannot make better waits for a person, and is looked at again a day later', async () => {
    await db.sql`INSERT INTO draft_packs (release, pack, active) VALUES ('test-r1', ${db.sql.json(inventedPack() as never)}, true)`;
    const setup = { release: 'test-r1', leagueId: 'sol', era: 'all', formation: '4-3-3', seed: 'a'.repeat(32) };
    await db.sql`INSERT INTO draft_days (day, number, content_version, setup) VALUES (${OPEN}, 3, 77, ${db.sql.json(setup)})`;
    expect(await dayReaders.round('draft', NOW)).toEqual([]);
    expect(await readOf('draft', OPEN)).toMatchObject({ state: 'person', note: 'nothing better could be made', parts: [{ part: 'draft', hard: true }] });
    expect((await db.sql`SELECT content_version::int AS v, setup FROM draft_days WHERE day = ${OPEN}`)[0]).toEqual({ v: 77, setup });
    expect(await db.sql`SELECT message FROM harness.events WHERE type = 'day_judge'`).toHaveLength(1);
    await dayReaders.round('draft', NOW);
    expect(await db.sql`SELECT message FROM harness.events WHERE type = 'day_judge'`).toHaveLength(1);
    expect((await daysForPerson(NOW)).get('draft')).toEqual([OPEN]);
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours'`;
    await dayReaders.round('draft', NOW);
    expect(await db.sql`SELECT message FROM harness.events WHERE type = 'day_judge'`).toHaveLength(2);
  });
});
