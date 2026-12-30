import { getOrLoadJson } from '../../core/json-cache.js';
import { sql } from '../../db/index.js';

// The alias table only changes with a migration; ten minutes keeps reads off Postgres. Raise the version with every
// migration that changes it: the new server then never reads the list from before.
const ALIASES_CACHE_KEY = 'leaderboard:club-aliases:v2';
const ALIASES_CACHE_TTL_SECONDS = 600;
const LOCAL_TTL_MS = 60_000;

/** Boards that became another club's board; web pages, phone apps and links from before still ask for them. */
const MOVED: Record<string, string> = {
  'wl-el-mokawloon': 'wl-al-mokawloon',
  'wl-bordeaux-b': 'fc-girondins-de-bordeaux',
};

let local: { at: number; aliases: Map<string, string>; clubs: Set<string> } | null = null;

async function load() {
  if (local && Date.now() - local.at < LOCAL_TTL_MS) return local;
  const rows = await getOrLoadJson(ALIASES_CACHE_KEY, ALIASES_CACHE_TTL_SECONDS, () =>
    sql<{ alias: string; club_id: string }[]>`SELECT alias, club_id FROM leaderboard_club_aliases`
      .then((result) => result.map((row) => [row.alias, row.club_id] as [string, string])),
  );
  local = { at: Date.now(), aliases: new Map(rows), clubs: new Set(rows.map(([, club]) => club)) };
  return local;
}

/** Canonical club ids for the free-text `users.favorite_club`. */
export const leaderboardClubs = {
  async resolve(favoriteClub: string | null | undefined): Promise<string | null> {
    const alias = favoriteClub?.trim().toLowerCase();
    if (!alias) return null;
    return (await load()).aliases.get(alias) ?? null;
  },

  /** The board a club id asks for; null for a club without one. */
  async board(clubId: string): Promise<string | null> {
    const club = Object.hasOwn(MOVED, clubId) ? MOVED[clubId] : clubId;
    return (await load()).clubs.has(club) ? club : null;
  },

  /** Full `alias -> club_id` map from `leaderboard_club_aliases` (reuses the cached table unless a caller transaction `db` is given). */
  async aliasMap(db?: typeof sql): Promise<ReadonlyMap<string, string>> {
    if (!db || db === sql) return (await load()).aliases;
    const rows = await db<{ alias: string; club_id: string }[]>`SELECT alias, club_id FROM leaderboard_club_aliases`;
    return new Map(rows.map((row) => [row.alias.trim().toLowerCase(), row.club_id]));
  },

  /** Test hook: forget the in-process copy. */
  resetForTests() {
    local = null;
  },
};
