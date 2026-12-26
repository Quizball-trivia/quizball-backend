import { foldLatin } from '../../lib/latin-fold.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// Whether the answers of a goal say the same in every language as in English. The fact check reads only the English ones,
// and most players read another. No model is asked: numbers are compared as they stand, countries by the name they have in
// that language, everybody else by the letters, or by the sound where the alphabet is another one. What cannot be compared
// like that does not count as the same.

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
  'serbia and montenegro': 'Serbia y Montenegro|სერბეთი მონტენეგრო/სერბია მონტენეგრო/სერბეთი ჩერნოგორია|Sırbistan Karadağ|Сербия и Черногория|Sérvia e Montenegro|Serbien und Montenegro|Serbie Monténégro|Σερβία Μαυροβούνιο|Serbia e Montenegro|Serbia Montenegro|صربيا والجبل الأسود',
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

/** What our football database calls the goal. */
export interface Told { scorer: readonly string[]; home: readonly string[]; away: readonly string[]; year: number }
interface Option { text: Record<string, unknown>; is_correct: boolean }
const LANGUAGES = ROOM_LOCALES.filter((l) => l !== 'en');

/** Pure: where a language says something else than the English answers and title do. The right answer has to be the goal in every one of them, and no other may be it. */
export function languageFaults(title: unknown, options: readonly Option[], told: Told): string[] {
  const out: string[] = [];
  const isHim = (text: string, l: Locale) => told.scorer.some((n) => names(n, text, l));
  const isMatch = (text: string, l: Locale) => side(told.home, text, l) && side(told.away, text, l);
  const english = options.map((o) => { const { name, match } = cut(textOf(o.text, 'en')); return { name, sides: sidesOf(match) ?? [], years: yearsIn(match) }; });
  /** How much a text says the same as one of the English answers. */
  const same = (e: (typeof english)[number], text: string, l: Locale) => {
    const { name, match } = cut(text);
    return likeness(e.name, name, l) + e.sides.filter((s) => side([s], match, l)).length / 2 + (yearsSaid(e.years, match) ? 1 : 0);
  };
  for (const l of LANGUAGES) {
    for (const [what, text] of [['title', textOf(title, l)], ...options.filter((o) => o.is_correct).map((o) => ['right answer', textOf(o.text, l)])] as Array<[string, string]>) {
      const { name, match } = cut(text);
      if (!isHim(name, l) || !isMatch(match, l) || !yearsSaid([told.year], match)) out.push(`The ${what} in “${l}” is “${text}”; it could not be shown that this is the same goal`);
    }
    options.forEach((o, i) => {
      const text = textOf(o.text, l);
      const { name, match } = cut(text);
      if (!o.is_correct && isHim(name, l) && isMatch(match, l) && yearsSaid([told.year], match)) out.push(`“${text}” counts as wrong in “${l}”, and it is the same goal`);
      const mine = same(english[i]!, text, l);
      if (!text || likeness(english[i]!.name, name, l) <= 0.5 || !yearsSaid(english[i]!.years, match) || english.some((e, k) => k !== i && same(e, text, l) >= mine)) out.push(`“${text}” in “${l}” could not be shown to say the same as “${textOf(o.text, 'en')}”`);
    });
  }
  return out;
}

const numbers = (text: string) => (text.match(/\d+/g) ?? []).map(Number).sort((a, b) => a - b).join();
/** Pure: whether the answers of the extra question stand for the same in every language. One that has neither a name nor a number of its own can be told by the three others, two cannot. */
export function sameInAll(options: unknown): boolean {
  const list = (Array.isArray(options) ? options : []) as Option[];
  return list.length > 1 && LANGUAGES.every((l) => list.filter((o, i) => {
    const [text, english] = [textOf(o?.text, l), textOf(o?.text, 'en')];
    const mine = likeness(english, text, l);
    return !(text && numbers(text) === numbers(english) && (numbers(english) || enough(mine, l))
      && list.every((other, k) => k === i || numbers(textOf(other?.text, 'en')) !== numbers(text) || likeness(textOf(other?.text, 'en'), text, l) < mine - 0.15));
  }).length < 2);
}
