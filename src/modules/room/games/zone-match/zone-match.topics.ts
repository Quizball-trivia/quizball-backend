/**
 * Kick Off shows the World Cup as one category (owner 2026-12-22): 37 of the pool's 73 categories were a World Cup, a
 * nation's or a star's story in it, so the ban screen was half World Cup. Only the deal joins them; the pool, HQ and the
 * other games keep them apart.
 */
const WORLD_CUP = 'world-cup';
/** Tournaments whose slug does not say so. */
const NAMED_OTHERWISE = new Set(['wcgroupstage', 'argentina-1978', 'mexico-1970', 'west-germany-1974']);

export const isWorldCupSlug = (slug: string): boolean =>
  NAMED_OTHERWISE.has(slug) || (/(^|-)world-cup(-|$)/.test(slug) && !/(^|-)club-world-cup(-|$)/.test(slug));

export interface MergedTopic {
  /** The category the players see. */
  into: string;
  /** Every category whose questions it holds, itself included. */
  ids: string[];
}

/** The World Cup's categories among these, or null when there is nothing to join (or no category to join them into). */
export function worldCupTopic(categories: ReadonlyArray<{ id: string; slug: string | null }>): MergedTopic | null {
  const cups = categories.filter((c) => c.slug !== null && isWorldCupSlug(c.slug));
  const into = cups.find((c) => c.slug === WORLD_CUP);
  return into && cups.length > 1 ? { into: into.id, ids: cups.map((c) => c.id) } : null;
}
