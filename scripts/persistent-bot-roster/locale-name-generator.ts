/**
 * One nickname candidate for a bot of a given country, put together the way that country's real players put theirs
 * together (locale-patterns.json → nameTemplates, measured on prod):
 *
 *   - the template (lucas10 · Juan Perez · tomi · jperez · diegooo · jt) is drawn by how often real players use it;
 *   - the names come from the country's name pool, weighted by how many real players there use each one;
 *   - endings and beginnings (Tom→Tomi, Pedro→Pedrinho, Ali→Alibaba) are ones at least three players of the
 *     language group put on a name.
 *
 * Nothing else is invented: no football words, no made-up handles. Uniqueness is the caller's job.
 */

import type { LocalePool } from './locales/types.js';
import type { CountryNameTemplates, LocaleNameShape, NameTemplatePatterns, Weighted } from './locale-patterns.js';
import type { WeightedString } from './patterns.js';
import { chance, randInt, weightedPick, type Rng } from './prng.js';

export interface LocaleNameContext {
  rng: Rng;
  pool: LocalePool;
  country: string;
  shape: LocaleNameShape;
  names: NameTemplatePatterns;
  digitTokens: WeightedString[];
  /** The bot's template, drawn once so redraws after a taken name keep the measured template mix. */
  template: Template;
}

const MAX_LENGTH = 20;
/** A pool name no measured player uses still turns up now and then; female names start rarer (players are ~90% men). */
const UNSEEN_ROOT_WEIGHT = 1;
const UNSEEN_FEMALE_WEIGHT = 0.15;
/** Players of this country count this much more than the rest of its language group when weighting names. */
const COUNTRY_ROOT_FACTOR = 4;
/** Pseudo-count pulling a small country's template mix toward its language group, and a group's toward everyone. */
const TEMPLATE_PRIOR = 40;
/** A name never drops below three letters before an ending goes on. */
const MIN_STEM = 3;
/** "giovannaaaaaaaa" exists among real players but reads as a bot once several of them do it. */
const MAX_STRETCH = 4;
/** Numbers that read as sexual, hate or drug codes; never appended even though some real players use them. */
const BLOCKED_NUMBERS = new Set(['69', '88', '666', '420', '1488', '1312', '187', '6969']);
/**
 * Swear words and body parts an ending or beginning could spell once glued to a name (Turkish, Spanish, Portuguese,
 * English). The app moderator covers English and Georgian slurs; these catch the rest.
 */
const BLOCKED_FRAGMENTS = [
  'amk', 'sik', 'got', 'orospu', 'yarak', 'yarrak', 'puto', 'puta', 'pija', 'pito', 'verga', 'culo', 'mierd', 'cono',
  'porra', 'caralh', 'buceta', 'cu', 'fuck', 'shit', 'dick', 'cock', 'cum', 'sex', 'porn', 'nazi', 'pene', 'teta',
];
const BLOCKED_WHOLE = /amk|orospu|yarr?ak|puto|puta|verga|mierd|porra|caralh|buceta|fuck|shit|porn|nazi/;

/** Bare famous names: a fan handle may contain them only with decoration, never alone. */
const FAMOUS_MONONYMS = new Set([
  'messi', 'leomessi', 'ronaldo', 'cr7', 'neymar', 'neymarjr', 'mbappe', 'pele', 'maradona', 'zlatan', 'haaland',
  'vinijr', 'kaka', 'ronaldinho', 'lewandowski', 'salah', 'benzema', 'griezmann', 'modric', 'yamal', 'pedri', 'gavi',
  'dybala', 'ibrahimovic', 'bellingham', 'casemiro', 'chicharito', 'cavani', 'suarez', 'falcao', 'kroos', 'neuer',
  'buffon', 'totti', 'pirlo', 'maldini', 'iniesta', 'xavi', 'puyol', 'pique', 'ramos', 'zidane', 'henry', 'beckham',
  'rooney', 'gerrard', 'lampard', 'kane', 'saka', 'foden', 'rashford', 'pogba', 'hazard', 'firmino', 'alisson',
  'ederson', 'rodrygo', 'endrick', 'raphinha', 'guler', 'calhanoglu', 'chhetri', 'pulisic', 'valverde', 'lautaro',
  'dimaria', 'riquelme', 'tevez', 'aguero', 'ochoa', 'lozano', 'jimenez', 'alexis', 'vidal', 'bravo', 'arteta',
  'hamsik', 'cristiano', 'ancelotti', 'guardiola', 'mourinho', 'klopp', 'simeone', 'scaloni', 'bielsa',
]);

/** Real people's full names the generator must never produce, as letters only. */
const FAMOUS_FULL_NAMES = new Set([
  'lionelmessi', 'cristianoronaldo', 'luissuarez', 'angeldimaria', 'lautaromartinez', 'julianalvarez',
  'emilianomartinez', 'enzofernandez', 'alexismacallister', 'paulodybala', 'sergioaguero', 'carlostevez',
  'juanromanriquelme', 'gabrielbatistuta', 'diegomaradona', 'diegosimeone', 'lionelscaloni', 'marcelobielsa',
  'viniciusjunior', 'gabrieljesus', 'robertofirmino', 'thiagosilva', 'danialves', 'gabrielmartinelli', 'lucaspaqueta',
  'ardaguler', 'keremakturkoglu', 'hakancalhanoglu', 'cengizunder', 'burakyilmaz', 'ardaturan', 'hakansukur',
  'harrykane', 'judebellingham', 'marcusrashford', 'philfoden', 'bukayosaka', 'declanrice', 'waynerooney',
  'davidbeckham', 'stevengerrard', 'franklampard', 'thomasmuller', 'toniKroos', 'manuelneuer', 'jamalmusiala',
  'florianwirtz', 'kaihavertz', 'kylianmbappe', 'antoinegriezmann', 'paulpogba', 'karimbenzema', 'oliviergiroud',
  'thierryhenry', 'zinedinezidane', 'ousmanedembele', 'raoljimenez', 'raujimenez', 'guillermoochoa', 'hirvinglozano',
  'javierhernandez', 'jamesrodriguez', 'radamelfalcao', 'luisdiaz', 'juancuadrado', 'davidospina', 'alexissanchez',
  'arturovidal', 'claudiobravo', 'edinsoncavani', 'federicovalverde', 'darwinnunez', 'ronaldaraujo',
  'sergioramos', 'andresiniesta', 'xavihernandez', 'fernandotorres', 'davidvilla', 'ikercasillas', 'gerardpique',
  'carlespuyol', 'lamineyamal', 'pedrigonzalez', 'alvaromorata', 'rodrihernandez', 'sunilchhetri',
  'gianluigibuffon', 'francescototti', 'andreapirlo', 'paolomaldini', 'alessandrodelpiero', 'robertobaggio',
  'christianpulisic', 'landondonovan', 'clintdempsey', 'joaofelix', 'brunofernandes', 'bernardosilva', 'rubendias',
  'rafaelleao', 'diogojota', 'joaocancelo', 'pepeguardiola', 'carloancelotti', 'josemourinho', 'jurgenklopp',
].map((s) => s.toLowerCase()));

const TURKISH_ASCII: Record<string, string> = { ı: 'i', İ: 'I', ğ: 'g', Ğ: 'G', ş: 's', Ş: 'S', ß: 'ss' };

/** Drop diacritics the way people do when typing a handle (José → Jose, Gonçalo → Goncalo, Yiğit → Yigit, Groß → Gross). */
export function toAscii(s: string): string {
  return s
    .replace(/[ıİğĞşŞß]/g, (ch) => TURKISH_ASCII[ch] ?? ch)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .normalize('NFC');
}

const hasAccent = (s: string) => /[^\x00-\x7F]/.test(s);

function accentShare(pool: LocalePool): number {
  const roots = [...pool.firstNamesM, ...pool.firstNamesF, ...pool.surnames, ...pool.diminutives];
  return roots.filter(hasAccent).length / Math.max(1, roots.length);
}

const keepAccentCache = new WeakMap<LocalePool, Map<number, number>>();

/** P(keep a token's accents) so the realized share of accented names lands on the measured one. */
function keepAccentP(pool: LocalePool, measured: number): number {
  let byRate = keepAccentCache.get(pool);
  if (!byRate) keepAccentCache.set(pool, (byRate = new Map()));
  let p = byRate.get(measured);
  if (p === undefined) {
    const share = accentShare(pool);
    // Most names have several tokens; a little below the per-token ratio keeps the whole-name share on target.
    p = share > 0 ? Math.min(1, (measured / share) * 0.8) : 0;
    byRate.set(measured, p);
  }
  return p;
}

/** True when the candidate is a famous person's bare name or full name. */
export function isFamousName(candidate: string): boolean {
  const core = letters(candidate);
  const alphanumeric = toAscii(candidate).toLowerCase().replace(/[^a-z0-9]/g, '');
  return FAMOUS_MONONYMS.has(core) || FAMOUS_MONONYMS.has(alphanumeric) || FAMOUS_FULL_NAMES.has(core);
}

/** True when the letters alone spell a famous person's full name, decorated or not ("LionelMessi10"). */
export function isFamousFullName(candidate: string): boolean {
  return FAMOUS_FULL_NAMES.has(letters(candidate));
}

/** One part of a template: a name, a name with an ending/beginning, a stretched name, an initial or initials. */
type Slot =
  | { kind: 'name'; cls: 'F' | 'S' | 'D' }
  | { kind: 'suffixed'; cls: 'F' | 'S' | 'D' }
  | { kind: 'prefixed'; cls: 'F' | 'S' | 'D' }
  | { kind: 'stretched'; cls: 'F' | 'S' | 'D' }
  | { kind: 'initial' }
  | { kind: 'initials' };

export interface Template {
  key: string;
  /** Parts written together form one word ("jperez", "JuanPerez"); groups are separated by `sep`. */
  words: Slot[][];
  sep: string;
  digits: boolean;
  digitSep: string;
}

const SEPS = new Set([' ', '_', '.', '-']);

/** "F_S+#" → words [[F], [S+]] joined by "_" with digits; null for keys the generator cannot build. */
export function parseTemplate(key: string): Template | null {
  let body = key;
  let digits = false;
  let digitSep = '';
  if (body.endsWith('#')) {
    digits = true;
    body = body.slice(0, -1);
    if (SEPS.has(body.slice(-1))) { digitSep = body.slice(-1); body = body.slice(0, -1); }
  }
  const sepChar = [...body].find((ch) => SEPS.has(ch)) ?? '';
  const chunks = sepChar ? body.split(sepChar) : [body];
  const words: Slot[][] = [];
  for (const chunk of chunks) {
    const tokens = chunk.match(/I\*|\+?[FSD][+~]?|I/g);
    if (!tokens || tokens.join('') !== chunk) return null;
    words.push(tokens.map((t): Slot => {
      if (t === 'I*') return { kind: 'initials' };
      if (t === 'I') return { kind: 'initial' };
      const cls = t.replace(/[+~]/g, '') as 'F' | 'S' | 'D';
      if (t.startsWith('+')) return { kind: 'prefixed', cls };
      if (t.endsWith('+')) return { kind: 'suffixed', cls };
      if (t.endsWith('~')) return { kind: 'stretched', cls };
      return { kind: 'name', cls };
    }));
  }
  if (words.length === 0 || words.length > 2 || words.some((w) => w.length === 0 || w.length > 2)) return null;
  return { key, words, sep: sepChar, digits, digitSep };
}

function countsOf(stats: CountryNameTemplates[], pick: (c: CountryNameTemplates) => Weighted[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of stats) for (const w of pick(c)) m.set(w.value, (m.get(w.value) ?? 0) + w.weight);
  return m;
}

/** Country counts smoothed toward the language group, and the group toward every measured country. */
function smoothed(names: NameTemplatePatterns, country: string, pickList: (c: CountryNameTemplates) => Weighted[]): Map<string, number> {
  const group = names.languageGroup[country];
  const all = Object.values(names.countries);
  const inGroup = Object.entries(names.countries).filter(([c]) => names.languageGroup[c] === group).map(([, s]) => s);
  const global = countsOf(all, pickList);
  const grp = countsOf(inGroup, pickList);
  const own = countsOf(names.countries[country] ? [names.countries[country]!] : [], pickList);
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0) || 1;
  const nGlobal = total(global);
  const nGroup = total(grp);
  const nOwn = total(own);
  const out = new Map<string, number>();
  for (const key of global.keys()) {
    const pGroup = ((grp.get(key) ?? 0) + TEMPLATE_PRIOR * ((global.get(key) ?? 0) / nGlobal)) / (nGroup + TEMPLATE_PRIOR);
    out.set(key, ((own.get(key) ?? 0) + TEMPLATE_PRIOR * pGroup) / (nOwn + TEMPLATE_PRIOR));
  }
  return out;
}

interface CountryModel {
  templates: { items: Template[]; weights: number[] };
  roots: Record<'F' | 'S' | 'D', { items: string[]; weights: number[] }>;
  suffixes: { items: { suffix: string; trunc: number }[]; weights: number[] };
  prefixes: { items: string[]; weights: number[] };
  initialsLength: { items: number[]; weights: number[] };
  stretchExtra: { items: number[]; weights: number[] };
}

const models = new WeakMap<NameTemplatePatterns, Map<string, CountryModel>>();

const letters = (s: string) => toAscii(s).toLowerCase().replace(/[^a-z]/g, '');
const blockedFragment = (s: string) => BLOCKED_FRAGMENTS.some((f) => s.includes(f));

function rootTable(names: NameTemplatePatterns, country: string, cls: 'F' | 'S' | 'D', pool: LocalePool) {
  const group = names.languageGroup[country];
  const own = new Map((names.countries[country]?.roots[cls] ?? []).map((w) => [w.value, w.weight]));
  const grp = countsOf(Object.entries(names.countries).filter(([c]) => names.languageGroup[c] === group).map(([, s]) => s),
    (c) => c.roots[cls]);
  const source = cls === 'F' ? [...pool.firstNamesM, ...pool.firstNamesF] : cls === 'S' ? pool.surnames : pool.diminutives;
  const female = new Set(pool.firstNamesF);
  const items = [...new Set(source)];
  const weights = items.map((name) => {
    const key = letters(name);
    const unseen = female.has(name) && !pool.firstNamesM.includes(name) ? UNSEEN_FEMALE_WEIGHT : UNSEEN_ROOT_WEIGHT;
    return unseen + COUNTRY_ROOT_FACTOR * (own.get(key) ?? 0) + (grp.get(key) ?? 0);
  });
  return { items, weights };
}

function modelFor(names: NameTemplatePatterns, country: string, pool: LocalePool): CountryModel {
  let byCountry = models.get(names);
  if (!byCountry) models.set(names, (byCountry = new Map()));
  const cached = byCountry.get(country);
  if (cached) return cached;

  const own = names.countries[country];
  const group = names.groups[names.languageGroup[country] ?? ''] ?? { suffixes: [], prefixes: [] };
  const merge = (mine: Weighted[], shared: Weighted[]) => {
    const m = new Map<string, number>();
    for (const w of mine) m.set(w.value, (m.get(w.value) ?? 0) + COUNTRY_ROOT_FACTOR * w.weight);
    for (const w of shared) m.set(w.value, (m.get(w.value) ?? 0) + w.weight);
    return [...m].map(([value, weight]) => ({ value, weight }));
  };
  const allSuffixes = merge(own?.suffixes ?? [], group.suffixes)
    .map((w) => { const [suffix, trunc] = w.value.split('|'); return { suffix: suffix!, trunc: Number(trunc), weight: w.weight }; });
  // One letter on the end (juann, lucasy) is mostly a typo or a stretched letter, which has its own template.
  const suffixes = allSuffixes.filter((s) => s.suffix.length >= 2 && !blockedFragment(s.suffix));
  const prefixes = merge(own?.prefixes ?? [], group.prefixes).filter((w) => !blockedFragment(w.value));
  // Name-with-an-ending templates keep only the share of real endings the generator still uses.
  const suffixKept = allSuffixes.length === 0 ? 0
    : suffixes.reduce((n, s) => n + s.weight, 0) / allSuffixes.reduce((n, s) => n + s.weight, 0);

  const mix = smoothed(names, country, (c) => c.templates);
  const templates: Template[] = [];
  const weights: number[] = [];
  for (const [key, w] of mix) {
    const t = parseTemplate(key);
    if (!t) continue;
    const slots = t.words.flat();
    if (slots.some((s) => s.kind === 'suffixed') && suffixes.length === 0) continue;
    if (slots.some((s) => s.kind === 'prefixed') && prefixes.length === 0) continue;
    // Two runs of initials (DjjlMhy) cannot be told apart from keyboard mash.
    if (slots.filter((s) => s.kind === 'initials').length > 1) continue;
    templates.push(t);
    weights.push(slots.some((s) => s.kind === 'suffixed') ? w * suffixKept : w);
  }
  const numeric = (list: Weighted[]) => ({ items: list.map((w) => Number(w.value)), weights: list.map((w) => w.weight) });
  const initials = smoothed(names, country, (c) => c.initialsLength);
  const stretch = new Map([...smoothed(names, country, (c) => c.stretchExtra)].filter(([extra]) => Number(extra) <= MAX_STRETCH));
  const model: CountryModel = {
    templates: { items: templates, weights },
    roots: { F: rootTable(names, country, 'F', pool), S: rootTable(names, country, 'S', pool), D: rootTable(names, country, 'D', pool) },
    suffixes: { items: suffixes.map(({ suffix, trunc }) => ({ suffix, trunc })), weights: suffixes.map((s) => s.weight) },
    prefixes: { items: prefixes.map((p) => p.value), weights: prefixes.map((p) => p.weight) },
    initialsLength: numeric([...initials].map(([value, weight]) => ({ value, weight }))),
    stretchExtra: numeric([...stretch].map(([value, weight]) => ({ value, weight }))),
  };
  if (weights.reduce((a, b) => a + b, 0) <= 0) {
    throw new Error(`No usable name templates for ${country}`);
  }
  byCountry.set(country, model);
  return model;
}

/** The bot's template, drawn by how often this country's players use it. */
export function drawTemplate(rng: Rng, names: NameTemplatePatterns, country: string, pool: LocalePool): Template {
  const m = modelFor(names, country, pool);
  return weightedPick(rng, m.templates.items, m.templates.weights);
}

const draw = <T>(rng: Rng, t: { items: T[]; weights: number[] }) => weightedPick(rng, t.items, t.weights);

function root(rng: Rng, m: CountryModel, cls: 'F' | 'S' | 'D'): string {
  return draw(rng, m.roots[cls]);
}

/** One slot as text; only a plain name keeps the pool's spelling (José), the others are typed in ASCII. */
function fill(rng: Rng, m: CountryModel, slot: Slot): string | null {
  switch (slot.kind) {
    case 'name': return root(rng, m, slot.cls);
    case 'stretched': {
      const r = letters(root(rng, m, slot.cls));
      return r + r.slice(-1).repeat(draw(rng, m.stretchExtra));
    }
    case 'suffixed': {
      const r = letters(root(rng, m, slot.cls));
      const { suffix, trunc } = draw(rng, m.suffixes);
      const stem = r.slice(0, r.length - trunc);
      if (stem.length < MIN_STEM) return null;
      // Pedr+ito, Juan+ito, Carlos+zin; never Jua+ita (vowel meets vowel) or Pedr+to (a cut name meets a consonant).
      const vowelStart = /^[aeiouy]/.test(suffix);
      if (/[aeiouy]$/.test(stem) && vowelStart) return null;
      if (trunc > 0 && !vowelStart) return null;
      const word = stem + suffix;
      return word === r ? null : word;
    }
    case 'prefixed': {
      const p = draw(rng, m.prefixes);
      return p + letters(root(rng, m, slot.cls));
    }
    case 'initial': return letters(root(rng, m, 'F')).charAt(0);
    case 'initials': {
      const n = draw(rng, m.initialsLength);
      const parts = [root(rng, m, 'F'), ...(n >= 3 ? [root(rng, m, n === 3 && chance(rng, 0.5) ? 'S' : 'F')] : []),
        root(rng, m, 'S'), ...(n >= 4 ? [root(rng, m, 'S')] : [])];
      const text = parts.slice(0, n).map((x) => letters(x).charAt(0)).join('');
      // "aea" reads as a word, not as someone's initials.
      return (text.match(/[aeiouy]/g)?.length ?? 0) > 1 ? null : text;
    }
  }
}

function title(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function digitToken(rng: Rng, shape: LocaleNameShape, digitTokens: WeightedString[], attempt: number): string {
  if (chance(rng, shape.yearSuffix / Math.max(shape.digit, 0.01))) return String(randInt(rng, 1996, 2012));
  const allowed = digitTokens.filter((t) => !BLOCKED_NUMBERS.has(t.value));
  if (allowed.length > 0 && attempt < 10 && chance(rng, 0.85)) {
    return weightedPick(rng, allowed.map((t) => t.value), allowed.map((t) => t.weight));
  }
  const width = randInt(rng, 1, attempt >= 10 ? 4 : 2);
  const token = String(randInt(rng, 0, 10 ** width - 1));
  return BLOCKED_NUMBERS.has(token) ? `${token}0` : token;
}

/** Lower case / UPPER / Title per the country's measured casing; words written together keep inner capitals. */
function applyCase(rng: Rng, shape: LocaleNameShape, words: string[][], sep: string): string {
  const r = rng();
  const flat = words.map((w) => w.join('')).join(sep);
  if (r < shape.allLower) return flat.toLowerCase();
  if (r < shape.allLower + shape.allUpper && flat.length <= 10) return flat.toUpperCase();
  return words.map((w) => w.map((part, i) => (i > 0 && part.length === 1 ? part.toLowerCase() : title(part.toLowerCase()))).join('')).join(sep);
}

/** One candidate, or '' when the draw could not be built or spelled something blocked (the caller draws again). */
export function buildLocaleCandidate(ctx: LocaleNameContext, attempt: number): string {
  const { rng, pool, country, shape, names, digitTokens, template } = ctx;
  const m = modelFor(names, country, pool);
  const keepAccent = chance(rng, keepAccentP(pool, shape.accent));
  const words: string[][] = [];
  for (const word of template.words) {
    const parts: string[] = [];
    for (const slot of word) {
      const text = fill(rng, m, slot);
      if (!text) return '';
      // An ending, beginning or initials must not spell a swear word (plain pool names are curated).
      if (slot.kind !== 'name' && blockedFragment(letters(text))) return '';
      parts.push(keepAccent ? text : toAscii(text));
    }
    words.push(parts);
  }
  let name = applyCase(rng, shape, words, template.sep);
  if (FAMOUS_FULL_NAMES.has(letters(name)) || BLOCKED_WHOLE.test(letters(name))) return '';
  if (template.digits) name += `${template.digitSep}${digitToken(rng, shape, digitTokens, attempt)}`;
  return name.length > MAX_LENGTH ? '' : name;
}
