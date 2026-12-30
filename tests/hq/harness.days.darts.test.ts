import { describe, expect, it } from 'vitest';
import '../setup.js';

// Invented boards: no real footballer, club or number.
const { corrected, givesAway } = await import('../../src/modules/harness/harness.days.darts.js');
const { factDaysSchema, faultWords } = await import('../../src/modules/harness/harness.fact-days.js');
const { d501CategorySchema } = await import('../../src/modules/darts501/darts501.content.js');
const { keysOf } = await import('../../src/modules/darts501/darts501.seed.js');
const { text } = await import('./daily-makers.fixtures.js');

const board = (over: object = {}) => d501CategorySchema.parse({
  id: 'invented-1', kind: 'player', release: 'invented', matcher: 1, coverage: 'invented', tier: 'easy', topicKey: 'ZZ1:900001:apps', title: text('Invented games'), note: null, unit: 'apps', asOf: '2026-12',
  entries: Array.from({ length: 60 }, (_, i) => ({ eid: `p${i}`, value: 180 - 2 * i })), ...over,
});
const two = ['moss', 'fern'];
const fault = (over: object) => ({ kind: 'figure', eid: 'p3', name: 'Ollo Brindle', has: 174, is: 170, by: two, why: '', ...over }) as never;
const at = (r: ReturnType<typeof corrected>, eid: string) => ('board' in r ? r.board.entries.find((e) => e.eid === eid)?.value : r.why);

describe('a Darts 501 board put right', () => {
  it('changes the numbers that were proved wrong and nothing else', () => {
    const old = board();
    const right = corrected(old, [fault({}), fault({ kind: 'missing', eid: 'new', is: 171, has: undefined }), fault({ kind: 'gone', eid: 'p59', has: 62, is: undefined }), fault({ kind: 'mixed', eid: 'p1', has: 178, is: 12 })]);
    expect([at(right, 'p3'), at(right, 'new'), at(right, 'p59'), at(right, 'p1')]).toEqual([170, 171, undefined, 12]);
    if (!('board' in right)) throw new Error('not corrected');
    const kept = (b: typeof old) => b.entries.filter((e) => !['p3', 'new', 'p59', 'p1'].includes(e.eid));
    expect(kept(right.board)).toEqual(kept(old));
    // It stood from the highest number down, and does so again.
    expect(right.board.entries.map((e) => e.value)).toEqual([...right.board.entries.map((e) => e.value)].sort((a, b) => b - a));
    expect({ ...right.board, entries: [] }).toEqual({ ...old, entries: [] });
  });

  it('leaves it to a person when the proof, the number or the board is not good enough', () => {
    const why = (...faults: never[]) => at(corrected(board(), faults), '');
    expect(why()).toContain('names no wrong number');
    expect(why(fault({ by: ['moss'] }))).toContain('Only one source');
    // Two names of one family in other letters are one.
    expect(why(fault({ by: ['Moss', 'moss'] }))).toContain('Only one source');
    expect(why(fault({ has: 173 }))).toContain('does not have the number');
    expect(why(fault({ kind: 'missing', eid: 'p3', has: undefined }))).toContain('does not have the number');
    expect(why(fault({ kind: 'mixed', is: null }))).toContain('two men');
    expect(why(fault({ is: 12.5 }))).toContain('no number a dart can have');
    expect(why(...(Array.from({ length: 11 }, (_, i) => fault({ eid: `p${i}`, has: 180 - 2 * i, is: 5 })) as never[]))).toContain('more than a correction');
    expect('board' in corrected(board(), Array.from({ length: 10 }, (_, i) => fault({ kind: 'gone', eid: `p${i}`, has: 180 - 2 * i, is: undefined })))).toBe(true);
    const few = board({ entries: Array.from({ length: 41 }, (_, i) => ({ eid: `p${i}`, value: i < 3 ? 167 : 1 })) });
    expect(at(corrected(few, [fault({ eid: 'p0', has: 167, is: 1 })]), '')).toContain('nobody could finish');
  });

  it('is refused when the right numbers give another board away, and only then', () => {
    const [old, day] = [board(), '2027-03-10'];
    const next = board({ entries: old.entries.map((e, i) => (i < 6 ? { ...e, value: e.value - 1 } : e)) });
    const row = (entries: string[], over: object = {}) => ({ side: 'room' as const, category_id: 'room-1', topic_key: 'ZZ1:900002:apps', entry_keys: entries, day: null, ...over });
    const shares = (b: typeof old) => [...keysOf(b).slice(0, 6), ...Array.from({ length: 50 }, (_, i) => `other${i}=5`)];
    expect(givesAway(day, old, next, [row(shares(next))])).toContain('shows 6 of the same');
    // The old board shared as much: the correction makes nothing worse. Its own day, and a board of another kind, do not count.
    expect(givesAway(day, old, next, [row(shares(old))])).toBeNull();
    expect(givesAway(day, old, next, [row(shares(next), { side: 'daily', day }), row(shares(next), { topic_key: 'ZZ1:900002:market_value_eur_m' })])).toBeNull();
    // Another board that two others together would now finish.
    const victim = row(['p0=179', 'q1=161', 'q2=161', ...Array.from({ length: 60 }, (_, i) => `v${i}=1`)], { side: 'daily', day: '2027-01-01', category_id: 'victim' });
    const helper = row(['q1=161', 'q2=161', ...Array.from({ length: 60 }, (_, i) => `h${i}=2`)], { category_id: 'helper' });
    expect(givesAway(day, old, board({ entries: [{ eid: 'p0', value: 179 }, ...old.entries.slice(1)] }), [victim, helper])).toBe('victim could be finished with what the two boards share');
  });
});

describe('the word of the football database’s machine', () => {
  const word = (over: object = {}) => ({ game: 'darts501', readAt: '2027-03-01T19:45:00Z', days: [{ day: '2027-03-10', version: '7', checked: 50, unsure: 4, wrong: [{ kind: 'figure', eid: 'p3', name: 'Ollo Brindle', has: 174, is: 170, by: two }], ...over }] });
  it('has one form, and says every mistake in words', () => {
    expect(factDaysSchema.safeParse(word()).success).toBe(true);
    const w = word().days[0]!.wrong[0]!;
    for (const bad of [{ version: 7 }, { version: 'x' }, { day: '1 March' }, { wrong: [{ ...w, by: [] }] }, { wrong: [{ ...w, by: ['moss', 'Moss'] }] }, { wrong: [{ ...w, is: 174 }] }, { wrong: [w, w] }, { wrong: [{ ...w, kind: 'odd' }] }, { wrong: [{ ...w, more: 1 }] }, { checked: -1 }])
      expect([bad, factDaysSchema.safeParse(word(bad)).success]).toEqual([bad, false]);
    expect(factDaysSchema.safeParse({ ...word(), game: 'conexiones' }).success).toBe(false);
    expect(factDaysSchema.safeParse({ ...word(), days: [...word().days, ...word().days] }).success).toBe(false);
    expect([fault({}), fault({ kind: 'missing', is: 312 }), fault({ kind: 'gone' }), fault({ kind: 'mixed', is: null })].map(faultWords)).toEqual([
      'Ollo Brindle: the board has 174, the football database has 170 (moss, fern)', 'Ollo Brindle is missing: the football database has 312 for this board (moss, fern)',
      'Ollo Brindle: the board has 174, and by the football database this footballer does not belong on it (moss, fern)', 'Ollo Brindle: 174 is the number of two men put together (moss, fern)',
    ]);
  });
});
