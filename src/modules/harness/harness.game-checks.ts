import { sql } from '../../db/index.js';
import { REPORT_GAMES } from '../game-reports/game-reports.schemas.js';
import type { Coverage } from './harness.days.readers.js';
import { byNewGame } from '../games/new-games.js';
import { GAMES, type GameState } from './harness.games.js';

// What every game must have before it can run without a person: something that makes its content, somebody who checks it
// before players see it, a daily look at the answers players typed, and a way for players to say that something is
// wrong. HQ → Content → Games shows it for every game. A test holds the list to GAMES: a new game that is not written
// down here fails the build, and one that lacks something shows it in HQ until it has it.

export type NeedKey = 'made' | 'checked' | 'answers' | 'reports';
/** ok: it is there and works. missing: it is not. none: this game does not need it. */
export interface Need { key: NeedKey; state: 'ok' | 'missing' | 'none'; says: string }

interface GameChecks {
  /** Who looks at new content before players see it. Null: nobody. */
  checkedBy: string | null;
  /** Players type their answers: the names of the game in the daily check of refused answers (harness.refused_days). Empty: that check does not read it yet. Null: nothing is typed. */
  typed: readonly string[] | null;
  /** A loop of its own reads the typed answers again: its id in harness.makers.list.ts, and what it does. */
  readBy?: { maker: string; says: string };
  /** Another way to report a mistake than the flag, which the games of REPORT_GAMES have. */
  reports: string | null;
}

const TWO_AIS = 'Two AIs of different makers';
const DAY_READ = 'An AI reads every new day';
const BY_CODE = 'Code checks every rule';
const REFUSED = 'A button beside a refused answer';

export const GAME_CHECKS: Readonly<Record<string, GameChecks>> = {
  ranked: { checkedBy: TWO_AIS, typed: null, reports: null },
  friendly: { checkedBy: TWO_AIS, typed: null, reports: null },
  'zone-match': { checkedBy: TWO_AIS, typed: null, reports: null },
  'football-grid': { checkedBy: BY_CODE, typed: ['tic-tac-toe'], reports: REFUSED },
  auction: { checkedBy: BY_CODE, typed: null, reports: null },
  'football-treble': { checkedBy: BY_CODE, typed: null, reports: null },
  buscaminas: { checkedBy: DAY_READ, typed: null, reports: null },
  pistas: { checkedBy: TWO_AIS, typed: ['pistas'], reports: null },
  tenable: { checkedBy: DAY_READ, typed: ['tenable'], reports: REFUSED },
  minuto: { checkedBy: 'An AI checks the goal and its minute', typed: null, reports: null },
  darts501: { checkedBy: BY_CODE, typed: ['darts'], reports: null },
  draft: { checkedBy: BY_CODE, typed: null, reports: null },
  conexiones: { checkedBy: DAY_READ, typed: null, reports: null },
  'card-detective': { checkedBy: DAY_READ, typed: ['card-detective'], reports: null },
  'dato-falso': { checkedBy: DAY_READ, typed: null, reports: null },
  codenames: { checkedBy: 'An AI reads every new day, and one of another maker what it did not like', typed: null, reports: null },
  'football-race': { checkedBy: BY_CODE, typed: null, reports: null },
  'shared-player': { checkedBy: DAY_READ, typed: ['played-for-both'], reports: REFUSED },
  'sky-shot': { checkedBy: 'Two AIs from different makers: Opus the facts, GPT as the players', typed: [], readBy: { maker: 'sky-shot-learner', says: 'Unsure answers are looked up again every hour' }, reports: null },
  'name-chain': { checkedBy: BY_CODE, typed: ['name-chain'], reports: REFUSED },
  'grid-daily': { checkedBy: BY_CODE, typed: ['daily-tic-tac-toe'], reports: REFUSED },
  ultimo: { checkedBy: TWO_AIS, typed: ['ultimo'], reports: null },
  'daily-challenges': { checkedBy: TWO_AIS, typed: ['who-am-i', 'pass-chain', 'countdown', 'career-path', 'missing-xi'], reports: null },
  aproximado: { checkedBy: TWO_AIS, typed: null, reports: null },
  'party-quiz': { checkedBy: TWO_AIS, typed: null, reports: null },
  duels: { checkedBy: 'Checked in the daily games it comes from', typed: ['ultimo', 'pistas'], reports: null },
  'free-kicks': { checkedBy: TWO_AIS, typed: null, reports: null },
  'squad-spin': { checkedBy: BY_CODE, typed: ['squad-spin'], reports: null },
  'guess-the-goal': { checkedBy: 'Two AIs compare it with the clip, then a person', typed: [], reports: null },
  'road-to-goal': { checkedBy: TWO_AIS, typed: null, reports: null },
  'trivia-mines': { checkedBy: TWO_AIS, typed: null, reports: null },
  orshabatoba: { checkedBy: 'An AI checks every question, then a person', typed: [], reports: null },
  'weekend-league': { checkedBy: TWO_AIS, typed: null, reports: null },
  'partner-games': { checkedBy: 'Checked in our own games first', typed: [], reports: null },
  ...byNewGame((g) => ({ checkedBy: DAY_READ, typed: g.typed ? [] : null, reports: 'A flag in the game' })),
};

/**
 * The games with the flag whose reports only a person can read: the checkers get no text to look up (a name on a card, a
 * day drawn from records). For "I was right" there is the daily check of refused answers.
 */
const PERSON_READS: ReadonlySet<string> = new Set(['auction', 'football-grid', 'draft', 'football-race', 'name-chain', 'grid-daily', 'football-treble']);
/** Two ways to play it, and what is reported in one of them has no text to look up. */
const PERSON_READS_SOME: Readonly<Record<string, string>> = { codenames: 'What is reported in a game with friends goes to a person', ultimo: 'What is reported in the daily goes to a person' };
/** Duels are played with the flag of the game they are made of. */
const flagged = (key: string) => key === 'duels' || (REPORT_GAMES as readonly string[]).includes(key);

/** Pure: how players say that something is wrong, and who reads it. `reads`: the Report Reader is switched on. */
function reportsOf(key: string, extra: string | null, reads: boolean): Need {
  if (!flagged(key)) return extra ? { key: 'reports', state: 'ok', says: extra } : { key: 'reports', state: 'missing', says: 'No button in the game' };
  if (!reads) return { key: 'reports', state: 'missing', says: 'A flag in the game on the website, but nobody reads the reports: the Report Reader is switched off' };
  return { key: 'reports', state: 'ok', says: `A flag in the game on the website. ${PERSON_READS.has(key) ? 'A person reads the reports: HQ, Content, Refused answers' : `Two AIs of different makers check the reports at night. What they cannot judge, or do not get to in 2 days, goes to a person${PERSON_READS_SOME[key] ? `. ${PERSON_READS_SOME[key]}` : ''}`}` };
}

/** What the last days of the refused-answer check say of one game. */
export interface RefusedLately { day: string; refused: number; judged: number; right: number }

/** A check that said nothing for this long has stopped. */
export const REFUSED_LATE_DAYS = 3;

/** Less than this share of the refused answers read is not "read". */
const READ_SHARE = 0.9;

const uncovered = (d: Coverage): string => {
  const parts = [[d.unread, 'not read'], [d.second, 'waiting for the second reader'], [d.bad, 'found bad and not changed'], [d.person.length, 'waiting for a person']] as const;
  const open = parts.reduce((n, [k]) => n + k, 0);
  return `${open} of ${d.days} coming days ${open === 1 ? 'is' : 'are'} not covered, the next on ${d.next}: ${parts.filter(([k]) => k > 0).map(([k, what]) => `${k} ${what}`).join(', ')}`;
};

/** Pure: what a game has of what it needs. `alone`: something makes its content without a person. */
export function gameNeeds(key: string, { alone, makes, refused, runs = () => true, days }: { alone: boolean; makes: string; refused: ReadonlyMap<string, RefusedLately>; /** The maker of this id is switched on. */ runs?: (maker: string) => boolean; /** How far its stored days are checked, where each is checked after it was stored. */ days?: Coverage | 'unknown' }): Need[] {
  const c = GAME_CHECKS[key];
  if (!c) return [];
  const known = (c.typed ?? []).map((g) => refused.get(g));
  const read = known.filter((r): r is RefusedLately => !!r && r.judged >= r.refused * READ_SHARE);
  const n = (v: number) => v.toLocaleString('en-US');
  const sum = (pick: (r: RefusedLately) => number) => read.reduce((t, r) => t + pick(r), 0);
  const answers: Need = c.typed === null ? { key: 'answers', state: 'none', says: 'Nothing is typed' }
    : c.readBy ? (runs(c.readBy.maker) ? { key: 'answers', state: 'ok', says: c.readBy.says } : { key: 'answers', state: 'missing', says: 'The second look is switched off' })
    : c.typed.length === 0 ? { key: 'answers', state: 'missing', says: 'Typed answers are not read again yet' }
    : read.length < c.typed.length ? { key: 'answers', state: 'missing', says: known.every((r) => !r) ? 'The daily check has said nothing for days' : 'Refused answers are kept, but not all are read' }
    : { key: 'answers', state: 'ok', says: sum((r) => r.refused) === 0 ? 'Read every day: nothing was refused' : `Read every day: ${n(sum((r) => r.right))} of ${n(sum((r) => r.refused))} refused were right` };
  return [
    { key: 'made', state: alone ? 'ok' : 'missing', says: makes },
    days === 'unknown' ? { key: 'checked', state: 'missing', says: 'Not known: the checks of the coming days could not be read' }
      : days?.next ? { key: 'checked', state: 'missing', says: uncovered(days) }
      : c.checkedBy ? { key: 'checked', state: 'ok', says: c.checkedBy } : { key: 'checked', state: 'missing', says: 'Nobody looks at it first' },
    answers,
    reportsOf(key, c.reports, runs('report-reader')),
  ];
}

/** The last day of each game, when it is not older than a few days. */
export async function refusedLately(): Promise<Map<string, RefusedLately>> {
  const rows = await sql<Array<RefusedLately & { game: string }>>`
    SELECT DISTINCT ON (game) game, day::text AS day, refused, judged, was_right AS "right" FROM harness.refused_days
     WHERE day > (now() AT TIME ZONE 'Asia/Tbilisi')::date - ${REFUSED_LATE_DAYS}::int ORDER BY game, day DESC`;
  return new Map(rows.map(({ game, ...r }) => [game, r]));
}

/** Games players can open that lack something: for the test and for HQ. */
export const gamesWithoutChecks = (games: ReadonlyArray<{ key: string; state: () => GameState }> = GAMES): string[] => games.filter((g) => !GAME_CHECKS[g.key]).map((g) => g.key);
