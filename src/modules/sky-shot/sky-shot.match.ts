import { withinEdits } from '../footballers/footballers.text.js';
import { currentFootballerNames, namesSomeoneElseThan } from '../footballers/footballers.names.js';
import { NAME_RULES, nameList, readName } from '../name-reader/name-reader.js';
import { boundedTypoDistance, countryKeys, normalizeAnswer } from '../name-reader/name-text.js';

/**
 * How a typed Sky Shot answer is read against a question's stored answers. An answer can be anything (a footballer, a
 * club, a brand, a kind of shot) and is typed in any supported language, so every stored answer carries its names
 * in those languages and any other spelling worth knowing. The stored list answers first and at once; what it does
 * not know goes to the judge (sky-shot.judge.ts).
 */
export interface MatchAnswer { name: Record<string, string | undefined>; alt?: readonly string[]; tier: number }

/** Spaces and punctuation never decide a match: "North-Field", "northfield" and "north field" are one answer. */
export const answerKey = (text: string): string => normalizeAnswer(text).replace(/ /g, '');

export interface Matcher {
  /** The index of the stored answer typed, or null (a typo of one counts). */
  find(typed: string): number | null;
  /** The same without typos: a whole spelling or a surname as stored. A typo may be another thing the rule excludes. */
  exact(typed: string): number | null;
  /**
   * The index of the stored answer a model or a search named, or null: only a whole stored spelling counts, never a surname
   * or a typo, so a name the model gives for something else is never read as a listed answer.
   */
  identify(name: string): number | null;
  /** The listed person the reader every game shares takes it for; null on a list that is not of people, and while the names load. */
  read(typed: string): number | null;
  /** The spellings that have these whole words in them and more, with whose they are. None for a text the list takes. */
  holding(typed: string): Array<{ index: number; text: string }>;
}

const wordsOf = (text: string): string[] => normalizeAnswer(text).split(' ').filter(Boolean);
const spellingsOf = (answer: MatchAnswer): string[] => [...Object.values(answer.name).filter((text): text is string => typeof text === 'string'), ...(answer.alt ?? [])];
const digitsOf = (text: string): string => text.normalize('NFKC').replace(/\P{N}/gu, '');

/**
 * Whether `typed` is `stored` with typos. A number is never a typo ("Club 05" is not "Club 04"). Two typos are only
 * forgiven in one long word or one in each of two words: "Teo Brava" is two letters from "Teo Grana".
 */
function isTypoOf(typed: readonly string[], stored: readonly string[]): boolean {
  const [a, b] = [typed.join(''), stored.join('')];
  if (digitsOf(a) !== digitsOf(b)) return false;
  const budget = NAME_RULES.slips(a.length);
  if (budget === 0 || !withinEdits(b, a, budget)) return false;
  if (budget === 1 || withinEdits(b, a, 1)) return true;
  return typed.length === stored.length && (typed.length === 1 || typed.every((word, i) => withinEdits(stored[i], word, 1)));
}

/** A word this short is never a typo of another: "B", "II" and "Teo" say which one is meant. */
const TYPO_MIN_WORD = 4;
/**
 * Stricter than `find`, for a text a model refused: word for word a misspelling of one spelling of the answer (or, for
 * a person, of a surname in it), with every short word and every first letter as stored. "Division A" is not "Division B", nor "United B"
 * or "UnitedB" "United", nor "TVarnik" "Varnik".
 */
export function misspells(typed: string, answer: Pick<MatchAnswer, 'name' | 'alt'>, people: boolean): boolean {
  const words = wordsOf(typed);
  const names = Object.values(answer.name).filter((text): text is string => typeof text === 'string').map(wordsOf);
  const ends = people ? names.flatMap((name) => name.slice(1).map((_, i) => name.slice(i + 1))) : [];
  return [...names, ...(answer.alt ?? []).map(wordsOf), ...ends].some((stored) => stored.length === words.length && isTypoOf(words, stored)
    && stored.every((word, i) => word === words[i] || (Math.min(word.length, words[i].length) >= TYPO_MIN_WORD && word[0] === words[i][0] && !lettered(words[i], word))));
}

/** The word with one more letter stuck to its end ("UnitedB"); a last letter typed twice is a slip. */
function lettered(typed: string, stored: string): boolean {
  return typed.length > stored.length && typed.at(-1) !== stored.at(-1) && withinEdits(stored, typed.slice(0, -1), Math.max(0, NAME_RULES.slips(typed.length) - 1));
}

/** Endings many names share, in every script the game is played in: alone they name nobody, and the surname stands before them. */
const GENERATION = new Set([
  'junior', 'júnior', 'jr', 'senior', 'sr', 'filho', 'neto', 'sobrinho', 'ii', 'iii',
  'жуниор', 'джуниор', 'юниор', 'младший', 'старший', 'филью', 'фильо', 'нету', 'нето',
  'ჟუნიორი', 'ჯუნიორი', 'ჟუნიორ', 'უმცროსი', 'უფროსი', 'ფილიო', 'ნეტო',
  'τζούνιορ', 'τζούνιορς', 'ζούνιορ', 'φίλιο', 'νέτο',
  'جونيور', 'جونيور', 'جونيو', 'فيليو', 'نيتو',
].flatMap((ending) => wordsOf(ending)));

/** "Mossford FC", "FC Mossford": two letters that say only "football club". Not "AFC" or "SC", which tell some clubs apart. */
const CLUB_WORDS = new Set(['fc', 'cf', 'фк', 'სკ', 'კფ'].flatMap((word) => wordsOf(word)));
/** The key of a club typed with those letters, without them; null when it has none, or nothing else. */
export function bareClubKey(typed: string): string | null {
  const words = wordsOf(typed.replace(/\./g, ''));
  const kept = words.slice(CLUB_WORDS.has(words[0] ?? '') ? 1 : 0, CLUB_WORDS.has(words.at(-1) ?? '') ? -1 : undefined);
  return kept.length > 0 && kept.length < words.length ? kept.join('') : null;
}

/** A typo is only forgiven against a spelling of five letters or more: a short one sits one edit from unrelated words. */
const TYPO_MIN_KEY = 5;

/**
 * `people`: the answers are persons, so the end of a name names them ("Orlo", "van Orlo"). Only the names in each language give
 * surnames: another spelling may carry a word that says which one is meant ("Orlo keeper") and is matched only whole. When several answers share what was
 * typed (two footballers of one surname, both of whom fit), the answer is right either way: the best known one (the
 * lowest tier, then the first stored) is the one credited.
 */
export function buildMatcher(answers: readonly MatchAnswer[], people: boolean): Matcher {
  const exact = new Map<string, number>();
  const better = (a: number, b: number): number => (answers[a].tier < answers[b].tier || (answers[a].tier === answers[b].tier && a < b) ? a : b);
  const add = (key: string, index: number, into: Map<string, number>) => {
    if (!key) return;
    const held = into.get(key);
    into.set(key, held === undefined ? index : better(held, index));
  };
  const surnames = new Map<string, number>();
  // The words of every spelling long enough to forgive a typo against.
  const worded = new Map<string, string[]>();
  const remember = (words: string[]) => { const key = words.join(''); if (key.length >= TYPO_MIN_KEY && !worded.has(key)) worded.set(key, words); };
  answers.forEach((answer, index) => {
    const names = Object.values(answer.name).filter((text): text is string => typeof text === 'string');
    for (const spelling of [...names, ...(answer.alt ?? [])]) {
      const words = wordsOf(spelling);
      add(words.join(''), index, exact);
      remember(words);
    }
    for (const spelling of people ? names : []) {
      // "Tavo (born 1990)": what the brackets say tells two people apart; it is nobody's surname.
      const words = wordsOf(spelling.replace(/\s*[([（][^)\]）]*[)\]）]/g, ' '));
      const whole = people && words.length > 2 && GENERATION.has(words.at(-1)!) ? words.slice(0, -1) : null;
      for (const name of whole ? [words, whole] : [words]) for (let from = 1; from < name.length; from += 1) {
        const end = name.slice(from);
        if (end.join('').length < 4 || (end.length === 1 && GENERATION.has(end[0]))) continue;
        add(end.join(''), index, surnames);
        remember(end);
      }
    }
  });
  const whole = new Map(exact);
  // Persons are also read by the reader the games share: by sound, by the spelling list, and never for another known man.
  const list = people ? nameList(answers.map((answer) => ({ names: Object.values(answer.name).filter((text): text is string => typeof text === 'string').map((text) => text.replace(/\s*[([（][^)\]）]*[)\]）]/g, ' ')), aliases: answer.alt ?? [] })), { people: true, wholeAliases: true }) : null;
  const shared = (typed: string): number | 'somebody else' | null => {
    const names = list && currentFootballerNames();
    if (!names || countryKeys().has(answerKey(typed))) return null;
    const read = readName(list, typed, names);
    if (read.kind === 'one') return read.index;
    if (read.kind === 'several' && read.how !== 'typo') return read.indexes.reduce(better);
    return read.kind === 'other' ? 'somebody else' : null;
  };
  const listed = (read: number | 'somebody else' | null): number | null => (typeof read === 'number' ? read : null);
  // A full spelling always wins over a surname: "Orlo" typed in full is that answer, not another one's surname.
  for (const [key, index] of surnames) if (!exact.has(key)) exact.set(key, index);

  const asClub = (typed: string): number | undefined => (people ? undefined : exact.get(bareClubKey(typed) ?? ''));
  return {
    identify(name: string): number | null {
      return whole.get(answerKey(name)) ?? null;
    },
    read: (typed: string): number | null => listed(shared(typed)),
    holding(typed: string): Array<{ index: number; text: string }> {
      const words = wordsOf(typed).join(' ');
      const key = words.replace(/ /g, '');
      if (!key || exact.has(key)) return [];
      // The keys have no spaces: only the answers with these letters in a row are read word by word.
      const read = new Set<number>();
      for (const [spelling, index] of exact) {
        if (read.has(index) || !spelling.includes(key)) continue;
        read.add(index);
      }
      return [...read].flatMap((index) => spellingsOf(answers[index]).filter((text) => ` ${wordsOf(text).join(' ')} `.includes(` ${words} `)).map((text) => ({ index, text })));
    },
    exact(typed: string): number | null {
      const key = answerKey(typed);
      return key ? exact.get(key) ?? asClub(typed) ?? null : null;
    },
    find(typed: string): number | null {
      const key = answerKey(typed);
      if (!key) return null;
      const hit = exact.get(key);
      if (hit !== undefined) return hit;
      const club = asClub(typed);
      if (club !== undefined) return club;
      if (countryKeys().has(key)) return null;
      const words = wordsOf(typed);
      let found: number | null = null;
      for (const [candidate, stored] of worded) {
        if (!isTypoOf(words, stored)) continue;
        const index = exact.get(candidate)!;
        // A typo that could be two different answers is nobody's: the judge (or the player) settles it.
        if (found !== null && found !== index) return listed(shared(typed));
        found = index;
      }
      // Nor is one that is another known footballer's name.
      const read = shared(typed);
      if (read === 'somebody else') return null;
      if (found !== null && read === null && people && namesSomeoneElseThan(currentFootballerNames(), typed, () => spellingsOf(answers[found!]))) return null;
      return found ?? read;
    },
  };
}

const alphabet = (text: string): string | undefined => ['Latin', 'Cyrillic', 'Georgian', 'Greek', 'Arabic'].find((script) => new RegExp(`\\p{Script=${script}}`, 'u').test(text));
/** The two are the same word, badly spelled or cut, or the short one its letters in order ("GTF", "Granitford"). */
function alike(typed: string, stored: string): boolean {
  const [shorter, longer] = typed.length <= stored.length ? [typed, stored] : [stored, typed];
  if (longer.startsWith(shorter)) return shorter.length >= 3 || shorter === longer;
  if (shorter.length > 4 && longer.startsWith(shorter.slice(0, 4))) return true;
  if (typed.length <= 4 && stored.length > typed.length && typed[0] === stored[0]) {
    let at = 0;
    for (const letter of stored) if (letter === typed[at]) at += 1;
    if (at === typed.length) return true;
  }
  const limit = shorter[0] === longer[0] ? Math.ceil(longer.length * 0.45) : Math.floor(longer.length * 0.4);
  return boundedTypoDistance(typed, stored, limit) <= limit;
}
/**
 * Whether a typed text could be a spelling, however bad, of one of an answer's; true too when none is written in its
 * alphabet, for there it cannot be told. Only for a name a model read into it: far too kind to accept anything by itself.
 */
export function looksLike(typed: string, spellings: readonly string[]): boolean {
  const comparable = spellings.filter((spelling) => alphabet(spelling) === alphabet(typed));
  const words = wordsOf(typed);
  return comparable.length === 0 || comparable.map(wordsOf).some((stored) =>
    stored.some((_, from) => alike(words.join(''), stored.slice(from).join(''))) || words.some((word) => word.length > 1 && stored.some((other) => other.length > 1 && alike(word, other))));
}
