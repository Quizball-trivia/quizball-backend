import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied and a seeded aproximado room_pool):
 *   ROOM_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_1
 * A Season 3 write at a match's end (the online table's finish, the rated outcome) that fails never undoes or blocks
 * the end of the match itself.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const fail = vi.hoisted(() => ({ table: false, outcome: false, deadlock: false, released: [] as string[] }));
type Tx = ReturnType<typeof postgres>;
/** A real failed statement after a real write: the savepoint must undo the write and keep the transaction usable. */
const breakIn = async (sp: Tx, marker: string) => {
  await sp`INSERT INTO users (id, nickname, is_guest) VALUES (${marker}, ${`m-${marker.slice(0, 8)}`}, false)`;
  if (fail.deadlock) await sp`DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`;
  await sp`SELECT 1 / 0`;
};
vi.mock('../../src/modules/online/online-tables.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/online/online-tables.js')>();
  return {
    ...real,
    finishOnlineTable: async (...args: Parameters<typeof real.finishOnlineTable>) => {
      if (fail.table) await breakIn(args[0] as never, randomUUID());
      return real.finishOnlineTable(...args);
    },
    releaseTableBots: async (...args: Parameters<typeof real.releaseTableBots>) => {
      fail.released.push(args[1]);
      return real.releaseTableBots(...args);
    },
  };
});
vi.mock('../../src/modules/rank/rank.outcome.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/rank/rank.outcome.js')>();
  return {
    ...real,
    recordRoomOutcomeTx: async (...args: Parameters<typeof real.recordRoomOutcomeTx>) => {
      if (fail.outcome) await breakIn(args[0] as never, randomUUID());
      return real.recordRoomOutcomeTx(...args);
    },
  };
});

const url = process.env.ROOM_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { roomService } = await import('../../src/modules/room/room.service.js');

describe.skipIf(!url)('a room match ends even when a Season 3 write at its end fails', () => {
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 4, onnotice: () => undefined });
  });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(() => { fail.table = false; fail.outcome = false; fail.deadlock = false; fail.released = []; });

  const user = async (isGuest = false) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, is_guest) VALUES (${randomUUID()}, ${`p-${randomUUID().slice(0, 8)}`}, ${isGuest}) RETURNING id`;
    return row.id;
  };
  const usersBefore = async () => (await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM users`)[0].n;

  async function create() {
    const ids = [await user(), await user()];
    const [lobby] = await db.sql<Array<{ id: string }>>`
      INSERT INTO lobbies (mode, host_user_id, status, invite_code, game_mode, room_game)
      VALUES ('friendly', ${ids[0]}, 'waiting', ${randomUUID().slice(0, 6).toUpperCase()}, 'room_game', 'aproximado') RETURNING id`;
    for (const id of ids) await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${lobby.id}, ${id}, true)`;
    const created = await roomService.createFromLobby({ lobbyId: lobby.id, game: 'aproximado', players: ids.map((userId) => ({ userId, isGuest: false })) });
    return { ids, lobbyId: lobby.id, matchId: created.matchId };
  }
  const token = async (id: string) => (await db.sql<Array<{ phase_token: number }>>`SELECT phase_token FROM room_matches WHERE id = ${id}`)[0].phase_token;
  async function runOut(matchId: string) {
    await db.sql`
      UPDATE room_matches SET phase_deadline_at = clock_timestamp() - interval '10 milliseconds',
        state = CASE WHEN state IS NULL THEN NULL
          ELSE jsonb_set(state, '{deadline}', to_jsonb((extract(epoch FROM clock_timestamp()) * 1000)::bigint - 10)) END
      WHERE id = ${matchId}`;
    return roomService.expire(matchId, await token(matchId));
  }
  const matchRow = async (id: string) => (await db.sql`SELECT status, result, ended_at FROM room_matches WHERE id = ${id}`)[0];
  const lobbyStatus = async (id: string) => (await db.sql`SELECT status FROM lobbies WHERE id = ${id}`)[0].status;

  /** Ready, then all ten rounds: the first player wins. */
  async function play(r: { ids: string[]; matchId: string }) {
    for (const id of r.ids) await roomService.ready(r.matchId, id, 'es');
    await runOut(r.matchId);
    const { questions } = (await db.sql`SELECT content FROM room_match_content WHERE match_id = ${r.matchId}`)[0].content as { questions: Array<{ value: number }> };
    for (let round = 0; round < 10; round += 1) {
      await roomService.command(r.matchId, r.ids[0], randomUUID(), { type: 'guess', round, value: questions[round].value });
      await roomService.command(r.matchId, r.ids[1], randomUUID(), { type: 'guess', round, value: questions[round].value + 1_000 });
      await runOut(r.matchId);
    }
  }

  it('a full 1v1 completes and stores its result while the table finish and the rated outcome both throw', async () => {
    const r = await create();
    const before = await usersBefore();
    fail.table = true;
    fail.outcome = true;
    await play(r);
    const row = await matchRow(r.matchId);
    expect(row.status).toBe('completed');
    expect(row.ended_at).not.toBeNull();
    expect(row.result.reason).toBe('score');
    expect(row.result.standings.map((s: { userId: string; place: number }) => [s.userId, s.place])).toEqual([[r.ids[0], 1], [r.ids[1], 2]]);
    expect(await lobbyStatus(r.lobbyId)).toBe('waiting');
    // Each failed write was undone on its own: nothing it wrote before failing is left behind.
    expect(await usersBefore()).toBe(before);
    expect(fail.released).toEqual([r.matchId]);
  });

  it('a leave that cancels the match still cancels it while both writes throw', async () => {
    const r = await create();
    fail.table = true;
    fail.outcome = true;
    expect(await roomService.leave(r.matchId, r.ids[0])).toMatchObject({ status: 'cancelled', finished: true });
    expect((await matchRow(r.matchId)).status).toBe('cancelled');
    expect(await lobbyStatus(r.lobbyId)).toBe('waiting');
  });

  it('an online table whose payout failed is paid later by the sweep: once, however often and however many sweep', async () => {
    const r = await create();
    const seats = r.ids.map((userId) => ({ userId, kind: 'user', botSkill: null }));
    await db.sql`INSERT INTO room_online_tables (match_id, game, seats, rewards) VALUES (${r.matchId}, 'aproximado', ${db.sql.json(seats)}, ${[500, 300]})`;
    const coins = async () => Promise.all(r.ids.map(async (id) => (await db.sql`SELECT coins FROM users WHERE id = ${id}`)[0].coins as number));
    const start = await coins();
    fail.table = true;
    await play(r);
    expect((await matchRow(r.matchId)).status).toBe('completed');
    expect(await coins()).toEqual(start);

    // Still failing: nothing is paid and nothing throws.
    expect(await roomService.retryTablePayouts()).toBe(0);
    expect(await coins()).toEqual(start);

    fail.table = false;
    const passes = await Promise.all([roomService.retryTablePayouts(), roomService.retryTablePayouts()]);
    expect(passes.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await coins()).toEqual([start[0] + 500, start[1] + 300]);
    expect((await matchRow(r.matchId)).result.standings.map((s: { coins: number }) => s.coins)).toEqual([500, 300]);
    expect(await roomService.retryTablePayouts()).toBe(0);
    expect(await coins()).toEqual([start[0] + 500, start[1] + 300]);
  });

  it.each(['table', 'outcome'] as const)('a deadlock in the %s write is not swallowed: the end rolls back whole and the next try ends it', async (which) => {
    const r = await create();
    fail[which] = true;
    fail.deadlock = true;
    await expect(roomService.leave(r.matchId, r.ids[0])).rejects.toMatchObject({ code: '40P01' });
    expect((await matchRow(r.matchId)).status).toBe('ready');
    fail[which] = false;
    expect(await roomService.leave(r.matchId, r.ids[0])).toMatchObject({ status: 'cancelled', finished: true });
  });

  it('with nothing failing the writes run as before (no bot release fallback)', async () => {
    const r = await create();
    expect(await roomService.leave(r.matchId, r.ids[0])).toMatchObject({ status: 'cancelled', finished: true });
    expect(fail.released).toEqual([]);
  });
});
