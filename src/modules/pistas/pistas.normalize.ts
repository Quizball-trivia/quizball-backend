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

type PlayerAnswer = { display: Iterable<string>; accepted: Iterable<string> };

const readable = (values: Iterable<string>): string[] => [...values].map(normalizeAnswer).filter((name) => name.length > 2);

/**
 * Whether two answer sets describe the same player: a display name of one is a display name or an accepted
 * answer of the other. A nickname shown on one side and accepted on the other overlaps; two players who only
 * share an accepted surname do not.
 */
export function samePlayer(a: PlayerAnswer, b: PlayerAnswer): boolean {
  return playersKnown([b]).has(a);
}

/**
 * Many players to hold others against with `samePlayer`: each one's names are read once, however many are asked about.
 * Read anew for every question, some 1,300 of them held a game server up for a second.
 */
export function playersKnown(players: Iterable<PlayerAnswer> = []): { has(player: PlayerAnswer): boolean; add(player: PlayerAnswer): void } {
  const shown = new Set<string>();
  const all = new Set<string>();
  const known = {
    has(player: PlayerAnswer): boolean {
      const display = readable(player.display);
      return display.some((name) => all.has(name)) || readable(player.accepted).some((name) => shown.has(name));
    },
    add(player: PlayerAnswer): void {
      for (const name of readable(player.display)) { shown.add(name); all.add(name); }
      for (const name of readable(player.accepted)) all.add(name);
    },
  };
  for (const player of players) known.add(player);
  return known;
}
