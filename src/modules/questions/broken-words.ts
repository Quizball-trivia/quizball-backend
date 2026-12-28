// Words a translator left half in another alphabet, or left in a foreign language in the middle of the sentence.
// The agents keep the same file (src/harness/broken-words.ts): change both.

const OWN: Record<string, RegExp> = {
  ka: /\p{Script=Georgian}/u,
  el: /\p{Script=Greek}/u,
  ru: /\p{Script=Cyrillic}/u,
  ar: /\p{Script=Arabic}/u,
};
const LATIN = /\p{Script=Latin}/u;
/** Letters of any alphabet but Latin and the language's own. */
const strange = (w: string, own?: RegExp): boolean => [...w].some((c) => /\p{L}/u.test(c) && !/[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(c) && !own?.test(c));

const words = (s: string) => new Set(s.split(' '));
/** Lower-case Latin words that are right in every language: brands, units, words a text explains. */
const ANYWHERE = words('adidas vs cm mm km kg mph bianco nero culers ciuccio šahovnica kicker');
/** English and other foreign words that the press of a language writes in Latin letters inside its own sentence. */
const PRESS: Record<string, Set<string>> = {
  el: words(
    'play off offs playoff playoffs all time wing back backs fair financial clean sheet sheets head coach standing ovation ball boy ' +
      'box to on air non league phase late star club brand name partner leader player designated wild card cards pivot interim playmaker ' +
      'budget status rebranding rotation streaming stream streams likes selfie viral hashtag online format derby della ultras hedge ' +
      'fund grime streetwear speedway vintage burofax lucha libre pontos corridos promedios coccarda madroño biscione starball ' +
      'meme memes charts lockdown influencer social media tattoo artist innings emoji cult top knuckleball step over dab beach soccer out baby oil anime cup tied break even aftershave',
  ),
};
/** Small words inside a foreign name: Copa del Rey. */
const JOINING = words('de del di da do du der den van von la le el y e i of the and');
/** Quoted and bracketed text may be the foreign original: a slogan, a nickname, a title. */
const ORIGINAL = /«[^»]*»|„[^“”"]*[“”"]|“[^”]*”|"[^"]*"|\([^)]*\)|‘[^’]*’|(?<!\p{L})'(?:[^']|'(?=\p{L}))*'(?!\p{L})/gu;
const WORD = /[\p{L}\p{M}]+/gu;
const LATIN_PHRASE = /(?<![\p{L}\p{M}])[\p{Script=Latin}\p{M}]+(?:(?:[’'-]|\s+)[\p{Script=Latin}\p{M}]+)*(?![\p{L}\p{M}])/gu;
const NOT_WORDS = /[\w.-]+\.(?:com|net|org|io)\b|\d-on-\d/gi;

/** A broken letter or a sign nobody sees. Arabic needs some of them to join and to turn its words. */
const HIDDEN = /[\p{Cc}\u00AD\u200B\u2028-\u202E\u2060-\u2064\uFEFF\uFFFD]/u;
const HIDDEN_OUTSIDE_ARABIC = /[\u200C-\u200F]/u;
/** Letters of the right alphabet that the language does not use. */
const NOT_USED: Record<string, RegExp> = { ru: /(?![а-яё])\p{Script=Cyrillic}/iu, ka: /[\u10A0-\u10C5\u10F1-\u10FF]/u };
/** Never right in the languages with letters of their own (German has Schlussspiel). */
const THREE_TIMES = /(\p{L})\1\1/iu;
/** Signs and letters that are wrong wherever they stand; quotes make no difference. */
const spoiled = (text: string, lang: string, english: string): string[] => text.split(' ').filter((w) => !english.includes(w.toLowerCase()) && (
  HIDDEN.test(w) || (lang !== 'ar' && HIDDEN_OUTSIDE_ARABIC.test(w)) || NOT_USED[lang]?.test(w)
  || (OWN[lang] && THREE_TIMES.test(w) && !/III|СССР|ააა/.test(w) && !THREE_TIMES.test(english))));

const wordsOf = (s: string): string[] => s.normalize('NFC').match(WORD) ?? [];

/** Words a person passed after a false stop (`words.allowed` in harness.policies), in every language. */
let passed: ReadonlySet<string> = new Set();
export const allowWords = (list: unknown): void => { passed = new Set((Array.isArray(list) ? list : []).filter((w) => typeof w === 'string').map((w: string) => w.normalize('NFC').toLowerCase())); };

/** The broken words of one text, each once. The English line shows which foreign words belong there. */
export function brokenWords(text: string, lang: string, en = ''): string[] {
  const own = OWN[lang];
  const mine = text.replace(/\r?\n/g, ' ').normalize('NFC');
  const english = en.replace(/\r?\n/g, ' ').normalize('NFC').toLowerCase();
  if (mine.trim().toLowerCase() === english.trim()) return [];
  const inEnglish = new Set(wordsOf(english));
  const broken = spoiled(mine, lang, english);
  broken.push(...wordsOf(mine).filter((w) => {
    if (inEnglish.has(w.toLowerCase())) return false;
    if (strange(w, own)) return true;
    if (!own?.test(w) || !LATIN.test(w)) return false;
    // A short name with an ending (VARის), or a name after an Arabic "and" or "the" (وHawk).
    const latin = w.replace(/[^\p{Script=Latin}]/gu, '');
    const joined = lang === 'ar' ? w.endsWith(latin) : w.startsWith(latin);
    return !(joined && (/^\p{Lu}{2,}$/u.test(latin) || (lang === 'ar' && (/^\p{Lu}$/u.test(latin) || (/^\p{Lu}/u.test(latin) && inEnglish.has(latin.toLowerCase()))))));
  }));
  if (own?.test(mine)) {
    const left = (part: string, quoted: boolean) => {
      for (const { 0: phrase, index } of part.matchAll(LATIN_PHRASE)) {
        // An ending the question is about: "-inho".
        if (part[index - 1] === '-' && english.includes(`-${phrase.toLowerCase()}`)) continue;
        // "Més que un club" is the name of something when the English has it too; "made it" is not.
        if ((quoted || /\p{Lu}/u.test(phrase)) && english.includes(phrase.toLowerCase())) continue;
        if (quoted && /\p{Lu}/u.test(phrase)) continue;
        broken.push(...wordsOf(phrase).filter((w) => /^\p{Ll}{2,}$/u.test(w) && !ANYWHERE.has(w) && !PRESS[lang]?.has(w) && !(JOINING.has(w) && /\p{Lu}\p{Ll}/u.test(phrase))));
      }
    };
    left(mine.replace(ORIGINAL, ' | ').replace(NOT_WORDS, ' '), false);
    for (const [part] of mine.matchAll(ORIGINAL)) left(part, true);
  }
  return [...new Set(broken)].filter((w) => !passed.has(w.toLowerCase()));
}

/** What is said to a person or an agent about them. */
export const brokenNote = (words: readonly string[]): string =>
  `not a word of the language: ${[...new Set(words)].slice(0, 5).map((w) => `"${w}"`).join(', ')} (letters of another alphabet, or a foreign word left in the sentence)`;

/** The broken words of every translated text inside a question, a day or a pool entry, with the place of each. */
export function brokenTexts(node: unknown, path = ''): Array<{ path: string; words: string[] }> {
  if (Array.isArray(node)) return node.flatMap((n, i) => brokenTexts(n, `${path}[${i}]`));
  if (typeof node !== 'object' || node === null) return [];
  const map = node as Record<string, unknown>;
  const english = typeof map.en === 'string' ? map.en : null;
  return Object.entries(map).flatMap(([key, value]) => {
    const at = path ? `${path}.${key}` : key;
    if (english === null || key === 'en' || typeof value !== 'string' || !/^[a-z]{2}$/.test(key)) return brokenTexts(value, at);
    const words = brokenWords(value, key, english);
    return words.length ? [{ path: at, words }] : [];
  });
}
