import { foldLatin } from '../../lib/latin-fold.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// Whether the answers of a goal say the same in every language as in English. The fact check reads only the English ones,
// and most players read another. No model is asked. The title and every answer, right or wrong, is taken apart into scorer,
// side, side and numbers, and each part has to be a name we have stored for that man or side in that language, letter by
// letter; without a stored name it waits for a person.

type Locale = (typeof ROOM_LOCALES)[number];
const textOf = (texts: unknown, locale: string): string => { const t = (texts as Record<string, unknown> | null | undefined)?.[locale]; return typeof t === 'string' ? t.trim() : ''; };
/** Lower-case, without accents, one space between words; every alphabet stays. */
export const simple = (s: string): string => foldLatin(s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const partsOf = (s: string) => simple(s.replace(/&/g, ' and ')).split(' ').filter(Boolean);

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
/** Whether “A vs B” are exactly these two sides, in this language and in either order; `ordered`: only in this one. */
export function playedIn(match: string, home: Named, away: Named, l: Locale, ordered = false): boolean {
  const [h, a] = [sideKeys(home, l), sideKeys(away, l)];
  const second = (all: Set<string>, text: string, how: Case) => [...all].some((n) => inCase(n, key(text), how, l));
  const [sides = '', ...rest] = match.split(/[,،(]/);
  // The cup and the year may follow, but no other match.
  if (rest.some((t) => BETWEEN[l].test(` ${t} `))) return false;
  return cuts(sides.trim(), l).some(([one, two, how]) => (h.has(key(one)) && second(a, two, how)) || (!ordered && a.has(key(one)) && second(h, two, how)));
}
/** Whether this is him by a whole name of his. A surname alone may be his brother's. */
export const isNamed = (text: string, who: Named, l: Locale): boolean => keysOf(who, l).has(key(text));
/** Whether a line names this year and no other. Some leave out the ’ of ’88, which counts where the English line writes it so. */
function onlyYear(year: number, text: string, english: string): boolean {
  const [years, short] = [yearsIn(text), String(year).slice(2)];
  return (years.length > 0 || (numbersIn(english).includes(short) && numbersIn(text).includes(short))) && years.every((y) => y === year);
}
const numbersIn = (text: string): string[] => text.match(/\p{Nd}+/gu) ?? [];
export const scoresIn = (text: string): string[] => [...text.matchAll(/(?<!\d|\d[-–/])(\d{1,2})\s?[-–:]\s?(\d{1,2})(?![-–/]?\d)/g)].map((m) => `${m[1]}-${m[2]}`);
/** Whether a line has the numbers of its English one, no more and no fewer. A year may be written short or in full; the round of sixteen and the third place are a word in some languages and a number in others. */
function sameNumbers(english: string, text: string): boolean {
  const said = text.replace(/(?<!\d)1\/(?:2|4|8|16)(?!\d)/g, '');
  const rounds = [...english.matchAll(/\bround of (\d+)\b/gi)].map((m) => m[1]!).concat(/\bthird[- ]place\b/i.test(english) ? ['3'] : []);
  const bare = (line: string) => { const all = numbersIn(line); for (const n of rounds) { const i = all.indexOf(n); if (i >= 0) all.splice(i, 1); } return all; };
  const [a, b] = [bare(english), bare(said)];
  const short = (all: readonly string[]) => all.map((n) => (n.length === 4 ? n.slice(2) : n.padStart(2, '0'))).sort().join();
  const full = new Set([...a, ...yearsIn(english).map(String), ...a.filter((n) => n.length === 4).flatMap((y) => a.filter((n) => n.length === 2).map((n) => y.slice(0, 2) + n))]);
  return short(a) === short(b) && b.every((n) => n.length !== 4 || full.has(n)) && scoresIn(english).join() === scoresIn(said).join();
}

/** The rounds of a cup, by what every language calls them once `simple` took its accents (also the hamza of نهائي). The first that fits: half of them have “final” in them. */
const ROUNDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['quarter', /quarter|cuarto|quarta|quarti|quarts? de|viertel|ceyrek|perempat|მეოთხედ|четверть|1 4 финал|προημιτελικ|ربع/], ['semi', /semi|halbfinal|demi|yari final|ნახევარ|полуфинал|1 2 финал|ημιτελικ|نصف/],
  ['sixteen', /(?:round of|last|son|των) 16|16 besar|دور ال.?16|octavo|oitava|achtel|huitieme|ottavi|მერვედ|1 8 финал|раунд (?:лучших )?16/], ['third', /third|tercer|terceir|terzo|troisieme|platz 3|dritte|ucuncu|ketiga|მესამე|треть|3η|τριτ|الثالث/],
  ['group', /group|grup|gironi|girone|ჯგუფ|групп|ομιλ|مجموعات/], ['final', /final|ფინალ|финал|τελικ|نهايي/],
];
/** Which round of a cup a line names; '' for none. */
const roundIn = (text: string): string => { const line = simple(text); return ROUNDS.find(([, called]) => called.test(line))?.[0] ?? ''; };

/** What our football database calls the goal. */
export interface Told {
  scorer: Named; home: Named; away: Named; year: number;
  /** The men and sides of the wrong answers, by what the English answer calls them. */
  others?: Readonly<Record<string, Named>>;
}
interface Option { text: Record<string, unknown>; is_correct: boolean }
const LANGUAGES = ROOM_LOCALES.filter((l) => l !== 'en');

/** Pure: what in this line is not exactly the goal; empty when each of its parts is. */
export function notTheGoal(texts: unknown, l: Locale, told: Told): Array<'scorer' | 'match' | 'year'> {
  const { name, match } = cut(textOf(texts, l));
  return [...(isNamed(name, told.scorer, l) ? [] : ['scorer' as const]), ...(playedIn(match, told.home, told.away, l) ? [] : ['match' as const]), ...(onlyYear(told.year, match, textOf(texts, 'en')) ? [] : ['year' as const])];
}
const PART = { scorer: 'the scorer', match: 'the two sides', year: 'the year', numbers: 'the numbers', round: 'the round' } as const;

/** The names stored for whoever an English answer calls so; null when there are none. A country is known by its own name. */
function storedFor(called: string, own: readonly Named[], told: Told): Named | null {
  const other = told.others && Object.hasOwn(told.others, called) ? told.others[called] : undefined;
  return own.find((who) => isNamed(called, who, 'en')) ?? (other && isNamed(called, other, 'en') ? other : countryIn(called, 'es').length ? { latin: [called] } : null);
}
/** Pure: what in a wrong answer is not exactly what its English line says. */
function notTheSame(texts: unknown, l: Locale, told: Told): Array<keyof typeof PART> {
  const [english, text] = [textOf(texts, 'en'), textOf(texts, l)];
  const [want, here] = [cut(english), cut(text)];
  const sides = sidesOf(want.match);
  const [home, away] = (sides ?? []).map((called) => storedFor(called, [told.home, told.away], told));
  const who = storedFor(want.name, [told.scorer], told);
  return [
    ...(who && isNamed(here.name, who, l) ? [] : ['scorer' as const]),
    // A score says which side is which.
    ...(home && away && playedIn(here.match, home, away, l, scoresIn(want.match).length > 0) ? [] : ['match' as const]),
    ...(sameNumbers(want.match, here.match) ? [] : ['numbers' as const]), ...(roundIn(want.match) === roundIn(here.match) ? [] : ['round' as const]),
  ];
}
/** Pure: whom an English line names that we have no stored name for: a slip there would be copied into every language. */
function unknownIn(english: string, told: Told): string[] {
  const { name, match } = cut(english);
  return [...(storedFor(name, [told.scorer], told) ? [] : [name]), ...(sidesOf(match) ?? []).filter((side) => !storedFor(side, [told.home, told.away], told))];
}

/** Pure: where a language says something else than the English answers and title do. The right answer has to be the goal in every one of them, and each of the others what its English line says. */
export function languageFaults(title: unknown, options: readonly Option[], told: Told): string[] {
  const out: string[] = [];
  const parts = (not: ReadonlyArray<keyof typeof PART>) => not.map((p) => PART[p]).join(' and ');
  const unknown = new Set(options.filter((o) => !o.is_correct).flatMap((o) => unknownIn(textOf(o.text, 'en'), told)));
  if (unknown.size) return [`We have no stored name for ${[...unknown].map((n) => `“${n}”`).join(', ')} in the wrong answers, so nobody can say that it is spelled right`];
  for (const l of LANGUAGES) {
    for (const [what, texts] of [['title', title], ...options.filter((o) => o.is_correct).map((o) => ['right answer', o.text])] as Array<[string, unknown]>) {
      const text = textOf(texts, l);
      const goal = notTheGoal(texts, l, told);
      // A line with another year has other numbers too: once is enough.
      const english = cut(textOf(texts, 'en')).match;
      const not: Array<keyof typeof PART> = goal.includes('year') || sameNumbers(english, cut(text).match) ? [...goal] : [...goal, 'numbers'];
      if (roundIn(english) !== roundIn(cut(text).match)) not.push('round');
      if (not.length) out.push(`The ${what} in “${l}” is “${text}”; ${parts(not)} in it could not be shown to be this goal by a stored name`);
    }
    for (const o of options) {
      if (o.is_correct) continue;
      const text = textOf(o.text, l);
      const not = notTheSame(o.text, l, told);
      if (not.length) out.push(`“${text}” in “${l}” could not be shown to say the same as “${textOf(o.text, 'en')}”: ${parts(not)}`);
      if (!notTheGoal(o.text, l, told).length) out.push(`“${text}” counts as wrong in “${l}”, and it is the same goal`);
    }
  }
  return out;
}
