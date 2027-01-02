import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The release runner refuses the whole release when two files have one number, and two branches can each bring one.
describe('migration files', () => {
  it('each has a number of its own', () => {
    const files = readdirSync(new URL('../../supabase/migrations/', import.meta.url)).filter((f) => f.endsWith('.sql'));
    const byVersion = new Map<string, string[]>();
    for (const file of files) {
      const version = /^(\d+)_/.exec(file)?.[1] ?? `no number: ${file}`;
      byVersion.set(version, [...(byVersion.get(version) ?? []), file]);
    }
    expect([...byVersion].filter(([version, names]) => version.startsWith('no number') || names.length > 1).map(([, names]) => names)).toEqual([]);
  });
});
