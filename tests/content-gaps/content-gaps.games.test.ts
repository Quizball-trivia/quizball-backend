import { describe, expect, it } from 'vitest';
import { dartsGap } from '../../src/modules/darts501/darts501.gaps.js';
import { tenableGap } from '../../src/modules/tenable/tenable.gaps.js';
import { readDart } from '../../src/modules/darts501/darts501.rules.js';
import { category, directory, boardFor } from '../darts501/fixture.js';

// Invented content only (tests/darts501/fixture.ts).
describe('Darts 501 → content gaps', () => {
  const cat = category('cat-x');
  const judged = (text: string, c = cat) => {
    const read = readDart(boardFor(c), new Set(), 501, text, null);
    return dartsGap(read.verdict, text, read.eid, c, directory);
  };
  // Without Yan Zorr in it: "Zorr" has no holder in the category, so it stays ambiguous.
  const noZorr = { ...cat, entries: cat.entries.filter((e) => e.eid !== 'p12') };

  it('logs unknown, ambiguous (with candidates), uncovered and miss; an accepted one as such, never a repeat', () => {
    expect(judged('Nobody Atall')).toMatchObject({ game: 'darts501', boardKey: 'cat-x', verdict: 'unknown', resolvedId: null });
    expect(judged('Zorr')).toMatchObject({ verdict: 'accepted' });
    expect(judged('Zorr', noZorr)).toMatchObject({ verdict: 'ambiguous', candidateIds: expect.arrayContaining(['p12', 'p13']) });
    expect(judged('Wim Xell')).toMatchObject({ verdict: 'uncovered', resolvedId: 'p11' });
    expect(judged('Udo Varn')).toMatchObject({ verdict: 'miss', resolvedId: 'p10' });
    expect(judged('Emil Fosk')).toMatchObject({ verdict: 'accepted' });
    expect(dartsGap('repeat', 'Emil Fosk', 'p2', cat, directory)).toBeNull();
  });

  it('the context names release, coverage, matcher and content revision; a corrected category is a new context', () => {
    const a = judged('Udo Varn')!;
    const fixed = { ...cat, entries: [...cat.entries, { eid: 'p10', value: 7 }] };
    const b = dartsGap('miss', 'Udo Varn', 'p10', fixed, directory)!;
    expect(a.context.startsWith('rel|cov|m')).toBe(true);
    expect(b.context).not.toBe(a.context);
  });

  it('a footballer list read with Arabic names is another context than the one before it had them', () => {
    const arabic = { ...directory, arabic: directory };
    expect(dartsGap('unknown', 'x', null, cat, arabic)!.context).not.toBe(dartsGap('unknown', 'x', null, cat, directory)!.context);
    const list = (kind: 'player' | 'club') => ({ id: 'l', kind, release: 'rel', matcher: 1, slots: [] }) as unknown as Parameters<typeof tenableGap>[3];
    expect(tenableGap('unknown', 'x', null, list('player'), arabic)!.context).not.toBe(tenableGap('unknown', 'x', null, list('player'), directory)!.context);
    expect(tenableGap('unknown', 'x', null, list('club'), arabic)!.context).toBe(tenableGap('unknown', 'x', null, list('club'), directory)!.context);
  });

  it('candidates() is diagnostics only: identify still says ambiguous', () => {
    expect(directory.identify('Zorr')).toEqual({ kind: 'ambiguous' });
    expect(directory.candidates?.('Zorr')).toEqual(['p12', 'p13']);
    expect(directory.candidates?.('Emil Fosk')).toEqual(['p2']);
  });
});

describe('a shared name charged as a miss keeps every holder for the Content Fixer', () => {
  it('records the namesakes as candidates on a darts miss and a tenable wrong', async () => {
    const { buildDirectory } = await import('../../src/modules/tenable/tenable.identify.js');
    const { dartsGap } = await import('../../src/modules/darts501/darts501.gaps.js');
    const shared = buildDirectory('player', 'rel', [
      { eid: 'a', name: 'Teo Vask', known: 'Vask', fame: 50, aliases: [], qualifier: null },
      { eid: 'b', name: 'Rui Vask', known: 'Vask', fame: 50, aliases: [], qualifier: null },
    ]);
    const cat = { id: 'c', release: 'rel', coverage: 'cov', matcher: 1, entries: [] } as unknown as Parameters<typeof dartsGap>[3];
    expect(dartsGap('miss', 'Vask', 'a', cat, shared)?.candidateIds?.slice().sort()).toEqual(['a', 'b']);
    expect(dartsGap('miss', 'Teo Vask', 'a', cat, shared)?.candidateIds).toBeNull();
    const list = { id: 'l', kind: 'player', release: 'rel', matcher: 1, slots: [] } as unknown as Parameters<typeof tenableGap>[3];
    expect(tenableGap('wrong', 'Vask', 'a', list, shared)?.candidateIds?.slice().sort()).toEqual(['a', 'b']);
  });
});
