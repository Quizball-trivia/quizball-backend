import '../setup.js';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '../../src/db/index.js';
import { lobbyChallengeInvitationsRepo as invites } from '../../src/modules/lobbies/lobby-challenge-invitations.repo.js';
import { registerFriendsHandlers } from '../../src/realtime/handlers/friends.handler.js';
import { countActivities, forgetIdle, IDLE_REPORT_FRESH_MS } from '../../src/realtime/friend-presence.js';
import type { FriendsCommand, FriendsResult } from '../../src/realtime/friend-chat.types.js';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

const hasDb = await sql`SELECT 1 FROM friendships LIMIT 1`.then(
  () => true,
  () => false,
);
const enabled = hasDb && spawnSync('redis-server', ['--version']).status === 0;
const dir = enabled ? mkdtempSync(join(tmpdir(), 'qb-chat-')) : '';
const path = join(dir, 'r.sock');
const redis = createClient({ socket: { path, reconnectStrategy: false } });
const messageSent = vi.hoisted(() => vi.fn());
vi.mock('../../src/core/analytics/game-events.js', async (load) => ({ ...(await load<object>()), trackFriendMessageSent: messageSent }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
describe.skipIf(!enabled)('local friends socket', () => {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()].sort();
  const server: QuizballServer = new Server();
  let processRedis: ReturnType<typeof spawn>;
  const clients: Socket[] = [];
  let lobby: string;
  let port = 0;
  beforeAll(async () => {
    processRedis = spawn('redis-server', ['--port', '0', '--unixsocket', path, '--save', '', '--appendonly', 'no']);
    await new Promise<void>((resolve, reject) => {
      processRedis.on('error', reject);
      processRedis.stdout?.on('data', (data) => {
        if (/ready to accept connections/i.test(String(data))) resolve();
      });
    });
    await redis.connect();
    await sql`INSERT INTO users (id) VALUES (${a}),(${b}),(${c})`;
    await sql`INSERT INTO friendships (user_low_id,user_high_id) VALUES (${a},${b})`;
    await redis.sAdd('presence:online_users', [a, b]);
    server.on('connection', (socket) => {
      const id = socket.handshake.auth.id;
      socket.data.user = { id, is_guest: !!socket.handshake.auth.guest } as typeof socket.data.user;
      socket.join('user:' + id);
      registerFriendsHandlers(server, socket);
    });
    const http = (await import('node:http')).createServer();
    server.attach(http);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    port = (http.address() as import('node:net').AddressInfo).port;
    for (const auth of [{ id: a }, { id: b }, { id: c }, { id: a, guest: true }]) {
      const client = connect('http://127.0.0.1:' + port, { auth, transports: ['websocket'] });
      clients.push(client);
      await new Promise<void>((resolve) => client.once('connect', resolve));
    }
  }, 15000);
  afterAll(async () => {
    clients.forEach((client) => client.close());
    await server.close();
    if (redis.isOpen) await redis.quit();
    processRedis?.kill();
    rmSync(dir, { recursive: true, force: true });
    if (lobby) {
      await sql`DELETE FROM lobby_members WHERE lobby_id=${lobby}`;
      await sql`DELETE FROM lobbies WHERE id=${lobby}`;
    }
    await sql`DELETE FROM friendships WHERE user_low_id=${a}`;
    await sql`DELETE FROM users WHERE id=ANY(${sql.array([a, b, c])}::uuid[])`;
  });
  function call(i: number, cmd: FriendsCommand): Promise<FriendsResult> {
    return clients[i].timeout(2500).emitWithAck('friends:command', cmd);
  }
  it('limits data to eligible friends and only discloses joinable public rooms', async () => {
    expect(await call(0, { op: 'list' })).toMatchObject({ friends: [{ friendId: b, status: 'online' }] });
    expect(await call(2, { op: 'history', friendId: a })).toMatchObject({ ok: false });
    expect(await call(3, { op: 'list' })).toMatchObject({ ok: false });
    expect(await call(0, { op: 'send', friendId: b, preset: 'arbitrary' as 'game' })).toMatchObject({ ok: false });
    expect(await call(0, { op: 'send', friendId: b, preset: 'game', from: b } as FriendsCommand)).toMatchObject({
      ok: false,
    });
    const [room] = await sql`INSERT INTO lobbies (host_user_id,mode,status,game_mode,invite_code,is_public)
    VALUES (${b},'friendly','waiting','football_grid',${b.slice(0, 6)},false) RETURNING id`;
    lobby = room.id;
    await sql`INSERT INTO lobby_members (lobby_id,user_id) VALUES (${lobby},${b})`;
    expect(JSON.stringify(await call(0, { op: 'list' }))).not.toContain('inviteCode');
    expect(await call(0, { op: 'list' })).toMatchObject({ friends: [{ status: 'online', canInvite: false }] });
    await sql`UPDATE lobbies SET is_public=true WHERE id=${lobby}`;
    expect(await call(0, { op: 'list' })).toMatchObject({
      friends: [{ status: 'hosting', inviteCode: b.slice(0, 6) }],
    });
    await sql`INSERT INTO lobby_members (lobby_id,user_id) VALUES (${lobby},${c})`;
    const input = { lobbyId: room.id, fromUserId: b, toUserId: a, expiresAt: new Date(Date.now() + 60000) };
    const original = await invites.create(input);
    await invites.expireStalePendingBetween(a, b);
    expect((await invites.findPendingBetween(a, b))?.id).toBe(original.id);
    await sql`UPDATE lobbies SET host_user_id=${c} WHERE id=${lobby}`;
    await invites.expireStalePendingBetween(a, b);
    expect(await invites.findPendingBetween(a, b)).toBeNull();
    await sql`UPDATE lobbies SET host_user_id=${b} WHERE id=${lobby}`;
    expect((await invites.create(input)).id).not.toBe(original.id);
    expect(JSON.stringify(await call(0, { op: 'list' }))).not.toContain('inviteCode');
  });
  it('loads a large mixed roster in one round trip', async () => {
    const ids = Array.from({ length: 200 }, () => randomUUID());
    try {
      await sql`INSERT INTO users (id) SELECT unnest(${sql.array(ids)}::uuid[])`;
      await sql`INSERT INTO friendships (user_low_id,user_high_id) SELECT least(${a}::uuid,id),greatest(${a}::uuid,id) FROM users WHERE id=ANY(${sql.array(ids)}::uuid[])`;
      await redis.sAdd('presence:online_users', ids.slice(0, 100));
      const times = [];
      for (let i = 0; i < 20; i++) {
        const t = performance.now();
        const result = await call(0, { op: 'list' });
        times.push(performance.now() - t);
        if (!('friends' in result)) throw Error(JSON.stringify(result));
        expect(result.friends).toHaveLength(201);
        expect(result.friends.filter((f) => f.status === 'offline')).toHaveLength(100);
      }
      console.log('201 friends local roundtrip p95 ms', times.sort((x, y) => x - y)[18]);
    } finally {
      await sql`DELETE FROM friendships WHERE user_low_id=ANY(${sql.array(ids)}::uuid[]) OR user_high_id=ANY(${sql.array(ids)}::uuid[])`;
      await sql`DELETE FROM users WHERE id=ANY(${sql.array(ids)}::uuid[])`;
    }
  });
  it('says what each friend is doing: queue, table, search, room, idle and last seen', async () => {
    const [ranked, table, searching, room, queued, stale, auction, idle, gone, dropped, out] = Array.from({ length: 11 }, () => randomUUID());
    const people = [ranked, table, searching, room, queued, stale, auction, idle, gone, dropped, out];
    const partyMatch = randomUUID();
    let outRoom = '';
    const [rankedMatch, tableMatch] = [randomUUID(), randomUUID()];
    let roomId = '';
    try {
      await sql`INSERT INTO users (id) SELECT unnest(${sql.array(people)}::uuid[])`;
      await sql`INSERT INTO friendships (user_low_id,user_high_id) SELECT least(${a}::uuid,id),greatest(${a}::uuid,id) FROM users WHERE id=ANY(${sql.array(people)}::uuid[])`;
      await redis.sAdd('presence:online_users', people.filter((id) => id !== gone));
      await sql`INSERT INTO room_matches (id,game,engine_version,status,origin,phase_deadline_at) VALUES
        (${rankedMatch},'tenable',1,'ready','queue',now()+interval '1 minute'),(${tableMatch},'darts501',1,'ready','queue',now()+interval '1 minute')`;
      await sql`INSERT INTO room_online_tables (match_id,game,seats) VALUES (${tableMatch},'darts501','[]'::jsonb)`;
      await sql`INSERT INTO room_seats (match_id,user_id,slot) VALUES (${rankedMatch},${ranked},0),(${tableMatch},${table},0)`;
      await sql`INSERT INTO room_searches (id,user_id,game,engine_version,options_key,queue,human_only_until,bot_join_at,expires_at)
        VALUES (${randomUUID()},${searching},'football_treble',1,'',
          'table',now(),now(),now()+interval '1 minute')`;
      const [lobbyRow] = await sql`INSERT INTO lobbies (host_user_id,mode,status,game_mode,invite_code,is_public)
        VALUES (${a},'friendly','waiting','friendly_possession',${room.slice(0, 6)},false) RETURNING id`;
      roomId = lobbyRow.id;
      await sql`INSERT INTO lobby_members (lobby_id,user_id) VALUES (${roomId},${a}),(${roomId},${room})`;
      await sql`INSERT INTO matches (id,mode,status,game_variant,state_payload) VALUES
        (${partyMatch},'friendly','active','friendly_party_quiz',${sql.json({ variant: 'friendly_party_quiz', droppedUserIds: [dropped] })})`;
      await sql`INSERT INTO match_players (match_id,user_id,seat) VALUES (${partyMatch},${dropped},1)`;
      const [running] = await sql`INSERT INTO lobbies (host_user_id,mode,status,game_mode,room_game,invite_code,is_public)
        VALUES (${a},'friendly','active','room_game','tenable',${out.slice(0, 6)},false) RETURNING id`;
      outRoom = running.id;
      await sql`INSERT INTO lobby_members (lobby_id,user_id) VALUES (${outRoom},${out})`;
      await redis.hSet('ranked:mm:user', { [queued]: 'search-live', [stale]: 'search-gone' });
      await redis.hSet('ranked:mm:search:search-live', { status: 'queued' });
      await redis.hSet('ranked:mm:search:search-gone', { status: 'cancelled' });
      await redis.set(`auction2:user:${auction}:match`, 'auction-match');
      await redis.sAdd('auction2:matches:active', 'auction-match');
      await redis.set('presence:seen:' + gone, String(Date.now() - 3_600_000));
      const idleTab = connect('http://127.0.0.1:' + port, { auth: { id: idle }, transports: ['websocket'] });
      await new Promise<void>((resolve) => idleTab.once('connect', resolve));
      try {
        idleTab.emit('presence:idle', { idle: true });
        await vi.waitFor(async () => expect(await redis.get(`presence:idleflag:{${idle}}`)).toBe('1'));
        const result = await call(0, { op: 'list' });
        if (!('friends' in result)) throw Error(JSON.stringify(result));
        const of = (id: string) => result.friends.find((friend) => friend.friendId === id);
        expect(of(ranked)).toMatchObject({ status: 'playing', stage: 'playing', mode: 'ranked', game: 'tenable' });
        expect(of(table)).toMatchObject({ status: 'playing', stage: 'playing', mode: 'online', game: 'darts501' });
        expect(of(searching)).toMatchObject({ status: 'online', canInvite: false, stage: 'searching', mode: 'online' });
        expect(of(room)).toMatchObject({
          status: 'online', canInvite: false, stage: 'lobby', mode: 'friends', game: 'friendly_possession', seats: { taken: 2, total: 6 },
        });
        expect(of(queued)).toMatchObject({ stage: 'searching', mode: 'ranked', game: 'ranked_sim' });
        expect(of(stale)).toEqual({ friendId: stale, status: 'online' });
        expect(of(auction)).toMatchObject({ status: 'playing', mode: 'online', game: 'auction' });
        expect(of(idle)).toEqual({ friendId: idle, status: 'online', idle: true });
        expect(of(gone)).toMatchObject({ status: 'offline', lastSeenAt: expect.any(Number) });
        expect(of(dropped)).toEqual({ friendId: dropped, status: 'online' });
        expect(of(out)).toMatchObject({ status: 'online', canInvite: false, stage: 'lobby', game: 'tenable' });
        // HQ's "online now" counts the same states over everybody at once.
        expect(await countActivities(people.filter((id) => id !== gone))).toEqual({
          playing: 3, searching: 2, waiting: 2, games: { tenable: 1, darts501: 1, auction: 1 },
        });
        const idleOf = async () => {
          const next = await call(0, { op: 'list' });
          return 'friends' in next ? next.friends.find((friend) => friend.friendId === idle) : undefined;
        };
        const flag = () => redis.get(`presence:idleflag:{${idle}}`);
        // A change inside a tab's one-second write window is still written, just at the end of it.
        idleTab.emit('presence:idle', { idle: false });
        await vi.waitFor(async () => expect(await flag()).toBeNull(), { timeout: 2000 });
        expect(await idleOf()).toEqual({ friendId: idle, status: 'online' });
        const otherTab = connect('http://127.0.0.1:' + port, { auth: { id: idle }, transports: ['websocket'] });
        await new Promise<void>((resolve) => otherTab.once('connect', resolve));
        idleTab.emit('presence:idle', { idle: true });
        otherTab.emit('presence:idle', { idle: false });
        await vi.waitFor(async () => expect(await redis.hLen(`presence:idle:{${idle}}`)).toBe(2));
        expect(await idleOf()).toEqual({ friendId: idle, status: 'online' });
        otherTab.close();
        await vi.waitFor(async () => expect(await flag()).toBe('1'), { timeout: 2000 });
        expect(await idleOf()).toEqual({ friendId: idle, status: 'online', idle: true });
      } finally {
        idleTab.close();
      }
      await vi.waitFor(async () => expect(await redis.exists([`presence:idle:{${idle}}`, `presence:idleflag:{${idle}}`])).toBe(0));
      // A tab closing never restarts the window: the flag ends when the newest remaining report goes stale.
      await redis.hSet(`presence:idle:{${idle}}`, 'quiet-tab', '1:' + (Date.now() - IDLE_REPORT_FRESH_MS + 60_000));
      await forgetIdle(idle, 'closed-tab');
      expect(await redis.get(`presence:idleflag:{${idle}}`)).toBe('1');
      expect(await redis.pTTL(`presence:idleflag:{${idle}}`)).toBeLessThanOrEqual(60_000);
      await redis.del([`presence:idle:{${idle}}`, `presence:idleflag:{${idle}}`]);
    } finally {
      for (const id of [roomId, outRoom].filter(Boolean)) {
        await sql`DELETE FROM lobby_members WHERE lobby_id=${id}`;
        await sql`DELETE FROM lobbies WHERE id=${id}`;
      }
      await sql`DELETE FROM matches WHERE id=${partyMatch}`;
      await sql`DELETE FROM room_searches WHERE user_id=ANY(${sql.array(people)}::uuid[])`;
      await sql`DELETE FROM room_matches WHERE id=ANY(${sql.array([rankedMatch, tableMatch])}::uuid[])`;
      await sql`DELETE FROM friendships WHERE user_low_id=ANY(${sql.array(people)}::uuid[]) OR user_high_id=ANY(${sql.array(people)}::uuid[])`;
      await sql`DELETE FROM users WHERE id=ANY(${sql.array(people)}::uuid[])`;
    }
  });
  it('delivers live replies, bounds history and preserves a racing unread reply', async () => {
    const pushed = new Promise((resolve) => clients[1].once('friends:changed', resolve));
    expect(await call(0, { op: 'send', friendId: b, preset: 'game' })).toMatchObject({ ok: true });
    expect(await pushed).toEqual({ friendId: a });
    expect(messageSent.mock.calls).toEqual([[a, 'game']]);
    const first = await call(1, { op: 'history', friendId: a });
    if (!('messages' in first)) throw Error(JSON.stringify(first));
    expect(first.messages[0]).toMatchObject({ from: a, preset: 'game' });
    await call(0, { op: 'send', friendId: b, preset: '⚽' });
    await call(1, { op: 'read', friendId: a, through: first.messages[0].id });
    expect(await call(1, { op: 'list' })).toMatchObject({ friends: [{ unread: { count: 1, last: '⚽' } }] });
    // Only accepted sends are counted: not reads, and not the refused sends of the first test.
    expect(messageSent).toHaveBeenCalledTimes(2);
    const times = [];
    for (let i = 0; i < 40; i++) {
      const t = performance.now();
      expect(await call(i % 2, { op: 'send', friendId: i % 2 ? a : b, preset: '👋' })).toMatchObject({ ok: true });
      times.push(performance.now() - t);
    }
    console.log('local preset roundtrip p95 ms', times.sort((x, y) => x - y)[37]);
    const history = await call(0, { op: 'history', friendId: b });
    expect('messages' in history && history.messages).toHaveLength(40);
    expect(await call(0, { op: 'list' })).toMatchObject({ friends: [{ unread: { count: 20, last: '👋' } }] });
    await sql`UPDATE users SET is_banned=true WHERE id=${b}`;
    expect(await call(1, { op: 'history', friendId: a })).toMatchObject({ ok: false });
    await sql`UPDATE users SET is_banned=false WHERE id=${b}`;
    await sql`DELETE FROM friendships WHERE user_low_id=${a}`;
    expect(await call(0, { op: 'history', friendId: b })).toMatchObject({ ok: false });
    await sql`INSERT INTO friendships (user_low_id,user_high_id) VALUES (${a},${b})`;
    expect(await call(0, { op: 'history', friendId: b })).toEqual({ ok: true, messages: [] });
  });

  it('records last seen on the final disconnect even while another disconnect holds the presence lock', async () => {
    const user = randomUUID();
    const { acquireLock } = await import('../../src/realtime/locks.js');
    const { trackUserOffline } = await import('../../src/realtime/socket-server.js');
    await redis.sAdd('presence:online_users', user);
    expect((await acquireLock('presence:user:' + user, 2000)).acquired).toBe(true);
    const io = { in: () => ({ fetchSockets: async () => [] }) } as unknown as Parameters<typeof trackUserOffline>[0];
    try {
      await trackUserOffline(io, user, true);
      expect(await redis.sIsMember('presence:online_users', user)).toBe(false);
      expect(Number(await redis.get('presence:seen:' + user))).toBeGreaterThan(Date.now() - 10_000);
    } finally {
      await redis.del(['presence:seen:' + user, 'presence:user:' + user]);
    }
  }, 10_000);
});
