import { describe, expect, it } from 'vitest';
import { packFaults } from '../../src/modules/room/games/zone-match/zone-match.pack-check.js';
import type { ZoneMatchContent } from '../../src/modules/room/games/zone-match/zone-match.engine.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

// Invented content only (the repo is public). Each language gets words in its own letters.
const LETTERS: Record<string, string> = { ka: 'აბგდევზთიკლმნოპჟრსტუფქღყშ', ru: 'абвгдежзиклмнопрстуфхцчшю', el: 'αβγδεζηθικλμνξοπρστυφχψωά', ar: 'ابتثجحخدذرزسشصضطظعغفقكلمن' };
const inLetters = (l: string, t: string) => (LETTERS[l] ? t.toLowerCase().replace(/[a-z]/g, (c) => LETTERS[l]![(c.charCodeAt(0) - 97) % 25]!) : `${l} ${t}`);
const all = (t: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, inLetters(l, t)]));
const cat = (i: number) => ({ id: `cat${i}`, name: all(`Group ${i}`), imageUrl: null, icon: null });
const mcqs = (c: string, n = 10) => Array.from({ length: n }, (_, q) => ({
  id: `${c}-q${q}`, categoryId: c, prompt: all(`Invented question ${q}`), options: ['one', 'two', 'three', 'four'].map((o) => all(o)), correctIndex: 0,
}));
const stats = (c: string, n = 4) => Array.from({ length: n }, (_, q) => ({
  id: `${c}-n${q}`, categoryId: c, prompt: all(`Invented number ${q}`), unit: all('units'), value: q, precision: 0, step: 1,
}));

function pack(count: number, draft: boolean): ZoneMatchContent {
  const cats = Array.from({ length: count }, (_, i) => cat(i));
  const ms = cats.flatMap((c) => mcqs(c.id));
  return {
    seed: 1, categories: cats, mcqs: ms, numerics: cats.flatMap((c) => stats(c.id)), fallback: ms.slice(0, 24).map((q) => q.id),
    rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' },
    ...(draft ? { draft: { pool: cats.map((c) => c.id), stats: [{}, {}] as [Record<string, [number, number]>, Record<string, [number, number]>] } } : {}),
  };
}

describe('Kick Off release pack check', () => {
  it('passes a well-formed random and drafted pack', () => {
    expect(packFaults(pack(12, false), 'random')).toEqual([]);
    expect(packFaults(pack(14, true), 'draft')).toEqual([]);
  });

  it('catches all number questions in one category of a random deal', () => {
    const p = pack(12, false);
    p.numerics = stats('cat0', 5).concat(p.numerics.slice(5).map((s) => ({ ...s, categoryId: 'cat0' })));
    expect(packFaults(p, 'random')).toContain('a category without exactly 4 number questions');
  });

  it('catches a drafted category without questions and another with five number questions', () => {
    const p = pack(14, true);
    p.mcqs = p.mcqs.filter((q) => q.categoryId !== 'cat3');
    p.numerics = [...p.numerics, { ...stats('cat5', 1)[0], id: 'cat5-extra' }];
    const faults = packFaults(p, 'draft');
    expect(faults).toContain('a category without exactly 10 questions');
    expect(faults).toContain('a category without exactly 4 number questions');
  });

  it('catches a draft whose categories differ from the pack, and the wrong mode', () => {
    const p = pack(14, true);
    p.draft!.pool = [...p.draft!.pool.slice(0, 13), 'elsewhere'];
    expect(packFaults(p, 'draft')).toContain('draft categories differ from the pack');
    expect(packFaults(pack(12, false), 'draft')).toContain('no draft offered');
    expect(packFaults(pack(14, true), 'random')).toContain('draft where none was asked');
  });

  it('catches a question twice and a fallback outside the pack', () => {
    const p = pack(12, false);
    p.mcqs[1] = { ...p.mcqs[1], id: p.mcqs[0].id };
    p.fallback = [...p.fallback.slice(1), 'nowhere'];
    const faults = packFaults(p, 'random');
    expect(faults).toContain('a question twice');
    expect(faults).toContain('a fallback question not in the pack');
  });

  it('catches a category name, a unit and an option missing a language', () => {
    const p = pack(12, false);
    p.categories[2] = { ...p.categories[2], name: { ...p.categories[2].name, ar: '' } };
    p.numerics[0] = { ...p.numerics[0], unit: { ...p.numerics[0].unit, ka: ' ' } };
    p.mcqs[0] = { ...p.mcqs[0], options: [{ ...p.mcqs[0].options[0], el: '' }, ...p.mcqs[0].options.slice(1)] };
    const faults = packFaults(p, 'random');
    expect(faults).toContain('a category name missing a language');
    expect(faults).toContain('a number question or unit missing a language');
    expect(faults).toContain('a question missing a language');
  });
});
