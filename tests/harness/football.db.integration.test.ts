import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The football database's copy for HQ, on real Postgres.
 *   MAKERS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_makers   (a database with the harness schema)
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.MAKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const { footballDatabase, footballCopySchema } = await import('../../src/modules/harness/harness.football.js');

const send = (copy: Record<string, unknown>) => footballDatabase.receive(footballCopySchema.parse(copy));
const player = (name: string) => [name, 'Fernland', 'Defender', 1999, 2004, 88, ['wikipedia'], ['ttt'], []];
const club = (id: string, squad: unknown[] = [player('Ollo Brindle')]) => ({ id, name: `Club ${id}`, country: 'Fernland', facts: { from: 1901, to: 2004, current: null, health: 'red', games: [], sources: {}, decades: {}, issues: [{ code: 'stored_twice', n: 3 }], missing: [], answers: 0 }, squad });
const finish = (clubs: string[], count = 5) => ({ part: 'finish', takenAt: '2030-01-02T02:00:00.000Z', totals: { people: 10 }, clubs, faults: [{ id: 'clubs_stored_twice', title: 'Clubs stored twice', priority: 1, count }] });

describe.skipIf(!url)('the football database in HQ on real Postgres', () => {
  beforeAll(async () => {
    const migration = readFileSync(new URL('../../supabase/migrations/20261223170000_harness_football.sql', import.meta.url), 'utf8');
    await db.sql`DROP TABLE IF EXISTS harness.football_names, harness.football_clubs, harness.football_faults, harness.football_fault_days, harness.football_checks, harness.football_fixes, harness.football_copy, harness.answer_checks`;
    await db.sql.begin((tx) => tx.unsafe(migration));
    footballDatabase.clearCache();
  });
  afterAll(async () => { await db.sql.end(); });

  it('takes the copy, writes only what changed, and shows a club with its footballers', async () => {
    expect((await footballDatabase.list()).takenAt).toBeNull();
    const ids = ['1', '2', '3', '4', '5', '6'];
    expect(await send({ part: 'clubs', clubs: ids.map((i) => club(i)) })).toEqual({ written: 6, removed: 0 });
    expect((await send({ part: 'clubs', clubs: [club('1'), club('2', [player('Ollo Brindle'), player('Teo Marsh')])] })).written).toBe(1);
    await send(finish(ids));
    const list = await footballDatabase.list();
    expect(list).toMatchObject({ takenAt: '2030-01-02T02:00:00.000Z', totals: { people: 10 } });
    expect(list.clubs[0]).toMatchObject({ id: '2', players: 2, from: 1901, health: 'red', issues: [{ code: 'stored_twice', n: 3 }] });
    expect((await footballDatabase.club('2')).squad[1]).toEqual({ name: 'Teo Marsh', nationality: 'Fernland', position: 'Defender', from: 1999, to: 2004, games: 88, sources: ['wikipedia'], usedIn: ['ttt'], flags: [] });
    await expect(footballDatabase.club('99')).rejects.toThrow(/not found/i);
  });

  it('drops a club that left the database, but refuses a copy that would empty the page or was cut short', async () => {
    expect(await send(finish(['1', '2', '3', '4', '5']))).toEqual({ written: 0, removed: 1 });
    await expect(send(finish(['1', '2']))).rejects.toThrow(/refused/);
    await expect(send(finish(['1', '2', '3', '4', '5', '77']))).rejects.toThrow(/never sent/);
    expect((await footballDatabase.list()).clubs).toHaveLength(5);
  });

  it('finds a footballer at all his clubs, and keeps two men with one name apart', async () => {
    const man = (name: string, key: string, from: number, used: string[]) => [name, 'Fernland', 'Defender', from, from + 2, 10, ['wikipedia'], used, [], key];
    await send({ part: 'clubs', clubs: [
      { ...club('1', [man('Øllo Brïndle-Marsh', 'a', 2001, ['ttt'])]), facts: { ...club('1').facts, answers: 9 } },
      club('2', [player('Teo Marsh'), man('Øllo Brïndle-Marsh', 'a', 1998, []), man('Ollo Brindle Marsh', 'b', 1950, [])]),
    ] });
    const { people, more } = await footballDatabase.people('ollo brindle m');
    expect(more).toBe(false);
    expect(people.map((p) => p.clubs.map((c) => [c.id, c.from, c.asked, c.usedIn]))).toEqual([[['2', 1998, false, []], ['1', 2001, true, ['ttt']]], [['2', 1950, false, []]]]);
    // A club sent again without him: he is not found there any more.
    await send({ part: 'clubs', clubs: [club('2')] });
    expect((await footballDatabase.people('Marsh')).people).toHaveLength(1);
    expect((await footballDatabase.people('  -- ')).people).toEqual([]);
    await send({ part: 'clubs', clubs: [club('1')] });
  });

  it('refuses a part that would take most footballers away', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => player(`Man ${i}`));
    await send({ part: 'clubs', clubs: [club('1', many(300))] });
    await expect(send({ part: 'clubs', clubs: [club('1', many(20))] })).rejects.toThrow(/refused/);
    await send({ part: 'clubs', clubs: [club('1', many(200))] });
    expect((await footballDatabase.club('1')).players).toBe(200);
  });

  it('refuses a club with a fact it cannot read, so good numbers are never replaced by none', async () => {
    const { health: _, ...facts } = club('1').facts;
    await expect((async () => send({ part: 'clubs', clubs: [{ ...club('1'), facts }] }))()).rejects.toThrow();
  });

  it('leaves a fault alone that the audit did not count this time', async () => {
    const ids = ['1', '2', '3', '4', '5'];
    await send({ ...finish(ids), faults: [...finish(ids).faults, { id: 'born_missing', title: 'Birthdays missing', priority: 2, count: 4 }] });
    await send(finish(ids));
    expect((await footballDatabase.list()).faults.find((f) => f.id === 'born_missing')).toMatchObject({ status: 'open', count: 4 });
    await db.sql`DELETE FROM harness.football_faults WHERE id = 'born_missing'`;
  });

  it('remembers how a fault moves', async () => {
    const ids = ['1', '2', '3', '4', '5'];
    const fault = async (count: number) => { await send(finish(ids, count)); return (await footballDatabase.list()).faults[0]; };
    expect(await fault(2)).toMatchObject({ count: 2, countBefore: 5, status: 'open' });
    expect(await fault(2)).toMatchObject({ count: 2, countBefore: 5 });
    expect(await fault(0)).toMatchObject({ count: 0, countBefore: 2, status: 'fixed' });
    expect(await fault(1)).toMatchObject({ count: 1, status: 'open' });
  });

  it('shows the last test of a new copy, passed only when every test is', async () => {
    const test = (id: string, ok: boolean) => ({ id, title: `Test ${id}`, ok, detail: '' });
    await send({ part: 'check', at: '2030-01-02T01:00:00.000Z', tests: [test('one', true), test('two', true)] });
    await send({ part: 'check', at: '2030-01-03T01:00:00.000Z', tests: [test('one', true), test('two', false)], watch: [test('crawler', false)], counts: { clubs_stored_twice: 2 } });
    const { check, checks } = await footballDatabase.list();
    expect(check).toMatchObject({ at: '2030-01-03T01:00:00.000Z', passed: false, tests: [{ id: 'one', ok: true }, { id: 'two', ok: false }], watch: [{ id: 'crawler' }], counts: { clubs_stored_twice: 2 } });
    expect(checks.map((c) => c.passed)).toEqual([false, true]);
  });

  it('keeps each night of the gap fixer, and the cases of the newest only', async () => {
    const night = (day: string, fixed: number) => send({
      part: 'fixes', day, at: `${day}T03:00:00+00:00`, spentCents: 120, limitCents: 500, byFault: [{ fault: 'clubs_stored_twice', tried: 9, fixed, held: 9 - fixed }],
      samples: [{ id: 'x:1', fault: 'clubs_stored_twice', say: 'Pebble FC is there twice', result: 'fixed', why: 'Two sources' }],
    });
    await night('2030-01-02', 1);
    await night('2030-01-03', 2);
    await night('2030-01-03', 4);
    const { fixes } = await footballDatabase.list();
    expect(fixes.map((f) => [f.day, f.byFault[0].fixed, f.samples.length])).toEqual([['2030-01-03', 4, 1], ['2030-01-02', 1, 0]]);
    expect(fixes[0]).toMatchObject({ spentCents: 120, limitCents: 500 });
  });

  it('keeps the count of a fault per day in Georgia, one line a day, and forgets the oldest', async () => {
    const ids = ['1', '2', '3', '4', '5'];
    // 21:00 UTC is already the next day in Tbilisi.
    const night = async (takenAt: string, count: number) => { await send({ ...finish(ids, count), takenAt }); };
    await night('2030-01-03T21:00:00.000Z', 9);
    await night('2030-01-04T02:00:00.000Z', 8);
    await night('2030-01-05T02:00:00.000Z', 7);
    const [f] = (await footballDatabase.list()).faults;
    expect(f.history).toEqual([{ day: '2030-01-02', count: 1 }, { day: '2030-01-04', count: 8 }, { day: '2030-01-05', count: 7 }]);
    await night('2030-05-01T02:00:00.000Z', 3);
    expect((await footballDatabase.list()).faults[0].history).toEqual([{ day: '2030-05-01', count: 3 }]);
    expect(await db.sql`SELECT count(*)::int AS n FROM harness.football_fault_days`).toMatchObject([{ n: 1 }]);
  });
});
