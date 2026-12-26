import { describe, expect, it } from 'vitest';
import { firstLetter, lastLetter, lastLetterCyrillic, normalizeName, normalizeNameCyrillic, surnameOf, withinEdits, withinOneEdit } from '../../src/modules/footballers/footballers.text.js';
import { buildRussianIndex, buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';

// Invented footballers only: the repository is public.
const P = (pid: string, name: string, game: string, fame: number, aliases: string[] = []): UniversePlayer => ({ pid, name, game, fame, aliases });
const ROWS = [
  P('p-bako', 'Bako', 'Bako', 90), P('p-orlen', 'Tarin Orlen', 'Orlen', 80), P('p-kosel', 'Emir Kosel', 'Kosel', 60),
  P('p-nesto', 'Nesto', 'Nesto', 40, ['El Nesto']), P('p-nesto2', 'Niko Nesto', 'Nesto', 20), P('p-ilter', 'Özkan İlter', 'İlter', 30),
  P('p-simsek', 'Raúl Şimşek', 'Şimşek', 25), P('p-brando', 'Stefano Brandolini', 'Brandolini', 9),
  P('p-farran', 'Milo Farran', 'Milo Farran', 85), P('p-farran-jr', 'Pim Farran Junior', 'Farran', 10), P('p-ko', 'Ko Varen', 'Varen', 45),
  P('p-carvelo', 'Joan Carvelo', 'Carvelo', 65), P('p-marvelo', 'Joan Marvelo', 'Marvelo', 35),
  P('p-geo', 'Luka Dzneladze', 'Dzneladze', 50, ['ლუკა ძნელაძე']),
];
const u = buildUniverse('test-release', ROWS);

describe('names', () => {
  it('uses one accent-insensitive Latin alphabet and keeps Georgian letters', () => {
    expect(normalizeName('  Özkan   İLTER ')).toBe('ozkan ilter');
    expect(normalizeName('ლუკა  ძნელაძე!')).toBe('ლუკა ძნელაძე');
    expect(firstLetter('İlter')).toBe('I');
    expect(firstLetter('Şimşek')).toBe('S');
    expect(lastLetter('Şimşek')).toBe('K');
    expect(firstLetter('van Derlo')).toBe('V');
    expect(surnameOf('Pim Farran Junior')).toBe('farran');
  });
  it('forgives one edit, or two on long names', () => {
    expect(withinOneEdit('brandolini', 'brandolni')).toBe(true);
    expect(withinOneEdit('brandolini', 'brnadolini')).toBe(true);
    expect(withinOneEdit('brandolini', 'brandalano')).toBe(false);
    expect(withinEdits('brandolini', 'brandalani', 2)).toBe(true);
    expect(withinEdits('brandolini', 'brandalano', 2)).toBe(false);
  });
});

describe('the universe of one release', () => {
  it('refuses a release that names one footballer twice', () => {
    expect(() => buildUniverse('bad', [ROWS[0], ROWS[0]])).toThrow();
  });
  it('resolves full names, known names, aliases and Georgian spellings, best known first', () => {
    expect(u.resolve('emir kosel')).toEqual(['p-kosel']);
    expect(u.resolve('NESTO')).toEqual(['p-nesto', 'p-nesto2']);
    expect(u.resolve('el nesto')).toEqual(['p-nesto']);
    expect(u.resolve('Stefano Brandolni')).toEqual(['p-brando']);
    expect(u.resolve('ლუკა ძნელაძე')).toEqual(['p-geo']);
    expect(u.resolve('nobody')).toEqual([]);
  });
  it('a footballer answers the first letter of the first name, the known name and the surname', () => {
    expect(u.starts('p-orlen')).toEqual(['T', 'O']);
    expect(u.starts('p-bako')).toEqual(['B']);
    expect(u.starts('p-farran')).toEqual(['M', 'F']);
    expect(u.starts('p-farran-jr')).toEqual(['P', 'F']);
    expect(u.last('p-orlen')).toBe('N');
    expect(u.last('p-farran')).toBe('N');
    expect(u.starting('F')).toEqual(['p-farran', 'p-farran-jr']);
    expect(u.starts('unknown')).toEqual([]);
  });
});

describe('who a text means when a surname alone is enough', () => {
  it('reads a surname with a typo, more of them on long names, best known first', () => {
    expect(u.understood('Orlenn')).toEqual(['p-orlen']);
    expect(u.understood('Dzneldze')).toEqual(['p-geo']);
    expect(u.understood('Carvello')).toEqual(['p-carvelo']);
    expect(u.understood('ლუკა ძნელძე')).toEqual(['p-geo']);
  });
  it('never forgives the first letter, a short text or a surname of a little-known footballer', () => {
    for (const text of ['Erlenn', 'Orla', 'Bakkoo', 'Brandolni', '']) expect(u.understood(text)).toEqual([]);
  });
  it('takes a badly misspelt name for the one man people have heard of that it is near, and for nobody when another could be meant', () => {
    const men = (...rows: Array<[string, string, number]>) => buildUniverse('far', rows.map(([pid, name, fame]) => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases: [] })));
    expect(men(['z', 'Rufo Zanderic', 30], ['o', 'Ivo Oskel', 60]).understood('Zndercc')).toEqual(['z']);
    expect(men(['z', 'Rufo Zanderic', 9], ['o', 'Ivo Oskel', 60]).understood('Zndercc')).toEqual([]);
    expect(men(['z', 'Rufo Zanderic', 30], ['y', 'Udo Zonderic', 40]).understood('Zndercc')).toEqual([]);
    // Two men spelt the same are as near as each other, whoever is better known; typed right, both are still understood.
    const two = men(['z', 'Rufo Zanderic', 30], ['y', 'Udo Zanderic', 30]);
    expect(two.understood('Zndercc')).toEqual([]);
    expect(two.understood('Zanderic')).toHaveLength(2);
    expect(men(['z', 'Rufo Zanderic', 38], ['y', 'Udo Zanderic', 12]).understood('Zndercc')).toEqual([]);
  });
  it('keeps the exact holders and the typos resolve forgives', () => {
    expect(u.understood('NESTO')).toEqual(['p-nesto', 'p-nesto2']);
    expect(u.understood('Marvelo')).toEqual(['p-marvelo']);
    expect(u.understood('Stefano Brandolni')).toEqual(['p-brando']);
  });
  it('an exact surname comes before a better-known footballer it is a typo away from', () => {
    const v = buildUniverse('r', [P('p-a', 'Milo Farran', 'Milo Farran', 10), P('p-b', 'Farron', 'Farron', 90), P('p-c', 'Pim Dorvak Junior', 'Pim Dorvak Junior', 30)]);
    expect(v.resolve('Farran')).toEqual(['p-b']);
    expect(v.understood('Farran')).toEqual(['p-a']);
    expect(v.understood('Farrun')).toEqual(['p-b']);
    expect(v.understood('Dorvak')).toEqual(['p-c']);
    expect(v.understood('Junior')).toEqual([]);
  });
});

describe('generous answers among a few footballers', () => {
  const among = ['p-orlen', 'p-kosel', 'p-brando', 'p-nesto', 'p-nesto2', 'p-ko', 'p-carvelo'];
  it('takes the full name, the surname, the first name, a nickname or a two-letter name word', () => {
    expect(u.pickAmong('tarin orlen', among)).toBe('p-orlen');
    expect(u.pickAmong('Orlen', among)).toBe('p-orlen');
    expect(u.pickAmong('emir', among)).toBe('p-kosel');
    expect(u.pickAmong('El Nesto', among)).toBe('p-nesto');
    expect(u.pickAmong('ko', among)).toBe('p-ko');
  });
  it('forgives typos, more of them on long names', () => {
    expect(u.pickAmong('Brandolni', among)).toBe('p-brando');
    expect(u.pickAmong('Stefano Brandalani', among)).toBe('p-brando');
    expect(u.pickAmong('Orlan', among)).toBe('p-orlen');
  });
  it('a shared name goes to the best known; a name that fits nobody is refused', () => {
    expect(u.pickAmong('nesto', among)).toBe('p-nesto');
    expect(u.pickAmong('nesto', ['p-nesto2', 'p-orlen'])).toBe('p-nesto2');
    expect(u.pickAmong('zzzz', among)).toBeNull();
    expect(u.pickAmong('k', among)).toBeNull();
  });
  it('a typo is not forgiven when the text is, as typed, a footballer outside the list', () => {
    expect(u.pickAmong('Joan Carvelo', among)).toBe('p-carvelo');
    expect(u.pickAmong('Joan Carvelu', among)).toBe('p-carvelo');
    expect(u.pickAmong('Joan Marvelo', among)).toBeNull();
  });
});

describe('Russian names (shared overlay index)', () => {
  // Invented footballers only, with invented Russian forms.
  const R = (pid: string, name: string, game: string, fame: number): UniversePlayer => ({ pid, name, game, fame, aliases: [] });
  const ru = buildRussianIndex('ru-test-1', [
    R('r-orlen', 'Тарин Орлен', 'Орлен', 80), R('r-nesto', 'Несто', 'Несто', 40), R('r-bely', 'Илья Белый', 'Белый', 60),
    R('r-kai', 'Кай Хаген', 'Хаген', 30), R('r-other', 'Тарин Орлан', 'Орлан', 90),
  ]);
  const inRelease = new Set(['r-orlen', 'r-nesto', 'r-bely', 'r-kai']);
  const cy = ru.scoped('test-release', (pid) => inRelease.has(pid));

  it('reads Russian names with Russian letters and the "cities" rule', () => {
    expect(cy.resolve('ОРЛЕН')).toEqual(['r-orlen']);
    expect(cy.resolve('тарин орлен')).toEqual(['r-orlen']);
    expect(cy.player('r-orlen')?.name).toBe('Тарин Орлен');
    expect(cy.last('r-orlen')).toBe('Н');
    expect(cy.last('r-bely')).toBe('Л');
    expect(cy.starts('r-bely')).toContain('И');
    expect(cy.starting('Х')).toEqual(['r-kai']);
    expect(cy.alphabet).not.toContain('Й');
  });

  it('keeps footballers outside the release out of every matching step', () => {
    expect(cy.player('r-other')).toBeUndefined();
    expect(cy.starting('Т')).not.toContain('r-other');
    // "Тарин Орлан" is an exact name only outside the release: inside it, the typo still finds Орлен.
    expect(ru.resolve('тарин орлан')).toEqual(['r-other']);
    expect(cy.resolve('тарин орлан')).toEqual(['r-orlen']);
    expect(cy.pickAmong('орлан', ['r-orlen'])).toBe('r-orlen');
    expect(ru.pickAmong('орлан', ['r-orlen'])).toBeNull();
  });

  it('reads decomposed й and ё like the composed letters, and skips several closing letters', () => {
    expect(normalizeNameCyrillic('Кеи\u0306н Пе\u0308тр')).toBe(normalizeNameCyrillic('Кейн Пётр'));
    expect(lastLetterCyrillic('Цой')).toBe('О');
    expect(lastLetterCyrillic('Пуйоль')).toBe('Л');
    expect(lastLetterCyrillic('Белы\u0306')).toBe('Л');
  });
});

describe('one wrong letter of a well-known name', () => {
  const near = buildUniverse('near', [
    P('star', 'Tarin Orlenko', 'Orlenko', 80, ['Tarin']), P('dust', 'Pavo Orlanko', 'Orlanko', 5), P('mid', 'Ivo Orlinko', 'Orlinko', 45), P('bako', 'Bako', 'Bako', 90), P('beko', 'Beko', 'Beko', 5), P('first', 'Tarim', 'Tarim', 5),
    P('byfirst', 'Velmo Ardasti', 'Velmo', 80, ['Velmo']), P('near', 'Velma', 'Velma', 5),
  ]);
  it('is that name when it is otherwise only the name of footballers hardly anybody knows', () => {
    expect(near.pickAmong('Orlanko', ['star'])).toBe('star');
    expect(near.pickAmong('Orlanko', ['star', 'dust'])).toBe('dust');
    expect(near.pickAmong('Orlanko', ['mid', 'bako'])).toBe('mid');
    expect(near.pickAmong('Velma', ['byfirst'])).toBe('byfirst');
  });
  it('is not when others are known by it, the name is short, or it is his first name alone', () => {
    expect(near.pickAmong('Tarim', ['star'])).toBeNull();
    expect(near.pickAmong('Orlinko', ['star'])).toBeNull();
    expect(near.pickAmong('Beko', ['bako'])).toBeNull();
  });
});
