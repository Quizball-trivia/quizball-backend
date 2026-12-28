import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** Opt-in, real PostgreSQL with all migrations applied: DAYS_BACK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_back */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', async (original) => ({ ...(await original<object>()), get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => (db.sql as unknown as postgres.TransactionSql).savepoint(read as never) }));
const url = process.env.DAYS_BACK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
const root = url ? postgres(url, { max: 1, onnotice: () => undefined }) : null!;
db.sql = root ?? ((() => ({})) as never);
const { BACK_GAMES, daysBack, standApart } = await import('../../src/modules/harness/harness.days.back.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
const { bringForward } = await import('../../src/modules/harness/harness.wishes.days.js');
const { reserveBoards } = await import('../../src/modules/harness/harness.days.grid.js');
const { contentMap } = await import('../../src/modules/harness/harness.content-map.js');
const { playedDays } = await import('../../src/modules/harness/harness.days.drawn.js');

const NOW = new Date('2027-03-01T15:00:00Z');
const day = (n: number) => new Date(Date.parse('2027-03-01T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const COLUMN: Record<string, string> = { 'grid-daily': 'board', darts501: 'category', minuto: 'goals', 'name-chain': 'chain', pistas: 'rounds' };
const tableOf = (game: string) => DAILY_GAMES.find((g) => g.key === game)!.table;
/** What the invented day number n holds. */
const contentOf = (game: string, n: number): unknown => game === 'grid-daily' ? { boardId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, checksum: `moon${n}` }
  : game === 'darts501' ? { id: `c${n}`, topicKey: `LEAGUE:${n}:goals` } : game === 'pistas' ? [{ id: `${day(n)}-r1`, clue: `Moon ${n}` }, { id: `${day(n)}-r2`, clue: `Dawn ${n}` }] : game === 'minuto' ? [{ id: `goal-${n}` }] : { moon: n };

/** Everything is written in a transaction that is thrown away. */
describe.skipIf(!url)('a stored day is taken back, and put back', { timeout: 30_000 }, () => {
  beforeAll(async () => { await root`SELECT 1`; });
  afterAll(async () => { await root.end(); });
  beforeEach(async () => {
    let open!: () => void;
    let undo!: () => void;
    const ready = new Promise<void>((r) => { open = r; });
    const done = root.begin(async (tx) => {
      // The code begins its own transactions: here they are savepoints of this one.
      db.sql = Object.assign(((...args: unknown[]) => (tx as unknown as (...a: unknown[]) => unknown)(...args)) as never, tx, { begin: (...a: unknown[]) => tx.savepoint(a.at(-1) as never) }) as never;
      await tx`SET LOCAL session_replication_role = replica`;
      open();
      await new Promise<void>((_, no) => { undo = () => no(new Error('undo')); });
    }).catch((e: Error) => { if (e.message !== 'undo') throw e; });
    await Promise.race([ready, done]);
    return async () => { undo(); await done; };
  });

  const store = async (game: string, from = 1, to = 6) => {
    const table = tableOf(game);
    await db.sql.unsafe(`DELETE FROM public.${table}`);
    await db.sql`DELETE FROM harness.replaced_days WHERE game = ${game}`;
    await db.sql`DELETE FROM harness.day_rounds WHERE game = ${game}`;
    for (let n = from; n <= to; n += 1) {
      await db.sql.unsafe(`INSERT INTO public.${table} (day, number, content_version, ${COLUMN[game]}) VALUES ($1::date, $2, $3, $4::jsonb)`, [day(n), 100 + n, 1000 + n, contentOf(game, n)] as never[]);
      if (game === 'pistas' || game === 'minuto') await db.sql`INSERT INTO harness.day_rounds (game, status, difficulty, subject, subject_key, used_on) VALUES (${game}, 'used', 'easy', ${`Moon ${n}`}, ${`backtest${n}`}, ${day(n)}::date)`;
      await db.sql`INSERT INTO harness.quality_readings (game, shelf, item_id, title, verdict, model) VALUES (${game}, 'days', ${`${day(n)}:0`}, ${`Read ${n}`}, 'good', 'moon-1') ON CONFLICT DO NOTHING`;
    }
  };
  /** The days as players and HQ find them: the content's number, the version, and what was read of it. */
  const days = async (game: string) => (await db.sql.unsafe<Array<{ day: string; content: unknown; version: string; read: string | null; round: string | null }>>(`
    SELECT d.day::text AS day, d.${COLUMN[game]} AS content, d.content_version::text AS version, (SELECT title FROM harness.quality_readings q WHERE q.game = $1 AND q.shelf = 'days' AND left(q.item_id, 10) = d.day::text) AS read,
           (SELECT subject FROM harness.day_rounds r WHERE r.game = $1 AND r.used_on = d.day) AS round FROM public.${tableOf(game)} d ORDER BY d.day`, [game]));
  const take = (game: string, n: number, version = String(1000 + n)) => daysBack.take({ game, day: day(n), version }, 'Moon', NOW);

  it.each(BACK_GAMES)('%s: the last day comes in its place, nothing is empty, and Undo brings everything back', async (game) => {
    await store(game);
    const before = await days(game);
    const { plan, from } = await take(game, 3);
    expect(from).toBe(day(6));
    const after = await days(game);
    expect(after.map((d) => d.day)).toEqual([1, 2, 3, 4, 5].map(day));
    const rounds = game === 'pistas' || game === 'minuto';
    expect(after[2]).toMatchObject({ version: '1006', read: 'Read 6', round: rounds ? 'Moon 6' : null });
    if (game === 'pistas') expect(after[2]!.content).toEqual([{ id: `${day(3)}-r1`, clue: 'Moon 6' }, { id: `${day(3)}-r2`, clue: 'Dawn 6' }]);
    if (rounds) expect((await db.sql`SELECT status, used_on FROM harness.day_rounds WHERE game = ${game} AND subject = 'Moon 3'`)[0]).toEqual({ status: 'dropped', used_on: null });
    const board = await daysBack.board(game, NOW);
    // From the day after tomorrow on; the last one has nothing that could stand in for it.
    expect(board.days.map((d) => d.day)).toEqual([day(2), day(3), day(4)]);
    expect(board.back).toMatchObject([{ day: day(3), version: '1006', plan, canUndo: true }]);
    // Its maker filled the end meanwhile.
    await db.sql.unsafe(`INSERT INTO public.${tableOf(game)} (day, number, content_version, ${COLUMN[game]}) VALUES ($1::date, 106, 1007, $2::jsonb)`, [day(6), contentOf(game, 7)] as never[]);
    expect(await daysBack.undo({ game, day: day(3), version: '1006', plan }, 'Moon', NOW)).toEqual({ undone: true, to: day(7) });
    const back = await days(game);
    expect(back.slice(0, 5)).toEqual(before.slice(0, 5));
    expect(back.map((d) => [d.day, d.version])).toEqual([[1, 1001], [2, 1002], [3, 1003], [4, 1004], [5, 1005], [6, 1007], [7, 1006]].map(([n, v]) => [day(n!), String(v)]));
    expect(back[6]).toMatchObject({ read: 'Read 6', round: rounds ? 'Moon 6' : null });
    await expect(daysBack.undo({ game, day: day(3), version: '1003', plan }, 'Moon', NOW)).rejects.toThrow('nothing to undo');
  });

  it('never touches today, tomorrow, a day that changed, or one somebody played', async () => {
    await store('name-chain', 0);
    for (const n of [0, 1]) await expect(take('name-chain', n)).rejects.toThrow('Too near');
    await expect(take('name-chain', 3, '7')).rejects.toThrow('changed meanwhile');
    await db.sql`INSERT INTO name_chain_runs (guest_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), ${day(3)}, 1003, '{}', ${`${day(5)}T00:00:00Z`})`;
    await expect(take('name-chain', 3)).rejects.toThrow('somebody has played it');
    await expect(take('name-chain', 6)).rejects.toThrow('No later day');
    // A last day that has to stay leaves nothing that could move without an empty day.
    await db.sql`INSERT INTO name_chain_runs (guest_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), ${day(6)}, 1006, '{}', ${`${day(8)}T00:00:00Z`})`;
    await expect(take('name-chain', 4)).rejects.toThrow(`the last stored day (${day(6)}) has to stay where it is, because somebody has played it`);
    expect((await days('name-chain')).map((d) => d.version)).toEqual(['1000', '1001', '1002', '1003', '1004', '1005', '1006']);
  });

  it('knows for each of these games who played a day', async () => {
    for (const game of BACK_GAMES) {
      const runs = tableOf(game).replace(/_days$/, '_runs');
      await db.sql.unsafe(`INSERT INTO public.${runs} (guest_id, day, content_version, state, closes_at) VALUES (gen_random_uuid(), $1::date, 1, '{}', $2)`, [day(9), `${day(11)}T00:00:00Z`]);
      expect([...await playedDays(db.sql as never, game, day(8))], game).toContain(day(9));
    }
  });

  it('Darts 501 keeps the same club three weeks apart, leaves no day empty, and keeps what was taken on the list of what was shown', async () => {
    await store('darts501', 1, 40);
    await db.sql`DELETE FROM darts501_ledger`;
    // The last one is of the same club as the day before the one that is taken back; the one before the last is not.
    const about = async (n: number, club: number) => db.sql`UPDATE darts501_days SET category = ${db.sql.json({ id: `c${n}`, topicKey: `LEAGUE:${club}:goals` })} WHERE day = ${day(n)}::date`;
    await about(40, 2);
    for (let n = 1; n <= 40; n += 1) await db.sql`INSERT INTO darts501_ledger (side, category_id, revision, topic_key, title_en, entry_keys, day) VALUES ('daily', ${`c${n}`}, '1', ${`LEAGUE:${n === 40 ? 2 : n}:goals`}, 'Moon', '{}', ${day(n)}::date)`;
    const before = await days('darts501');
    const { from, plan } = await take('darts501', 3);
    expect(from).toBe(day(39));
    const after = await days('darts501');
    expect(after.map((d) => d.day)).toEqual(before.slice(0, 39).map((d) => d.day));
    expect([after[2]!.version, after[38]!.version]).toEqual(['1039', '1040']);
    const listed = async (id: string) => (await db.sql`SELECT day::text AS day FROM darts501_ledger WHERE category_id = ${id}`)[0]!.day;
    expect([await listed('c39'), await listed('c40'), await listed('c3')]).toEqual([day(3), day(39), day(40)]);
    // The club of the old day is played two days later by now.
    await about(5, 3);
    await expect(daysBack.undo({ game: 'darts501', day: day(3), version: '1039', plan }, 'Moon', NOW)).rejects.toThrow('twice within three weeks');
    expect((await days('darts501')).map((d) => d.version)).toEqual(after.map((d) => d.version));
    await about(5, 5);
    expect(await daysBack.undo({ game: 'darts501', day: day(3), version: '1039', plan }, 'Moon', NOW)).toEqual({ undone: true, to: day(40) });
    expect(await listed('c3')).toBe(day(3));
  });

  it('counts the days between two of the same as the seed script does', () => {
    const on = (gap: number) => new Map([[day(1), '7'], [day(1 + gap), '7'], [day(2), null], [day(3), null]]);
    expect([standApart(on(20), [day(1)], 21), standApart(on(21), [day(1)], 21), standApart(on(20), [day(2)], 21)]).toEqual([false, true, true]);
  });

  it('Undo follows the day that stood in when that one moves, and stays for as long as the day is open', async () => {
    await store('name-chain', 1, 9);
    const { plan } = await take('name-chain', 4);
    // Version 1009 stands on day 4 now. A wish wants the last day soon: the two change places.
    await db.sql`DELETE FROM harness.day_wish_days`;
    const [wish] = await db.sql<Array<{ id: string }>>`INSERT INTO harness.day_wishes (game, amount, market, requested_by) VALUES ('name-chain', 1, 'BR', 'Moon') RETURNING id`;
    await db.sql`INSERT INTO harness.day_wish_days (game, day, wish_id) VALUES ('name-chain', ${day(8)}::date, ${wish!.id})`;
    await bringForward(db.sql as never, 'name-chain', 'name_chain_days', day(0), [day(8)], { unfit: async () => (_from, to) => (to === day(4) ? 0 : 1_000) });
    expect((await days('name-chain')).find((d) => d.day === day(8))!.version).toBe('1009');
    await db.sql`UPDATE harness.replaced_days SET replaced_at = now() - interval '45 days' WHERE plan = ${plan}`;
    expect((await daysBack.board('name-chain', NOW)).back).toMatchObject([{ day: day(8), version: '1009', canUndo: true }]);
    expect(await daysBack.undo({ game: 'name-chain', day: day(8), version: '1009', plan }, 'Moon', NOW)).toEqual({ undone: true, to: day(9) });
    expect((await days('name-chain')).map((d) => d.version)).toEqual(['1001', '1002', '1003', '1008', '1005', '1006', '1007', '1004', '1009']);
  });

  it('gives the version together with what is shown, so nobody takes back a day they have not seen', async () => {
    await store('name-chain');
    expect((await contentMap.day('name-chain', day(3))).version).toBe('1003');
  });

  it('a Tic Tac Toe board that was taken back is not dealt again, and does not come back once it was played online', async () => {
    await store('grid-daily');
    const id = (n: number) => (contentOf('grid-daily', n) as { boardId: string }).boardId;
    const [release, other] = ['00000000-0000-4000-8000-00000000ba90', '00000000-0000-4000-8000-00000000ba91'];
    await db.sql`UPDATE football_grid_content_releases SET status = 'retired'`;
    await db.sql`INSERT INTO football_grid_content_releases (id, version, status, alias_version, resolver_policy_version, manifest_checksum, approved_by, approved_at, published_at) VALUES (${release}, 990, 'published', 1, 1, ${'m'.repeat(40)}, ${other}, now(), now())`;
    for (const n of [3, 20]) {
      await db.sql`INSERT INTO football_grid_boards (id, release_id, version, row_criteria, column_criteria, difficulty, familiarity_score, canonical_checksum, approved_by, published_at, theme)
        VALUES (${id(n)}, ${release}, 1, ${[other, other, other]}::uuid[], ${[other, other, other]}::uuid[], 'easy', ${n === 3 ? 99 : 1}, ${`moon-${n}`.padEnd(40, '0')}, ${other}, now(), 'european')`;
      await db.sql`INSERT INTO football_grid_board_difficulty (board_id, answers, correct, predicted_rate, score, weakest_cell_index, weakest_cell_rate, basis, suggested, verdict, cells) VALUES (${id(n)}, 9, 9, 0.9, 0.9, 0, 0.5, 'measured', 'easy', 'keep', '[]')`;
    }
    const { plan } = await take('grid-daily', 3);
    // The better known of the two is the one that was taken back.
    expect(await reserveBoards(db.sql as never, 'moon', 'european', 0.5, [day(10), day(11)])).toEqual([day(10)]);
    expect((await db.sql`SELECT board->>'boardId' AS id FROM grid_daily_days WHERE day = ${day(10)}::date`)[0]!.id).toBe(id(20));
    await db.sql`DELETE FROM grid_daily_days WHERE day = ${day(10)}::date`;
    const undo = () => daysBack.undo({ game: 'grid-daily', day: day(3), version: '1006', plan }, 'Moon', NOW);
    const match = '00000000-0000-4000-8000-00000000ba92';
    await db.sql`INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum, status, phase, origin, opener_user_id)
      VALUES (${match}, ${other}, ${id(3)}, ${release}, ${release}, 1, 'moon', 'completed', 'terminal', 'random', ${other})`;
    await expect(undo()).rejects.toThrow('played online since');
    await db.sql`UPDATE football_grid_matches SET created_at = now() - interval '1 day' WHERE match_id = ${match}`;
    expect(await undo()).toEqual({ undone: true, to: day(6) });
  });
});
