import { config } from '../../core/config.js';
import { byNewGame, newGameKeys } from '../games/new-games.js';

/**
 * The games a Play page card can stand for, by the web's card slug (web `features/play/playCatalog.ts` daily + coin
 * rows, `season3Cards.ts` ONLINE_MODE_SLUG, the Season 3 page cards). Favourites accept only these. A new Play page card
 * needs its slug here too, or saving a list that pins it is refused.
 */
export const PLAY_GAME_SLUGS: ReadonlySet<string> = new Set([
  // Online cards
  'match', 'friendly', 'mini-football-grid', 'auction', 'football-codenames',
  // Season 3 page cards
  'football-treble', 'football-chess',
  // Daily row
  'sky-shot', 'football-draft', 'football-darts-501', 'conexiones-futboleras', 'tenable', 'minuto', 'shared-player', 'name-chain',
  'football-horserace', 'dato-falso-futbolero', 'buscaminas', 'pistas', 'daily-moneyDrop', 'daily-countdown',
  'daily-careerPath', 'daily-cardDetective', 'lab-missing-xi', 'daily-passChain', 'mini-guess-the-goal',
  'daily-statSniper', 'daily-trueFalse',
  // Coin row
  'mini-final-third', 'mini-squad-spin',
  ...newGameKeys,
]);

/** Hidden games: a pin is refused and not handed back while the game's switch is off; one already stored stays. */
export const hiddenPlayGames = (): string[] => (config.SEASON3_FOOTBALL_CHESS_ENABLED ? [] : ['football-chess']);
export const isPlayGame = (slug: string): boolean => PLAY_GAME_SLUGS.has(slug) && !hiddenPlayGames().includes(slug);

export const MAX_FAVOURITES = 30;

/**
 * The daily games kept in a run table per member and day (the shared daily engine and its siblings), by the card slug
 * the web shows them under. Every one of them uses the Buenos Aires release day (`daily.calendar.ts` releaseDay), so
 * "done today" is a finished run on that day. The classic Daily Challenges are not here: the web reads their own
 * summary.
 */
export const DAILY_RUN_TABLES: Readonly<Record<string, string>> = {
  tenable_runs: 'tenable',
  conexiones_runs: 'conexiones-futboleras',
  darts501_runs: 'football-darts-501',
  grid_daily_runs: 'mini-football-grid',
  pistas_runs: 'pistas',
  shared_player_runs: 'shared-player',
  football_race_runs: 'football-horserace',
  codenames_runs: 'football-codenames',
  dato_falso_runs: 'dato-falso-futbolero',
  name_chain_runs: 'name-chain',
  minuto_runs: 'minuto',
  ultimo_runs: 'ultimo',
  buscaminas_runs: 'buscaminas',
  draft_runs_budget: 'football-draft',
  draft_runs_classic: 'football-draft',
  draft_runs_knowledge: 'football-draft',
  ...byNewGame((g) => g.key, (g) => g.runs),
};

/** Guess the Goal's card: not a run table but a number of goals a day, on its own day (Georgia's, `GGT_DAY_TIMEZONE`). */
export const GUESS_THE_GOAL_SLUG = 'mini-guess-the-goal';
