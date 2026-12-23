import { beforeEach, expect, it, vi } from 'vitest';
import '../setup.js';

const kept = new Map<string, number>();
let now = 0;
vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => ({
    isOpen: true,
    set: async (key: string, _value: string, { EX }: { EX: number }) => { kept.set(key, now + EX * 1000); },
    get: async (key: string) => ((kept.get(key) ?? 0) > now ? '1' : null),
  }),
}));

const { rememberCancelledSearch, resumesCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');

beforeEach(() => { kept.clear(); now = 0; });

it('a tab that slept through the evening does not bring a cancelled search back', async () => {
  await rememberCancelledSearch('s1');
  now = 10 * 60 * 60_000;
  expect(await resumesCancelledSearch({ resume: true, searchId: 's1' })).toBe(true);
  expect(await resumesCancelledSearch({ resume: true, searchId: 's2' })).toBe(false);
  expect(await resumesCancelledSearch({ searchId: 's1' })).toBe(false);
});
