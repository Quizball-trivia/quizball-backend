import '../setup.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

const h = vi.hoisted(() => ({ redis: { isReady: true, sAdd: vi.fn(), sMembers: vi.fn() }, acquired: true }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => h.redis }));
vi.mock('../../src/realtime/locks.js', () => ({ acquireLock: async () => ({ acquired: h.acquired }) }));
const { sweepOnlineUsers } = await import('../../src/realtime/online-users-sweep.js');

const socket = (id: string, over: object = {}) => [id, { connected: true, data: { user: { id }, ...over } }] as const;
const server = (allRooms: () => Promise<Set<string>>, sockets = [socket('here'), socket('partner', { partner: {} })]) =>
  ({ sockets: { sockets: new Map(sockets) }, of: () => ({ adapter: { allRooms } }) }) as unknown as QuizballServer;

describe('online users sweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.acquired = true;
    h.redis.sMembers.mockResolvedValue(['here', 'elsewhere', 'left-behind']);
  });

  it('puts its own players back and takes out only those with no socket on any server', async () => {
    const offline = vi.fn(async () => undefined);
    await sweepOnlineUsers(server(async () => new Set(['user:here', 'user:elsewhere'])), offline);
    expect(h.redis.sAdd).toHaveBeenCalledWith('presence:online_users', ['here']);
    expect(offline.mock.calls.map(([id]) => id)).toEqual(['left-behind']);
  });

  it('takes nobody out when a server does not answer', async () => {
    const offline = vi.fn(async () => undefined);
    await expect(sweepOnlineUsers(server(async () => { throw new Error('timeout'); }), offline)).rejects.toThrow('timeout');
    expect(offline).not.toHaveBeenCalled();
  });

  it('leaves the sweep to the server that holds the lock, but still lists its own players', async () => {
    h.acquired = false;
    const offline = vi.fn(async () => undefined);
    await sweepOnlineUsers(server(async () => new Set()), offline);
    expect(h.redis.sAdd).toHaveBeenCalled();
    expect(offline).not.toHaveBeenCalled();
  });
});
