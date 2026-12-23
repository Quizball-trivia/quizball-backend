import { describe, expect, it } from 'vitest';
import { nameList, nearestKnown, readName, slipsFrom, withoutFirstNames, type Reading } from '../../src/modules/name-reader/name-reader.js';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { readCountdown } from '../../src/modules/daily-challenges/verified/countdown.read.js';

// Invented names only (the repository is public).
const man = (pid: string, name: string, fame: number, aliases: string[] = []): UniversePlayer => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases });
const UNIVERSE = buildUniverse('reader', [
  man('varnik', 'Tomas Varnik', 80, ['ტომას ვარნიკი']), man('varnak', 'Olo Varnak', 60), man('varnok', 'Piet Varnok', 4),
  man('farran', 'Pim van Farran', 70), man('dule', 'Bako Dule', 60), man('teo1', 'Teo Brava', 60), man('teo2', 'Teo Marsk', 55),
  man('ollan', 'Zorvik Ollan', 90), man('marrol', 'Rodo Marrol', 60), man('rimarrol', 'Rimarrol', 95), man('kestrel', 'Juno Kestrelma', 50),
]);
const NAMES = footballerNamesOf(UNIVERSE);
const PIDS = ['varnik', 'farran', 'dule', 'teo1', 'ollan', 'marrol', 'kestrel'];
const LIST = nameList(PIDS.map((pid) => ({ names: [UNIVERSE.player(pid)!.name], aliases: UNIVERSE.player(pid)!.aliases, pid })), { people: true });
const read = (text: string, names: typeof NAMES | null = NAMES): Reading => readName(LIST, text, names);
const who = (text: string): string => { const said = read(text); return said.kind === 'one' ? PIDS[said.index] : said.kind; };

describe('the shared name reader', () => {
  it('cleans a text: case, accents, joined words, word order, particles, Georgian', () => {
    for (const text of ['TOMAS VARNIK', 'tomasvarnik', 'Varnik Tomas', 'Vàrnik', '  varnik. ', 'ტომას ვარნიკი', 'ვარნიკი', 'T. Varnik']) expect(who(text), text).toBe('varnik');
    for (const text of ['van Farran', 'farran', 'vanfarran', 'Pim Farran']) expect(who(text), text).toBe('farran');
  });

  it('reads "Jr" and "Junior" as one word', () => {
    const list = nameList([{ names: ['Kelvo Junior'] }, { names: ['Pavo Zelko Jr.'] }], { people: true });
    expect(readName(list, 'kelvo jr', null)).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(list, 'Pavo Zelko Junior', null)).toMatchObject({ kind: 'one', index: 1 });
  });

  it('drops an alias that is only a first name, not a Georgian surname written first', () => {
    expect(withoutFirstNames(['Tomas Varnik', 'Varnik'], ['tomas', 'ვარნიკ', 'ვარნიკ ტომას', 'ტომას ვარნიკი', 'ტომას'])).toEqual(['ვარნიკ', 'ვარნიკ ტომას', 'ტომას ვარნიკი']);
  });

  it('forgives slips by length, a swap of neighbours as one', () => {
    expect(who('vanrik')).not.toBe('dule');
    expect(who('Kestrelam')).toBe('kestrel');
    expect(who('Kesterlma')).toBe('kestrel');
    expect(who('Kstrelmaa')).toBe('kestrel');
    expect(who('Kxxrelma')).toBe('unknown');
    // Four letters: one slip, the first letter kept, and nobody else as near.
    expect(who('Dula')).toBe('dule');
    expect(who('Bule')).toBe('unknown');
  });

  it('forgives a missed or swapped first letter of a word in a whole name, not another one in its place', () => {
    const dule = (text: string): string => { const said = readName(nameList([{ names: ['Bako Dule'], pid: 'dule' }], { people: true }), text, NAMES); return said.kind; };
    for (const text of ['Bako ule', 'Bako uDle']) expect(dule(text), text).toBe('one');
    for (const text of ['Bako Vule', 'Bako Vula']) expect(dule(text), text).not.toBe('one');
  });

  it('forgives a first letter written for another of the same sound, in every alphabet, never one of another sound', () => {
    const reads = (name: string, text: string): string => readName(nameList([{ names: [name] }], { people: true }), text, null).kind;
    for (const [name, text] of [['Cato Bravel', 'Kato Bravel'], ['Olo Vask', 'Olo Wask'], ['Olo Zelk', 'Olo Selk'], ['ქატო ბრაველი', 'კატო ბრაველი'], ['Χάτο Μπράβελ', 'Κάτο Μπράβελ'], ['Гато Бравел', 'Хато Бравел']]) expect(reads(name, text), text).toBe('one');
    for (const [name, text] of [['Cato Bravel', 'Mato Bravel'], ['Olo Vask', 'Olo Task'], ['ქატო ბრაველი', 'მატო ბრაველი'], ['Cato Bravel', 'Katu Bravel']]) expect(reads(name, text), text).not.toBe('one');
  });

  it('never takes another well-known footballer\'s name for a slip, but a little-known one hides nobody', () => {
    expect(who('Varnak')).toBe('other');
    expect(who('Rimarrol')).toBe('unknown');
    expect(who('Varnok')).toBe('varnik');
  });

  it('takes no word that is only a particle, and a first name only from the man everybody means by it', () => {
    expect(who('van')).toBe('unknown');
    expect(who('Teo')).toBe('first_name');
    expect(who('Zorvik')).toBe('ollan');
  });

  it('reads the first of two surnames, but no second first name and nobody everybody knows by it', () => {
    const named = [man('two', 'Ruvo Pelmas Orlen', 5), man('pelmas', 'Ivo Pelmas', 23), man('second', 'Ruvo Teo Lask', 5), man('great', 'Ruvo Varnik Lask', 5)];
    const names = footballerNamesOf(buildUniverse('two surnames', [...named, man('varnik', 'Tomas Varnik', 80), man('teo', 'Teo Brava', 60), man('teos', 'Olo Teo', 5)]));
    const listed = (text: string): unknown => { const said = readName(nameList(named.filter(({ pid }) => pid !== 'pelmas').map((p) => ({ names: [p.name], pid: p.pid })), { people: true }), text, names); return said.kind === 'one' ? said.index : said.kind; };
    for (const text of ['Pelmas', 'Ruvo Pelmas', 'Orlen']) expect(listed(text), text).toBe(0);
    for (const text of ['Teo', 'Ruvo Teo', 'Varnik', 'Ivo Pelmas']) expect(listed(text), text).not.toEqual(expect.any(Number));
  });

  it('says which listed names a text could be', () => {
    const twins = nameList([{ names: ['Aro Pelmas'] }, { names: ['Ivo Pelmas'] }], { people: true });
    expect(readName(twins, 'Pelmas', null)).toEqual({ kind: 'several', indexes: [0, 1], how: 'surname' });
    expect(readName(twins, 'Ivo Pelmas', null)).toMatchObject({ kind: 'one', index: 1, how: 'name' });
  });

  it('forgives no slip while the names it would have to check are loading', () => {
    expect(read('Varink', { ...NAMES, pending: () => true })).toEqual({ kind: 'loading' });
    expect(who('Varink')).toBe('varnik');
  });

  it('a list that is not of people: no part of a club name unless the list asks, and never a country for a slip', () => {
    const clubs = [{ names: ['Granit Rovers'] }, { names: ['Spania'] }];
    expect(readName(nameList(clubs, { people: false }), 'Granit', null).kind).toBe('unknown');
    expect(readName(nameList(clubs, { people: false, anyWords: true }), 'Granit', null)).toMatchObject({ kind: 'one', index: 0 });
    expect(readName(nameList(clubs, { people: false }), 'Spain', null).kind).toBe('unknown');
  });

  it('counts doubled letters as one slip and keeps numbers apart', () => {
    expect(slipsFrom('zanetto', 'zannetto')).toEqual({ distance: 1, careful: false });
    expect(slipsFrom('club04', 'club05')).toBeNull();
  });

  it('reads a misspelt text without a list only as one man better known than anybody as near', () => {
    expect(nearestKnown(NAMES, 'Kestrelam')).toBe('kestrel');
    expect(nearestKnown(NAMES, 'Varnek')).toBeNull();
    expect(nearestKnown(NAMES, 'Dula')).toBeNull();
  });
});

describe('Countdown reads with it', () => {
  const groups = [
    { id: 'a', display: 'Rodo Marrol', acceptedAnswers: ['Rodo Marrol', 'Marrol'] },
    { id: 'b', display: 'Aro Pelmas', acceptedAnswers: ['Aro Pelmas'] },
    { id: 'c', display: 'Ivo Pelmas', acceptedAnswers: ['Ivo Pelmas'] },
    { id: 'd', display: 'Tomas Varnik', acceptedAnswers: ['Tomas Varnik'] },
  ];
  it('refuses a more famous footballer whose name holds a listed one', () => {
    expect(readCountdown('Rimarrol', groups, [], NAMES)).toBeNull();
    expect(readCountdown('Marrol', groups, [], NAMES)).toBe('a');
  });
  it('credits nobody on a tie, unless only one of them is still open', () => {
    expect(readCountdown('Pelmas', groups, [], NAMES)).toBeNull();
    expect(readCountdown('Pelmas', groups, ['b'], NAMES)).toBe('c');
  });
  it('takes the start of a name from three letters, and a found answer once', () => {
    expect(readCountdown('Marr', groups, [], NAMES)).toBe('a');
    expect(readCountdown('Ma', groups, [], NAMES)).toBeNull();
    expect(readCountdown('Marrol', groups, ['a'], NAMES)).toBeNull();
  });
});
