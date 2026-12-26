import { describe, expect, it } from 'vitest';
import { languageFaults, sameInAll, sidesOf, yearsIn } from '../../src/modules/harness/harness.goal-texts.js';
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
const told = { scorer: ['Vexo Lunardi'], home: ['Netherlands'], away: ['England'], year: 2041 };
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

  it('knows a club by any of its names, and by no single word of it', () => {
    const clubs = (match: string) => languageFaults(all(`Vexo Lunardi — ${match}`), [{ text: all(`Vexo Lunardi — ${match}`), is_correct: true }], { ...told, home: ['Dust United', 'Dust Utd'], away: ['Crater City'] }).length;
    expect(clubs('Dust Utd vs Crater City, 2041')).toBe(0);
    expect(clubs('Tide United vs Crater City, 2041')).toBeGreaterThan(0);
  });

  it('keeps an extra question only when its answers can be told apart in every language', () => {
    const options = (texts: Texts[]) => texts.map((text, i) => ({ text, is_correct: i === 0 }));
    const minute = (n: number) => ({ ...all(`${n}. minute`), en: `${n}th minute`, ka: `${n}-ე წუთი`, ar: `الدقيقة ${n}` });
    const foot = { ...all('The left one'), ka: 'მარცხენა' };
    expect(sameInAll(options([LUNARDI, CRATER]))).toBe(true);
    expect(sameInAll(options([minute(95), minute(105), minute(9)]))).toBe(true);
    expect(sameInAll(options([minute(95), foot, minute(9)]))).toBe(true);
    expect(sameInAll(options([{ ...LUNARDI, ru: CRATER.ru! }, { ...CRATER, ru: LUNARDI.ru! }]))).toBe(false);
    expect(sameInAll(options([{ ...minute(95), it: '105. minute' }, { ...minute(105), it: '95. minute' }]))).toBe(false);
    expect(sameInAll(options([foot, { ...all('Right'), ka: 'მარჯვენა' }]))).toBe(false);
    expect(sameInAll(null)).toBe(false);
  });

  it('reads the sides and the years of a line', () => {
    expect(sidesOf('Dust United vs Crater City (Moon Cup), 2041')).toEqual(['Dust United', 'Crater City']);
    expect(sidesOf('Moon Cup final, 2041')).toBeNull();
    expect(yearsIn("Moon Cup ’88 and 2041, not 12041 or 60'")).toEqual([1988, 2041]);
  });
});
