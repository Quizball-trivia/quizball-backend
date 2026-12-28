import { BadRequestError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import type { TransactionSql } from '../../db/index.js';
import { brokenNote, everyBrokenWord } from '../questions/broken-words.js';

export interface ClueRow { id: string; locale: string; status?: string; clues: Array<string | null>; en: Array<string | null> | null }

/**
 * Pure: what is wrong with the words of these cards, by the card's id. The English card shows which foreign words belong in a
 * clue. `before`: the same cards before an edit; a broken word that stood in a card already is not said again, but it may not
 * stand there more often than before.
 */
export function brokenClues(cards: readonly ClueRow[], before: readonly ClueRow[] = []): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const wordsIn = (card: ClueRow | undefined) => card?.clues.map((clue, i) => everyBrokenWord(clue ?? '', card.locale, card.en?.[i] ?? '')) ?? [];
  const often = (words: readonly string[] | undefined, word: string) => (words ?? []).filter((w) => w === word).length;
  for (const card of cards) {
    const now = wordsIn(card);
    const was = wordsIn(before.find((b) => b.id === card.id));
    const said = now.flatMap((all, i) => {
      const words = all.filter((word) => often(all, word) > often(was[i], word) && often(now.flat(), word) > often(was.flat(), word));
      return words.length ? [`clue ${i + 1} (${card.locale}): ${brokenNote(words)}`] : [];
    });
    if (said.length) out.set(card.id, said);
  }
  return out;
}

const CARD = `c.id::text AS id, c.locale, c.status, ARRAY[c.clue_1, c.clue_2, c.clue_3] AS clues,
            (SELECT ARRAY[e.clue_1, e.clue_2, e.clue_3] FROM player_clue_cards e
              WHERE e.locale = 'en' AND e.football_player_id = c.football_player_id
              ORDER BY (e.card_family_id IS NOT DISTINCT FROM c.card_family_id) DESC, (e.prompt_version = c.prompt_version) DESC, e.updated_at DESC, e.id LIMIT 1) AS en`;
/**
 * The cards themselves and the Georgian ones that go with an English one of them, locked until the caller's transaction ends.
 * Whatever their status and always in the same order: an edit and an approval at the same moment then wait for each other
 * instead of blocking each other.
 */
const locked = (tx: TransactionSql, ids: readonly string[]) => tx.unsafe<ClueRow[]>(`SELECT ${CARD} FROM player_clue_cards c
  WHERE c.id = ANY($1::uuid[])
     OR (c.locale = 'ka' AND c.football_player_id IN (SELECT o.football_player_id FROM player_clue_cards o WHERE o.id = ANY($1::uuid[]) AND o.locale = 'en'))
  ORDER BY c.id FOR UPDATE OF c`, [[...ids]]);

/**
 * Before cards go live. `broken`: those that hold a broken word; they stay where they are, for a person. `clean`: the ids of
 * the others that were read here. Only these may go live along with an English card: a Georgian one written a moment later was
 * not read, and one a person rejected goes live only when it is asked for itself. What is in the game already is in neither.
 */
export async function wordsBeforeLive(tx: TransactionSql, ids: readonly string[]): Promise<{ broken: Map<string, string[]>; clean: string[] }> {
  const waiting = (await locked(tx, ids)).filter((card) => card.status !== 'published');
  const broken = brokenClues(waiting);
  const asked = new Set(ids.map((id) => id.toLowerCase()));
  if (broken.size > 0) logger.warn({ cards: Object.fromEntries(broken) }, 'Clue cards with a broken word stay out of the game');
  return { broken, clean: waiting.filter((card) => !broken.has(card.id) && (card.status !== 'rejected' || asked.has(card.id))).map((card) => card.id) };
}

/** One card: refused with its reason when it is the broken one itself. The ids of the cards that may go live with it. */
export async function cleanWith(tx: TransactionSql, id: string): Promise<string[]> {
  const { broken, clean } = await wordsBeforeLive(tx, [id]);
  // The database writes an id in small letters, a caller may not.
  const why = broken.get(id.toLowerCase());
  if (why) throw new BadRequestError(`This card cannot go live yet. ${why.join('; ')}`);
  return clean;
}

/** An edit of a card players see: it may not bring a broken word in. One that was there before stops nobody from mending another clue. */
export async function editKeepsWords<T>(tx: TransactionSql, id: string, edit: () => Promise<T>): Promise<T> {
  const live = async () => (await locked(tx, [id])).filter((card) => card.status === 'published');
  const before = await live();
  const done = await edit();
  const brought = [...brokenClues(await live(), before).values()].flat();
  if (brought.length > 0) throw new BadRequestError(`This card is in the game. ${brought.join('; ')}`);
  return done;
}
