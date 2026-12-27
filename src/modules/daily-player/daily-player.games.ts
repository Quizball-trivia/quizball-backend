import type { GamePlayer } from './daily-player.sheet.js';
import { CHOICE_DAILIES } from './players/choice-daily.js';
import { CLASSIC_DAILIES } from './players/classic-daily.js';
import { dailyGrid, gridBoards } from './players/grid.js';
import { playPage } from './players/play-page.js';
import { kickOff, ROOM_PLAYERS } from './players/rooms.js';
import { SOLO_AND_LIVE } from './players/solo-and-live.js';
import { roomStock } from './players/stock.js';
import { twoLists } from './players/two-lists.js';
import { TYPED_DAILIES } from './players/typed-daily.js';

/** Every game this program plays. A new Play page game needs a player here, or a reason in NOT_PLAYED (a test asks). */
export const DAILY_PLAYERS: readonly GamePlayer[] = [playPage((names) => notCovered(names)), dailyGrid, gridBoards, ...TYPED_DAILIES, ...CHOICE_DAILIES, ...CLASSIC_DAILIES, kickOff, ...ROOM_PLAYERS, ...SOLO_AND_LIVE, roomStock, twoLists()];

const OFF_THE_PAGE = 'Not on the Play page (owner, 27 December 2026: no work for games that are not)';
/** Play page cards, HQ games and daily calendars nobody plays here, each with why. */
export const NOT_PLAYED: Readonly<Record<string, string>> = {
  'football-chess': 'Hidden, and it has no stored content of its own: it asks the questions Kick Off asks',
  'mini-final-third': OFF_THE_PAGE, 'free-kicks': OFF_THE_PAGE,
  'mini-squad-spin': OFF_THE_PAGE, 'squad-spin': OFF_THE_PAGE,
  'daily-trueFalse': OFF_THE_PAGE,
  ultimo: OFF_THE_PAGE,
  'road-to-goal': OFF_THE_PAGE, 'trivia-mines': OFF_THE_PAGE,
  'daily-challenges': 'Its games are played one by one (Money Drop, Countdown, Career Path, Card Detective, Missing XI, Pass Chain, Aproximado)',
  'party-quiz': 'It asks the published four-option questions, which Money Drop is played with',
  duels: 'The same days and stock as the daily games and their online matches',
  'football-grid': 'Played as Tic Tac Toe (online boards)',
  'partner-games': 'Not ours to show: the partner\'s own site',
};

/** Of these names, the ones no player covers and no reason excuses. */
export function notCovered(names: Iterable<string>): string[] {
  const covered = new Set(DAILY_PLAYERS.flatMap((p) => p.covers));
  return [...new Set(names)].filter((name) => !covered.has(name) && !NOT_PLAYED[name]);
}
