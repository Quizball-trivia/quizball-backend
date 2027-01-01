import '../setup.js';
import { expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ isReady: true }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => redis }));
vi.mock('../../src/db/index.js', () => ({
  sql: vi.fn(),
  // Redis drops while the database is being read.
  withStatementTimeout: async () => {
    redis.isReady = false;
    return [];
  },
}));
const { countActivities } = await import('../../src/realtime/friend-presence.js');

it('gives no count when Redis drops during the database read, never "nobody is playing"', async () => {
  await expect(countActivities(['a'])).rejects.toThrow('Redis is not ready');
});
