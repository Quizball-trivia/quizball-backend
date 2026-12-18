import { foldArabic } from '../src/lib/arabic-fold.js';
/** Distinct English choices must remain distinguishable in the localized game. */
export function choiceCollisions(locale: 'it' | 'id' | 'ar', payload: unknown, cache: ReadonlyMap<string, string>): string[][] {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as Record<string, unknown>;
  const groups: unknown[][] = [];
  for (const [list, key] of [['options', 'text'], ['items', 'label'], ['answer_groups', 'display']]) {
    const rows = p[list];
    if (Array.isArray(rows)) groups.push(rows.map((row) => row?.[key] ?? row));
  }
  if (Array.isArray(p.matchups)) {
    for (const row of p.matchups) groups.push([row?.left_name, row?.right_name]);
  }
  const fold = (s: string) => (locale === 'ar' ? foldArabic(s) : s).trim().normalize('NFC').replace(/\s+/g, ' ').toLocaleLowerCase(locale);
  const collisions: string[][] = [];
  for (const group of groups) {
    const seen = new Map<string, Map<string, string>>();
    for (const choice of group) {
      const node = choice as { en?: string; it?: string; id?: string; ar?: string } | null;
      if (typeof node?.en !== 'string') continue;
      const localized = node[locale];
      const text = typeof localized === 'string' && localized.trim() ? localized : cache.get(node.en);
      if (!text) continue;
      const choices = seen.get(fold(text)) ?? new Map<string, string>();
      choices.set(fold(node.en), node.en);
      seen.set(fold(text), choices);
    }
    for (const choices of seen.values()) if (choices.size > 1) collisions.push([...choices.values()]);
  }
  return collisions;
}
