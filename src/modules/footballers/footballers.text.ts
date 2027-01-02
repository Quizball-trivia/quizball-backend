import { foldArabic } from '../../lib/arabic-fold.js';
/**
 * Name handling shared by the word games (name chain, played for both). One accent-insensitive Latin alphabet, so a
 * game never depends on the player's keyboard: a name in Ö starts with O, and Turkish I / İ / ı / i are one letter. Georgian
 * letters are kept as they are (a name typed in Georgian matches a Georgian alias).
 */
const FOLD: Record<string, string> = { 'ß': 'ss', 'ø': 'o', 'đ': 'd', 'ł': 'l', 'æ': 'ae', 'œ': 'oe', 'ð': 'd', 'þ': 'th' };

/** English letters and single spaces: lower case is all such a name needs. */
const PLAIN_NAME = /^[A-Za-z]+(?: [A-Za-z]+)*$/;

/** Lower-case, accent-free, single-spaced: the form names are compared in. */
export function normalizeName(raw: string): string {
  if (PLAIN_NAME.test(raw)) return raw.toLowerCase();
  const lowered = raw.replace(/[İIı]/g, 'i').toLowerCase().replace(/[ßøđłæœðþ]/g, (ch) => FOLD[ch] ?? ch);
  return lowered.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ა-ჿ ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The letter a normalised name starts with, in the games' alphabet (upper-case). `…OfKey` functions take the normalised name. */
export const firstLetterOfKey = (key: string): string => (/[a-z]/.exec(key)?.[0] ?? '').toUpperCase();
export const lastLetterOfKey = (key: string): string => key.replace(/[^a-z]/g, '').slice(-1).toUpperCase();
export const firstLetter = (name: string): string => firstLetterOfKey(normalizeName(name));
export const lastLetter = (name: string): string => lastLetterOfKey(normalizeName(name));

/**
 * Russian names (matcher 2): the same idea in Cyrillic. ё is е and й is и, so a keyboard without them still matches; a name is
 * compared in Cyrillic letters and digits only.
 */
export function normalizeNameCyrillic(raw: string): string {
  return raw.normalize('NFC').toLowerCase().replace(/ё/g, 'е').replace(/й/g, 'и').replace(/[^а-я0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** True when the text is written in Cyrillic (any Cyrillic letter): it is then read with the Russian names. */
export const isCyrillicText = (text: string): boolean => /\p{Script=Cyrillic}/u.test(text);

/**
 * Greek names: accents (tonos, dialytika) are optional and final ς is σ, so any Greek keyboard matches; a name is
 * compared in Greek letters and digits only.
 */
export function normalizeNameGreek(raw: string): string {
  return raw.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ς/g, 'σ').replace(/[^α-ω0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** True when the text is written in Greek (any Greek letter): it is then read with the Greek names. */
export const isGreekText = (text: string): boolean => /\p{Script=Greek}/u.test(text);

export const isArabicText = (text: string): boolean => /[ء-غف-يٱیک]/u.test(text);
export function normalizeNameArabic(raw: string): string {
  const text = foldArabic(raw.normalize('NFKC'));
  if (/[^\P{L}\p{Script=Arabic}]/u.test(text)) return '';
  return text.replace(/[^ء-غف-ي0-9]+/gu, ' ').trim();
}

/** The compared form of a typed name in the alphabet it was typed in (reports keep Russian and Greek text too). */
export const normalizeTyped = (text: string): string =>
  (isCyrillicText(text) ? normalizeNameCyrillic(text) : isGreekText(text) ? normalizeNameGreek(text) : isArabicText(text) ? normalizeNameArabic(text) : normalizeName(text));

export const firstLetterOfGreekKey = (key: string): string => (/[α-ω]/.exec(key)?.[0] ?? '').toUpperCase();
export const lastLetterOfGreekKey = (key: string): string => key.replace(/[^α-ω]/g, '').slice(-1).toUpperCase();
export const firstLetterGreek = (name: string): string => firstLetterOfGreekKey(normalizeNameGreek(name));
export const lastLetterGreek = (name: string): string => lastLetterOfGreekKey(normalizeNameGreek(name));

/** The last word of a normalised name that is not a suffix ("junior"). */
function lastWordOf(key: string, suffixes: ReadonlySet<string>): string {
  let end = key.length;
  for (;;) {
    const space = key.lastIndexOf(' ', end - 1);
    const word = key.slice(space + 1, end);
    if (space <= 0 || !suffixes.has(word)) return word;
    end = space;
  }
}
export const surnameOfGreekKey = (key: string): string => lastWordOf(key, GREEK_SUFFIXES);
export const surnameOfGreek = (name: string): string => surnameOfGreekKey(normalizeNameGreek(name));
const GREEK_SUFFIXES = new Set(['τζουνιορ', 'ζουνιορ', 'φιλιο', 'νετο']);

export const firstLetterOfCyrillicKey = (key: string): string => (/[а-я]/.exec(key)?.[0] ?? '').toUpperCase();
export const firstLetterCyrillic = (name: string): string => firstLetterOfCyrillicKey(normalizeNameCyrillic(name));
/**
 * The next letter as in the "cities" game: no name starts with й, ь, ъ or ы, so a name ending in them passes on the letter
 * before ("Белый" → Л). Read before й is folded into и.
 */
export function lastLetterCyrillic(name: string): string {
  const letters = name.normalize('NFC').toLowerCase().replace(/ё/g, 'е').replace(/[^а-яй]/g, '').replace(/[йьъы]+$/, '');
  return letters.slice(-1).toUpperCase();
}

export const surnameOfCyrillicKey = (key: string): string => lastWordOf(key, CYRILLIC_SUFFIXES);
export const surnameOfCyrillic = (name: string): string => surnameOfCyrillicKey(normalizeNameCyrillic(name));
const CYRILLIC_SUFFIXES = new Set(['младшии', 'джуниор', 'жуниор', 'филью', 'нету']);

/** True when the two normalised strings differ by at most one insertion, deletion, substitution or swap of neighbours. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const gap = a.length - b.length;
  if (gap > 1 || gap < -1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (gap === 0) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return gap === 1 ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** Edits forgiven for a name of this length: none on very short names, two on long ones. */
export const typoBudget = (length: number): number => (length < 5 ? 0 : length < 9 ? 1 : 2);

export function withinEdits(a: string, b: string, budget: number): boolean {
  if (a === b) return true;
  if (budget <= 0 || Math.abs(a.length - b.length) > budget) return false;
  if (budget === 1) return withinOneEdit(a, b);
  // Two edits: plain edit distance with an early exit (names are short).
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, row[j]);
    }
    if (best > budget) return false;
    previous = row;
  }
  return previous[b.length] <= budget;
}

/** In an open search over every footballer, typos are only forgiven on names long enough that one edit cannot turn them into somebody else. */
export const TYPO_MIN_LENGTH = 6;

const NAME_SUFFIXES = new Set(['junior', 'jr', 'filho', 'neto', 'ii', 'iii']);

/** The last name word that is not a suffix ("Farran" for "Pim Farran Junior"). */
export const surnameOfKey = (key: string): string => lastWordOf(key, NAME_SUFFIXES);
export const surnameOf = (name: string): string => surnameOfKey(normalizeName(name));
