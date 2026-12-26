import { scriptOf, type FootballerNames } from '../footballers/footballers.names.js';
import { NAME_RULES, nameList, readName } from './name-reader.js';
import { compact, countryKeys, normalizeAnswer } from './name-text.js';

/** The accepted names are one footballer's: his whole name is among them and he is known, or two of them are his. */
function isFootballer(accepted: readonly string[], names: FootballerNames): boolean {
  if (!names.player) return false;
  const held = new Map<string, Set<string>>();
  for (const form of accepted) {
    const key = normalizeAnswer(form);
    for (const pid of names.holders(form)) {
      const man = names.player(pid);
      if (!man) continue;
      const whole = key === normalizeAnswer(man.name);
      if (!key.includes(' ')) {
        if (whole && man.fame >= NAME_RULES.wellKnown && !countryKeys().has(compact(key))) return true;
        continue;
      }
      if (whole && man.fame >= NAME_RULES.heardOf) return true;
      const his = held.get(pid) ?? new Set();
      held.set(pid, his.add(key));
      if (his.size > 1) return true;
    }
  }
  return false;
}

/**
 * The one well-known footballer the accepted names spell in full where the release has him shorter, or the other way round
 * ("Tomaso Varnik" of a Tom Varnik): the same surname, and first names that begin alike. Null when two men fit, and when a
 * whole Latin name is somebody's as it stands. The forms in other alphabets may be his while the Latin one is nobody's.
 */
function shortenedName(accepted: readonly string[], names: FootballerNames): string | null {
  if (!names.player) return null;
  if (accepted.some((form) => scriptOf(form) === 'latin' && normalizeAnswer(form).includes(' ') && names.holders(form).length > 0)) return null;
  const men = new Set<string>();
  for (const form of accepted) {
    const words = normalizeAnswer(form).split(' ');
    if (words.length !== 2 || words[0].length < 3 || scriptOf(form) !== 'latin') continue;
    for (const pid of names.surnamed?.(form) ?? []) {
      const own = normalizeAnswer(names.player!(pid)?.name ?? '').split(' ');
      const alike = own.length === 2 && own[1] === words[1] && own[0].length >= 3 && (own[0].startsWith(words[0]) || words[0].startsWith(own[0]));
      if (alike && (names.player!(pid)?.fame ?? 0) >= NAME_RULES.wellKnown) men.add(pid);
    }
  }
  return men.size === 1 ? [...men][0] : null;
}

/**
 * Whether a text names the footballer a question's accepted names are of, read by the reader every game shares
 * (name-reader.ts): by its sound, by the spelling list, with a slip, and never when it is another known man's name. False
 * for an answer that is no footballer, and while the footballers' names are not loaded: the game's own rules decide there.
 */
export function namesFootballer(typed: string, accepted: readonly string[], names: FootballerNames | null): boolean {
  if (!names || accepted.length === 0) return false;
  const pid = shortenedName(accepted, names);
  if (pid === null && !isFootballer(accepted, names)) return false;
  return readName(nameList([{ names: [], aliases: accepted, ...(pid === null ? {} : { pid }) }], { people: true }), typed, names).kind === 'one';
}
