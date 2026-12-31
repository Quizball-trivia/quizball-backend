import { holdersOfText, namesPending, scriptOf, type FootballerNames } from '../footballers/footballers.names.js';
import { earFor, heardAsName } from './name-ear.js';
import { isNoTeamName } from './name-teams.js';
import { compact, normalizeAnswer } from './name-text.js';

/** A shorter text is too many people's, however it is spaced. */
export const LISTED_MIN_LETTERS = 3;

/** Whether a text without spaces is a name or any words of it in a row: a first name, a surname, a middle one. */
export const isPartOfName = (name: string, key: string): boolean => hasRun(normalizeAnswer(name), key);

/** The same for a name already in normal form. */
export function hasRun(name: string, key: string): boolean {
  const words = name.split(' ');
  return words.some((_, from) => {
    let run = '';
    for (let to = from; to < words.length && run.length < key.length; to += 1) run += words[to];
    return run === key;
  });
}

/** The same, and for a key in other letters also when it is just how a Latin name or any words of it in a row sound: few men have every name in every script. */
export function mayBePartOfName(name: string, key: string): boolean {
  if (isPartOfName(name, key)) return true;
  const sound = earFor(key);
  const words = sound ? normalizeAnswer(name).split(' ') : [];
  return words.some((_, from) => words.slice(from).some((__, to) => heardAsName(sound!, words.slice(from, from + to + 1).join(''), 0) !== null));
}

export interface ListedAsk<T> {
  /** The game itself makes nothing at all of a text: not several men, not a first name alone, not somebody who is wrong here. */
  unread: (text: string) => boolean;
  /** Whom of the question these footballers are, used ones too. */
  mine: (pids: readonly string[]) => Iterable<T>;
  /** Whom of the question a text without spaces is also a name or a part of a name of, used ones too. */
  called: (key: string) => Iterable<T>;
}

/**
 * The one rule by which a game takes a text for a spelling that is somebody's everywhere, asked last. The text is brought to
 * one form (no spaces, hyphens, dots, capitals, accents) and that form alone is measured, looked up and compared, so no
 * spacing says more than the plain text. Null when it is short, when it means two men of the question or is also a name of
 * another one, when it is somebody else's whole name, and when the game makes anything of it, as typed or in that form.
 */
export function listedSpelling<T>(names: FootballerNames | null, given: string, { unread, mine, called }: ListedAsk<T>): T | null {
  const key = compact(normalizeAnswer(given));
  if (!names || key.length < LISTED_MIN_LETTERS) return null;
  const own = names.spelled?.(key) ?? [];
  if (own.length === 0) return null;
  const his = new Set(mine(own));
  if (his.size !== 1) return null;
  const [him] = his;
  for (const other of called(key)) if (other !== him) return null;
  // Whoever else the text is listed for here is not on the list, but it may still be his name.
  const records = new Set(own.filter((pid) => [...mine([pid])].includes(him!)).flatMap((pid) => names.player?.(pid)?.records ?? [pid]));
  if ([...names.holders(given), ...holdersOfText(names, key)].some((pid) => !records.has(pid))) return null;
  return unread(given) && unread(key) ? him! : null;
}

export interface InPlaceAsk<T> {
  /** Whom of the question these footballers are, used ones too. */
  mine: (pids: readonly string[]) => Iterable<T>;
  /**
   * Whom of the question the text, or its one form, may mean as well, used ones too: called so in whole or in part, or read
   * so by the game. Left out where every man of the question is as right as the next and it does not matter who is meant.
   */
  others?: (key: string) => Iterable<T>;
}

/**
 * Whom of a question a text means that is listed as his only in a question he answers ("Olo" of Olo Varnik). Two readers
 * said that there it means him, so whoever else in the world is called so does not stop it: only somebody who may be the
 * answer of this very question does, for then nobody knows who is meant. Nobody for two letters, for a team's name, and
 * while the names the text is read with, or the clubs, are not loaded: every server must say the same.
 */
export function listedInPlace<T>(names: FootballerNames | null, given: string, { mine, others }: InPlaceAsk<T>): T[] {
  // (The lookup comes first: it is all that nearly every refused text costs.)
  const own = names?.inPlace?.(given) ?? [];
  const key = own.length === 0 ? '' : compact(normalizeAnswer(given));
  if (!names || key.length < LISTED_MIN_LETTERS || namesPending(names, given) || !isNoTeamName(given)) return [];
  // Asking for the Russian names is what loads them.
  if (scriptOf(given) === 'cyrillic' && names.russian?.() === false) return [];
  const his = [...new Set(mine([...new Set(own.flatMap((pid) => names.player?.(pid)?.records ?? [pid]))]))];
  if (!others || his.length === 0) return his;
  return his.length === 1 && [...others(key)].every((other) => other === his[0]) ? his : [];
}
