import { brokenWords } from '../questions/broken-words.js';
import { ROOM_LOCALES } from './room.types.js';

/** The languages not written in Latin letters: there an English sentence left untranslated can be recognised. */
const OWN_SCRIPT: Partial<Record<(typeof ROOM_LOCALES)[number], RegExp>> = { ka: /[\u10a0-\u10ff]/, ru: /[\u0400-\u04ff]/, el: /[\u0370-\u03ff]/, ar: /[\u0600-\u06ff]/ };
type Text = Partial<Record<string, string>>;
const hasWords = (s: string | undefined) => /[A-Za-z]{3}/.test(s ?? '');

/**
 * What a question lacks in the languages the game is played in, in words; empty when a player of any language can read
 * all of it. `sentences` must be in the language's own script; `options` may all be brands or club mottos in Latin
 * letters, but one Latin option among translated ones reads as a mistake and can give the answer away.
 */
export function languageGaps({ sentences, options = [], optional = [] }: { sentences: Text[]; options?: Text[]; optional?: Text[] }): string[] {
  const texts = [...sentences, ...options, ...optional.filter((t) => Object.values(t).some((s) => s?.trim()))];
  const missing = ROOM_LOCALES.filter((l) => texts.some((t) => !t[l]?.trim()));
  const untranslated = ROOM_LOCALES.filter((l) => {
    const script = OWN_SCRIPT[l];
    if (!script || missing.includes(l)) return false;
    const worded = options.filter((o) => hasWords(o.en));
    const left = worded.filter((o) => !script.test(o[l] ?? '') && hasWords(o[l]));
    return sentences.some((t) => hasWords(t.en) && !script.test(t[l] ?? '')) || (left.length > 0 && left.length < worded.length);
  });
  // Two options translated to the same words: a player of that language cannot tell them apart.
  const same = options.length < 2 ? [] : ROOM_LOCALES.filter((l) => !missing.includes(l)
    && new Set(options.map((o) => sameText(o[l] ?? '', l))).size < options.length);
  const broken = ROOM_LOCALES.flatMap((l) => {
    const words = [...new Set(texts.flatMap((t) => brokenWords(t[l] ?? '', l, t.en)))];
    return words.length > 0 ? [`${l} (${words.slice(0, 5).join(', ')})`] : [];
  });
  return [
    ...(missing.length > 0 ? [`Missing in: ${missing.join(', ')}`] : []),
    ...(untranslated.length > 0 ? [`Not translated in: ${untranslated.join(', ')}`] : []),
    ...(same.length > 0 ? [`Two options read the same in: ${same.join(', ')}`] : []),
    ...(broken.length > 0 ? [`Broken words in: ${broken.join('; ')}`] : []),
  ];
}

/** Text as a player reads it: same letters (NFC), case and spacing ignored. Shared with the writer's own check. */
export function sameText(text: string, locale: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase(locale);
}
