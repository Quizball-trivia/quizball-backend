import { normalizeAnswer } from '../name-reader/name-text.js';
import { nameList, readName, type NameList } from '../name-reader/name-reader.js';
import { currentFootballerNames, type FootballerNames } from '../footballers/footballers.names.js';

export { normalizeAnswer };

/** "Ⅲ" is "iii", "７" is 7. */
const compatible = (value: string): string => value.normalize('NFKC');

/** True when `needle` (normalised) occurs in `haystack` (normalised) as whole words. */
export function containsWords(haystack: string, needle: string): boolean {
  return needle.length > 0 && ` ${haystack} `.includes(` ${needle} `);
}

const lists = new WeakMap<object, NameList>();

/**
 * Whether a guess names the hidden footballer (one of whose accepted forms it must be), read by the shared reader
 * (name-reader.ts). He is the only right answer, so nobody else can be meant by a text that is his only there. `accepted` is kept with the content, so its index is too.
 */
export function isAcceptedGuess(accepted: ReadonlySet<string> | readonly string[], typed: string, names: FootballerNames | null = currentFootballerNames()): boolean {
  let list = lists.get(accepted);
  if (!list) lists.set(accepted, (list = nameList([{ names: [], aliases: [...accepted].map(compatible) }], { people: true })));
  return readName(list, compatible(typed), names, { whole: true }).kind === 'one';
}

/**
 * Whether two answer sets describe the same player: a display name of one is a display name or an accepted
 * answer of the other. A nickname shown on one side and accepted on the other overlaps; two players who only
 * share an accepted surname do not.
 */
export function samePlayer(a: { display: Iterable<string>; accepted: Iterable<string> }, b: { display: Iterable<string>; accepted: Iterable<string> }): boolean {
  const norm = (values: Iterable<string>) => new Set([...values].map(normalizeAnswer).filter((v) => v.length > 2));
  const [aDisplay, aAll, bDisplay, bAll] = [norm(a.display), norm([...a.display, ...a.accepted]), norm(b.display), norm([...b.display, ...b.accepted])];
  for (const name of aDisplay) if (bAll.has(name)) return true;
  for (const name of bDisplay) if (aAll.has(name)) return true;
  return false;
}
