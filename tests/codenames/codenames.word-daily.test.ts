import { describe, expect, it } from 'vitest';
import '../setup.js';
import type { CodenamesWordItem } from '../../src/modules/room/games/codenames/codenames.rules.js';

const { dealDaily } = await import('../../src/modules/codenames/codenames.words.js');
const { addLanguages, boardFor, boardsVersion, dealBoards, wordBoardSchema, wordBoardsSchema } = await import('../../src/modules/codenames/codenames.word-days.js');
const { publicWordState } = await import('../../src/modules/codenames/codenames.word-daily.js');
const rules = await import('../../src/modules/codenames/codenames.rules.js');
const { codenamesCalendar, codenamesWordsCalendar, WORDS_START, addDays } = await import('../../src/modules/codenames/codenames.days.js');

/** A steady random source, so a failure can be read again. */
const seeded = (seed: number) => () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
// INVENTED words (public repo): 160 per language, each clue fitting four of them.
const deck = (lang: CodenamesWordItem['lang'], n = 160): CodenamesWordItem[] => Array.from({ length: n }, (_, i) => ({
  id: `${lang}-w${i}`, lang, word: `Zor${String.fromCharCode(97 + (i % 26))}${i}x`, football: `pitch ${i}`, other: `home ${i}`,
  clues: [`Quib${Math.floor(i / 4)}k`, `Vlem${i % 40}k`],
}));

describe('a daily word board', () => {
  it('is always fair: 9/8/7/1, four clues of two or three, none of them fitting a card that is not yours', () => {
    const rng = seeded(7);
    const words = deck('en');
    const cluesOf = new Map(words.map((w) => [w.id, w.clues]));
    for (let i = 0; i < 40; i += 1) {
      const board = wordBoardSchema.parse(dealDaily(words, rng));
      expect(board.clues.map((c) => c.count).sort()).toEqual([2, 2, 2, 3]);
      const others = board.cards.filter((c) => c.kind !== 'mine').flatMap((c) => cluesOf.get(c.id)!);
      for (const clue of board.clues) expect(others).not.toContain(clue.word);
    }
  });

  it('keeps the words of the last boards off the next one, as far as the list allows', () => {
    const rng = seeded(11);
    const first = dealDaily(deck('en'), rng)!;
    const second = dealDaily(deck('en'), rng, [first])!;
    const before = new Set(first.cards.map((c) => c.id));
    expect(second.cards.filter((c) => before.has(c.id))).toEqual([]);
    // A list with no room to rest still deals.
    const small = deck('en', 80);
    expect(dealDaily(small, rng, [dealDaily(small, rng)!])).not.toBeNull();
  });

  it('deals nothing from a list that cannot make a fair board', () => {
    expect(dealDaily(deck('en', 20), seeded(1))).toBeNull();
    const lonely = deck('en').map((w, i) => ({ ...w, clues: [`Solo${i}k`] }));
    expect(dealDaily(lonely, seeded(1))).toBeNull();
  });
});

describe('the days HQ stores', () => {
  it('one board per language with a list; a language without one plays English', async () => {
    const boards = (await dealBoards(new Map([['en', deck('en')], ['ka', deck('ka')]]), [], seeded(3)))!;
    expect(Object.keys(boards).sort()).toEqual(['en', 'ka']);
    expect(boardFor(boards, 'ka')).toBe(boards.ka);
    expect(boardFor(boards, 'el')).toBe(boards.en);
    expect(await dealBoards(new Map([['ka', deck('ka')]]), [], seeded(3))).toBeNull();
  });

  it('the version does not change when the database gives the board back with its own key order', async () => {
    const boards = (await dealBoards(new Map([['en', deck('en')]]), [], seeded(3)))!;
    const shuffled = JSON.parse(JSON.stringify(boards), (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)) as unknown;
    expect(boardsVersion(wordBoardsSchema.parse(shuffled))).toBe(boardsVersion(boards));
  });

  it('a list that arrives later is added and the boards already there stay as they are', async () => {
    const boards = (await dealBoards(new Map([['en', deck('en')]]), [], seeded(3)))!;
    const more = await addLanguages(boards, new Map([['en', deck('en')], ['el', deck('el')]]), []);
    expect(more.en).toBe(boards.en);
    expect(more.el).toBeDefined();
    expect(await addLanguages(more, new Map([['en', deck('en')], ['el', deck('el')]]), [])).toBe(more);
    // Without the English list too: that day has its English board.
    expect((await addLanguages(boards, new Map([['el', deck('el')]]), [])).el).toBeDefined();
  });

  it('the picture boards end the day before the word boards begin', () => {
    expect(addDays(codenamesCalendar.LAST_DAY, 1)).toBe(WORDS_START);
    expect(codenamesWordsCalendar.dayNumber(WORDS_START)).toBe(1);
    const noon = new Date(`${WORDS_START}T15:00:00Z`);
    expect(codenamesCalendar.isPlayableDay(WORDS_START, noon)).toBe(false);
    expect(codenamesWordsCalendar.isPlayableDay(WORDS_START, noon)).toBe(true);
  });
});

describe('what the player sees', () => {
  it('nothing of the key while playing; the key, the reasons and both meanings at the end; 9 without a miss is 999', async () => {
    const boards = (await dealBoards(new Map([['en', deck('en')], ['ka', deck('ka')]]), [], seeded(5)))!;
    const board = boards.ka!;
    let s = { ...rules.newState(), lang: 'ka' as const };
    const open = publicWordState(s, WORDS_START, boards, { ranked: true });
    expect(open).toMatchObject({ lang: 'ka', total: 9, totalClues: 4, disclosed: false });
    expect(open.clues).toEqual([{ word: board.clues[0].word, count: board.clues[0].count }]);
    expect(JSON.stringify(open)).not.toMatch(/mine|theirs|owngoal|football|other|why/);
    for (const clue of board.clues) for (const { id } of clue.cards) if (!s.done) {
      s = { ...rules.flip(s, board, board.cards.findIndex((c) => c.id === id)), lang: 'ka' };
      if (!s.done && s.clue === board.clues.indexOf(clue) && clue.cards.at(-1)!.id === id) s = { ...rules.stop(s, board), lang: 'ka' };
    }
    const end = publicWordState(s, WORDS_START, boards, { ranked: true });
    expect(end).toMatchObject({ done: true, end: 'complete', found: 9, misses: 0, score: 999, disclosed: true });
    expect(end.cards.every((c) => c.kind && c.football && c.other)).toBe(true);
    expect(end.clues).toHaveLength(4);
  });
});
