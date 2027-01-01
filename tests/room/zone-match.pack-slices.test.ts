import { describe, expect, it } from 'vitest';
import { parsePackInSlices, withOptionOrder, zoneMatchPackSchema } from '../../src/modules/room/games/zone-match/zone-match.engine.js';

const text = (en: string) => ({ en, ka: `${en} ka`, es: `${en} es` });
// Invented content.
const pack = () => {
  const categories = Array.from({ length: 12 }, (_, i) => ({ id: `cat-${i}`, name: text(`Topic ${i}`), imageUrl: null, icon: null }));
  const question = (i: number) => ({ id: `q-${i}`, categoryId: `cat-${i % 12}`, prompt: text(`Question ${i}`), options: ['a', 'b', 'c', 'd'].map(text), correctIndex: i % 4 });
  return {
    seed: 5, categories, mcqs: Array.from({ length: 140 }, (_, i) => (i % 2 ? withOptionOrder(question(i), [2, 0, 3, 1]) : question(i))) as Array<Record<string, unknown>>,
    fallback: Array.from({ length: 24 }, (_, i) => `q-${i}`),
    numerics: Array.from({ length: 56 }, (_, i) => ({ id: `n-${i}`, prompt: text(`Number ${i}`), unit: text('goals'), value: i, step: 1, precision: 0, categoryId: `cat-${i % 12}` })) as Array<Record<string, unknown>>,
    draft: { pool: categories.map((c) => c.id), stats: [{ 'cat-0': [4, 2] }, {}] },
    rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
  } as Record<string, any>;
};
const atOnce = (raw: unknown) => { const parsed = zoneMatchPackSchema.safeParse(raw); return parsed.success ? parsed.data : null; };

describe('Kick Off: a pack checked in slices', () => {
  it('is the same as checked at once', async () => {
    expect(await parsePackInSlices(pack())).toEqual(atOnce(pack()));
    expect(await parsePackInSlices(pack())).not.toBeNull();
    const old = pack(); delete old.draft; delete old.numerics[3].categoryId;
    expect(await parsePackInSlices(old)).toEqual(atOnce(old));
  });

  const broken: Array<[string, (p: Record<string, any>) => unknown]> = [
    ['nothing', () => null], ['a word', () => 'pack'], ['a list', () => []],
    ['no questions', (p) => { delete p.mcqs; return p; }], ['no numbers', (p) => { p.numerics = {}; return p; }],
    ['a question short of an option', (p) => { p.mcqs[70].options.pop(); return p; }],
    ['a question with an unknown field', (p) => { p.mcqs[139] = { ...p.mcqs[139], extra: 1 }; return p; }],
    ['a number without a step', (p) => { delete p.numerics[55].step; return p; }],
    ['too few questions', (p) => { p.mcqs = p.mcqs.slice(0, 19); return p; }], ['too few numbers', (p) => { p.numerics = p.numerics.slice(0, 4); return p; }],
    ['a drafted category missing', (p) => { p.draft.pool[0] = 'cat-99'; return p; }],
    ['an unknown field', (p) => { p.extra = 1; return p; }], ['no rules', (p) => { delete p.rules; return p; }], ['an empty question', (p) => { p.mcqs[0] = null; return p; }],
  ];
  it.each(broken)('refuses %s, as at once', async (_name, spoil) => {
    expect(atOnce(spoil(pack()))).toBeNull();
    expect(await parsePackInSlices(spoil(pack()))).toBeNull();
  });
});
