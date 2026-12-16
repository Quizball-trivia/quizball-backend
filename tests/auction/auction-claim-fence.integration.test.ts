import '../setup.js';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { auctionStateStore } from '../../src/modules/auction/auction-state.store.js';
import { auction2StateStore } from '../../src/modules/auction/v2/auction2-state.store.js';

const enabled = spawnSync('redis-server', ['--version']).status === 0;
const dir = enabled ? mkdtempSync(join(tmpdir(), 'qb-auction-')) : '';
const path = join(dir, 'r.sock');
const redis = createClient({ socket: { path, reconnectStrategy: false } });
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));

describe.skipIf(!enabled)('Auction initial save and recovery ownership', () => {
  let server: ReturnType<typeof spawn>;
  beforeAll(async () => {
    server = spawn('redis-server', ['--port', '0', '--unixsocket', path, '--save', '', '--appendonly', 'no']);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.stdout?.on('data', (chunk) => {
        if (/ready to accept connections/i.test(String(chunk))) resolve();
      });
    });
    await redis.connect();
  });
  afterAll(async () => {
    if (redis.isOpen) await redis.quit();
    if (server?.kill()) await once(server, 'exit');
    rmSync(dir, { recursive: true, force: true });
  });

  for (const [mode, store] of [['legacy', auctionStateStore], ['v2', auction2StateStore]] as const) {
    it(mode + ' prevents an expired or recovered worker from publishing, without losing a committed match', async () => {
      const matchId = 'claim-' + mode;
      const claimKey = 'auction:mm:claim:' + matchId;
      const save = () => store.save({ matchId, seats: [], phase: 'created' } as never, { claimKey });
      await redis.hSet(claimKey, { status: 'claimed', matchId, leaseUntil: String(Date.now() - 1) });
      await expect(save()).rejects.toThrow('no longer owns');
      await redis.hSet(claimKey, { leaseUntil: String(Date.now() + 60_000), recoveryToken: 'another-worker' });
      await expect(save()).rejects.toThrow('no longer owns');
      expect(await store.load(matchId)).toBeNull();

      await redis.hDel(claimKey, 'recoveryToken');
      const saved = await save();
      await redis.hSet(claimKey, 'recoveryToken', 'another-worker');
      await expect(save()).rejects.toThrow('no longer owns');
      expect(await store.load(matchId)).toEqual(saved);
    });
  }
});
