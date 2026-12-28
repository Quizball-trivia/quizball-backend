import { sql } from '../../db/index.js';
import type { FlowMaker } from './harness.flow.js';

// HQ → Content → Live map → Each game, "How it is made": what each step of a line is told to do, in plain words, the
// rules every question must follow, and how many there are of each kind next to what the editors asked for. The rules
// themselves are the agents' (quizball-question-agents, src/quality-bar.ts): change both together.

/** What a step does, by maker and step name. A test holds this to the steps of harness.flow.ts. */
export const STEP_WORDS: Readonly<Partial<Record<FlowMaker, Readonly<Record<string, string>>>>> = {
  questions: {
    Plan: 'Finds the categories that are short of questions and names the stories and people to ask about.',
    Write: 'Writes up to ten questions in English for one category and difficulty. Every fact needs web pages that prove it.',
    'Judge quality': 'Decides whether a fan would enjoy it, and whether it is already in the game. Weak ones go back to be fixed, or are thrown out.',
    'Check facts': 'Looks up every fact again by itself. Code then opens the page and searches for the exact sentence.',
    Translate: 'Puts the question and its four options into the other 11 languages.',
    'Check languages': 'Reads every language against the English and sends back only the ones with a fault.',
  },
  kickoff: {
    Write: 'Writes ten new questions a day for the categories with the fewest, in all 12 languages.',
    'Answer blind': 'Two checkers answer it without seeing our answer. It goes live only when both give the same one.',
  },
  types: {
    'Judge quality': 'Reads each draft next to the closest ones in the game. Only what it calls good goes on; the same question in other words is thrown out.',
    'Answer blind': 'Answers the question without seeing our answer. Code compares the two, and another answer means it is out.',
    'Check facts': 'Checks every clue, number, option and place in an order on web pages. Code then opens each page and looks for the name.',
    Translate: 'Puts the question into the other 11 languages. A text that breaks a rule is written again.',
    'Check languages': 'Reads all twelve languages against the English and corrects what is wrong. Another model reads the corrections. Then it goes live.',
  },
  goals: {
    'Draw from the clip': 'Watches the clip frame by frame and draws who stood where, every pass, run and shot. A goal the clip does not show is not drawn.',
    'Compare with the clip': 'Puts the drawing next to the clip and says where they differ. What does not match is drawn again, at most three times.',
    'Check facts': 'Checks the scorer, the match and the lines under the goal on web pages. A line nobody can prove is left out.',
    'Read the clip blind': 'Another model watches the clip without seeing our drawing. Only when it tells the same goal and our football database agrees can it go in by itself; the rest waits for a person.',
    'Compare the animation': 'That other model puts the finished animation next to the clip and lists what differs. One difference a player would notice, and the goal waits for a person.',
  },
  show: { 'Check the pack': 'Checks every question of the show on the web before a person approves the pack.' },
  days: {
    Plan: 'Chooses what the next days are about, and nothing that was used before.',
    Write: 'Writes one round, with a web page behind every clue.',
    'Check facts': 'Checks every clue on the web, corrects it or takes it out.',
    Translate: 'Puts the round into all languages without giving the answer away.',
    'Check languages': 'Reads every language against the English and corrects it.',
  },
  draw: { 'Read each day': 'Reads every puzzle of a day before it is stored. A weak one, or one that looks untrue, is thrown out and the day is made again. Codenames boards are read once they are stored, and one changes only when code finds a fault in it or a second AI of another maker finds it bad too, and the new board was read and is good.' },
  tester: { 'Answer and check': 'Answers a few coming questions without seeing our answers. Code tries each answer in the game, and a second agent on another model checks the ones it refuses.' },
};

/** The editors' rules (content workshop, 23 December 2026). */
export const RULES: { good: readonly string[]; never: readonly string[] } = {
  good: [
    'A fan enjoys it, win or lose: a famous moment, goal, final, move, manager, record or story',
    'One plain question, at most 110 characters in English',
    'All three wrong answers must tempt: the same kind of thing, the same era, the same level',
    'Easy is about 80 of 100 right, medium 60, hard 30. Hard means a real fan of that club knows it',
    'A number question asks for a number a fan can estimate, so a near miss feels fair',
  ],
  never: [
    'What everyone knows, or what nobody could know',
    'Facts nobody enjoys: shirt colours, routine matches, totals nobody quotes',
    'The minute of a goal, shirt numbers, ages and attendances as number questions',
    '“Which of these is not…”, two questions in one, or a question that gives its answer away',
    'An answer that can change, unless the question says the date',
  ],
};
/** The games whose questions those rules are written for. */
const RULED: ReadonlySet<string> = new Set(['zone-match', 'ranked', 'friendly', 'party-quiz', 'free-kicks', 'weekend-league']);

export type Wish = 'more' | 'same' | 'less' | 'never';
export interface MixRow { name: string; n: number; wish: Wish | null }
export interface GameRecipe {
  rules: typeof RULES | null;
  /** The rules are in force for what is written from now on. */
  rulesOn: boolean;
  mix: { title: string; rows: MixRow[] } | null;
}

const OPTIONS = 'Four options';
/** Kick Off's number questions: how one was counted → what a person calls it, and what the editors want of it. */
const NUMBER_KINDS: ReadonlyArray<{ name: string; wish: Wish; kinds: readonly string[] }> = [
  { name: 'Height', wish: 'more', kinds: ['height'] },
  { name: 'Transfer fees and market value', wish: 'more', kinds: ['transfer_fee', 'peak_value'] },
  { name: 'League points and wins', wish: 'more', kinds: ['season_points', 'season_wins', 'cl_club_wins'] },
  { name: 'Matches played', wish: 'more', kinds: ['career_matches', 'tournament_matches', 'stadium_matches'] },
  { name: 'The year something happened', wish: 'more', kinds: ['final_year', 'ballon_year', 'cwc_year', 'debut_year', 'transfer_year', 'shirt_year'] },
  { name: 'Chosen by hand', wish: 'same', kinds: ['bank'] },
  { name: 'Goals by one player', wish: 'same', kinds: ['tournament_goals', 'league_goals', 'cl_goals', 'new_club_goals'] },
  { name: 'Goals of a team or tournament', wish: 'less', kinds: ['team_goals', 'team_conceded', 'total_goals', 'season_goals', 'season_conceded', 'league_total', 'cl_club_goals', 'cl_club_conceded', 'cwc_goals', 'conceded', 'stadium_goals', 'stadium_count', 'team_no_goals'] },
  { name: 'The minute of a goal', wish: 'never', kinds: ['goal_minute'] },
  { name: 'Shirt numbers', wish: 'never', kinds: ['shirt_number'] },
  { name: 'Ages and birth years', wish: 'never', kinds: ['age', 'birth_year', 'transfer_age'] },
  { name: 'Attendances', wish: 'never', kinds: ['attendance', 'cl_attendance', 'cwc_attendance', 'final_attendance', 'league_attendance', 'stadium_attendance'] },
];

/** Pure: counts by kind as a person reads them: what the editors want more of first, what they never want last. */
export function kickoffMix(rows: ReadonlyArray<{ kind: string | null; n: number }>): MixRow[] {
  const known = new Set(NUMBER_KINDS.flatMap((k) => k.kinds));
  const sum = (test: (kind: string | null) => boolean) => rows.filter((r) => test(r.kind)).reduce((t, r) => t + r.n, 0);
  return [
    { name: OPTIONS, n: sum((k) => k === null), wish: null },
    ...NUMBER_KINDS.map(({ name, wish, kinds }) => ({ name, wish, n: sum((k) => k !== null && kinds.includes(k)) })),
    { name: 'Other numbers', n: sum((k) => k !== null && !known.has(k)), wish: null },
  ].filter((r) => r.n > 0 || r.wish === 'more');
}

export async function gameRecipe(game: string): Promise<GameRecipe> {
  const ruled = RULED.has(game);
  const on = ruled
    ? (await sql<Array<{ bar: boolean }>>`SELECT coalesce((body ->> 'bar')::int, 0) > 0 AS bar FROM harness.contracts WHERE mode = 'classic' AND active LIMIT 1`)[0]?.bar ?? false
    : false;
  const mix = game === 'zone-match'
    ? { title: 'Kinds of questions', rows: kickoffMix(await sql<Array<{ kind: string | null; n: number }>>`
        SELECT payload ->> 'kind' AS kind, count(*)::int AS n FROM room_pool WHERE game = 'zone_match' AND enabled GROUP BY 1`) }
    : null;
  return { rules: ruled ? RULES : null, rulesOn: on, mix };
}
