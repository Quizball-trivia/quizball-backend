import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import '../setup.js';

/**
 * lobbiesRepo.transferHost on real PostgreSQL (e.g. LOBBY_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_apacks).
 */
// Connected before the repo loads: lobbies.repo builds SQL fragments at import time.
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  const target = process.env.LOBBY_TEST_DATABASE_URL;
  return { sql: (target ? connect(target, { max: 4, onnotice: () => undefined }) : (() => undefined)) as unknown as ReturnType<typeof postgres> };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.LOBBY_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { lobbiesRepo } = await import('../../src/modules/lobbies/lobbies.repo.js');

describe.skipIf(!url)('lobbiesRepo.transferHost on real Postgres', () => {
  const users: string[] = [];
  afterAll(async () => {
    if (users.length > 0) {
      await db.sql`DELETE FROM lobbies WHERE host_user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await db.sql.end();
  });
  const user = async () => {
    const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO users (id, nickname) VALUES (${randomUUID()}, ${`th-${randomUUID().slice(0, 8)}`}) RETURNING id`;
    users.push(row.id);
    return row.id;
  };
  const room = async (status = 'waiting') => {
    const [host, friend, other] = [await user(), await user(), await user()];
    const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO lobbies (mode, status, host_user_id, game_mode, invite_code) VALUES ('friendly', ${status}, ${host}, 'auction', ${randomUUID().slice(0, 6).toUpperCase()}) RETURNING id`;
    await db.sql`INSERT INTO lobby_members (lobby_id, user_id, is_ready) VALUES (${row.id}, ${host}, true), (${row.id}, ${friend}, true)`;
    return { lobbyId: row.id, host, friend, other };
  };
  const hostOf = async (lobbyId: string) => (await db.sql<Array<{ host_user_id: string }>>`SELECT host_user_id FROM lobbies WHERE id = ${lobbyId}`)[0].host_user_id;

  it('moves the host to a member who is here, keeping everyone ready', async () => {
    const { lobbyId, host, friend } = await room();
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend)).toBe('ok');
    expect(await hostOf(lobbyId)).toBe(friend);
    const ready = await db.sql<Array<{ is_ready: boolean }>>`SELECT is_ready FROM lobby_members WHERE lobby_id = ${lobbyId}`;
    expect(ready.every((row) => row.is_ready)).toBe(true);
    // The old host no longer hosts: handing it over again is refused.
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend)).toBe('not_host');
  });

  it('refuses someone outside the room, a member inside a disconnect grace, and a room already playing', async () => {
    const { lobbyId, host, friend, other } = await room();
    expect(await lobbiesRepo.transferHost(lobbyId, host, other)).toBe('not_member');
    await db.sql`UPDATE lobby_members SET waiting_disconnect_token = ${randomUUID()}, waiting_disconnect_expires_at = now() + interval '30 seconds' WHERE lobby_id = ${lobbyId} AND user_id = ${friend}`;
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend)).toBe('away');
    const playing = await room('active');
    expect(await lobbiesRepo.transferHost(playing.lobbyId, playing.host, playing.friend)).toBe('not_waiting');
    expect(await hostOf(lobbyId)).toBe(host);
  });

  it('two hand-overs at once: exactly one wins', async () => {
    const { lobbyId, host, friend } = await room();
    const third = await user();
    await db.sql`INSERT INTO lobby_members (lobby_id, user_id) VALUES (${lobbyId}, ${third})`;
    const results = await Promise.all([lobbiesRepo.transferHost(lobbyId, host, friend), lobbiesRepo.transferHost(lobbyId, host, third)]);
    expect(results.filter((result) => result === 'ok')).toHaveLength(1);
    expect(results.filter((result) => result === 'not_host')).toHaveLength(1);
  });
});
