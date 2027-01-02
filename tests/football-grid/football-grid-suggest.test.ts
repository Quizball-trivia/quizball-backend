import { describe, expect, it } from 'vitest';
import '../setup.js';
import { fillSuggestions, GridSuggestIndex, namesakeFame } from '../../src/modules/football-grid/football-grid-suggest.js';
import { footballGridSuggestQuerySchema } from '../../src/modules/football-grid/football-grid-solo.schemas.js';

const p = (id: string, nameEn: string, rest: object = {}) => ({ id, nameEn, nameKa: null, nameRu: null, nameEl: null, nameAr: null, ...rest });
const roster = [
  p('ab', 'Abel Quillon'), p('ce', 'Cem Işık'), p('du', 'Dunmoor'), p('iv1', 'Ivo Quill', { nameKa: 'ივო ქვილი', nameRu: 'Иво Квилл', nameEl: 'Ίβο Κουίλ', nameAr: 'إيفو كويل' }),
  p('iv2', 'Ivo Quill'), p('ma', 'Marcus Dunmoor-Vask'), p('qu', 'Quillan Ström'),
].sort((a, b) => a.nameEn.localeCompare(b.nameEn));

describe('Tic Tac Toe name search', () => {
  it('finds a name by the start of any word, in any order, earlier words and shorter names first', async () => {
    const index = await GridSuggestIndex.build(roster);
    const ids = (q: string, locale = 'en') => index.search(q, locale).map((row) => row.id);
    expect(ids('dunm')).toEqual(['du', 'ma']);
    expect(ids('quil')).toEqual(['qu', 'iv1', 'ab']);
    expect(ids('qui iv')).toEqual(['iv1']);
    expect(ids('vask mar')).toEqual(['ma']);
    expect(ids('strom')).toEqual(['qu']);
    expect(ids('ISIK')).toEqual(['ce']);
    expect(ids('q')).toEqual([]);
    expect(ids('zzz')).toEqual([]);
  });

  it('answers in the alphabet of the language and sends no other name', async () => {
    const index = await GridSuggestIndex.build(roster);
    for (const [locale, q, field, name] of [['ka', 'ქვი', 'nameKa', 'ივო ქვილი'], ['ru', 'КВИ', 'nameRu', 'Иво Квилл'], ['el', 'κουιλ', 'nameEl', 'Ίβο Κουίλ'], ['ar', 'كوي', 'nameAr', 'إيفو كويل']] as const) {
      expect(index.search(q, locale)).toEqual([{ id: 'iv1', nameEn: 'Ivo Quill', [field]: name }]);
    }
    expect(index.search('ivo', 'de')).toEqual([{ id: 'iv1', nameEn: 'Ivo Quill' }]);
  });

  it('never answers with more than six, and takes no word about a board', async () => {
    const index = await GridSuggestIndex.build(Array.from({ length: 40 }, (_, i) => p(String(i), `Quill ${String.fromCharCode(97 + (i % 26))}${i}`)));
    expect(index.search('quill', 'en')).toHaveLength(6);
    expect(footballGridSuggestQuerySchema.safeParse({ q: 'ivo', locale: 'en', boardId: 'x' }).success).toBe(false);
    expect(footballGridSuggestQuerySchema.safeParse({ q: 'i' }).success).toBe(false);
  });

  it('fills the lines left with others, never past six and never a name twice', () => {
    const rows = (...names: string[]) => names.map((nameEn, i) => ({ id: `${nameEn}${i}`, nameEn }));
    const names = (list: Array<{ nameEn: string }>) => list.map((row) => row.nameEn);
    expect(names(fillSuggestions(rows('Ivo Quill'), rows('Ívo Quill', 'Ivor Marsh')))).toEqual(['Ivo Quill', 'Ivor Marsh']);
    // The same footballer under another name.
    expect(fillSuggestions([{ id: '1', nameEn: 'Ivo Quill' }], [{ id: '1', nameEn: 'Ivo Anders Quill' }])).toEqual([{ id: '1', nameEn: 'Ivo Quill' }]);
    expect(names(fillSuggestions(rows('A', 'B', 'C', 'D', 'E'), rows('F', 'G')))).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(names(fillSuggestions(rows('A', 'B', 'C', 'D', 'E', 'F'), rows('G')))).toHaveLength(6);
  });
});

describe('a star and an unknown man called almost like him', () => {
  const list = [p('un', 'Kristan Veland'), p('star', 'Kristan Venaldo'), p('far', 'Kristan Abe'), p('mid', 'Kristan Veck')];
  const ids = async (typed: string, fame: Array<[string, number]>) => (await GridSuggestIndex.build(list, new Map(), new Map(fame))).search(typed, 'en').map((x) => x.id);

  it('shows the star first, the others in their order', async () => {
    expect(await ids('kristan ve', [])).toEqual(['mid', 'un', 'star']);
    expect(await ids('kristan ve', [['star', 120_000_000], ['un', 20_000_000]])).toEqual(['star', 'mid', 'un']);
    // Nobody confuses him with a man of quite another surname.
    expect(await ids('kristan', [['star', 120_000_000]])).toEqual(['far', 'star', 'mid', 'un']);
  });
  it('is quick for two letters that thousands match', async () => {
    const many = Array.from({ length: 30_000 }, (_, i) => p(`m${i}`, `Marlo ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (i % 23))}ok${i}`));
    const index = await GridSuggestIndex.build(many, new Map(), new Map(many.filter((_, i) => i % 200 === 0).map((m) => [m.id, 90_000_000])));
    const from = performance.now();
    expect(index.search('ma', 'en')).toHaveLength(6);
    expect(performance.now() - from).toBeLessThan(400);
  });
  it('leaves a name typed to its end, a man about as well known and a lesser star where they are', async () => {
    expect(await ids('kristan veland', [['star', 120_000_000]])).toEqual(['un']);
    // In another language his whole name may open the star's.
    const both = [p('un', 'Kristan Veld', { nameKa: 'კრისტან ველ' }), p('star', 'Kristan Veldaro', { nameKa: 'კრისტან ველდარო' })];
    const index = await GridSuggestIndex.build(both, new Map(), new Map([['star', 120_000_000]]));
    expect(index.search('კრისტან ველ', 'ka').map((x) => x.id)).toEqual(['un', 'star']);
    expect(index.search('კრისტან ვე', 'ka').map((x) => x.id)).toEqual(['star', 'un']);
    expect(await ids('kristan ve', [['star', 120_000_000], ['mid', 80_000_000], ['un', 90_000_000]])).toEqual(['mid', 'un', 'star']);
    expect(await ids('kristan ve', [['star', 30_000_000]])).toEqual(['mid', 'un', 'star']);
  });
});

describe('several footballers of one name', () => {
  const men = Array.from({ length: 8 }, (_, i) => p(`q${i}`, 'Quillinho'));
  const facts = new Map(men.map((m, i) => [m.id, { born: 1990 + i }]));

  it('never leaves out the best known: he stands first, also while the name is half typed', async () => {
    const index = await GridSuggestIndex.build(men, facts, new Map([['q6', 75_000_000], ['q1', 4_000_000]]));
    expect(index.search('quill', 'en').map((x) => x.id)).toEqual(['q6', 'q1', 'q0']);
    expect(index.search('quillinho', 'en').map((x) => x.id)).toEqual(['q6', 'q1', 'q0']);
    expect(index.search('quillinho', 'en').every((x) => x.twin)).toBe(true);
    expect(JSON.stringify(index.search('quillinho', 'en'))).not.toContain('75000000');
  });

  it('takes a name with and without its accent for one, wherever the famous one stands in the list', async () => {
    for (const at of [0, 2, 4]) {
      const list = Array.from({ length: 4 }, (_, i) => p(`o${i}`, 'Oxlo'));
      list.splice(at, 0, p('star', 'Oxló'));
      const index = await GridSuggestIndex.build(list, new Map(list.map((m, i) => [m.id, { born: 1980 + i }])), new Map([['star', 75_000_000]]));
      expect(index.search('oxl', 'en')).toHaveLength(3);
      expect(index.search('oxl', 'en')[0]!.id).toBe('star');
    }
  });

  it('keeps him in front when his name stands the other way round in one language', async () => {
    const list = [0, 1, 2].map((i) => p(`o${i}`, 'Ivo Quarn', { nameRu: 'Кварн Иво' })).concat(p('star', 'Ivo Quarn', { nameRu: 'Иво Кварн' }));
    const index = await GridSuggestIndex.build(list, new Map(list.map((m, i) => [m.id, { born: 1980 + i }])), new Map([['star', 75_000_000]]));
    for (const typed of ['Квар', 'Кварн', 'Кварн Иво', 'Иво Кварн', 'Ivo Quarn', 'quarn']) expect(index.search(typed, 'ru')[0]!.id).toBe('star');
    expect(index.search('Кварн Иво', 'ru')).toHaveLength(3);
  });

  it('takes no line from anybody else: the others stand where they stood', async () => {
    const alex = Array.from({ length: 6 }, (_, i) => p(`a${i}`, 'Ale'));
    const list = [...alex, p('scott', 'Ale Scottish'), p('zed', 'Zedrick Ale')];
    const facts = new Map(list.map((m, i) => [m.id, { born: 1980 + i }]));
    const before = (await GridSuggestIndex.build(list, facts)).search('ale', 'en').map((x) => x.id);
    const after = (await GridSuggestIndex.build(list, facts, new Map([['a5', 75_000_000]]))).search('ale', 'en').map((x) => x.id);
    expect(before.indexOf('scott')).toBe(3);
    expect(after.map((id) => (id.startsWith('a') ? 'a' : id))).toEqual(before.map((id) => (id.startsWith('a') ? 'a' : id)));
    expect(after[0]).toBe('a5');
  });

  it('leaves two men who can be told apart alone when the famous record lacks the facts', async () => {
    const list = [p('a', 'Ale'), p('b', 'Ale'), p('c', 'Ále')];
    const index = await GridSuggestIndex.build(list, new Map([['a', { born: 1990 }], ['b', { born: 1995 }]]), new Map([['c', 75_000_000]]));
    expect(index.search('ale', 'en')).toEqual([expect.objectContaining({ id: 'a', twin: true }), expect.objectContaining({ id: 'b', twin: true })]);
  });

  it('gives a record listed twice no second line, whatever his fame', async () => {
    const list = [p('i1', 'Ivo Quarn'), p('i2', 'Ivo Quarn'), p('star', 'Ivo Quarn'), ...['Abo', 'Bebo', 'Cebo', 'Debo', 'Febo'].map((n) => p(n, `${n} Quarnova`))];
    const facts = new Map([['i1', { born: 1990 }], ['i2', { born: 1990 }], ['star', { born: 1980 }]]);
    const before = (await GridSuggestIndex.build(list, facts)).search('quarn', 'en'), after = (await GridSuggestIndex.build(list, facts, new Map([['star', 75_000_000]]))).search('quarn', 'en');
    expect(after.map((x) => x.nameEn)).toEqual(before.map((x) => x.nameEn));
    expect(after.find((x) => x.nameEn === 'Ivo Quarn')!.id).toBe('star');
  });

  it('puts nobody without facts on the last line, where the player must be told which one it is', async () => {
    const list = [...['Ale B', 'Ale C', 'Ale D', 'Ale E', 'Ale F'].map((n) => p(n, n)), p('a1', 'Zed Ale'), p('a2', 'Zed Ale'), p('star', 'Zéd Ale')];
    const facts = new Map([['a1', { born: 1990 }], ['a2', { born: 1995 }]]);
    const line = (await GridSuggestIndex.build(list, facts, new Map([['star', 75_000_000]]))).search('ale', 'en')[5]!;
    expect(line).toMatchObject({ id: 'a1', born: 1990, twin: true });
  });

  it('counts a man from before the prices as well known, and one without price today as unknown', () => {
    expect([namesakeFame(null, 1966), namesakeFame(null, 2003), namesakeFame(null, null), namesakeFame(5, 1966)]).toEqual([20_000_000, 0, 0, 5]);
  });
});
