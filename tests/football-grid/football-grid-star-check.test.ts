import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';
import { starProblems } from '../../scripts/football-grid-content.js';
import { footballGridEligibilityRepo } from '../../src/modules/football-grid/football-grid-eligibility.repo.js';
import { gridStarsToCheck } from '../../src/modules/football-grid/football-grid-star-check.js';

// Invented footballers only: the repository is public.
const men = [
  { id: 'famous', name: 'Olo Varník', facts: 43 }, { id: 'lesser', name: 'Olo Varnik', facts: 12 },
  { id: 'alone', name: 'Pim Dovarel', facts: 9 }, { id: 'twin', name: 'Kai Mossel', facts: 7 }, { id: 'other-twin', name: 'Kai Mossel', facts: 7 },
];
const clue = (id: string, checkedBy?: string) => ({ key: `teammate:${id}`, label: `Club teammate of ${id}`, checkedBy });

describe('the star of a teammate clue', () => {
  it('is the best known man of that name, however it is written', () => {
    expect(gridStarsToCheck([clue('famous'), clue('alone')], men)).toEqual([]);
    expect(gridStarsToCheck([clue('lesser')], men)).toEqual([expect.stringContaining('"Olo Varnik" is also the name of famous')]);
  });
  it('is looked at by a person when nobody is clearly better known, or we do not hold him', () => {
    expect(gridStarsToCheck([clue('twin')], men)).toHaveLength(1);
    expect(gridStarsToCheck([clue('nobody')], men)).toEqual([expect.stringContaining('we hold no footballer with this id')]);
  });
  it('stays when a person has signed the clue, and other clues are not asked about', () => {
    expect(gridStarsToCheck([clue('lesser', 'reviewer'), { key: 'club:fern-town', label: 'Fern Town' }], men)).toEqual([]);
    expect(gridStarsToCheck([clue('lesser', '  ')], men)).toHaveLength(1);
  });
});

describe('a release with teammate clues', () => {
  afterEach(() => vi.restoreAllMocks());
  const criterion = (key: string, metadata = {}) => ({ key, family: 'teammate', subtype: 'x', labelEn: `Club teammate of ${key}`, labelKa: 'x', metadata, difficulty: 'easy', familiarityScore: 50 });
  const db = (inSource: string[], judge = [{ id: 'v1' }]) => ({ unsafe: async (query: string) => (query.includes('judge_versions') ? judge : query.includes('judge_players') ? men : inSource.map((key) => ({ key }))) });
  const problems = (keys: Array<ReturnType<typeof criterion>>, from: number | null, inSource: string[] = []) => starProblems(db(inSource) as never, keys as never, from);

  it('is stopped by a star who is not the best known of his name, unless a person signed it', async () => {
    vi.spyOn(footballGridEligibilityRepo, 'getRenown').mockResolvedValue(new Map(men.map((man) => [man.id, man.facts])));
    expect(await problems([criterion('teammate:lesser'), criterion('teammate:famous')], null)).toHaveLength(1);
    expect(await problems([criterion('teammate:lesser', { starCheckedBy: 'reviewer' })], null)).toEqual([]);
  });
  it('answers for its new clues only when it is made from an older release', async () => {
    vi.spyOn(footballGridEligibilityRepo, 'getRenown').mockResolvedValue(new Map(men.map((man) => [man.id, man.facts])));
    expect(await problems([criterion('teammate:lesser')], 7, ['teammate:lesser'])).toEqual([]);
    expect(await problems([criterion('teammate:lesser')], 7, ['teammate:famous'])).toHaveLength(1);
  });
  it('needs a signature on every new clue while no judge version is active', async () => {
    const unjudged = (keys: Array<ReturnType<typeof criterion>>, from: number | null, inSource: string[] = []) => starProblems(db(inSource, []) as never, keys as never, from);
    expect(await unjudged([criterion('teammate:famous')], null)).toEqual([expect.stringContaining('no judge version is active')]);
    expect(await unjudged([criterion('teammate:famous', { starCheckedBy: ' ' })], null)).toHaveLength(1);
    expect(await unjudged([criterion('teammate:famous', { starCheckedBy: 'reviewer' })], null)).toEqual([]);
    expect(await unjudged([criterion('teammate:famous')], 7, ['teammate:famous'])).toEqual([]);
  });
});
