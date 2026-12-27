import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** The second half is opt-in, on real PostgreSQL with every migration: QUALITY_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_quality */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never) }));
// The cache keeps the clock it was made with: here the one a test can turn.
vi.mock('../../src/modules/hq/hq.cache.js', async (original) => {
  const real = await original<typeof import('../../src/modules/hq/hq.cache.js')>();
  return { ...real, steadyCache: (fresh: number, rest: number) => real.steadyCache(fresh, rest, () => Date.now()) };
});
const url = process.env.QUALITY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { dayCount, readRow, readsBoard, turns } = await import('../../src/modules/harness/harness.reads.js');
const { qualityReader } = await import('../../src/modules/harness/harness.quality.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { READ_PLACES } = await import('../../src/modules/harness/harness.quality-rules.js');
const { sinceWhen, setSince } = await import('../../src/modules/harness/harness.since.js');

const { contentHash } = await import('../../src/modules/room/content-checks.js');

const { config } = await import('../../src/core/config.js');
// Every game that has something to read is open here.
Object.assign(config, { DUEL_GAMES_ENABLED: ['pistas', 'minuto', 'buscaminas'] });

const NOW = new Date('2027-01-10T00:00:00Z');
const place = (key: string) => READ_PLACES.find((p) => [p.game, p.shelf, p.group ?? ''].join(':') === key)!;
const pace = { on: true, perDay: 4, asked: new Map<string, Date>(), cannot: new Map<string, Date>(), judge: new Map<string, { failed: Date | null; full: boolean }>(), lastFailed: null as Date | null };
const n = (over: object = {}) => ({ live: 100, english: 60, every: null, oldest: new Date('2026-11-01T00:00:00Z'), week: 20, ...over });

describe('how much was read', () => {
  it('counts a day as read when all its parts are, or when the judge passed it as it is stored', () => {
    const at = new Date('2027-01-08T00:00:00Z');
    const row = (day: string, over: object = {}) => ({ day, parts: 0, read: null, judged: null, every: null, ...over });
    const rows = [row('2027-01-10', { parts: 5, read: at }), row('2027-01-11', { parts: 4, read: at }), row('2027-01-12', { judged: new Date('2026-12-01T00:00:00Z') }), row('2027-01-13')];
    expect(dayCount(rows, 5, false, NOW)).toEqual({ live: 4, english: 2, every: null, oldest: new Date('2027-01-11T00:00:00Z'), week: 1 });
    // Whoever reads all the languages reads the English with them.
    expect(dayCount([row('2027-01-10', { every: at })], 5, true, NOW)).toMatchObject({ english: 1, every: 1, oldest: null });
    expect(dayCount([], 1, true, NOW)).toMatchObject({ live: 0, english: 0, oldest: null });
  });

  it('says when each game has its turn: the one that waits longest first, and never within its rest', () => {
    const [a, b, c] = [place('sky-shot:sky:'), place('pistas:days:'), place('aproximado:room:')];
    const asked = new Map([['sky-shot:sky:', new Date('2027-01-09T23:00:00Z')], ['pistas:days:', new Date('2027-01-05T00:00:00Z')]]);
    const at = turns([a, b, c], { on: true, perDay: 4, asked }, NOW);
    expect([c, b, a].map((p) => at.get([p.game, p.shelf, ''].join(':'))!.toISOString())).toEqual(['2027-01-10T06:00:00.000Z', '2027-01-10T12:00:00.000Z', '2027-01-10T19:00:00.000Z']);
    expect(turns([a], { on: false, perDay: 4, asked }, NOW).size).toBe(0);
    expect(turns([a], { on: true, perDay: 0, asked }, NOW).size).toBe(0);
  });

  it('never calls what could not be read "nothing to read"', () => {
    const sky = place('sky-shot:sky:');
    const turn = new Date('2027-01-10T06:00:00Z');
    expect(readRow(sky, n(), pace, turn, NOW)).toMatchObject({ live: 100, english: 60, languages: null, turn: turn.toISOString(), doneBy: '2027-01-24T00:00:00.000Z', why: '', bad: false });
    expect(readRow(sky, null, pace, turn, NOW)).toMatchObject({ live: null, english: null, turn: null, why: 'Could not be counted', bad: true });
    expect(readRow(sky, n(), { ...pace, cannot: new Map([['sky-shot:sky:', NOW]]) }, turn, NOW)).toMatchObject({ english: 60, turn: null, why: 'The Quality Reader cannot open it', bad: true });
    expect(readRow(sky, n(), { ...pace, on: false }, undefined, NOW)).toMatchObject({ turn: null, why: 'The Quality Reader is switched off', bad: true });
    // Nothing read in a week: nobody can say when it is done.
    expect(readRow(sky, n({ week: 0 }), pace, turn, NOW).doneBy).toBeNull();
    expect(readRow(sky, n({ english: 100, oldest: null }), { ...pace, on: false }, turn, NOW)).toMatchObject({ turn: null, doneBy: null, why: '', bad: false });
    const days = place('tenable:days:');
    expect(readRow(days, n(), { ...pace, judge: new Map([['tenable', { failed: NOW, full: false }]]) }, turn, NOW)).toMatchObject({ unit: 'day', bad: true, why: 'The Day Judge’s last reading came to nothing' });
    expect(readRow(days, n(), { ...pace, judge: new Map([['tenable', { failed: null, full: true }]]) }, turn, NOW)).toMatchObject({ bad: false, why: 'The Day Judge has read all he may today' });
  });
});

describe.skipIf(!url)('on real Postgres', { timeout: 40_000 }, () => {
  const rule = (key: string, value: unknown) => db.sql`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${db.sql.json(value as never)}, 'test') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  const card = (id: string, born: string, source: string | null = null) => db.sql`
    INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, created_at) VALUES ('aproximado', ${id}, 'easy', ${`fp-${id}`}, ${db.sql.json({ kind: 'height', prompt: { en: `How tall is ${id}?` }, value: 12, unit: { en: 'm' }, ...(source ? { source: { from: 'kick-off', item: source } } : {}) } as never)}, ${new Date(born)})`;
  const said = (id: string, at = new Date()) => db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, verdict, model, read_at) VALUES ('aproximado', 'room', ${`aproximado:${id}`}, 'x', 'good', 'moon', ${at})`;
  const row = async (key: string) => { readsBoard.clear(); return (await readsBoard.get()).rows.find((r) => r.key === key); };
  /** Every other part of a game has been read a moment ago. */
  const until = async (key: string) => {
    for (const p of READ_PLACES) {
      const other = [p.game, p.shelf, p.group ?? ''].join(':');
      if (other !== key) await db.sql`INSERT INTO harness.jobs (kind, agent_slug, priority, status, input, created_at) VALUES ('quality_read', 'quality-reader', 6, 'done', ${db.sql.json({ place: other, items: [] })}, now() - interval '6 minutes')`;
    }
    await rule('quality.per_day', 40 + READ_PLACES.length);
  };
  const clean = async () => {
    await db.sql`DELETE FROM harness.jobs WHERE kind = 'quality_read'`;
    await db.sql`DELETE FROM harness.quality_readings`;
    await db.sql`DELETE FROM room_pool WHERE game = 'aproximado' OR item_id LIKE 'moon-%'`;
    await db.sql`DELETE FROM content_checks WHERE item_id LIKE 'moon-%'`;
    await db.sql`DELETE FROM harness.policies WHERE key = 'since.unread'`;
  };
  beforeAll(() => { db.sql = postgres(url!, { max: 3, onnotice: () => undefined, connection: { session_replication_role: 'replica' } as never }); });
  afterAll(async () => { if (!db.sql) return; await clean(); await rule('quality.on', false); await db.sql.end(); });
  beforeEach(async () => { vi.restoreAllMocks(); await clean(); await rule('quality.on', true); await rule('quality.per_day', 3); });

  it('counts every list without an error', async () => {
    readsBoard.clear();
    const { rows, on } = await readsBoard.get();
    expect(on).toBe(true);
    expect(rows.filter((r) => r.live === null)).toEqual([]);
  });

  it('counts what was read in English and in all languages, and the oldest that was not', async () => {
    const kickOff = async (id: string, asks: string, precision = 0) => {
      const payload = { category: { id: 'c' }, prompt: { en: `How tall is ${asks}?` }, value: 12, unit: { en: 'm' }, ...(precision && { precision }) };
      await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload) VALUES ('zone_match', ${id}, 'easy', ${id}, ${db.sql.json(payload as never)})`;
      await db.sql`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how) VALUES ('zone_match', ${id}, 'claude', ${contentHash(payload)}, 'ok', 'known')`;
    };
    await card('vexor', '2026-10-01T00:00:00Z', 'moon-1');
    await kickOff('moon-1', 'vexor');
    // Kick Off's own was corrected since, and read as it is now: the copy here still says the old thing.
    await kickOff('moon-2', 'ool in boots');
    // The same words and number, but Kick Off's own counts to the decimal now.
    await card('tam', '2026-10-05T00:00:00Z', 'moon-3');
    await kickOff('moon-3', 'tam', 1);
    await card('pell', '2026-10-02T00:00:00Z');
    await card('dru', '2026-10-03T00:00:00Z');
    await card('ool', '2026-10-04T00:00:00Z', 'moon-2');
    await said('pell');
    // Read too long ago: it is due again.
    await said('dru', new Date(Date.now() - 200 * 86_400_000));
    expect(await row('aproximado:room:')).toMatchObject({ live: 5, english: 2, languages: 1, oldest: '2026-10-03T00:00:00.000Z', bad: false });
  });

  it('counts a question as read in all languages only when both checked the words it has now', async () => {
    const at = (h: number) => new Date(Date.UTC(2026, 10, 1, h));
    const ids: string[] = [];
    const ask = async (type: string, changed: Date) => {
      const [q] = await db.sql<Array<{ id: string }>>`INSERT INTO questions (category_id, type, difficulty, status, prompt, updated_at) VALUES (gen_random_uuid(), ${type}, 'easy', 'published', '{"en": "Who is Vexor?"}', ${changed}) RETURNING id`;
      await db.sql`INSERT INTO question_payloads (question_id, payload, updated_at) VALUES (${q!.id}, '{"a": 1}', ${changed})`;
      ids.push(q!.id);
      return q!.id;
    };
    const check = async (id: string, by: Array<[string, string, Date]>, asked: Date, seen: Date) => {
      for (const [checker, hash, when] of by) await db.sql`INSERT INTO content_checks (game, item_id, checker, content_hash, verdict, how, checked_at) VALUES ('bank', ${id}, ${checker}, ${hash}, 'ok', 'known', ${when})`;
      await db.sql`INSERT INTO harness.question_watch (question_id, asked_at, seen_at, doubts) VALUES (${id}, ${asked}, ${seen}, 0)`;
    };
    const now = async () => (await row('ranked:bank:')) ?? { live: 0, english: 0, languages: 0 };
    try {
      const before = await now();
      await check(await ask('mcq_single', at(1)), [['codex', 'h', at(2)], ['claude', 'h', at(2)]], at(2), at(1));
      // Changed without other words, and noted as such.
      await check(await ask('mcq_single', at(5)), [['codex', 'h', at(2)], ['claude', 'h', at(2)]], at(2), at(5));
      expect(await now()).toMatchObject({ live: before.live! + 2, languages: before.languages! + 2 });
      // Not: other words for each, one of them alone, corrected since, and a new turn that brought no answer.
      await check(await ask('mcq_single', at(1)), [['codex', 'h', at(2)], ['claude', 'g', at(2)]], at(2), at(1));
      await check(await ask('mcq_single', at(1)), [['codex', 'h', at(2)]], at(2), at(1));
      await check(await ask('mcq_single', at(3)), [['codex', 'h', at(2)], ['claude', 'h', at(2)]], at(2), at(1));
      await check(await ask('mcq_single', at(3)), [['codex', 'h', at(2)], ['claude', 'h', at(2)]], at(4), at(3));
      expect(await now()).toMatchObject({ live: before.live! + 6, languages: before.languages! + 2 });

      const kind = 'daily-challenges:types:career_path';
      const types = (await row(kind)) ?? { live: 0, languages: 0 };
      const draft = (id: string, name: string) => db.sql`INSERT INTO harness.type_drafts (question_id, kind, state, words, before, after, said, published_at) VALUES (${id}, 'career_path', 'published', 'w', '{}', ${db.sql.json({ prompt: { en: name }, payload: { a: 1 } })}, '{"read": {}}', ${at(1)})`;
      await draft(await ask('career_path', at(1)), 'Who is Vexor?');
      await draft(await ask('career_path', at(2)), 'Who was Vexor?');
      expect(await row(kind)).toMatchObject({ live: types.live! + 2, languages: types.languages! + 1 });
    } finally {
      await db.sql`DELETE FROM harness.type_drafts WHERE question_id = ANY(${ids}::uuid[])`;
      await db.sql`DELETE FROM harness.question_watch WHERE question_id = ANY(${ids}::uuid[])`;
      await db.sql`DELETE FROM content_checks WHERE item_id = ANY(${ids}::text[])`;
      await db.sql`DELETE FROM question_payloads WHERE question_id = ANY(${ids}::uuid[])`;
      await db.sql`DELETE FROM questions WHERE id = ANY(${ids}::uuid[])`;
    }
  });

  it('says when the last count failed and shows the one before', async () => {
    readsBoard.clear();
    const start = Date.now();
    expect((await readsBoard.get()).old).toBe(false);
    vi.useFakeTimers({ toFake: ['Date'], now: start + 40 * 60_000 });
    const real = db.sql;
    try {
      db.sql = (() => { throw new Error('down'); }) as never;
      expect(await readsBoard.get()).toMatchObject({ old: true, on: true });
    } finally { db.sql = real; vi.useRealTimers(); }
  });

  it('counts a day by what is stored now, a duel by the language check of its day', async () => {
    const day = (i: number) => new Date(Date.now() + i * 86_400_000).toISOString().slice(0, 10);
    const kept = await db.sql`SELECT * FROM conexiones_days`;
    await db.sql`DELETE FROM conexiones_days`;
    await db.sql`DELETE FROM harness.day_readings WHERE game = 'conexiones'`;
    await db.sql`DELETE FROM duel_pool WHERE item_id LIKE 'moon-%'`;
    await db.sql`DELETE FROM harness.day_rounds WHERE subject_key LIKE 'readstest%'`;
    try {
      for (const i of [2, 3, 4]) await db.sql`INSERT INTO conexiones_days (day, number, content_version, board) VALUES (${day(i)}, ${9000 + i}, 7, '{}')`;
      // Two passed by the judge, one of them made again since.
      const made = [{ day: day(2), version: '7', items: [] }, { day: day(3), version: '6', items: [] }];
      await db.sql`INSERT INTO harness.day_readings (game, status, made, result, finished_at) VALUES ('conexiones', 'done', ${db.sql.json(made)}, ${db.sql.json({ stored: [day(2), day(3)] })}, now())`;
      expect(await row('conexiones:days:')).toMatchObject({ unit: 'day', live: 3, english: 1, languages: null, oldest: `${day(3)}T00:00:00.000Z` });

      const before = (await row('duels:duel:pistas')) ?? { live: 0, languages: 0 };
      const [read] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.day_rounds (game, status, difficulty, subject, subject_key, used_on) VALUES ('pistas', 'used', 'easy', 'Ollo Brindle', 'readstest1', '2020-01-01') RETURNING id`;
      await db.sql`INSERT INTO harness.day_rounds (game, status, difficulty, subject, subject_key, used_on) VALUES ('pistas', 'used', 'easy', 'Pell Vexor', 'readstest2', '2020-01-02')`;
      await db.sql`INSERT INTO harness.jobs (kind, agent_slug, status, day_round_id, finished_at) VALUES ('round_locale_check', 'locale-checker', 'done', ${read!.id}, now())`;
      for (const [id, from] of [['moon-a', '2020-01-01:0'], ['moon-b', '2020-01-02:0'], ['moon-c', null]] as const) await db.sql`INSERT INTO duel_pool (game, item_id, difficulty, fingerprint, payload, day_part) VALUES ('pistas', ${id}, 'easy', ${id}, '{}', ${from})`;
      expect(await row('duels:duel:pistas')).toMatchObject({ live: before.live! + 3, languages: before.languages! + 1 });
    } finally {
      await db.sql`DELETE FROM duel_pool WHERE item_id LIKE 'moon-%'`;
      await db.sql`DELETE FROM harness.jobs WHERE day_round_id IN (SELECT id FROM harness.day_rounds WHERE subject_key LIKE 'readstest%')`;
      await db.sql`DELETE FROM harness.day_rounds WHERE subject_key LIKE 'readstest%'`;
      await db.sql`DELETE FROM harness.day_readings WHERE game = 'conexiones'`;
      await db.sql`DELETE FROM conexiones_days`;
      for (const d of kept) await db.sql`INSERT INTO conexiones_days ${db.sql(d as never)}`;
    }
  });

  it('reads the newest and the oldest by turns, so nothing waits for good', async () => {
    for (let i = 0; i < 60; i += 1) await card(`c${String(i).padStart(2, '0')}`, new Date(Date.parse('2026-01-01T00:00:00Z') + i * 86_400_000).toISOString());
    await said('c00');
    await until('aproximado:room:');
    expect(await qualityReader.runDue()).toBe('Closest Wins: 20 given to the Quality Reader');
    const [job] = await db.sql<Array<{ input: { items: Array<{ id: string }> } }>>`SELECT input FROM harness.jobs WHERE kind = 'quality_read' AND status = 'queued'`;
    const ids = job!.input.items.map((i) => i.id.slice(-3));
    expect(ids.slice(0, 6)).toEqual(['c59', 'c01', 'c58', 'c02', 'c57', 'c03']);
    expect(ids.slice(0, 16)).toEqual(expect.arrayContaining(['c52', 'c08']));
    expect(new Set(ids).size).toBe(20);
  });

  it('notes a list that cannot be read, tries it again soon, and forgets it when it can', async () => {
    const key = 'aproximado:room:';
    await card('vexor', '2026-10-01T00:00:00Z');
    await until(key);
    const broken = vi.spyOn(SHELVES.room, 'groups').mockRejectedValue(new Error('down'));
    expect(await qualityReader.runDue()).toBeNull();
    expect([...(await sinceWhen(db.sql as never, 'unread')).keys()]).toEqual([key]);
    expect(await row(key)).toMatchObject({ live: 1, english: 0, why: 'The Quality Reader cannot open it', bad: true, turn: null });
    broken.mockRestore();
    expect(await qualityReader.runDue()).toBeNull();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    try { expect(await qualityReader.runDue()).toBe('Closest Wins: 1 given to the Quality Reader'); } finally { vi.useRealTimers(); }
    expect((await sinceWhen(db.sql as never, 'unread')).size).toBe(0);
  });

  it('keeps the first time of each thing', async () => {
    const at = (h: number) => new Date(Date.UTC(2027, 0, 1, h));
    await setSince(db.sql as never, 'unread', 'a', true, at(1));
    await setSince(db.sql as never, 'unread', 'b', true, at(2));
    await setSince(db.sql as never, 'unread', 'a', true, at(3));
    expect(await sinceWhen(db.sql as never, 'unread')).toEqual(new Map([['a', at(1)], ['b', at(2)]]));
    await setSince(db.sql as never, 'unread', 'a', false);
    expect([...(await sinceWhen(db.sql as never, 'unread')).keys()]).toEqual(['b']);
  });
});
