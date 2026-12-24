import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lobbiesRepo } from '../../src/modules/lobbies/lobbies.repo.js';

/** The real SQL behind "make private" and "remove player", on a throwaway local Postgres only. */
const target = process.env.ROOM_PRIVACY_TEST_DATABASE_URL;
const suite = target ? describe : describe.skip;
suite('room privacy and removal SQL (isolated local Postgres)', () => {
  let db: ReturnType<typeof postgres>;
  let room: string, host: string, friend: string;
  beforeAll(async () => {
    const url = new URL(target!);
    if (url.hostname !== '127.0.0.1' || url.port !== '55519' || url.pathname !== '/rehearsal_room_privacy' || process.env.DATABASE_URL !== target) {
      throw new Error('Isolated room-privacy fixture required');
    }
    db = postgres(target!, { max: 1 });
    await db`CREATE TABLE lobbies (id uuid PRIMARY KEY, invite_code text UNIQUE, status text NOT NULL, is_public boolean NOT NULL, host_user_id uuid NOT NULL, updated_at timestamptz)`;
    await db`CREATE TABLE lobby_members (lobby_id uuid REFERENCES lobbies(id) ON DELETE CASCADE, user_id uuid, PRIMARY KEY (lobby_id, user_id))`;
  });
  beforeEach(async () => {
    await db`TRUNCATE lobby_members, lobbies`;
    [room, host, friend] = [randomUUID(), randomUUID(), randomUUID()];
    await db`INSERT INTO lobbies VALUES (${room}, 'LISTED', 'waiting', true, ${host}, now())`;
    await db`INSERT INTO lobby_members VALUES (${room}, ${host}), (${room}, ${friend})`;
  });
  afterAll(async () => { if (db) { await db`DROP TABLE lobby_members, lobbies`; await db.end(); } });
  const read = async () => (await db<Array<{ invite_code: string; is_public: boolean }>>`SELECT invite_code, is_public FROM lobbies WHERE id = ${room}`)[0];
  const members = async () => (await db<Array<{ user_id: string }>>`SELECT user_id FROM lobby_members WHERE lobby_id = ${room}`).map((row) => row.user_id);

  it('takes a new code only when a public room turns private', async () => {
    await lobbiesRepo.setVisibility(room, true, 'UNUSED');
    expect(await read()).toEqual({ invite_code: 'LISTED', is_public: true });
    await lobbiesRepo.setVisibility(room, false, 'SECRET');
    expect(await read()).toEqual({ invite_code: 'SECRET', is_public: false });
    await lobbiesRepo.setVisibility(room, false, 'UNUSED');
    expect(await read()).toEqual({ invite_code: 'SECRET', is_public: false });
    await lobbiesRepo.setVisibility(room, true, 'UNUSED');
    expect(await read()).toEqual({ invite_code: 'SECRET', is_public: true });
    expect(await members()).toHaveLength(2);
  });

  it('removes a member only for the current host of a waiting room', async () => {
    expect(await lobbiesRepo.removeMemberAsHost(room, friend, host)).toBe('not_host');
    expect(await lobbiesRepo.removeMemberAsHost(room, host, host)).toBe('not_host');
    expect(await lobbiesRepo.removeMemberAsHost(room, host, randomUUID())).toBe('not_member');
    await db`UPDATE lobbies SET status = 'active'`;
    expect(await lobbiesRepo.removeMemberAsHost(room, host, friend)).toBe('not_waiting');
    expect(await members()).toHaveLength(2);
    await db`UPDATE lobbies SET status = 'waiting'`;
    expect(await lobbiesRepo.removeMemberAsHost(room, host, friend)).toBe('removed');
    expect(await members()).toEqual([host]);
  });
});
