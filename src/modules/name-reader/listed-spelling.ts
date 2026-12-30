import { holdersOfText, MAX_RESPACED_LETTERS, type FootballerNames } from '../footballers/footballers.names.js';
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

export interface ListedAsk<T> {
  /** `spelled`: his everywhere. `inPlace`: his only where he is a right answer, so only for a game that has them all at hand. */
  from: 'spelled' | 'inPlace';
  /** The game itself makes nothing at all of a text: not several men, not a first name alone, not somebody who is wrong here. */
  unread: (text: string) => boolean;
  /** Whom of the question these footballers are, used ones too. */
  mine: (pids: readonly string[]) => Iterable<T>;
  /** Whom of the question a text without spaces is also a name or a part of a name of, used ones too. */
  called: (key: string) => Iterable<T>;
}

/**
 * The one rule by which every game takes a text for a listed spelling of somebody, asked last. The text is brought to one
 * form (no spaces, hyphens, dots, capitals, accents) and that form alone is measured, looked up and compared, so no spacing
 * says more than the plain text. Null when it is short, when it means two men of the question or is also a name of another
 * one, when it is somebody else's whole name, and when the game makes anything of it, as typed or in that form.
 */
export function listedSpelling<T>(names: FootballerNames | null, given: string, { from, unread, mine, called }: ListedAsk<T>): T | null {
  const key = compact(normalizeAnswer(given));
  if (!names || key.length < LISTED_MIN_LETTERS) return null;
  const own = names[from]?.(key) ?? [];
  if (own.length === 0) return null;
  // His only here: never a team's name, nor a text too long to tell whose name it is without its spaces.
  if (from === 'inPlace' && (key.length > MAX_RESPACED_LETTERS || !isNoTeamName(given))) return null;
  const his = new Set(mine(own));
  if (his.size !== 1) return null;
  const [him] = his;
  for (const other of called(key)) if (other !== him) return null;
  // Whoever else the text is listed for here is not on the list, but it may still be his name, or his everywhere.
  const records = new Set(own.filter((pid) => [...mine([pid])].includes(him!)).flatMap((pid) => names.player?.(pid)?.records ?? [pid]));
  if ([...names.holders(given), ...holdersOfText(names, key), ...(from === 'inPlace' ? names.spelled?.(key) ?? [] : [])].some((pid) => !records.has(pid))) return null;
  return unread(given) && unread(key) ? him! : null;
}
