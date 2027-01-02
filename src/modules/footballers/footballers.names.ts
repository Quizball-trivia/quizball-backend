import { normalizeName } from './footballers.text.js';
import type { HeardName, NearName, Rival, Universe, UniversePlayer } from './footballers.universe.js';
import type { Spellings } from './footballers.spellings.js';
import { NAME_RULES } from '../name-reader/name-reader.js';
import { normalizeAnswer } from '../name-reader/name-text.js';

/**
 * Every footballer's exact names (name, known name, aliases; Latin and Georgian, and Greek when a Greek version is
 * active), shared by the answer matchers of the games that judge against a short answer list (Pistas, Último, Clue
 * Chain, Squad Spin, Pass Chain, Tenable managers). A text that is, as typed, some footballer's name is never forgiven
 * as a typo of somebody else: "Tamas Varnik" is not a misspelt Tomas Varnik when both play. The word games' pickAmong
 * has the same veto.
 */
export interface FootballerNames {
  /** Footballers whose name, known name or an alias is this text exactly (no typos), best known first. */
  holders(text: string): readonly string[];
  /** Footballers whose surname is this text exactly (no typos), also when it is only listed inside a full name. */
  surnamed?(text: string): readonly string[];
  /**
   * True while the names this text is read with are not loaded (boot, a failed load): a typo cannot be told from
   * somebody else's name yet, so the matchers forgive none (exact answers still count).
   */
  pending?(text: string): boolean;
  /** When `pending` stops holding anything back by itself (a deadline), if it does. */
  pendingUntil?: number;
  /** True when Greek texts are read with loaded Greek names; otherwise a Greek text holds nobody. */
  greek?: boolean;
  /** True when Arabic texts are read with loaded Arabic names; without them no Arabic typo is forgiven. */
  arabic?(): boolean;
  /** True when Russian texts are read with loaded Russian names; asking wants them. Without them such a text holds nobody. */
  russian?(): boolean;
  player?(pid: string): UniversePlayer | undefined;
  /** The well-known footballers whose first name is this word, best known first. */
  firstNamed?(word: string): readonly string[];
  /** The footballers people have heard of a slip away from this text, nearest first. */
  near?(text: string): readonly NearName[];
  /** The footballers people have heard of with a name at most `limit` letters away from this text. */
  rivals?(text: string, limit: number): readonly Rival[];
  /** Those with a name that begins like this text and goes on. */
  startingWith?(text: string): readonly string[];
  /** False when the names of the text's script are not held, or it mixes scripts: then nobody else can be ruled out. */
  reads?(text: string): boolean;
  /** The well-known footballers whose Latin name a text sounds like, nearest first. */
  heard?(text: string): readonly HeardName[];
  /** Whose name the text is in the spelling list (footballers.spellings.ts), as typed. */
  spelled?(text: string): readonly string[];
  /** Every way he is written in the spelling list. */
  spellingsOf?(pid: string): readonly string[];
  /** Whom the spelling list has it for only in a question he answers (`namedInPlace` in name-reader.ts). */
  inPlace?(text: string): readonly string[];
}

// The release compares Latin and Georgian letters only and drops any other: "Саро Velmar" would read as "velmar".
const FOREIGN_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Georgian}]/u;
const GREEK_LETTER = /\p{Script=Greek}/u;
const NOT_GREEK_LETTER = /[^\P{L}\p{Script=Greek}]/u;
const ARABIC_LETTER = /\p{Script=Arabic}/u;
const NOT_ARABIC_LETTER = /[^\P{L}\p{Script=Arabic}]/u;
const CYRILLIC_LETTER = /\p{Script=Cyrillic}/u;
const NOT_CYRILLIC_LETTER = /[^\P{L}\p{Script=Cyrillic}]/u;
/** Written in Greek letters only: read with the Greek names (a text mixing scripts holds nobody). */
const isGreekOnly = (text: string): boolean => GREEK_LETTER.test(text) && !NOT_GREEK_LETTER.test(text);

type Named = Pick<Universe, 'named'> & Partial<Pick<Universe, 'surnamed' | 'player' | 'firstNamed' | 'near' | 'rivals' | 'startingWith' | 'heard'>>;
export interface NameOverlays {
  pendingUntil?: number;
  /** The release's Russian names, while this process holds them. */
  russian?: () => Named | null;
  /** The same for the Arabic ones. Asked for on every Arabic text, so the loader knows when they are wanted. */
  arabic?: () => Named | null;
  spellings?: Spellings | null;
}

/**
 * Each text is read with the names of its own script: Greek, Russian and Arabic ones when this process holds them. A text
 * whose names are not held, or that mixes scripts, holds nobody. `greek: 'loading'` is an active Greek version that could
 * not be read yet: Greek texts are then pending.
 */
export const footballerNamesOf = (
  universe: Named,
  greek: Named | 'loading' | null = null,
  { pendingUntil = Infinity, russian, arabic, spellings }: NameOverlays = {},
): FootballerNames => {
  const readerOf = (text: string): Named | null => {
    if (isGreekOnly(text)) return greek === 'loading' ? null : greek;
    if (CYRILLIC_LETTER.test(text) && !NOT_CYRILLIC_LETTER.test(text)) return russian?.() ?? null;
    if (ARABIC_LETTER.test(text) && !NOT_ARABIC_LETTER.test(text)) return arabic?.() ?? null;
    return FOREIGN_LETTER.test(text) ? null : universe;
  };
  return {
    holders: (text) => readerOf(text)?.named(text) ?? [],
    surnamed: (text) => readerOf(text)?.surnamed?.(text) ?? [],
    firstNamed: (word) => readerOf(word)?.firstNamed?.(word) ?? [],
    near: (text) => readerOf(text)?.near?.(text) ?? [],
    rivals: (text, limit) => readerOf(text)?.rivals?.(text, limit) ?? [],
    startingWith: (text) => readerOf(text)?.startingWith?.(text) ?? [],
    reads: (text) => readerOf(text)?.rivals !== undefined && !(/\p{Script=Latin}/u.test(text) && /\p{Script=Georgian}/u.test(text)),
    // By their Latin names, so whatever the script.
    heard: (text) => universe.heard?.(text) ?? [],
    ...(spellings ? { spelled: (text: string) => spellings.of(text), spellingsOf: (pid: string) => spellings.by(pid), inPlace: (text: string) => spellings.inPlace(text) } : {}),
    ...(universe.player ? { player: (pid: string) => universe.player!(pid) } : {}),
    ...(arabic ? { arabic: () => arabic() !== null } : {}),
    ...(russian ? { russian: () => russian() !== null } : {}),
    // Held back until `pendingUntil` at most, even if no later load replaces these names.
    ...(greek === 'loading' ? { pending: (text: string) => GREEK_LETTER.test(text) && Date.now() < pendingUntil, pendingUntil } : {}),
    ...(greek && greek !== 'loading' ? { greek: true } : {}),
  };
};

/** Before the first load of a process that loads the names: every text is pending. */
export const FOOTBALLER_NAMES_LOADING: FootballerNames = { holders: () => [], pending: () => true };

/** No typo can be told from somebody else's name yet; an Arabic one never without the Arabic names. */
export const namesPending = (names: FootballerNames | null | undefined, text: string): boolean =>
  (names != null && ARABIC_LETTER.test(text) && !names.arabic?.()) || (names?.pending?.(text) ?? false);

let installed: FootballerNames | null = null;
let awaited = false;

/**
 * The names loaded in this process. Null when the process never loads them (tests, tools) or there is no release: the
 * matchers then judge without the veto. FOOTBALLER_NAMES_LOADING while the loader has not installed them yet.
 */
export function currentFootballerNames(): FootballerNames | null {
  return installed ?? (awaited ? FOOTBALLER_NAMES_LOADING : null);
}

/** The loader is starting: until names are installed (or there are none to load) no typo is forgiven. */
export function awaitFootballerNames(): void {
  if (!installed) awaited = true;
}

/** The first load is taking too long (a read that never settles): judge without the veto, as before it existed. */
export function stopAwaitingFootballerNames(): void {
  awaited = false;
}

/** The loader, tests and offline tools. Null: judge without the veto (no release to load). */
export function installFootballerNames(names: FootballerNames | null): void {
  installed = names;
  awaited = false;
}

export const MAX_RESPACED_LETTERS = 24;
/**
 * Two spaces anywhere; a third (a four-word name typed without spaces) up to 16 letters: a text costs at most ~600
 * lookups (cached per text), not the ~2,000 three spaces in 24 letters would.
 */
const addedSpaces = (letters: number): number => (letters <= 16 ? 3 : 2);
const RESPACED_CACHE = 2_000;
const respacedCache = new WeakMap<FootballerNames, Map<string, readonly string[]>>();

/**
 * Who the text names with its spaces placed anew ("TamasVarnik", "Tamas Varn ik" read as "Tamas Varnik"): spaces never
 * decide an answer, so they must not hide somebody else's name from the veto either. Every spacing (addedSpaces) of a
 * text of up to MAX_RESPACED_LETTERS letters, read together.
 */
export function respacedHolders(names: FootballerNames, text: string): readonly string[] {
  const letters = [...text.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, '')];
  if (letters.length < 2 || letters.length > MAX_RESPACED_LETTERS) return [];
  const key = letters.join('');
  let cache = respacedCache.get(names);
  if (!cache) respacedCache.set(names, (cache = new Map()));
  const hit = cache.get(key);
  if (hit) return hit;
  const found = new Set<string>(names.holders(key));
  const words: string[] = [];
  const place = (from: number, left: number) => {
    for (let cut = from + 1; cut < letters.length; cut += 1) {
      words.push(letters.slice(from, cut).join(''));
      for (const pid of names.holders(`${words.join(' ')} ${letters.slice(cut).join('')}`)) found.add(pid);
      if (left > 1) place(cut, left - 1);
      words.pop();
    }
  };
  place(0, addedSpaces(letters.length));
  const out = [...found];
  cache.set(key, out);
  if (cache.size > RESPACED_CACHE) cache.delete(cache.keys().next().value!);
  return out;
}

/** Who the text names: as typed, else with its spaces placed anew. */
export function holdersOfText(names: FootballerNames, text: string): readonly string[] {
  const own = names.holders(text);
  return own.length > 0 ? own : respacedHolders(names, text);
}

/**
 * Every footballer these name forms name exactly: who an answer is when the content has no footballer id. Forms are
 * read as written, never re-spaced: a one-word club or nickname split anew would name unrelated footballers.
 */
export function holdersOf(names: FootballerNames, forms: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const form of forms) for (const pid of names.holders(form)) out.add(pid);
  return out;
}

/**
 * Whether the text may be read with its spaces placed anew: only for a typo. A reading the answer's own words decide
 * (a surname, a span of its words, a shortened name) keeps the spacing it was read with, so an unrelated split of it
 * ("Amari lon" as "Ama Rilon") never refuses it.
 */
export interface VetoReading {
  respace?: boolean;
  /** A surname (or any one word) refuses the text only when it is a well-known footballer's; a whole name always does. */
  knownOnly?: boolean;
}

/** The footballers whose name the text is, those who may refuse it (see VetoReading). */
function refusers(names: FootballerNames, text: string, { respace = false, knownOnly = false }: VetoReading): readonly string[] {
  const own = names.holders(text);
  if (own.length === 0) return respace ? respacedHolders(names, text) : own;
  if (!knownOnly || !names.player) return own;
  const typed = normalizeName(text);
  const known = own.some((pid) => {
    const player = names.player!(pid);
    return (player?.fame ?? 0) >= NAME_RULES.wellKnown || (text.trim().includes(' ') && normalizeName(player?.game ?? '') !== typed);
  });
  return known ? own : [];
}

/** The text is, as typed (or for a typo, with its spaces placed anew), a footballer's name, and none of them is the target. */
export function namesSomeoneElse(names: FootballerNames | null | undefined, text: string, isTarget: (pid: string) => boolean, reading: VetoReading = {}): boolean {
  const holders = names ? refusers(names, text, reading) : [];
  return holders.length > 0 && !holders.some(isTarget);
}

const GEORGIAN = /[\u10a0-\u10ff]/u;
export const scriptOf = (text: string): 'georgian' | 'greek' | 'arabic' | 'cyrillic' | 'latin' =>
  (ARABIC_LETTER.test(text) ? 'arabic' : CYRILLIC_LETTER.test(text) ? 'cyrillic' : GEORGIAN.test(text) ? 'georgian' : GREEK_LETTER.test(text) ? 'greek' : 'latin');
/** A whole name: at least two words that are not initials ("T. Varnik" names every T. Varnik; "N'Daro Varnik" is whole). */
const isWholeName = (form: string): boolean =>
  form.trim().split(/[\s.]+/u).filter((word) => [...word].length > 1).length > 1;

/**
 * namesSomeoneElse for an answer known only by its name forms. The answer is whoever its whole names in the script the
 * text was typed in name (a bare surname names every namesake; a transliteration can merge two names); when those name
 * nobody, its one-word names that are not cut from a whole name. An answer no footballer holds is vetoed only when it is
 * a `person` (a manager who never played); a club or a country is not (a country's name may also be some footballer's).
 */
export function namesSomeoneElseThan(
  names: FootballerNames | null | undefined,
  text: string,
  forms: () => Iterable<string>,
  { person = false, ...reading }: { person?: boolean } & VetoReading = {},
): boolean {
  const holders = names ? refusers(names, text, reading) : [];
  if (!names || holders.length === 0) return false;
  const target = identityOf(names, text, forms());
  return target.size === 0 ? person : !holders.some((pid) => target.has(pid));
}

/** Who an answer known by these forms is, read for a text typed in a given script (see namesSomeoneElseThan). */
export function identityOf(names: FootballerNames, text: string, forms: Iterable<string>): Set<string> {
  const all = [...forms];
  const script = scriptOf(text);
  const sameScript = all.filter((form) => scriptOf(form) === script);
  const pool = sameScript.length > 0 ? sameScript : all;
  const whole = pool.filter(isWholeName);
  // "de Farran" is only the surname of "Pim de Farran": it does not make him every man the release calls just that.
  const keys = whole.map((form) => ` ${normalizeAnswer(form)}`);
  const onlySurname = (pid: string, key: string): boolean => {
    // His whole name is on file in Latin only.
    if (scriptOf(key) !== 'latin') return true;
    const full = ` ${normalizeAnswer(names.player?.(pid)?.name ?? '')}`;
    return full.length > key.length && full.endsWith(key);
  };
  const first = new Set(whole.flatMap((form, i) => {
    const cut = keys.some((key) => key.length > keys[i].length && key.endsWith(keys[i]));
    return names.holders(form).filter((pid) => !cut || !onlySurname(pid, keys[i]));
  }));
  const target = first.size > 0 ? first : holdersOf(names, whole.length > 0 ? whole : pool);
  if (target.size > 0 || whole.length === 0) return target;
  // Whole names the release does not know: a one-word name of its own ("Zinho") still says who it is; a surname cut
  // from a whole name ("Moss" of "Taro Arlan Moss") does not.
  const words = new Set(whole.flatMap((form) => form.toLowerCase().split(/[\s.]+/u)));
  return holdersOf(names, pool.filter((form) => !isWholeName(form) && !words.has(form.trim().toLowerCase())));
}
