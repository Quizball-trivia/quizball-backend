import { beforeEach, describe, expect, it, vi } from 'vitest';

const club = (key: string) => ({ key, kind: 'club', en: `Club ${key}` });
const man = (id: string, tm: number, name: string, clubs: string[]) => ({ id, tm_id: tm, name: { en: name }, aliases: [name], normalized_aliases: [name.toLowerCase()], clubs: clubs.map(club), managers: [], image_url: null });
const rows = vi.hoisted(() => ({ players: [] as unknown[] }));
const record = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/daily-challenges/daily-challenges.repo.js', () => ({ dailyChallengesRepo: { listAllPassChainPlayers: async () => rows.players } }));
vi.mock('../../src/modules/content-gaps/content-gaps.recorder.js', async (original) => ({ ...(await original<object>()), contentGaps: { record } }));
const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

// Invented footballers and clubs.
rows.players = [man('a', 1, 'Aro Bent', ['x']), man('b', 2, 'Cid Dorn', ['y']), man('c', 3, 'Eli Farr', ['x', 'y']), man('d', 4, 'Gus Holt', ['z'])];
const judge = (text: string) => dailyChallengesService.judgePassChainLink({ puzzleId: 'p1', fromPlayerId: 'a', targetPlayerId: 'b', text });

describe('what Pass Chain writes down for the people who repair its data', () => {
  beforeEach(() => record.mockClear());

  it('notes a footballer who is known but shares nothing, with who he is', async () => {
    expect((await judge('Gus Holt')).status).toBe('noLink');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ game: 'pass_chain', verdict: 'miss', text: 'Gus Holt', resolvedId: 'd' }));
  });

  it('notes a right answer as accepted, and nothing when the chain names its own end again', async () => {
    expect((await judge('Eli Farr')).status).toBe('linked');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'accepted' }));
    record.mockClear();
    expect((await judge('Aro Bent')).status).toBe('noLink');
    expect(record).not.toHaveBeenCalled();
  });
});
