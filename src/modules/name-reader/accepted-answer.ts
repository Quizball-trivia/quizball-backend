import type { FootballerNames } from '../footballers/footballers.names.js';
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
 * Whether a text names the footballer a question's accepted names are of, read by the reader every game shares
 * (name-reader.ts): by its sound, by the spelling list, with a slip, and never when it is another known man's name. False
 * for an answer that is no footballer, and while the footballers' names are not loaded: the game's own rules decide there.
 * `only`: he is the one right answer of the question, so a text listed as his only there is his too; false for one of
 * several, and for a text the question itself has said.
 */
export function namesFootballer(typed: string, accepted: readonly string[], names: FootballerNames | null, { only = true }: { only?: boolean } = {}): boolean {
  if (!names || accepted.length === 0 || !isFootballer(accepted, names)) return false;
  return readName(nameList([{ names: [], aliases: accepted }], { people: true }), typed, names, { whole: only }).kind === 'one';
}
