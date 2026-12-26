import { foldLatin } from '../../lib/latin-fold.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// Whether the answers of a goal say the same in every language as in English. The fact check reads only the English ones,
// and most players read another. No model is asked. The answer that counts as right (and the title) is taken apart into
// scorer, side, side and year, and each part has to be a name we have stored for that man or side in that language, letter
// by letter; without a stored name it waits for a person. Only the wrong answers are compared by ear.

type Locale = (typeof ROOM_LOCALES)[number];
const textOf = (texts: unknown, locale: string): string => { const t = (texts as Record<string, unknown> | null | undefined)?.[locale]; return typeof t === 'string' ? t.trim() : ''; };
/** Lower-case, without accents, one space between words; every alphabet stays. */
export const simple = (s: string): string => foldLatin(s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const OTHER_LETTERS: readonly Locale[] = ['ka', 'ru', 'el', 'ar'];

const SOUNDS = new Map(Object.entries({
  a: 'аэяαაا', b: 'бბب', v: 'вβვڤ', g: 'гγგღغگ', d: 'дδდدذض', e: 'еεე', j: 'жჟჯجژ', z: 'зζზزظ', i: 'иыйηιიيی', k: 'кκკქყقكک', l: 'лλლل', m: 'мμმم', n: 'нνნن', o: 'оωοო', p: 'пπპფپ',
  r: 'рρრر', s: 'сцчшщσსშჩცძწჭسشصچ', t: 'тτθთტتثط', u: 'уюυუو', f: 'фφف', h: 'хχხჰحخه', ks: 'ξ', ps: 'ψ',
}).flatMap(([latin, letters]) => [...letters].map((c) => [c, latin] as const)));
/** The ways to say a Latin name: as in English; with g and x soft, w as v and a breathed ch; with a silent j and x and a hard sch; with ll as y. */
const WAYS: ReadonlyArray<(word: string) => string> = [
  (w) => w, (w) => w.replace(/g(?=[eiy])|^x/g, 'j').replace(/w/g, 'v').replace(/kh|ch$/g, 'h'), (w) => w.replace(/sch/g, 'sk').replace(/j|^x/g, 'y'), (w) => w.replace(/ll/g, 'y'),
];
/** The consonants of a word as an ear groups them (Arabic writes no short vowels and has no p or v). */
function sound(word: string): string {
  const said = word.replace(/^μπ|μπ$/g, 'b').replace(/^ντ|ντ$/g, 'd').replace(/γκ/g, 'g').replace(/γι(?=[αεου])/g, 'i').replace(/τζ|дж/g, 'j').replace(/[^a-z0-9]/g, (c) => SOUNDS.get(c) ?? '');
  return said.replace(/sch|tch|ch|sh|cz|c(?=[eiy])/g, 's').replace(/ph/g, 'p').replace(/x/g, 'ks').replace(/[zj]/g, 's').replace(/[bfv]/g, 'p').replace(/d/g, 't').replace(/[cgq]/g, 'k').replace(/(.)\1+/g, '$1').replace(/[aeiouywh]/g, '');
}

/** 0 to 1: how alike two words are. `ending`: what may follow in the second without counting. */
function alike(a: string, b: string, ending: RegExp | null): number {
  if (!a) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return Math.max(0, 1 - Math.min(...row.map((edits, j) => edits + (ending?.test(b.slice(j)) ? 0 : b.length - j))) / a.length);
}
const CASE_SOUND = /^(stn|tn|[stm])?$/;
const CASE_LETTERS = /^\p{L}{0,4}$/u;

const partsOf = (s: string) => simple(s.replace(/&/g, ' and ')).split(' ').filter(Boolean);
/** How well one word of a name is found in a text of this language. */
function found(word: string, text: readonly string[], locale: Locale): number {
  if (!OTHER_LETTERS.includes(locale)) return Math.max(0, ...text.map((w) => alike(word, w, null)));
  if (/^\d+$/.test(word)) return text.includes(word) ? 1 : 0;
  // Greek writes d and b as nt and mp, also where they are nt and mp.
  const heard = text.flatMap((w) => (/ντ|μπ/.test(w) ? [sound(w), sound(w.replace(/ντ/g, 'δ').replace(/μπ/g, 'β'))] : [sound(w)]));
  return Math.max(0, ...WAYS.map((say) => sound(say(word))).flatMap((a) => heard.map((w) => alike(a, w, CASE_SOUND))));
}
/** Alike enough to be the same word: a name in another alphabet is only heard. */
const enough = (value: number, locale: Locale) => value > (OTHER_LETTERS.includes(locale) ? 0.6 : 0.75);
/** Whether a text of this language has this name in it, or only the surname when the text says no more. */
function names(name: string, text: string, locale: Locale): boolean {
  const there = partsOf(text);
  const words = partsOf(name);
  if (there.length < 2) return there.length > 0 && words.length > 0 && enough(found(words.at(-1)!, there, locale), locale);
  const long = words.filter((w) => w.length > 2);
  const each = (long.length ? long : words).map((w) => found(w, there, locale));
  // Two brothers share the longer half of their name.
  return each.length > 0 && each.every((v) => v >= 0.5) && enough(each.reduce((n, v) => n + v, 0) / each.length, locale);
}
/** The same as a number, to see which of several it is most like. */
function likeness(name: string, text: string, locale: Locale): number {
  const [words, there] = [partsOf(name).filter((w) => w.length > 1), partsOf(text)];
  const all = words.reduce((n, w) => n + w.length, 0);
  return all ? words.reduce((n, w) => n + w.length * found(w, there, locale), 0) / all : 0;
}

/** Countries that football has and Node's list of regions has not, or not by the name people use. es, ka, tr, ru, pt, de, fr, el, it, id, ar. */
const ORDER: readonly Locale[] = ['es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const COUNTRIES: Readonly<Record<string, string>> = {
  england: 'Inglaterra|ინგლისი|İngiltere|Англия|Inglaterra|England|Angleterre|Αγγλία|Inghilterra|Inggris|إنجلترا',
  scotland: 'Escocia|შოტლანდია|İskoçya|Шотландия|Escócia|Schottland|Écosse|Σκωτία|Scozia|Skotlandia|اسكتلندا',
  wales: 'Gales|უელსი|Galler|Уэльс|Gales|Wales|Galles|Ουαλία|Galles|Wales|ويلز',
  'northern ireland': 'Irlanda del Norte|ჩრდილოეთ ირლანდია|Kuzey İrlanda|Северная Ирландия|Irlanda do Norte|Nordirland|Irlande du Nord|Βόρεια Ιρλανδία|Irlanda del Nord|Irlandia Utara|أيرلندا الشمالية',
  netherlands: 'Holanda|ჰოლანდია|Hollanda|Голландия|Holanda|Holland|Hollande|Ολλανδία|Olanda|Belanda|هولندا',
  'soviet union': 'Unión Soviética/URSS|საბჭოთა კავშირი/სსრკ|Sovyetler Birliği/SSCB|Советский Союз/СССР|União Soviética/URSS|Sowjetunion/UdSSR|Union soviétique/URSS|Σοβιετική Ένωση/ΕΣΣΔ|Unione Sovietica/URSS|Uni Soviet|الاتحاد السوفيتي',
  'west germany': 'Alemania Occidental/Alemania Federal|დასავლეთ გერმანია|Batı Almanya|Западная Германия/ФРГ|Alemanha Ocidental|Westdeutschland/BR Deutschland|Allemagne de l’Ouest/RFA|Δυτική Γερμανία|Germania Ovest|Jerman Barat|ألمانيا الغربية',
  czechoslovakia: 'Checoslovaquia|ჩეხოსლოვაკია|Çekoslovakya|Чехословакия|Tchecoslováquia/Checoslováquia|Tschechoslowakei|Tchécoslovaquie|Τσεχοσλοβακία|Cecoslovacchia|Cekoslowakia/Cekoslovakia|تشيكوسلوفاكيا',
  yugoslavia: 'Yugoslavia|იუგოსლავია|Yugoslavya|Югославия|Iugoslávia/Jugoslávia|Jugoslawien|Yougoslavie|Γιουγκοσλαβία|Jugoslavia|Yugoslavia|يوغوسلافيا',
  'serbia and montenegro': 'Serbia y Montenegro|სერბეთი და მონტენეგრო/სერბია და მონტენეგრო/სერბეთი და ჩერნოგორია|Sırbistan Karadağ/Sırbistan ve Karadağ|Сербия и Черногория|Sérvia e Montenegro|Serbien und Montenegro|Serbie Monténégro/Serbie et Monténégro|Σερβία και Μαυροβούνιο|Serbia e Montenegro|Serbia Montenegro/Serbia dan Montenegro|صربيا والجبل الأسود',
  'united states': 'EE UU/Estados Unidos|აშშ|ABD|США|EUA/Estados Unidos|USA|États-Unis/USA|ΗΠΑ|Stati Uniti/USA|AS/Amerika Serikat|الولايات المتحدة/أمريكا',
  czechia: 'República Checa|ჩეხეთი|Çek Cumhuriyeti|Чехия|República Tcheca/República Checa/Tchéquia|Tschechien|République tchèque|Τσεχία|Repubblica Ceca|Republik Ceko|التشيك',
  'south korea': 'Corea del Sur|სამხრეთ კორეა|Güney Kore|Южная Корея|Coreia do Sul|Südkorea|Corée du Sud|Νότια Κορέα|Corea del Sud|Korea Selatan|كوريا الجنوبية',
  'south africa': 'Sudáfrica|სამხრეთ აფრიკა|Güney Afrika|ЮАР/Южная Африка|África do Sul|Südafrika|Afrique du Sud|Νότια Αφρική|Sudafrica|Afrika Selatan|جنوب أفريقيا',
  'saudi arabia': 'Arabia Saudí/Arabia Saudita|საუდის არაბეთი|Suudi Arabistan|Саудовская Аравия|Arábia Saudita|Saudi-Arabien|Arabie saoudite|Σαουδική Αραβία|Arabia Saudita|Arab Saudi|السعودية',
};
const SAME: Readonly<Record<string, string>> = { ussr: 'soviet union', usa: 'united states', 'united states of america': 'united states', 'czech republic': 'czechia', holland: 'netherlands', turkiye: 'turkey', 'korea republic': 'south korea' };
const regions = new Map<string, string>();
const lists = new Map<string, Intl.DisplayNames>();
function regionNames(locale: string): Intl.DisplayNames {
  const list = lists.get(locale) ?? new Intl.DisplayNames([locale], { type: 'region' });
  lists.set(locale, list);
  return list;
}
function regionOf(country: string): string | undefined {
  if (!regions.size) {
    const list = regionNames('en');
    for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') { const name = list.of(a + b); if (name && name !== a + b && !regions.has(simple(name))) regions.set(simple(name), a + b); }
    regions.set('turkey', 'TR');
  }
  return regions.get(country);
}
/** What this country is called in a language; empty when it is no country. */
function countryIn(name: string, locale: Locale): string[] {
  const plain = partsOf(name).join(' ');
  const country = SAME[plain] ?? plain;
  const region = regionOf(country);
  const own = COUNTRIES[country]?.split('|')[ORDER.indexOf(locale)]?.split('/') ?? [];
  return [...own, ...(region ? [regionNames(locale).of(region) ?? ''] : [])].filter(Boolean);
}
/** Whether a text of this language names this side of a match: a country as it is called there, a club by one of its names. */
function side(called: readonly string[], text: string, locale: Locale): boolean {
  const there = partsOf(text);
  const ending = OTHER_LETTERS.includes(locale) ? CASE_LETTERS : null;
  const asCountry = called.flatMap((name) => countryIn(name, locale));
  if (asCountry.length) return asCountry.some((name) => partsOf(name).filter((w) => w.length > 1).every((w) => there.some((t) => alike(w, t, ending) > 0.75)));
  return called.some((name) => names(name, text, locale) || partsOf(name).every((w) => there.some((t) => alike(w, t, ending) > 0.85)));
}

/** An answer or a title reads “scorer — match, year”. */
export function cut(text: string): { name: string; match: string } {
  const [name = '', ...rest] = text.split(/\s[—–-]\s/);
  return { name, match: rest.join(' — ') || name };
}
/** The two sides of “A vs B, Cup final”; null when it does not name two. */
export function sidesOf(match: string): [string, string] | null {
  const two = match.split(/[,(]/)[0]!.split(/\s+vs?\.?\s+/i).map((t) => t.trim());
  return two.length === 2 && two.every(Boolean) ? [two[0]!, two[1]!] : null;
}
/** The years a line names, also as '88. */
export const yearsIn = (text: string): number[] => [...text.matchAll(/(?<!\d)(?:19|20)\d{2}(?!\d)|['’‘](\d{2})(?!\d)/g)].map((m) => (m[1] ? Number(m[1]) + (Number(m[1]) < 40 ? 2000 : 1900) : Number(m[0])));
/** Whether a translation names these years and no other; some leave out the ’ of ’88. */
const yearsSaid = (years: readonly number[], text: string) => years.every((y) => new RegExp(`(?<!\\d)(?:${y}|${String(y).slice(2)})(?!\\d)`).test(text)) && yearsIn(text).every((y) => years.includes(y));

/** The names we have stored for a man or a side: `latin` counts in every language, the others only in their own. */
export type Named = Readonly<Partial<Record<Locale | 'latin', readonly string[]>>>;
/** Letter by letter, but for case, accents and signs. */
const key = (s: string) => simple(s.replace(/&/g, ' '));
const keysOf = (who: Named, l: Locale) => new Set([...(who.latin ?? []), ...(who[l] ?? [])].map(key).filter(Boolean));
const sideKeys = (who: Named, l: Locale) => new Set([...keysOf(who, l), ...(who.latin ?? []).flatMap((n) => countryIn(n, l)).map(key).filter(Boolean)]);

const DASH = /\s+(?:[-–—]|vs?\.?)\s+/i;
/** What stands between the two sides, with the article after it. */
const BETWEEN: Readonly<Record<Locale, RegExp>> = {
  en: /\s+vs?\.?\s+/i, es: /\s+(?:contra(?:\s+(?:el|las?|los))?|vs?\.?)\s+/i, pt: /\s+(?:contra(?:\s+(?:as?|os?))?|x|vs?\.?)\s+/i, de: /\s+(?:gegen(?:\s+(?:die|den|das))?|vs?\.?)\s+/i,
  fr: /\s+(?:contre\s+(?:l['’]|(?:les?|la)\s+)?|vs?\.?\s+)/i, it: /\s+(?:contro\s+(?:l['’]|(?:la|le|il|lo|gli|i)\s+)?|vs?\.?\s+)/i, id: /\s+(?:melawan|lawan|vs?\.?)\s+/i, tr: DASH, ru: DASH, ka: DASH,
  el: /\s+(?:εναντίον(?:\s+(?:της|του|των))?|[-–—]|vs?\.?)\s+/i, ar: /\s+(?:ضد|أمام|[-–—]|vs?\.?)\s+/i,
};
type Case = 'as it is' | 'against' | 'with';
/** “A vs B” in the ways it can be cut. Georgian says “A B's against” and “A B-with”, so there every space may be the place. */
function cuts(head: string, l: Locale): Array<[string, string, Case]> {
  const two = head.split(BETWEEN[l]);
  if (two.length === 2) return [[two[0]!, two[1]!, l === 'el' ? 'against' : 'as it is']];
  if (l !== 'ka' || two.length > 2) return [];
  const against = /^(.+)\s+წინააღმდეგ$/.exec(head)?.[1];
  const words = (against ?? head).trim().split(/\s+/);
  return words.slice(1).map((_, i) => [words.slice(0, i + 1).join(' '), words.slice(i + 1).join(' '), against ? 'against' : 'with']);
}
/** The endings Greek and Georgian put on the second side, from its stored name; nothing else is let pass. */
const GREEK: ReadonlyArray<readonly [RegExp, string]> = [[/(?<=[αηω])$/, 'σ'], [/(?:οσ|ο)$/, 'ου'], [/ι$/, 'ιου'], [/(?:εσ|οι)$/, 'ων'], [/(?<=[αη])σ$/, '']];
function inCase(stored: string, text: string, how: Case, l: Locale): boolean {
  if (stored === text) return l !== 'ka' || how === 'as it is';
  if (how === 'as it is') return false;
  const [a, b] = [stored.split(' '), text.split(' ')];
  if (l === 'el') return a.length === b.length && a.every((w, i) => w === b[i] || GREEK.some(([end, put]) => end.test(w) && w.replace(end, put) === b[i]));
  const vowel = /[აეოუი]$/.test(stored);
  const stem = stored.slice(0, -1);
  const ends = how === 'with'
    ? [...(vowel ? [] : ['თან', ' თან', ' სთან']), 'სთან'].map((e) => stored + e).concat(stored.endsWith('ი') ? [`${stem}თან`, `${stem}სთან`] : [])
    : vowel ? [`${stored}ს`, ...(/[აეი]$/.test(stored) ? [`${stem}ის`] : [])] : [`${stored}ის`, `${stored} ის`];
  return ends.includes(text);
}
/** Whether “A vs B” are exactly these two sides, in this language and in either order. */
export function playedIn(match: string, home: Named, away: Named, l: Locale): boolean {
  const [h, a] = [sideKeys(home, l), sideKeys(away, l)];
  const second = (all: Set<string>, text: string, how: Case) => [...all].some((n) => inCase(n, key(text), how, l));
  const [sides = '', ...rest] = match.split(/[,،(]/);
  // The cup and the year may follow, but no other match.
  if (rest.some((t) => BETWEEN[l].test(` ${t} `))) return false;
  return cuts(sides.trim(), l).some(([one, two, how]) => (h.has(key(one)) && second(a, two, how)) || (a.has(key(one)) && second(h, two, how)));
}
/** Whether this is him by a whole name of his. A surname alone may be his brother's. */
export const isNamed = (text: string, who: Named, l: Locale): boolean => keysOf(who, l).has(key(text));
/** Whether a line names this year and no other, and no number that the English one has not. */
function onlyYear(year: number, text: string, english: string): boolean {
  // Russian calls the round of sixteen 1/8. Some leave out the ’ of ’88, which counts where the English line writes it so.
  const [years, known, there] = [yearsIn(text), numbersIn(english), numbersIn(text.replace(/(?<!\d)1\/(?:2|4|8|16)(?!\d)/g, ''))];
  const short = String(year).slice(2);
  return (years.length > 0 || (known.includes(short) && there.includes(short))) && years.every((y) => y === year) && there.every((n) => n === String(year) || n === short || known.includes(n));
}
const numbersIn = (text: string): string[] => text.match(/\p{Nd}+/gu) ?? [];

/** What our football database calls the goal. */
export interface Told { scorer: Named; home: Named; away: Named; year: number }
interface Option { text: Record<string, unknown>; is_correct: boolean }
const LANGUAGES = ROOM_LOCALES.filter((l) => l !== 'en');

/** Pure: what in this line is not exactly the goal; empty when each of its parts is. */
export function notTheGoal(texts: unknown, l: Locale, told: Told): Array<'scorer' | 'match' | 'year'> {
  const { name, match } = cut(textOf(texts, l));
  return [...(isNamed(name, told.scorer, l) ? [] : ['scorer' as const]), ...(playedIn(match, told.home, told.away, l) ? [] : ['match' as const]), ...(onlyYear(told.year, match, textOf(texts, 'en')) ? [] : ['year' as const])];
}
const PART = { scorer: 'the scorer', match: 'the two sides', year: 'the year' } as const;

/** Pure: where a language says something else than the English answers and title do. The right answer has to be the goal in every one of them, and no other may be it. */
export function languageFaults(title: unknown, options: readonly Option[], told: Told): string[] {
  const out: string[] = [];
  const called = (who: Named, l: Locale) => [...(who.latin ?? []), ...(who[l] ?? [])];
  const isHim = (text: string, l: Locale) => called(told.scorer, 'en').some((n) => names(n, text, l)) || isNamed(text, told.scorer, l);
  const isMatch = (text: string, l: Locale) => (side(called(told.home, 'en'), text, l) && side(called(told.away, 'en'), text, l)) || playedIn(text, told.home, told.away, l);
  const english = options.map((o) => { const { name, match } = cut(textOf(o.text, 'en')); return { name, sides: sidesOf(match) ?? [], years: yearsIn(match) }; });
  /** How much a text says the same as one of the English answers. */
  const same = (e: (typeof english)[number], text: string, l: Locale) => {
    const { name, match } = cut(text);
    return likeness(e.name, name, l) + e.sides.filter((s) => side([s], match, l)).length / 2 + (yearsSaid(e.years, match) ? 1 : 0);
  };
  for (const l of LANGUAGES) {
    for (const [what, texts] of [['title', title], ...options.filter((o) => o.is_correct).map((o) => ['right answer', o.text])] as Array<[string, unknown]>) {
      const not = notTheGoal(texts, l, told);
      if (not.length) out.push(`The ${what} in “${l}” is “${textOf(texts, l)}”; ${not.map((p) => PART[p]).join(' and ')} in it could not be shown to be this goal by a stored name`);
    }
    options.forEach((o, i) => {
      if (o.is_correct) return;
      const text = textOf(o.text, l);
      const { name, match } = cut(text);
      if (isHim(name, l) && isMatch(match, l) && (yearsSaid([told.year], match) || !yearsIn(match).length)) out.push(`“${text}” counts as wrong in “${l}”, and it is the same goal`);
      const mine = same(english[i]!, text, l);
      if (!text || likeness(english[i]!.name, name, l) <= 0.5 || !yearsSaid(english[i]!.years, match) || english.some((e, k) => k !== i && same(e, text, l) >= mine)) out.push(`“${text}” in “${l}” could not be shown to say the same as “${textOf(o.text, 'en')}”`);
    });
  }
  return out;
}

/** The one answer of the extra question that counts as right, and the names we have stored for it when it is a man. */
export interface Extra { answer: string; names: Named }
/** An answer that says nothing but a number. */
const COUNTED = /^(?:about|around|minutes?|seconds?|met(?:re|er)s?|yards?|goals?|years?|months?|st|nd|rd|th|[\s\d:.–-])+$/i;
/** Pure: whether the right answer of the extra question is that same one in every language, by its number or a stored name, and no other there is it. */
export function sameInAll(options: unknown, extra: Extra | null): boolean {
  const list = (Array.isArray(options) ? options : []) as Option[];
  const right = list.filter((o) => o?.is_correct === true);
  if (list.length < 2 || right.length !== 1) return false;
  const answer = textOf(right[0]!.text, 'en');
  const counted = /\d/.test(answer) && COUNTED.test(answer);
  const digits = (text: string) => numbersIn(text).join();
  return ROOM_LOCALES.every((l) => {
    const text = textOf(right[0]!.text, l);
    const stored = new Set([...(extra && key(extra.answer) === key(answer) ? keysOf(extra.names, l) : []), ...countryIn(answer, l).map(key)]);
    const is = (t: string) => (counted ? digits(t) === digits(answer) : stored.has(key(t)));
    return is(text) && list.every((o) => { const t = textOf(o?.text, l); return o === right[0] || (t !== '' && !is(t) && (counted || !names(answer, t, l))); });
  });
}
