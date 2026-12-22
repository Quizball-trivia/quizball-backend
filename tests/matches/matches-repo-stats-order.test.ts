import { expect, it, vi } from 'vitest';
import '../setup.js';
import { matchesRepo } from '../../src/modules/matches/matches.repo.js';

it('mode stats are written in one order whatever the seats, so two matches ending together cannot deadlock', async () => {
  const written = async (userIds: string[]) => {
    const unsafe = vi.fn(async (_sql: string, _params: unknown[]) => []);
    await matchesRepo.recordUserModeStats({ unsafe } as never, userIds.map((userId) => ({ userId, mode: 'ranked', wins: 0, losses: 1, draws: 0, lastMatchAt: null })));
    return unsafe.mock.calls[0]![1].filter((_, index) => index % 6 === 0);
  };
  expect(await written(['c', 'a', 'b'])).toEqual(['a', 'b', 'c']);
  expect(await written(['b', 'c', 'a'])).toEqual(['a', 'b', 'c']);
});
