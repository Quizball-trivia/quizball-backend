import { BadRequestError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import type { TransactionSql } from '../../db/index.js';
import { brokenNote, brokenWords } from '../questions/broken-words.js';

export interface ClueRow { id: string; locale: string; clues: Array<string | null>; en: Array<string | null> | null }

/**
 * Pure: what is wrong with the words of these cards, by the card's id. The English card shows which foreign words belong in a
 * clue. `before`: the same cards before an edit; a word that was broken in a card already is not said again.
 */
export function brokenClues(cards: readonly ClueRow[], before: readonly ClueRow[] = []): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const wordsIn = (card: ClueRow, i: number) => brokenWords(card.clues[i] ?? '', card.locale, card.en?.[i] ?? '');
  for (const card of cards) {
    const was = before.find((b) => b.id === card.id);
    const old = new Set(was?.clues.flatMap((_, i) => wordsIn(was, i)));
    const said = card.clues.flatMap((_, i) => {
      const words = wordsIn(card, i).filter((word) => !old.has(word));
      return words.length ? [`clue ${i + 1} (${card.locale}): ${brokenNote(words)}`] : [];
    });
    if (said.length) out.set(card.id, said);
  }
  return out;
}

const CARD = `c.id::text AS id, c.locale, ARRAY[c.clue_1, c.clue_2, c.clue_3] AS clues,
            (SELECT ARRAY[e.clue_1, e.clue_2, e.clue_3] FROM player_clue_cards e
              WHERE e.locale = 'en' AND e.football_player_id = c.football_player_id
              ORDER BY (e.card_family_id IS NOT DISTINCT FROM c.card_family_id) DESC, (e.prompt_version = c.prompt_version) DESC, e.updated_at DESC, e.id LIMIT 1) AS en`;
/** The cards themselves, and the Georgian ones that go with an English one of them. */
const THESE = `(c.id = ANY($1::uuid[])
             OR (c.locale = 'ka' AND c.football_player_id IN (SELECT o.football_player_id FROM player_clue_cards o WHERE o.id = ANY($1::uuid[]) AND o.locale = 'en')))`;

/**
 * Before cards go live: those of `ids`, and the Georgian cards that go live with an English one of them, that hold a broken
 * word. They stay where they are, for a person. What is in the game already is not asked again. The rows stay locked until the
 * caller's transaction ends, so what goes live is what was read here.
 */
export async function brokenBeforeLive(tx: TransactionSql, ids: readonly string[]): Promise<Map<string, string[]>> {
  const broken = brokenClues(await tx.unsafe<ClueRow[]>(`SELECT ${CARD} FROM player_clue_cards c WHERE c.status <> 'published' AND ${THESE} ORDER BY c.id FOR UPDATE OF c`, [[...ids]]));
  if (broken.size > 0) logger.warn({ cards: Object.fromEntries(broken) }, 'Clue cards with a broken word stay out of the game');
  return broken;
}

/** One card: refused with its reason when it is the broken one itself. The ids of the others that stay behind. */
export async function heldBesides(tx: TransactionSql, id: string): Promise<string[]> {
  const broken = await brokenBeforeLive(tx, [id]);
  if (broken.has(id)) throw new BadRequestError(`This card cannot go live yet. ${broken.get(id)!.join('; ')}`);
  return [...broken.keys()];
}

/** An edit of a card players see: it may not bring a broken word in. One that was there before stops nobody from mending another clue. */
export async function editKeepsWords<T>(tx: TransactionSql, id: string, edit: () => Promise<T>): Promise<T> {
  const read = () => tx.unsafe<ClueRow[]>(`SELECT ${CARD} FROM player_clue_cards c WHERE c.status = 'published' AND ${THESE} ORDER BY c.id FOR UPDATE OF c`, [[id]]);
  const before = await read();
  const done = await edit();
  const brought = [...brokenClues(await read(), before).values()].flat();
  if (brought.length > 0) throw new BadRequestError(`This card is in the game. ${brought.join('; ')}`);
  return done;
}
