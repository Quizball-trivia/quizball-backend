import { config } from '../../core/config.js';
import { finishIndex, loadIndex } from '../../core/index-build.js';
import { boardNamesake, directoryOf, ownNameFirst, ownOfBoard, DOMINANT_MIN_FAME, DOMINANT_RATIO, SUGGEST_LIMIT, isLatinText, recordThat, isTypoReading, latinSurnames, knownByThis, nearestOnBoard, onlyOne, boardReady, readOnBoard, sharedReadings, type Directory, type Identity } from '../tenable/tenable.identify.js';
import { shownName } from '../tenable/tenable.names.js';
import { type D501Locale } from './darts501.content.js';
import { currentFootballerNames, respacedHolders } from '../footballers/footballers.names.js';
import { eachOnce, everyRecord } from '../footballers/footballers.universe.js';
import { earFor, heardAs, isGeorgian } from '../name-reader/name-ear.js';
import { NAME_RULES, nearestKnown } from '../name-reader/name-reader.js';
import { isTeamName } from '../name-reader/name-teams.js';
import { boundedTypoDistance, compact as plainText, normalizeAnswer } from '../name-reader/name-text.js';
import { isArabicText, isCyrillicText, isGreekText, normalizeName, normalizeNameArabic, surnameOf, surnameOfCyrillic, surnameOfGreek, typoBudget, withinEdits } from '../footballers/footballers.text.js';

/**
 * Football Darts 501, pure: everyone starts on 501, a dart is one named footballer of the category and his number in it
 * comes off. Shared by the solo daily and the room engine; no clock, no I/O.
 */
export const D501 = {
  start: 501,
  /** Landing anywhere from 0 down to this checks out. */
  floor: -10,
  /** A dart scores at most 180, as on a dartboard: a bigger number scores nothing. */
  maxDart: 180,
  /** Darts a solo run, or each seat in a room leg, gets. */
  darts: 10,
} as const;

/** Totals three darts cannot make: under pro rules they score nothing. */
export const BOGEYS: ReadonlySet<number> = new Set([163, 166, 169, 172, 173, 175, 176, 178, 179]);

export type ThrownVerdict = 'score' | 'checkout' | 'bust' | 'over180' | 'bogey' | 'miss' | 'time';
/**
 * Free answers use no dart. repeat: thrown already in this run or leg; ambiguous / unknown: the matcher cannot say who;
 * uncovered: a real footballer whose numbers our source does not have, so we cannot say he is not in the category.
 */
export type FreeVerdict = 'repeat' | 'ambiguous' | 'unknown' | 'uncovered';
export type DartVerdict = ThrownVerdict | FreeVerdict;

export const FREE: ReadonlySet<DartVerdict> = new Set<DartVerdict>(['repeat', 'ambiguous', 'unknown', 'uncovered']);

/** What a value does to `remaining`; null = not in the category (a miss). */
export function scoreDart(remaining: number, value: number | null, pro = false): { verdict: Exclude<ThrownVerdict, 'time'>; after: number } {
  if (value === null) return { verdict: 'miss', after: remaining };
  if (value > D501.maxDart) return { verdict: 'over180', after: remaining };
  if (pro && BOGEYS.has(value)) return { verdict: 'bogey', after: remaining };
  const after = remaining - value;
  if (after < D501.floor) return { verdict: 'bust', after: remaining };
  if (after <= 0) return { verdict: 'checkout', after };
  return { verdict: 'score', after };
}

/** The values that check out from `remaining` in one dart, or null when none can. */
export function checkoutWindow(remaining: number): { low: number; high: number } | null {
  if (remaining <= 0 || remaining > D501.maxDart) return null;
  return { low: remaining, high: Math.min(D501.maxDart, remaining - D501.floor) };
}

/** A category's numbers by footballer, built once per category object. */
export type Entries = ReadonlyMap<string, number>;
const indexed = new WeakMap<object, Entries>();
export function entriesOf(category: { entries: ReadonlyArray<{ eid: string; value: number }> }): Entries {
  let map = indexed.get(category);
  if (!map) indexed.set(category, (map = new Map(category.entries.map((e) => [e.eid, e.value]))));
  return map;
}

export interface Board {
  directory: Directory;
  /** Footballers our source has complete numbers for: only they can be a miss. */
  coverage: ReadonlySet<string>;
  entries: Entries;
  /** Its names are read, so a text nobody knows is read against the category too (`knownInCategory`). A room says so only then: a dart never waits for them. */
  solo?: true;
  /** Called when a text needs the category's names and they are not read yet: that takes a while, so a caller may want it done elsewhere. */
  unread?: () => never;
}

/** Bumped with Darts' own reading of shared names (on top of the shared judge version): gap contexts carry it. */
export const DARTS_JUDGE_REVISION = 9;

/** A footballer the release holds twice is read by the record the category has, else by one with numbers. */
const heldRecord = (board: Board, eid: string): string => {
  const listed = recordThat(board.directory, eid, (record) => board.entries.has(record));
  return board.entries.has(listed) ? listed : recordThat(board.directory, eid, (record) => board.coverage.has(record));
};

const surnameInScript = (text: string): ((raw: string) => string) => {
  if (isArabicText(text)) return (raw) => normalizeNameArabic(raw).split(' ').at(-1) ?? '';
  if (isGreekText(text)) return surnameOfGreek;
  if (isCyrillicText(text)) return surnameOfCyrillic;
  return surnameOf;
};

/**
 * True when `key` (one bare word, normalised in the script of `text`) is this footballer's own surname (last word of his
 * own name or known name in that script, or a one-word known name) — never only an alias. For Georgian text (which has no
 * separate directory), checks multi-word Georgian names and phonetic ear matches on his own Latin surname / known name.
 */
function hasOwnSurname(directory: Directory, eid: string, text: string, dir: Directory, key: string): boolean {
  const records = directory.entity(eid)?.records ?? [eid];
  const surname = surnameInScript(text);
  const georgian = isGeorgian(key);
  const heard = georgian ? earFor(key) : null;
  for (const id of records) {
    const e = dir.entity(id) ?? directory.entity(id);
    if (!e) continue;
    if (surname(e.name) === key || surname(e.known) === key) return true;
    if (georgian) {
      for (const alias of e.aliases) {
        const na = normalizeName(alias);
        if (na.includes(' ') && surnameOf(na) === key) return true;
      }
      if (heard) {
        for (const ownWord of new Set([surnameOf(e.name), surnameOf(e.known)].filter(Boolean))) {
          if (heardAs(heard, heard.text, ownWord, 0.5) !== null) return true;
        }
      }
    }
  }
  return false;
}

/** Distinct footballers in `namesakes(text)` whose own surname or known name is this bare typed word (never aliases alone). */
function surnameHolders(board: Board, text: string): string[] {
  const [dir, norm] = directoryOf(board.directory, text);
  const key = norm(text);
  if (!key || key.includes(' ')) return [];
  const holders = board.directory.namesakes(text).map((eid) => heldRecord(board, eid));
  return eachOnce(
    holders.filter((eid) => hasOwnSurname(board.directory, eid, text, dir, key)),
    (eid) => board.directory.entity(eid),
  );
}

/** Distinct footballers on the board whose own surname or known name is this bare typed word. */
function boardSurnameHolders(board: Board, text: string): string[] {
  return surnameHolders(board, text).filter((eid) => board.entries.has(eid));
}

export type AmbiguousReason = 'board_surname';
export interface AmbiguousChoice { eid: string; label: string; qualifier: string | null }
export const AMBIGUOUS_CHOICE_LIMIT = 8;

/**
 * Choices shown ONLY for the new shared-board-surname ambiguity (`reason: 'board_surname'`): includes every footballer
 * on the board holding the typed surname, fills up to `limit` (8) with other release holders (more than 8 only when the
 * board itself has more), sorts alphabetically by shown name, and marks nobody. Returns empty outside that rule.
 */
export function ambiguousChoices(
  board: Board,
  text: string,
  locale: D501Locale,
  opts: { greekNames?: boolean; limit?: number } = {},
): AmbiguousChoice[] {
  const limit = opts.limit ?? AMBIGUOUS_CHOICE_LIMIT;
  const { directory } = board;
  const all = surnameHolders(board, text);
  const onBoard = all.filter((eid) => board.entries.has(eid));
  if (onBoard.length < 2) return [];
  const offBoard = all.filter((eid) => !board.entries.has(eid));
  const chosenEids = onBoard.length >= limit ? onBoard : [...onBoard, ...offBoard.slice(0, limit - onBoard.length)];
  const items: AmbiguousChoice[] = chosenEids.flatMap((eid) => {
    const entity = directory.entity(eid);
    return entity ? [{ eid, label: shownName(directory, eid, locale, { greekNames: opts.greekNames }) ?? entity.name, qualifier: entity.qualifier }] : [];
  });
  return items.sort((a, b) => a.label.localeCompare(b.label, locale, { sensitivity: 'base' }) || (a.eid < b.eid ? -1 : a.eid > b.eid ? 1 : 0));
}

export type Read =
  | { free: true; verdict: FreeVerdict; eid: string | null; reason?: AmbiguousReason }
  | { free: false; verdict: Exclude<ThrownVerdict, 'time'>; eid: string; value: number | null; after: number };

/**
 * One answer. Who the text means is settled against the whole release first, and coverage is a property of the source
 * (a coverage set never changes once written), not of the category's entries: every verdict apart from the thrown ones is
 * the same whatever the category holds (no oracle). A picked suggestion's id
 * is the same as typing that footballer's full name.
 */
/**
 * A name (or a typo) the release cannot pin on one person, read against the category. Unless its best-known reading is
 * covered and better known than every uncovered one, in any script, it stays
 * ambiguous and free, whatever the category holds (the player may mean someone whose numbers we lack). A typo's readings
 * score only when exactly one of them is in the category, or one surname they share is mistyped (famousNamesake); a name in another script spelt alike for several Latin names
 * is never read against it (it stays ambiguous). Otherwise its best-known reading in the category
 * not thrown yet scores, and with none it is a miss that uses the dart, named by the best-known reading (as a dominant
 * name is read as its best-known holder). Which way it goes depends on the release only: no free verdict here depends
 * on the category.
 */
function readShared(board: Board, used: ReadonlySet<string>, remaining: number, text: string, pro: boolean): Read | null {
  const holders = sharedReadings(board.directory, text).map((eid) => heldRecord(board, eid));
  if (holders.length < 2) return null;
  // Owner call (2026-11-18): an exact name (never a typo) held by exactly one footballer in the category scores him,
  // even when another holder is uncovered. Trade-off accepted: the free "ambiguous" below now says no single holder is in.
  if (!isTypoReading(board.directory, text)) {
    const there = onlyOne(holders.filter((eid) => board.entries.has(eid)));
    if (there.length === 1 && !used.has(there[0]) && board.coverage.has(there[0])) {
      // Any doubt (not one surname for everyone it may name, or another entry may be meant) keeps the rule below as it was.
      if (oneSurname(board.directory, text, holders) === 'yes' && !meansAnotherEntry(board, text, there[0])) {
        const value = board.entries.get(there[0]) ?? null;
        return { free: false, eid: there[0], value, ...scoreDart(remaining, value, pro) };
      }
    }
  }
  if (!board.coverage.has(holders[0])) return null;
  const top = board.directory.entity(holders[0])?.fame ?? 0;
  if (holders.some((eid) => !board.coverage.has(eid) && (board.directory.entity(eid)?.fame ?? 0) >= top)) return null;
  const typo = isTypoReading(board.directory, text);
  const candidates = typo ? onlyOne(holders.filter((eid) => board.entries.has(eid))) : holders;
  const isOpen = (eid: string) => board.entries.has(eid) && !used.has(eid);
  const best = (typo ? famousNamesake(board, used, text, holders) : null) ?? candidates.find(isOpen);
  const inside = best && !typo ? ownNameFirst(board.directory, text, best, isOpen) : best;
  if (inside) {
    const value = board.entries.get(inside) ?? null;
    return { free: false, eid: inside, value, ...scoreDart(remaining, value, pro) };
  }
  // A slip near several of the category is the one of them it is clearly nearest to. Like the rule above it only turns a
  // miss into a score; a tie, or a man thrown already, stays the miss it was.
  // Read among all of them, so somebody nearer who is not in the category is never passed over.
  const meant = typo ? nearestReading(board.directory, text, eachOnce(holders, board.directory.entity)) : null;
  if (meant && board.entries.has(meant) && !used.has(meant)) {
    const value = board.entries.get(meant) ?? null;
    return { free: false, eid: meant, value, ...scoreDart(remaining, value, pro) };
  }
  return { free: false, eid: holders[0], value: null, ...scoreDart(remaining, null, pro) };
}

/** Whose name, or end of a name, a mistyped text is nearest to; of several as near the one clearly better known, else nobody. */
function nearestReading(directory: Directory, text: string, readings: readonly string[]): string | null {
  if (readings.length === 0) return null;
  const [script, normalize] = directoryOf(directory, text);
  const key = plainText(normalize(text));
  const slips = readings.map((eid) => {
    const men = (directory.entity(eid)?.records ?? [eid]).flatMap((record) => script.entity(record) ?? directory.entity(record) ?? []);
    const names = men.flatMap((man) => [man.name, man.known, ...man.aliases]).map((name) => normalize(name).split(' '));
    return Math.min(...names.flatMap((words) => words.map((_, i) => boundedTypoDistance(key, words.slice(i).join(''), BOARD_MAX_SLIPS))), BOARD_MAX_SLIPS + 1);
  });
  const least = Math.min(...slips);
  if (least > BOARD_MAX_SLIPS) return null;
  const fame = (eid: string) => directory.entity(eid)?.fame ?? 0;
  const [top, ...others] = readings.filter((_, i) => slips[i] === least).sort((a, b) => fame(b) - fame(a));
  return others.length === 0 || (fame(top!) > 0 && others.every((eid) => fame(eid) <= fame(top!) * DOMINANT_RATIO)) ? top! : null;
}

/**
 * Owner call (2026-11-23): a typo of a Latin surname that several of its readings in the category share goes to the best
 * known footballer in the category with that surname not thrown yet, when every reading in the category holds it, the
 * text is a typo of the surname itself, nobody else in the category has a name near the text, and he is strictly better
 * known than each of the others with it not thrown yet. Null otherwise (a tie, or all thrown), and the reading stands as
 * before. Reached only on the
 * way to a thrown verdict, so it only ever turns a miss into a score or one score into another: no free verdict depends
 * on it, and no score becomes a miss.
 */
function famousNamesake(board: Board, used: ReadonlySet<string>, text: string, readings: readonly string[]): string | null {
  const there = readings.filter((eid) => board.entries.has(eid));
  if (there.length === 0) return null;
  const typed = normalizeName(text).split(' ');
  const key = typed.join('');
  const before = typed.slice(0, -1).join(' ');
  const start = (i: number) => i - typed.length + 1;
  // His surname as a word of his full name after the first (never a one-word nickname or a first name), with the words
  // typed before it as they stand there ("Van ..."), written together.
  const surnamesOf = (eid: string) => {
    const words = normalizeName(board.directory.entity(eid)?.name ?? '').split(' ');
    const surnames = latinSurnames(board.directory, eid);
    return new Set(words.flatMap((word, i) => (i > 0 && start(i) >= 0 && surnames.has(word) && words.slice(start(i), i).join(' ') === before ? [words.slice(start(i), i + 1).join('')] : [])));
  };
  // The matcher never forgives a first letter, so neither does this.
  const near = (form: string) => form[0] === key[0] && withinEdits(key, form, typoBudget(key.length));
  const [first, ...rest] = there.map(surnamesOf);
  const surname = [...first].find((form) => form !== key && rest.every((others) => others.has(form)) && near(form));
  if (!surname) return null;
  // The typo index holds whole names only: who else in the category has the surname, or a name near the text (any run
  // of its words written together), is read from the category itself.
  const holders: string[] = [];
  for (const eid of board.entries.keys()) {
    if (surnamesOf(eid).has(surname)) { holders.push(eid); continue; }
    const entity = board.directory.entity(eid);
    const names = entity ? [entity.name, entity.known, ...entity.aliases].filter(isLatinText).map(normalizeName) : [];
    for (const words of names.map((name) => name.split(' '))) {
      if (words.some((_, i) => words.slice(0, i + 1).some((__, j) => near(words.slice(j, i + 1).join(''))))) return null;
    }
  }
  if (holders.length < 2) return null;
  // As an exact surname does, past the ones thrown already.
  const fame = (eid: string) => board.directory.entity(eid)?.fame ?? 0;
  const [top, ...others] = holders.filter((eid) => !used.has(eid)).sort((a, b) => fame(b) - fame(a));
  return top !== undefined && others.every((eid) => fame(eid) < fame(top)) ? top : null;
}

/** True when a name ends with the key as whole words, spaced or written together. */
function endsWithWords(own: string, key: string): boolean {
  const words = own.split(' ');
  const joined = key.replace(/ /g, '');
  return words.some((_, i) => { const run = words.slice(i); return run.join(' ') === key || run.join('') === joined; });
}

/**
 * True when one of these names (one footballer's, normalised) is the key written together after something else
 * ("რატილოვრეკი" for "ლოვრეკი"): a one-word name ending with it that is not his surname as he is known (the last word of
 * none of his names of several words), so not "Farías" for "Arias".
 */
function writtenTogether(names: readonly string[], key: string): boolean {
  const joined = key.replace(/ /g, '');
  if ([...joined].length < 4) return false;
  const surnames = new Set(names.filter((name) => name.includes(' ')).map((name) => name.slice(name.lastIndexOf(' ') + 1)));
  return names.some((name) => !name.includes(' ') && name.length > joined.length && name.endsWith(joined) && !surnames.has(name) && surnames.size > 0);
}

/**
 * True when the text is one Latin surname for everyone it may name. Its holders share a Latin surname and, typed in Latin,
 * it is each one's own name, known name or surname (never only an alias some carry); and nobody in the release with a
 * name, known name or alias ending with it (an alias the index does not read on its own) has another Latin surname.
 */
function oneSurname(directory: Directory, text: string, holders: readonly string[]): 'yes' | 'no' | 'alias' | 'outsider' {
  const [first, ...rest] = holders.map((eid) => latinSurnames(directory, eid));
  const shared = new Set([...first].filter((surname) => rest.every((others) => others.has(surname))));
  if (shared.size === 0) return 'no';
  // Decided on the text as the release reads it: letters of another script around a Latin name do not skip it.
  const latinKey = normalizeName(text);
  if (/[a-z]/.test(latinKey) || isLatinText(text)) {
    const key = latinKey;
    const joined = key.replace(/ /g, '');
    // His own name or known name, also written without spaces ("TeoValcor"); never an alias.
    const ownName = (name: string) => { const n = normalizeName(name); return n === key || n.replace(/ /g, '') === joined; };
    const own = (eid: string) => { const e = directory.entity(eid); return Boolean(e) && (ownName(e!.name) || ownName(e!.known) || latinSurnames(directory, eid).has(key)); };
    if (!holders.every(own)) return 'alias';
  }
  const [script, normalize] = directoryOf(directory, text);
  const key = normalize(text);
  if (!key) return 'no';
  const names = (eid: string) => { const e = script.entity(eid); return e ? [e.name, e.known, ...e.aliases].map(normalize).filter(Boolean) : []; };
  // The index holds last words: the typed one, and those of the holders' names the text is written as (spaced or not).
  const compact = key.replace(/ /g, '');
  const lastWords = new Set([key.slice(key.lastIndexOf(' ') + 1), compact]);
  // Spaced or not, any end of it written together may be someone's last word ("ვანბრაკელი" / "... ვანბრა კელი").
  for (let i = 1; i <= compact.length - 3; i += 1) lastWords.add(compact.slice(i));
  for (const eid of holders) for (const name of names(eid)) if (endsWithWords(name, key)) lastWords.add(name.slice(name.lastIndexOf(' ') + 1));
  // Someone else only when none of his Latin names holds that surname as a word: "Fernando Llorente Torres" is a Torres.
  const other = (eid: string) => {
    if (holders.includes(eid)) return false;
    const entity = directory.entity(eid);
    const latin = entity ? [entity.name, entity.known, ...entity.aliases].filter(isLatinText).map(normalizeName) : [];
    return !latin.some((name) => name.split(' ').some((word) => shared.has(word))) && ![...latinSurnames(directory, eid)].some((surname) => shared.has(surname));
  };
  for (const word of lastWords) {
    for (const eid of script.tailHolders?.(word) ?? []) if (other(eid) && names(eid).some((name) => endsWithWords(name, key))) return 'outsider';
  }
  for (const eid of script.endingHolders?.(compact) ?? []) if (other(eid) && writtenTogether(names(eid), key)) return 'outsider';
  return 'yes';
}

/**
 * The one footballer in the category a name in another script means, when that spelling is shared by footballers with
 * different Latin surnames ("Reina" and "Reyna" are spelt alike in Georgian). Owner call (2026-11-18), as for an exact
 * Latin name: exactly one holder is in the category, covered and not thrown yet, and the text (no Latin letter in it) is
 * the end of one of his own names of several words in that script or the only name he has, never only a lone alias tag. The others holding it are
 * other readings of the spelling, outside the category; no other entry in it may be meant.
 */
function homographInCategory(board: Board, used: ReadonlySet<string>, text: string): string | null {
  if (/\p{Script=Latin}/u.test(text)) return null;
  const holders = board.directory.namesakes(text).map((eid) => heldRecord(board, eid));
  if (holders.length < 2 || sharedReadings(board.directory, text).length > 0) return null;
  const there = onlyOne(holders.filter((eid) => board.entries.has(eid)));
  if (there.length !== 1 || used.has(there[0]) || !board.coverage.has(there[0])) return null;
  const [script, normalize] = directoryOf(board.directory, text);
  const key = normalize(text);
  const own = script.entity(there[0]);
  if (!key || !own) return null;
  // (Or the whole of the one name he has: "Sandero".)
  const his = (config.NAME_NEAREST_LISTED === 'on' && (normalize(own.name) === key || (normalize(own.known) === key && !own.known.trim().includes(' ')))) || [own.name, own.known, ...own.aliases].map(normalize).some((name) => name.includes(' ') && endsWithWords(name, key));
  return his && !meansAnotherEntry(board, text, there[0]) ? there[0] : null;
}

/**
 * True when the text may mean another footballer in the category: one of his names (or aliases) holds it as a word or a
 * run of words, within a typo or sharing its stem ("ოსტრანდერ" / "ოსტრანდერი"), also written without spaces. Aliases are uneven
 * (one holds a surname only inside a full name), so the release's holders alone cannot rule him out.
 */
function meansAnotherEntry(board: Board, text: string, holder: string): boolean {
  const [directory, normalize] = directoryOf(board.directory, text);
  const key = normalize(text);
  const joined = key.replace(/ /g, '');
  const latin = isLatinText(text);
  const near = (typed: string, word: string) => typed === word || withinEdits(typed, word, typoBudget(typed.length))
    || (Math.min(typed.length, word.length) >= 3 && (word.startsWith(typed) || typed.startsWith(word)));
  const his = new Set(board.directory.entity(holder)?.records ?? [holder]);
  for (const eid of board.entries.keys()) {
    const entity = his.has(eid) ? undefined : directory.entity(eid);
    if (!entity) continue;
    const all = [entity.name, entity.known, ...entity.aliases].map(normalize).filter(Boolean);
    if (writtenTogether(all, key)) return true;
    for (const own of all) {
      const words = own.split(' ');
      // Any run of his words written together, as typed, or in another script within a typo ("დერინი" for "დე რინა").
      const run = words.some((_, i) => words.slice(i).some((__, j) => { const r = words.slice(i, i + j + 1).join(''); return r === joined || (j > 0 && !latin && withinEdits(joined, r, typoBudget(joined.length))); }));
      if (` ${own} `.includes(` ${key} `) || near(key, own) || run) return true;
      if (words.some((word) => word.length >= 3 && near(key, word))) return true;
    }
  }
  return false;
}

/**
 * The footballer a short Latin typo means when one of its near spellings stands out as a held name would (best known, at
 * least DOMINANT_MIN_FAME, every other one at most half as known): read as if his name were typed. Under the shared length
 * floor (no `nearby` under seven letters) the release leaves such a typo ambiguous; Darts reads it like a dominant name, so
 * it scores him in the category and misses without him, whatever else the category holds. An unfinished word
 * (one under three letters, or the start of another name nearly as well known) is never a typo.
 */
function dominantTypo(directory: Directory, text: string): string | null {
  // Latin only: a transliteration sits a letter or two from other people's names (the near-name probe reads hundreds
  // of Georgian spellings of players outside the category as one inside it).
  if (!isLatinText(text) || !isTypoReading(directory, text) || directory.nearby(text).length > 0) return null;
  if (normalizeName(text).split(' ').some((word) => word.length < 3)) return null;
  const near = directory.candidates?.(text) ?? [];
  // candidates() lists ten at most: a longer list may hide a better-known reading.
  if (near.length < 2 || near.length >= 10) return null;
  const [top, ...rest] = near.map((eid) => directory.entity(eid)?.fame ?? 0);
  const rival = (fame: number) => fame > top * DOMINANT_RATIO;
  if (top < DOMINANT_MIN_FAME || rest.some(rival)) return null;
  // The start of another known name ("vinic") is an unfinished answer, not a typo. A full list may hide one: no reading.
  const starts = directory.suggest(text);
  if (starts.length >= SUGGEST_LIMIT) return null;
  return starts.some((s) => !near.includes(s.eid) && rival(directory.entity(s.eid)?.fame ?? 0)) ? null : near[0];
}

/** A slip in a shorter text is only read as a star of DOMINANT_MIN_FAME: any other short name may be somebody else's. */
const SLIP_MIN_LETTERS = 7;
const STAR_MIN_LETTERS = 4;
const BOARD_MAX_SLIPS = 5;
const compact = (text: string): string => normalizeName(text).replace(/ /g, '');
/**
 * Whom the shared reader says a misspelt text means, when that is sure: reading it can cost the dart, so any doubt leaves
 * it free. It is no unfinished name of somebody about as known, either. A text the spelling list has for one man is him,
 * when it is as long as any other must be.
 */
function wholeSlip(directory: Directory, text: string): string | null {
  const names = currentFootballerNames();
  const listed = names?.spelled?.(text) ?? [];
  const meant = listed.length > 0 ? (listed.length === 1 && names!.holders(text).length === 0 ? listed[0] : null) : names && nearestKnown(names, text);
  const fame = meant ? directory.entity(meant)?.fame : undefined;
  if (!meant || fame === undefined) return null;
  const letters = text.replace(/\P{L}/gu, '').length;
  if (letters < SLIP_MIN_LETTERS && (fame < DOMINANT_MIN_FAME || letters < STAR_MIN_LETTERS)) return null;
  if (listed.length > 0) return meant;
  const starts = directory.suggest(text);
  return starts.length < SUGGEST_LIMIT && starts.every((s) => s.eid === meant || (directory.entity(s.eid)?.fame ?? 0) <= fame * DOMINANT_RATIO) ? meant : null;
}

const firstWords = new WeakMap<Directory, ReadonlyMap<string, ReadonlySet<string>>>();
/** First name -> everyone in the release who has it, in any script their names are written in. */
function* firstNameSteps(directory: Directory): Generator<void, ReadonlyMap<string, ReadonlySet<string>>> {
  const first = new Map<string, Set<string>>();
  let read = 0;
  for (const { eid, name, aliases } of directory.entities?.() ?? []) {
    if (++read % 500 === 0) yield;
    for (const words of [name, ...aliases].map((form) => normalizeName(form).split(' '))) {
      if (words.length > 1) (first.get(words[0]) ?? first.set(words[0], new Set()).get(words[0])!).add(eid);
    }
  }
  firstWords.set(directory, first);
  return first;
}

/** Reads the first names as the release is loaded: 2.7 s in one go, too long for a player's dart to wait on. */
export const loadFirstNames = (directory: Directory) => loadIndex(firstNameSteps(directory));
const firstNames = (directory: Directory) => firstWords.get(directory) ?? finishIndex(firstNameSteps(directory));

/** Another footballer is nearer to the text, or one at least half as well known (in a short text anybody) is as near or starts with it, it is the first name of anybody else, or the spelling list has it for him. */
function maybeAnother(board: Board, text: string, eid: string): boolean {
  const names = currentFootballerNames();
  const man = board.directory.entity(eid);
  if (!man || !names?.rivals) return true;
  const his = new Set(man.records ?? [eid]);
  if ([...names.firstNamed?.(text) ?? [], ...names.spelled?.(text) ?? []].some((pid) => !his.has(pid))) return true;
  if ([...firstNames(board.directory).get(normalizeName(text)) ?? []].some((other) => !his.has(other))) return true;
  const starts = board.directory.suggest(text);
  if (starts.length >= SUGGEST_LIMIT || starts.some((s) => !his.has(s.eid) && (board.directory.entity(s.eid)?.fame ?? 0) > man.fame * DOMINANT_RATIO)) return true;
  const key = compact(text);
  const words = normalizeName(man.name).split(' ');
  const own = new Set([...words, ...words.map((_, i) => words.slice(i).join('')), compact(man.known)]);
  let distance = 1;
  while (distance < BOARD_MAX_SLIPS && ![...own].some((form) => withinEdits(key, form, distance))) distance += 1;
  // As in the shared reader: he is in the category, so somebody as near is meant only when everybody knows him, and no less than him.
  const rival = config.NAME_NEAREST_LISTED === 'on' ? Math.max(NAME_RULES.household, man.fame) : man.fame * DOMINANT_RATIO;
  return names.rivals(text, distance).some((other) => !own.has(other.form)
    && (other.distance < distance || key.length < SLIP_MIN_LETTERS - 1 || (names.player?.(other.pid)?.fame ?? 0) >= rival));
}

/**
 * What would be a free "not known" read against the category, as every other list is. In Latin letters only (elsewhere a
 * country or a club is as near as a bad slip), and never the name of a country or a team, nor before the clubs are loaded.
 */
function knownInCategory(board: Board, text: string): string | null {
  if (!isLatinText(text) || isTeamName(text) !== false) return null;
  const eids = () => [...board.entries.keys()];
  const eid = readOnBoard(board.directory, board.entries, eids, text, board.unread);
  return eid && !maybeAnother(board, text, eid) ? eid : nearestOnBoard(board.directory, board.entries, eids, text, board.unread);
}

/**
 * One dart. A name that would miss, or ask "which one?", but on the board as it was before anybody scored means a man who
 * scored since, is that man said again: it is free. Only a man in the category counts, never a miss thrown before, and
 * only while nobody else in the category with that name is left: the free repeat then says no more than that. Never a
 * typo. (A Georgian surname known by its sound does count: it gives away nothing but a man already found.)
 */
export function readDart(board: Board, thrown: ReadonlySet<string>, remaining: number, text: string, picked: string | null, pro = false): Read {
  const used = everyRecord(thrown, board.directory.entity);
  const read = readOnce(board, used, remaining, text, picked, pro);
  if (picked && board.directory.entity(picked)) return read;
  if (read.free && read.reason === 'board_surname') return read;
  const said = saidAgain(board, used, remaining, text, read, pro);
  return readInPlace(board, used, remaining, text, said, pro) ?? said;
}

/** What the category's own rules say: a name that would miss, or ask "which one?", may be a man who scored said again. */
function saidAgain(board: Board, used: ReadonlySet<string>, remaining: number, text: string, read: Read, pro: boolean): Read {
  if (read.free ? read.verdict !== 'ambiguous' : read.value !== null) return read;
  if (isTypoReading(board.directory, text)) return read;
  const inCategory = (eid: string) => board.entries.has(heldRecord(board, eid));
  const first = readOnce(board, new Set([...used].filter((eid) => !inCategory(eid))), remaining, text, null, pro);
  if (first.free || !used.has(first.eid) || !board.entries.has(first.eid)) return read;
  const holders = board.directory.namesakes(text).map((eid) => heldRecord(board, eid)).filter((eid) => board.entries.has(eid));
  return holders.includes(first.eid) && holders.every((eid) => used.has(eid)) ? { free: true, verdict: 'repeat', eid: first.eid } : read;
}

/**
 * Last, a text listed for a footballer of the category only where he is an answer (`ownOfBoard`): it is his number, whoever
 * outside the category the text was read as. Not when it was read as somebody in it, nor when it may mean a footballer
 * people have heard of whose numbers we lack: he may be in it too. Said again, he is "already thrown".
 */
function readInPlace(board: Board, used: ReadonlySet<string>, remaining: number, text: string, said: Read, pro: boolean): Read | null {
  // (A repeat of somebody outside the category, thrown before, does not stop it: the text is still his here.)
  if ((said.verdict === 'repeat' && (!said.eid || board.entries.has(heldRecord(board, said.eid)))) || (!said.free && said.value !== null)) return null;
  const eids = () => [...board.entries.keys()];
  const eid = ownOfBoard(board.directory, board.entries, eids, text, (typed) => {
    const read = readOnce(board, new Set(), remaining, typed, null, pro);
    return read.eid !== null && board.entries.has(read.eid) ? read.eid : null;
  }, board.unread);
  if (eid === null || !board.coverage.has(eid)) return null;
  const his = new Set(board.directory.entity(eid)?.records ?? [eid]);
  const lacking = (other: string): boolean => !board.coverage.has(heldRecord(board, other)) && !his.has(other) && (board.directory.entity(other)?.fame ?? 0) >= NAME_RULES.heardOf;
  // Whoever the text was read as: a man of that name whose numbers we lack may be the one who is meant, however it is written.
  const [names, form] = [currentFootballerNames(), plainText(normalizeAnswer(text))];
  const named = [...(said.eid ? [said.eid] : []), ...[text, form].flatMap((typed) => board.directory.namesakes(typed)),
    ...(names ? respacedHolders(names, form) : [])];
  if (named.some(lacking)) return null;
  if (used.has(eid)) return { free: true, verdict: 'repeat', eid };
  const value = board.entries.get(eid)!;
  return { free: false, eid, value, ...scoreDart(remaining, value, pro) };
}

function readOnce(board: Board, used: ReadonlySet<string>, remaining: number, text: string, picked: string | null, pro: boolean): Read {
  const byPick = Boolean(picked && board.directory.entity(picked));
  // Owner rule (2026-12-30): two or more distinct men on the board hold this bare surname -> free "please choose",
  // also when one is much better known and also when one was already thrown (never collects a second man by itself).
  // Full names (and compact full names) skip this guard and stay governed by main's matcher.
  if (!byPick && boardSurnameHolders(board, text).length >= 2) {
    return { free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' };
  }
  let identity: Identity = byPick ? { kind: 'entity', eid: picked! } : board.directory.identify(text);
  if (identity.kind === 'ambiguous' && !byPick) {
    const shared = readShared(board, used, remaining, text, pro);
    if (shared) return shared;
    const homograph = homographInCategory(board, used, text);
    if (homograph) {
      const value = board.entries.get(homograph) ?? null;
      return { free: false, eid: homograph, value, ...scoreDart(remaining, value, pro) };
    }
    const typo = dominantTypo(board.directory, text);
    if (typo) identity = { kind: 'entity', eid: typo };
  }
  // The shared reader last: a slip the directory does not forgive, in any script. Read against the whole release, never
  // the category, so it costs a dart like any other name.
  if (identity.kind !== 'entity' && !byPick) {
    const meant = wholeSlip(board.directory, text);
    if (meant) identity = { kind: 'entity', eid: meant };
  }
  if (identity.kind !== 'entity' && !byPick && board.solo) {
    // It can only score: a number that would cost the dart leaves the text what it was, free and not known.
    const there = knownInCategory(board, text);
    const value = there && board.coverage.has(there) && !used.has(there) ? board.entries.get(there) ?? null : null;
    const scored = scoreDart(remaining, value, pro);
    if (there && (scored.verdict === 'score' || scored.verdict === 'checkout')) return { free: false, eid: there, value, ...scored };
  }
  if (identity.kind !== 'entity') return { free: true, verdict: identity.kind, eid: null };
  let eid = heldRecord(board, identity.eid);
  const isOpen = (e: string) => board.entries.has(e) && board.coverage.has(e) && !used.has(e);
  if (!byPick && isOpen(eid)) eid = ownNameFirst(board.directory, text, eid, isOpen);
  if (used.has(eid)) return { free: true, verdict: 'repeat', eid };
  if (!board.coverage.has(eid)) return { free: true, verdict: 'uncovered', eid };
  // Only a dart that would miss is ever read as a namesake in the category, and only one not thrown yet: a failed
  // rescue still costs the dart, so no rescue ever turns into a free verdict.
  if (!byPick && !board.entries.has(eid)) {
    const there = boardNamesake(board.directory, text, eid, (e) => board.entries.has(e)) ?? homographInCategory(board, used, text);
    if (there && !used.has(there)) eid = there;
  }
  // A slip read as somebody off the board nobody knows, and clearly nearest to one on it: a miss becomes his number, nothing else.
  if (!byPick && !board.entries.has(eid) && !knownByThis(board.directory, text, eid) && (board.solo || boardReady(board.directory, board.entries))) {
    const near = nearestOnBoard(board.directory, board.entries, () => [...board.entries.keys()], text, board.unread);
    if (near && isOpen(near)) eid = near;
  }
  const value = board.entries.get(eid) ?? null;
  return { free: false, eid, value, ...scoreDart(remaining, value, pro) };
}

/** Footballers of the category not thrown yet who would check out from `remaining`, each once. */
function closers(directory: Directory | undefined, entries: Entries, used: ReadonlySet<string>, window: { low: number; high: number }, pro: boolean): Array<{ eid: string; value: number }> {
  const of = (eid: string) => directory?.entity(eid);
  const gone = everyRecord(used, of);
  const open = [...entries].filter(([eid, value]) => value >= window.low && value <= window.high && !gone.has(eid) && !(pro && BOGEYS.has(value)))
    // Closest to a bullseye first (ties by id, so every replica shows the same ones).
    .sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0));
  return eachOnce(open.map(([eid]) => eid), of).map((eid) => ({ eid, value: entries.get(eid)! }));
}

/** How many of them there are; null when no single dart can check out. */
export function outs(directory: Directory | undefined, entries: Entries, used: ReadonlySet<string>, remaining: number, pro = false): number | null {
  const window = checkoutWindow(remaining);
  if (!window) return null;
  return closers(directory, entries, used, window, pro).length;
}

/** Up to `limit` of them. */
export function finishes(directory: Directory | undefined, entries: Entries, used: ReadonlySet<string>, remaining: number, limit: number, pro = false): Array<{ eid: string; value: number }> {
  const window = checkoutWindow(remaining);
  return window ? closers(directory, entries, used, window, pro).slice(0, limit) : [];
}

/**
 * The solo board's order in one number (higher first): any checkout beats every run without one; then fewer darts, then
 * closer to 0. Without a checkout, the lower remaining is better.
 */
export function rankScore(checkedOut: boolean, darts: number, remaining: number): number {
  return checkedOut ? 1000 - 20 * darts - Math.abs(remaining) : D501.start - remaining;
}

/** The inverse of rankScore, for showing a board row. */
/** The lowest rankScore of a checkout (every run without one scores at most D501.start). */
export const CHECKOUT_MIN_SCORE = 1000 - 20 * D501.darts - Math.abs(D501.floor);

export function fromRankScore(score: number, darts: number): { checkedOut: boolean; remaining: number } {
  if (score >= CHECKOUT_MIN_SCORE) return { checkedOut: true, remaining: Math.min(0, score - (1000 - 20 * darts)) };
  return { checkedOut: false, remaining: D501.start - score };
}
