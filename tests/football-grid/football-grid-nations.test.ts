import { describe, expect, it } from 'vitest';
import '../setup.js';
import { firstOfAnother } from '../../src/modules/football-grid/football-grid-nations.js';
import { buildFootballGridOptions, shownOnes, type FootballGridBoardPlayer } from '../../src/modules/football-grid/football-grid-options.js';
import { judgedSampleCandidates } from '../../src/modules/football-grid/football-grid.repo.js';

// Invented footballers only: this repository is public.
const man = (cellIndex: number, n: number, unshown = false): FootballGridBoardPlayer => ({ cellIndex, playerId: `p${cellIndex}-${n}`, name: `Quill ${cellIndex} ${n}`, nameKa: null, nameRu: null, nameEl: null, imageUrl: null, ...(unshown ? { unshown } : {}) });

describe('a footballer who is first of all another country\u2019s', () => {
  it('is told by his first nationality, as it is written for the clue\u2019s country', () => {
    expect(firstOfAnother('country:es', 'Argentina')).toBe(true);
    expect(firstOfAnother('country:es', 'Spain')).toBe(false);
    for (const [clue, nationality] of [['country:tr', 'Türkiye'], ['country-turkey', 'Turkey'], ['country-t-rkiye', 'Turkey'], ['country:ci', "Cote d'Ivoire"], ['country-cote-d-ivoire', 'Côte d’Ivoire'],
      ['country:gb-sct', 'United Kingdom'], ['country:nl', 'Kingdom of the Netherlands'], ['country-georgia', 'Soviet Union'], ['country:dk', 'Kingdom of Denmark'], ['country-serbia', 'Yugoslavia']] as const)
      expect(firstOfAnother(clue, nationality), `${clue} ${nationality}`).toBe(false);
    for (const [clue, nationality] of [['country:gb-eng', 'Scotland'], ['country-georgia', 'Russia'], ['country:fr', "Cote d'Ivoire"]] as const) expect(firstOfAnother(clue, nationality), `${clue} ${nationality}`).toBe(true);
  });
  it('is never said where a side is not known', () => {
    for (const [clue, nationality] of [[null, 'Spain'], ['country:es', null], ['country:xx', 'Spain'], ['country-atlantis', 'Spain']] as const) expect(firstOfAnother(clue, nationality)).toBe(false);
  });

  // The best known of square 0 is a right answer there and nobody else's.
  const players = new Map(Array.from({ length: 9 }, (_, cell) => [cell, Array.from({ length: 8 }, (_, n) => man(cell, n, cell === 0 && n === 0))]));
  const hidden = 'p0-0';
  it('is not shown after the match', () => {
    const shown = judgedSampleCandidates({ boardPlayers: players }).filter((p) => p.cellIndex === 0).map((p) => p.playerId);
    expect(shown).toHaveLength(7);
    expect(shown).not.toContain(hidden);
  });
  it('is never among the four options, neither as the right one nor as a wrong one of his own square', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const options = buildFootballGridOptions({ players, cellIndex: 0, usedPlayerIds: new Set(), seed: `s${seed}`, secret: 'x' })!;
      expect(options).toHaveLength(4);
      expect(options.map((o) => o.playerId)).not.toContain(hidden);
    }
  });
  it('still is where the square has nobody else', () => {
    expect(shownOnes([man(0, 0, true), man(0, 1, true)])).toHaveLength(2);
    expect(shownOnes([man(0, 0, true), man(0, 1)]).map((p) => p.playerId)).toEqual(['p0-1']);
    const used = new Set(players.get(0)!.slice(1).map((p) => p.playerId));
    expect(buildFootballGridOptions({ players, cellIndex: 0, usedPlayerIds: used, seed: 's', secret: 'x' })!.map((o) => o.playerId)).toContain(hidden);
  });
});
