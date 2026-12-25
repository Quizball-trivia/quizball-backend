import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with the room_boards_from_days migration applied: ROOM_DAYS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_dueldays */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.ROOM_DAYS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { boardOfDay, roomDays } = await import('../../src/modules/harness/harness.room-days.js');
const { roomRepo } = await import('../../src/modules/room/room.repo.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { TENABLE_MATCHER_VERSION } = await import('../../src/modules/tenable/tenable.identify.js');
const { LANGS } = await import('../../src/modules/harness/harness.days.facts.js');

// Invented footballers only: this repository is public.
const all = (s: string) => Object.fromEntries(LANGS.map((l) => [l, `${s} ${l}`]));
const board = (club: number, tier = 'medium') => ({
  id: `xx1-${club}-apps`, topicKey: `XX1:${club}:apps`, title: all(`Games for club ${club}`), note: all('Until today'), kind: 'player', unit: 'apps', tier, asOf: '2026-10-09', release: 'rel-1', coverage: 'c1',
  matcher: TENABLE_MATCHER_VERSION, entries: Array.from({ length: 60 }, (_, i) => ({ eid: `p${club}${i}`, value: 60 - i })),
});
const TODAY = '2026-12-25';

describe('the board of a past day', () => {
  it('goes to rooms as it is; what is no board does not', () => {
    expect(boardOfDay('2026-10-24', board(7))).toMatchObject({ itemId: 'xx1-7-apps', difficulty: 'medium', day: '2026-10-24' });
    expect(boardOfDay('2026-10-24', { ...board(7), entries: [] })).toBeNull();
    expect(boardOfDay('2026-10-24', null)).toBeNull();
  });
});

describe.skipIf(!url)('Darts 501 rooms take the good boards of past days', () => {
  beforeAll(() => { db.sql = postgres(url!, { max: 4 }); });
  const clean = async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'darts501'`;
    await db.sql`DELETE FROM darts501_days`;
    await db.sql`DELETE FROM harness.past_days`;
    await db.sql`DELETE FROM harness.quality_readings WHERE game = 'darts501'`;
    await db.sql`DELETE FROM harness.content_marks WHERE game = 'darts501'`;
    await db.sql`UPDATE harness.policies SET value = 'true' WHERE key = 'rooms.past_days'`;
  };
  beforeEach(clean);
  afterAll(async () => { await clean(); await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'rooms.past_days'`; await db.sql.end(); });

  const day = (date: string, number: number, club: number) =>
    db.sql`INSERT INTO darts501_days (day, number, content_version, category) VALUES (${date}, ${number}, 1, ${db.sql.json(board(club) as never)})`;
  const say = async (itemId: string, verdict: string, doubt = '') => {
    const { title, lines } = (await SHELVES.room.items('darts501', { page: 0, ids: [itemId] })).items[0]!;
    await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, doubt, why, model) VALUES ('darts501', 'room', ${itemId}, '', ${title}, ${db.sql.json(lines as never)}, '{}', '', ${verdict}, '{}', ${doubt}, '', 'test')`;
  };
  const pool = async () => (await db.sql<Array<{ item_id: string; enabled: boolean; tags: string[] }>>`SELECT item_id, enabled, tags FROM room_pool WHERE game = 'darts501' ORDER BY 1`).map((r) => [r.item_id, r.tags.join(), r.enabled]);

  it('only days played more than a month ago come in, once, and wait for the reader', async () => {
    await day('2026-10-24', 1, 1);
    await day('2026-11-24', 32, 2);
    await day('2026-11-25', 33, 3);
    expect(await roomDays.bringIn(TODAY)).toBe(2);
    expect(await roomDays.bringIn(TODAY)).toBe(0);
    await roomDays.settle(true);
    expect(await pool()).toEqual([['xx1-1-apps', 'day:2026-10-24', false], ['xx1-2-apps', 'day:2026-11-24', false]]);
    expect(await roomDays.unread(10)).toEqual(['darts501:xx1-2-apps', 'darts501:xx1-1-apps']);
    const [item] = (await SHELVES.room.items('darts501', { page: 0, ids: ['darts501:xx1-2-apps'] })).items;
    expect(item).toMatchObject({ live: false, note: 'Asked only when the Quality Reader calls it good' });
    expect(item!.madeBy).toContain('From the day of');
  });

  it('a good one is asked, a weak or doubtful one is not, and a person can take it out', async () => {
    await day('2026-10-24', 1, 1);
    await day('2026-10-25', 2, 2);
    await day('2026-10-26', 3, 3);
    await roomDays.bringIn(TODAY);
    await say('darts501:xx1-1-apps', 'good');
    await say('darts501:xx1-2-apps', 'medium');
    await say('darts501:xx1-3-apps', 'good', 'The third number looks wrong');
    expect(await roomDays.settle(true)).toEqual({ asked: 1, out: 0 });
    expect((await pool()).map((r) => r[2])).toEqual([true, false, false]);
    expect(await roomDays.unread(10)).toEqual([]);
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, made_by, member, member_id) VALUES ('darts501', 'room', 'darts501:xx1-1-apps', 'bad', '{boring}', '', ${(await SHELVES.room.items('darts501', { page: 0, ids: ['darts501:xx1-1-apps'] })).items[0]!.title}, '[]', '', 'm', 'm1')`;
    expect(await roomDays.settle(true)).toEqual({ asked: 0, out: 1 });
  });

  it('the switch turned off takes them all out and leaves a person’s boards alone', async () => {
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('darts501', 'own', 'easy', '1', ${db.sql.json(board(9) as never)}, true)`;
    await day('2026-10-24', 1, 1);
    await roomDays.bringIn(TODAY);
    await say('darts501:xx1-1-apps', 'good');
    await roomDays.settle(true);
    expect((await pool()).map((r) => r[2])).toEqual([true, true]);
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'rooms.past_days'`;
    expect(await roomDays.runDue()).toEqual({ added: 0, asked: 0, out: 1 });
    expect(await pool()).toEqual([['own', '', true], ['xx1-1-apps', 'day:2026-10-24', false]]);
  });

  it('a bad board leaves although the names cannot be read, and so does everything when the switch goes off', async () => {
    await day('2026-10-24', 1, 1);
    await day('2026-10-25', 2, 2);
    await roomDays.bringIn(TODAY);
    for (const n of [1, 2]) await say(`darts501:xx1-${n}-apps`, 'good');
    expect(await roomDays.settle(true)).toEqual({ asked: 2, out: 0 });
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, made_by, member, member_id) VALUES ('darts501', 'room', 'darts501:xx1-1-apps', 'bad', '{boring}', '', 'x', '[]', '', 'm', 'm1')`;
    await db.sql`ALTER TABLE wordgame_players RENAME TO wordgame_players_away`;
    try {
      expect(await roomDays.settle(true)).toEqual({ asked: 0, out: 1 });
      expect(await roomDays.settle(false)).toEqual({ asked: 0, out: 1 });
    } finally {
      await db.sql`ALTER TABLE wordgame_players_away RENAME TO wordgame_players`;
    }
  });

  it('a board somebody called bad on its day is not asked, and a corrected day is taken and read again', async () => {
    await day('2026-10-24', 1, 1);
    await day('2026-10-25', 2, 2);
    await roomDays.bringIn(TODAY);
    for (const n of [1, 2]) await say(`darts501:xx1-${n}-apps`, 'good');
    await db.sql`INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, made_by, member, member_id) VALUES ('darts501', 'days', '2026-10-24:0', 'bad', '{boring}', '', 't', '[]', '', 'm', 'm1')`;
    expect(await roomDays.settle(true)).toEqual({ asked: 1, out: 0 });
    await db.sql`UPDATE darts501_days SET category = jsonb_set(category, '{entries,0,value}', '61'), updated_at = now() WHERE day = '2026-10-25'`;
    expect(await roomDays.bringIn(TODAY)).toBe(0);
    // Off at once: nobody has read these numbers.
    expect((await pool()).map((r) => r[2])).toEqual([false, false]);
    expect(await roomDays.unread(10)).toEqual(['darts501:xx1-2-apps']);
    expect(await roomDays.bringIn(TODAY)).toBe(0);
  });

  const give = (date: string, category: unknown) => db.sql`UPDATE darts501_days SET category = ${db.sql.json(category as never)} WHERE day = ${date}`;

  it('a day with another board gives that one, and a day whose board cannot be dealt gives none', async () => {
    await day('2026-10-24', 1, 1);
    await day('2026-10-25', 2, 2);
    await roomDays.bringIn(TODAY);
    for (const n of [1, 2]) await say(`darts501:xx1-${n}-apps`, 'good');
    await roomDays.settle(true);
    await give('2026-10-24', board(3));
    await give('2026-10-25', { ...board(2), entries: [] });
    await roomDays.bringIn(TODAY);
    expect(await pool()).toEqual([['xx1-3-apps', 'day:2026-10-24', false]]);
    // Two days change places: both boards stay, each with its own day.
    await give('2026-10-25', board(3));
    await give('2026-10-24', board(1));
    await roomDays.bringIn(TODAY);
    expect(await pool()).toEqual([['xx1-1-apps', 'day:2026-10-24', false], ['xx1-3-apps', 'day:2026-10-25', false]]);
  });

  it('a board there is already, under whatever name, comes in once and stops no other', async () => {
    const same = { ...board(1), id: 'other-name' };
    const { fingerprint } = boardOfDay('2026-10-24', same)!;
    await db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled) VALUES ('darts501', 'own', 'easy', ${fingerprint}, ${db.sql.json(same as never)}, true)`;
    await db.sql`INSERT INTO darts501_days (day, number, content_version, category) VALUES ('2026-10-24', 1, 1, ${db.sql.json(same as never)})`;
    await day('2026-10-25', 2, 2);
    await day('2026-10-26', 3, 2);
    expect(await roomDays.bringIn(TODAY)).toBe(1);
    expect(await pool()).toEqual([['own', '', true], ['xx1-2-apps', 'day:2026-10-26', false]]);
    // The day that gave the board gets another; the other day has it still.
    await give('2026-10-26', board(4));
    await roomDays.bringIn(TODAY);
    await roomDays.bringIn(TODAY);
    expect((await pool()).slice(1)).toEqual([['xx1-2-apps', 'day:2026-10-25', false], ['xx1-4-apps', 'day:2026-10-26', false]]);
  });

  it('days that give no board do not stand in the way of older ones', async () => {
    for (let i = 1; i <= 31; i += 1) await db.sql`INSERT INTO darts501_days (day, number, content_version, category) VALUES ('2026-09-30'::date + ${i}::int, ${i + 1}, 1, '{}')`;
    await day('2026-09-30', 1, 1);
    expect(await roomDays.bringIn(TODAY)).toBe(0);
    expect(await roomDays.bringIn(TODAY)).toBe(1);
  });

  it('friends get them, a match that counts does not', async () => {
    await day('2026-10-24', 1, 1);
    await roomDays.bringIn(TODAY);
    await say('darts501:xx1-1-apps', 'good');
    await roomDays.settle(true);
    const pick = async (pastDays?: boolean) => (await roomRepo.pickPool('darts501', [], { medium: 5 }, null, null, null, 'pool', pastDays)).map((i) => i.item_id);
    expect([await pick(true), await pick()]).toEqual([['xx1-1-apps'], []]);
  });
});
