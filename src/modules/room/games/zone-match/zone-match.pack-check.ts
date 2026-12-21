import { languageGaps } from '../../room.languages.js';
import { ZONE_DRAFT_MIN, ZONE_DRAFT_POOL, type ZoneMatchContent } from './zone-match.engine.js';
import { ZONE_STATS_PER_CATEGORY } from './zone-match.room.js';

const RANDOM_CATEGORIES = 12;
const MCQS_PER_CATEGORY = 10;

/**
 * What is wrong with one dealt pack, as short reasons (no question text): the release smoke test runs it over many
 * deals before Kick Off reopens. A drafted pack offers ZONE_DRAFT_MIN..ZONE_DRAFT_POOL categories, a random one exactly
 * 12; either way every category brings exactly 10 four-option questions and ZONE_STATS_PER_CATEGORY number questions
 * of its own, no question twice, every text (category names and units too) in every language.
 */
export function packFaults(pack: ZoneMatchContent, mode: 'draft' | 'random'): string[] {
  const faults: string[] = [];
  const fault = (why: string) => faults.push(why);
  const ids = pack.categories.map((c) => c.id);
  const categories = new Set(ids);
  if (categories.size !== ids.length) fault('a category twice');
  if (mode === 'draft') {
    if (!pack.draft) fault('no draft offered');
    else {
      const pool = pack.draft.pool;
      if (pool.length < ZONE_DRAFT_MIN || pool.length > ZONE_DRAFT_POOL) fault('draft offers the wrong number of categories');
      if (pool.length !== ids.length || pool.some((id) => !categories.has(id))) fault('draft categories differ from the pack');
    }
  } else {
    if (pack.draft) fault('draft where none was asked');
    if (ids.length !== RANDOM_CATEGORIES) fault('not 12 categories');
  }
  for (const id of categories) {
    if (pack.mcqs.filter((q) => q.categoryId === id).length !== MCQS_PER_CATEGORY) fault('a category without exactly 10 questions');
    if (pack.numerics.filter((q) => q.categoryId === id).length !== ZONE_STATS_PER_CATEGORY) fault(`a category without exactly ${ZONE_STATS_PER_CATEGORY} number questions`);
  }
  if (pack.mcqs.some((q) => !categories.has(q.categoryId))) fault('a question of a category not in the pack');
  for (const q of pack.numerics) {
    if (!q.categoryId) fault('a number question without a category');
    else if (!categories.has(q.categoryId)) fault('a number question of a category not in the pack');
  }
  const itemIds = [...pack.mcqs.map((q) => q.id), ...pack.numerics.map((q) => q.id)];
  if (new Set(itemIds).size !== itemIds.length) fault('a question twice');
  if (pack.fallback.some((id) => !pack.mcqs.some((q) => q.id === id))) fault('a fallback question not in the pack');
  for (const c of pack.categories) if (languageGaps({ sentences: [c.name] }).length) fault('a category name missing a language');
  for (const q of pack.mcqs) if (languageGaps({ sentences: [q.prompt], options: q.options }).length) fault('a question missing a language');
  for (const q of pack.numerics) if (languageGaps({ sentences: [q.prompt], optional: [q.unit] }).length) fault('a number question or unit missing a language');
  return [...new Set(faults)];
}
