import { sql, type TransactionSql } from '../../db/index.js';
import { DAILY_RUN_TABLES, MAX_FAVOURITES } from './play.games.js';

let presentTables: Promise<string[]> | null = null;
/** The daily run tables this database has (an environment can lack a newer game's). Read once per process. */
function dailyRunTables(): Promise<string[]> {
  presentTables ??= sql<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ANY(${Object.keys(DAILY_RUN_TABLES)}::text[])
      AND column_name IN ('user_id', 'day', 'done')
    GROUP BY table_name HAVING count(DISTINCT column_name) = 3`
    .then((rows) => rows.map((row) => row.table_name).sort())
    .catch((error: unknown) => {
      presentTables = null;
      throw error;
    });
  return presentTables;
}
export const resetPlayRepoForTests = (): void => {
  presentTables = null;
};

export const playRepo = {
  async favourites(userId: string): Promise<{ games: string[]; updatedAt: Date | null }> {
    const [row] = await sql<Array<{ updated_at: Date; games: string[] }>>`
      SELECT l.updated_at, coalesce(array_agg(g.game ORDER BY g.position) FILTER (WHERE g.game IS NOT NULL), '{}') AS games
      FROM user_favourite_lists l
      LEFT JOIN user_favourite_games g ON g.user_id = l.user_id
      WHERE l.user_id = ${userId}
      GROUP BY l.updated_at`;
    return row ? { games: row.games, updatedAt: row.updated_at } : { games: [], updatedAt: null };
  },

  /**
   * Replaces the member's list whole. The list row is locked first, so concurrent saves queue and the last one wins.
   * `onlyIfNew`: nothing is written when the member already saved a list (null comes back). `keep`: hidden games the
   * member could not see in the list they edited; a stored pin of one moves to the end while there is room.
   */
  async replaceFavourites(userId: string, games: readonly string[], opts: { onlyIfNew?: boolean; keep?: readonly string[] } = {}): Promise<Date | null> {
    return sql.begin(async (raw: TransactionSql) => {
      const q = raw as unknown as typeof sql;
      const [list] = opts.onlyIfNew
        ? await q<Array<{ updated_at: Date }>>`
          INSERT INTO user_favourite_lists (user_id, updated_at) VALUES (${userId}, clock_timestamp())
          ON CONFLICT (user_id) DO NOTHING
          RETURNING updated_at`
        : await q<Array<{ updated_at: Date }>>`
          INSERT INTO user_favourite_lists (user_id, updated_at) VALUES (${userId}, clock_timestamp())
          ON CONFLICT (user_id) DO UPDATE SET updated_at = clock_timestamp()
          RETURNING updated_at`;
      if (!list) return null;
      const removed = await q<Array<{ game: string }>>`DELETE FROM user_favourite_games WHERE user_id = ${userId} RETURNING game`;
      const hidden = removed.map((row) => row.game).filter((game) => opts.keep?.includes(game) && !games.includes(game));
      const next = [...games, ...hidden].slice(0, MAX_FAVOURITES);
      if (next.length) {
        await q`
          INSERT INTO user_favourite_games (user_id, game, position, updated_at)
          SELECT ${userId}, t.game, (t.ord - 1)::int, ${list.updated_at}
          FROM unnest(${next}::text[]) WITH ORDINALITY AS t(game, ord)`;
      }
      return list.updated_at;
    });
  },

  /** The card slugs of the daily run games the member finished on `day`: one EXISTS per table, each on (user_id, day). */
  async doneOn(userId: string, day: string): Promise<string[]> {
    const tables = await dailyRunTables();
    if (!tables.length) return [];
    const parts = tables.map((table) => sql`
      SELECT ${DAILY_RUN_TABLES[table]!}::text AS game
      WHERE EXISTS (SELECT 1 FROM ${sql(table)} r WHERE r.user_id = ${userId} AND r.day = ${day}::date AND r.done)`);
    const union = parts.slice(1).reduce((query, part) => sql`${query} UNION ${part}`, parts[0]!);
    const rows = await sql<Array<{ game: string }>>`${union}`;
    return [...new Set(rows.map((row) => row.game))].sort();
  },

  /** Guess the Goal: the goals the member started on `day` in `zone`, and how many of them are still open. */
  async goalsOn(userId: string, day: string, zone: string): Promise<{ started: number; open: number }> {
    const [row] = await sql<Array<{ started: number; open: number }>>`
      SELECT count(*)::int AS started, (count(*) FILTER (WHERE state IN ('active', 'guessed')))::int AS open
      FROM guess_the_goal_sessions
      WHERE user_id = ${userId} AND (started_at AT TIME ZONE ${zone})::date = ${day}::date`;
    return row ?? { started: 0, open: 0 };
  },
};
