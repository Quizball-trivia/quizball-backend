import { beforeEach, describe, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({
  countCardsMissingKaSibling: vi.fn(),
  listCardsMissingKaSibling: vi.fn(),
  upsertKaSibling: vi.fn(),
}));
const provider = vi.hoisted(() => ({ isConfigured: () => true, translateClues: vi.fn() }));

vi.mock('../../src/modules/auction/player-clue-cards.repo.js', () => ({ playerClueCardsRepo: repo }));
vi.mock('../../src/modules/questions/translation.provider.js', () => ({ getTranslationProvider: () => provider }));
vi.mock('../../src/modules/activity/activity.repo.js', () => ({ activityRepo: { insertAuditLog: vi.fn() } }));

import { playerClueCardsService } from '../../src/modules/auction/player-clue-cards.service.js';

const card = (id: string) => ({
  id, footballPlayerId: `player-${id}`, clue1: 'one', clue2: 'two', clue3: 'three', difficulty: 'easy', promptVersion: 'v1',
});

describe('translating the clue cards that have no Georgian', () => {
  let open: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    open = Array.from({ length: 30 }, (_, i) => `card-${i}`);
    repo.countCardsMissingKaSibling.mockImplementation(async () => open.length);
    repo.listCardsMissingKaSibling.mockImplementation(async (limit: number, asked: string[] = []) =>
      open.filter((id) => !asked.includes(id)).slice(0, limit).map(card)
    );
    repo.upsertKaSibling.mockImplementation(async ({ footballPlayerId }: { footballPlayerId: string }) => {
      open = open.filter((id) => `player-${id}` !== footballPlayerId);
    });
  });

  it('asks once for a card that gets no full answer, and still does the others', async () => {
    provider.translateClues.mockImplementation(async (cards: Array<{ id: string }>) => {
      if (provider.translateClues.mock.calls.length > 5) throw new Error('asked again and again');
      return cards
        .filter((c) => c.id !== 'card-3')
        .map((c) => ({ id: c.id, clue_1: 'ერთი', clue_2: c.id === 'card-7' ? '' : 'ორი', clue_3: 'სამი' }));
    });

    const result = await playerClueCardsService.translateMissingKaSiblings('admin');

    const sent = provider.translateClues.mock.calls.flatMap(([cards]) => (cards as Array<{ id: string }>).map((c) => c.id));
    expect(sent).toHaveLength(30);
    expect(new Set(sent).size).toBe(30);
    expect(result).toEqual({ status: 'started', total: 30, translated: 28, failed: 2 });
    expect(open).toEqual(['card-3', 'card-7']);
  });
});
