import { foldArabic } from '../../lib/arabic-fold.js';
import { foldLatin } from '../../lib/latin-fold.js';

/** How a typed name and a stored one are compared, in every language the games are played in. */

const MARKS = /\p{M}+/gu;

/**
 * NFD, combining marks stripped, lower case, letters without a plain form folded (ı ł ø đ ß æ), Arabic keyboard variants
 * folded, everything that is not a letter or digit turned into a space, spaces collapsed.
 * "Dé Lorén", "de loren" and "DE-LORÉN" all become "de loren".
 */
export function normalizeAnswer(value: string): string {
  const lowered = foldArabic(value)
    .normalize('NFD')
    .replace(MARKS, '')
    .toLowerCase()
    // Lower-casing can itself produce a combining mark (e.g. U+0130 in some inputs).
    .normalize('NFD')
    .replace(MARKS, '');
  return foldLatin(lowered)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export const compact = (key: string): string => key.replace(/ /g, '');
export const digitsOf = (key: string): string => key.normalize('NFKC').replace(/\P{N}/gu, '');

/** Edit distance up to `limit` (else limit + 1); two swapped neighbouring letters ("Taiosn") are one slip. */
export function boundedTypoDistance(left: string, right: string, limit: number): number {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  let previousMin = 0;
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= right.length; j += 1) {
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        value = Math.min(value, beforePrevious[j - 2] + 1);
      }
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    // A swap reaches back two rows, so only two rows over the limit end the search.
    if (rowMin > limit && previousMin > limit) return limit + 1;
    beforePrevious = previous;
    previous = current;
    previousMin = rowMin;
  }
  return Math.min(previous[right.length], limit + 1);
}

const words = (...lists: string[]): ReadonlySet<string> => new Set(lists.flatMap((list) => normalizeAnswer(list).split(' ')));

/** Name words that name nobody on their own. */
export const PARTICLES = words(
  'de da do dos das du del della di van von der den dem ter ten el al la le los las bin ben ibn abu mac mc st san y e',
  'დე და დო დოს დას დუ დიუ დელ დელა დი ვან ფონ დერ დენ დემ ტერ ტენ ელ ალ ლა ლე ლოს ბინ ბენ იბნ მაკ სან',
  'де да ду дос дас дель делла ди ван фон дер ден тер эль аль ла ле лос бин бен ибн мак сан',
  'ντε ντα ντο ντου ντος ντας ντελ ντελα ντι βαν φον ντερ ντεν τερ ελ αλ λα λε λος μπιν μπεν μακ σαν',
  'دي دا دو دوس داس دل ديل فان فون دير دن تير ال لا لو لوس بن ابن بين ماك سان',
);
/** Endings many names share: the surname stands before them. */
export const GENERATIONS = words(
  'junior jr senior sr filho neto sobrinho ii iii',
  'ჟუნიორი ჯუნიორი ჟუნიორ უმცროსი უფროსი ფილიო ნეტო',
  'жуниор джуниор юниор младший старший филью фильо нету нето',
  'τζούνιορ ζούνιορ φίλιο νέτο',
  'جونيور فيليو نيتو',
);

/** "Junior" after a name: alone it names nobody, unless he is listed by it. ("Neto" and "Filho" are also surnames.) */
export const JUNIOR = words('junior jr', 'ჟუნიორი ჯუნიორი ჟუნიორ უმცროსი', 'жуниор джуниор юниор младший', 'τζούνιορ ζούνιορ', 'جونيور');

const LOCALES = ['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
let countries: Map<string, Set<string>> | null = null;
let countrySet: ReadonlySet<string> | null = null;
/** Every country's name in the games' languages, without spaces: one is never a typo of another, however close the two are. */
export const countryKeys = (): ReadonlySet<string> => (countrySet ??= new Set(countryCodes().keys()));
/** The same with the countries each name is used for, by their two letters. */
export function countryCodes(): ReadonlyMap<string, ReadonlySet<string>> {
  if (countries) return countries;
  countries = new Map();
  for (const locale of LOCALES) {
    const names = new Intl.DisplayNames([locale], { type: 'region', fallback: 'none' });
    for (let a = 65; a <= 90; a += 1) for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a, b);
      const key = compact(normalizeAnswer(names.of(code) ?? ''));
      if (!key) continue;
      const held = countries.get(key);
      if (held) held.add(code);
      else countries.set(key, new Set([code]));
    }
  }
  return countries;
}
