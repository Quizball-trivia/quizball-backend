import { createHash, randomInt } from 'node:crypto';
import { z } from 'zod';
import type { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { ROOM_LOCALES, type RoomLocale } from '../room/room.types.js';
import { codenamesWordItemSchema, MAX_CLUE_CHARS, MAX_WORD_CHARS, WORDS_BOARD, type CodenamesWordItem } from '../room/games/codenames/codenames.rules.js';
import { dealDaily, PRACTICE_CLUES } from './codenames.words.js';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/);
const text = z.string().trim().min(1);

/** One language's board of a day: 25 words with their key and both meanings, and the bot's four clues. Server-only. */
export const wordBoardSchema = z.object({
  cards: z.array(z.object({ id, word: text.max(MAX_WORD_CHARS), kind: z.enum(['mine', 'theirs', 'neutral', 'owngoal']), football: text.max(200), other: text.max(200) }).strict()).length(WORDS_BOARD.size),
  clues: z.array(z.object({
    word: text.max(MAX_CLUE_CHARS), count: z.number().int().min(2).max(3), cards: z.array(z.object({ id, why: text.max(410) }).strict()).min(2).max(3),
  }).strict()).length(PRACTICE_CLUES),
}).strict().superRefine((b, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  const count = (kind: string) => b.cards.filter((c) => c.kind === kind).length;
  if (count('mine') !== WORDS_BOARD.starting || count('theirs') !== WORDS_BOARD.other || count('neutral') !== WORDS_BOARD.neutral || count('owngoal') !== 1) issue('key must be 9/8/7/1');
  if (new Set(b.cards.map((c) => c.id)).size !== WORDS_BOARD.size) issue('duplicate card');
  const mine = new Set(b.cards.filter((c) => c.kind === 'mine').map((c) => c.id));
  const meant = b.clues.flatMap((c) => c.cards.map((x) => x.id));
  if (b.clues.some((c) => c.cards.length !== c.count)) issue('a clue count must match its cards');
  if (new Set(meant).size !== meant.length || meant.length !== mine.size || meant.some((m) => !mine.has(m))) issue('the clues must cover your cards once each');
});
export type WordBoard = z.infer<typeof wordBoardSchema>;

/** A day's boards by language. English is always there: a language without a word list yet plays it. */
export const wordBoardsSchema = z.object(Object.fromEntries(ROOM_LOCALES.map((l) => [l, l === 'en' ? wordBoardSchema : wordBoardSchema.optional()])) as unknown as { en: typeof wordBoardSchema } & Record<Exclude<RoomLocale, 'en'>, z.ZodOptional<typeof wordBoardSchema>>).strict();
export type WordBoards = z.infer<typeof wordBoardsSchema>;

export const boardFor = (boards: WordBoards, lang: RoomLocale | undefined): WordBoard => (lang && boards[lang]) || boards.en;

/** Positive and below 2^32; keys in a fixed order, so what the database gives back makes the same number. */
export function boardsVersion(boards: WordBoards): number {
  const parts = ROOM_LOCALES.flatMap((l) => {
    const b = boards[l];
    return b ? [[l, b.cards.map((c) => [c.id, c.word, c.kind, c.football, c.other]), b.clues.map((c) => [c.word, c.count, c.cards.map((x) => [x.id, x.why])])]] : [];
  });
  return (createHash('sha256').update(JSON.stringify(parts)).digest().readUInt32BE(0) % 0xfffffffe) + 1;
}

export type Decks = ReadonlyMap<RoomLocale, CodenamesWordItem[]>;

/** Every language's enabled words, read fresh (the stored days freeze what they use). */
export async function loadDecks(db: typeof sql): Promise<Decks> {
  const rows = await db<Array<{ payload: unknown }>>`
    SELECT payload FROM room_pool WHERE game = 'codenames' AND enabled AND EXISTS (SELECT 1 FROM unnest(tags) t WHERE t LIKE 'word-%') ORDER BY item_id
  `;
  const decks = new Map<RoomLocale, CodenamesWordItem[]>();
  for (const row of rows) {
    const word = codenamesWordItemSchema.safeParse(row.payload);
    if (word.success) decks.set(word.data.lang, [...(decks.get(word.data.lang) ?? []), word.data]);
  }
  return decks;
}

const random = () => randomInt(0, 0x100000000) / 0x100000000;

/** A new board for each language of the decks that deals one. */
async function dealEach(decks: Decks, recent: readonly WordBoards[], rng: () => number): Promise<Partial<Record<RoomLocale, WordBoard>>> {
  const boards: Partial<Record<RoomLocale, WordBoard>> = {};
  for (const lang of ROOM_LOCALES) {
    const deck = decks.get(lang);
    if (!deck) continue;
    const board = dealDaily(deck, rng, recent.flatMap((r) => r[lang] ?? []));
    if (board) boards[lang] = board as WordBoard;
    else logger.error({ lang }, 'Codenames word list deals no daily board; this language plays the English one');
    // Between languages the server answers whoever is waiting.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return boards;
}

/** One day's boards in every language that has a word list; null when the English list deals none. */
export async function dealBoards(decks: Decks, recent: readonly WordBoards[], rng: () => number = random): Promise<WordBoards | null> {
  const boards = await dealEach(decks, recent, rng);
  return boards.en ? wordBoardsSchema.parse(boards) : null;
}

/** The same boards plus one for each language that has a word list now and had none then (the same object when none). */
export async function addLanguages(boards: WordBoards, decks: Decks, recent: readonly WordBoards[]): Promise<WordBoards> {
  const missing = new Map([...decks].filter(([lang]) => !boards[lang]));
  if (missing.size === 0) return boards;
  const added = await dealEach(missing, recent, random);
  if (Object.keys(added).length === 0) return boards;
  const all = { ...boards, ...added };
  wordBoardsSchema.parse(all);
  return all;
}
