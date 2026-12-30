import { newGames } from '../games/new-games.js';
import type { ShelfKey } from './harness.game-shelves.js';

// What the Quality Reader (harness.quality.ts) is told about each game: how it is played and what makes one of its
// questions good. A game that is not here is not read, so a new game gets its line here together with its shelf
// (tests/hq/harness.quality.test.ts says which one is missing).

export interface ReadPlace {
  game: string;
  shelf: ShelfKey;
  /** One group of the shelf, where every group is a game of its own. */
  group?: string;
  /** A day of this game is one puzzle, whatever its parts. */
  whole?: true;
  name: string;
  about: string;
  /** When `about`, or what the reader is shown, last changed: what was called weak or untrue before is read again. */
  since?: string;
}

const TRUE_FALSE = 'A statement, true or false; the right word is marked. GOOD: it is surprising or tempting, and about something fans care about.';
const CAREER = 'The clubs of one footballer in order; the player types his name. GOOD: a known footballer whose way can be recognised. BAD: a way several known footballers share, or a man hardly anybody knows.';
const COUNTDOWN = 'The player types as many answers as possible in 30 to 60 seconds; the ones shown are those the game accepts. GOOD: a list a fan can name several of, and clear about what counts.';
const PICK = 'Several options; the player picks all that fit (marked) and leaves out the false ones. GOOD: the false ones tempt and the rule is clear.';
const HIGHER = 'Two clubs or players at a time: which has more? The numbers are shown here behind each. GOOD: close enough to think about, and about something fans care about.';
const CLOSEST = 'Everybody types a number, the closest wins. GOOD: a famous number a fan can estimate and that is fun to know. BAD: a blind lottery nobody talks about, or a line out of a database.';
const LONGSHOT = 'Everybody types one answer; the rarest right answer wins the most points. GOOD: many right answers, from obvious ones to clever ones, and clear about what counts.';
const CLUES = 'Clues about one footballer appear one after another; the player types his name, earlier is worth more. The first three are always short (continent, position, decade). GOOD: the later ones tell something of him, the last one makes a fan say "of course", and he is worth remembering.';
const MINUTE = 'A goal is named; the player says in which minute it was scored, and close is worth points. The player also sees the score the goal made and how the match ended, so it is clear which goal of a man is meant. GOOD: a goal people remember from a match people remember. BAD: an ordinary goal: its minute is a lottery.';
const MINES = 'A claim and a grid of footballers: most fit, four do not (the mines). The player opens those who fit. GOOD: a claim fans can reason about, footballers people know, mines that tempt. BAD: mines nobody would ever open, or a claim nobody can judge.';
const BOTH = 'Two clubs; the player types a footballer who played for both. GOOD: clubs fans know, and some known men who did. BAD: small clubs, or a link hardly anybody can name.';
const CARD = 'A football card of one edition: rating, position, country, league, club and six numbers are covered and opened one by one; the player names the footballer. GOOD: a footballer fans remember in that shirt, whom two or three clues give away. BAD: somebody hardly any fan could name with the whole card open. The club is the one of that edition, not of today.';
const ODD = 'A footballer and five claims of one kind; one is false and the player taps it. GOOD: a known footballer and a false one that tempts. BAD: a false one nobody would believe, or a kind nobody can know.';
const BOARD = 'Sixteen footballers, four hidden groups of four. GOOD: each group is a clear idea, some footballers could belong to two groups so there is something to think about, and they are known. BAD: dull groups (born in one year), or names that fit two groups with no way to tell.';
const TOP = 'The player names the ten of a ranked list. The page says up to which day a running total counts, though it is not given here, so a running total is not out of date for being one. A list like "the last ten to do it" can be. GOOD: a list people talk about, with some easy names and some hard ones. The numbers are behind the names.';
const DARTS = 'Everybody starts at 501 and names footballers who fit the subject; each takes off his number there (appearances or goals). GOOD: a club or competition fans know, with many names a fan can give. The page says up to which day the numbers count.';
const LAST = 'A list of ten or more names (a line-up, winners, scorers); two players name one of them in turn against a shorter and shorter clock, and who has none left loses. The answers are given behind it. GOOD: a list fans know, with easy names and hard ones, and clear about what counts. BAD: a list hardly anybody can start, or one that is out of date.';
const MEN = 'Footballers on sale at a league square of a board game, with the points each is worth: buying one costs money and wins points, so everybody wants the biggest names. GOOD: men fans know, at the club they play for now, the greater ones worth more. The last square sells legends, at the club they are remembered for. BAD: a man hardly any fan knows. Say it as a doubt when one does not play there any more, or has stopped.';
const FOUR = 'Four options, one right (marked), about ten seconds, two players against each other. GOOD: about a moment, player, club or story fans remember; all three wrong options tempt.';

/** From here on long lists are read whole, and the reader knows what else the page shows. */
const READ_WHOLE = '2026-12-25T00:00:00Z';

export const READ_PLACES: readonly ReadPlace[] = [
  { game: 'ranked', shelf: 'bank', name: 'The question bank', about: FOUR },
  { game: 'daily-challenges', shelf: 'types', group: 'clue_chain', name: 'Daily: Who Am I?', about: 'Clues about one footballer appear one after another, from vague to telling; the player types his name, earlier is worth more. GOOD: every clue says something of its own, the first ones narrow it down without giving it away, the last one makes a fan say "of course".' },
  { game: 'daily-challenges', shelf: 'types', group: 'put_in_order', name: 'Daily: Put in Order', about: 'Four or more things are put in the order asked. GOOD: a fan can reason about it, and no two are so close that it is a lottery.' },
  { game: 'daily-challenges', shelf: 'types', group: 'true_false', name: 'Daily: True or False', about: TRUE_FALSE },
  { game: 'daily-challenges', shelf: 'types', group: 'stat_sniper', name: 'Daily: Closest Wins', about: CLOSEST },
  { game: 'daily-challenges', shelf: 'types', group: 'missing_xi', name: 'Daily: Missing XI', about: 'The line-up of one match with shirt numbers and positions; the player fills in the names. GOOD: a match people remember, of teams people know, and the title says which match it is.' },
  { game: 'daily-challenges', shelf: 'types', group: 'career_path', name: 'Daily: Career Path', about: CAREER },
  { game: 'daily-challenges', shelf: 'types', group: 'countdown_list', name: 'Daily: Countdown', about: COUNTDOWN, since: READ_WHOLE },
  { game: 'daily-challenges', shelf: 'types', group: 'pass_chain', name: 'Daily: Pass Chain', about: 'The player gets from the first footballer to the second through clubs and team mates in as few passes as possible. GOOD: both are well known, and a fan can find the way between them.' },
  { game: 'daily-challenges', shelf: 'types', group: 'imposter_multi_select', name: 'Daily: Pick’em', about: PICK },
  { game: 'daily-challenges', shelf: 'types', group: 'high_low', name: 'Daily: High Low', about: HIGHER },
  { game: 'partner-games', shelf: 'partner', group: 'true-false', name: 'Partner games: True or False', about: TRUE_FALSE },
  { game: 'partner-games', shelf: 'partner', group: 'career-path', name: 'Partner games: Career Path', about: CAREER },
  { game: 'partner-games', shelf: 'partner', group: 'countdown', name: 'Partner games: Countdown', about: COUNTDOWN },
  { game: 'partner-games', shelf: 'partner', group: 'pick-em', name: 'Partner games: Pick’em', about: PICK },
  { game: 'partner-games', shelf: 'partner', group: 'higher-lower', name: 'Partner games: Higher or Lower', about: HIGHER },
  { game: 'orshabatoba', shelf: 'show', name: 'Monday show: Longshot', about: `${LONGSHOT} It is played live on a stage, so it should be funny or surprising to talk about.` },
  { game: 'sky-shot', shelf: 'sky', name: 'Sky Shot', about: LONGSHOT },
  { game: 'pistas', shelf: 'days', name: 'Who Am I?', about: CLUES },
  { game: 'minuto', shelf: 'days', name: 'What Minute?', about: MINUTE, since: READ_WHOLE },
  { game: 'buscaminas', shelf: 'days', name: 'Minesweeper', about: MINES },
  { game: 'tenable', shelf: 'days', whole: true, name: 'Top 10: days', about: TOP, since: READ_WHOLE },
  { game: 'tenable', shelf: 'room', name: 'Top 10: lists for friends and online', about: TOP, since: READ_WHOLE },
  { game: 'darts501', shelf: 'days', whole: true, name: 'Darts 501: days', about: DARTS, since: READ_WHOLE },
  { game: 'darts501', shelf: 'room', name: 'Darts 501: boards for friends and online', about: DARTS, since: READ_WHOLE },
  { game: 'conexiones', shelf: 'days', whole: true, name: 'Connections: days', about: BOARD },
  { game: 'conexiones', shelf: 'room', name: 'Connections: boards for friends', about: BOARD },
  { game: 'card-detective', shelf: 'days', name: 'Card Detective: days', about: CARD, since: READ_WHOLE },
  { game: 'dato-falso', shelf: 'days', name: 'Odd One Out: days', about: ODD },
  { game: 'dato-falso', shelf: 'room', name: 'Odd One Out: cards for friends', about: ODD },
  { game: 'shared-player', shelf: 'days', name: 'Played for Both: days', about: BOTH },
  { game: 'shared-player', shelf: 'room', name: 'Played for Both: pairs for friends', about: BOTH },
  ...newGames.map((g): ReadPlace => ({ game: g.key, shelf: 'days', name: g.name, about: `${g.reading.about} GOOD: ${g.reading.good}` })),
  { game: 'aproximado', shelf: 'room', name: 'Closest Wins', about: CLOSEST },
  { game: 'football-treble', shelf: 'men', name: 'Football Treble: footballers', about: MEN },
  { game: 'duels', shelf: 'duel', group: 'minuto', name: 'Friend duels: What Minute?', about: MINUTE, since: READ_WHOLE },
  { game: 'duels', shelf: 'duel', group: 'buscaminas', name: 'Friend duels: Minesweeper', about: MINES },
  { game: 'duels', shelf: 'duel', group: 'pistas', name: 'Friend duels: Who Am I?', about: CLUES },
  { game: 'duels', shelf: 'duel', group: 'ultimo', name: 'Friend duels: Last Answer Standing', about: LAST },
  { game: 'squad-spin', shelf: 'spins', name: 'Squad Spin', about: 'Three or more reels stop on a club, a country and a position; the player names a footballer who fits. GOOD: at least one known man fits and a fan can think of him. BAD: a corner of football nobody knows.' },
  { game: 'guess-the-goal', shelf: 'goals', name: 'Guess the Goal', about: 'A goal replays on a tactics board and the player names it. GOOD: a goal fans have seen many times and can tell from its movement.' },
];

/** Shelves nobody reads this way, and why. */
export const NOT_READ: Readonly<Record<string, string>> = {
  'zone-match:kickoff': 'Kick Off has a judge of its own: a question gets in only when he calls it good (content_quality)',
  'football-treble:bank': 'Read with the question bank',
  'ranked:refused': 'Not in the game', 'daily-challenges:stopped': 'Not in the game',
  'daily-challenges:types:football_logic': 'The question is in its pictures, which a reader of text does not see',
  'pistas:rounds': 'Read by two checkers before it becomes a day',
  'pistas:duel': 'Read with Friend duels', 'minuto:duel': 'Read with Friend duels', 'buscaminas:duel': 'Read with Friend duels',
  'tenable:waiting': 'Read by an AI editor before they are loaded, and by the Day Judge before one becomes a day',
  'sky-shot:days': 'Taken from its question library, which is read',
  'codenames:room': 'Single words, each written for its language', 'codenames:days': 'Boards drawn from those words, read by the Day Judge',
  'draft:days': 'A draw of rules, no question; code plays it through', 'football-race:days': 'A draw from match records, no question; code checks it', 'name-chain:days': 'A draw of a starting name, no question', 'grid-daily:days': 'Boards from Tic Tac Toe',
  'auction:packs': 'Footballers by name with their figures, no question', 'auction:cards': 'Clues of the older Auction; the one people play shows none',
  'football-grid:boards': 'Boards are scored from how players do on them',
};

/**
 * Games the Play page does not show (owner, 27 December 2026): nobody works on them and no AI is paid for them. Under each the
 * questions only it asks: `lists` as game:shelf, `duels` of the friend duels, `types` of the Daily Challenges. The partner's
 * games are not meant. To bring a game back, take its line out.
 */
export const OFF_PLAY: Readonly<Record<string, { lists?: string[]; duels?: string[]; types?: string[] }>> = {
  'Squad Spin': { lists: ['squad-spin:spins'] },
  'Free Kicks': {},
  'True or False': { types: ['true_false'] },
  'Road to Goal': {},
  'Trivia Mines': {},
  'Higher or Lower': { types: ['high_low'] },
  Imposter: { types: ['imposter_multi_select'] },
  'Football Logic': { types: ['football_logic'] },
  'Last Answer Standing': { duels: ['ultimo'] },
};
