import { ROOM_LOCALES, type RoomLocale } from '../room/room.types.js';

/** Which of the game's languages a Tic Tac Toe row, column or footballer is not written in. */

export type Names = Partial<Record<RoomLocale, string | null>>;

/** The languages not written in Latin letters: there an English name left as it was can be recognised. */
const SCRIPTS = { ka: '\\u10a0-\\u10ff\\u1c90-\\u1cbf', ru: '\\u0400-\\u04ff', el: '\\u0370-\\u03ff', ar: '\\u0600-\\u06ff' } as const;
const LATIN = 'A-Za-z\\u00c0-\\u024f';
const OWN_SCRIPT: Partial<Record<RoomLocale, RegExp>> = Object.fromEntries(Object.entries(SCRIPTS).map(([locale, range]) => [locale, new RegExp(`[${range}]`)]));
/** Letters of another alphabet inside the text: they look right and never match what a player types. */
const MIXED = Object.fromEntries(ROOM_LOCALES.map((locale) => {
  const foreign = Object.entries(SCRIPTS).filter(([other]) => other !== locale).map(([, range]) => range).join('');
  const own = SCRIPTS[locale as keyof typeof SCRIPTS] as string | undefined;
  return [locale, new RegExp(`[${foreign}]${own ? `|[${own}][${LATIN}]|[${LATIN}][${own}]` : ''}`)];
})) as Record<RoomLocale, RegExp>;
/** Greek media write competitions in Latin letters (Premier League), and nothing else. */
const GREEK_LATIN_FAMILIES = new Set(['league', 'trophy_award', 'wildcard']);

export function labelGaps(family: string, label: Names): RoomLocale[] {
  return ROOM_LOCALES.filter((locale) => {
    const text = label[locale]?.trim();
    if (!text || MIXED[locale].test(text)) return true;
    const script = OWN_SCRIPT[locale];
    return script !== undefined && !script.test(text) && !(locale === 'el' && GREEK_LATIN_FAMILIES.has(family));
  });
}

/** Languages in Latin letters share the Latin name; the others need their own. */
export function playerNameGaps(name: Names): RoomLocale[] {
  return (Object.keys(OWN_SCRIPT) as RoomLocale[]).filter((locale) => {
    const text = name[locale] ?? '';
    return !OWN_SCRIPT[locale]!.test(text) || MIXED[locale].test(text);
  });
}
