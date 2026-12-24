import { describe, expect, it } from 'vitest';
import { footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { tryAnswerBodySchema, tryAnswerWith } from '../../src/modules/harness/harness.try-answer.js';

// Invented names only (the repository is public).
const man = (pid: string, name: string, fame: number, aliases: string[] = []): UniversePlayer => ({ pid, name, game: name.split(' ').at(-1)!, fame, aliases });
const names = footballerNamesOf(buildUniverse('try', [man('varnik', 'Tomas Varnik', 80), man('varnak', 'Olo Varnak', 60), man('hinguera', 'Zeno Hinguera', 60)]));
const said = (typed: string, answer?: string) => tryAnswerWith(names, { typed, ...(answer ? { answer } : {}) });

describe('trying an answer in HQ', () => {
  it('says whether it counts, and why', () => {
    expect(said('Varnik', 'Tomas Varnik').result).toEqual({ accepted: true, why: 'name', answer: 'Tomas Varnik', known: true });
    expect(said('Hingera', 'Zeno Hinguera').result).toMatchObject({ accepted: true, why: 'typo' });
    expect(said('Varnak', 'Tomas Varnik').result).toMatchObject({ accepted: false, why: 'other' });
    expect(said('Olo Varnak', 'Tomas Varnik')).toMatchObject({ result: { accepted: false }, men: [{ name: 'Olo Varnak', why: 'name' }] });
    expect(said('Moss', 'Ilo Moss').result).toMatchObject({ accepted: true, why: 'surname', answer: 'Ilo Moss', known: false });
  });

  it('says whom the games know by such a text, by name, by sound or a slip away', () => {
    expect(said('Varnik').men.map((m) => [m.name, m.why])).toEqual([['Tomas Varnik', 'name'], ['Olo Varnak', 'slip']]);
    expect(said('ჰინგერა')).toMatchObject({ alphabet: 'georgian', result: null, men: [{ name: 'Zeno Hinguera', why: 'sound' }] });
    expect(said('zzz').men).toEqual([]);
  });

  it('takes one short text', () => {
    expect(tryAnswerBodySchema.safeParse({ typed: '  ' }).success).toBe(false);
    expect(tryAnswerBodySchema.safeParse({ typed: 'x'.repeat(81) }).success).toBe(false);
    expect(tryAnswerBodySchema.safeParse({ typed: 'Varnik', user: 'x' }).success).toBe(false);
  });
});
