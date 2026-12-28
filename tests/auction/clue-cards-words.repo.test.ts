import '../setup.js';
import { beforeEach, expect, test, vi } from 'vitest';

// Invented clues only. The approvals of the clue card page over a fake transaction.
const h = vi.hoisted(() => ({ cards: [] as object[], updates: [] as Array<{ query: string; params: unknown[] }>, first: {} as object }));
vi.mock('../../src/db/index.js', () => {
  const unsafe = async (query: string, params: unknown[]) => {
    if (query.includes('FOR UPDATE OF c')) return h.cards;
    h.updates.push({ query, params });
    return Object.assign([h.first], { count: 1 });
  };
  return { sql: { begin: (run: (tx: unknown) => unknown) => run({ unsafe }) } };
});
const { playerClueCardsRepo: repo } = await import('../../src/modules/auction/player-clue-cards.repo.js');

const EN = 'abcdefab-1234-4123-8123-abcdefabcdef';
const KA = 'abcdefab-1234-4123-8123-abcdefabcde0';
const card = (id: string, locale: string, clue: string, status = 'needs_review') => ({ id, locale, status, clues: [clue, null, null], en: null });
beforeEach(() => { h.updates.length = 0; h.first = { id: EN, locale: 'en', football_player_id: 'p' }; });

test('a broken card is refused, in whatever letters its id is written', async () => {
  h.cards = [card(EN, 'ka', 'მან თაsი მოიგო.')];
  for (const id of [EN, EN.toUpperCase()]) await expect(repo.updatePlayerClueCardStatus(id, 'published', null, null)).rejects.toThrow('"თაsი"');
  expect(h.updates).toEqual([]);
});

test('with an English card only the Georgian ones go live that were read and are right', async () => {
  h.cards = [card(EN, 'en', 'He won the cup.'), card(KA, 'ka', 'მან თაsი მოიგო.')];
  await repo.updatePlayerClueCardStatus(EN, 'published', null, null);
  expect(h.updates[1]!.query).toContain('AND id = ANY($2::uuid[])');
  expect(h.updates[1]!.params).toEqual(['p', [EN]]);
});

test('a Georgian card a person rejected does not go live with its English one, only when it is asked for itself', async () => {
  h.cards = [card(EN, 'en', 'He won the cup.'), card(KA, 'ka', 'მან თასი მოიგო.', 'rejected')];
  await repo.updatePlayerClueCardStatus(EN, 'published', null, null);
  expect(h.updates[1]!.params).toEqual(['p', [EN]]);
  h.updates.length = 0;
  await repo.bulkUpdateStatus([EN, KA], 'published', null);
  expect(h.updates[1]!.params.at(-1)).toEqual([EN, KA]);
});

test('many at once: the broken ones are named and stay, the others go', async () => {
  h.cards = [card(EN, 'en', 'He won the cup.'), card(KA, 'ka', 'მან თაsი მოიგო.')];
  expect(await repo.bulkUpdateStatus([EN, KA], 'published', null)).toEqual({ updated: 1, refused: [{ id: KA, why: expect.stringContaining('"თაsი"') }] });
  expect(h.updates.map((u) => u.params.slice(-1))).toEqual([[[KA]], [[EN]]]);
  h.updates.length = 0;
  expect(await repo.bulkUpdateStatus([EN, KA], 'rejected', null)).toMatchObject({ refused: [] });
});
