import { byNewGame } from '../games/new-games.js';

/**
 * The canonical game manifest (docs/season3/PROGRESSION-SYSTEM.md §3.6, R22): every reward-finish producer's
 * (source, game key) → the canonical game, its mode, its length class and its participation rule. Season XP reads a
 * finish only through here; a producer that is not listed earns no XP (stake games are never listed).
 *
 * Canonical ids follow the badges module (badges.games.ts), so Mastery and the Road count the same games.
 */

export type GameMode = 'ranked' | 'daily' | 'free' | 'online';
/** short: about 30–60 s a finish (half finish XP); standard and long earn full finish XP. */
export type LengthClass = 'short' | 'standard' | 'long';
/**
 * How the producer proves the finish was played before it reaches the rewards (rewards.service drops it otherwise):
 * rank_verdict = the rank settlement's participation verdict; game_rule = the game's own rule (moves, answers,
 * walk-outs); min_play = the server-issued start and the game's minimum play time.
 */
export type ParticipationRule = 'rank_verdict' | 'game_rule' | 'min_play';

export interface ManifestEntry {
  game: string;
  mode: GameMode;
  length: LengthClass;
  participation: ParticipationRule;
}

/** Ranked games (rank.games.ts RANKED_GAMES) → canonical game. */
export const RANKED_GAME_KEYS: Readonly<Record<string, string>> = {
  tenable: 'tenable',
  shared_player: 'shared_player',
  draft: 'draft',
  aproximado: 'aproximado',
  name_chain: 'name_chain',
  conexiones: 'conexiones',
  football_race: 'football_race',
  pistas: 'pistas',
  ultimo: 'ultimo',
  dato_falso: 'dato_falso',
  buscaminas: 'buscaminas',
  minuto: 'minuto',
  countdown: 'countdown',
  career_path: 'career_path',
  darts501: 'darts501',
  zone_match: 'zone_match',
  football_grid: 'football_grid',
  auction: 'auction',
};

export const RANKED_SOURCES: ReadonlySet<string> = new Set(['rank:room', 'rank:grid', 'rank:zone', 'rank:auction']);

/** The shared daily framework: its finish source equals its game key (the daily engine's `rewards.game`). */
export const DAILY_GAME_KEYS: Readonly<Record<string, string>> = {
  darts501_daily: 'darts501',
  tenable_daily: 'tenable',
  conexiones: 'conexiones',
  grid_daily: 'grid_daily',
  minuto: 'minuto',
  shared_player: 'shared_player',
  pistas: 'pistas',
  football_race: 'football_race',
  ultimo: 'ultimo',
  codenames_daily: 'codenames',
  dato_falso: 'dato_falso',
  name_chain: 'name_chain',
  ...byNewGame((g) => g.id, (g) => g.id),
};

export const DRAFT_DAILY_SOURCES: ReadonlySet<string> = new Set(['draft_classic', 'draft_knowledge', 'draft_budget']);

/** The verified classic Daily Challenges (daily-challenges.types.ts), one game together. */
export const CLASSIC_DAILY_TYPES: ReadonlySet<string> = new Set([
  'moneyDrop', 'trueFalse', 'clues', 'countdown', 'putInOrder', 'imposter', 'careerPath', 'highLow', 'footballLogic',
  'fifaCards', 'cardDetective', 'missingXi', 'passChain', 'statSniper',
]);

const entry = (game: string, mode: GameMode, length: LengthClass, participation: ParticipationRule): ManifestEntry => ({ game, mode, length, participation });

/** Producers with their own fixed (source, game key). */
const FIXED: Readonly<Record<string, ManifestEntry>> = {
  'auction|auction': entry('auction', 'online', 'long', 'game_rule'),
  'ttt|tic_tac_toe': entry('football_grid', 'online', 'long', 'game_rule'),
  'ggt|guess_the_goal': entry('guess_the_goal', 'free', 'short', 'min_play'),
  'draft_free|draft': entry('draft', 'free', 'short', 'min_play'),
  'buscaminas|buscaminas': entry('buscaminas', 'daily', 'standard', 'min_play'),
};

/** The manifest entry of a recorded finish, or null (no XP). */
export function manifestEntry(source: string, gameKey: string): ManifestEntry | null {
  const fixed = FIXED[`${source}|${gameKey}`];
  if (fixed) return fixed;
  if (RANKED_SOURCES.has(source) && gameKey.startsWith('ranked:')) {
    const game = RANKED_GAME_KEYS[gameKey.slice('ranked:'.length)];
    return game ? entry(game, 'ranked', 'long', 'rank_verdict') : null;
  }
  if (source === 'daily_challenge' && gameKey.startsWith('dc:')) {
    return CLASSIC_DAILY_TYPES.has(gameKey.slice(3)) ? entry('daily_challenges', 'daily', 'standard', 'min_play') : null;
  }
  if (DRAFT_DAILY_SOURCES.has(source) && gameKey === 'draft') return entry('draft', 'daily', 'standard', 'game_rule');
  if (source === gameKey && DAILY_GAME_KEYS[gameKey]) return entry(DAILY_GAME_KEYS[gameKey]!, 'daily', 'standard', 'game_rule');
  return null;
}

/** Every listed (source, game key) pair, for tests and the back-credit report. */
export function manifestPairs(): Array<{ source: string; gameKey: string }> {
  return [
    ...Object.keys(FIXED).map((k) => ({ source: k.split('|')[0]!, gameKey: k.split('|')[1]! })),
    ...[...RANKED_SOURCES].flatMap((source) => Object.keys(RANKED_GAME_KEYS).map((key) => ({ source, gameKey: `ranked:${key}` }))),
    ...[...CLASSIC_DAILY_TYPES].map((type) => ({ source: 'daily_challenge', gameKey: `dc:${type}` })),
    ...[...DRAFT_DAILY_SOURCES].map((source) => ({ source, gameKey: 'draft' })),
    ...Object.keys(DAILY_GAME_KEYS).map((key) => ({ source: key, gameKey: key })),
  ];
}
