import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with every migration applied: WISHES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_wishes */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.WISHES_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 2, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never) }));
const url = process.env.WISHES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { dartsSilence } = await import('../../src/modules/harness/harness.fact-days.js');
const { alarmsOf } = await import('../../src/modules/harness/harness.output.js');

// Midday in Georgia on an invented day.
const NOW = new Date('2099-05-10T08:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

describe.skipIf(!url)('the nightly check of Darts 501 gone quiet', () => {
  const day = (date: string, version = 1, changed = hoursAgo(100)) => db.sql`INSERT INTO darts501_days (day, number, content_version, category, updated_at) VALUES (${date}, 1, ${version}, '{}', ${changed})`;
  const word = (date: string, read: string, version = 1) => db.sql`INSERT INTO harness.fact_days (game, day, version, checked, unsure, wrong, read_at) VALUES ('darts501', ${date}, ${version}, 5, 0, '[]', ${read})`;
  const ask = () => dartsSilence(db.sql as never, NOW);
  const clear = async () => { await db.sql`DELETE FROM harness.fact_days`; await db.sql`DELETE FROM darts501_days WHERE day >= '2099-01-01'`; };
  beforeEach(clear);
  afterAll(async () => { if (url) await clear(); await db.sql.end(); });

  it('says nothing with no day to come, or while last night’s word covers them all', async () => {
    expect(await ask()).toBeNull();
    await day('2099-05-10');
    expect(await ask()).toBeNull();
    await day('2099-05-11');
    await word('2099-05-11', hoursAgo(25));
    expect(await ask()).toBeNull();
  });

  it('is told once the word is older than 26 hours, and when there never was one', async () => {
    await day('2099-05-11');
    expect(await ask()).toMatchObject({ old: true, lastRead: null });
    await word('2099-05-11', hoursAgo(27));
    expect(await ask()).toMatchObject({ old: true, unread: 0 });
  });

  it('is told of a coming day that got no word, not of one added or made again since', async () => {
    await day('2099-05-11');
    await day('2099-05-12', 2);
    await day('2099-05-13', 1, hoursAgo(1));
    await word('2099-05-11', hoursAgo(3));
    await word('2099-05-12', hoursAgo(3), 1);
    expect(await ask()).toMatchObject({ old: false, unread: 1 });
  });

  it('is one orange alarm that cannot ring a phone', () => {
    const of = (silence: object) => alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists: { games: [], unfinished: null, lacks: null }, dartsSilence: silence as never }, [], NOW);
    const said = [of({ lastRead: new Date(hoursAgo(30)), old: true, unread: 0 }), of({ lastRead: null, old: true, unread: 0 }), of({ lastRead: new Date(hoursAgo(3)), old: false, unread: 2 })].flat();
    expect(said.map((a) => [a.key, a.level])).toEqual(Array(3).fill(['fact-days:darts501', 'orange']));
    expect(said.map((a) => a.text)).toEqual([expect.stringContaining('last sent its word'), expect.stringContaining('has never sent'), expect.stringContaining('said nothing of 2 coming days')]);
    for (const a of said) expect(a.text).not.toMatch(/is EMPTY today|today has no|has too few pieces for one day|: [01] days left|match proof runs out/);
  });
});
