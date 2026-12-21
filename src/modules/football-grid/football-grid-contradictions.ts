import type { FootballGridCriterionView } from './football-grid.types.js';

export interface PlayerEvidence {
  sourceId: string | null;
  dob: string | null;
  position: string | null;
  sourcePosition: string | null;
  usable: boolean;
  listed: string[];
}

const source = new Map([['DEF', 'Defender'], ['MID', 'Midfield'], ['FWD', 'Attack']]);

/** Absence is unknown. Only a contradiction can bypass the existing live check. */
export function contradiction(e: PlayerEvidence, clue: FootballGridCriterionView) {
  if (!e.usable || clue.family !== 'wildcard' || e.listed.includes(clue.key)) return null;
  const born = /^wildcard:born-([12]\d\d0)s$/.exec(clue.key);
  if (born && e.dob) {
    const year = Number(e.dob.slice(0, 4));
    const decade = Math.floor(year / 10) * 10;
    if (year >= 1850 && year <= 2020 && decade !== Number(born[1]) &&
        e.listed.includes('wildcard:born-' + decade + 's')) return 'birth_decade';
  }
  if (!e.position || !e.sourcePosition || source.get(e.position) !== e.sourcePosition ||
      !e.listed.includes('wildcard:position-' + e.position.toLowerCase())) return null;
  if (clue.key === 'wildcard:position-gk') return 'outfield';
  return null;
}
