import { withinEdits } from '../footballers/footballers.text.js';
import { normalizeAnswer, typoToleranceFor } from '../pistas/pistas.normalize.js';

/**
 * How a typed Sky Shot answer is read against a question's stored answers. An answer can be anything (a footballer, a
 * club, a brand, a kind of shot) and is typed in any of the nine languages, so every stored answer carries its names
 * in those languages and any other spelling worth knowing. The stored list answers first and at once; what it does
 * not know goes to the judge (sky-shot.judge.ts).
 */
export interface MatchAnswer { name: Record<string, string | undefined>; alt?: readonly string[]; tier: number }

/** Spaces and punctuation never decide a match: "Real-Madrid", "realmadrid" and "real madrid" are one answer. */
export const answerKey = (text: string): string => normalizeAnswer(text).replace(/ /g, '');

export interface Matcher {
  /** The index of the stored answer typed, or null. */
  find(typed: string): number | null;
}

/** A typo is only forgiven against a spelling of five letters or more: a short one sits one edit from unrelated words. */
const TYPO_MIN_KEY = 5;

/**
 * `people`: the answers are persons, so a surname alone names them ("Zidane"). When several answers share what was
 * typed (two footballers of one surname, both of whom fit), the answer is right either way: the best known one (the
 * lowest tier, then the first stored) is the one credited.
 */
export function buildMatcher(answers: readonly MatchAnswer[], people: boolean): Matcher {
  const exact = new Map<string, number>();
  const better = (a: number, b: number): number => (answers[a].tier < answers[b].tier || (answers[a].tier === answers[b].tier && a < b) ? a : b);
  const add = (key: string, index: number, into: Map<string, number>) => {
    if (!key) return;
    const held = into.get(key);
    into.set(key, held === undefined ? index : better(held, index));
  };
  const surnames = new Map<string, number>();
  answers.forEach((answer, index) => {
    const spellings = [...Object.values(answer.name), ...(answer.alt ?? [])].filter((text): text is string => typeof text === 'string');
    for (const spelling of spellings) {
      add(answerKey(spelling), index, exact);
      if (!people) continue;
      const words = normalizeAnswer(spelling).split(' ').filter(Boolean);
      if (words.length > 1) add(words[words.length - 1], index, surnames);
    }
  });
  // A full spelling always wins over a surname: "Ronaldo" typed in full is that answer, not another one's surname.
  for (const [key, index] of surnames) if (!exact.has(key) && key.length >= 4) exact.set(key, index);
  const keys = [...exact.keys()].filter((key) => key.length >= TYPO_MIN_KEY);

  return {
    find(typed: string): number | null {
      const key = answerKey(typed);
      if (!key) return null;
      const hit = exact.get(key);
      if (hit !== undefined) return hit;
      const budget = typoToleranceFor(key.length);
      if (budget === 0) return null;
      let found: number | null = null;
      for (const candidate of keys) {
        if (Math.abs(candidate.length - key.length) > budget || !withinEdits(candidate, key, budget)) continue;
        const index = exact.get(candidate)!;
        // A typo that could be two different answers is nobody's: the judge (or the player) settles it.
        if (found !== null && found !== index) return null;
        found = index;
      }
      return found;
    },
  };
}
