import { foldArabic } from '../../../lib/arabic-fold.js';
import { editDistance } from '../../../lib/edit-distance.js';
import { foldLatin } from '../../../lib/latin-fold.js';
import { namesFootballer } from '../../name-reader/accepted-answer.js';
import { namedInPlace, nameList } from '../../name-reader/name-reader.js';
import { JUNIOR } from '../../name-reader/name-text.js';
import { currentFootballerNames, identityOf, namesSomeoneElseThan, type FootballerNames } from '../../footballers/footballers.names.js';

/**
 * The classic dailies' answer matching. The web has the same rules (`src/lib/answerMatching.ts`) for the sessions it
 * still judges itself, all but the ones that need every footballer's name, which only the server has. Keep them in step.
 */

const MIN_PREFIX_LENGTH = 3;

type MatchKind = 'exact' | 'wholeWord' | 'alias' | 'typo';
interface Match {
  kind: MatchKind;
  distance: number;
}

export function normalizeAnswer(value: string): string {
  return foldLatin(foldArabic(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase())
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function levenshtein(left: string, right: string): number {
  const matrix: number[][] = [];
  for (let row = 0; row <= right.length; row += 1) matrix[row] = [row];
  for (let column = 0; column <= left.length; column += 1) matrix[0][column] = column;
  for (let row = 1; row <= right.length; row += 1) {
    for (let column = 1; column <= left.length; column += 1) {
      matrix[row][column] = right[row - 1] === left[column - 1]
        ? matrix[row - 1][column - 1]
        : Math.min(matrix[row - 1][column - 1] + 1, matrix[row][column - 1] + 1, matrix[row - 1][column] + 1);
    }
  }
  return matrix[right.length][left.length];
}

function containsWholeWord(haystack: string, needle: string): boolean {
  if (haystack === needle) return true;
  if (haystack.startsWith(`${needle} `)) return true;
  if (haystack.endsWith(` ${needle}`)) return true;
  return haystack.includes(` ${needle} `);
}

const tokens = (value: string): string[] => value.split(' ').filter(Boolean);

const TOKEN_ALIASES = new Map([['man', 'manchester'], ['utd', 'united']]);
function tokensMatchByAlias(input: string, accepted: string): boolean {
  return input === accepted || TOKEN_ALIASES.get(input) === accepted || TOKEN_ALIASES.get(accepted) === input;
}

function hasTokenAliasMatch(input: string, accepted: string): boolean {
  const a = tokens(input);
  const b = tokens(accepted);
  if (a.length < 2 || a.length !== b.length) return false;
  return a.every((token, index) => tokensMatchByAlias(token, b[index]));
}

function maxTypoDistance(target: string): number {
  if (target.length < 5) return 0;
  return target.length > 6 ? 2 : 1;
}

function matchRank(kind: MatchKind): number {
  if (kind === 'exact') return 3;
  if (kind === 'wholeWord' || kind === 'alias') return 2;
  return 1;
}

function better(current: Match | null, next: Match): Match {
  if (!current) return next;
  const a = matchRank(current.kind);
  const b = matchRank(next.kind);
  if (a !== b) return b > a ? next : current;
  return next.distance < current.distance ? next : current;
}

function matchNormalized(input: string, accepted: string): Match | null {
  if (!accepted) return null;
  if (input === accepted) return { kind: 'exact', distance: 0 };
  if (containsWholeWord(accepted, input)) return { kind: 'wholeWord', distance: 0 };
  if (hasTokenAliasMatch(input, accepted)) return { kind: 'alias', distance: 0 };
  if (input.length < 4) return null;
  let best: Match | null = null;
  for (const target of [accepted, ...tokens(accepted)]) {
    const allowed = maxTypoDistance(target);
    if (allowed <= 0) continue;
    const distance = levenshtein(input, target);
    if (distance <= allowed) best = better(best, { kind: 'typo', distance });
  }
  return best;
}

function matchAccepted(input: string, accepted: string[]): Match | null {
  const normalized = normalizeAnswer(input);
  if (!normalized) return null;
  return accepted.reduce<Match | null>((best, answer) => {
    const match = matchNormalized(normalized, normalizeAnswer(answer));
    return match ? better(best, match) : best;
  }, null);
}

/** Name words that name nobody on their own, in the compared form. */
const PARTICLES = new Set([
  'de', 'di', 'da', 'do', 'dos', 'das', 'del', 'della', 'du', 'la', 'le', 'el', 'al', 'los', 'van', 'von', 'der', 'den', 'dem', 'ter', 'ten', 'bin', 'ben', 'mac', 'mc', 'st',
  'დე', 'დი', 'და', 'დოს', 'დას', 'დელ', 'დიუ', 'ლა', 'ლე', 'ელ', 'ალ', 'ვან', 'ფონ', 'დერ', 'დენ', 'დემ', 'ტერ', 'ტენ', 'ბინ', 'ბენ', 'მაკ',
  'де', 'да', 'ди', 'дос', 'дас', 'дель', 'ла', 'ле', 'эль', 'аль', 'ван', 'фон', 'дер', 'ден', 'тер', 'бин', 'бен', 'мак',
  'ντε', 'ντα', 'ντι', 'ντοσ', 'ντελ', 'λα', 'λε', 'ελ', 'αλ', 'βαν', 'φον', 'ντερ', 'ντεν', 'μπιν', 'μπεν', 'μακ', 'دي', 'دا', 'دو', 'فان', 'فون', 'بن', 'ال',
]);
/** "Junior", in Georgian also as normalizeName writes it. */
const SUFFIXES: ReadonlySet<string> = new Set([...JUNIOR, 'umtsrosi', 'zhuniori', 'zhunior', 'juniori']);

const joined = (text: string) => text.replace(/ /g, '');
const count = (map: Map<string, number>, word: string) => map.set(word, (map.get(word) ?? 0) + 1);

/**
 * How an answer may be named: its whole names, and every ending of one that starts at a surname or before it ("de
 * Quell", "Quell"). Lists hold a name both ways round ("Quell Taro de"), so a word is a surname when it ends whole
 * names at least as often as it opens them; `first` are the others that open or stand inside one.
 */
function namesOf(accepted: readonly string[]): { whole: Set<string>; endings: Set<string>; first: Set<string> } {
  const whole = new Set(accepted.filter(Boolean));
  // Up to the surname: without "Junior", the "de" of a turned name, or the last letter of "Quel'l".
  const names = [...whole].filter((name) => name.includes(' ')).map((name) => {
    const words = tokens(name);
    let end = words.length;
    while (end > 1 && (SUFFIXES.has(words[end - 1]) || PARTICLES.has(words[end - 1]) || words[end - 1].length === 1)) end -= 1;
    return { words, end };
  });
  const opens = new Map<string, number>();
  const ends = new Map<string, number>();
  for (const { words, end } of names) {
    if (end > 1) count(opens, words[0]);
    count(ends, words[end - 1]);
  }
  const isSurname = (word: string) => ends.has(word) && ends.get(word)! >= (opens.get(word) ?? 0);
  const endings = new Set<string>();
  const first = new Set<string>();
  for (const { words, end } of names) {
    for (const word of words.slice(0, end)) if (!PARTICLES.has(word) && !isSurname(word)) first.add(word);
    if (!isSurname(words[end - 1])) continue;
    for (let from = Math.min(1, end - 1); from < end; from += 1) endings.add(words.slice(from, end).join(' ')).add(words.slice(from).join(' '));
  }
  return { whole, endings, first };
}

export interface AnswerReading {
  names?: FootballerNames | null;
  normalize?: (value: string) => string;
  /** The question has said this text: one that is his only there gives nothing away any more. */
  said?: boolean;
  /** The answer's footballer, when the content knows him: a text listed as his only where he is an answer counts too. */
  footballerId?: string | null;
}

/** An id left behind when the answer was changed to another man must count for nothing: his name has to be one of the answer's. */
function stillHim(accepted: string[], names: FootballerNames, pid: string): boolean {
  const man = names.player?.(pid);
  if (!man) return false;
  const his = new Set(man.records ?? [pid]);
  // The whole names decide where there are any: two men often share a surname.
  const whole = accepted.filter((name) => name.trim().includes(' '));
  return (whole.length > 0 ? whole : accepted).some((name) => normalizeName(name) === normalizeName(man.name) || names.holders(name).some((id) => his.has(id)));
}

/** Asked when the other rules say no. Without his id two men of one name are nobody, so nothing is asked. */
function listedOnlyHere(input: string, accepted: string[], names: FootballerNames | null, pid: string | null | undefined): boolean {
  return !!pid && !!names && stillHim(accepted, names, pid) && namedInPlace(nameList([{ names: accepted, pid }], { people: true }), input, names).length > 0;
}

/**
 * A word that is not his surname still names the answer when he is known by it (a nickname), or when hardly anybody else
 * is brought to mind by it. False without the names of the footballers, or for a man not among them.
 */
function knownBy(names: FootballerNames | null, word: string, accepted: readonly string[]): boolean {
  const answer = names?.player && names.firstNamed ? identityOf(names, word, accepted) : new Set<string>();
  if (answer.size === 0) return false;
  const fameOf = (pid: string) => names!.player!(pid)?.fame ?? 0;
  if ([...answer].some((pid) => normalizeName(names!.player!(pid)?.game ?? '') === normalizeName(word))) return true;
  const others = (pids: readonly string[]) => pids.filter((pid) => !answer.has(pid));
  const namesakes = names!.firstNamed!(word);
  const rival = Math.max(0, ...others([...namesakes, ...names!.holders(word)]).map(fameOf));
  return namesakes.length > others(namesakes).length && rival <= Math.max(...[...answer].map(fameOf)) / 3;
}

/** The free-text check of Who Am I, Career Path, Football Logic and Missing XI. */
export function fuzzyMatchesAnswer(input: string, accepted: string[], reading: AnswerReading = {}): boolean {
  const names = reading.names === undefined ? currentFootballerNames() : reading.names;
  return matchesByRules(input, accepted, names, reading.normalize ?? normalizeAnswer) || namesFootballer(input, accepted, names, { only: !reading.said })
    || (!reading.said && listedOnlyHere(input, accepted, names, reading.footballerId));
}

function matchesByRules(input: string, accepted: string[], names: FootballerNames | null, normalize: (value: string) => string): boolean {
  const said = normalize(input);
  if (!said) return false;
  const { whole, endings, first } = namesOf(accepted.map(normalize));
  // What the content lists always counts, a first name too, and in Georgian letters as well.
  if (whole.has(said) || [...whole].some((name) => normalizeName(name) === normalizeName(said))) return true;
  const known = (word: string) => knownBy(names, word, accepted);
  if (first.has(said)) return known(said);
  const forms = [...whole, ...endings].map(joined);
  if (!PARTICLES.has(said)) {
    const bare = (name: string) => whole.has(name) || !name.includes(' ') || PARTICLES.has(tokens(name)[0]);
    if ([...whole, ...endings].some((name) => bare(name) && joined(name) === joined(said))) return true;
    // "Arlan Moss" of "Teo Arlan Moss" may be another man's whole name.
    if (forms.includes(joined(said))) return !namesSomeoneElseThan(names, input, () => accepted, { respace: true, knownOnly: true });
    if ([...whole].some((name) => hasTokenAliasMatch(said, name))) return true;
    // Two or more of his names ("Tarvin Oleg" of "Tarvin Oleg Quellbrook") that are not another man's.
    if (tokens(said).filter((word) => !PARTICLES.has(word)).length > 1 && [...whole].some((name) => containsWholeWord(name, said))) {
      return !namesSomeoneElseThan(names, input, () => accepted, { knownOnly: true });
    }
  }
  const typed = joined(said);
  if (typed.length < 4) return false;
  const close = (form: string) => editDistance(typed, form) <= maxTypoDistance(form);
  if (!forms.some(close) && ![...first].some((word) => close(word) && known(word))) return false;
  // A slip is not forgiven when the text, as typed, is the name of another footballer people know.
  return !namesSomeoneElseThan(names, input, () => accepted, { person: true, respace: true, knownOnly: true });
}

function hasPrefixMatch(accepted: string[], normalizedInput: string): boolean {
  return accepted.some((answer) => {
    const normalized = normalizeAnswer(answer);
    if (!normalized) return false;
    return normalized.startsWith(normalizedInput) || tokens(normalized).some((token) => token.startsWith(normalizedInput));
  });
}

export interface CountdownGroup {
  id: string;
  acceptedAnswers: string[];
}

/** Countdown: the one answer group a guess names (strongest match kind wins; ambiguity names none), unless found. */
export function countdownMatch(input: string, groups: CountdownGroup[], found: string[]): string | null {
  const normalized = normalizeAnswer(input);
  if (!normalized) return null;
  const foundSet = new Set(found);
  const candidates = groups
    .map((group) => ({ group, match: matchAccepted(input, group.acceptedAnswers) }))
    .filter((entry): entry is { group: CountdownGroup; match: Match } => entry.match !== null);
  for (const kind of ['exact', 'wholeWord', 'alias', 'typo'] satisfies MatchKind[]) {
    const ofKind = candidates.filter((candidate) => candidate.match.kind === kind);
    if (ofKind.length === 0) continue;
    // It names an answer already found, typed again: that is no slip in another one.
    if (kind === 'typo' && ofKind.length < candidates.length) return null;
    if (new Set(ofKind.map((candidate) => candidate.group.id)).size !== 1) return null;
    const id = ofKind[0].group.id;
    if (!foundSet.has(id)) return id;
  }
  if (normalized.length < MIN_PREFIX_LENGTH) return null;
  const prefix = groups.filter((group) => hasPrefixMatch(group.acceptedAnswers, normalized));
  if (prefix.length !== 1) return null;
  return foundSet.has(prefix[0].id) ? null : prefix[0].id;
}

const GEORGIAN_TO_LATIN: Record<string, string> = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i',
  კ: 'k', ლ: 'l', მ: 'm', ნ: 'n', ო: 'o', პ: 'p', ჟ: 'zh', რ: 'r', ს: 's',
  ტ: 't', უ: 'u', ფ: 'p', ქ: 'k', ღ: 'gh', ყ: 'q', შ: 'sh', ჩ: 'ch', ც: 'ts',
  ძ: 'dz', წ: 'ts', ჭ: 'ch', ხ: 'kh', ჯ: 'j', ჰ: 'h',
};

function normalizeName(value: string): string {
  let out = '';
  for (const ch of value) out += GEORGIAN_TO_LATIN[ch.toLowerCase()] ?? ch;
  return normalizeAnswer(out.replace(/ı/g, 'i').replace(/İ/g, 'i'));
}

/** Small words that open a nickname in one language and not in another ("the", "el"): no reason to read it as unseen. */
const ARTICLES = new Set(['the', 'el', 'la', 'il', 'lo', 'le', 'los', 'las', 'o', 'a', 'os', 'as', 'der', 'die', 'das', 'den', 'al', 'ο', 'η', 'το', 'ال']);
const withoutArticle = (words: string[]): string => {
  while (words.length > 1 && ARTICLES.has(words[0].toLowerCase())) words.shift();
  return words.join(' ');
};
const bareName = (value: string): string => withoutArticle(tokens(normalizeName(value)));
const spelled = (value: string): string[] => value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Georgian and Russian put endings on names ("ჰერონმა"): there the name may go on for up to three letters. */
const BENDS = /[\u10a0-\u10ff\u0400-\u04ff]/;
function clueSays(clue: { text: string; bends: boolean }, name: string): boolean {
  if (containsWholeWord(clue.text, name)) return true;
  return clue.bends && name.length > 3 && clue.text.split(' ').some((_, i, words) => {
    const from = words.slice(i).join(' ');
    return from.startsWith(name) && from.slice(name.length).split(' ')[0]!.length <= 3;
  });
}

/**
 * Who Am I's check: a nickname answers until an open clue says it. "They call me the Night Heron" gives that name away,
 * so typing it back names nobody. His own name, whole or in part or one letter off, always counts.
 */
export function matchesUnseenName(input: string, accepted: readonly string[], displayAnswer: string, clues: readonly string[], reading?: AnswerReading): boolean {
  const own = normalizeName(displayAnswer);
  const ownWords = [own, ...tokens(own)].filter((word) => word.length > 3);
  const read = clues.map((clue) => ({ text: normalizeName(clue), bends: BENDS.test(clue) }));
  // Up to three letters only as they are written: the code "AUS" is not the German word "aus".
  const written = new Set(clues.flatMap(spelled));
  const inClues = (name: string) => {
    const bare = bareName(name);
    if (!bare || containsWholeWord(own, bare) || ownWords.some((word) => editDistance(word, bare) <= 1)) return false;
    if (bare.length > 3) return read.some((clue) => clueSays(clue, bare));
    const whole = normalizeName(name);
    return written.has(withoutArticle(spelled(name))) || (whole !== bare && read.some((clue) => containsWholeWord(clue.text, whole)));
  };
  // A short one is judged by the listed names alone: typed small, the code "aus" looks like the word in the clue.
  if (bareName(input).length > 3 && inClues(input)) return false;
  const seen = [...new Set(accepted.filter(inClues).map(bareName))];
  // Another listed spelling of a name that was said ("Heronn") goes with it.
  const said = (bare: string) => seen.some((name) => name === bare || (name.length > 4 && editDistance(name, bare) <= 1)) && !ownWords.includes(bare);
  const unseen = accepted.filter((name) => !said(bareName(name)));
  // A text listed as his only where he is the answer is never taken here (`said`): most are nicknames, and a clue can say one in
  // more ways, bent or in other letters, than can be compared.
  // The shared reader knows nicknames the content does not list: one near a name that was said is read by the listed ones alone.
  const near = seen.some((name) => editDistance(name, bareName(input)) <= 2);
  return near ? matchesByRules(input, unseen, reading?.names === undefined ? currentFootballerNames() : reading.names, reading?.normalize ?? normalizeAnswer) : fuzzyMatchesAnswer(input, unseen, { ...reading, said: true });
}

/**
 * 3x32-bit character-multiplicity signature over ALL Unicode scripts (Latin, Cyrillic, Georgian, Greek, Arabic).
 * `m1` has bit k set iff bucket k occurs >= 1 time, `m2` iff >= 2 times, `m3` iff >= 3 times.
 * Since every OSA edit (insert, delete, substitute; transposition changes counts by 0) changes excess counts by at most 1:
 *   popcount(a.m1 & ~b.m1) + popcount(a.m2 & ~b.m2) + popcount(a.m3 & ~b.m3) <= sum_k max(0, c_a(k) - c_b(k)) <= editDistance(a, b)
 * with zero false negatives.
 */
function letterMasks(text: string): [number, number, number] {
  let m1 = 0;
  let m2 = 0;
  let m3 = 0;
  for (let i = 0; i < text.length; i += 1) {
    const bit = 1 << (Math.imul(text.charCodeAt(i), 2654435761) >>> 27);
    m3 |= m2 & bit;
    m2 |= m1 & bit;
    m1 |= bit;
  }
  return [m1, m2, m3];
}

/** Bitmask of Unicode script blocks present in `text`: disjoint scripts have editDistance >= max(len) > slips (zero false negatives). */
function scriptMask(text: string): number {
  let s = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0x61 && c <= 0x7a) s |= 1; // Latin a-z
    else if (c >= 0x0400 && c <= 0x04ff) s |= 2; // Cyrillic
    else if (c >= 0x0600 && c <= 0x06ff) s |= 4; // Arabic
    else if (c >= 0x0370 && c <= 0x03ff) s |= 8; // Greek
    else if (c >= 0x10a0 && c <= 0x10ff) s |= 16; // Georgian
    else s |= 32; // digits / other
  }
  return s;
}

/** Fast SWAR 32-bit popcount (zero loops). */
function popcount(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

let beforeRow = new Uint16Array(64);
let prevRow = new Uint16Array(64);
let currRow = new Uint16Array(64);
/**
 * Banded early-exit Damerau-Levenshtein (Optimal String Alignment): returns true iff editDistance(a, b) <= max,
 * with full boundary initialization so reused buffers never leak stale values across calls or orders.
 */
export function editDistanceWithin(a: string, b: string, max: number): boolean {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > max) return false;
  if (a === b) return true;
  if (max <= 0) return false;
  if (n + 2 > prevRow.length) {
    beforeRow = new Uint16Array(n + 16);
    prevRow = new Uint16Array(n + 16);
    currRow = new Uint16Array(n + 16);
  }
  const INF = max + 1;
  const initLim = Math.min(n, max);
  for (let j = 0; j <= initLim; j += 1) prevRow[j] = j;
  if (initLim < n) prevRow[initLim + 1] = INF;
  for (let i = 1; i <= m; i += 1) {
    const lo = Math.max(1, i - max);
    const hi = Math.min(n, i + max);
    currRow[0] = i <= max ? i : INF;
    if (lo > 1) currRow[lo - 1] = INF;
    if (hi < n) currRow[hi + 1] = INF;
    const ai = a.charCodeAt(i - 1);
    const aPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    let rowMin = currRow[0]!;
    for (let j = lo; j <= hi; j += 1) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      const sub = prevRow[j - 1]! + cost;
      const del = prevRow[j]! + 1;
      const ins = currRow[j - 1]! + 1;
      let v = sub < del ? (sub < ins ? sub : ins) : (del < ins ? del : ins);
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aPrev === bj) {
        const swap = beforeRow[j - 2]! + 1;
        if (swap < v) v = swap;
      }
      currRow[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return false;
    const tmp = beforeRow; beforeRow = prevRow; prevRow = currRow; currRow = tmp;
  }
  return prevRow[n]! <= max;
}

/**
 * Whether one text can be a slip in both names, and count for either.
 * Uses `a.slips + b.slips + 1` (conservative OSA triangle-inequality margin: e.g. "Zorca" and "Zorabc" are 3 OSA edits
 * apart yet both accept "Zorac" at distance 1). Too many clashes only pick another card; a missed clash is prevented.
 */
export function shareSlip(a: Slippery, b: Slippery): boolean {
  if (a.slips + b.slips === 0) return false;
  const slips = a.slips + b.slips + 1;
  if (a.text.length <= 3 || b.text.length <= 3 || Math.abs(a.text.length - b.text.length) > slips) return false;
  if ((a.scripts & b.scripts) === 0) return false;
  // Exact multiset-excess lower bound for OSA edit distance (zero false negatives).
  if (popcount(a.mask & ~b.mask) + popcount(a.mask2 & ~b.mask2) + popcount(a.mask3 & ~b.mask3) > slips) return false;
  if (popcount(b.mask & ~a.mask) + popcount(b.mask2 & ~a.mask2) + popcount(b.mask3 & ~a.mask3) > slips) return false;
  return editDistanceWithin(a.text, b.text, slips);
}
/** A name as a slip in it is measured, and how many letters of it may be wrong. */
export interface Slippery { text: string; slips: number; mask: number; mask2: number; mask3: number; scripts: number }
export const slippery = (name: string): Slippery => {
  const text = joined(normalizeName(name));
  const [mask, mask2, mask3] = letterMasks(text);
  return { text, slips: maxTypoDistance(text), mask, mask2, mask3, scripts: scriptMask(text) };
};

/** Precomputed gameplay-matcher forms for one card (whole names, all single/multi-word surname endings, and contiguous multi-word phrases). */
export interface PreparedCardName {
  /** Every exact normalized string (`whole` + joined `whole`/`endings` + multi-word phrases + token-alias variants). */
  exact: Set<string>;
  /** Every contiguous multi-word phrase (>= 2 non-particle words) accepted via containsWholeWord. */
  phrases: Set<string>;
  /** Forms bucketed by pure script bit (0..5) plus mixed-script forms (index 6) so cross-script pairs are skipped. */
  buckets: [Slippery[], Slippery[], Slippery[], Slippery[], Slippery[], Slippery[], Slippery[]];
  /** Bitmask of non-empty buckets (bits 0..6). */
  bucketMask: number;
}

function bucketOf(scripts: number): number {
  switch (scripts) {
    case 1: return 0;
    case 2: return 1;
    case 4: return 2;
    case 8: return 3;
    case 16: return 4;
    case 32: return 5;
    default: return 6;
  }
}

/** Expands token aliases ("man" <-> "manchester", "utd" <-> "united") for multi-word whole names. */
function aliasVariants(name: string): string[] {
  const ws = tokens(name);
  if (ws.length < 2) return [];
  const swaps = ws.map((w) => {
    const rev = [...TOKEN_ALIASES.entries()].find(([, v]) => v === w)?.[0];
    const alt = TOKEN_ALIASES.get(w) ?? rev;
    return alt ? [w, alt] : [w];
  });
  if (swaps.every((s) => s.length === 1)) return [];
  let acc: string[][] = [[]];
  for (const choices of swaps) acc = acc.flatMap((prefix) => choices.map((c) => [...prefix, c]));
  return acc.map((a) => a.join(' ')).filter((s) => s !== name);
}

/**
 * Builds the complete set of eligible forms that the gameplay matcher (`matchesName` / `matchesByRules` with `names = null`)
 * accepts for a card: whole names, single/multi-word surname endings, contiguous multi-word sub-phrases (e.g. "Zorb Kalvix"
 * from "Zorb Kalvix Bcdfgh"), and token-alias variants. Computed once per card.
 */
export function prepareCardName(accepted: readonly string[]): PreparedCardName {
  const { whole, endings } = namesOf(accepted.map(normalizeName));
  const wholeList = [...whole];
  const exact = new Set<string>();
  const phrases = new Set<string>();
  // Map joined form -> max slips allowed (whole/endings get maxTypoDistance; sub-phrases/aliases get slips=0 so they match
  // another card's typo-eligible form without falsely forgiving typos on a sub-phrase itself).
  const byJoined = new Map<string, Slippery>();
  const putSlippery = (j: string, slips: number) => {
    if (!j) return;
    const prev = byJoined.get(j);
    if (!prev || slips > prev.slips) {
      const [mask, mask2, mask3] = letterMasks(j);
      byJoined.set(j, { text: j, slips, mask, mask2, mask3, scripts: scriptMask(j) });
    }
  };

  for (const f of [...wholeList, ...endings]) {
    const j = joined(f);
    if (!j) continue;
    exact.add(j);
    putSlippery(j, maxTypoDistance(j));
  }

  // Every contiguous sub-phrase with >= 2 non-particle words is accepted by containsWholeWord in matchesByRules.
  for (const w of wholeList) {
    const ws = tokens(w);
    if (ws.length >= 2) {
      for (let start = 0; start < ws.length; start += 1) {
        let nonParticles = 0;
        for (let end = start; end < ws.length; end += 1) {
          if (!PARTICLES.has(ws[end]!)) nonParticles += 1;
          if (nonParticles >= 2) {
            const sub = ws.slice(start, end + 1).join(' ');
            phrases.add(sub);
            const j = joined(sub);
            exact.add(j);
            // Put with slips=0 so an exact sub-phrase of A catches a typo-distance clash against a whole/ending form of B.
            putSlippery(j, 0);
          }
        }
      }
      for (const alt of aliasVariants(w)) {
        phrases.add(alt);
        const j = joined(alt);
        exact.add(j);
        putSlippery(j, 0);
      }
    }
  }

  const buckets: PreparedCardName['buckets'] = [[], [], [], [], [], [], []];
  let bucketMask = 0;
  for (const form of byJoined.values()) {
    if (form.text.length <= 3) continue;
    const bi = bucketOf(form.scripts);
    buckets[bi]!.push(form);
    bucketMask |= 1 << bi;
  }
  for (let bi = 0; bi < 7; bi += 1) {
    if (buckets[bi]!.length > 1) buckets[bi]!.sort((x, y) => x.text.length - y.text.length);
  }
  return { exact, phrases, buckets, bucketMask };
}

/** Pure: checks only typo-slip clashes between two prepared cards (exact/phrase clashes checked separately or via preparedNamesClash). */
export function preparedNamesSlipClash(a: PreparedCardName, b: PreparedCardName): boolean {
  // Pure single-script buckets only ever match the same script bucket (disjoint scripts have editDistance >= len > slips).
  const shared = a.bucketMask & b.bucketMask & 0x3f;
  for (let bi = 0; bi < 6; bi += 1) {
    if (!(shared & (1 << bi))) continue;
    const ba = a.buckets[bi]!;
    const bb = b.buckets[bi]!;
    let start = 0;
    for (let i = 0; i < ba.length; i += 1) {
      const x = ba[i]!;
      const xLen = x.text.length;
      const minLen = xLen - (x.slips + 3);
      const maxLen = xLen + (x.slips + 3);
      while (start < bb.length && bb[start]!.text.length < minLen) start += 1;
      for (let j = start; j < bb.length; j += 1) {
        const y = bb[j]!;
        if (y.text.length > maxLen) break;
        if (shareSlip(x, y)) return true;
      }
    }
  }
  // Mixed-script forms (bucket 6, rare) are checked against every non-empty bucket on the other side.
  if (a.buckets[6].length) {
    for (const x of a.buckets[6]) for (let bi = 0; bi < 7; bi += 1) for (const y of b.buckets[bi]!) if (shareSlip(x, y)) return true;
  }
  if (b.buckets[6].length) {
    for (const y of b.buckets[6]) for (let bi = 0; bi < 6; bi += 1) for (const x of a.buckets[bi]!) if (shareSlip(x, y)) return true;
  }
  return false;
}

/**
 * Pure: whether two precomputed cards can accept the same typed guess or shared typo under the gameplay matcher
 * (`matchesName(..., null)`). Uses only precomputed forms — never re-normalizes per pair.
 */
export function preparedNamesClash(a: PreparedCardName, b: PreparedCardName): boolean {
  for (const t of a.exact) if (b.exact.has(t)) return true;
  for (const p of a.phrases) if (b.phrases.has(p)) return true;
  return preparedNamesSlipClash(a, b);
}

/** Card Detective's name check: the same, with Georgian letters and the Turkish dotless i read as Latin ones. */
export const matchesName = (input: string, accepted: string[], names?: FootballerNames | null, footballerId?: string | null): boolean =>
  fuzzyMatchesAnswer(input, accepted, { normalize: normalizeName, footballerId, ...(names === undefined ? {} : { names }) });
