/**
 * Squares that ask nothing: one condition already says the other ("La Liga winner" x "La Liga"). Pure, so the judge
 * builder marks such boards as not to be dealt and HQ names the square and the reason.
 */

export interface SquareCriterion {
  key: string;
  family: string;
  /** Footballers the version holds for it. */
  members: number;
}

/**
 * A condition met, with few exceptions, by meeting the other one (a cup won by a club of a lower league, a title from
 * before the Premier League): still no question, and the rule holds when our own lists disagree.
 */
const IMPLIES: Readonly<Record<string, string>> = {
  'trophy:premier-league-title': 'league:premier-league',
  'trophy:fa-cup': 'league:premier-league',
  'trophy:la-liga-title': 'league:la-liga',
  'trophy:copa-del-rey': 'league:la-liga',
  'trophy:serie-a-title': 'league:serie-a',
  'trophy:coppa-italia': 'league:serie-a',
  'trophy:bundesliga-title': 'league:bundesliga',
  'trophy:dfb-pokal': 'league:bundesliga',
  'trophy:ligue-1-title': 'league:ligue-1',
  'trophy:knvb-cup': 'league:eredivisie',
  'wildcard:champions-league-2plus': 'trophy:uefa-champions-league',
  'wildcard:treble-winner': 'trophy:uefa-champions-league',
};

/** Share of the smaller side that also meets the other condition, from which the square is no question. */
export const IMPLIED_SHARE = 0.9;
/** Below this a share says more about who is in our data than about football. */
export const IMPLIED_MIN_MEMBERS = 20;

/** A birth decade or a position never follows from anything else. */
const isFreeTrait = (criterion: SquareCriterion): boolean => /^wildcard:(born|position)-/.test(criterion.key);

export function impliedSquare(a: SquareCriterion, b: SquareCriterion, shared: number): 'rule' | 'measured' | null {
  if (IMPLIES[a.key] === b.key || IMPLIES[b.key] === a.key) return 'rule';
  if (isFreeTrait(a) || isFreeTrait(b)) return null;
  // England x Premier League is easy, not pointless. A national-team manager x his country is.
  const families = [a.family, b.family];
  if (families.includes('country') && !families.includes('manager')) return null;
  const smaller = Math.min(a.members, b.members);
  return smaller >= IMPLIED_MIN_MEMBERS && shared / smaller >= IMPLIED_SHARE ? 'measured' : null;
}

/** The board's pointless squares, by cell index. */
export function impliedSquares(
  rows: readonly SquareCriterion[],
  columns: readonly SquareCriterion[],
  cellSizes: readonly number[],
): Array<{ cell: number; why: 'rule' | 'measured' }> {
  return cellSizes.flatMap((shared, cell) => {
    const why = impliedSquare(rows[Math.floor(cell / 3)], columns[cell % 3], shared);
    return why ? [{ cell, why }] : [];
  });
}
