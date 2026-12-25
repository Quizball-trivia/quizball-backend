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

  it('setVisibility swaps the invite code only when it is given a new one', async () => {
    const { lobbyId } = await room();
    const state = async () => (await db.sql<Array<{ is_public: boolean; invite_code: string }>>`SELECT is_public, invite_code FROM lobbies WHERE id = ${lobbyId}`)[0];
    const { invite_code: first } = await state();
    await lobbiesRepo.setVisibility(lobbyId, true);
    expect(await state()).toEqual({ is_public: true, invite_code: first });
    const next = randomUUID().slice(0, 6).toUpperCase();
    await lobbiesRepo.setVisibility(lobbyId, false, next);
    expect(await state()).toEqual({ is_public: false, invite_code: next });
    expect(await lobbiesRepo.getByInviteCode(first)).toBeNull();
    expect((await lobbiesRepo.getByInviteCode(next))?.id).toBe(lobbyId);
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

  it("an options write from a host who no longer hosts, or over options that moved meanwhile, changes nothing", async () => {
    const { lobbyId, host, friend } = await room();
    await db.sql`UPDATE lobbies SET room_options = ${db.sql.json({ pack: 'georgians', budget: 500 })} WHERE id = ${lobbyId}`;
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend)).toBe('ok');
    expect(await lobbiesRepo.setFootballGridOptions(lobbyId, { pack: 'turks', budget: 500 }, 'auction', { hostId: host })).toBe(false);
    expect(await lobbiesRepo.setFootballGridOptions(lobbyId, { budget: 500 }, 'auction', { hostId: friend, previous: { pack: 'brazilians', budget: 500 } })).toBe(false);
    const [row] = await db.sql<Array<{ room_options: Record<string, unknown> }>>`SELECT room_options FROM lobbies WHERE id = ${lobbyId}`;
    expect(row.room_options).toEqual({ pack: 'georgians', budget: 500 });
    expect(await lobbiesRepo.setFootballGridOptions(lobbyId, { budget: 500 }, 'auction', { hostId: friend, previous: { budget: 500, pack: 'georgians' } })).toBe(true);
    const [after] = await db.sql<Array<{ room_options: Record<string, unknown> }>>`SELECT room_options FROM lobbies WHERE id = ${lobbyId}`;
    expect(after.room_options).toEqual({ budget: 500 });
  });

  it('a hand-over that drops the pack writes host, options and Ready together', async () => {
    const { lobbyId, host, friend } = await room();
    await db.sql`UPDATE lobbies SET room_options = ${db.sql.json({ pack: 'georgians', budget: 500 })} WHERE id = ${lobbyId}`;
    const outcome = await lobbiesRepo.transferHost(lobbyId, host, friend, (gameMode, options) => {
      expect(gameMode).toBe('auction');
      const { pack: _pack, ...rest } = options as Record<string, unknown>;
      return rest;
    });
    expect(outcome).toBe('ok');
    const [row] = await db.sql<Array<{ host_user_id: string; room_options: Record<string, unknown> }>>`SELECT host_user_id, room_options FROM lobbies WHERE id = ${lobbyId}`;
    expect(row).toEqual({ host_user_id: friend, room_options: { budget: 500 } });
    const ready = await db.sql<Array<{ is_ready: boolean }>>`SELECT is_ready FROM lobby_members WHERE lobby_id = ${lobbyId}`;
    expect(ready.some((r) => r.is_ready)).toBe(false);
    // Refused: nothing is written, the callback is never asked.
    const refused = vi.fn(() => ({}));
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend, refused)).toBe('not_host');
    expect(refused).not.toHaveBeenCalled();
  });

  it('the host leaves: the longest-seated member hosts; a seated host is left alone', async () => {
    const { lobbyId, host, friend } = await room();
    expect(await lobbiesRepo.electHostIfAbsent(lobbyId)).toBeNull();
    const third = await user();
    await db.sql`INSERT INTO lobby_members (lobby_id, user_id, joined_at) VALUES (${lobbyId}, ${third}, now() + interval '1 minute')`;
    await db.sql`DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${host}`;
    expect(await lobbiesRepo.electHostIfAbsent(lobbyId)).toBe(friend);
    expect(await hostOf(lobbyId)).toBe(friend);
  });

  it('handed the room while being removed: the room still gets a seated host (stale caller view)', async () => {
    const { lobbyId, host, friend } = await room();
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend)).toBe('ok');
    // A cleanup that read the room before the hand-over removes the new host.
    await db.sql`DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${friend}`;
    expect(await lobbiesRepo.electHostIfAbsent(lobbyId)).toBe(host);
    expect(await hostOf(lobbyId)).toBe(host);
    // Removed first, then handed over: refused.
    await db.sql`DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${host}`;
    const late = await room();
    await db.sql`DELETE FROM lobby_members WHERE lobby_id = ${late.lobbyId} AND user_id = ${late.friend}`;
    expect(await lobbiesRepo.transferHost(late.lobbyId, late.host, late.friend)).toBe('not_member');
  });

  it('a hand-over whose page stopped waiting is refused at the write, even after the reads passed', async () => {
    const { lobbyId, host, friend } = await room();
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend, undefined, Date.now() - 1)).toBe('expired');
    expect(await hostOf(lobbyId)).toBe(host);
    expect(await lobbiesRepo.transferHost(lobbyId, host, friend, undefined, Date.now() + 5_000)).toBe('ok');
  });

  it.each([30, -30])('a connected member hosts before a disconnected member (grace remaining %d seconds)', async (seconds) => {
    const { lobbyId, host, friend } = await room();
    const later = await user();
    await db.sql`INSERT INTO lobby_members (lobby_id, user_id, joined_at) VALUES (${lobbyId}, ${later}, now() + interval '1 minute')`;
    await db.sql`UPDATE lobby_members SET waiting_disconnect_token = ${randomUUID()}, waiting_disconnect_expires_at = now() + make_interval(secs => ${seconds}) WHERE lobby_id = ${lobbyId} AND user_id = ${friend}`;
    await db.sql`DELETE FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${host}`;
    expect(await lobbiesRepo.electHostIfAbsent(lobbyId)).toBe(later);
  });

  it('a start claims the room only as it read it: same host, options, people, all Ready', async () => {
    const { lobbyId, host, friend, other } = await room();
    await db.sql`UPDATE lobbies SET room_options = ${db.sql.json({ pack: 'georgians' })} WHERE id = ${lobbyId}`;
    const status = async () => (await db.sql<Array<{ status: string }>>`SELECT status FROM lobbies WHERE id = ${lobbyId}`)[0].status;
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], { pack: 'turks' })).toBe(false);
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, friend, [host, friend], { pack: 'georgians' })).toBe(false);
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend, other], { pack: 'georgians' })).toBe(false);
    await db.sql`UPDATE lobby_members SET is_ready = false WHERE lobby_id = ${lobbyId} AND user_id = ${friend}`;
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], { pack: 'georgians' })).toBe(false);
    expect(await status()).toBe('waiting');
    await db.sql`UPDATE lobby_members SET is_ready = true WHERE lobby_id = ${lobbyId} AND user_id = ${friend}`;
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], { pack: 'georgians' })).toBe(true);
    expect(await status()).toBe('active');
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], { pack: 'georgians' })).toBe(false);
  });

  it.each([true, false])('reads the broadcast timestamp with its host and roster (packs enabled: %s)', async (enabled) => {
    const { config } = await import('../../src/core/config.js');
    const previous = { AUCTION_V2_ENABLED: config.AUCTION_V2_ENABLED, AUCTION_PACKS_PAID: config.AUCTION_PACKS_PAID, REAL_MONEY_ENABLED: config.REAL_MONEY_ENABLED };
    Object.assign(config, { AUCTION_V2_ENABLED: true, AUCTION_PACKS_PAID: enabled, REAL_MONEY_ENABLED: true });
    try {
      const { lobbyId, host, friend } = await room();
      const before = await lobbiesRepo.getById(lobbyId, { snapshot: true });
      expect(before?.snapshotMembers).toHaveLength(2);
      expect(before?.snapshotPacks).toEqual(enabled ? [] : null);
      await lobbiesRepo.transferHost(lobbyId, host, friend);
      await lobbiesRepo.updateMemberReady(lobbyId, host, false);
      const after = await lobbiesRepo.getById(lobbyId, { snapshot: true });
      expect(after?.snapshotAtMs).toBeGreaterThan(before!.snapshotAtMs!);
      expect(after?.host_user_id).toBe(friend);
      expect(after?.snapshotMembers?.find((member) => member.user_id === host)?.is_ready).toBe(false);
    } finally {
      Object.assign(config, previous);
    }
  });

  it('an unlocked rematch join and Start cannot both commit', async () => {
    for (let i = 0; i < 8; i++) {
      const { lobbyId, host, friend, other } = await room();
      const [started, joined] = await Promise.all([
        lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], null),
        lobbiesRepo.addMember(lobbyId, other, false).then(() => true, (err) => {
          expect(err.message).toBe('Lobby is no longer waiting');
          return false;
        }),
      ]);
      expect(joined).toBe(!started);
      expect(await lobbiesRepo.countMembers(lobbyId)).toBe(started ? 2 : 3);
    }
  });

  it('an Auction start cannot claim a room that switched games with the same empty options', async () => {
    const { lobbyId, host, friend } = await room();
    await db.sql`UPDATE lobbies SET game_mode = 'friendly_possession' WHERE id = ${lobbyId}`;
    expect(await lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], null)).toBe(false);
  });

  it('an Un-ready racing the start claim: either it lands first and the start is refused, or after on a started room', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { lobbyId, host, friend } = await room();
      const [claimed] = await Promise.all([
        lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], null),
        lobbiesRepo.updateMemberReady(lobbyId, friend, false),
      ]);
      const [row] = await db.sql<Array<{ status: string }>>`SELECT status FROM lobbies WHERE id = ${lobbyId}`;
      expect(row.status).toBe(claimed ? 'active' : 'waiting');
    }
  });

  it('a cleanup without the room lock never removes a seat from a room that started', async () => {
    const { lobbyId, host, friend } = await room();
    await db.sql`UPDATE lobbies SET status = 'active' WHERE id = ${lobbyId}`;
    expect(await lobbiesRepo.removeMemberIfRoomStatus(lobbyId, friend, 'waiting')).toBe('kept');
    await db.sql`UPDATE lobbies SET status = 'waiting' WHERE id = ${lobbyId}`;
    expect(await lobbiesRepo.removeMemberIfRoomStatus(lobbyId, friend, 'waiting')).toBe('removed');
    expect(await lobbiesRepo.removeMemberIfRoomStatus(lobbyId, friend, 'waiting')).toBe('gone');
    expect(await hostOf(lobbyId)).toBe(host);
  });

  it('a cleanup racing the start claim: either the seat goes and the start is refused, or the room starts with it', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { lobbyId, host, friend } = await room();
      const [claimed, removal] = await Promise.all([
        lobbiesRepo.claimWaitingRoomForStart(lobbyId, host, [host, friend], null),
        lobbiesRepo.removeMemberIfRoomStatus(lobbyId, friend, 'waiting'),
      ]);
      expect(claimed ? removal : 'removed').toBe(claimed ? 'kept' : removal);
      const seated = await db.sql`SELECT 1 FROM lobby_members WHERE lobby_id = ${lobbyId} AND user_id = ${friend}`;
      expect(seated.length).toBe(claimed ? 1 : 0);
    }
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
