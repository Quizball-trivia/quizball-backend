import type { Sheet } from './daily-player.sheet.js';

export const LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type Locale = (typeof LOCALES)[number];
/** Languages with letters of their own: a sentence without one of them is not in that language. */
const LETTERS: Partial<Record<Locale, RegExp>> = { ka: /\p{Script=Georgian}/u, ru: /\p{Script=Cyrillic}/u, el: /\p{Script=Greek}/u, ar: /\p{Script=Arabic}/u };

const NOT_A_TEXT = /\bundefined\b|\bNaN\b|\[object |^null$|\uFFFD|\{\{|\$\{|\bTODO\b|\bTBD\b/;

/**
 * Whether an English text says something a reader needs in his own language: it holds plain words. "Real Vorda" or
 * "FC Norland 1909" is a name and may stay as it is.
 */
export function isSentence(en: string): boolean {
  const plain = en.match(/(?<![\p{L}\p{N}'’.-])\p{Ll}{3,}/gu) ?? [];
  return plain.filter((w) => !CONNECTORS.has(w)).length >= 2;
}
/** Small words inside names in the languages of football. */
const CONNECTORS = new Set(['del', 'der', 'den', 'des', 'las', 'los', 'van', 'von', 'and', 'the', 'dos', 'das', 'sur', 'ter', 'ten', 'bin']);

/**
 * A short text ("Defender", "I am a goalkeeper") looks like a name. The other languages tell: when all of them that have
 * letters of their own use them, and most of the rest differ from the English, this one was forgotten.
 */
function leftInEnglish(value: Record<string, unknown> & { en: string }, locale: Locale): boolean {
  const text = value[locale];
  if (!LETTERS[locale] || typeof text !== 'string' || !/\p{L}{3}/u.test(text) || text.trim().toLowerCase() !== value.en.trim().toLowerCase()) return false;
  const others = LOCALES.filter((l) => l !== 'en' && l !== locale && typeof value[l] === 'string');
  const own = others.filter((l) => LETTERS[l]);
  const latin = others.filter((l) => !LETTERS[l]);
  return own.length >= 2 && own.every((l) => LETTERS[l]!.test(value[l] as string)) && latin.length >= 5 && latin.filter((l) => value[l] !== value.en).length >= 5;
}

/**
 * "Το Vorda Cup" for "The Vorda Cup": a Greek article is no Greek name. When the other languages with letters of their
 * own all write the name in them, the Greek one was forgotten; a band or a ship stays in Latin letters there too.
 */
const GREEK_ARTICLE = /^(?:ο|η|το|τον|την?|οι|τα|τους|τις|του|της|των|στον?|στην?)\s+(?=\P{Script=Greek}+$)/iu;
function onlyArticleInGreek(value: Record<string, unknown> & { en: string }): boolean {
  const text = typeof value.el === 'string' ? value.el.trim() : '';
  const name = text.replace(GREEK_ARTICLE, '');
  if (name === text || !/\p{L}{3}/u.test(name)) return false;
  const own = (['ka', 'ru', 'ar'] as const).filter((l) => typeof value[l] === 'string');
  return own.length >= 2 && own.every((l) => LETTERS[l]!.test(value[l] as string));
}

/** Club names stay in Latin letters in Georgian: Quizball writes them so everywhere. A match says who plays at home and away. */
const SIDES = new Set(['home', 'away']);
const isClub = (v: object): boolean => (v as { kind?: unknown }).kind === 'club' || String((v as { crest?: unknown }).crest ?? '').startsWith('club');

type Localized = Record<string, unknown> & { en: string };
const isLocalized = (v: unknown): v is Localized => typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as { en?: unknown }).en === 'string';

/** False only when a sentence has not one letter of a language that has its own. */
export const inLettersOf = (text: string, locale: Locale): boolean => !isSentence(text) || (LETTERS[locale]?.test(text) ?? true);

/** What is wrong with one text in one language, as a player reading it would see it; null when it is fine. */
export function textTrouble(en: string, text: unknown, locale: Locale): 'text_missing' | 'text_english' | 'text_broken' | null {
  if (typeof text !== 'string' || !text.trim()) return 'text_missing';
  if (NOT_A_TEXT.test(text) && !NOT_A_TEXT.test(en)) return 'text_broken';
  if (locale === 'en') return NOT_A_TEXT.test(text) ? 'text_broken' : null;
  if (!isSentence(en)) return null;
  const own = LETTERS[locale];
  if (own) return own.test(text) ? null : 'text_english';
  return text.trim().toLowerCase() === en.trim().toLowerCase() ? 'text_english' : null;
}

export interface TextOptions {
  /** Languages this content is stored in; the others are shown in English, so they are missing. */
  locales?: readonly Locale[];
  /** Keys of the content whose texts are names: only an empty or broken one counts. */
  names?: ReadonlySet<string>;
  /** Where the value was found, when it is not the whole piece. */
  key?: string;
}

/** Every text inside a piece of content, in every language. `piece` says where it is ("question 3"). */
export function checkTexts(sheet: Sheet, piece: string, value: unknown, options: TextOptions = {}): void {
  for (const locale of options.locales ?? LOCALES) sheet.readIn.add(locale);
  const walk = (v: unknown, path: string, key: string, club = false): void => {
    if (isLocalized(v)) {
      // A plain number has no unit: empty in every language on purpose.
      if (key === 'unit' && Object.values(v).every((x) => x === '')) { sheet.ok(); return; }
      const sentence = isSentence(v.en) && !options.names?.has(key);
      let bad = false;
      for (const locale of options.locales ?? LOCALES) {
        const trouble = textTrouble(v.en, v[locale], locale) ?? (!club && !SIDES.has(key) && (leftInEnglish(v, locale) || (locale === 'el' && onlyArticleInGreek(v))) ? 'text_english' : null);
        // A name without a translation is shown as it is; an empty or broken string is a hole on the screen.
        if (!trouble || (!sentence && trouble === 'text_missing' && (v[locale] === undefined || v[locale] === null))) continue;
        bad = true;
        sheet.fault(trouble, `${piece}${path}`, `"${v.en}"${trouble === 'text_missing' ? '' : ` is "${String(v[locale])}"`}`, locale);
      }
      sheet.played += 1;
      if (!bad) sheet.right += 1;
      return;
    }
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}, ${key || 'part'} ${i + 1}`, key));
    else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) walk(x, typeof x === 'object' && !Array.isArray(x) ? `${path}, ${k}` : path, k, isClub(v) || SIDES.has(key));
  };
  walk(value, '', options.key ?? '');
}

/** The same screen drawn in two languages: a sentence that stayed English, or fell out. */
export function compareScreens(sheet: Sheet, piece: string, english: unknown, screen: unknown, locale: Locale): void {
  sheet.readIn.add(locale);
  const walk = (en: unknown, own: unknown, path: string, side = ''): void => {
    if (typeof en === 'string') {
      // An address or an id has no spaces, search words are never shown, and a photo's credit stays as its owner wrote it.
      if (path === 'keywords' || path === 'credit' || !/\s/.test(en.trim()) || !isSentence(en)) return;
      const trouble = textTrouble(en, own, locale);
      sheet.played += 1;
      if (trouble) sheet.fault(trouble, `${piece}: "${en}"`, `on the screen as "${String(own ?? '')}"${path ? ` (${path})` : ''}`, locale);
      else sheet.right += 1;
      return;
    }
    if (isLocalized(en)) { checkTexts(sheet, piece, own, { locales: [locale], key: side || path }); return; }
    if (Array.isArray(en)) en.forEach((x, i) => walk(x, Array.isArray(own) ? own[i] : undefined, path, side));
    else if (typeof en === 'object' && en !== null) for (const [k, x] of Object.entries(en)) walk(x, (own as Record<string, unknown> | null | undefined)?.[k], k, SIDES.has(k) ? k : side);
  };
  walk(english, screen, '');
}
