import { describe, expect, it } from 'vitest';
import { languageFaults, playedIn, sameInAll, sidesOf, yearsIn } from '../../src/modules/harness/harness.goal-texts.js';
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
const told = { scorer: stored(LUNARDI), home: { latin: ['Netherlands'] }, away: { latin: ['England'] }, year: 2041 };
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
      ['Vexo Lunardi — Dust United vs Crater City, 2040', 'the year'], ['Vexo Lunardi — Dust United vs Crater City', 'the year'], ['Vexo Lunardi — Dust United vs Crater City, 2041, 2040', 'the year'], ['Vexo Lunardi — Dust United vs Crater City, 2041 (3-1)', 'the year']] as const) {
      for (const l of LANGS.filter((x) => x !== 'en')) {
        const out = right({ ...all(LINE), [l]: text });
        expect(out, `${l} ${text}`).toHaveLength(1);
        expect(out[0], text).toContain(`The right answer in “${l}” is “${text}”; `);
        expect(out[0], text).toContain(part);
      }
    }
  });

  it('reads a year written short, and the round of sixteen in Russian', () => {
    const say = (en: string, ru: string) => { const texts = { ...all(LINE.replace('2041', en)), ru: LINE.replace('vs', '—').replace('2041', ru) }; return languageFaults(texts, [{ text: texts, is_correct: true }], { ...clubs, year: 1988 }).length; };
    expect(say('1988', '1/8 финала, 1988')).toBe(0);
    expect(say('Moon Cup ’88', 'Кубок-88')).toBe(0);
    for (const [en, ru] of [['1988', 'Кубок-88'], ['1988', '1/7 финала, 1988'], ['Moon Cup ’88', 'Кубок-89'], ['1988', '1/8 финала']] as const) expect(say(en, ru), ru).toBe(2);
  });

  it('waits where a language has no stored name of its own', () => {
    const { ar: _ar, ...scorer } = told.scorer as Record<string, string[]>;
    expect(languageFaults(line(LUNARDI, COUNTRIES), four(), { ...told, scorer })).toEqual([expect.stringContaining('The title in “ar”'), expect.stringContaining('The right answer in “ar”')]);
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

  it('keeps an extra question only when its right answer is the same one in every language (review, finding 2)', () => {
    const options = (texts: Texts[]) => texts.map((text, i) => ({ text, is_correct: i === 0 }));
    const minute = (n: number) => ({ ...all(`${n}. minute`), en: `${n}th minute`, ka: `${n}-ე წუთი`, ar: `الدقيقة ${n}` });
    const foot = { ...all('The left one'), ka: 'მარცხენა' };
    const crater = { answer: CRATER.en!, names: stored(CRATER) };
    expect(sameInAll(options([CRATER, LUNARDI]), crater)).toBe(true);
    expect(sameInAll(options([CRATER, LUNARDI]), null)).toBe(false);
    expect(sameInAll(options([LUNARDI, CRATER]), crater)).toBe(false);
    expect(sameInAll(options([{ ...CRATER, ru: 'Оро Кратер' }, LUNARDI]), crater)).toBe(false);
    expect(sameInAll(options([minute(95), minute(105), minute(9)]), null)).toBe(true);
    // Not a number, not a man and not a country: nothing here can show it.
    expect(sameInAll(options([foot, minute(9)]), null)).toBe(false);
    const count = (es: string) => options(['63', '64', '65', '66'].map((n, i) => ({ ...all(n), ...(i ? {} : { es }) })));
    expect(sameInAll(count('63'), null)).toBe(true);
    for (const es of ['64', '66', '', '6 3', '٦٣']) expect(sameInAll(count(es), null), es).toBe(false);
    expect(sameInAll(options([all('63'), { ...all('64'), it: '63' }]), null)).toBe(false);
    expect(sameInAll(options([all('63'), { ...all('64'), it: '' }]), null)).toBe(false);
    expect(sameInAll([...options([all('63'), all('64')]), { text: all('65'), is_correct: true }], null)).toBe(false);
    expect(sameInAll(null, null)).toBe(false);
  });

  it('reads the sides and the years of a line', () => {
    expect(sidesOf('Dust United vs Crater City (Moon Cup), 2041')).toEqual(['Dust United', 'Crater City']);
    expect(sidesOf('Moon Cup final, 2041')).toBeNull();
    expect(yearsIn("Moon Cup ’88 and 2041, not 12041 or 60'")).toEqual([1988, 2041]);
  });
});
