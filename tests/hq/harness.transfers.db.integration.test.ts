import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_hqagents */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436|55439)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { leaguesOf, transfers, transfersReportSchema } = await import('../../src/modules/harness/harness.transfers.js');

// Invented footballers and clubs only: this repository is public.
const move = (id: string, over: object = {}) => ({ id, name: 'Ollo Brindle', from: 'Quillby', to: 'Mossford', league: 'moon-league', kind: 'move', day: '2099-08-01', games: 3, state: 'counted', ...over });
const report = (sentAt: string, moves: object[], last = true) => transfersReportSchema.parse({ season: 2099, sentAt, last, moves });

it('one line a league: the ones the games ask for first', () => {
  expect(leaguesOf([{ league: null, state: 'waits', n: 90 }, { league: 'a', state: 'counted', n: 1 }, { league: 'b', state: 'counted', n: 2 }, { league: 'b', state: 'missing', n: 3 }]))
    .toMatchObject([{ league: 'b', moves: 5, counted: 2, missing: 3, waits: 0 }, { league: 'a', moves: 1 }, { league: null, moves: 90 }]);
});

describe.skipIf(!url)('the transfers of a season', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 3 }); });
  beforeEach(async () => { await db.sql`DELETE FROM harness.transfers`; });
  afterAll(async () => { await db.sql`DELETE FROM harness.transfers`; await db.sql.end(); });

  it('refuses a report from the future, which would keep out every later one', () => {
    expect(() => report(new Date(Date.now() + 3_600_000).toISOString(), [])).toThrow(/future/);
  });

  it('keeps one season as it was last sent', async () => {
    expect(await transfers.view({})).toMatchObject({ season: null, moves: [] });
    await transfers.receive(report('2025-09-01T04:00:00Z', [move('moon-1'), move('moon-2', { name: 'Tam Orrin', state: 'missing', lacks: ['Moon League'], day: null, league: null })]));
    expect(await transfers.view({})).toMatchObject({ season: 2099, total: { moves: 2, counted: 1, missing: 1, newMoves: 0 }, moves: [{ id: 'moon-1', countedAt: expect.any(String) }, { id: 'moon-2', lacks: ['Moon League'], countedAt: null }] });
    // In two parts; what neither names is gone, and an older report that comes late changes nothing.
    await transfers.receive(report('2025-09-02T04:00:00Z', [move('moon-2', { name: 'Tam Orrin', state: 'counted' })], false));
    expect(await transfers.receive(report('2025-09-02T04:00:00Z', [move('moon-3', { name: 'Pell Ashdown', state: 'waits', games: 0 })]))).toEqual({ written: 1, gone: 1 });
    expect(await transfers.receive(report('2025-09-01T05:00:00Z', [move('moon-3', { state: 'missing' })]))).toEqual({ written: 0, gone: 0 });
    const now = await transfers.view({});
    expect(now.moves.map((m) => [m.name, m.state])).toEqual([['Pell Ashdown', 'waits'], ['Tam Orrin', 'counted']]);
    expect((await transfers.view({ state: 'waits' })).moves).toHaveLength(1);
    expect((await transfers.view({ q: 'orrin' })).moves).toHaveLength(1);
    expect((await transfers.view({ league: 'none' })).moves).toHaveLength(0);
  });

  it('knows the day of the move from the day of a news story', async () => {
    await transfers.receive(report('2025-09-01T04:00:00Z', [move('moon-1', { day: '2099-08-03', dayKind: 'moved' }), move('moon-2', { day: '2099-08-02', dayKind: 'news' }), move('moon-3', { day: '2099-08-01' }), move('moon-4', { day: null, dayKind: 'news' })]));
    expect((await transfers.view({})).moves.map((m) => m.dayKind)).toEqual(['moved', 'news', null, null]);
    await transfers.receive(report('2025-09-02T04:00:00Z', [move('moon-2', { day: '2099-08-02', dayKind: 'moved' })]));
    expect((await transfers.view({})).moves).toMatchObject([{ id: 'moon-2', dayKind: 'moved' }]);
    expect(() => report('2025-09-03T04:00:00Z', [move('moon-1', { dayKind: 'maybe' })])).toThrow();
  });

  it('keeps the kind of day while a sender says nothing of it and the day stays', async () => {
    const news = { day: '2099-07-02', dayKind: 'news' };
    await transfers.receive(report('2025-09-01T04:00:00Z', ['same', 'other', 'gone', 'cleared', 'said'].map((id) => move(`moon-${id}`, news))));
    await transfers.receive(report('2025-09-02T04:00:00Z', [
      move('moon-same', { day: '2099-07-02' }), move('moon-other', { day: '2099-07-03' }), move('moon-gone', { day: null }), move('moon-cleared', { day: '2099-07-02', dayKind: null }), move('moon-said', { day: '2099-07-02', dayKind: 'moved' }),
    ]));
    const kinds = async () => Object.fromEntries((await transfers.view({})).moves.map((m) => [m.id, m.dayKind]));
    expect(await kinds()).toEqual({ 'moon-same': 'news', 'moon-other': null, 'moon-gone': null, 'moon-cleared': null, 'moon-said': 'moved' });
    // A day that comes back is a new day: the old kind is not.
    await transfers.receive(report('2025-09-03T04:00:00Z', [move('moon-same', { day: '2099-07-02' }), move('moon-gone', { day: '2099-07-02' })]));
    expect(await kinds()).toEqual({ 'moon-same': 'news', 'moon-gone': null });
  });

  it('refuses a report that names a move twice or a wrong state', () => {
    expect(() => report('2025-09-01T04:00:00Z', [move('moon-1'), move('moon-1')])).toThrow();
    expect(() => report('2025-09-01T04:00:00Z', [move('moon-1', { state: 'fine' })])).toThrow();
  });
});
