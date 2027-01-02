import { currentFootballerNames, type FootballerNames } from '../../footballers/footballers.names.js';
import { NAME_RULES, namedInPlace, nameList, readName, type NameList } from '../../name-reader/name-reader.js';
import { boundedTypoDistance, compact, normalizeAnswer } from '../../name-reader/name-text.js';
import type { CountdownGroup } from './answer-matching.js';

/** A name is credited before it is finished from here on, when only one answer has a word that starts like that. */
const MIN_PREFIX_LENGTH = 3;

/** "Man Utd" is Manchester United. */
const spelledOut = (text: string): string => text.replace(/\butd\b/giu, 'united').replace(/\bman(?= \p{L})/giu, 'manchester');

/**
 * The English name and the one of each other alphabet. Other languages written in Latin letters are left out: one of them
 * may call a club by its town, which would tie it with the club of that name.
 */
export const shownNames = (display: unknown): string[] =>
  (['en', 'ka', 'ru', 'el', 'ar'] as const).flatMap((language) => {
    const name = (display as Record<string, unknown> | null | undefined)?.[language];
    return typeof name === 'string' && name.trim() ? [name.trim()] : [];
  });

const lists = new WeakMap<readonly CountdownGroup[], NameList>();

/** A group with the name the game shows for it, in every language it has. */
export type ShownGroup = CountdownGroup & { shown?: readonly string[]; display?: string };

/** How far the text is from the shown name: its whole is nearer than one word of it. */
function fromShown(typed: string, group: ShownGroup, slips: number): number {
  const key = compact(typed);
  const far = (name: string): number => boundedTypoDistance(key, name, slips);
  return Math.min(Infinity, ...(group.shown ?? (group.display ? [group.display] : [])).map(normalizeAnswer).flatMap((name) => {
    const words = name.split(' ');
    return [compact(name), ...(words.length > 1 ? words : [])].map((form, i) => (far(form) <= slips ? far(form) + (i === 0 ? 0 : 0.5) : Infinity));
  }));
}

/**
 * Countdown: the one answer a guess names, read by the shared reader (name-reader.ts); null when it names none or one
 * already found. A guess that fits several credits the one still open, when only one is. `groups` is kept with the
 * content, so its index is too. A text listed for one of them only where he is an answer counts too, but not while it is
 * the start of any answer's name: the player may be typing on.
 */
export function readCountdown(input: string, groups: readonly ShownGroup[], found: readonly string[], names: FootballerNames | null = currentFootballerNames()): string | null {
  let list = lists.get(groups);
  if (!list) lists.set(groups, (list = nameList(groups.map((group) => ({ names: group.acceptedAnswers })), { anyWords: true })));
  const open = (indexes: readonly number[]): string | null => {
    const ids = indexes.map((i) => groups[i].id).filter((id) => !found.includes(id));
    return ids.length === 1 ? ids[0] : null;
  };
  let read = readName(list, input, names, { typing: true });
  if (read.kind === 'unknown' && !read.otherTeam && spelledOut(input) !== input) read = readName(list, spelledOut(input), names, { typing: true });
  const typed = normalizeAnswer(input);
  // The box is read while it is typed in, so the start of a name comes before a slip in another one.
  if ((!('how' in read) || read.how === 'typo') && typed.length >= MIN_PREFIX_LENGTH) {
    const started = groups.flatMap((group, i) => (group.acceptedAnswers.some((name) => ` ${normalizeAnswer(name)}`.includes(` ${typed}`)) ? [i] : []));
    if (started.length === 1) return open(started);
    if (started.length === 0 && !('how' in read)) {
      const own = namedInPlace(list, input, names);
      if (own.length > 0) return open(own);
    }
  }
  if (read.kind === 'one') return open([read.index]);
  if (read.kind !== 'several') return null;
  const only = open(read.indexes);
  if (only !== null) return only;
  // Two answers fit: the one shown by that name, and a tie is nobody. The player may be typing on, so a slip is forgiven
  // only in a text that begins no name.
  const typing = groups.some((group) => group.acceptedAnswers.some((name) => ` ${normalizeAnswer(name)}`.includes(` ${typed}`)));
  const slips = read.how === 'typo' && !typing ? NAME_RULES.slips(compact(typed).length) : 0;
  const left = read.indexes.filter((i) => !found.includes(groups[i].id));
  const far = left.map((i) => fromShown(typed, groups[i], slips));
  const least = Math.min(...far);
  return least < Infinity && far.indexOf(least) === far.lastIndexOf(least) ? groups[left[far.indexOf(least)]].id : null;
}
