import { describe, expect, it } from 'vitest';
import { languageFaults, playedIn, sidesOf, yearsIn } from '../../src/modules/harness/harness.goal-texts.js';
import { LANGS, all } from './goal-boards.fixtures.js';

// Invented men and clubs; only the countries are real.
type Texts = Record<string, string>;
const latin = (text: string) => all(text);
const LUNARDI: Texts = {
  ...latin('Vexo Lunardi'), ka: 'ვექსო ლუნარდი', ru: 'Вексо Лунарди', el: 'Βέξο Λουνάρντι', ar: 'فيكسو لوناردي',
};
const CRATER: Texts = { ...latin('Oro Craterino'), ka: 'ორო კრატერინო', ru: 'Оро Кратерино', el: 'Όρο Κρατερίνο', ar: 'أورو كراتيرينو' };
const COUNTRIES: Texts = {
  en: 'England vs Netherlands, 2041', es: 'Inglaterra contra Países Bajos, 2041', ka: 'ინგლისი ნიდერლანდების წინააღმდეგ, 2041', tr: 'İngiltere - Hollanda, 2041', ru: 'Англия — Нидерланды, 2041', pt: 'Inglaterra x Holanda, 2041',
  de: 'England gegen Niederlande, 2041', fr: 'Angleterre contre Pays-Bas, 2041', it: 'Inghilterra contro Olanda, 2041', id: 'Inggris vs Belanda, 2041', el: 'Αγγλία εναντίον Ολλανδίας, 2041', ar: 'إنجلترا ضد هولندا، 2041',
};
const AUSTRIA: Texts = {
  en: 'England vs Austria, 2041', es: 'Inglaterra contra Austria, 2041', ka: 'ინგლისი ავსტრიის წინააღმდეგ, 2041', tr: 'İngiltere - Avusturya, 2041', ru: 'Англия — Австрия, 2041', pt: 'Inglaterra x Áustria, 2041',
  de: 'England gegen Österreich, 2041', fr: 'Angleterre contre Autriche, 2041', it: 'Inghilterra contro Austria, 2041', id: 'Inggris vs Austria, 2041', el: 'Αγγλία εναντίον Αυστρίας, 2041', ar: 'إنجلترا ضد النمسا، 2041',
};
const CLUBS: Texts = { ...latin('Dust United vs Crater City, 2039'), ka: 'დასთ იუნაიტედი კრატერ სიტისთან, 2039', ru: '«Даст Юнайтед» — «Кратер Сити», 2039', el: 'Νταστ Γιουνάιτεντ εναντίον Κράτερ Σίτι, 2039', ar: 'داست يونايتد ضد كراتر سيتي، 2039' };
const line = (man: Texts, match: Texts) => Object.fromEntries(LANGS.map((l) => [l, `${man[l]} — ${match[l]}`]));
const four = () => [line(LUNARDI, COUNTRIES), line(LUNARDI, AUSTRIA), line(CRATER, CLUBS), line(CRATER, COUNTRIES)].map((text, i) => ({ text, is_correct: i === 0 }));
/** The names as they are stored: the Latin one, and one in each other alphabet. */
const stored = (texts: Texts) => ({ latin: [texts.en!], ...Object.fromEntries(['ka', 'ru', 'el', 'ar'].map((l) => [l, [texts[l]!]])) });
const told = { scorer: stored(LUNARDI), home: { latin: ['Netherlands'] }, away: { latin: ['England'] }, year: 2041,
  others: { 'Oro Craterino': stored(CRATER), 'Dust United': { latin: ['Dust United'], ka: ['დასთ იუნაიტედი'], ru: ['Даст Юнайтед'], el: ['Νταστ Γιουνάιτεντ'], ar: ['داست يونايتد'] }, 'Crater City': { latin: ['Crater City'], ka: ['კრატერ სიტი'], ru: ['Кратер Сити'], el: ['Κράτερ Σίτι'], ar: ['كراتر سيتي'] } } };
const says = (change: (o: ReturnType<typeof four>) => void, title: Texts = line(LUNARDI, COUNTRIES)) => { const o = four(); change(o); return languageFaults(title, o, told).join(' | '); };

describe('the texts of a goal in every language', () => {
  it('lets honest translations through, in four alphabets', () => {
    expect(says(() => undefined)).toBe('');
  });

  it('stops two answers swapped in any one language', () => {
    for (const l of LANGS.filter((x) => x !== 'en')) for (const [i, j] of [[0, 1], [0, 2], [0, 3], [1, 2], [2, 3]] as const) {
      expect(says((o) => { [o[i]!.text[l], o[j]!.text[l]] = [o[j]!.text[l]!, o[i]!.text[l]!]; }), `${l} ${i}${j}`).toContain(`“${l}”`);
    }
  });

  it('stops another man, side or year in one language, and a language left out', () => {
    for (const l of LANGS.filter((x) => x !== 'en')) {
      const put = (text: string) => says((o) => { o[0]!.text[l] = text; });
      expect(put(`${CRATER[l]} — ${COUNTRIES[l]}`), l).toContain('could not be shown');
      expect(put(`${LUNARDI[l]} — ${AUSTRIA[l]}`), l).toContain('could not be shown');
      expect(put(`${LUNARDI[l]} — ${COUNTRIES[l]!.replace('2041', '2038')}`), l).toContain('could not be shown');
      expect(put(''), l).toContain('could not be shown');
      expect(says(() => undefined, { ...line(LUNARDI, COUNTRIES), [l]: `${LUNARDI[l]} — ${AUSTRIA[l]}` }), l).toContain(`The title in “${l}”`);
      expect(says((o) => { o[2]!.text[l] = o[0]!.text[l]!; }), l).toContain('counts as wrong');
    }
  });

  const clubs = { ...told, scorer: { latin: ['Vexo Lunardi'] }, home: { latin: ['Dust United', 'Dust Utd'] }, away: { latin: ['Crater City'], ka: ['კრატერ სიტი'] } };
  const right = (texts: Texts, by = clubs) => languageFaults(all('Vexo Lunardi — Dust United vs Crater City, 2041'), [{ text: texts, is_correct: true }], by);
  const LINE = 'Vexo Lunardi — Dust United vs Crater City, 2041';

  it('takes the right answer apart, and each part has to be a stored name letter by letter (review, finding 1)', () => {
    expect(right(all(LINE))).toEqual([]);
    expect(right(all(LINE.replace('United', 'Utd')))).toEqual([]);
    for (const [text, part] of [['Vexo Lunardi — Dust City vs Crater City, 2041', 'the two sides'], ['Vexo Lunardo — Dust United vs Crater City, 2041', 'the scorer'], ['Lunardi — Dust United vs Crater City, 2041', 'the scorer'], ['Vexo Lunardi — Dust vs Crater City, 2041', 'the two sides'],
      ['Vexo Lunardi — Crater City vs Crater City, 2041', 'the two sides'], ['Vexo Lunardi — Dust United vs Crater City B, 2041', 'the two sides'], ['Vexo Lunardi — Dust United vs Crater City vs Tide, 2041', 'the two sides'], ['Vexo Lunardi — Dust United vs Crater City, Tide vs Moon, 2041', 'the two sides'], ['Vexo Lunardi, Dust United vs Crater City, 2041', 'the scorer'],
      ['Vexo Lunardi — Dust United vs Crater City, 2040', 'the year'], ['Vexo Lunardi — Dust United vs Crater City', 'the year'], ['Vexo Lunardi — Dust United vs Crater City, 2041, 2040', 'the year'], ['Vexo Lunardi — Dust United vs Crater City, 2041 (3-1)', 'the numbers']] as const) {
      for (const l of LANGS.filter((x) => x !== 'en')) {
        const out = right({ ...all(LINE), [l]: text });
        expect(out, `${l} ${text}`).toHaveLength(1);
        expect(out[0], text).toContain(`The right answer in “${l}” is “${text}”; `);
        expect(out[0], text).toContain(part);
      }
    }
  });

  it('wants every wrong answer to be its English one in every language: man, both sides, year and score (review, finding 4)', () => {
    const LINES = ['Vexo Lunardi — Dust United vs Crater City, 2041', 'Oro Crater — Dust United vs Tide Rovers, 2039', 'Milo Vantor — Tide Rovers vs Moon Town, 2040', 'Oro Crater — Moon Town vs Dust United, 3-1, 2038'];
    const others = Object.fromEntries(['Oro Crater', 'Milo Vantor', 'Tide Rovers', 'Moon Town'].map((n) => [n, { latin: [n] }]));
    const say = (i: number, l: string, text: string, by: Record<string, unknown> = {}) => languageFaults(all(LINES[0]!), LINES.map((t, k) => ({ text: k === i ? { ...all(t), [l]: text } : all(t), is_correct: k === 0 })), { ...clubs, others, ...by } as never);
    expect(say(1, 'ka', LINES[1]!)).toEqual([]);
    for (const [i, text, part] of [[1, 'Oro Crater — Lava Town vs Ash City, 2039', 'the two sides'], [1, 'Oro Crater — Dust United vs Moon Town, 2039', 'the two sides'], [1, 'Oro Crater — Dust United, 2039', 'the two sides'], [1, 'Milo Vantor — Dust United vs Tide Rovers, 2039', 'the scorer'], [1, 'Oro Kratter — Dust United vs Tide Rovers, 2039', 'the scorer'],
      [1, 'Oro Crater — Dust United vs Tide Rovers, 2038', 'the numbers'], [1, 'Oro Crater — Dust United vs Tide Rovers', 'the numbers'], [1, 'Oro Crater — Dust United vs Tide Rovers, 2039, 2-0', 'the numbers'],
      [3, 'Oro Crater — Moon Town vs Dust United, 1-3, 2038', 'the numbers'], [3, 'Oro Crater — Moon Town vs Dust United, 2038', 'the numbers'], [3, 'Oro Crater — Dust United vs Moon Town, 3-1, 2038', 'the two sides']] as const) {
      for (const l of ['es', 'ka', 'ru', 'ar']) { const out = say(i, l, text); expect(out, `${l} ${text}`).toHaveLength(1); expect(out[0], text).toContain(`“${text}” in “${l}”`); expect(out[0], text).toContain(part); }
    }
    // A name we have only in English proves nothing in another alphabet, and one that is stored does.
    expect(say(1, 'ru', 'Оро Кратер — Dust United vs Tide Rovers, 2039')).toHaveLength(1);
    expect(say(1, 'ru', 'Оро Кратер — Dust United — Tide Rovers, 2039', { others: { ...others, 'Oro Crater': { latin: ['Oro Crater'], ru: ['Оро Кратер'] } } })).toEqual([]);
    expect(say(1, 'ru', LINES[1]!, { others: { ...others, 'Oro Crater': { latin: ['Milo Vantor'] } } })).toEqual([expect.stringContaining('no stored name for “Oro Crater”')]);
    // An English line that names no two sides cannot be compared.
    expect(languageFaults(all(LINES[0]!), [{ text: all(LINES[0]!), is_correct: true }, { text: all('Oro Crater — Moon Cup, 2039'), is_correct: false }], { ...clubs, others } as never).length).toBeGreaterThan(0);
  });

  it('reads a year written short, and the round of sixteen in Russian', () => {
    const say = (en: string, ru: string) => { const texts = { ...all(LINE.replace('2041', en)), ru: LINE.replace('vs', '—').replace('2041', ru) }; return languageFaults(texts, [{ text: texts, is_correct: true }], { ...clubs, year: 1988 }).length; };
    expect(say('1988', '1/8 финала, 1988')).toBe(2);
    expect(say('Moon Cup ’88', 'Кубок-88')).toBe(0);
    for (const ru of ['1/8 финала, 1988', 'раунд 16, 1988', 'раунд лучших 16, 1988']) expect(say('Round of 16, 1988', ru), ru).toBe(0);
    for (const [en, ru] of [['Round of 16, 1988', 'раунд 32, 1988'], ['Moon League 1988-89', 'Лига 1988-90'], ['1988', 'раунд 16, 1988'], ['Round of 16, 1988', 'раунд лучших, 1988']] as const) expect(say(en, ru), ru).toBe(2);
    for (const [en, ru] of [['1988', 'Кубок-88'], ['1988', '1/7 финала, 1988'], ['Moon Cup ’88', 'Кубок-89'], ['1988', '1/8 финала']] as const) expect(say(en, ru), ru).toBe(2);
  });

  it('wants the same round of the cup in every language (review 7, finding 8)', () => {
    const say = (en: string, l: string, other: string) => { const texts = { ...all(LINE.replace('2041', `${en}, 2041`)), [l]: LINE.replace('2041', `${other}, 2041`) }; return languageFaults(texts, [{ text: texts, is_correct: true }], clubs).join(); };
    for (const [en, l, other] of [['Moon Cup final', 'es', 'final de la Copa Luna'], ['Moon Cup semi-final', 'de', 'Mondpokal-Halbfinale'], ['Moon Cup quarter-final', 'tr', 'Ay Kupası çeyrek finali'], ['Moon Cup final', 'fr', 'finale de la Coupe']] as const) expect(say(en, l, other), other).toBe('');
    for (const [en, l, other] of [['Moon Cup final', 'es', 'semifinal de la Copa Luna'], ['Moon Cup semi-final', 'de', 'Mondpokal-Finale'], ['Moon Cup', 'tr', 'Ay Kupası finali'], ['Moon Cup final', 'fr', 'Coupe de la Lune']] as const) expect(say(en, l, other), other).toContain('the round');
  });

  it('wants a stored name for whoever stands in a wrong answer (review 7, finding 9)', () => {
    // The slip stands in every language alike, so comparing them does not find it.
    const slip = 'Oro Kratter — Dust United vs Moon Town, 2039';
    const out = languageFaults(all(LINE), [{ text: all(LINE), is_correct: true }, { text: all(slip), is_correct: false }], { ...clubs, others: { 'Moon Town': { latin: ['Moon Town'] } } });
    expect(out).toEqual([expect.stringContaining('no stored name for “Oro Kratter”')]);
    // A country needs none.
    expect(languageFaults(line(LUNARDI, COUNTRIES), [{ text: line(LUNARDI, COUNTRIES), is_correct: true }, { text: line(LUNARDI, AUSTRIA), is_correct: false }], { ...told, others: {} })).toEqual([]);
  });

  it('waits where a language has no stored name of its own', () => {
    const { ar: _ar, ...scorer } = told.scorer as Record<string, string[]>;
    expect(languageFaults(line(LUNARDI, COUNTRIES), four(), { ...told, scorer })).toEqual([expect.stringContaining('The title in “ar”'), expect.stringContaining('The right answer in “ar”'), expect.stringContaining('could not be shown to say the same')]);
    expect(right({ ...all(LINE), ka: 'Vexo Lunardi — Dust United vs კრატერ სიტი, 2041' })).toEqual([]);
    expect(right({ ...all(LINE), ru: 'Vexo Lunardi — Dust United — Кратер Сити, 2041' })).toHaveLength(1);
  });

  it('knows the endings a name gets in Georgian and Greek, and no others', () => {
    const [dust, crater] = [{ latin: ['Dust United'], ka: ['დასთი'], el: ['Νταστ'] }, { latin: ['Crater City'], ka: ['კრატერი'], el: ['Κράτερος'] }];
    const played = (match: string, l: 'ka' | 'el') => playedIn(match, dust, crater, l);
    for (const match of ['დასთი - კრატერი, 2041', 'დასთი კრატერის წინააღმდეგ, 2041', 'კრატერი დასთის წინააღმდეგ', 'დასთი კრატერთან', 'დასთი კრატერისთან']) expect(played(match, 'ka'), match).toBe(true);
    for (const match of ['დასთი კრატერი', 'დასთი კრატორის წინააღმდეგ', 'დასთი დასთის წინააღმდეგ', 'დასთი კრატერის ბავშვების წინააღმდეგ']) expect(played(match, 'ka'), match).toBe(false);
    for (const match of ['Νταστ εναντίον Κράτερου, 2041', 'Νταστ εναντίον του Κράτερου', 'Κράτερος - Νταστ']) expect(played(match, 'el'), match).toBe(true);
    for (const match of ['Νταστ εναντίον Κρατήρα', 'Νταστ εναντίον Νταστ', 'Νταστ Κράτερος']) expect(played(match, 'el'), match).toBe(false);
  });

  it('reads the sides and the years of a line', () => {
    expect(sidesOf('Dust United vs Crater City (Moon Cup), 2041')).toEqual(['Dust United', 'Crater City']);
    expect(sidesOf('Moon Cup final, 2041')).toBeNull();
    expect(yearsIn("Moon Cup ’88 and 2041, not 12041 or 60'")).toEqual([1988, 2041]);
  });
});
