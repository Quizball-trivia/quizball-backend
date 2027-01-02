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
/** Abbreviations a language may put its own ending or prefix on (VARის, الـVAR). Any other capitals in front of its letters are a broken word. */
const SHORT = words(
  'UEFA FIFA FA FC PSG PSV MLS AC PFA DFB CF AS CP EURO RB HSV MVP VAR AFC FWA BBC BVB DFL VfB MSN SC CONCACAF FK CAF QPR ACF KNVB OGC RC LOSC VfL BSC CONMEBOL ' +
    'SPAL SSC WSL UNFP SV CA EFL AIC AZ IFFHS UCL NASL COVID QSI RCD RCDE UNAM CD LAFC ESPN OFC LDU AFA CBF FIGC CAS IFK PL USA DC NFL NBA UNICEF ISL TSV TV TFF USMNT AIK NWSL AFCON CEO CSKA IFAB UEL UECL EPL',
);
/** Clubs the Arabic press writes in Latin letters, with a prefix, also where the English sentence calls them something else. */
const CLUBS = words('ajax arsenal atalanta barcelona bayern benfica celtic chelsea everton feyenoord inter juventus lazio liverpool milan napoli porto rangers roma sevilla sporting valencia villarreal');
const PREFIX_AR = /^[وفبكل]{0,2}(?:ال|لل)?ـ*$/;
const ENDING: Record<string, RegExp> = { ka: /^(?:ი|ს|ის|მა|მ|ში|ზე|ით|ად|თან|სთან|დან|იდან|გან|ისგან|თვის|სთვის|ისთვის|სთან|სგან|სკენ|ც)$/u, ru: /^(?:а|у|е|ы|ом|ов|ам|ами|ах)$/u };
/** Quoted and bracketed text may be the foreign original: a slogan, a nickname, a title. */
const ORIGINAL = /«[^»]*»|„[^“”"]*[“”"]|“[^”]*”|"[^"]*"|\([^)]*\)|‘[^’]*’|(?<!(?!ـ)\p{L})'(?:[^']|'(?=\p{L}))*'(?!\p{L})/gu;
const WORD = /[\p{L}\p{M}]+/gu;
const LATIN_PHRASE = /(?<![\p{L}\p{M}])[\p{Script=Latin}\p{M}]+(?:(?:[’'-]|\s+)[\p{Script=Latin}\p{M}]+)*(?![\p{L}\p{M}])/gu;
/** Addresses and the name of a data source (moon42/match_results). */
const NOT_WORDS = /[\w.-]+\.(?:com|net|org|io)\b|\b[\w.-]+\/[\w.-]*_[\w./-]*|\d-on-\d/gi;
/** Terms the press leaves as they are: only where the English sentence has them too. The last ones in Greek only. */
const TERMS: ReadonlyArray<[term: RegExp, english: RegExp, lang?: string]> = [
  [/\bfair[ -]play\b/gi, /\bfair[ -]play\b/], [/\bhat[ -]?tricks?\b/gi, /\bhat[ -]?tricks?\b/], [/\bcum laude\b/gi, /\bcum laude\b/],
  [/\bfair catch\b/gi, /\bfair catch\b/, 'el'], [/\bfish and chips\b/gi, /\bfish and chips\b/, 'el'], [/\bjuniors\b/gi, /\bjuniors?\b/, 'el'],
  [/(?<=\d )(?:not out|runs)\b/gi, /\d+(?: not out|[ -]runs?)\b/, 'el'],
];

/** A broken letter or a sign nobody sees. Arabic needs some of them to join and to turn its words. */
const HIDDEN = /[\p{Cc}\u00AD\u200B\u2028-\u202E\u2060-\u2064\uFEFF\uFFFD]/u;
const HIDDEN_OUTSIDE_ARABIC = /[\u200C-\u200F]/u;
/** Letters of the right alphabet that the language does not use. */
const NOT_USED: Record<string, RegExp> = { ru: /(?![а-яё])\p{Script=Cyrillic}/iu, ka: /[\u10A0-\u10C5\u10F1-\u10FF]/u };
/**
 * Never right in the languages with letters of their own (German has Schlussspiel). But Russian has длинношеее, Arabic a verb on
 * ت with the ت of its ending (شتتت), and a foreign name that stands by itself may bring them along, when its English has the sounds.
 */
const THREE_TIMES = /(\p{L})\1\1/iu;
const MAY_BE_THREE: ReadonlyArray<[threeTimes: RegExp, english?: RegExp]> = [[/шеее(?!\p{L})/iu], [/(?<!\p{L})[وف]?[شفب]تتت/u], [/яяя/iu, /ääj/], [/ييي/u, /ill[eo]/], [/ووو/u, /owo/]];
const threeTimes = (w: string, english: string): boolean =>
  THREE_TIMES.test(MAY_BE_THREE.reduce((left, [three, sounds]) => (!sounds || (sounds.test(english) && english.trim().split(' ').length <= 3) ? left.replace(three, '') : left), w));
/** A cry is one letter and stands alone: Шшш! */
const CRY = /^\P{L}*(\p{L})\1+\P{L}*$/iu;
/** Signs and letters that are wrong wherever they stand; quotes make no difference. */
const spoiled = (text: string, lang: string, english: string): string[] => text.split(' ').filter((w) => !english.includes(w.toLowerCase()) && (
  HIDDEN.test(w) || (lang !== 'ar' && HIDDEN_OUTSIDE_ARABIC.test(w)) || NOT_USED[lang]?.test(w)
  || (OWN[lang] && threeTimes(w, english) && !(CRY.test(text) && OWN[lang].test(text)) && !/III|СССР|ააა|σσς/.test(w) && !THREE_TIMES.test(english))));

/** The round of a cup in English: translators into languages with Latin letters left it in the titles of matches. */
const ROUND = /\b(?:semi|quarter)-?finals\b|\b(?:1st|2nd) leg\b/giu;

/** "Mbappé" and "Mbappe" are one name. */
const bare = (w: string): string => w.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
const wordsOf = (s: string): string[] => s.normalize('NFC').match(WORD) ?? [];

/** Words a person passed after a false stop (`words.allowed` in harness.policies), in every language. */
let passed: ReadonlySet<string> = new Set();
export const allowWords = (list: unknown): void => { passed = new Set((Array.isArray(list) ? list : []).filter((w) => typeof w === 'string').map((w: string) => w.normalize('NFC').toLowerCase())); };

/** Letters of two alphabets inside one word. */
const mixed = (w: string): boolean => (LATIN.test(w) && strange(w)) || Object.values(OWN).filter((letters) => letters.test(w)).length > 1;
/** A known abbreviation with the language's own ending. In Arabic also a name of the English line or a known club: "and", "for", "in" and "the" are written onto the next word. */
function glued(w: string, lang: string, english: ReadonlySet<string>): boolean {
  const latin = w.replace(/[^\p{Script=Latin}]/gu, '');
  if (lang === 'ar') return w.endsWith(latin) && PREFIX_AR.test(w.slice(0, -latin.length).replace(/\p{M}/gu, ''))
    && (ANYWHERE.has(latin) || (/^\p{Lu}/u.test(latin) && (latin.length === 1 || SHORT.has(latin) || english.has(latin.toLowerCase()) || [...english].some((e) => bare(e) === bare(latin.toLowerCase())) || CLUBS.has(latin.toLowerCase()))));
  return w.startsWith(latin) && SHORT.has(latin) && Boolean(ENDING[lang]?.test(w.slice(latin.length)));
}

/** The broken words of one text, as often as they stand in it. The English line shows which foreign words belong there; it is read by itself as `en`. */
export function everyBrokenWord(text: string, lang: string, en = ''): string[] {
  const own = OWN[lang];
  const mine = text.replace(/\r?\n/g, ' ').normalize('NFC');
  const english = lang === 'en' ? '' : en.replace(/\r?\n/g, ' ').normalize('NFC').toLowerCase();
  const inEnglish = new Set(wordsOf(english));
  const all = wordsOf(mine);
  // A broken English word is just as broken where it was copied.
  const broken = all.filter((w) => mixed(w) && !glued(w, lang, inEnglish));
  if (lang === 'en' || mine.trim().toLowerCase() !== english.trim()) broken.push(...spoiled(mine, lang, english));
  if (lang !== 'en' && mine.trim().toLowerCase() !== english.trim()) broken.push(...all.filter((w) => !mixed(w) && !inEnglish.has(w.toLowerCase()) && strange(w, own)));
  if (lang !== 'en') broken.push(...(mine.match(ROUND) ?? []));
  if (own?.test(mine)) {
    const left = (part: string, quoted: boolean) => {
      for (const { 0: phrase, index } of part.matchAll(LATIN_PHRASE)) {
        // A name in Latin letters is whole: FC Lunara am See. An ending the question is about: "-inho".
        if (/\p{Lu}/u.test(phrase) || (part[index - 1] === '-' && english.includes(`-${phrase.toLowerCase()}`))) continue;
        if (quoted && english.includes(phrase.toLowerCase())) continue;
        broken.push(...wordsOf(phrase).filter((w) => /^\p{Ll}{2,}$/u.test(w) && !ANYWHERE.has(w) && !PRESS[lang]?.has(w)));
      }
    };
    const plain = mine.replace(ORIGINAL, ' | ').replace(NOT_WORDS, ' ');
    left(TERMS.reduce((text, [term, there, only]) => ((!only || only === lang) && there.test(english) ? text.replace(term, ' ') : text), plain), false);
    for (const [part] of mine.matchAll(ORIGINAL)) left(part, true);
  }
  return broken.filter((w) => !passed.has(w.toLowerCase()));
}
/** Each of them once. */
export const brokenWords = (text: string, lang: string, en = ''): string[] => [...new Set(everyBrokenWord(text, lang, en))];

export const BROKEN_NOTE = 'not a word of the language';
/** What is said to a person or an agent about them. */
export const brokenNote = (words: readonly string[]): string =>
  `${BROKEN_NOTE}: ${[...new Set(words)].slice(0, 5).map((w) => `"${w}"`).join(', ')} (letters of another alphabet, or a foreign word left in the sentence)`;

/** The broken words of every translated text inside a question, a day or a pool entry, with the place of each. */
export function brokenTexts(node: unknown, path = '', look = brokenWords): Array<{ path: string; words: string[] }> {
  if (Array.isArray(node)) return node.flatMap((n, i) => brokenTexts(n, `${path}[${i}]`, look));
  if (typeof node !== 'object' || node === null) return [];
  const map = node as Record<string, unknown>;
  const english = typeof map.en === 'string' ? map.en : null;
  return Object.entries(map).flatMap(([key, value]) => {
    const at = path ? `${path}.${key}` : key;
    if (english === null || typeof value !== 'string' || !/^[a-z]{2}$/.test(key)) return brokenTexts(value, at, look);
    const words = look(value, key, english);
    return words.length ? [{ path: at, words }] : [];
  });
}
