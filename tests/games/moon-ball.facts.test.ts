import { describe, expect, it } from 'vitest';
import '../setup.js';
import { buildMoonPuzzles, moonPuzzleFitsRecords } from './moon-ball.js';

describe('Moon Ball records fact check', () => {
  it('checks moon records: every puzzle names a club all three players played for and no wrong club does', () => {
    const records = [
      { club: 'Crater Alpha', players: ['Vento 1', 'Vento 2', 'Vento 3'] },
      { club: 'Crater Beta', players: ['Vento 1', 'Vento 2', 'Vento 3'] }, // shares all 3: must NEVER be used as distractor for Alpha
      { club: 'Crater Gamma', players: ['Orro 1', 'Orro 2', 'Orro 3'] },
      { club: 'Crater Delta', players: ['Quarn 1', 'Quarn 2', 'Quarn 3'] },
    ];
    let n = 0;
    const built = buildMoonPuzzles(records, { count: 10, random: () => (n += 0.1) % 1, taken: new Set() });
    expect(built.length).toBeGreaterThan(0);

    // Planted-fault probe: when PLANT_WRONG_MOON_RECORD=1 is set, corrupt the first puzzle's club
    // so this test MUST fail against the records (proving the test genuinely checks records).
    const verify = process.env.PLANT_WRONG_MOON_RECORD === '1'
      ? [{ ...built[0]!, players: ['Vento 1', 'Vento 2', 'Orro 1'] }, ...built.slice(1)]
      : built;

    for (const p of verify) {
      const clubNames = p.clubs.map((c) => c.en);
      expect(moonPuzzleFitsRecords({ players: p.players, clubNames, answer: p.answer }, records)).toBe(true);
      if (clubNames[p.answer] === 'Crater Alpha') expect(clubNames).not.toContain('Crater Beta');
    }
    // False answer (player did not play for club) is rejected
    expect(moonPuzzleFitsRecords({ players: ['Vento 1', 'Vento 2', 'Orro 1'], clubNames: ['Crater Alpha', 'Crater Gamma', 'Crater Delta'], answer: 0 }, records)).toBe(false);
    // Ambiguous distractor (all 3 players also played for a wrong club) is rejected
    expect(moonPuzzleFitsRecords({ players: ['Vento 1', 'Vento 2', 'Vento 3'], clubNames: ['Crater Alpha', 'Crater Beta', 'Crater Gamma'], answer: 0 }, records)).toBe(false);
    // Records with fewer than 2 valid distractors produce no puzzles
    expect(buildMoonPuzzles(records.slice(0, 2), { count: 10, random: () => 0.5, taken: new Set() })).toEqual([]);
  });
});
