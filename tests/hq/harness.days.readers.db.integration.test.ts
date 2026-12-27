import { randomUUID } from 'node:crypto';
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

const { coverage, dayReaders, mayReplace, planBadDays, readerNotes } = await import('../../src/modules/harness/harness.days.readers.js');
const { loadDays, undoPlan } = await import('../../src/modules/harness/harness.days.remake.js');
const { drawnDays } = await import('../../src/modules/harness/harness.days.drawn.js');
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
  const openOf = async (second = false) => (await db.sql<Array<{ id: string; items: Array<{ id: string; text: string }>; made: Array<{ day: string; items: Array<{ key: string }> }>; job: string; not_by: string | null }>>`
    SELECT r.id, r.made, j.id AS job, j.input->'items' AS items, j.input->>'not_by' AS not_by FROM harness.day_readings r JOIN harness.jobs j ON j.input->>'reading' = r.id::text WHERE r.status = 'reading' AND r.answer IS NULL AND r.game = ${second ? 'codenames/second' : 'codenames'}`)[0];
  type Weak = Record<string, { verdict?: 'ok'; reasons: string[]; words?: string[] }>;
  /** What a worker does with the open reading, through the database's own function; returns the languages it was given. */
  const answer = async (weak: Weak = {}, { second = false, out = [] as string[], model = second ? 'gpt-moon-1' : 'claude-moon-1' } = {}) => {
    const r = await openOf(second);
    if (!r) return null;
    const langs = r.made[0]!.items.map((i) => i.key);
    const items = r.items.flatMap((i, n) => (out.includes(langs[n]!) ? [] : [{ id: i.id, verdict: weak[langs[n]!] ? 'weak' : 'good', reasons: [], right: 50, doubt: '', why: 'invented', ...weak[langs[n]!] }]));
    const token = randomUUID();
    const [j] = await db.sql<Array<{ agent_slug: string }>>`UPDATE harness.jobs SET status = 'running', attempts = attempts + 1, lease_token = ${token}, lease_until = clock_timestamp() + interval '1 hour', started_at = now() WHERE id = ${r.job} RETURNING agent_slug`;
    const [run] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${r.job}, ${j!.agent_slug}, 'any', ${model}, 't', 't', 'succeeded') RETURNING id`;
    expect((await db.sql`SELECT harness.day_judge_done(${r.job}, ${token}, ${run!.id}, ${db.sql.json(items as never)}) AS ok`)[0]!.ok).toBe(true);
    await db.sql`UPDATE harness.jobs SET status = 'done', finished_at = now(), lease_token = NULL, lease_until = NULL WHERE id = ${r.job}`;
    return langs;
  };
  const forbidden = async (day: string, lang: string): Promise<Weak> => ({ [lang]: { reasons: ['forbidden word'], words: [(await boardsOn(day))[lang]!.cards.find((c) => c.kind === 'owngoal')!.word] } });
  /** Rounds in which the first reader answers `first` and the second `second`, until `stop` or nothing is asked any more. Returns the days made again. */
  const rounds = async (first: Weak, second: Weak | null, stop: () => Promise<boolean> = () => Promise.resolve(false), most = 14) => {
    const done: string[] = [];
    for (let i = 0; i < most; i += 1) {
      done.push(...await dayReaders.round('codenames', NOW));
      if (await stop()) break;
      const said = await answer(first);
      if (second) await answer(second, { second: true });
      if (!said && !(await openOf(true)) && i > 6) break;
    }
    return done;
  };
  const stateOf = async (day: string) => (await readOf('codenames', day))?.state;
  /** Both readers find `lang` bad, and a new board waits to be read. */
  const untilMade = async (lang: string) => {
    const weak = await forbidden(OPEN, lang);
    await rounds(weak, weak, async () => JSON.stringify((await readOf('codenames', OPEN))?.parts ?? []).includes('"made"'));
    await dayReaders.round('codenames', NOW);
    return weak;
  };
  /** Runs `between` while a round waits for the row of a day it is about to change. */
  const heldUp = async (table: string, day: string, round: () => Promise<string[]>, between: (tx: postgres.TransactionSql) => Promise<unknown>, lock = 'FOR UPDATE') => {
    let going: Promise<string[]> = Promise.resolve([]);
    await db.sql.begin(async (tx) => {
      await tx.unsafe(`SELECT 1 FROM ${table} WHERE day = '${day}' ${lock}`);
      going = round();
      for (let i = 0; i < 200 && !(await db.sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).length; i += 1) await new Promise((r) => setTimeout(r, 10));
      expect(await db.sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).not.toHaveLength(0);
      await between(tx);
    });
    return going;
  };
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
    await db.sql`DELETE FROM harness.day_readings WHERE game LIKE 'codenames%'`;
    await db.sql`DELETE FROM harness.runs`;
    for (const t of ['codenames_runs', 'football_race_runs', 'draft_runs_budget', 'draft_runs_classic', 'draft_runs_knowledge', 'harness.worker_skills']) await db.sql.unsafe(`DELETE FROM ${t}`);
    await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'test'`;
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
    await set('days.readers.stored', false); await set('days.readers.per_day', 400); await set('days.readers.replace', true); await set('days.readers.tries', 2);
    await db.sql`INSERT INTO harness.worker_skills (skill) VALUES ('day_judge:codenames')`;
    await db.sql`INSERT INTO room_pool ${db.sql(BOARD_LANGUAGES.flatMap((lang) => deckOf(lang).map((w) => ({ game: 'codenames', item_id: w.id, difficulty: 'easy', fingerprint: w.id, payload: db.sql.json(w) as never, tags: [`word-${lang}`] }))))}`;
    await db.sql`INSERT INTO football_race_releases (release, cutoff) VALUES ('test-r1', '2026-01-01')`;
    for (const t of tournaments) await db.sql`INSERT INTO football_race_tournaments (release, tournament, payload, checksum) VALUES ('test-r1', ${t.tournament.id}, ${db.sql.json(t as never)}, ${'0'.repeat(64)})`;
  });
  afterAll(async () => { if (db.sql) { await clean(); for (const s of switches) await set(s.key, s.value); await db.sql.end(); } });

  it('Codenames: a board changes only when both makers call it bad, and only for one that was read and is good', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    const weak = await forbidden(OPEN, 'ka');
    const read: string[] = [];
    for (let i = 0; i < 3; i += 1) { expect(await dayReaders.round('codenames', NOW)).toEqual([]); expect(await openOf(true)).toBeUndefined(); read.push(...(await answer(weak))!); }
    expect(read.sort()).toEqual([...BOARD_LANGUAGES].sort());
    await dayReaders.round('codenames', NOW);
    expect(await stateOf(OPEN)).toBe('second');
    const asked = (await openOf(true))!;
    expect(asked).toMatchObject({ not_by: 'claude-moon-1' });
    expect(JSON.stringify(asked.items)).not.toMatch(/invented|weak/);
    expect(await db.sql`SELECT agent_slug FROM harness.jobs WHERE id = ${asked.job}`).toEqual([{ agent_slug: 'day-judge-second' }]);
    expect(await answer(weak, { second: true })).toEqual(['ka']);
    // A new one is dealt, and waits beside the old one to be read.
    expect(await dayReaders.round('codenames', NOW)).toEqual([]);
    expect(await boardsOn(OPEN)).toEqual(before);
    await dayReaders.round('codenames', NOW);
    expect(await boardsOn(OPEN)).toEqual(before);
    expect(await answer()).toEqual(['ka']);
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    const after = await boardsOn(OPEN);
    expect(BOARD_LANGUAGES.filter((l) => JSON.stringify(after[l]) !== JSON.stringify(before[l]))).toEqual(['ka']);
    expect(after.ka!.cards.filter((c, i) => c.id !== before.ka!.cards[i]!.id)).toHaveLength(1);
    expect(after.ka!.cards.some((c) => c.word === weak.ka!.words![0])).toBe(false);
    // What was read is what went in: nothing is read twice.
    expect(await stateOf(OPEN)).toBe('good');
    await dayReaders.round('codenames', NOW);
    expect([await openOf(), await openOf(true)]).toEqual([undefined, undefined]);
    expect([...(await readerNotes('codenames', OPEN)).values()]).toContain('Day Judge: good. invented');
  });

  it('Codenames: when the second reader does not agree the day stays and passes, with both words beside it', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    expect(await rounds(await forbidden(OPEN, 'ka'), {}, async () => (await stateOf(OPEN)) === 'good')).toEqual([]);
    expect(await stateOf(OPEN)).toBe('good');
    expect(await boardsOn(OPEN)).toEqual(before);
    expect([...(await readerNotes('codenames', OPEN)).values()]).toContain('Day Judge: weak. invented Second reader: good. invented');
  });

  it('Codenames: with nobody free as second reader the day waits as it is, HQ says so, and other days go on', async () => {
    await storeBoards(OPEN, 1); await storeBoards(NEXT, 2);
    const before = await boardsOn(OPEN);
    const weak = await forbidden(OPEN, 'ka');
    expect(await rounds(weak, null, async () => (await stateOf(OPEN)) === 'second' && (await stateOf(NEXT)) !== 'reading')).toEqual([]);
    expect([await stateOf(OPEN), await boardsOn(OPEN)]).toEqual(['second', before]);
    expect((await readerNotes('codenames', OPEN)).get(0)).toContain('Waits for the second reader');
    expect((await coverage(NOW)).get('codenames')).toMatchObject({ days: 2, second: 2, unread: 0, next: OPEN });
    // One of the first one's own maker is no second reader, whatever its job was called.
    await answer(weak, { second: true, model: 'claude-moon-2' });
    expect(await rounds(weak, null, undefined, 3)).toEqual([]);
    expect([await stateOf(OPEN), await boardsOn(OPEN)]).toEqual(['second', before]);
  });

  it('with the main switch off nothing that players get is changed, and HQ says so', async () => {
    await set('days.readers.replace', false);
    await storeBoards(OPEN, 1);
    const racers = await storeRace(OPEN, 3);
    for (const [i, day] of ['2027-02-27', '2027-02-28'].entries()) await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${i + 1}, 1, ${db.sql.json({ racers: [racers[0]!, `A${i}`, `B${i}`, `C${i}`] })})`;
    const all = async () => [await db.sql`SELECT * FROM codenames_word_days`, await db.sql`SELECT * FROM football_race_days ORDER BY day`];
    const before = await all();
    const weak = await forbidden(OPEN, 'ka');
    expect(await rounds(weak, weak)).toEqual([]);
    expect(await dayReaders.round('football-race', NOW)).toEqual([]);
    expect(await all()).toEqual(before);
    expect([await stateOf(OPEN), (await readOf('football-race', OPEN))!.state]).toEqual(['again', 'again']);
    expect((await readerNotes('codenames', OPEN)).get(0)).toContain('changing days is switched off');
    expect((await coverage(NOW)).get('football-race')).toMatchObject({ bad: 1, next: OPEN });
  });

  it('Codenames: two new boards that are not good either never reach players, and a person is asked', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    const weak: Weak = { el: { reasons: ['clue leads nowhere'], words: [] } };
    expect(await rounds(weak, weak, async () => (await stateOf(OPEN)) === 'person')).toEqual([]);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: 'nothing better could be made' });
    expect(((await readOf('codenames', OPEN))!.parts as Array<{ part: string; tries?: number }>).find((p) => p.part === 'el')!.tries).toBe(2);
    expect(await boardsOn(OPEN)).toEqual(before);
    expect((await coverage(NOW)).get('codenames')!.person).toEqual([OPEN]);
    expect((await readerNotes('codenames', OPEN)).get(0)).toContain('Waits for a person');
    // Of the boards given out, `el` was read five times at most: twice as it was, and each new one once.
    expect(await db.sql`SELECT 1 FROM harness.day_readings WHERE game LIKE 'codenames%'`).toHaveLength(6);
  });

  it('Codenames: a board where a word only tempts both readers is played in the end, with the note beside it', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    const weak: Weak = { el: { reasons: ['trap word'], words: [] } };
    await rounds(weak, weak, async () => (await stateOf(OPEN)) === 'good');
    expect([await stateOf(OPEN), await boardsOn(OPEN)]).toEqual(['good', before]);
    expect((await coverage(NOW)).get('codenames')!.next).toBeNull();
    expect([...(await readerNotes('codenames', OPEN)).values()]).toContain('Day Judge: weak. invented Second reader: weak. invented');
  });

  it('Codenames: a board a reader leaves out is not read, never bad, and is asked for again a day later', async () => {
    await storeBoards(OPEN, 3);
    const before = await boardsOn(OPEN);
    for (let i = 0; i < 8 && (await stateOf(OPEN)) !== 'unread'; i += 1) { expect(await dayReaders.round('codenames', NOW)).toEqual([]); await answer({}, { out: ['ar'] }); }
    await dayReaders.round('codenames', NOW);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'unread', note: 'ar could not be read, after 3 tries' });
    expect(((await readOf('codenames', OPEN))!.parts as Array<{ part: string; said?: object }>).find((p) => p.part === 'ar')!.said).toBeUndefined();
    expect([await openOf(), await boardsOn(OPEN)]).toEqual([undefined, before]);
    expect((await coverage(NOW)).get('codenames')).toMatchObject({ unread: 1 });
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours'`;
    await dayReaders.round('codenames', NOW);
    expect(await answer()).toEqual(['ar']);
    await dayReaders.round('codenames', NOW);
    expect(await stateOf(OPEN)).toBe('good');
  });

  it('Codenames: a word counts only for the very board that was read, down to an explanation', async () => {
    await storeBoards(OPEN, 3);
    await dayReaders.round('codenames', NOW);
    const boards = await boardsOn(OPEN) as Record<string, { cards: Array<{ id: string; word: string; kind: string; other: string }> }>;
    const lang = (await openOf())!.made[0]!.items[0]!.key;
    boards[lang]!.cards.find((c) => c.kind === 'neutral')!.other = 'something else';
    await db.sql`UPDATE codenames_word_days SET boards = ${db.sql.json(boards as never)}, content_version = content_version + 1`;
    await answer({ [lang]: { reasons: ['forbidden word'], words: [] } });
    await dayReaders.round('codenames', NOW);
    const parts = (await readOf('codenames', OPEN))!.parts as Array<{ part: string; said?: object }>;
    expect(parts.filter((p) => p.said)).toHaveLength(3);
    expect(parts.find((p) => p.part === lang)!.said).toBeUndefined();
    expect((await openOf())!.made[0]!.items.map((i) => i.key)).toContain(lang);
  });

  it('Codenames: what changes while a replacement waits for the day\'s row stops it: the switch, a player, the word of a reader', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    await untilMade('ka');
    await answer();
    const go = () => dayReaders.round('codenames', NOW);
    expect(await heldUp('codenames_word_days', OPEN, go, () => set('days.readers.replace', false))).toEqual([]);
    expect([await stateOf(OPEN), await boardsOn(OPEN)]).toEqual(['again', before]);
    await set('days.readers.replace', true);
    // Another server took in a reader's word on it meanwhile.
    const { parts } = (await readOf('codenames', OPEN))!;
    expect(await heldUp('codenames_word_days', OPEN, go, () => db.sql`UPDATE harness.day_reads SET parts = ${db.sql.json(parts.map((p) => (p.part === 'ka' ? { ...p, second: { id: '', verdict: 'good', reasons: [], right: null, doubt: '', why: '', model: 'gpt-moon-1' } } : p)) as never)}`)).toEqual([]);
    expect(await boardsOn(OPEN)).toEqual(before);
    await db.sql`UPDATE harness.day_reads SET parts = ${db.sql.json(parts as never)}, state = 'again', content_version = (SELECT content_version FROM codenames_word_days)`;
    // As a start does it (daily.service.ts): the day FOR SHARE, then the run.
    expect(await heldUp('codenames_word_days', OPEN, go, (tx) => tx`INSERT INTO codenames_runs (id, guest_id, day, ranked, content_version, state, state_version, closes_at) VALUES (${randomUUID()}, ${randomUUID()}, ${OPEN}, false, 1, '{}', 0, (${OPEN}::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')`, 'FOR SHARE')).toEqual([]);
    expect(await boardsOn(OPEN)).toEqual(before);
    await db.sql`DELETE FROM codenames_runs`;
    await dayReaders.round('codenames', NOW);
    expect(await boardsOn(OPEN)).not.toEqual(before);
  });

  it('asks the clock again once it holds the day: what was in time before Georgian midnight is too late after it', async () => {
    const racers = await storeRace(OPEN, 3);
    for (const [i, day] of ['2027-02-27', '2027-02-28'].entries()) await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${day}, ${i + 1}, 1, ${db.sql.json({ racers: [racers[0]!, `A${i}`, `B${i}`, `C${i}`] })})`;
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-01T19:59:50Z') });
    try {
      expect(await heldUp('football_race_days', OPEN, () => dayReaders.round('football-race'), async () => vi.setSystemTime(new Date('2027-03-01T20:00:10Z')))).toEqual([]);
      expect(await db.sql`SELECT 1 FROM harness.replaced_days`).toHaveLength(0);
      await dayReaders.round('football-race');
      expect((await readOf('football-race', OPEN))!.state).toBe('late');
      // Its players get it at 07:00 in Georgia, 00:00 in Buenos Aires: until then it is open.
      vi.setSystemTime(new Date('2027-03-03T02:59:50Z'));
      expect((await coverage()).get('football-race')).toMatchObject({ days: 1, unread: 1, next: OPEN });
      vi.setSystemTime(new Date('2027-03-03T03:00:10Z'));
      expect((await coverage()).get('football-race')).toMatchObject({ days: 0, next: null });
    } finally { vi.useRealTimers(); }
  });

  it('Football Draft: a day somebody has played in any version is neither changed nor put back', async () => {
    const plan = { id: 'draft-test', game: 'draft' as const, madeAt: NOW.toISOString(), rooms: '', left: [], days: [{ day: OPEN, before: { number: 3, version: '77', content: { a: 1 }, apart: null }, after: { day: OPEN, number: 3, contentVersion: 78, content: { a: 2 } }, items: { before: [], after: [] }, state: 'good' as const }] };
    await db.sql`INSERT INTO draft_days (day, number, content_version, setup) VALUES (${OPEN}, 3, 77, '{"a":1}')`;
    const play = (variant: string) => db.sql.unsafe(`INSERT INTO draft_runs_${variant} (id, guest_id, day, ranked, content_version, state, state_version, closes_at) VALUES ('${randomUUID()}', '${randomUUID()}', '${OPEN}', false, 77, '{}', 0, ('${OPEN}'::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')`);
    for (const variant of ['budget', 'classic', 'knowledge']) {
      await play(variant);
      expect(await loadDays(plan, 1, NOW)).toEqual([{ day: OPEN, done: false, why: 'somebody has played it already' }]);
      await db.sql.unsafe(`DELETE FROM draft_runs_${variant}`);
    }
    expect(await loadDays(plan, 1, NOW)).toMatchObject([{ done: true }]);
    await play('knowledge');
    expect(await undoPlan('draft', plan.id, true, NOW)).toEqual([{ day: OPEN, done: false, why: 'somebody has played it already' }]);
    expect((await db.sql`SELECT content_version::int AS v FROM draft_days`)[0]).toEqual({ v: 78 });
  });

  it('Codenames: every call of both readers counts, and so does each the open jobs may still make', async () => {
    await set('days.readers.per_day', 5);
    await storeBoards(OPEN, 3);
    await dayReaders.round('codenames', NOW);
    const mostOf = async () => (await db.sql<Array<{ m: number }>>`SELECT max_attempts AS m FROM harness.jobs WHERE id = ${(await openOf())!.job}`)[0]!.m;
    expect(await mostOf()).toBe(3);
    // Two calls came to nothing before the third was answered.
    const { job } = (await openOf())!;
    for (let i = 0; i < 2; i += 1) await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${job}, 'day-judge', 'any', 'claude-moon-1', 't', 't', 'failed')`;
    await answer();
    await dayReaders.round('codenames', NOW);
    expect(await mostOf()).toBe(2);
    await answer();
    await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${job}, 'day-judge-second', 'any', 'gpt-moon-1', 't', 't', 'failed')`;
    await dayReaders.round('codenames', NOW);
    expect(await openOf()).toBeUndefined();
  });

  it('Codenames: no job for a worker that has not said lately that it can read them', async () => {
    await storeBoards(OPEN, 3);
    await db.sql`UPDATE harness.worker_skills SET seen_at = now() - interval '3 hours'`;
    await dayReaders.round('codenames', NOW);
    expect(await openOf()).toBeUndefined();
    expect((await coverage(NOW)).get('codenames')).toMatchObject({ unread: 1 });
    await db.sql`UPDATE harness.worker_skills SET seen_at = now()`;
    await dayReaders.round('codenames', NOW);
    expect(await openOf()).toBeDefined();
  });

  it('a day the team marked is not replaced, and takes no other day\'s turn', async () => {
    await storeBoards(OPEN, 3);
    const before = await boardsOn(OPEN);
    await untilMade('ka');
    await answer();
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, title, mark, member, member_id) VALUES ('codenames', 'days', ${`${OPEN}:0`}, 'invented', 'bad', 'test', 'test')`;
    expect(await rounds({}, {}, undefined, 3)).toEqual([]);
    expect(await boardsOn(OPEN)).toEqual(before);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: 'marked by the team' });
    // Marked Bad it stays open in HQ, whatever a reader says; marked Good a person has looked at it.
    expect((await coverage(NOW)).get('codenames')).toMatchObject({ person: [OPEN] });
    await db.sql`UPDATE harness.day_reads SET state = 'good'`;
    expect((await coverage(NOW)).get('codenames')).toMatchObject({ person: [OPEN], next: OPEN });
    await db.sql`UPDATE harness.content_marks SET mark = 'good' WHERE member_id = 'test'`;
    await db.sql`UPDATE harness.day_reads SET state = 'person'`;
    expect((await coverage(NOW)).get('codenames')).toMatchObject({ person: [], next: null });
  });

  it('never changes today or tomorrow, marks what goes out unread, and leaves days from before alone until the switch is on', async () => {
    await storeBoards(TODAY, 1); await storeBoards(OPEN, 3); await storeBoards(NEXT, 4);
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state, stored_as) SELECT 'codenames', day, content_version, 'old', content_version FROM codenames_word_days WHERE day <> ${TODAY}`;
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

  it('Codenames: a fault code finds needs no second reader, but its new board is read first', async () => {
    await set('days.readers.tries', 0);
    await storeBoards(OPEN, 3);
    const boards = await boardsOn(OPEN);
    boards.ka!.cards[1]!.word = boards.ka!.cards[0]!.word;
    await db.sql`UPDATE codenames_word_days SET boards = ${db.sql.json(boards as never)}`;
    await rounds({}, null, async () => JSON.stringify((await readOf('codenames', OPEN))?.parts ?? []).includes('"made"'));
    expect((await boardsOn(OPEN)).ka).toEqual(boards.ka);
    expect(await rounds({}, null, async () => (await stateOf(OPEN)) === 'good')).toEqual([OPEN]);
    const after = await boardsOn(OPEN);
    expect(BOARD_LANGUAGES.filter((l) => JSON.stringify(after[l]!.cards) !== JSON.stringify(boards[l]!.cards))).toEqual(['ka']);
    expect(await db.sql`SELECT 1 FROM harness.day_readings WHERE game = 'codenames/second'`).toHaveLength(0);
  });

  it('Codenames: a reading nobody answers is given up after a day, and given out anew after a rest', async () => {
    await storeBoards(OPEN, 3);
    await dayReaders.round('codenames', NOW);
    await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours' WHERE game = 'codenames'`;
    await dayReaders.round('codenames', NOW);
    expect(await db.sql`SELECT status FROM harness.day_readings WHERE game = 'codenames' ORDER BY created_at`).toEqual([{ status: 'failed' }]);
    await db.sql`UPDATE harness.day_readings SET finished_at = now() - interval '4 hours' WHERE game = 'codenames'`;
    await dayReaders.round('codenames', NOW);
    expect(await openOf()).toBeDefined();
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
    expect((await coverage(NOW)).get('draft')!.person).toEqual([OPEN]);
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours'`;
    await dayReaders.round('draft', NOW);
    expect(await db.sql`SELECT message FROM harness.events WHERE type = 'day_judge'`).toHaveLength(2);
  });

  it('Football Draft: a new player pack makes what was found with the old one out of date', async () => {
    const pack = (release: string, active: boolean) => db.sql`INSERT INTO draft_packs (release, pack, active) VALUES (${release}, ${db.sql.json({ ...inventedPack(), release } as never)}, ${active})`;
    await pack('test-r1', true);
    const setup = { release: 'test-r1', leagueId: 'sol', era: 'all', formation: '4-3-3', seed: 'a'.repeat(32) };
    await db.sql`INSERT INTO draft_days (day, number, content_version, setup) VALUES (${OPEN}, 3, 77, ${db.sql.json(setup)})`;
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state, parts) VALUES ('draft', ${OPEN}, 77, 'good', ${db.sql.json([{ part: 'draft', print: 'x', by: '1:test-r1' }])})`;
    await dayReaders.round('draft', NOW);
    expect((await readOf('draft', OPEN))!.state).toBe('good');
    await db.sql`UPDATE draft_packs SET active = false`;
    await pack('test-r2', true);
    await set('days.readers.replace', false);
    await dayReaders.round('draft', NOW);
    const now = (await readOf('draft', OPEN))!;
    expect(now.state).toBe('again');
    expect(JSON.stringify(now.parts)).toContain('older release (test-r1)');
  });

  /** Two bad races: each has a nation that ran on both of two days before it. */
  const badRaces = async () => {
    const days = [OPEN, NEXT];
    const again: string[] = [];
    for (const [n, day] of days.entries()) again.push((await storeRace(day, 3 + n * 17))[0]!);
    for (const n of [1, 2]) await db.sql`INSERT INTO football_race_days (day, number, content_version, race) VALUES (${OPEN}::date - ${n + 1}::int, ${100 + n}, 1, ${db.sql.json({ racers: [...again, `A${n}`, `B${n}`] })})`;
    return days;
  };
  const raceVersion = async (day: string) => (await db.sql`SELECT content_version::text AS v FROM football_race_days WHERE day = ${day}`)[0]!.v as string;

  it('Horserace: one day a round, and none goes in when another day changed since it was made', async () => {
    const days = await badRaces();
    const old = await raceVersion(OPEN);
    // Another server puts another race beside it while this one waits for the row.
    expect(await heldUp('football_race_days', OPEN, () => dayReaders.round('football-race', NOW), () => db.sql`UPDATE football_race_days SET content_version = content_version + 1 WHERE day = '2027-03-01'`)).toEqual([]);
    expect(await raceVersion(OPEN)).toBe(old);
    expect(await db.sql`SELECT 1 FROM harness.replaced_days`).toHaveLength(0);
    expect(await dayReaders.round('football-race', NOW)).toEqual([days[0]]);
    expect(await dayReaders.round('football-race', NOW)).toEqual([days[1]]);
  });

  it('a plan made by hand stops at the day after one that did not go in', async () => {
    const days = await badRaces();
    const { plan } = await planBadDays('football-race', { from: OPEN, to: days[1]!, now: NOW });
    expect(plan.days.map((d) => d.day)).toEqual(days);
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, title, mark, member, member_id) VALUES ('football-race', 'days', ${`${OPEN}:0`}, 'invented', 'bad', 'test', 'test')`;
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ done: false, why: 'marked by the team' }, { done: false, why: 'other days changed since: plan it again' }]);
    await db.sql`DELETE FROM harness.content_marks WHERE member_id = 'test'`;
    expect(await loadDays(plan, 5, NOW)).toMatchObject([{ done: true }, { done: true }]);
  });

  it('a bad day somebody has played is final, and the next bad day gets its turn', async () => {
    const days = await badRaces();
    const old = await raceVersion(OPEN);
    await db.sql`INSERT INTO football_race_runs (id, guest_id, day, ranked, content_version, state, state_version, closes_at) VALUES (${randomUUID()}, ${randomUUID()}, ${OPEN}, false, 1, '{}', 0, (${OPEN}::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')`;
    expect(await dayReaders.round('football-race', NOW)).toEqual([days[1]]);
    expect(await readOf('football-race', OPEN)).toMatchObject({ state: 'late', note: expect.stringContaining('played it already') });
    await dayReaders.round('football-race', NOW);
    expect([await raceVersion(OPEN), (await readOf('football-race', OPEN))!.state]).toEqual([old, 'late']);
  });

  it('Codenames: a new board that is only ok does not go in', async () => {
    await storeBoards(OPEN, 1);
    const before = await boardsOn(OPEN);
    await untilMade('ka');
    await answer({ ka: { verdict: 'ok', reasons: [] } });
    expect(await dayReaders.round('codenames', NOW)).toEqual([]);
    expect(await boardsOn(OPEN)).toEqual(before);
    // Another one is made in the place of the old one, and that is good.
    await dayReaders.round('codenames', NOW);
    expect(await answer()).toEqual(['ka']);
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    const after = await boardsOn(OPEN);
    expect(after.ka!.cards.filter((c, i) => c.id !== before.ka!.cards[i]!.id)).toHaveLength(1);
  });

  it('Codenames: jobs that fail as a whole count against their boards; after three the next day goes on, and six calls are the end', async () => {
    await storeBoards(OPEN, 1); await storeBoards(NEXT, 2);
    const fail = async (calls: number) => {
      await dayReaders.round('codenames', NOW);
      const open = (await openOf())!;
      for (let i = 0; i < calls; i += 1) await db.sql`INSERT INTO harness.runs (job_id, agent_slug, provider, model, prompt_version, worker, status) VALUES (${open.job}, 'day-judge', 'any', 'claude-moon-1', 't', 't', 'failed')`;
      await db.sql`UPDATE harness.jobs SET status = 'failed', attempts = max_attempts, finished_at = now() WHERE id = ${open.job}`;
      await dayReaders.round('codenames', NOW);
      await db.sql`UPDATE harness.day_readings SET finished_at = now() - interval '4 hours' WHERE status = 'failed'`;
      return open.made[0]!;
    };
    const first = (await fail(1)).items.map((i) => i.key);
    expect((await fail(1)).day).toBe(OPEN);
    expect((await fail(1)).items.map((i) => i.key)).toEqual(first);
    // The other languages of the day are still read.
    await dayReaders.round('codenames', NOW);
    for (let i = 0; i < 2; i += 1) { expect(await answer()).not.toEqual(first); await dayReaders.round('codenames', NOW); }
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'unread', note: `${first.join(', ')} could not be read, after 3 tries` });
    expect((await readerNotes('codenames', OPEN)).get(0)).toContain('could not be read');
    expect((await openOf())!.made[0]!.day).toBe(NEXT);
    while (await answer()) await dayReaders.round('codenames', NOW);
    // A day later they are asked for again, with only three calls left.
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours' WHERE day = ${OPEN}`;
    expect((await fail(3)).day).toBe(OPEN);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: `${first.join(', ')} could not be read, after 6 calls` });
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours' WHERE day = ${OPEN}`;
    await dayReaders.round('codenames', NOW);
    expect(await openOf()).toBeUndefined();
  });

  it('Codenames: waiting for an account says nothing against a board, and switching off closes the open jobs', async () => {
    await storeBoards(OPEN, 1);
    await dayReaders.round('codenames', NOW);
    await db.sql`UPDATE harness.day_readings SET created_at = now() - interval '25 hours'`;
    await dayReaders.round('codenames', NOW);
    expect(JSON.stringify((await readOf('codenames', OPEN))!.parts)).not.toContain('silent');
    await db.sql`UPDATE harness.day_readings SET finished_at = now() - interval '4 hours'`;
    await dayReaders.round('codenames', NOW);
    const open = (await openOf())!;
    await set('days.codenames.judge', false);
    await dayReaders.round('codenames', NOW);
    expect(await db.sql`SELECT status FROM harness.jobs WHERE id = ${open.job}`).toEqual([{ status: 'cancelled' }]);
    expect(await db.sql`SELECT 1 FROM harness.day_readings WHERE status = 'reading' AND game LIKE 'codenames%'`).toHaveLength(0);
  });

  it('remembers which days were stored before the checks, however far their check has come', async () => {
    const [day] = await badRaces();
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state, stored_as) SELECT 'football-race', day, content_version, 'old', content_version FROM football_race_days`;
    await set('days.readers.stored', true); await set('days.readers.replace', false);
    await dayReaders.round('football-race', NOW);
    expect((await readOf('football-race', day!))!.state).toBe('again');
    await set('days.readers.stored', false); await set('days.readers.replace', true);
    expect(await dayReaders.round('football-race', NOW)).toEqual([]);
    // Switched off while the change waits for the row.
    await set('days.readers.stored', true);
    expect(await heldUp('football_race_days', day!, () => dayReaders.round('football-race', NOW), () => set('days.readers.stored', false))).toEqual([]);
    expect(await db.sql`SELECT 1 FROM harness.replaced_days`).toHaveLength(0);
    await set('days.readers.stored', true);
    expect(await dayReaders.round('football-race', NOW)).toEqual([day]);
  });

  it('Codenames: the same board in two languages is read in both', async () => {
    await storeBoards(OPEN, 1);
    await db.sql`UPDATE codenames_word_days SET boards = jsonb_set(boards, '{pt}', boards->'es')`;
    await dayReaders.round('codenames', NOW);
    const asked = [...(await answer())!];
    while (!asked.includes('es') && !asked.includes('pt')) { await dayReaders.round('codenames', NOW); asked.push(...(await answer())!); }
    await dayReaders.round('codenames', NOW);
    const said = ((await readOf('codenames', OPEN))!.parts as Array<{ part: string; said?: object }>).filter((p) => p.said).map((p) => p.part);
    expect(said.sort()).toEqual(asked.sort());
    expect(asked.includes('es') && asked.includes('pt')).toBe(false);
  });

  it('Football Draft: no day goes in while the player pack is being changed', async () => {
    const pack = inventedPack();
    await db.sql`INSERT INTO draft_packs (release, pack, active) VALUES ('test-r1', ${db.sql.json(pack as never)}, true)`;
    const setup = { release: 'test-r1', leagueId: 'sol', era: 'all', formation: '4-3-3', seed: 'a'.repeat(32) };
    await db.sql`INSERT INTO draft_days (day, number, content_version, setup) VALUES (${OPEN}, 3, 77, ${db.sql.json(setup)})`;
    const parts = [{ part: 'draft', print: 'x', by: '1:test-r1', said: { id: '', verdict: 'weak', reasons: [], right: null, doubt: '', why: '' }, hard: true }];
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state, parts) VALUES ('draft', ${OPEN}, 77, 'again', ${db.sql.json(parts as never)})`;
    const plan = { id: 'draft-test', game: 'draft' as const, madeAt: NOW.toISOString(), rooms: '', left: [], days: [{ day: OPEN, before: { number: 3, version: '77', content: setup, apart: null }, after: { day: OPEN, number: 3, contentVersion: 78, content: { ...setup, seed: 'b'.repeat(32) } }, items: { before: [], after: [] }, state: 'good' as const }] };
    const load = async () => (await loadDays(plan, 1, NOW, { guard: mayReplace('draft', { day: OPEN, number: 3, version: '77', content: setup }, parts as never, { content: plan.days[0]!.after.content, version: 78 }, 2) }))[0]!;
    await db.sql.begin(async (tx) => {
      await tx`UPDATE draft_packs SET active = false`;
      expect(await load()).toEqual({ day: OPEN, done: false, why: 'another player pack is in use since' });
    });
    expect((await load()).done).toBe(false);
    await db.sql`UPDATE draft_packs SET active = true`;
    expect((await load()).done).toBe(true);
    // A good day found so with another pack is not covered.
    await db.sql`UPDATE harness.day_reads SET state = 'good', content_version = 78, parts = ${db.sql.json([{ ...parts[0], by: '1:test-r0' }] as never)}`;
    expect((await coverage(NOW)).get('draft')).toMatchObject({ unread: 1 });
  });

  it('Codenames: a language that comes later is not added to a day somebody has played', async () => {
    await set('days.codenames.ahead', 0);
    await storeBoards(TODAY, 1); await storeBoards(OPEN, 3); await storeBoards(NEXT, 4);
    await db.sql`UPDATE codenames_word_days SET boards = boards - 'fr'`;
    await db.sql`INSERT INTO codenames_runs (id, guest_id, day, ranked, content_version, state, state_version, closes_at) VALUES (${randomUUID()}, ${randomUUID()}, ${OPEN}, false, 1, '{}', 0, (${OPEN}::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')`;
    await drawnDays.build('codenames', 'test', NOW);
    expect(await db.sql`SELECT day::text AS day, boards ? 'fr' AS fr FROM codenames_word_days ORDER BY day`).toEqual([{ day: TODAY, fr: false }, { day: OPEN, fr: false }, { day: NEXT, fr: true }]);
  });

  it('Codenames: a language that comes later leaves an old stored day behind its switch, and is added past days already played', async () => {
    await set('days.codenames.ahead', 0);
    const days = Array.from({ length: 11 }, (_, i) => new Date(Date.parse(`${OPEN}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
    await storeBoards(TODAY, 1);
    for (const [i, day] of days.entries()) await storeBoards(day, 3 + i);
    await db.sql`UPDATE codenames_word_days SET boards = boards - 'fr'`;
    for (const day of days.slice(0, 10)) await db.sql`INSERT INTO codenames_runs (id, guest_id, day, ranked, content_version, state, state_version, closes_at) VALUES (${randomUUID()}, ${randomUUID()}, ${day}, false, 1, '{}', 0, (${day}::date + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires')`;
    await db.sql`INSERT INTO harness.day_reads (game, day, content_version, state, stored_as) SELECT 'codenames', day, content_version, 'old', content_version FROM codenames_word_days`;
    await drawnDays.build('codenames', 'test', NOW);
    const last = days[10]!;
    expect(await db.sql`SELECT d.day::text AS day, r.content_version = d.content_version AS same, r.stored_as = d.content_version AS old FROM codenames_word_days d JOIN harness.day_reads r ON r.game = 'codenames' AND r.day = d.day WHERE d.boards ? 'fr'`).toEqual([{ day: last, same: false, old: true }]);
    // Changing days is on, reading the old ones is not: nothing of it is asked or changed.
    const before = await boardsOn(last);
    expect(await dayReaders.round('codenames', NOW)).toEqual([]);
    expect([await openOf(), await boardsOn(last), await stateOf(last)]).toEqual([undefined, before, 'old']);
    await set('days.readers.stored', true);
    await dayReaders.round('codenames', NOW);
    expect((await openOf())!.made[0]!.day).toBe(last);
  });

  const calls = (part: string, more: object) => db.sql`
    UPDATE harness.day_reads SET parts = (SELECT jsonb_agg(CASE WHEN p->>'part' = ${part} THEN p || ${db.sql.json(more as never)} ELSE p END ORDER BY n) FROM jsonb_array_elements(parts) WITH ORDINALITY AS x(p, n)) WHERE game = 'codenames' AND day = ${OPEN}`;
  const partOf = async (part: string) => ((await readOf('codenames', OPEN))!.parts as Array<{ part: string; silent?: number }>).find((p) => p.part === part)!;

  it('Codenames: a board with no calls left does not end the turns of another one', async () => {
    await storeBoards(OPEN, 1);
    for (let i = 0; i < 12; i += 1) {
      await dayReaders.round('codenames', NOW);
      if ((await partOf('ar')).silent === 2) await calls('ar', { calls: 5 });
      if (!(await answer({}, { out: ['ar', 'tr'] }))) break;
    }
    expect(await stateOf(OPEN)).toBe('unread');
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours'`;
    await dayReaders.round('codenames', NOW);
    expect(await answer()).toEqual(['tr']);
    await dayReaders.round('codenames', NOW);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: 'ar could not be read, after 6 calls' });
  });

  it('Codenames: a bad board is made again although another one has no calls left', async () => {
    await storeBoards(OPEN, 1);
    const weak = await forbidden(OPEN, 'ka');
    await dayReaders.round('codenames', NOW);
    await calls('ar', { silent: 3, calls: 6 });
    await answer(weak, { out: ['ar'] });
    await untilMade('ka');
    expect(await answer()).toEqual(['ka']);
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: 'ar could not be read, after 6 calls' });
  });

  it('Codenames: a bad board is made again while another one of its day waits a day to be asked for again', async () => {
    await storeBoards(OPEN, 1);
    const weak = await forbidden(OPEN, 'ka');
    await dayReaders.round('codenames', NOW);
    await calls('ar', { silent: 3, calls: 3 });
    await answer(weak, { out: ['ar'] });
    await untilMade('ka');
    // Nothing may go in: the day stays bad, and the other board gets its turn all the same.
    await set('days.readers.replace', false);
    expect(await answer()).toEqual(['ka']);
    expect(await dayReaders.round('codenames', NOW)).toEqual([]);
    expect([await stateOf(OPEN), await openOf()]).toEqual(['again', undefined]);
    await db.sql`UPDATE harness.day_reads SET updated_at = now() - interval '25 hours'`;
    await dayReaders.round('codenames', NOW);
    expect(await answer({}, { out: ['ar'] })).toEqual(['ar']);
    await calls('ar', { silent: 2 });
    await set('days.readers.replace', true);
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'unread', note: 'ar could not be read, after 3 tries' });
  });

  it('Football Draft: a good day is checked again when the last day of its league changed, however long ago that was', async () => {
    await set('days.readers.replace', false);
    const [far, last] = ['2027-04-20', '2027-03-05'];
    await db.sql`INSERT INTO draft_packs (release, pack, active) VALUES ('test-r1', ${db.sql.json(inventedPack() as never)}, true)`;
    const setup = { release: 'test-r1', leagueId: 'sol', era: 'all', formation: '4-3-3', seed: 'a'.repeat(32) };
    await db.sql`INSERT INTO draft_days (day, number, content_version, setup) VALUES (${last}, 3, 7, ${db.sql.json({ ...setup, seed: 'b'.repeat(32) })}), (${far}, 4, 8, ${db.sql.json(setup)})`;
    await dayReaders.round('draft', NOW);
    await db.sql`UPDATE harness.day_reads SET state = 'good'`;
    await db.sql`UPDATE draft_days SET setup = ${db.sql.json(setup)}, content_version = 9, updated_at = clock_timestamp() WHERE day = ${last}`;
    await dayReaders.round('draft', NOW);
    expect(await readOf('draft', far)).toMatchObject({ state: 'again', parts: [{ said: { why: expect.stringContaining('11 of 11 squads are those of the last day') } }] });
  });

  it('Codenames: a day a person put back stays so when a language is added to it', async () => {
    await storeBoards(OPEN, 1);
    const weak = await untilMade('ka');
    await answer();
    expect(await dayReaders.round('codenames', NOW)).toEqual([OPEN]);
    const [{ plan }] = await db.sql<[{ plan: string }]>`SELECT plan FROM harness.replaced_days`;
    expect(await undoPlan('codenames', plan, true, NOW)).toMatchObject([{ done: true }]);
    // As if it had been put back without French, and that came later.
    await db.sql`UPDATE harness.replaced_days SET content = content - 'fr'`;
    await db.sql`UPDATE codenames_word_days SET content_version = content_version + 1`;
    const before = await boardsOn(OPEN);
    expect(await rounds(weak, weak)).toEqual([]);
    expect(await boardsOn(OPEN)).toEqual(before);
    expect(await readOf('codenames', OPEN)).toMatchObject({ state: 'person', note: 'a person put it back' });
  });
});
