import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: Object.assign(() => Promise.resolve([]), { json: (v: unknown) => v }), withStatementTimeout: vi.fn() }));
const { boardsLack, cardsLack, checkLanguages, lackingIn, NO_TEXTS, OWN_READ, raceLacks } = await import('../../src/modules/harness/harness.languages.js');
const { footballGridHqService } = await import('../../src/modules/football-grid/football-grid-hq.service.js');
const { NotFoundError } = await import('../../src/core/errors.js');
const { alarmsOf, languageWords } = await import('../../src/modules/harness/harness.output.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
const { ROOM_LOCALES } = await import('../../src/modules/room/room.types.js');

const all = (text: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, `${text} ${l}`]));

describe('every text in all twelve languages', () => {
  it('one text: a language that is missing or empty is named, and a text that is empty everywhere is none', () => {
    expect(lackingIn(all('Moon cup'))).toEqual([]);
    expect(lackingIn({ ...all('Moon cup'), de: ' ', el: undefined })).toEqual(['de', 'el']);
    expect(lackingIn(Object.fromEntries(ROOM_LOCALES.map((l) => [l, ''])))).toEqual([]);
  });

  it('Codenames: a day has a board for each language', () => {
    const boards = Object.fromEntries(ROOM_LOCALES.map((l) => [l, { cards: [] }]));
    expect(boardsLack(boards)).toEqual([]);
    expect(boardsLack({ ...boards, ar: {}, it: null })).toEqual(['it', 'ar']);
    expect(boardsLack(null)).toHaveLength(12);
  });

  it('Card Detective: a card that cannot be shown in a language is found', () => {
    expect(cardsLack({ cards: [{ languages: ROOM_LOCALES }, { languages: [...ROOM_LOCALES] }] })).toEqual([]);
    expect(cardsLack({ cards: [{ languages: ROOM_LOCALES }, { languages: ROOM_LOCALES.filter((l) => l !== 'el') }] })).toEqual(['el']);
    expect(cardsLack({ cards: [{}] })).toHaveLength(12);
  });

  it('Horserace: what the day lacks comes from the list in the code, and what neither has is found', () => {
    const four = (en: string) => ({ en, ka: en, es: en, tr: en });
    const race = (nation: string, detail = 'Ollo Brindle') => ({ data: { nations: [{ name: four(nation) }], stats: [{ details: { x: four(detail) } }] } });
    expect(raceLacks(race('Albania', '7–3 vs Albania · 1958'))).toEqual([]);
    expect(raceLacks(race('Moonland'))).toEqual(['ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']);
    expect(raceLacks(race('Albania', '7–3 vs Moonland · 1958'))).toHaveLength(8);
    expect(raceLacks({ data: { nations: [{ name: { en: 'Albania', ka: 'x', es: 'x' } }] } })).toEqual(['tr']);
  });

  it('Tic Tac Toe: a heading that lacks a language is found; without answers in use there is none, and a read that fails is said', async () => {
    const tx = Object.assign(async () => [], { unsafe: async () => [] }) as never;
    const gaps = vi.spyOn(footballGridHqService, 'headingGaps').mockResolvedValue([{ key: 'club:moon-rovers', missing: ['el', 'de'] }]);
    const lacks = async () => (await checkLanguages(tx, '2099-03-10')).find((c) => c.key === 'football-grid')!.lacks;
    expect(await lacks()).toEqual([{ item: 'club:moon-rovers', languages: ['de', 'el'] }]);
    gaps.mockRejectedValue(new NotFoundError('No answers'));
    expect(await lacks()).toEqual([]);
    gaps.mockRejectedValue(new Error('down'));
    await expect(lacks()).rejects.toThrow('down');
    gaps.mockRestore();
  });

  it('every daily game is read, or says why it has nothing to read', () => {
    const known = new Set(DAILY_GAMES.map((g) => g.key));
    expect([...Object.keys(NO_TEXTS), ...OWN_READ].filter((k) => !known.has(k))).toEqual([]);
    expect(Object.keys(NO_TEXTS).filter((k) => OWN_READ.has(k))).toEqual([]);
  });

  it('it is said to a person, without the text itself', () => {
    const check = { key: 'moon-ball', name: 'Moon Ball', unit: ['coming day', 'coming days'] as [string, string], lacks: [{ item: '2099-03-11', languages: ['de'] }, { item: '2099-03-12', languages: ['de', 'el'] }] };
    expect(languageWords(check)).toBe('2 coming days without German, Greek, the first 2099-03-11. Players see English there');
    const board = { paused: false, outputs: [], seats: [], queues: [], lists: { games: [], unfinished: null, lacks: null }, languages: [check, { ...check, key: 'full', lacks: [] }] };
    expect(alarmsOf(board as never, [], new Date('2099-03-10T12:00:00Z'))).toEqual([{ key: 'language:moon-ball', name: 'Moon Ball', level: 'orange', text: `Moon Ball: ${languageWords(check)}`, plain: `Moon Ball: ${languageWords(check)}` }]);
  });
});
