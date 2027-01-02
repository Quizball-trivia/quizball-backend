import { currentFootballerNames, type FootballerNames } from '../../footballers/footballers.names.js';
import { namedInPlace, nameList, nearestListed, readName, type NameList } from '../../name-reader/name-reader.js';
import { normalizeAnswer } from '../../name-reader/name-text.js';
import type { CountdownGroup } from './answer-matching.js';

/** A name is credited before it is finished from here on, when only one answer has a word that starts like that. */
const MIN_PREFIX_LENGTH = 3;

/** "Man Utd" is Manchester United. */
const spelledOut = (text: string): string => text.replace(/\butd\b/giu, 'united').replace(/\bman(?= \p{L})/giu, 'manchester');

const lists = new WeakMap<readonly CountdownGroup[], NameList>();

/**
 * Countdown: the one answer a guess names, read by the shared reader (name-reader.ts); null when it names none or one
 * already found. A guess that fits several credits the one still open, when only one is. `groups` is kept with the
 * content, so its index is too. A text listed for one of them only where he is an answer counts too, but not while it is
 * the start of any answer's name: the player may be typing on. `done`: he is not, so a badly misspelt name is the answer it
 * is clearly nearest to.
 */
export function readCountdown(input: string, groups: readonly CountdownGroup[], found: readonly string[], names: FootballerNames | null = currentFootballerNames(), done = false): string | null {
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
  if (read.kind === 'several') return open(read.indexes);
  const near = done && !(read.kind === 'unknown' && read.otherTeam) ? nearestListed(list, input, names) : null;
  return near === null ? null : open([near]);
}
