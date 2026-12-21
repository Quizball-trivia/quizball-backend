import type { FootballGridCriterionView } from './football-grid.types.js';

export interface PlayerEvidence {
  sourceId: string | null;
  dob: string | null;
  position: string | null;
  sourcePosition: string | null;
  usable: boolean;
  listed: string[];
}

// Reviewed exclusions only. A primary position is not a career history (Bale, Saka,
// Vinagre). Key by stable source identity and check DOB, never by a typed alias.
// Keep these separate from the eligibility lists: a listed answer always wins.
const reviewed: ReadonlyMap<string, { dob: string; excluded: readonly string[]; reference: string }> = new Map([
  ['28003', { dob: '1987-06-24', excluded: ['wildcard:position-def'],
    reference: 'https://www.intermiamicf.com/players/lionel-messi/' }],
  ['8198', { dob: '1985-02-05', excluded: ['wildcard:position-def'],
    reference: 'https://www.uefa.com/uefanationsleague/teams/players/63706--cristiano-ronaldo/' }],
]);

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
  const profile = e.sourceId && reviewed.get(e.sourceId);
  if (profile && profile.dob === e.dob && e.position === 'FWD' && profile.excluded.includes(clue.key)) return 'reviewed_role';
  return null;
}
