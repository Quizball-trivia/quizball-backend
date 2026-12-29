import { foldArabic } from '../../../lib/arabic-fold.js';
import { editDistance } from '../../../lib/edit-distance.js';
import { foldLatin } from '../../../lib/latin-fold.js';
import { namesFootballer } from '../../name-reader/accepted-answer.js';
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
  return matchesByRules(input, accepted, names, reading.normalize ?? normalizeAnswer) || namesFootballer(input, accepted, names);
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
  // The shared reader knows nicknames the content does not list: one near a name that was said is read by the listed ones alone.
  const near = seen.some((name) => editDistance(name, bareName(input)) <= 2);
  return near ? matchesByRules(input, unseen, reading?.names === undefined ? currentFootballerNames() : reading.names, reading?.normalize ?? normalizeAnswer) : fuzzyMatchesAnswer(input, unseen, reading);
}

/**
 * Whether one text can be a slip in both names, and count for either. (A slip away from each of two names that lie no
 * further apart than the two slips together.)
 */
export function shareSlip(a: Slippery, b: Slippery): boolean {
  const slips = a.slips + b.slips;
  return a.text.length > 3 && b.text.length > 3 && Math.abs(a.text.length - b.text.length) <= slips && editDistance(a.text, b.text) <= slips;
}
/** A name as a slip in it is measured, and how many letters of it may be wrong. */
export interface Slippery { text: string; slips: number }
export const slippery = (name: string): Slippery => { const text = joined(normalizeName(name)); return { text, slips: maxTypoDistance(text) }; };

/** Card Detective's name check: the same, with Georgian letters and the Turkish dotless i read as Latin ones. */
export const matchesName = (input: string, accepted: string[], names?: FootballerNames | null): boolean =>
  fuzzyMatchesAnswer(input, accepted, { normalize: normalizeName, ...(names === undefined ? {} : { names }) });
