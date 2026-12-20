import type {
  FootballGridChallengeQuestion,
  FootballGridChallengeQuestionKind,
  FootballGridCriterionView,
} from './football-grid.types.js';

/**
 * The "Prove it" quiz: quick multiple-choice questions about one footballer, built only from facts the players
 * table holds one clean value for (nationality, position, year of birth). Kept pure so it is tested without a
 * database. Club and league history are left out on purpose: those lists have gaps, and a "wrong" option could be
 * a club the footballer really played for.
 */

/** What the quiz may ask about, as stored on football_players. */
export interface ChallengeSubject {
  nationality: string | null;
  positionGroup: string | null;
  dateOfBirth: string | null;
}

export interface ChallengeQuiz {
  /** Sent to both players. */
  questions: FootballGridChallengeQuestion[];
  /** The right option of each question, by index. Never sent to a client before the quiz is over. */
  correct: number[];
}

export const CHALLENGE_QUESTION_COUNT = 2;
const POSITIONS = ['GK', 'DEF', 'MID', 'FWD'] as const;

/** Well-known football nations for the wrong nationality options. One spelling per country. */
const NATIONS = [
  'Argentina', 'Brazil', 'France', 'Germany', 'Spain', 'Italy', 'England', 'Portugal', 'Netherlands', 'Belgium',
  'Croatia', 'Uruguay', 'Colombia', 'Nigeria', 'Ghana', 'Senegal', 'Cameroon', 'Morocco', 'Egypt', 'Algeria',
  'Japan', 'South Korea', 'United States', 'Mexico', 'Serbia', 'Poland', 'Denmark', 'Sweden', 'Norway', 'Turkey',
  'Georgia', 'Scotland', 'Wales', 'Chile', 'Switzerland', 'Austria', 'Czech Republic', 'Ukraine', 'Greece', 'Ireland',
] as const;

/** Other spellings of a country in the pool: the same country must never appear as a "wrong" option. */
const NATION_ALIASES: Record<string, string> = {
  usa: 'united states', 'united states of america': 'united states', 'korea, south': 'south korea',
  'korea republic': 'south korea', 'republic of korea': 'south korea', czechia: 'czech republic',
  türkiye: 'turkey', turkiye: 'turkey', holland: 'netherlands', 'republic of ireland': 'ireland',
};

function nationKey(name: string): string {
  const key = name.trim().toLowerCase();
  return NATION_ALIASES[key] ?? key;
}

/** Fisher–Yates with an injected random source, so tests are deterministic. */
function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function nationalityQuestion(subject: ChallengeSubject, random: () => number): { question: FootballGridChallengeQuestion; correct: number } | null {
  // Only nations in the pool are asked about, in the pool's spelling: an outside or odd spelling would stand out
  // among the wrong options and give the answer away.
  const key = subject.nationality ? nationKey(subject.nationality) : '';
  const answer = NATIONS.find((nation) => nationKey(nation) === key);
  if (!answer) return null;
  const wrong = shuffled(NATIONS.filter((nation) => nationKey(nation) !== nationKey(answer)), random).slice(0, 3);
  const options = shuffled([answer, ...wrong], random);
  return { question: { kind: 'nationality', options }, correct: options.indexOf(answer) };
}

function positionQuestion(subject: ChallengeSubject): { question: FootballGridChallengeQuestion; correct: number } | null {
  const answer = subject.positionGroup?.trim().toUpperCase() ?? '';
  const correct = POSITIONS.indexOf(answer as (typeof POSITIONS)[number]);
  if (correct < 0) return null;
  return { question: { kind: 'position', options: [...POSITIONS] }, correct };
}

function birthDecadeQuestion(subject: ChallengeSubject, random: () => number): { question: FootballGridChallengeQuestion; correct: number } | null {
  const year = Number.parseInt(subject.dateOfBirth?.slice(0, 4) ?? '', 10);
  if (!Number.isInteger(year) || year < 1900 || year > 2015) return null;
  const decade = Math.floor(year / 10) * 10;
  // Four decades in a row with the right one anywhere among them, never reaching past the 2010s.
  const latestStart = Math.min(decade, 2010 - 30);
  const earliestStart = decade - 30;
  const start = earliestStart + 10 * Math.floor(random() * ((latestStart - earliestStart) / 10 + 1));
  const options = [0, 10, 20, 30].map((offset) => String(start + offset));
  return { question: { kind: 'birth_decade', options }, correct: options.indexOf(String(decade)) };
}

/** The questions the cell's own two clues would give away: a country clue answers nationality, and so on. */
export function challengeKindsGivenAway(criteria: ReadonlyArray<Pick<FootballGridCriterionView, 'family' | 'key'>>): Set<FootballGridChallengeQuestionKind> {
  const given = new Set<FootballGridChallengeQuestionKind>();
  for (const criterion of criteria) {
    if (criterion.family === 'country') given.add('nationality');
    if (criterion.family === 'wildcard' && criterion.key.includes('position-')) given.add('position');
    if (criterion.family === 'wildcard' && criterion.key.includes('born-')) given.add('birth_decade');
  }
  return given;
}

/**
 * Up to two questions about the footballer, skipping any the cell's clues already answer. Null when nothing can be
 * asked (no usable facts): that answer cannot be challenged.
 */
export function buildChallengeQuiz(
  subject: ChallengeSubject,
  criteria: ReadonlyArray<Pick<FootballGridCriterionView, 'family' | 'key'>>,
  random: () => number = Math.random,
): ChallengeQuiz | null {
  const given = challengeKindsGivenAway(criteria);
  const built = [
    given.has('nationality') ? null : nationalityQuestion(subject, random),
    given.has('position') ? null : positionQuestion(subject),
    given.has('birth_decade') ? null : birthDecadeQuestion(subject, random),
  ].filter((entry): entry is NonNullable<typeof entry> => entry !== null && entry.correct >= 0);
  if (built.length === 0) return null;
  const chosen = shuffled(built, random).slice(0, CHALLENGE_QUESTION_COUNT);
  return { questions: chosen.map((entry) => entry.question), correct: chosen.map((entry) => entry.correct) };
}

/** The two clues of a cell: its row and its column. */
export function cellCriteria<T>(board: { rows: readonly T[]; columns: readonly T[] }, cellIndex: number): T[] {
  return [board.rows[Math.floor(cellIndex / 3)], board.columns[cellIndex % 3]];
}

/** How often a bot "knows" its own footballer when challenged: it answered from the board, so usually. */
export const CHALLENGE_BOT_PASS_RATE = 0.8;
