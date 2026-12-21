/**
 * The game a reward finish belongs to, for badges that count games or days per game (Mastery, All-Rounder, Utility
 * Player). Producers write different keys for one game (`ranked:tenable`, `tenable_daily`, `tenable`; `tic_tac_toe` and
 * `ranked:football_grid`), and one key per classic Daily Challenge type (`dc:<type>`), which together are one game.
 * Coin-stake games never count (as for XP). Null: not a game for badges.
 */

const ALIASES: Readonly<Record<string, string>> = {
  tic_tac_toe: 'football_grid',
  tenable_daily: 'tenable',
  darts501_daily: 'darts501',
  codenames_daily: 'codenames',
};

const STAKE_GAMES: ReadonlySet<string> = new Set(['squad_spin', 'road_to_goal', 'free_kicks', 'trivia_mines']);

export const CLASSIC_DAILIES_GAME = 'daily_challenges';

export function canonicalGame(rawKey: string): string | null {
  let key = rawKey.startsWith('ranked:') ? rawKey.slice('ranked:'.length) : rawKey;
  if (key.startsWith('dc:')) return CLASSIC_DAILIES_GAME;
  key = ALIASES[key] ?? key;
  if (!key || STAKE_GAMES.has(key)) return null;
  return key;
}

/** Distinct local days per canonical game, from rows of (raw key, local day). */
export function daysPerGame(rows: ReadonlyArray<{ game_key: string; local_day: string }>): Map<string, number> {
  const days = new Map<string, Set<string>>();
  for (const r of rows) {
    const game = canonicalGame(r.game_key);
    if (!game) continue;
    let set = days.get(game);
    if (!set) days.set(game, (set = new Set()));
    set.add(r.local_day);
  }
  return new Map([...days].map(([game, set]) => [game, set.size]));
}
