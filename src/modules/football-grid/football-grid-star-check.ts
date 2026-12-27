import { normalizeFootballGridAnswer } from './football-grid.answer-resolver.js';

export interface GridStarClue { key: string; label: string; checkedBy?: string | null }
export interface GridKnownMan { id: string; name: string; facts: number }

const STAR = /^teammate:(.+)$/;

/**
 * "Club teammate of X" stands for one man, and players think of the best known X. When a man of the same name is held with
 * as many facts as the star or more, the clue may be tied to the wrong one: a person looks at it and signs it with
 * `starCheckedBy` in its metadata, or gives it the right man.
 */
export function gridStarsToCheck(clues: readonly GridStarClue[], men: readonly GridKnownMan[]): string[] {
  const byId = new Map(men.map((man) => [man.id, man]));
  const byName = new Map<string, GridKnownMan[]>();
  for (const man of men) {
    const name = normalizeFootballGridAnswer(man.name);
    if (name) byName.set(name, [...(byName.get(name) ?? []), man]);
  }
  return clues.flatMap((clue) => {
    const id = STAR.exec(clue.key)?.[1];
    if (!id || clue.checkedBy?.trim()) return [];
    const star = byId.get(id);
    if (!star) return [`${clue.key}: we hold no footballer with this id; a person must check "${clue.label}"`];
    const rival = (byName.get(normalizeFootballGridAnswer(star.name)) ?? [])
      .filter((man) => man.id !== id && man.facts >= star.facts)
      .sort((a, b) => b.facts - a.facts)[0];
    return rival ? [`${clue.key}: "${star.name}" is also the name of ${rival.id}, who is at least as well known (${rival.facts} facts against ${star.facts}); a person must check which one is meant`] : [];
  });
}
