import type { Directory } from './tenable.identify.js';

import { exactSpelling, type Spelling } from '../footballers/footballers.career.js';

// Exact fallback only. Do not expand typo, surname or suggestion indexes.
export function withCareerNames(base: Directory, names: readonly Spelling[]): Directory {
  if (base.kind !== 'player' || !names.length) return base;
  const lookup = exactSpelling(names, id => base.entity(id)?.name);
  return { ...base, identify(text) {
    const existing = base.identify(text);
    if (existing.kind !== 'unknown') return existing;
    const eid = lookup(text);
    return eid ? { kind: 'entity', eid } : existing;
  } };
}
