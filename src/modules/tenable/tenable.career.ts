import type { Directory } from './tenable.identify.js';

type Spelling = { eid: string; canonical: string; alias: string; expiry: number };

// Exact fallback only. Do not expand typo, surname or suggestion indexes.
export function withCareerNames(base: Directory, names: readonly Spelling[]): Directory {
  if (base.kind !== 'player' || !names.length) return base;
  const byName = new Map<string, Spelling | null>();
  for (const name of names) {
    if (!name.alias.includes(' ') || base.entity(name.eid)?.name !== name.canonical) continue;
    byName.set(name.alias, byName.has(name.alias) ? null : name);
  }
  return { ...base, identify(text) {
    const existing = base.identify(text);
    if (existing.kind !== 'unknown') return existing;
    const exact = byName.get(text.trim().normalize('NFC').toLowerCase());
    return exact && exact.expiry > Date.now() ? { kind: 'entity', eid: exact.eid } : existing;
  } };
}
