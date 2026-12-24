import type { DayBoard } from './codenames.types.js';

/** What a card is known for: the terms of its pool row, or a hand list's words for it. */
export type CardTags = ReadonlyMap<string, readonly string[]>;

const plain = (word: string) => word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Cards that fit a clue without being the player's: a rival, neutral or Own Goal card tagged with the clue's own word
 * punishes a right answer. Messages name cards and clue numbers, never a clue.
 */
export function clueConflicts(board: DayBoard, tags: CardTags): string[] {
  const clues = board.clues.map((clue) => new Set(Object.values(clue.word).filter(Boolean).map((word) => plain(word!))));
  return board.cards.filter((card) => card.kind !== 'mine').flatMap((card) => {
    const own = (tags.get(card.id) ?? []).map(plain);
    return clues.flatMap((words, i) => (own.some((tag) => words.has(tag)) ? [`${card.id} (${card.kind}) also fits clue ${i + 1}`] : []));
  });
}
