import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANIFEST, manifestFromCopies } from '../../scripts/treble-engine-parity.js';

/**
 * Football Treble's rules copies must stay byte-identical with the web's (header and import suffixes apart): the server
 * runs the game the screens draw. A failure means a rules file changed without
 * `npx tsx scripts/treble-engine-parity.ts --web <web-repo> --sync --write`.
 */
describe('football treble engine parity', () => {
  it('normalized copies match the committed manifest', () => {
    const root = resolve(import.meta.dirname, '../..');
    const committed = JSON.parse(readFileSync(resolve(root, MANIFEST), 'utf8')) as Record<string, string>;
    expect(manifestFromCopies(root)).toEqual(committed);
  });
});
