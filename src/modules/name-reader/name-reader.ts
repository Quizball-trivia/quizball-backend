import { config } from '../../core/config.js';
import { finishIndex, loadIndex } from '../../core/index-build.js';
import { holdersOf, holdersOfText, identityOf, namesPending, scriptOf, type FootballerNames } from '../footballers/footballers.names.js';
import type { NearName } from '../footballers/footballers.universe.js';
import { earFor, firstSounds, heardAsName, latinEar, maybeName, type Ear, type Typed } from './name-ear.js';
import { aliasKey, currentTeamNames, isOtherSide, meansAnother, teamWords, tellsTeam, type TeamNames } from './name-teams.js';
import { listedInPlace } from './listed-spelling.js';
import { mistyped } from './mistyped.js';
import { boundedTypoDistance, compact, countryCodes, countryKeys, digitsOf, GENERATIONS, JUNIOR, normalizeAnswer, PARTICLES } from './name-text.js';

/**
 * The one reader of typed names. A game gives it the names it accepts (`nameList`) and the text (`readName`), and gets
 * whom the text names or why it names nobody. Pure: every footballer's names come in as `FootballerNames`.
 *
 * It is Tic Tac Toe's reader (a swap of neighbours is one slip, a little-known namesake never hides a famous man) with
 * the word games' index of every footballer behind it, so each game forgives and refuses the same things.
 */

export const NAME_RULES = {
  /** Letters typed, spaces ignored → slips forgiven on a name of five letters or more; two only when the first letter is right. */
  slips: (letters: number): number => (letters >= 9 ? 2 : letters >= 5 ? 1 : 0),
  /**
   * More, only when the first letter is right and nobody else people have heard of is as near: one slip in a four-letter
   * surname, two in one of seven letters ("Varnock" typed "Vanok").
   */
  carefulSlips: (shorter: number, longer: number): number => (longer >= 7 && shorter >= 5 ? 2 : shorter >= 4 ? 1 : 0),
  /**
   * Many more for a name nobody else people have heard of is as near to ("Zorbatsquila" for "Zorbatskhelda"), one fewer
   * when the first letter is wrong too.
   */
  farSlips: (letters: number): number => (letters >= 12 ? 4 : letters >= 9 ? 3 : letters >= 6 ? 2 : letters >= 4 ? 1 : 0),
  minForm: 5,
  /** A list shorter than this says too little about what its one nearest answer is worth. */
  ownList: 3,
  /** From here a footballer is well known; below it he hides nobody at least twice as well known. */
  wellKnown: 20,
  /** Below this a footballer is nobody's likely meaning: a slip near him is not looked for. */
  heardOf: 10,
  /**
   * From here everybody knows him. A first name alone names the man everybody means by it: nobody else called that, first
   * name or not, is better known than this, or than half of him.
   */
  household: 40,
} as const;

export interface NameEntry {
  /** Whole names as they are written, the surname last, in any language. */
  names: readonly string[];
  /** Other names the content accepts, in any order: always trusted, but a shared one is ambiguous like a surname. */
  aliases?: readonly string[];
  /** The footballer, when the game knows him by the release's id. */
  pid?: string;
  /** The clubs or national teams it is, by the release's ids. */
  teams?: readonly string[];
}

export type Reading =
  | { kind: 'one'; index: number; how: 'name' | 'surname' | 'order' | 'first_name' | 'typo' }
  /** Several listed names fit it equally well. */
  | { kind: 'several'; indexes: number[]; how: 'name' | 'surname' | 'order' | 'typo' }
  /** It is the name of a footballer who is not listed. */
  | { kind: 'other' }
  /** Only a listed footballer's first name: the surname is needed. */
  | { kind: 'first_name' }
  /** Not a listed name as typed, and a slip cannot be judged until every footballer's name is loaded. */
  | { kind: 'loading' }
  /** `otherTeam`: the text is a team's own name, just not one of this list. */
  | { kind: 'unknown'; otherTeam?: true };

interface Form { key: string; words: string; letters: number; who: number[]; /** The letters it may start with, as heard in another script. */ sounds?: Map<Ear, Set<string>> }
type Forms = Map<string, Form>;

interface NameIndex {
  people: boolean;
  whole: Forms;
  /** Aliases, and the names without their first words: "van farran" and "farran" of "Pim van Farran". */
  endings: Forms;
  /** The same cut from an alias, for people: a mother's surname, say. Asked last, never trusted. */
  aliasEndings: Forms;
  order: Map<string, number[]>;
  /** Any run of words of a name, for lists that ask for it. */
  runs: Forms;
  first: Map<string, number[]>;
  /** The words between a person's first name and his last, alone and after the first name: often the first of two surnames. */
  middle: Map<string, number[]>;
  /** Per entry: its aliases and its surnames, particles included ("van der farran"), never second-guessed. */
  trusted: Array<Set<string>>;
  /** Whole names and endings by length, then those cut from an alias, for slips. */
  slips: Array<Map<number, Form[]>>;
}

export interface NameList {
  entries: readonly NameEntry[];
  people?: boolean;
  anyWords: boolean;
  wholeAliases: boolean;
  index?: NameIndex;
  detected?: { names: FootballerNames; people: boolean };
  /** Which entries each footballer is, per script the names are read in. */
  known?: { names: FootballerNames; byScript: Map<string, Map<string, number[]>> };
  /** The listed men's names in the spelling list by length, per script, for slips. */
  spelled?: { names: FootballerNames; byScript: Map<string, Map<number, Form[]>> };
  /** For whose names `prepareSpellings` built everything. */
  prepared?: FootballerNames;
  /** Who may be called what, per script, for a text listed only for a question (`calledSo`). */
  parts?: { names: FootballerNames; byScript: Map<string, Parts> };
  /** Of which teams it is a list, if of any, and per entry its names word by word. */
  teams?: { asked: readonly TeamNames[]; kind: TeamNames | null; parts: string[][] };
}

/** Which letters a key has, as bits: a slip changes at most two, so most names are ruled out without comparing them. */
export function lettersOf(key: string): number {
  let letters = 0;
  for (let i = 0; i < key.length; i += 1) letters |= 1 << (key.charCodeAt(i) & 31);
  return letters;
}
/** More of these differ than the most slips forgiven could explain. */
export function farApart(a: number, b: number, most = 4): boolean {
  let bits = a ^ b;
  for (let left = most; bits !== 0; left -= 1, bits &= bits - 1) if (left === 0) return true;
  return false;
}

const put = <K>(map: Map<K, number[]>, key: K, index: number): void => {
  const held = map.get(key);
  if (!held) map.set(key, [index]);
  else if (!held.includes(index)) held.push(index);
};
const addForm = (forms: Forms, words: string, index: number): void => {
  const key = compact(words);
  if (!key) return;
  const held = forms.get(key);
  if (!held) forms.set(key, { key, words, letters: lettersOf(key), who: [index] });
  else if (!held.who.includes(index)) held.who.push(index);
};
/** Every name cleaned, "Junior" also as "Jr" and the other way round. */
const spellings = (names: readonly string[]): string[] => [...new Set(names.flatMap((name) => {
  const clean = normalizeAnswer(name);
  return [clean, clean.replace(/ jr$/, ' junior'), clean.replace(/ junior$/, ' jr')];
}).filter(Boolean))];
const sorted = (words: string): string => words.split(' ').sort().join(' ');
/** The Arabic article is optional, on any word. */
const withoutArticle = (words: string): string => (/ال/u.test(words) ? words.replace(/(^| )ال(?=\p{L}{3})/gu, '$1') : words);
/** A name's words, without the "Junior" after a surname. */
const wordsOf = (name: string): string[] => {
  const words = name.split(' ');
  while (words.length > 2 && GENERATIONS.has(words[words.length - 1])) words.pop();
  return words;
};
const emptyWord = (word: string): boolean => PARTICLES.has(word) || GENERATIONS.has(word);
/** The aliases that are not just a first name, for a source that lists those too; all of them when he is known by his first name. */
export function withoutFirstNames(names: readonly string[], aliases: readonly string[]): string[] {
  const keys = names.map(normalizeAnswer);
  if (keys.some((name) => !name.includes(' ') && !keys.some((other) => other.endsWith(` ${name}`)))) return [...aliases];
  const whole = [...keys, ...aliases.map(normalizeAnswer)].filter((name) => name.includes(' '));
  const firsts = new Set(whole.map((name) => name.slice(0, name.indexOf(' '))));
  // A Georgian surname without its case ending ("ვარნიკ" of "ვარნიკი") is no first name, though some aliases open with it.
  const lasts = new Set(whole.map((name) => name.slice(name.lastIndexOf(' ') + 1)));
  return aliases.filter((alias) => !firsts.has(normalizeAnswer(alias)) || lasts.has(`${normalizeAnswer(alias)}ი`));
}

/** The last word, and the same with the particles or the "O" before it. */
const surnamesOf = (words: readonly string[]): string[] => {
  const out = [words[words.length - 1]];
  for (let from = words.length - 2; from > 0 && (words[from].length === 1 || emptyWord(words[from])); from -= 1) out.push(words.slice(from).join(' '));
  return out;
};

/**
 * The names a text is read against; keep it as long as the content lives, its index is built once. `people`: every entry
 * is a person (true) or none is (false); left out, the release decides (`ofPeople`). `anyWords`: on a list that is not
 * of people, any words of a name in a row are enough ("Rovers"), which also takes another club's name for a listed one.
 * `wholeAliases`: an alias may hold more than his name ("Tomas Varnik Rovers"), so none is cut into surnames.
 */
export const nameList = (entries: readonly NameEntry[], { people, anyWords = false, wholeAliases = false }: { people?: boolean; anyWords?: boolean; wholeAliases?: boolean } = {}): NameList =>
  ({ entries, anyWords, wholeAliases, ...(people === undefined ? {} : { people }) });

/** Entries read, or forms sorted, between two pauses of a list that is prepared. */
const ENTRIES_A_STEP = 25;
const FORMS_A_STEP = 2_000;

function* indexSteps({ entries, anyWords, wholeAliases }: NameList, people: boolean): Generator<void, NameIndex> {
  const index: NameIndex = {
    people, whole: new Map(), endings: new Map(), aliasEndings: new Map(), order: new Map(), runs: new Map(), first: new Map(), middle: new Map(), trusted: [], slips: [],
  };
  for (const [i, entry] of entries.entries()) {
    if (i > 0 && i % ENTRIES_A_STEP === 0) yield;
    const names = spellings(entry.names);
    const aliases = spellings(entry.aliases ?? []);
    const lasts = new Set(names.map((name) => wordsOf(name).at(-1)!));
    index.trusted[i] = new Set([...aliases, ...names.flatMap((name) => surnamesOf(wordsOf(name)))]);
    for (const name of names) addForm(index.whole, name, i);
    for (const alias of aliases) addForm(index.endings, alias, i);
    for (const text of [...names, ...aliases]) if (withoutArticle(text) !== text) addForm(index.endings, withoutArticle(text), i);

    // Aliases hold a name both ways round ("Varnik Tomas"): there a word is a surname when it ends names at least as often as it opens them.
    const spelled = [...names, ...aliases].map(wordsOf);
    const opens = new Map<string, number>();
    const ends = new Map<string, number>();
    for (const words of spelled) {
      if (words.length < 2) continue;
      opens.set(words[0], (opens.get(words[0]) ?? 0) + 1);
      ends.set(words[words.length - 1], (ends.get(words[words.length - 1]) ?? 0) + 1);
    }
    const surname = (word: string): boolean => lasts.has(word) || ((ends.get(word) ?? 0) > 0 && (ends.get(word) ?? 0) >= (opens.get(word) ?? 0));
    for (const [n, words] of spelled.entries()) {
      if (words.length < 2) continue;
      const ofAlias = n >= names.length;
      if (ofAlias && !people && !anyWords) continue;
      const endings = ofAlias ? index.aliasEndings : index.endings;
      const last = words[words.length - 1];
      put(index.order, sorted(words.join(' ')), i);
      if (ofAlias && wholeAliases) continue;
      if (people && words.length > 2) {
        addForm(endings, `${words[0]} ${last}`, i);
        put(index.order, sorted(`${words[0]} ${last}`), i);
      }
      for (let from = 0; from < words.length; from += 1) {
        if (!emptyWord(words[from]) && !surname(words[from])) put(index.first, words[from], i);
        if (people && !ofAlias && from > 0 && from < words.length - 1 && !emptyWord(words[from])) {
          put(index.middle, words[from], i);
          put(index.middle, `${words[0]} ${words[from]}`, i);
        }
        for (let to = from + 1; anyWords && !people && to <= words.length; to += 1) {
          if (words.slice(from, to).some((word) => !emptyWord(word))) addForm(index.runs, words.slice(from, to).join(' '), i);
        }
        if (from === 0 || !surname(last) || PARTICLES.has(last) || last.length < 2 || (from === words.length - 1 && JUNIOR.has(last))) continue;
        const ending = words.slice(from).join(' ');
        addForm(endings, ending, i);
        if (withoutArticle(ending) !== ending) addForm(endings, withoutArticle(ending), i);
      }
      if (people && surname(last) && !PARTICLES.has(last) && words[0].length > 1) addForm(endings, `${words[0][0]} ${last}`, i);
    }
  }
  let sortedForms = 0;
  for (const tier of [[index.whole, index.endings], [index.aliasEndings]]) {
    const byLength = new Map<number, Form[]>();
    for (const forms of tier) for (const form of forms.values()) {
      if (++sortedForms % FORMS_A_STEP === 0) yield;
      const held = byLength.get(form.key.length);
      if (held) held.push(form);
      else byLength.set(form.key.length, [form]);
    }
    index.slips.push(byLength);
  }
  return index;
}

/** A list of people that was `prepareNames`d, or read once: the next text is read without building it first. */
export const namesReady = (list: NameList): boolean => list.index?.people === true;
/** Builds the index of a long list of people with pauses for everybody else's work. Reading it meanwhile is fine too: that builds the same. */
export async function prepareNames(list: NameList): Promise<void> {
  if (namesReady(list)) return;
  const index = await loadIndex(indexSteps(list, true));
  if (!namesReady(list)) list.index = index;
}

/** One text in each alphabet names are typed in. */
const SCRIPTS = ['a', 'а', 'α', 'ა', 'ا'];
const spellingsBeingRead = new WeakMap<NameList, { names: FootballerNames; work: Promise<void> }>();
/** Whom the release takes each entry for, and his listed spellings, in every alphabet, built already for these footballers. */
export const spellingsReady = (list: NameList, names: FootballerNames): boolean => namesReady(list) && list.prepared === names;
/** Builds that with pauses, once for everybody who asks at the same time. */
export function prepareSpellings(list: NameList, names: FootballerNames): Promise<void> {
  if (spellingsReady(list, names)) return Promise.resolve();
  const reading = spellingsBeingRead.get(list);
  if (reading?.names === names) return reading.work;
  const work = (async () => {
    await prepareNames(list);
    for (const text of SCRIPTS) await (names.spellingsOf ? loadIndex(spelledSteps(list, names, text)) : loadIndex(listedSteps(list, names, text)));
    list.prepared = names;
  })().finally(() => { if (spellingsBeingRead.get(list)?.work === work) spellingsBeingRead.delete(list); });
  spellingsBeingRead.set(list, { names, work });
  return work;
}

/** A first name and more, not a surname with its particle. */
const isLong = (name: string): boolean => {
  const words = normalizeAnswer(name).split(' ');
  return words.length > 1 && !emptyWord(words[0]);
};

/**
 * Who the release says an entry is, read for a text typed in a given script. The name the list shows him by, in Latin,
 * decides when the release knows it: a surname, or a short name in another script, is every namesake's. Then his names
 * in the script, then his Latin ones.
 */
const identity = (names: FootballerNames, text: string, entry: NameEntry): ReadonlySet<string> => {
  if (entry.pid) return new Set(names.player?.(entry.pid)?.records ?? [entry.pid]);
  // (Some lists do not say which of his names they show.)
  const latin = (names: readonly string[]): string[] => names.filter((name) => scriptOf(name) === 'latin' && normalizeAnswer(name));
  const aliases = latin(entry.aliases ?? []);
  const shown = entry.names.length > 0 ? latin(entry.names) : aliases.some(isLong) ? aliases.filter(isLong) : aliases;
  const full = shown.filter(isLong);
  // One word says who he is only when it is all of a footballer's name.
  const alone = full.length === 0 ? shown : full;
  const called = [...holdersOf(names, alone)];
  // (Also the other way round: "Min-jae Varn", "Varn Min-jae".)
  const spelled = new Set(alone.map((name) => sorted(normalizeAnswer(name))));
  const exactly = called.filter((pid) => spelled.has(sorted(normalizeAnswer(names.player?.(pid)?.name ?? ''))));
  // His longer names ("Marvo Gaspo", shown as "Marvo") tell him from the others called that, and the release may show him by one.
  const longer = holdersOf(names, aliases.filter(isLong));
  if (full.length === 0) {
    const his = called.filter((pid) => longer.has(pid));
    // (Unless that is a man hardly anybody knows, and the others are not.)
    if (his.length > 0 && fameOf(names, his) * 2 >= fameOf(names, exactly)) return new Set(his);
    if (exactly.length > 0) return new Set(exactly);
  } else if (exactly.length > 0 && fameOf(names, exactly) * 2 >= fameOf(names, called)) return new Set([...exactly, ...longer]);
  if (full.length > 0 && called.length > 0) return new Set(called);
  const forms = [...entry.names, ...(entry.aliases ?? [])];
  const script = scriptOf(text);
  const inScript = script === 'latin' || forms.some((form) => scriptOf(form) === script && form.trim().includes(' '));
  for (const read of inScript ? [text, LATIN_TEXT] : [LATIN_TEXT]) {
    const meant = identityOf(names, read, forms);
    if (meant.size > 0) return meant;
  }
  return new Set();
};
/** Any Latin text: which names are read depends only on the script. */
const LATIN_TEXT = 'a';

function ofPeople(list: NameList, names: FootballerNames | null): boolean {
  if (list.people !== undefined) return list.people;
  if (!names) return false;
  if (list.detected?.names !== names) {
    const whole = list.entries.map((entry) => [...entry.names, ...(entry.aliases ?? [])].filter((name) => name.trim().includes(' '))).filter((forms) => forms.length > 0);
    const found = whole.filter((forms) => forms.some((name) => names.holders(name).length > 0));
    // A quarter: old squads and coaches are partly unknown to the release, clubs and countries nearly always.
    list.detected = { names, people: found.length > 1 && found.length * 4 >= whole.length };
  }
  return list.detected.people;
}

/** (A footballer whose fame the index does not carry counts as well known.) */
const fameOf = (names: FootballerNames, pids: Iterable<string>): number => Math.max(0, ...[...pids].map((pid) => (names.player ? names.player(pid)?.fame ?? 0 : 100)));

/**
 * The text is, as typed, the name of a footballer who is not the entry. Never when hardly anybody knows him and the
 * entry is much better known. A slip is also refused for a name found with its spaces placed anew, or a surname, and so
 * is a way of writing him from the spelling list (`loose`). `wellKnown`: from what fame he blocks whoever the entry is.
 */
function anotherMan(names: FootballerNames | null, text: string, entry: NameEntry, people: boolean, slip: boolean, wellKnown: number = NAME_RULES.wellKnown, loose = slip): boolean {
  if (!names) return false;
  let own = loose ? holdersOfText(names, text) : names.holders(text);
  if (slip && own.length === 0) own = names.spelled?.(text) ?? [];
  // A slip away from him, but the surname first of somebody else ("Varnik Olo" for "Varnik Ola").
  if (loose && own.length === 0) own = holdersTurned(names, text);
  const surnamed = loose && !isLong(text) ? names.surnamed?.(text) ?? [] : [];
  if (own.length === 0 && surnamed.length === 0) return false;
  const meant = identity(names, text, entry);
  if (meant.size === 0) return people && (own.length > 0 || fameOf(names, [...own, ...surnamed]) >= wellKnown);
  if ([...own, ...surnamed].some((pid) => meant.has(pid))) return false;
  // One word is as much his as his namesakes' ("Kesper Shmarnik" on file as "Smarnik" too).
  const his = normalizeAnswer(text).includes(' ') ? null : new Set([...meant].map((pid) => lastWord(names, pid)));
  const others = [...own, ...surnamed].filter((pid) => !his?.has(lastWord(names, pid)) || compact(normalizeAnswer(names.player?.(pid)?.name ?? '')) === compact(normalizeAnswer(text)));
  const known = fameOf(names, others);
  return others.length > 0 && (known >= wellKnown || known * 2 > fameOf(names, meant));
}

/**
 * One word cut from another way of writing him ("Orlen" of "Tomas Varnik Orlen", a mother's surname, say) that is no spelling of
 * what people call him, while somebody known is called that.
 */
function lesserName(names: FootballerNames, word: string, entry: NameEntry): boolean {
  if (word.includes(' ')) return false;
  const meant = identity(names, word, entry);
  if (meant.size === 0) return false;
  const sound = earFor(word);
  const his = [...meant].some((pid) => {
    const man = names.player?.(pid);
    return !man || normalizeAnswer(`${man.name} ${man.game}`).split(' ').some((part) => part === word || slipsFrom(word, part) !== null || (sound !== null && heardAsName(sound, part) !== null));
  });
  if (his) return false;
  // A namesake's own way of writing the surname they share is as much his.
  const surnames = new Set([...meant].map((pid) => lastWord(names, pid)));
  const others = [...names.holders(word), ...names.surnamed?.(word) ?? []].filter((pid) => !meant.has(pid) && !surnames.has(lastWord(names, pid)));
  return fameOf(names, others) >= NAME_RULES.wellKnown;
}

/** Whose name of two words it is with the surname first. */
const holdersTurned = (names: FootballerNames, text: string): readonly string[] =>
  (/^\S+ \S+$/u.test(text.trim()) ? names.holders(text.trim().split(' ').reverse().join(' ')) : []);

const lastWord = (names: FootballerNames, pid: string): string => normalizeAnswer(names.player?.(pid)?.name ?? pid).split(' ').at(-1)!;

/** The text opens as one of his names does: "Peto Varnik" does not, for "Tomas Peto Varnik". */
const opensName = (words: string, entry: NameEntry): boolean => {
  const space = words.indexOf(' ');
  if (space < 0 || emptyWord(words.slice(0, space))) return true;
  return [...entry.names, ...(entry.aliases ?? [])].some((name) => normalizeAnswer(name).startsWith(words.slice(0, space + 1)));
};

/** Which entries each footballer is, for a text in this script. */
const listedAs = (list: NameList, names: FootballerNames, text: string): Map<string, number[]> => finishIndex(listedSteps(list, names, text));
function* listedSteps(list: NameList, names: FootballerNames, text: string): Generator<void, Map<string, number[]>> {
  if (list.known?.names !== names) list.known = { names, byScript: new Map() };
  const script = scriptOf(text);
  const known = list.known.byScript.get(script);
  if (known) return known;
  const entries = new Map<string, number[]>();
  for (const [i, entry] of list.entries.entries()) {
    if (i > 0 && i % ENTRIES_A_STEP === 0) yield;
    const meant = [...identity(names, text, entry)];
    const best = fameOf(names, meant);
    // Listed by a surname alone, he is only the man it makes everybody think of; two men of one name of several words are both him.
    const called = new Set(meant.map((pid) => sorted(normalizeAnswer(names.player?.(pid)?.name ?? ''))));
    const sure = entry.pid !== undefined || meant.length < 2 || (called.size < 2 && [...called][0].includes(' '));
    const clear = sure || new Set(meant.filter((pid) => fameOf(names, [pid]) * 2 > best).map((pid) => names.player?.(pid)?.records?.[0] ?? pid)).size === 1;
    if (clear) for (const pid of meant) if (sure || fameOf(names, [pid]) === best) put(entries, pid, i);
  }
  // Russian and Arabic names may be loaded later.
  // (Other footballers may have come meanwhile, in a pause.)
  if (entries.size > 0 && list.known?.names === names) list.known.byScript.set(script, entries);
  return entries;
}

/**
 * The entries whose footballer the release gives this very name, though the list does not spell it so. Nobody when the
 * name means somebody else first, or when it is only his first name.
 */
function heldBy(list: NameList, names: FootballerNames, text: string): number[] {
  const own = holdersOfText(names, text);
  if (own.length === 0) return [];
  const entries = listedAs(list, names, text);
  const first = names.firstNamed?.(text) ?? [];
  const known = fameOf(names, own);
  const called = new Set(fameOf(names, first) > known ? first : first.filter((pid) => fameOf(names, [pid]) < known || !entries.has(pid)));
  return [...new Set(own.filter((pid) => entries.has(pid) && !called.has(pid) && fameOf(names, [pid]) * 2 >= known).flatMap((pid) => entries.get(pid)!))];
}

/** The entries whose footballer is written so in the spelling list. */
function bySpelling(list: NameList, names: FootballerNames, text: string): number[] {
  const own = names.spelled?.(text) ?? [];
  if (own.length === 0) return [];
  const entries = listedAs(list, names, text);
  // A nickname may be a lesser man's too, his whole name never is.
  // (Only the Latin name is known to be all of it; in other letters any name of several words, and no surname with its particle, is taken for one.)
  const typed = normalizeAnswer(text);
  const whole = [...holdersOfText(names, text), ...holdersTurned(names, text)].some((pid) => {
    const name = normalizeAnswer(names.player?.(pid)?.name ?? '');
    return name.includes(' ') && (compact(name) === compact(typed) || sorted(name) === sorted(typed) || (scriptOf(text) !== 'latin' && isLong(text)));
  });
  return [...new Set(own.flatMap((pid) => entries.get(pid) ?? []))].filter((i) => !anotherMan(names, text, list.entries[i], true, false, whole ? NAME_RULES.heardOf : NAME_RULES.household, true));
}

/** Every way the listed men are written in the spelling list, in the script of the text. */
const spelledForms = (list: NameList, names: FootballerNames, text: string): Map<number, Form[]> => finishIndex(spelledSteps(list, names, text));
function* spelledSteps(list: NameList, names: FootballerNames, text: string): Generator<void, Map<number, Form[]>> {
  if (list.spelled?.names !== names) list.spelled = { names, byScript: new Map() };
  const script = scriptOf(text);
  const held = list.spelled.byScript.get(script);
  if (held) return held;
  const forms: Forms = new Map();
  let read = 0;
  for (const [pid, who] of yield* listedSteps(list, names, text)) {
    if (++read % ENTRIES_A_STEP === 0) yield;
    for (const spelling of names.spellingsOf!(pid)) if (scriptOf(spelling) === script) for (const i of who) addForm(forms, normalizeAnswer(spelling), i);
  }
  const byLength = new Map<number, Form[]>();
  for (const form of forms.values()) {
    const same = byLength.get(form.key.length);
    if (same) same.push(form);
    else byLength.set(form.key.length, [form]);
  }
  // Nobody listed is spelt in this script: kept too, or every text would read the whole list again. Not while the names of the script may still come (see listedSteps).
  if ((forms.size > 0 || list.known?.byScript.has(script)) && list.spelled?.names === names) list.spelled.byScript.set(script, byLength);
  return byLength;
}

/** A first name alone is enough for the man it makes everybody think of. */
function knownByFirstName(names: FootballerNames | null, word: string, entry: NameEntry): boolean {
  if (!names?.firstNamed || !names.player) return false;
  const meant = identity(names, word, entry);
  const fame = fameOf(names, meant);
  if ([...meant].some((pid) => fameOf(names, [pid]) * 2 >= fame && normalizeAnswer(names.player!(pid)?.game ?? '') === word)) return true;
  const called = names.firstNamed(word);
  const holders = names.holders(word);
  const rival = fameOf(names, [...called, ...holders, ...(names.surnamed?.(word) ?? [])].filter((pid) => !meant.has(pid)));
  // It is on file as a name of his.
  if (holders.some((pid) => meant.has(pid)) && fame >= NAME_RULES.household && rival * 2 <= fame) return true;
  return called.some((pid) => meant.has(pid)) && !holders.some((pid) => !meant.has(pid) && fameOf(names, [pid]) >= NAME_RULES.wellKnown && normalizeAnswer(names.player!(pid)?.game ?? '') === word)
    && rival <= Math.min(fame / 2, NAME_RULES.household);
}

/**
 * The one answer of a question that is called by this word: it is on file as a name of his, or in the spelling list, and
 * nobody else, in the question or better known outside it, is called so. Two in the question are nobody, whoever is better known.
 */
function onlyOneCalled(list: NameList, names: FootballerNames | null, word: string, called: readonly number[]): number | null {
  if (!names?.firstNamed || !names.player || list.entries.length < 2) return null;
  const onFile = [...names.holders(word), ...(names.spelled?.(word) ?? [])];
  const everybody = [...onFile, ...names.firstNamed(word), ...(names.surnamed?.(word) ?? [])];
  const people = list.entries.map((entry) => identity(names, word, entry));
  // A listed man may be written without the word ("Zand" for Thorvik Zand) and is called so all the same.
  const so = people.flatMap((meant, i) => (called.includes(i) || everybody.some((pid) => meant.has(pid)) ? [i] : []));
  if (so.length !== 1) return null;
  const meant = people[so[0]];
  const fame = fameOf(names, meant);
  const others = everybody.filter((pid) => !meant.has(pid));
  return onFile.some((pid) => meant.has(pid)) && fame >= NAME_RULES.heardOf && fameOf(names, others) <= fame ? so[0] : null;
}

/**
 * The first of a listed person's two surnames ("Tomas Varnik" of "Tomas Varnik Orlen"): really a surname, nobody's first
 * name, not all of another footballer's name, and not what everybody calls somebody else.
 */
function firstSurname(names: FootballerNames, typed: string, entry: NameEntry): boolean {
  const word = typed.slice(typed.indexOf(' ') + 1);
  const surnamed = names.surnamed?.(word) ?? [];
  if (surnamed.length === 0 || !names.firstNamed || names.firstNamed(word).length > 0) return false;
  const meant = identity(names, typed, entry);
  const others = (pids: readonly string[]): string[] => pids.filter((pid) => !meant.has(pid));
  return (word === typed || others(names.holders(typed)).length === 0) && fameOf(names, others([...surnamed, ...names.holders(word)])) < NAME_RULES.household;
}

/** The same first name and surname, with or without more names between them: one man, not two, when a text fits both. */
const sameEnds = (a: string, b: string): boolean => {
  const [x, y] = [a.split(' '), b.split(' ')];
  return x.length > 1 && y.length > 1 && x[0] === y[0] && x[x.length - 1] === y[y.length - 1];
};

/**
 * The entries whose Latin name a text in another script sounds like ("ფარანი", "Farran"): nobody lists every way a foreign
 * name is written. Not when it is, or sounds more like, the name of somebody known who does not share the Latin one.
 * `whole`: only names of one word; `just`: written just as they sound.
 */
function byEar(list: NameList, index: NameIndex, typed: string, sound: Typed, names: FootballerNames | null, whole: boolean, just = whole): Reading | null {
  if (!maybeName(typed)) return null;
  let best = just ? 0 : Infinity;
  let found: Array<{ i: number; latin: string }> = [];
  for (const forms of whole ? [index.whole] : [index.whole, index.endings, index.aliasEndings]) {
    for (const form of forms.values()) {
      if (whole && form.words.includes(' ')) continue;
      // Two letters sound like too much ("TV").
      if (sound.ear.table.latin && form.key.length < 3) continue;
      // A bare first name typed by ear in Latin letters is a slip of it, not his name.
      if (sound.ear.table.latin && !index.whole.has(form.key) && index.first.has(form.words)) continue;
      form.sounds ??= new Map();
      let letters = form.sounds.get(sound.ear);
      if (!letters) form.sounds.set(sound.ear, (letters = firstSounds(sound.ear, form.words)));
      if (!letters.has(sound.text[0])) continue;
      const cost = heardAsName(sound, form.words);
      if (cost === null || cost > best) continue;
      if (cost < best) found = [];
      best = cost;
      for (const i of form.who) found.push({ i, latin: form.words });
    }
  }
  if (names && found.length > 0) {
    // (Asked for a whole name, `surnamed` gives everybody with its last word.)
    const called = [...names.holders(typed), ...(typed.includes(' ') ? [] : names.surnamed?.(typed) ?? [])];
    const heard = names.heard?.(typed).filter((man) => man.cost < best) ?? [];
    const listed = names.spelled?.(typed) ?? [];
    const spelt = sound.ear.table.latin ? names.near?.(typed) ?? [] : [];
    found = found.filter(({ i, latin }) => {
      const entry = list.entries[i];
      const person = latin.includes(' ');
      if (!person && cutFromAlias(index, latin) && lesserName(names, latin, entry)) return false;
      // A shortened name that is somebody else's own ("Luto Perrano" of "Luto Carlo Perrano"), as in Latin.
      if (person && !index.trusted[i].has(latin) && anotherMan(names, latin, entry, true, false, opensName(latin, entry) ? undefined : NAME_RULES.heardOf)) return false;
      const who = identity(names, latin, entry);
      const meant = new Set([...identity(names, typed, entry), ...who, ...names.holders(latin), ...(person ? [] : names.surnamed?.(latin) ?? [])]);
      // The spelling list has it for somebody else, and not for him.
      if (listed.length > 0 && !listed.some((pid) => meant.has(pid)) && fameOf(names, listed) * 2 >= fameOf(names, who)) return false;
      const others = [...called, ...heard.map((man) => man.pid)]
        // All of his name, and just how it sounds: men with a like surname are no rivals, as in Latin.
        .filter((pid) => !whole || !(names.player?.(pid)?.name ?? '').includes(' '))
        .filter((pid) => !meant.has(pid) && !(who.size === 0 && sameEnds(normalizeAnswer(names.player?.(pid)?.name ?? ''), latin)));
      const known = fameOf(names, others);
      // In Latin letters the spelling counts too: "Quelbrock" is Quellbrock's, though Quellbrook sounds the same.
      if (spelt.some((man) => !meant.has(man.pid) && fameOf(names, [man.pid]) * 2 >= fameOf(names, who) && man.distance < boundedTypoDistance(compact(typed), compact(latin), 4))) return false;
      // His whole name as typed: nobody wrote it for a man of another name.
      if (typed.includes(' ') && fameOf(names, others.filter((pid) => called.includes(pid))) >= NAME_RULES.heardOf) return false;
      if (others.length === 0 || (whole && known < NAME_RULES.heardOf)) return true;
      // Somebody well known is called exactly that: it is his name, however it sounds.
      return known < NAME_RULES.household && known * 2 <= fameOf(names, who) && fameOf(names, others.filter((pid) => called.includes(pid))) < NAME_RULES.wellKnown;
    });
  }
  if (found.length === 0) return null;
  // In Latin letters it is misspelt, in others only when a letter fits no sound.
  return pick([...new Set(found.map(({ i }) => i))], sound.ear.table.latin || best > 0 ? 'typo' : whole ? 'name' : 'surname');
}

/** Letters often doubled or left single by mistake: such a slip counts once, however many there are. */
const undoubled = (key: string): string => key.replace(/(.)\1+/gu, '$1');

/** How many slips `typed` is from `form`, with whether only the careful rule forgives it; null when none does. */
export function slipsFrom(typed: string, form: string, people = true): { distance: number; careful: boolean } | null {
  const shorter = Math.min(typed.length, form.length);
  const plain = shorter >= NAME_RULES.minForm ? NAME_RULES.slips(typed.length) : 0;
  const limit = people ? Math.max(plain, NAME_RULES.carefulSlips(shorter, Math.max(typed.length, form.length))) : plain;
  if (limit === 0 || Math.abs(typed.length - form.length) > limit + 1) return null;
  let distance = boundedTypoDistance(typed, form, limit);
  if (distance > 1 && shorter >= NAME_RULES.minForm && undoubled(typed) === undoubled(form)) distance = 1;
  if (distance > limit || digitsOf(typed) !== digitsOf(form)) return null;
  const careful = distance > plain;
  const opens = typed[0] === form[0] || (!careful && ALIKE.has(typed[0] + form[0]));
  return (careful || distance > 1) && !opens ? null : { distance, careful };
}

/** First letters that sound alike, so each is written for the other: Latin, Georgian, Greek, Russian, Arabic. */
const SOUNDS = ('ck cq kq cs cz sz xs gj jy iy hj vw bv uw fv '
  + 'კქ კყ ქყ გღ გკ ღხ ყხ ხჰ ხჟ ხჯ თტ თდ ტდ ფპ ბპ ბფ ვფ ვბ ვუ ცწ ცძ წძ ცს ძზ სზ ჩჭ ჩშ ჭჯ ჯძ ჯჟ ჟშ ჟზ იე '
  + 'κχ κγ γχ τδ τθ δθ πφ πβ βφ βμ σζ τσ τζ ιη ιυ ηυ γι οω εα οα '
  + 'кч кц аэ ву ия хж иы ий еэ еи эи ея оа ую яа вф ву гх гк кх зс зц сц дт бп шщ шч жш жз дж чц йя йе йю '
  + 'سص سث ثت زذ زظ ضد طت قك قغ كغ حه جغ فب').split(' ');
const ALIKE = new Set(SOUNDS.flatMap(([a, b]) => [a + b, b + a]));
/** The same word but for letters that sound alike. */
const sameSounds = (a: string, b: string): boolean => a.length === b.length && [...a].every((letter, i) => letter === b[i] || ALIKE.has(letter + b[i]));

/**
 * In a name of several words each word is near its own: a short one keeps its first letter and has one slip at most
 * ("Teo Brava" is two letters from "Teo Grana"), unless it is only cut ("Teo", "Teodor") or its first letter was missed
 * or swapped with the second ("Teo rana", "Teo rGana"), or is another letter of the same sound ("Kato" for "Cato").
 */
function wordByWord(typed: string, form: string): boolean {
  const [a, b] = [typed.split(' '), form.split(' ')];
  if (a.length === 1 || a.length !== b.length) return true;
  // The surname is right and the first name opens the same: another form of it ("Zorn Varnik", "Zorben Varnik").
  const surname = a[a.length - 1];
  const sure = surname === b[b.length - 1] && surname.length >= NAME_RULES.minForm;
  return a.every((word, i) => {
    if (sure && i === 0 && word.length >= 3 && word.slice(0, 2) === b[i].slice(0, 2)) return true;
    const shorter = Math.min(word.length, b[i].length);
    const slips = Math.min(boundedTypoDistance(word, b[i], 2), boundedTypoDistance(undoubled(word), undoubled(b[i]), 2));
    if (sure && i === 0 && shorter >= NAME_RULES.minForm && slips <= 2 && ALIKE.has(word[0] + b[i][0])) return true;
    return slips === 0 || (shorter >= 3 && (word.startsWith(b[i]) || b[i].startsWith(word)))
      || (word[0] === b[i][0] ? slips <= (shorter >= NAME_RULES.minForm ? 2 : 1) : shorter > NAME_RULES.minForm && slips <= 1)
      || (shorter >= 3 && sameSounds(word, b[i]))
      || (shorter >= 2 && (word === b[i].slice(1) || (word.length === b[i].length && word === b[i][1] + b[i][0] + b[i].slice(2))));
  });
}

/** Found only by cutting an alias: a name nobody vouches for. */
const cutFromAlias = (index: NameIndex, words: string): boolean => {
  const key = compact(words);
  return index.aliasEndings.has(key) && !index.whole.has(key) && !index.endings.has(key);
};

const asManyWords = (a: string, b: string): boolean => a.split(' ').length === b.split(' ').length;

const pick = (who: readonly number[], how: 'name' | 'surname' | 'order' | 'typo'): Reading =>
  (who.length === 1 ? { kind: 'one', index: who[0], how } : { kind: 'several', indexes: [...who], how });

/**
 * Whom a typed text names on the list. In order: a whole name, an alias or a surname (spaces, accents and the Arabic
 * article ignored), a way he is written in the spelling list, the same words in another order, a one-word name as it
 * sounds in another script, the first of two
 * surnames, a first name everybody knows him by, a name the release has for him, a name as it sounds, then a slip. A
 * shortened name of several words and a slip never count when the text is another footballer's own name (`anotherMan`).
 * Then a badly misspelt name (`farOff`), but not while it is still being typed (`typing`): half a name is near many.
 * Last, on a `whole` list (everybody the question can mean, those already used too), a text listed as his only there:
 * whoever off the list is called so. `anyone`: every entry is as right as the next, so nobody has to be told apart.
 */
export function readName(list: NameList, given: string, names: FootballerNames | null, { typing = false, whole = false, anyone = false }: { typing?: boolean; whole?: boolean; anyone?: boolean } = {}): Reading {
  const read = readAnywhere(list, given, names, typing);
  if (!whole || typing || 'how' in read) return read;
  const own = namedInPlace(list, given, names, { anyone });
  if (own.length > 0) return pick(own, 'name');
  const near = 'otherTeam' in read && read.otherTeam ? null : nearestListed(list, given, names);
  return near === null ? read : { kind: 'one', index: near, how: 'typo' };
}

const soundsAlike = (a: string, b: string): boolean => ALIKE.has(a + b);

/**
 * The one entry a text is clearly nearest to, by how people mistype (mistyped.ts), or whose name it is the start of: a
 * whole mistake nearer than every other entry. `part`: how much of a name its start must be.
 */
function nearestEntry(key: string, forms: Iterable<{ key: string; words: string; letters: number; who: readonly number[]; bare?: true }>, most: number, part: number, fits: (words: string) => boolean): { at: number; cost: number; form: string; begun: boolean } | null {
  const costs = new Map<number, { cost: number; form: string; begun: boolean }>();
  const letters = lettersOf(key);
  let best = Infinity;
  for (const form of forms) {
    if (form.key.length < 3 || form.key.length + most * 2 < key.length) continue;
    const begun = !form.bare && key.length >= NAME_RULES.minForm && key.length >= form.key.length * part && form.key.startsWith(key) && insideAWord(key, form.words);
    // (The cheapest mistake is two letters alike: each costs half and changes two letters at most.)
    if (!begun && farApart(letters, form.letters, Math.floor((Math.min(most, best) + 1) * 4))) continue;
    const cost = begun && form.key !== key ? 0.5 : mistyped(key, form.key, Math.min(most, best) + 1, soundsAlike);
    if (cost === Infinity || (!begun && !fits(form.words))) continue;
    for (const i of form.who) if (cost < (costs.get(i)?.cost ?? Infinity)) costs.set(i, { cost, form: form.key, begun });
    best = Math.min(best, cost);
  }
  if (best > most) return null;
  const near = [...costs].filter(([, { cost }]) => cost < best + 1);
  if (near.length !== 1) return null;
  const [at, { cost, form, begun }] = near[0]!;
  // With another first letter it must be nearer.
  return form[0] !== key[0] && !soundsAlike(key[0]!, form[0]!) && cost > most * 0.6 ? null : { at, cost, form, begun };
}

/** The text breaks off inside a word of the name: whole words of it are read by their own rules. */
function insideAWord(key: string, words: string): boolean {
  let end = 0;
  return !words.split(' ').some((word) => (end += word.length) === key.length);
}

/** Per script the forms by length, without an initial and a surname: read once for each index. */
const formsByScript = new WeakMap<NameIndex, Map<string, Map<number, Form[]>>>();
function* formsNear(index: NameIndex, script: string, letters: number): Generator<Form> {
  let scripts = formsByScript.get(index);
  if (!scripts) {
    scripts = new Map();
    // (Not what is only cut from an alias: nobody vouches for that.)
    for (const [length, forms] of index.slips[0]!) for (const form of forms) {
      if (form.words[1] === ' ') continue;
      const held = scripts.get(scriptOf(form.key)) ?? new Map<number, Form[]>();
      scripts.set(scriptOf(form.key), held);
      const same = held.get(length);
      if (same) same.push(form);
      else held.set(length, [form]);
    }
    formsByScript.set(index, scripts);
  }
  const held = scripts.get(script);
  const most = mostFor(letters) + 1;
  for (let length = Math.max(3, Math.floor(letters - most)); held && length <= Math.ceil(letters + Math.max(most, letters * 0.7)); length += 1) yield* held.get(length) ?? [];
}

/** Below this fame hardly anybody has heard of a footballer. */
const NOBODY_KNOWS = 8;
/** On a longer list somebody is near to almost anything. */
const LONG_LIST = 60;
/** How many letters may be wrong for that cost: two that only sound alike cost no more than one that is wrong. */
const slipsWithin = (cost: number): number => Math.min(4, Math.ceil(cost * 2));
/** What a text of so many letters may cost. */
const mostFor = (letters: number, entries = 0): number => (letters <= NAME_RULES.minForm ? 1 : letters * (entries > LONG_LIST ? 0.25 : 0.33));

/** Whether `nearestListed` can read the text at all: asked before a list is made only for it. */
export function mayBeNearest(given: string, names: FootballerNames): boolean {
  const { length } = compact(normalizeAnswer(given));
  return config.NAME_NEAREST_LISTED === 'on' && length >= 4 && length <= 24 && !!names.reads?.(given);
}

/**
 * Last of all on a question's own list: the one entry there the text is clearly nearest to. Not when it is somebody
 * else's name as typed, nor when somebody off the list people have heard of is nearer, or as near and as well known. `finished`: the start of a name
 * is nobody's, at most its last letter may be missing.
 */
export function nearestListed(list: NameList, given: string, names: FootballerNames | null,
  { teams = currentTeamNames(), everywhere = currentTeamNames(), finished = false }: { teams?: readonly TeamNames[]; everywhere?: readonly TeamNames[]; finished?: boolean } = {}): number | null {
  const typed = normalizeAnswer(given);
  const key = compact(typed);
  if (config.NAME_NEAREST_LISTED !== 'on' || list.entries.length < NAME_RULES.ownList || key.length < 4 || key.length > 24 || countryKeys().has(key)) return null;
  const people = ofPeople(list, names);
  if (!people) return nearestTeam(list, given, teams, everywhere);
  if (!names?.rivals || !names.reads?.(given) || namesPending(names, given) || everywhere.some((team) => team.all(given).length > 0)) return null;
  if (list.index?.people !== people) list.index = finishIndex(indexSteps(list, people));
  if (list.entries.length > LONG_LIST && key.length < NAME_RULES.minForm) return null;
  const near = nearestEntry(key, formsNear(list.index, scriptOf(given), key.length), mostFor(key.length, list.entries.length), finished ? Infinity : list.entries.length > LONG_LIST ? 0.75 : 0.6, (words) => eachWordNear(names, typed, words));
  if (!near || (finished && key.length < near.form.length - 1)) return null;
  const meant = identity(names, given, list.entries[near.at]!);
  const fame = fameOf(names, meant);
  const notHim = (pid: string): boolean => !meant.has(pid);
  const holders = holdersOfText(names, given).filter(notHim);
  const called = [...holders, ...[...names.surnamed?.(given) ?? [], ...names.firstNamed?.(given) ?? [], ...names.spelled?.(given) ?? []].filter(notHim)];
  // Somebody else's name as typed: only when hardly anybody knows him, and one plain mistake away.
  if (called.length > 0 && (typed.includes(' ') || near.cost > 1 || fameOf(names, called) >= NOBODY_KNOWS)) return null;
  // Begun like his, and like the name of somebody else not far less known.
  if (near.begun && names.startingWith?.(typed).some((pid) => notHim(pid) && fameOf(names, [pid]) >= Math.min(NAME_RULES.wellKnown, fame / 3))) return null;
  const nearer = names.rivals(typed, slipsWithin(near.cost)).some((man) => {
    if (!notHim(man.pid) || man.form === near.form) return false;
    const his = mistyped(key, man.form, near.cost, soundsAlike);
    const known = fameOf(names, [man.pid]);
    return his < near.cost ? known >= NAME_RULES.heardOf : his === near.cost && known >= NAME_RULES.household && known >= fame;
  });
  return nearer ? null : near.at;
}

/** The same on a list of clubs or national teams, by a whole name of theirs or by one word of it. */
function nearestTeam(list: NameList, given: string, teams: readonly TeamNames[], everywhere: readonly TeamNames[]): number | null {
  const { kind } = teamsOf(list, teams);
  const key = teamWords(given).join('') || compact(normalizeAnswer(given));
  if (!kind?.near || key.length < 4 || everywhere.some((names) => names.all(given).length > 0)) return null;
  const said = teamWords(given);
  const script = scriptOf(given);
  const ownForms = (entry: NameEntry): ReadonlySet<string> => new Set(entry.names.map((name) => teamWords(name).join('')));
  const forms = list.entries.flatMap((entry, i) => teamForms(entry).flatMap(({ words, form, letters }) => [
    { key: form, words: words.join(' '), letters, who: [i], ...(ownForms(entry).has(form) ? {} : { bare: true as const }) },
    // One word of a name of several, typed alone: of its own names, for an alias holds words of any country ("Republic").
    ...(said.length === 1 && words.length > 1 && ownForms(entry).has(form) ? words.filter((word) => word.length >= NAME_RULES.minForm && !emptyWord(word) && word !== key).map((word) => ({ key: word, words: word, letters: lettersOf(word), who: [i], bare: true as const })) : []),
  ])).filter((form) => scriptOf(form.key) === script && digitsOf(form.key) === digitsOf(key));
  const near = nearestEntry(key, forms, mostFor(key.length), 0.5, (words) => wordsNear(said, words.split(' '), boundedTypoDistance(key, compact(words), 6)));
  if (!near) return null;
  const entry = list.entries[near.at]!;
  if (isOtherSide(given, [...entry.names, ...(entry.aliases ?? [])])) return null;
  const own = new Set(entry.teams ?? [...entry.names, ...(entry.aliases ?? [])].flatMap((name) => kind.of(name)));
  if (own.size === 0 || meansAnother(everywhere, given, own)) return null;
  const fame = Math.max(0, ...[...own].map((eid) => kind.fame?.(eid) ?? 0));
  const another = (team: { eid: string; fame: number }): boolean => !own.has(team.eid) && team.fame * 2 > fame;
  // A word other clubs have too ("Rovers"), begun or misspelt, says of none of them that it is meant.
  if (!teamForms(entry).some(({ form }) => form === near.form) && (meansAnother(everywhere, near.form, own) || everywhere.some((names) => names.withWord?.(near.form).some(another)))) return null;
  if (near.begun && everywhere.some((names) => names.startingWith?.(key).some(another))) return null;
  const slips = near.begun ? 1 : boundedTypoDistance(key, near.form, 6);
  return everywhere.some((names) => names.near?.(key, slips).some((team) => another(team) || (!own.has(team.eid) && team.distance < slips))) ? null : near.at;
}

/**
 * Whom of a whole list a text means there though not everywhere (`listedInPlace`): one, or with `anyone` maybe several. Ask
 * it for a text the game takes for nobody of the list. `takes`: whom of it the game's own rules take a text for.
 */
export function namedInPlace(list: NameList, given: string, names: FootballerNames | null, { anyone = false, takes }: { anyone?: boolean; takes?: (text: string) => Iterable<number> } = {}): number[] {
  if (!names?.inPlace?.(given).length || !ofPeople(list, names)) return [];
  const read = (text: string): readonly number[] => {
    const said = readAnywhere(list, text, names, false);
    return said.kind === 'one' ? [said.index] : said.kind === 'several' ? said.indexes : [];
  };
  return listedInPlace(names, given, {
    mine: (pids) => {
      const entries = listedAs(list, names, given);
      const alone = list.entries.length === 1 && !list.entries[0]!.pid ? theOneMan(names, given, list.entries[0]!) : null;
      return pids.flatMap((pid) => (alone && !alone.has(pid) ? [] : entries.get(pid) ?? []));
    },
    ...(anyone || list.entries.length === 1 ? {} : { others: (key: string) => [given, key].flatMap((text) => [...read(text), ...(takes?.(text) ?? [])]).concat(calledSo(list, names, given, key)) }),
  });
}

/**
 * Which one footballer the names of a hidden answer are of, by all his ids: nobody when two men are called so, for a text of
 * the one must not be the other's. Told by the Latin names, for the others may still be loading.
 */
function theOneMan(names: FootballerNames, text: string, entry: NameEntry): ReadonlySet<string> {
  if (![...entry.names, ...(entry.aliases ?? [])].some((name) => scriptOf(name) === 'latin' && isLong(name))) return new Set();
  const him = identity(names, text, entry);
  return new Set([...him].map((pid) => names.player?.(pid)?.records?.[0] ?? pid)).size === 1 ? him : new Set();
}

/** Who of a list is called what, for texts in one script: every word of his names and every run of them, without spaces. */
interface Parts {
  byKey: Map<string, number[]>;
  /** Who each entry may be. */
  men: Array<ReadonlySet<string>>;
  /** The Latin ones by the letter they are heard to start with, from the first text that is heard with this script. */
  sounds?: Map<string, string[]>;
}

function partsIn(list: NameList, names: FootballerNames, text: string): Parts {
  if (list.parts?.names !== names) list.parts = { names, byScript: new Map() };
  const script = scriptOf(text);
  const held = list.parts.byScript.get(script);
  if (held) return held;
  const parts: Parts = { byKey: new Map(), men: list.entries.map((entry) => identity(names, text, entry)) };
  for (const [i, entry] of list.entries.entries()) {
    const release = [...parts.men[i]!].flatMap((pid) => { const man = names.player?.(pid); return man ? [man.name, man.game, ...man.aliases] : []; });
    for (const name of new Set([...entry.names, ...(entry.aliases ?? []), ...release].map(normalizeAnswer))) {
      const words = name.split(' ');
      for (let from = 0; from < words.length; from += 1) {
        let run = '';
        for (let to = from; to < words.length; to += 1) put(parts.byKey, (run += words[to]), i);
      }
    }
  }
  list.parts.byScript.set(script, parts);
  return parts;
}

/** The Latin names among them that a text in other letters is just how to say. */
function saidLike(parts: Parts, sound: Typed): string[] {
  if (!parts.sounds) {
    parts.sounds = new Map();
    for (const key of parts.byKey.keys()) if (/^[a-z]+$/.test(key)) for (const letter of firstSounds(sound.ear, key)) {
      const same = parts.sounds.get(letter);
      if (same) same.push(key);
      else parts.sounds.set(letter, [key]);
    }
  }
  const { length } = sound.text;
  return (parts.sounds.get(sound.text[0]!) ?? []).filter((form) => form.length <= length * 2 + 2 && form.length >= length - 4 && heardAsName(sound, form, 0) !== null);
}

/**
 * The entries a text may be a name of, or any words of one in a row: by the names the list and the release have for them,
 * by the spelling list, and for a text that is not in Latin letters also when it is just how one sounds, for few men have
 * their first name in every script. (A name it only sounds like is the reader's to find.)
 */
function calledSo(list: NameList, names: FootballerNames, given: string, key: string): number[] {
  const parts = partsIn(list, names, given);
  const { byKey, men } = parts;
  const single = !normalizeAnswer(given).includes(' ');
  const pids = new Set([...names.holders(given), ...holdersOfText(names, key), ...(names.spelled?.(key) ?? []), ...(single ? [...names.surnamed?.(given) ?? [], ...names.firstNamed?.(given) ?? []] : [])]);
  const sound = earFor(key);
  const heard = sound ? saidLike(parts, sound) : [];
  return [...byKey.get(key) ?? [], ...heard.flatMap((form) => byKey.get(form)!), ...men.flatMap((his, i) => ([...his].some((pid) => pids.has(pid)) ? [i] : []))];
}

function readAnywhere(list: NameList, given: string, names: FootballerNames | null, typing: boolean): Reading {
  const input = initialApart(list, given, names);
  const read = readAsTyped(list, input, names);
  if (read.kind === 'one' && read.how === 'typo' && !list.index?.people && otherTeam(list, read.index, input)) return { kind: 'unknown', otherTeam: true };
  if (config.NAME_NEAREST_LISTED === 'on' && read.kind === 'one' && !list.index?.people) {
    const { names: own, aliases = [] } = list.entries[read.index];
    if (isOtherSide(input, [...own, ...aliases]) && teamsOf(list, currentTeamNames()).kind) return { kind: 'unknown', otherTeam: true };
  }
  if (!typing && read.kind === 'unknown' && !read.otherTeam && !list.index?.people) {
    const team = farTeam(list, input);
    if (team !== null) return { kind: 'one', index: team, how: 'typo' };
  }
  if (typing || read.kind !== 'unknown' || !names?.rivals || !list.index?.people || holdersOfText(names, input).length > 0) return read;
  const found = (text: string, turned: boolean): Reading | null => {
    const again = readAsTyped(list, text, names, turned);
    if (again.kind !== 'one' && again.kind !== 'several') return null;
    return turned || again.how !== 'typo' ? again : null;
  };
  const typed = normalizeAnswer(input);
  // A finger on the digits above the letters ("Varnik7"), a title.
  const plain = typed.replace(/\p{N}+/gu, '').replace(TITLE, '').trim();
  if (plain !== typed && compact(plain).length >= NAME_RULES.minForm - 1 && !/\p{N}/u.test([...list.index.whole.keys()].join(''))) return readAnywhere(list, plain, names, false);
  const words = typed.split(' ');
  if (words.length > 1 && words.length < 5) {
    // The surname first, and misspelt ("Varnyk Tomas").
    const turned = words.length < 4 ? [...new Set([[words[words.length - 1], ...words.slice(0, -1)].join(' '), [...words.slice(1), words[0]].join(' ')])] : [];
    for (const order of turned) { const again = found(order, true); if (again) return again; }
    // His country beside his name, unless it is a man's own ("Varnik Jordan" of a Jordan Varnik).
    const again = countryKeys().has(words[words.length - 1]) && names.holders([words[words.length - 1], ...words.slice(0, -1)].join(' ')).length === 0 ? found(words.slice(0, -1).join(' '), false) : null;
    if (again) return again;
  }
  const far = farOff(list, typed, names) ?? cutOff(list, typed, names);
  return far === null ? read : { kind: 'one', index: far, how: 'typo' };
}

/** Its names, and its aliases in a script none of them is in: those are the only names it has there. */
const partsOf = (entry: NameEntry): string[] => {
  const scripts = new Set(entry.names.map(scriptOf));
  const names = [...entry.names, ...(entry.aliases ?? []).filter((alias) => !scripts.has(scriptOf(alias)))];
  return [...new Set(names.map((name) => ` ${teamWords(name).join(' ')} `))];
};

/** The clubs or the national teams, when at least half of the entries are some. */
function teamsOf(list: NameList, asked: readonly TeamNames[]): NonNullable<NameList['teams']> {
  if (list.teams?.asked === asked) return list.teams;
  const held = (entry: NameEntry, names: TeamNames): number => [...entry.names, ...(entry.aliases ?? [])].filter((name) => names.holds(name)).length;
  const [best] = asked.map((names) => ({ names, known: list.entries.filter((entry) => held(entry, names) > 0).length })).sort((a, b) => b.known - a.known);
  const kind = best && best.known * 2 >= list.entries.length ? best.names : null;
  // A national team among clubs, or a club among them, is not what a word of its name makes anybody think of.
  const stranger = (entry: NameEntry): boolean => asked.some((names) => names !== kind && held(entry, names) > held(entry, kind!));
  return (list.teams = { asked, kind, parts: kind ? list.entries.map((entry) => (stranger(entry) ? [] : partsOf(entry))) : [] });
}

/** The text is the name or alias of other teams only, listed or not, so no slip of this one: two real clubs can be a letter apart. */
function otherTeam(list: NameList, at: number, given: string): boolean {
  const { kind } = teamsOf(list, currentTeamNames());
  const called = kind?.all(given) ?? [];
  const entry = list.entries[at]!;
  const own = new Set(called.length === 0 ? [] : entry.teams ?? [...entry.names, ...(entry.aliases ?? [])].flatMap((name) => kind!.of(name)));
  // An entry the directory does not know may be that very team under another spelling.
  return own.size > 0 && !called.some((eid) => own.has(eid));
}

/**
 * On a fixed list of clubs or national teams, a word (or some in a row) of the name of exactly one entry still open is
 * enough: "Rovers" when one Rovers is left. Never a word any team may have ("Club"), nor one that is all of a team's own
 * name, listed or not: "Vellmora" is not Real Vellmora when a FC Vellmora exists, nor what an answer already found or a
 * better known team goes by. Ask it for a text `readName` places nowhere open. `all`: every team loaded, when `teams` are
 * only those of the list's own release.
 */
export function readPartOfOne(list: NameList, given: string, open: (index: number) => boolean, teams: readonly TeamNames[], all = teams): number | null {
  const words = teamWords(given);
  // (A list of footballers can have as many surnames that are also clubs.)
  if (!tellsTeam(words) || list.index?.people) return null;
  const { kind, parts } = teamsOf(list, teams);
  if (!kind) return null;
  const part = ` ${words.join(' ')} `;
  const holders = parts.flatMap((names, i) => (names.some((name) => name.includes(part)) ? [i] : []));
  // What an answer already found goes by is that one again.
  const whole = words.join('');
  const asGiven = aliasKey(given);
  if (list.entries.some((entry, i) => !open(i) && (parts[i]!.some((name) => name.replaceAll(' ', '') === whole)
    || [...entry.names, ...(entry.aliases ?? [])].some((name) => { const key = aliasKey(name); return key === whole || key === asGiven; })))) return null;
  const left = holders.filter(open);
  if (left.length !== 1) return null;
  // ("Vellmora del" is Vellmora del Norte, unfinished, not Vellmora.)
  if (parts[left[0]!]!.includes(part) && PARTICLES.has(normalizeAnswer(given).split(' ').at(-1)!)) return null;
  const entry = list.entries[left[0]!]!;
  const teamsBy = (names: readonly string[]): string[] => names.flatMap((name) => all.flatMap((team) => team.of(name)));
  // (An alias two teams go by says of neither that it is the entry, when another of its names does.)
  const own = entry.teams ?? [teamsBy(entry.names), entry.aliases?.flatMap((name) => all.flatMap((team) => team.named(name))) ?? [], teamsBy(entry.aliases ?? [])].find((ids) => ids.length > 0) ?? [];
  return meansAnother(all, given, new Set(own)) ? null : left[0]!;
}

/**
 * An initial and a surname typed as one ("TVarnik"), with a space between them. Not of a club ("ACmilvan"), nor when the
 * capital is a finger on the wrong key ("DArnik"): what follows it is then no name as it stands.
 */
function initialApart(list: NameList, given: string, names: FootballerNames | null): string {
  const joined = /^\s*(\p{Lu})(\p{Lu}\p{Ll}{3}.*)$/u.exec(given.normalize('NFKC'));
  if (!joined || !ofPeople(list, names)) return given;
  const apart = `${joined[1]} ${joined[2]}`;
  if (readAsTyped(list, apart, names).kind !== 'unknown') return apart;
  const rest = readAsTyped(list, joined[2], names);
  return rest.kind === 'unknown' || ('how' in rest && rest.how === 'typo') ? given : apart;
}

const TITLE = /^(?:sir|сэр|сер|სერ|σερ|السير) /u;

/** The one listed man a badly misspelt text can mean: nobody else people have heard of is spelt as near to it, or sounds like it. */
function farOff(list: NameList, typed: string, names: FootballerNames): number | null {
  const key = compact(typed);
  const single = !typed.includes(' ');
  if (key.length < 4 || namesPending(names, typed) || holdersOfText(names, typed).length > 0 || names.spelled?.(typed).length || countryKeys().has(key)) return null;
  if (!single && names.holders(typed.split(' ').reverse().join(' ')).length > 0) return null;
  if (single && [names.surnamed?.(typed), names.firstNamed?.(typed)].some((who) => who?.length)) return null;
  const index = list.index!;
  const letters = lettersOf(key);
  let distance = Infinity;
  let mine = new Set<number>();
  let forms = new Set<string>();
  // Near a name of his, or one slip at most from a way he is misspelt already.
  let near = false;
  const spelled = names.spellingsOf ? spelledForms(list, names, typed) : null;
  for (const byLength of [...index.slips, ...(spelled ? [spelled] : [])]) {
    for (let length = Math.max(4, key.length - 4); length <= key.length + 4; length += 1) {
      for (const form of byLength.get(length) ?? []) {
        const least = Math.min(length, key.length);
        const opens = form.key[0] === key[0] || ALIKE.has(key[0] + form.key[0]);
        const limit = Math.min(distance, NAME_RULES.farSlips(least) - (opens ? 0 : 1));
        if (limit < 1 || (byLength === spelled && !opens) || (single && form.words[1] === ' ') || farApart(letters, form.letters, limit * 2)) continue;
        const slips = boundedTypoDistance(key, form.key, limit);
        if (slips > limit || !eachWordNear(names, typed, form.words) || (!index.whole.has(form.key) && index.first.has(form.words))) continue;
        if (slips < distance) { mine = new Set(); forms = new Set(); near = false; }
        distance = slips;
        near ||= byLength !== spelled || slips <= 1;
        forms.add(form.key);
        for (const i of form.who) mine.add(i);
      }
    }
  }
  if (mine.size !== 1) return null;
  const [i] = mine;
  const meant = identity(names, typed, list.entries[i]);
  if (meant.size === 0) return null;
  const fame = fameOf(names, meant);
  // On a question's own list he is the likely meaning: as near, only somebody everybody knows, and no less than him, is another.
  const listed = near && config.NAME_NEAREST_LISTED === 'on' && list.entries.length >= NAME_RULES.ownList && compact(typed).length >= 6;
  const rival = (pid: string): boolean => (listed ? fameOf(names, [pid]) >= Math.max(NAME_RULES.household, fame) : fameOf(names, [pid]) * 2 > fame);
  const others = names.rivals!(typed, distance).some((man) => !meant.has(man.pid) && !forms.has(man.form) && (man.distance < distance || rival(man.pid)));
  const his = new Set([...meant].map((pid) => lastWord(names, pid)));
  return others || names.heard?.(typed).some((man) => !meant.has(man.pid) && !his.has(lastWord(names, man.pid))) ? null : i;
}
/**
 * The one person of a question's list whose name was sent before it was finished ("Tomas Varn" of Tomas Varnik): all of his
 * name but the end of his surname. Nobody else of the list, and no well-known footballer anywhere, goes on like that. In
 * Latin letters only: elsewhere not every footballer's first name is known.
 */
function cutOff(list: NameList, typed: string, names: FootballerNames): number | null {
  if (config.NAME_NEAREST_LISTED !== 'on' || list.entries.length < NAME_RULES.ownList) return null;
  const words = typed.split(' ');
  const last = words[words.length - 1];
  if (words.length < 2 || last.length < 3 || words[0].length < 3 || scriptOf(typed) !== 'latin' || holdersOfText(names, typed).length > 0) return null;
  const goesOn = (name: string): boolean => {
    const his = normalizeAnswer(name).split(' ');
    return his.length >= words.length && words.every((word, i) => (i < words.length - 1 ? his[i] === word : his[i].length > word.length && his[i].startsWith(word)));
  };
  // No letter of the surname, no guess: "Tomas Alb" of Tomas Alberto Varnik.
  const toTheEnd = (name: string): boolean => normalizeAnswer(name).split(' ').length === words.length && goesOn(name);
  const mine = list.entries.flatMap((entry, i) => ([...entry.names, ...(entry.aliases ?? [])].some(goesOn) ? [i] : []));
  if (mine.length !== 1) return null;
  const meant = identity(names, typed, list.entries[mine[0]]);
  const fame = fameOf(names, meant);
  // (`firstNamed` holds nobody less known than that: a better known one could not be seen.)
  if (fame < NAME_RULES.wellKnown || !list.entries[mine[0]].names.some(toTheEnd)) return null;
  const others = (names.firstNamed?.(words[0]) ?? []).filter((pid) => {
    const man = meant.has(pid) ? undefined : names.player?.(pid);
    return man !== undefined && [man.name, man.game, ...man.aliases, ...(names.spellingsOf?.(pid) ?? [])].some(goesOn);
  });
  return others.length > 0 ? null : mine[0];
}

let countryNames: Array<{ name: string; letters: ReturnType<typeof lettersOf>; codes: ReadonlySet<string> }> | undefined;
const countries = () => (countryNames ??= [...countryCodes()].map(([name, codes]) => ({ name, letters: lettersOf(name), codes })));

interface TeamForm { words: readonly string[]; form: string; letters: ReturnType<typeof lettersOf> }
const teamFormsOf = new WeakMap<object, TeamForm[]>();
/** A club's names as they are compared, made once for each entry of a list. */
function teamForms(entry: NameEntry): TeamForm[] {
  let forms = teamFormsOf.get(entry);
  if (!forms) {
    forms = [...entry.names, ...(entry.aliases ?? [])].map((name) => teamWords(name)).map((words) => ({ words, form: words.join('') })).filter(({ form }) => form.length >= 4).map((made) => ({ ...made, letters: lettersOf(made.form) }));
    teamFormsOf.set(entry, forms);
  }
  return forms;
}

/**
 * Every word typed is a misspelt one of the other name, each of another: none is left over ("Dostrova B") and none is
 * another word ("North" of "South", "Union" of "United"). Written as one word it may be off by what its shortest word may.
 */
function wordsNear(typed: readonly string[], form: readonly string[], slips: number): boolean {
  if (typed.length !== form.length) return typed.length === 1 && slips <= Math.max(1, NAME_RULES.farSlips(Math.min(...form.map((word) => word.length))));
  if (typed.length < 2) return true;
  const open = [...form];
  return typed.every((word, i) => {
    const at = open.findIndex((other) => {
      // Only the first word may open with another letter, one slip fewer then ("Norven" is no "Sorven" after it).
      const opens = word[0] === other[0] || ALIKE.has(word[0] + other[0]);
      const limit = opens ? NAME_RULES.farSlips(Math.min(word.length, other.length)) : i > 0 ? 0 : NAME_RULES.farSlips(Math.min(word.length, other.length)) - 1;
      return word === other || (limit > 0 && (sameSounds(word, other) || boundedTypoDistance(word, other, limit) <= limit));
    });
    if (at >= 0) open.splice(at, 1);
    return at >= 0;
  });
}

/**
 * The one club or national team of a question's list a badly misspelt name is clearly nearest to ("Marvanol" of
 * "Marvenal"), as `farOff` is for people. Not when the text is a team's or a country's own name, when two of the list are
 * as near, or when another team anywhere is nearer, or as near and nearly as well known. `teams`: of which kind the list is.
 */
export function farTeam(list: NameList, given: string, teams: readonly TeamNames[] = currentTeamNames(), everywhere: readonly TeamNames[] = currentTeamNames()): number | null {
  if (config.NAME_NEAREST_LISTED !== 'on' || list.entries.length < NAME_RULES.ownList) return null;
  const typed = normalizeAnswer(given);
  const said = teamWords(given);
  const key = said.join('') || compact(typed);
  const { kind } = teamsOf(list, teams);
  if (key.length < 4 || !kind?.near || countryKeys().has(compact(typed)) || everywhere.some((names) => names.all(given).length > 0)) return null;
  const letters = lettersOf(key);
  let distance = Infinity;
  let mine = new Set<number>();
  for (const [i, entry] of list.entries.entries()) {
    if (isOtherSide(given, [...entry.names, ...(entry.aliases ?? [])])) continue;
    for (const { words, form, letters: his } of teamForms(entry)) {
      if (digitsOf(form) !== digitsOf(key)) continue;
      const opens = form[0] === key[0] || ALIKE.has(key[0] + form[0]);
      const limit = Math.min(distance, NAME_RULES.farSlips(Math.min(form.length, key.length)) - (opens ? 0 : 1));
      if (limit < 1 || farApart(letters, his, limit * 2)) continue;
      const slips = boundedTypoDistance(key, form, limit);
      if (slips > limit || !wordsNear(said, words, slips)) continue;
      if (slips < distance) mine = new Set();
      distance = slips;
      mine.add(i);
    }
  }
  if (mine.size !== 1) return null;
  const [i] = mine;
  const entry = list.entries[i];
  const own = new Set(entry.teams ?? [...entry.names, ...(entry.aliases ?? [])].flatMap((name) => kind.of(name)));
  if (own.size === 0) return null;
  const fame = Math.max(...[...own].map((eid) => kind.fame?.(eid) ?? 0));
  if (everywhere.some((names) => names.near?.(key, distance).some((team) => !own.has(team.eid) && (team.distance < distance || team.fame * 2 > fame)))) return null;
  // A country in another language is its own name there ("Marvenia" typed "Marvenija").
  const forms = new Set([...entry.names, ...(entry.aliases ?? [])].map((name) => compact(normalizeAnswer(name))));
  // (Not when it is the same country in one more language.)
  const codes = new Set([...forms, ...teamForms(entry).map(({ form }) => form)].flatMap((form) => [...(countryCodes().get(form) ?? [])]));
  return countries().some(({ name, letters: its, codes: whose }) => Math.abs(name.length - key.length) <= distance && !farApart(letters, its, distance * 2) && ![...whose].some((code) => codes.has(code))
    && boundedTypoDistance(key, name, distance) <= distance && !kind.of(name).some((eid) => own.has(eid))) ? null : i;
}

/** Each word of a name of several is a misspelt one of his, not another word. */
function eachWordNear(names: FootballerNames, typed: string, form: string): boolean {
  const [a, b] = [typed.split(' '), form.split(' ')];
  if (a.length !== b.length) return a.length === 1;
  const last = a.length - 1;
  // One of the two is right: the other may be further off, unless it is another first name.
  if (last === 1 && a[1] === b[1] && a[1].length > 3 && a[0][0] === b[0][0]) return !names.firstNamed?.(a[0]).length;
  const more = last === 1 && a[0] === b[0] && a[0].length > 3 ? 1 : 0;
  return a.length === 1 || a.every((word, i) => {
    const least = Math.min(word.length, b[i].length);
    const opens = word[0] === b[i][0] || ALIKE.has(word[0] + b[i][0]);
    return word === b[i] || (opens ? boundedTypoDistance(word, b[i], 4) <= Math.max(1, NAME_RULES.farSlips(least) + (i === last && least > 4 ? more : 0)) : boundedTypoDistance(word, b[i], 4) < NAME_RULES.farSlips(least));
  });
}

/** A letter alone before a surname is of one of his names ("T. Varnik" of a Tomas Varnik, never "J. Varnik"); any will do while no first name of his is known. */
function hisInitial(names: FootballerNames | null, typed: string, form: string, entry: NameEntry): boolean {
  const letter = /^\p{L}(?= )/u.exec(typed)?.[0];
  if (!letter || form.split(' ').includes(letter)) return true;
  const script = scriptOf(typed);
  const known = names && script === 'latin' ? [...identity(names, typed, entry)].map((pid) => names.player?.(pid)?.name ?? '') : [];
  const words = [...entry.names, ...(entry.aliases ?? []), ...known].filter((name) => scriptOf(name) === script).map((name) => normalizeAnswer(name).split(' '));
  return !words.some((name) => name.filter((word) => !emptyWord(word)).length > 1) || words.flat().some((word) => word[0] === letter || ALIKE.has(word[0] + letter));
}

/** `sameWords`: a slip only of a name of as many words. */
function readAsTyped(list: NameList, input: string, names: FootballerNames | null, sameWords = false): Reading {
  const text = input.normalize('NFKC');
  const typed = normalizeAnswer(text);
  const key = compact(typed);
  if (key.length < 2) return { kind: 'unknown' };
  const people = ofPeople(list, names);
  if (list.index?.people !== people) list.index = finishIndex(indexSteps(list, people));
  const index = list.index;
  const bare = compact(withoutArticle(typed));

  const whole = index.whole.get(key);
  if (whole) return pick(whole.who, 'name');
  let refused = false;
  for (const ending of [index.endings.get(key), index.whole.get(bare), index.endings.get(bare), ...(names ? [index.aliasEndings.get(key), index.aliasEndings.get(bare)] : [])]) {
    if (!ending) continue;
    const mine = ending.who.filter((i) => index.trusted[i].has(ending.words) || !(people && names && cutFromAlias(index, ending.words) && lesserName(names, ending.words, list.entries[i])) && !anotherMan(names, ending.words, list.entries[i], people, !ending.words.includes(' '), opensName(ending.words, list.entries[i]) ? undefined : NAME_RULES.heardOf));
    if (mine.length > 0) return pick(mine, 'surname');
    refused = true;
  }
  if (refused) return { kind: 'other' };
  const written = people && names ? bySpelling(list, names, text) : [];
  if (written.length > 0) return pick(written, 'name');
  const single = !typed.includes(' ');
  if (!single) {
    const reordered = index.order.get(sorted(typed))?.filter((i) => !anotherMan(names, typed, list.entries[i], people, false));
    if (reordered?.length) return pick(reordered, 'order');
    // His first name with another of his surnames ("Tomas Varnik", listed as "Tomas Warnick" and "Varnik").
    const space = typed.lastIndexOf(' ');
    const [firstName, other] = [typed.slice(0, space), typed.slice(space + 1)];
    const both = people && !(names && namesPending(names, text)) && index.first.get(firstName)?.filter((i) => index.trusted[i].has(other) && !index.first.get(other)?.includes(i) && !anotherMan(names, typed, list.entries[i], people, true, 0));
    if (both && both.length > 0) return pick(both, 'surname');
  }
  const sound = people ? earFor(typed) : null;
  const pending = !!names && namesPending(names, text);
  const just = sound && single && !pending ? byEar(list, index, typed, sound, names, true) : null;
  if (just) return just;
  const run = PARTICLES.has(typed) ? undefined : index.runs.get(key);
  if (run) return pick(run.who, 'surname');
  const middle = people && names ? index.middle.get(typed)?.filter((i) => firstSurname(names, typed, list.entries[i])) ?? [] : [];
  if (middle.length > 0) return pick(middle, 'surname');
  if (single && people) {
    const called = index.first.get(typed);
    const known = called?.filter((i) => knownByFirstName(names, typed, list.entries[i])) ?? [];
    if (known.length === 1) return { kind: 'one', index: known[0], how: 'first_name' };
    const only = called && known.length === 0 ? onlyOneCalled(list, names, typed, called) : null;
    if (only !== null) return { kind: 'one', index: only, how: 'first_name' };
    // Another spelling of a one-word name, though it opens a longer one ("Marvinyo Gaspo" of "Marvinho").
    const alone = called?.filter((i) => list.entries[i].names.some((name) => !name.trim().includes(' ') && slipsFrom(key, normalizeAnswer(name))) && !anotherMan(names, text, list.entries[i], people, true)) ?? [];
    if (alone.length > 0 && !pending) return pick(alone, 'typo');
    if (called) return { kind: 'first_name' };
  }
  const held = people && names ? heldBy(list, names, text) : [];
  if (held.length > 0) return pick(held, 'name');

  if (pending) return { kind: 'loading' };
  if (!people && countryKeys().has(key)) return { kind: 'unknown' };
  const firstNamed = single && people ? names?.firstNamed?.(typed) ?? [] : [];
  // A listed surname with a double letter written once ("Farran" typed "Faran"), though it is also somebody's first name:
  // only a well-known man's, and not when a man called that is more than twice as well known.
  if (names && firstNamed.length > 0 && typed.length >= NAME_RULES.minForm) {
    const least = Math.max(NAME_RULES.wellKnown, fameOf(names, firstNamed) / 2);
    const once = list.entries.flatMap((entry, i) => ([...index.trusted[i]].some((form) => form.length === typed.length + 1 && undoubled(form) === undoubled(typed)) && fameOf(names, identity(names, text, entry)) >= least
      && !anotherMan(names, text, entry, people, true) ? [i] : []));
    if (once.length === 1) return pick(once, 'typo');
  }
  // A first name is somebody's, not a misspelt surname.
  if (firstNamed.length > 0) return { kind: 'unknown' };
  const sounds = sound ? byEar(list, index, typed, sound, names, false) : null;
  if (sounds) return sounds;
  const latin = people && !sound && names?.heard ? latinEar(typed) : null;
  const spelt = latin ? byEar(list, index, typed, latin, names, false, true) : null;
  if (spelt) return spelt;
  const letters = lettersOf(key);
  let distance = Infinity;
  let careful = false;
  const near = new Set<number>();
  const forms = new Set<string>();
  const spelled = people && names?.spellingsOf ? spelledForms(list, names, text) : null;
  // Listed just so and refused above: another listed spelling near it does not bring them back.
  const listed = spelled?.get(key.length)?.find((form) => form.key === key)?.who ?? [];
  for (const byLength of [...index.slips, ...(spelled ? [spelled] : [])]) {
    if (near.size > 0) break;
    for (let length = key.length - 3; length <= key.length + 3; length += 1) {
      for (const form of byLength.get(length) ?? []) {
        // One word is no slip of an initial and a surname.
        if ((single && form.words[1] === ' ') || (sameWords && !asManyWords(form.words, typed))) continue;
        const slips = farApart(letters, form.letters) ? null : slipsFrom(key, form.key, people && !!names?.near);
        if (!slips || slips.distance > distance || !wordByWord(typed, form.words)) continue;
        // A misspelling misspelt again opens the same at least.
        if (byLength === spelled && slips.distance > 0 && form.key[0] !== key[0] && !ALIKE.has(key[0] + form.key[0])) continue;
        // A bare first name takes no slip, but for the man it is all the name of.
        const bareFirst = people && !index.whole.has(form.key) ? index.first.get(form.words) : undefined;
        const cut = people && names && cutFromAlias(index, form.words) ? names : null;
        const who = byLength === spelled ? form.who.filter((i) => !listed.includes(i)) : cut ? form.who.filter((i) => !lesserName(cut, form.words, list.entries[i])) : form.who;
        let meant = bareFirst ? who.filter((i) => !bareFirst.includes(i) || (names && knownByFirstName(names, form.words, list.entries[i]))) : who;
        if (people && slips.distance > 0) meant = meant.filter((i) => hisInitial(names, typed, form.words, list.entries[i]));
        if (meant.length === 0) continue;
        if (slips.distance < distance) { near.clear(); forms.clear(); careful = false; }
        distance = slips.distance;
        careful ||= slips.careful;
        forms.add(form.key);
        for (const i of meant) near.add(i);
      }
    }
  }
  if (near.size === 0) {
    const spoken = latin ? byEar(list, index, typed, latin, names, false) : null;
    if (spoken) return spoken;
    // The release may spell a listed man closer than the list does ("Tomasz Varnik", listed as "Tamas Varnic").
    const meant = people && names ? nearestMan(names, text) : null;
    const listed = meant && wordByWord(typed, meant.words) && (!sameWords || asManyWords(meant.words, typed)) ? listedAs(list, names!, text).get(meant.pid) : undefined;
    if (!listed) return { kind: 'unknown' };
    const his = listed.filter((i) => hisInitial(names, typed, meant!.words, list.entries[i]) && !anotherMan(names, text, list.entries[i], people, true));
    return his.length > 0 ? pick(his, 'typo') : { kind: 'other' };
  }
  // Two slips, or one in the first letter ("Dakar" for "Sakar"), are taken for anybody people have heard of first; a text
  // of four letters, or a whole name two slips away, for anybody who is really called that.
  const blocks = key.length < NAME_RULES.minForm || (distance > 1 && !single) ? 0 : distance < 2 && [...forms].some((form) => form[0] === key[0]) ? NAME_RULES.wellKnown : NAME_RULES.heardOf;
  const mine = [...near].filter((i) => !anotherMan(names, text, list.entries[i], people, true, blocks));
  if (mine.length === 0) return { kind: 'other' };
  if (people && names?.near) {
    const meant = new Set(mine.flatMap((i) => [...identity(names, text, list.entries[i])]));
    const least = Math.min(NAME_RULES.wellKnown, fameOf(names, meant) / 2);
    // (The other way round too: "Varnk Olo" is a slip of "Olo Varnak" before one of "Varnik".)
    const heard = [...names.near(text), ...(/^\S+ \S+$/u.test(typed) ? names.near(typed.split(' ').reverse().join(' ')) : [])];
    // The release may spell the listed man closer than the list does.
    const mineAt = Math.min(distance, ...heard.filter((man) => meant.has(man.pid)).map((man) => man.distance));
    // As near to a man everybody knows as to him, it means that man.
    const star = Math.max(NAME_RULES.household, fameOf(names, meant) * 2);
    // Somebody with the very same surname is no rival: the right spelling would be read as the listed one too.
    const nearer = heard.some((man) => !meant.has(man.pid) && !forms.has(man.form) && fameOf(names, [man.pid]) >= least
      && (man.distance < mineAt || (man.distance === mineAt && (careful || fameOf(names, [man.pid]) >= star))));
    if (nearer) return { kind: 'other' };
    // A name without its first letter is a slip too, and `near` forgives none there: whoever is known and as near that way counts
    // ("Aranbt" is "Taaranbt" without its T and with two letters swapped, as near as "Amranbat").
    const known = Math.max(NAME_RULES.wellKnown, fameOf(names, meant) / 2);
    if (careful && single && names.rivals?.(typed, mineAt).some((man) => !meant.has(man.pid) && !forms.has(man.form) && man.form[0] !== key[0]
      && boundedTypoDistance(key, man.form.slice(1), mineAt - 1) < mineAt && fameOf(names, [man.pid]) >= known)) return { kind: 'other' };
    // Nor in other letters when it is just how somebody else's name sounds, and not his.
    const spoken = sound ? names.heard?.(typed).filter((man) => man.whole && man.cost === 0) ?? [] : [];
    if (spoken.some((man) => !meant.has(man.pid) && fameOf(names, [man.pid]) >= least) && !spoken.some((man) => meant.has(man.pid))) return { kind: 'other' };
  }
  return pick(mine, 'typo');
}

/**
 * The one well-known footballer a misspelt text means, read against every footballer: nobody else as near is more than
 * half as known as him, and it is nobody's name or first name as typed. No careful slip: with no list to read it
 * against, a short word is too many people.
 */
export const nearestKnown = (names: FootballerNames, text: string): string | null => nearestMan(names, text)?.pid ?? null;

function nearestMan(names: FootballerNames, text: string): NearName | null {
  if (!names.near || namesPending(names, text) || holdersOfText(names, text).length > 0) return null;
  if (!normalizeAnswer(text).includes(' ') && [...names.surnamed?.(text) ?? [], ...names.firstNamed?.(text) ?? []].length > 0) return null;
  const heard = names.near(text);
  const nearest = heard.filter((man) => man.distance === heard[0].distance);
  const fame = (man: { pid: string }): number => fameOf(names, [man.pid]);
  const top = nearest.reduce((best, man) => (fame(man) > fame(best) ? man : best), nearest[0]);
  if (!top || top.careful || top.distance === 0 || fame(top) < NAME_RULES.wellKnown) return null;
  const his = names.player?.(top.pid)?.records;
  return nearest.every((man) => man === top || his?.includes(man.pid) || fame(man) <= fame(top) / 2) ? top : null;
}
