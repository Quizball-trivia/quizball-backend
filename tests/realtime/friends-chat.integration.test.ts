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
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
describe.skipIf(!enabled)('local friends socket', () => {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()].sort();
  const server: QuizballServer = new Server();
  let processRedis: ReturnType<typeof spawn>;
  const clients: Socket[] = [];
  let lobby: string;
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
    const port = (http.address() as import('node:net').AddressInfo).port;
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
  it('delivers live replies, bounds history and preserves a racing unread reply', async () => {
    const pushed = new Promise((resolve) => clients[1].once('friends:changed', resolve));
    expect(await call(0, { op: 'send', friendId: b, preset: 'game' })).toMatchObject({ ok: true });
    expect(await pushed).toEqual({ friendId: a });
    const first = await call(1, { op: 'history', friendId: a });
    if (!('messages' in first)) throw Error(JSON.stringify(first));
    expect(first.messages[0]).toMatchObject({ from: a, preset: 'game' });
    await call(0, { op: 'send', friendId: b, preset: '⚽' });
    await call(1, { op: 'read', friendId: a, through: first.messages[0].id });
    expect(await call(1, { op: 'list' })).toMatchObject({ friends: [{ unread: { count: 1, last: '⚽' } }] });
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
});
