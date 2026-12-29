import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import '../setup.js';

const rows = vi.hoisted(() => ({ aliases: [] as { alias: string; club_id: string }[] }));
vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => rows.aliases) }));
vi.mock('../../src/core/json-cache.js', () => ({
  getOrLoadJson: vi.fn(async (_key: string, _ttl: number, load: () => Promise<unknown>) => load()),
}));

const { leaderboardClubs } = await import('../../src/modules/leaderboards/leaderboard-clubs.js');

/** The table as the two migrations leave it. */
function migrated() {
  const table = new Map<string, string>();
  for (const file of ['20261018120000_leaderboard_club_aliases.sql', '20261230100000_leaderboard_fan_club_aliases.sql']) {
    const text = readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8');
    for (const [, alias, club] of text.matchAll(/^\s*\('((?:[^']|'')+)',\s*'([a-z0-9-]+)'\)/gm)) {
      const name = alias.replaceAll("''", "'");
      if (!table.has(name)) table.set(name, club);
    }
    for (const [, club, alias] of text.matchAll(/^UPDATE .* SET club_id = '([^']+)' WHERE alias = '([^']+)';/gm)) table.set(alias, club);
  }
  return [...table].map(([alias, club_id]) => ({ alias, club_id }));
}

describe('leaderboard clubs', () => {
  beforeEach(() => {
    rows.aliases = migrated();
    leaderboardClubs.resetForTests();
  });

  it('gives one club one board, whichever of its names a player saved', async () => {
    for (const name of ['Al Mokawloon', 'El Mokawloon', 'Al Mokawloon Al Arab']) expect(await leaderboardClubs.resolve(name)).toBe('wl-al-mokawloon');
    for (const name of ['Brescia', 'Union Brescia']) expect(await leaderboardClubs.resolve(name)).toBe('wl-brescia');
    expect(await leaderboardClubs.resolve('Bordeaux B')).toBe(await leaderboardClubs.resolve('Bordeaux'));
  });

  it('still opens a board under its id from before', async () => {
    expect(await leaderboardClubs.board('wl-el-mokawloon')).toBe('wl-al-mokawloon');
    expect(await leaderboardClubs.board('wl-bordeaux-b')).toBe('fc-girondins-de-bordeaux');
    expect(await leaderboardClubs.board('wl-al-mokawloon')).toBe('wl-al-mokawloon');
    expect(await leaderboardClubs.board('nobody')).toBeNull();
    expect(await leaderboardClubs.board('constructor')).toBeNull();
  });
});
