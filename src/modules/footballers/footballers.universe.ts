import { NameHolders } from '../../core/name-holders.js';
import { finishIndex, loadIndex, sortedRuns } from '../../core/index-build.js';
import {
  firstLetter, firstLetterCyrillic, firstLetterGreek, lastLetter, lastLetterCyrillic, lastLetterGreek, normalizeName, normalizeNameCyrillic, normalizeNameGreek, normalizeNameArabic,
  surnameOf, surnameOfCyrillic, surnameOfGreek, TYPO_MIN_LENGTH, withinOneEdit,
} from './footballers.text.js';
import { farApart, lettersOf, NAME_RULES, nameList, readName, slipsFrom, withoutFirstNames, type NameEntry, type NameList } from '../name-reader/name-reader.js';
import { EarIndex, type Heard } from '../name-reader/name-ear.js';
import { boundedTypoDistance, compact, normalizeAnswer } from '../name-reader/name-text.js';
import { currentFootballerNames, scriptOf, type FootballerNames } from './footballers.names.js';

/**
 * The build of the names' own indexes (what `normalizeName` makes of a name, what a release's snapshot holds): a release
 * and content pinned to another build are refused. Reading a typed text more kindly or strictly is no new build.
 */
export const MATCHER_VERSION = 1;

export interface UniversePlayer {
  /** Durable id: the same footballer keeps it from one release to the next. */
  pid: string;
  name: string;
  /** The name the footballer is known by: the next letter of a chain is read from it. */
  game: string;
  /** Orders namesakes: the best known is tried first. */
  fame: number;
  aliases: string[];
  /** Every record of this footballer when the release holds him more than once (himself included). */
  records?: readonly string[];
}

/** Used under one record, a footballer is used under all of his. */
export const everyRecord = (ids: Iterable<string>, of: (id: string) => { records?: readonly string[] } | undefined): Set<string> =>
  new Set([...ids].flatMap((id) => of(id)?.records ?? [id]));

/** The list with each footballer once, under the record that comes first. */
export function eachOnce(ids: readonly string[], of: (id: string) => { records?: readonly string[] } | undefined): string[] {
  const seen = new Set<string>();
  return ids.filter((id) => {
    if (seen.has(id)) return false;
    for (const record of of(id)?.records ?? [id]) seen.add(record);
    return true;
  });
}

/**
 * Every footballer of one release, indexed for the word games. Immutable and pure: two processes that load the same
 * release judge every text the same way.
 */
export interface Universe {
  releaseId: string;
  size: number;
  /** The letters names can start with, in order: Latin A–Z, the Russian alphabet without й, ь, ъ and ы, or Greek Α–Ω. */
  alphabet: readonly string[];
  player(pid: string): UniversePlayer | undefined;
  /** The letters a footballer can answer: the first of the full name, of the name they are known by and of the surname. */
  starts(pid: string): readonly string[];
  /** The letter the next footballer must start with. */
  last(pid: string): string;
  /** Every footballer the text can mean, best known first. */
  resolve(text: string): string[];
  /**
   * Whom the text means when a surname alone is enough, best known first, by the first of these that knows it: its exact
   * holders; the footballers with exactly that surname; the holders of its words in another order; the well-known ones
   * nearest to it (`near`), with those `resolve` forgives a typo for. A first name alone means nobody.
   */
  understood(text: string): readonly string[];
  /** Footballers who can answer the letter, best known first. */
  starting(letter: string): readonly string[];
  /** The footballer the text names among `among`, the best known of several (name-reader.ts); null when it names none of them. */
  pickAmong(text: string, among: readonly string[]): string | null;
  /** Every footballer whose name, known name or an alias is, as typed, this text (no typos), best known first. */
  named(text: string): readonly string[];
  /**
   * Every footballer whose surname, in any form of the name, is the surname of this text (no typos): "Farran", "van Farran"
   * and "Farran Junior" are all Pim Farran's.
   */
  surnamed(text: string): readonly string[];
  /** The footballers people have heard of (NAME_RULES.heardOf) a slip away from this text, nearest first (distance 0: only the spaces differ), then best known. */
  near(text: string): readonly NearName[];
  /** The footballers people have heard of with a name at most `limit` letters away from this text, whatever its first letter. */
  rivals(text: string, limit: number): readonly Rival[];
  /** The well-known footballers whose Latin name a text sounds like, nearest first, then best known. */
  heard(text: string): readonly HeardName[];
  /** The well-known footballers whose first name is this word, best known first. */
  firstNamed(word: string): readonly string[];
}
export interface HeardName extends Omit<Heard, 'i'> { pid: string }
export type Rival = Pick<NearName, 'pid' | 'distance' | 'form'>;
export interface NearName {
  pid: string;
  distance: number;
  careful: boolean;
  /** His name or surname that is this near, without spaces. */
  form: string;
  /** The same with its spaces. */
  words: string;
}

/** A name shorter than this, badly misspelt, could be anybody. */
const FAR_MIN_LENGTH = 6;
/** How well known a footballer must be for a misspelt surname alone to be read as theirs. */
export const MISSPELT_MIN_FAME = NAME_RULES.wellKnown;

/** One view of the index as the reader takes it, with the spelling list the other games read by (none before it is loaded). */
const namesOf = (universe: Universe, { spelled, spellingsOf }: Partial<FootballerNames>): FootballerNames => ({
  ...(spelled && spellingsOf ? { spelled, spellingsOf } : {}),
  holders: universe.named, surnamed: universe.surnamed, player: universe.player, near: universe.near, rivals: universe.rivals, heard: universe.heard, firstNamed: universe.firstNamed, arabic: () => true,
});

interface Alphabet {
  letters: readonly string[];
  normalize(raw: string): string;
  first(name: string): string;
  last(name: string): string;
  surname(name: string): string;
}
const LATIN: Alphabet = { letters: [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'], normalize: normalizeName, first: firstLetter, last: lastLetter, surname: surnameOf };
const CYRILLIC: Alphabet = { letters: [...'АБВГДЕЖЗИКЛМНОПРСТУФХЦЧШЩЭЮЯ'], normalize: normalizeNameCyrillic, first: firstLetterCyrillic, last: lastLetterCyrillic, surname: surnameOfCyrillic };
const GREEK: Alphabet = { letters: [...'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ'], normalize: normalizeNameGreek, first: firstLetterGreek, last: lastLetterGreek, surname: surnameOfGreek };

const ARABIC: Alphabet = {
  letters: [...'ابتثجحخدذرزسشصضطظعغفقكلمنهوي'],
  normalize: normalizeNameArabic,
  first: (name) => normalizeNameArabic(name).replace(/[^ء-غف-ي]/gu, '').charAt(0),
  last: (name) => normalizeNameArabic(name).replace(/[^ء-غف-ي]/gu, '').slice(-1).replace('ة', 'ه'),
  surname: (name) => normalizeNameArabic(name).split(' ').at(-1) ?? '',
};

export function buildArabicIndex(version: string, rows: readonly UniversePlayer[]): ScopableIndex {
  return finishIndex(buildIndexed(version, rows, ARABIC));
}

export function buildUniverse(releaseId: string, rows: readonly UniversePlayer[]): Universe {
  return finishIndex(buildIndexed(releaseId, rows, LATIN));
}

/**
 * One index of names in some alphabet, with views restricted to a set of footballers: membership is applied inside every
 * matching step (an exact hit, the typo veto, the typo search, the letters), never by filtering results afterwards.
 */
export interface ScopableIndex extends Universe {
  scoped(releaseId: string, member: (pid: string) => boolean): Universe;
}

/**
 * The Russian names of one overlay version, indexed once and shared by every release: Russian letters (the "cities" rule),
 * Russian names, Cyrillic typo forgiveness. A release reads it through `scoped`.
 */
export function buildRussianIndex(version: string, rows: readonly UniversePlayer[]): ScopableIndex {
  return finishIndex(buildIndexed(version, rows, CYRILLIC));
}

/**
 * The Greek names of one overlay version, like the Russian ones: Greek letters, Greek names and their Greek alternative
 * spellings (as aliases), Greek typo forgiveness. A release reads it through `scoped`.
 */
export function buildGreekIndex(version: string, rows: readonly UniversePlayer[]): ScopableIndex {
  return finishIndex(buildIndexed(version, rows, GREEK));
}

export function loadPlayerIndex(version: string, rows: readonly UniversePlayer[], alphabet: 'latin' | 'greek' | 'cyrillic' | 'arabic') {
  return loadIndex(buildIndexed(version, rows, { latin: LATIN, greek: GREEK, cyrillic: CYRILLIC, arabic: ARABIC }[alphabet]));
}

function* buildIndexed(releaseId: string, rows: readonly UniversePlayer[], alphabet: Alphabet): Generator<void, ScopableIndex> {
  const { normalize: normalizeName, first: firstLetter, last: lastLetter, surname: surnameOf } = alphabet;
  // Best known first, ties by id: the order (and so every "best known" pick) depends only on the release.
  const players = yield* sortedRuns([...rows], (a, b) => b.fame - a.fame || (a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0));
  const indexOf = new Map<string, number>();
  const starts: string[][] = [];
  const lasts: string[] = [];
  const pidOf = (i: number) => players[i].pid;

  const exact = new NameHolders();
  /** Surnames the release lists only inside a full name. */
  const surnames = new NameHolders();
  /** Surnames only the known name or an alias gives (another script, say). */
  const otherSurnames = new NameHolders();
  // Indices rise with falling fame, so every list below is already best known first.
  const byLetter = new Map<string, string[]>();
  // A typo-eligible query has at least six characters. A single edit, including
  // an adjacent swap, leaves either its first two or its last two intact.
  const fullNames: string[] = [];
  const typoBuckets = new Map<string, number[]>();
  const bucketKeys = (key: string, length: number) => [length + ':' + key.slice(0, 2), -length + ':' + key.slice(-2)];
  for (const [i, p] of players.entries()) {
    if (i % 256 === 0 && players.length > 256) yield;
    if (indexOf.has(p.pid)) throw new Error('Duplicate footballer id in the release');
    indexOf.set(p.pid, i);
    starts.push([...new Set([firstLetter(p.name), firstLetter(p.game), firstLetter(surnameOf(p.name))])].filter(Boolean));
    lasts.push(lastLetter(p.game));
    const key = normalizeName(p.name);
    exact.add(key, i);
    exact.add(normalizeName(p.game), i);
    for (const alias of p.aliases) exact.add(normalizeName(alias), i);
    const surname = surnameOf(p.name);
    if (surname.length >= 3 && !exact.get(surname)?.includes(i)) surnames.add(surname, i);
    for (const other of new Set([p.game, ...p.aliases].map(surnameOf))) {
      if (other.length >= 3 && other !== surname && !exact.get(other)?.includes(i)) otherSurnames.add(other, i);
    }
    for (const letter of starts[i]) {
      const list = byLetter.get(letter);
      if (list) list.push(p.pid);
      else byLetter.set(letter, [p.pid]);
    }
    fullNames.push(key);
    if (key.length >= TYPO_MIN_LENGTH - 1) {
      for (const id of bucketKeys(key, key.length)) {
        const bucket = typoBuckets.get(id);
        if (bucket) bucket.push(i);
        else typoBuckets.set(id, [i]);
      }
    }
  }

  // Footballers people have heard of: every spelling without spaces, by first letter and length. Well-known ones: their first names.
  const heardOf = new Map<string, Array<{ form: string; words: string; letters: number; i: number }>>();
  const byLength = new Map<number, Array<{ form: string; letters: number; i: number }>>();
  const firstNames = new NameHolders();
  for (const [i, p] of players.entries()) {
    if (p.fame < NAME_RULES.heardOf) break;
    if (i > 0 && i % 256 === 0) yield;
    const spelled = [p.name, p.game, ...p.aliases].map(normalizeName);
    if (p.fame >= MISSPELT_MIN_FAME) for (const name of spelled) if (name.includes(' ')) firstNames.add(name.slice(0, name.indexOf(' ')), i);
    // A misspelt first name means only a star ("Teo" is a hundred men).
    const others = p.fame >= NAME_RULES.household * 2 ? p.aliases : withoutFirstNames([p.name, p.game], p.aliases);
    for (const words of new Set([p.name, p.game, ...others, surnameOf(p.name)].map(normalizeName))) {
      const form = compact(words);
      if (form.length < 4) continue;
      const id = form.charAt(0) + form.length;
      const bucket = heardOf.get(id);
      const held = { form, words, letters: lettersOf(form), i };
      if (bucket) bucket.push(held);
      else heardOf.set(id, [held]);
      const same = byLength.get(form.length);
      if (same) same.push(held);
      else byLength.set(form.length, [held]);
    }
  }

  // Well-known footballers' Latin names, for a text in another script.
  const ear = new EarIndex();
  if (alphabet === LATIN) for (const [i, p] of players.entries()) {
    if (p.fame < NAME_RULES.wellKnown) break;
    if (i > 0 && i % 256 === 0) yield;
    ear.add(i, [p.name, p.game].map(normalizeName), [surnameOf(p.name)]);
  }
  yield* ear.ready();

  type Member = ((pid: string) => boolean) | null;
  const isIn = (member: Member, i: number) => member === null || member(players[i].pid);

  const resolveIn = (text: string, member: Member): string[] => {
    const key = normalizeName(text);
    if (!key) return [];
    const hit = exact.get(key)?.filter((i) => isIn(member, i));
    if (hit?.length) return hit.map(pidOf);
    if (key.length < TYPO_MIN_LENGTH) return [];
    const found = new Set<number>();
    for (const length of [key.length - 1, key.length, key.length + 1]) {
      for (const id of bucketKeys(key, length)) {
        for (const player of typoBuckets.get(id) ?? []) {
          if (withinOneEdit(key, fullNames[player]) && isIn(member, player)) found.add(player);
        }
      }
    }
    return [...found].sort((a, b) => a - b).map(pidOf);
  };

  const nearIn = (text: string, member: Member): NearName[] => {
    const words = normalizeName(text);
    const key = compact(words);
    // "Pim F": a first name begun on a surname, never a slip of a longer first name.
    const begun = / \S$/u.test(words) ? key.slice(0, -1) : null;
    const letters = lettersOf(key);
    const found = new Map<number, Omit<NearName, 'pid'>>();
    for (let length = key.length - 3; length <= key.length + 3; length += 1) {
      for (const { form, words: spelled, letters: held, i } of heardOf.get(key.charAt(0) + length) ?? []) {
        const slips = farApart(letters, held) || (begun && form !== begun) ? null : slipsFrom(key, form);
        if (slips && isIn(member, i) && slips.distance < (found.get(i)?.distance ?? Infinity)) found.set(i, { ...slips, form, words: spelled });
      }
    }
    return [...found].sort(([a, x], [b, y]) => x.distance - y.distance || a - b).map(([i, slips]) => ({ pid: pidOf(i), ...slips }));
  };

  const rivalsIn = (text: string, limit: number, member: Member): Rival[] => {
    const key = compact(normalizeName(text));
    const letters = lettersOf(key);
    const found = new Map<number, Rival>();
    for (let length = key.length - limit; length <= key.length + limit; length += 1) {
      for (const { form, letters: held, i } of byLength.get(length) ?? []) {
        if (farApart(letters, held, limit * 2)) continue;
        const distance = boundedTypoDistance(key, form, limit);
        if (distance <= limit && distance < (found.get(i)?.distance ?? Infinity) && isIn(member, i)) found.set(i, { pid: pidOf(i), distance, form });
      }
    }
    return [...found.values()];
  };

  /** Is anybody people have heard of, with the first letter of the text, at most `limit` letters away from it? */
  const opensNear = (key: string, limit: number): boolean => {
    const letters = lettersOf(key);
    for (let length = key.length - limit; length <= key.length + limit; length += 1) {
      if (heardOf.get(key.charAt(0) + length)?.some(({ form, letters: held }) => !farApart(letters, held, limit * 2) && boundedTypoDistance(key, form, limit) <= limit)) return true;
    }
    return false;
  };

  const heardIn = (text: string, member: Member): HeardName[] =>
    ear.hear(normalizeAnswer(text), (i) => isIn(member, i)).map(({ i, ...heard }) => ({ pid: pidOf(i), ...heard }));

  const oneMan = (a: string, b: string): boolean => a === b || (players[indexOf.get(a)!].records?.includes(b) ?? false);

  const understoodIn = (text: string, member: Member): string[] => {
    const key = normalizeName(text);
    if (!key) return [];
    const words = key.split(' ');
    const reordered = words.length > 1 ? [[...words.slice(1), words[0]], [words[words.length - 1], ...words.slice(0, -1)]] : [];
    const holders = [exact.get(key), surnames.get(key), ...reordered.map((order) => exact.get(order.join(' ')))]
      .map((list) => list?.filter((i) => isIn(member, i))).find((list) => list?.length);
    if (holders) return holders.map(pidOf);
    const heard = heardIn(text, member);
    const just = heard.filter((man) => man.whole && man.cost === 0 && scriptOf(text) !== 'latin');
    if (just.length > 0) return just.map((man) => man.pid);
    if (words.length === 1 && firstNames.get(key)) return [];
    // Read against every footballer, a short text or a far slip is too many people: only a household name is meant, and
    // for a far slip nobody else at least half as well known may be as near.
    const long = compact(key).length >= TYPO_MIN_LENGTH;
    const all = nearIn(text, member).map((man) => ({ ...man, fame: players[indexOf.get(man.pid)!].fame, far: man.careful || man.distance > 1 }));
    const near = all.filter((man) => (long || !man.careful)
      && man.fame >= (long && !man.careful ? MISSPELT_MIN_FAME : NAME_RULES.household)
      && !(man.far && all.some((other) => other.form !== man.form && !oneMan(other.pid, man.pid) && other.distance <= man.distance && other.fame * 2 > man.fame)));
    const nearest = near.filter((man) => man.distance === near[0].distance);
    const found = new Set([...nearest.map((man) => man.pid), ...(near[0]?.distance === 0 ? [] : resolveIn(text, member))].map((pid) => indexOf.get(pid)!));
    if (found.size === 0 && heard.length === 0 && compact(key).length >= FAR_MIN_LENGTH) {
      // Nobody is as near and nobody sounds like it: the one man a badly misspelt name is near, if people have heard of him
      // and nobody else half as well known is near at all, nor anybody spelt like him.
      const limit = NAME_RULES.farSlips(compact(key).length);
      // Most texts are near nobody with their first letter: that is a small part of the names to look through.
      const far = !opensNear(compact(key), limit) ? [] : rivalsIn(text, limit, member).map((man) => ({ ...man, fame: players[indexOf.get(man.pid)!].fame })).sort((a, b) => a.distance - b.distance || b.fame - a.fame);
      const [top] = far;
      if (top && top.fame >= NAME_RULES.heardOf && top.form[0] === compact(key)[0] && far.every((man) => man === top || oneMan(man.pid, top.pid) || (man.form !== top.form && man.fame * 2 <= top.fame))) return [top.pid];
    }
    // Nobody is spelt so: whoever it sounds like.
    if (found.size === 0) return heard.filter((man) => man.cost === heard[0].cost && (scriptOf(text) !== 'latin' || man.form.length >= NAME_RULES.minForm)).map((man) => man.pid);
    return [...found].sort((a, b) => a - b).map(pidOf);
  };

  const view = (id: string, member: Member): Universe => {
    const at = (pid: string) => { const i = indexOf.get(pid); return i === undefined || !isIn(member, i) ? undefined : i; };
    const letters = new Map<string, readonly string[]>();
    const lists = new WeakMap<readonly string[], NameList>();
    const entryOf = (pid: string): NameEntry => {
      const p = universe.player(pid);
      if (!p) return { names: [], pid };
      return { names: [p.name, p.game], aliases: withoutFirstNames([p.name, p.game], p.aliases), pid };
    };
    let reading: { shared: FootballerNames | null; names: FootballerNames } | null = null;
    const readAs = (): FootballerNames => {
      const shared = currentFootballerNames();
      if (reading?.shared !== shared) reading = { shared, names: namesOf(universe, shared ?? {}) };
      return reading!.names;
    };
    const pickAmong = (text: string, among: readonly string[]): string | null => {
      let list = lists.get(among);
      if (!list) lists.set(among, (list = nameList(among.map(entryOf), { people: true })));
      const read = readName(list, text, readAs());
      const pids = (read.kind === 'one' ? [read.index] : read.kind === 'several' ? read.indexes : []).map((i) => indexOf.get(among[i])!);
      return pids.length > 0 ? pidOf(Math.min(...pids)) : null;
    };
    const universe: Universe = {
      releaseId: id,
      size: member === null ? players.length : players.reduce((n, p) => n + (member(p.pid) ? 1 : 0), 0),
      alphabet: alphabet.letters,
      player: (pid) => { const i = at(pid); return i === undefined ? undefined : players[i]; },
      starts: (pid) => { const i = at(pid); return i === undefined ? [] : starts[i]; },
      last: (pid) => { const i = at(pid); return i === undefined ? '' : lasts[i]; },
      resolve: (text) => resolveIn(text, member),
      understood: (text) => understoodIn(text, member),
      starting: (letter) => {
        if (member === null) return byLetter.get(letter) ?? [];
        let list = letters.get(letter);
        if (!list) letters.set(letter, (list = (byLetter.get(letter) ?? []).filter(member)));
        return list;
      },
      pickAmong,
      named: (text) => (exact.get(normalizeName(text)) ?? []).filter((i) => isIn(member, i)).map(pidOf),
      surnamed: (text) => {
        const key = surnameOf(text);
        return [exact, surnames, otherSurnames].flatMap((held) => held.get(key) ?? []).filter((i) => isIn(member, i)).map(pidOf);
      },
      near: (text) => nearIn(text, member),
      rivals: (text, limit) => rivalsIn(text, limit, member),
      heard: (text) => heardIn(text, member),
      firstNamed: (word) => (firstNames.get(normalizeName(word)) ?? []).filter((i) => isIn(member, i)).map(pidOf),
    };
    return universe;
  };

  return { ...view(releaseId, null), scoped: (id, member) => view(id, member) };
}
