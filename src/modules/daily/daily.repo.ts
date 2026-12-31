import { portraitBalls } from '../badges/badges.flair.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import { normalizeSupportedCountryCode } from '../../core/country.js';
import { parseStoredAvatarCustomization } from '../users/avatar-customization.js';
import type { AvatarCustomization } from '../users/avatar-customization.js';

// A real server-side bound (SET LOCAL inside the transaction: the pooler drops startup timeouts), shorter than the
// cache's abandon age, so a public board query can never hold a connection indefinitely.
const LEADERBOARD_STATEMENT_MS = 4_000;

const exec = (tx: TransactionSql): typeof sql => tx as unknown as typeof sql;

/** Column -> value: the part of a table one daily owns, when several share it (a country's days, the runs of one country). */
export type DailyScope = Readonly<Record<string, string>>;
export interface DailyScopes { runs?: DailyScope; days?: DailyScope }

/** The scope as SQL text on one table alias. Fixed configuration (checked here), never input. */
function scopeSql(scope: DailyScope | undefined): (alias?: string) => string {
  const parts = Object.entries(scope ?? {});
  for (const [column, value] of parts) if (!/^[a-z][a-z0-9_]*$/.test(column) || !/^[a-z0-9-]*$/.test(value)) throw new Error(`Bad scope: ${column}`);
  return (alias) => parts.map(([column, value]) => ` AND ${alias ? `${alias}.` : ''}${column} = '${value}'`).join('');
}

/**
 * One round trip for daily moves. Table names and the projection are fixed repo constants.
 * The day lock feeds the join, so FOR UPDATE can only lock the run after the day (seed order).
 * A missing day returns a null version. The outer projection reads time after any lock wait.
 */
export function createDailyMoveLock<Raw, Row>(
  RUNS: string, DAYS: string, RUN_COLUMNS: string, toRow: (row: Raw) => Row | null, scope: DailyScopes = {},
) {
  const ofRuns = scopeSql(scope.runs);
  const ofDays = scopeSql(scope.days);
  return async (tx: TransactionSql, id: string) => {
    const q = exec(tx);
    const [result] = await q<Array<Raw & { day_version: string | null; move_ms: number }>>`
      WITH locked_day AS MATERIALIZED (
        SELECT content_version AS day_version FROM ${q.unsafe(DAYS)}
        WHERE day = (SELECT day FROM ${q.unsafe(RUNS)} WHERE id = ${id}${q.unsafe(ofRuns())})${q.unsafe(ofDays())}
        FOR SHARE
      ), locked_run AS MATERIALIZED (
        SELECT r.*, d.day_version FROM ${q.unsafe(RUNS)} r
        LEFT JOIN locked_day d ON true
        WHERE r.id = ${id}${q.unsafe(ofRuns('r'))} FOR UPDATE OF r
      )
      SELECT ${q.unsafe(RUN_COLUMNS)}, day_version, (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS move_ms
      FROM locked_run
    `;
    if (!result) return null;
    const { day_version, move_ms } = result;
    return { row: toRow(result)!, dayVersion: day_version === null ? null : Number(day_version), at: Number(move_ms) };
  };
}

/** Who is playing: a signed-in member or a guest session. */
export type DailyPlayer = { kind: 'member'; userId: string } | { kind: 'guest'; guestId: string };

/** The columns every daily game's runs table has; `stat` is the game's second board column (solved, answers). */
export interface DailyRunRowBase<State> {
  id: string;
  user_id: string | null;
  guest_id: string | null;
  day: string;
  ranked: boolean;
  content_version: number;
  state: State;
  state_version: number;
  done: boolean;
  score: number | null;
  completed_at: Date | null;
  closes_at: Date;
  /** The database clock has passed closes_at (evaluated when the row was read or written). */
  closed: boolean;
  /** When the run was started (the server-issued attempt). */
  created_at?: Date;
}

export interface DailyBoardEntryBase {
  ballId?: string;
  rank: number;
  userId: string;
  username: string;
  avatarUrl: string | null;
  avatarCustomization: AvatarCustomization | null;
  country: string | null;
  tier: string | null;
  score: number;
}

export interface DailyTables {
  runs: string;
  days: string;
  /** The days table's content column (rounds, categories). */
  payload: string;
  /** The runs table's second board column (solved, answers); returned under the same name. */
  stat: string;
}

/**
 * One daily game's runs and days tables. Table and column names are fixed configuration (checked below), never
 * input, so they are inlined as SQL text.
 *
 * `closed` is the database clock against the row's closes_at (Buenos Aires midnight ending its day), evaluated
 * when the row is read or written: the same boundary as the ranked write fence, so an answer is never disclosed
 * while a ranked write for that day can still land.
 */
export function createDailyRunsRepo<State, Row extends DailyRunRowBase<State>, Entry extends DailyBoardEntryBase, DayRow>(
  t: DailyTables,
  /**
   * statTiebreak: equal scores rank by the board stat (higher first; lower first with statOrder 'asc', e.g. seconds
   * taken) before the finish time.
   * openClockIndex: the runs table has an index of open clocks, ((state->>'dl')::float8) WHERE NOT done AND
   * state->>'open' = 'true'; the settle sweep then reads only the clocks that ran out, however many unfinished runs
   * the table has collected.
   * boardPartition: a state key whose value splits the board (runs only rank against runs of the same value; a missing
   * key is the empty partition). Name Chain splits by alphabet.
   * scope: every query sees only the runs and days with these values.
   * payloadAs: the name the game reads the content under, when a shared table calls it something else.
   */
  opts: {
    statTiebreak?: boolean; statOrder?: 'asc' | 'desc'; openClockIndex?: boolean; boardPartition?: string;
    scope?: DailyScopes; payloadAs?: string;
  } = {},
) {
  for (const name of [...Object.values(t), opts.payloadAs ?? t.payload]) if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`Bad table config: ${name}`);
  const RUNS = t.runs;
  const DAYS = t.days;
  const STAT = t.stat;
  const tiebreak = opts.statTiebreak === true;
  const ofRuns = scopeSql(opts.scope?.runs);
  const ofDays = scopeSql(opts.scope?.days);
  const scopeColumns = Object.keys(opts.scope?.runs ?? {}).map((column) => `, ${column}`).join('');
  const scopeValues = Object.values(opts.scope?.runs ?? {}).map((value) => `, '${value}'`).join('');
  const named = (column: string, as: string | undefined) => (as && as !== column ? `${column} AS ${as}` : column);
  const STAT_DIR = opts.statOrder === 'asc' ? 'ASC' : 'DESC';
  const STAT_BEATS = opts.statOrder === 'asc' ? '<' : '>';
  if (opts.boardPartition !== undefined && !/^[a-z]+$/.test(opts.boardPartition)) throw new Error(`Bad board partition: ${opts.boardPartition}`);
  const partitionOf = (alias: string) => `coalesce(${alias}.state->>'${opts.boardPartition}', '')`;
  const RUN_COLUMNS = `id, user_id, guest_id, day::text AS day, ranked, content_version, state, state_version, done, score, ${STAT},
  created_at, completed_at, closes_at, clock_timestamp() >= closes_at AS closed`;

  type RawRow = Omit<Row, 'content_version'> & { content_version: string | number };
  // content_version is bigint (a content hash); postgres.js returns int8 as a string.
  const toRow = (row: RawRow | undefined): Row | null => (row ? ({ ...row, content_version: Number(row.content_version) } as Row) : null);

  type RawEntry = Omit<Entry, 'avatarCustomization'> & { avatarCustomization: unknown };
  const toEntry = (row: RawEntry): Entry => ({
    ...row,
    avatarCustomization: parseStoredAvatarCustomization(row.avatarCustomization),
    country: normalizeSupportedCountryCode(row.country),
    tier: row.tier ?? null,
  }) as Entry;

  const ownedBy = (q: typeof sql, player: DailyPlayer) =>
    player.kind === 'member' ? q`user_id = ${player.userId}` : q`guest_id = ${player.guestId}`;

  return {
    withTx<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
      return sql.begin((tx) => fn(tx)) as Promise<T>;
    },

    /** Null when the player already has a run for this day (one run per member or guest session per day). */
    async insertRun(
      tx: TransactionSql,
      data: { id: string; player: DailyPlayer; day: string; ranked: boolean; contentVersion: number; state: State; closesAt: Date },
    ): Promise<Row | null> {
      const q = exec(tx);
      const userId = data.player.kind === 'member' ? data.player.userId : null;
      const guestId = data.player.kind === 'guest' ? data.player.guestId : null;
      const [row] = await q<RawRow[]>`
      INSERT INTO ${q.unsafe(RUNS)} (id, user_id, guest_id, day, ranked, content_version, state, state_version, closes_at${q.unsafe(scopeColumns)})
      VALUES (${data.id}, ${userId}, ${guestId}, ${data.day}, ${data.ranked}, ${data.contentVersion}, ${q.json(data.state as never)}, 0, ${data.closesAt}${q.unsafe(scopeValues)})
      ON CONFLICT DO NOTHING
      RETURNING ${q.unsafe(RUN_COLUMNS)}
    `;
      return toRow(row);
    },

    async lockOwnRun(tx: TransactionSql, player: DailyPlayer, day: string): Promise<Row | null> {
      const q = exec(tx);
      const [row] = await q<RawRow[]>`
      SELECT ${q.unsafe(RUN_COLUMNS)} FROM ${q.unsafe(RUNS)} WHERE ${ownedBy(q, player)} AND day = ${day}${q.unsafe(ofRuns())} FOR UPDATE
    `;
      return toRow(row);
    },

    /** The run's day, unlocked: a move share-locks the day before it locks the run, the order a seed correction takes. */
    async runDay(tx: TransactionSql, id: string): Promise<string | null> {
      const q = exec(tx);
      const [row] = await q<Array<{ day: string }>>`SELECT day::text AS day FROM ${q.unsafe(RUNS)} WHERE id = ${id}${q.unsafe(ofRuns())}`;
      return row?.day ?? null;
    },

    lockMove: createDailyMoveLock<RawRow, Row>(RUNS, DAYS, RUN_COLUMNS, toRow, opts.scope),

    async lockRun(tx: TransactionSql, id: string): Promise<Row | null> {
      const q = exec(tx);
      const [row] = await q<RawRow[]>`SELECT ${q.unsafe(RUN_COLUMNS)} FROM ${q.unsafe(RUNS)} WHERE id = ${id}${q.unsafe(ofRuns())} FOR UPDATE`;
      return toRow(row);
    },

    async getRun(player: DailyPlayer, day: string): Promise<Row | null> {
      const [row] = await sql<RawRow[]>`
      SELECT ${sql.unsafe(RUN_COLUMNS)} FROM ${sql.unsafe(RUNS)} WHERE ${ownedBy(sql, player)} AND day = ${day}${sql.unsafe(ofRuns())}
    `;
      return toRow(row);
    },

    /**
     * The day's content version as stored, share-locked until the transaction ends: a seed changing the day takes
     * FOR UPDATE on the row, so it waits for this run's write and this read waits for its commit (then sees the new
     * version). Null when the day is not stored.
     */
    async lockDay(tx: TransactionSql, day: string): Promise<number | null> {
      const q = exec(tx);
      const [row] = await q<Array<{ content_version: string }>>`SELECT content_version FROM ${q.unsafe(DAYS)} WHERE day = ${day}${q.unsafe(ofDays())} FOR SHARE`;
      return row ? Number(row.content_version) : null;
    },

    /** Asked while `lockDay` holds the row, so taking a day out and starting it wait for each other. Only the countries' days can be taken out. */
    ...(opts.scope?.days && {
      async takenOut(tx: TransactionSql, day: string): Promise<boolean> {
        const q = exec(tx);
        const [row] = await q<Array<{ out: boolean }>>`SELECT out_at IS NOT NULL AS out FROM ${q.unsafe(DAYS)} WHERE day = ${day}${q.unsafe(ofDays())}`;
        return row?.out === true;
      },
    }),

    /** Plain read, to tell why a run UPDATE matched no row. */
    async dayVersion(tx: TransactionSql, day: string): Promise<number | null> {
      const q = exec(tx);
      const [row] = await q<Array<{ content_version: string }>>`SELECT content_version FROM ${q.unsafe(DAYS)} WHERE day = ${day}${q.unsafe(ofDays())}`;
      return row ? Number(row.content_version) : null;
    },

    /**
     * Null when the row is ranked and its day closed (closes_at, Buenos Aires midnight) before this statement ran,
     * or when the day's stored content version is no longer the run's (a correction). clock_timestamp(), not now():
     * now() is the transaction start, so a request that began before midnight and waited on the row lock would
     * still pass. Unranked runs never close.
     */
    async saveState(
      tx: TransactionSql,
      id: string,
      data: { state: State; stateVersion: number; contentVersion: number; completion: { score: number; stat: number } | null },
      /**
       * A write that only records what the clock already decided (a category lost to time) at `settledAt`: a ranked
       * run that settled before its day closed is still written after the close. For a player's move only when an
       * earlier write already took it in at that instant (an answer waiting for its verdict).
       */
      settledAt?: Date,
    ): Promise<Row | null> {
      const q = exec(tx);
      const c = data.completion;
      const settledInTime = settledAt ? q` OR ${settledAt} < closes_at` : q.unsafe('');
      const [row] = await q<RawRow[]>`
      UPDATE ${q.unsafe(RUNS)}
      SET state = ${q.json(data.state as never)}, state_version = ${data.stateVersion}, content_version = ${data.contentVersion},
          done = ${c !== null}, score = ${c?.score ?? null}, ${q.unsafe(t.stat)} = ${c?.stat ?? null},
          completed_at = CASE WHEN ${c !== null} THEN ${settledAt ? q`${settledAt}::timestamptz` : q.unsafe('clock_timestamp()')} END
      WHERE id = ${id} AND (NOT ranked OR clock_timestamp() < closes_at${settledInTime})
        AND EXISTS (SELECT 1 FROM ${q.unsafe(DAYS)} d WHERE d.day = ${q.unsafe(RUNS)}.day AND d.content_version = ${data.contentVersion}${q.unsafe(ofDays('d'))})
      RETURNING ${q.unsafe(RUN_COLUMNS)}
    `;
      return toRow(row);
    },

    /** The database clock (ms), for games whose moves are timed: every replica then reads the same clock. */
    async clock(tx?: TransactionSql): Promise<number> {
      const q = tx ? exec(tx) : sql;
      const [row] = await q<Array<{ ms: number }>>`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`;
      return Number(row.ms);
    },

    /**
     * Unfinished runs whose open clock ran out (dl + grace before `nowMs`) that a settle can write: on their day's
     * stored content, and unranked or settled before their day closed (the rest are unranked and settled by /start).
     * Oldest first, so a batch always moves on.
     */
    async overdueRuns(nowMs: number, graceMs: number, limit: number): Promise<string[]> {
      if (opts.openClockIndex) {
        // The same runs as below, asked the way the open-clock index answers: the deadline alone on one side.
        const due = await sql<Array<{ id: string }>>`
        SELECT r.id FROM ${sql.unsafe(RUNS)} r
        JOIN ${sql.unsafe(DAYS)} d ON d.day = r.day AND d.content_version = r.content_version${sql.unsafe(ofDays('d'))}
        WHERE NOT r.done${sql.unsafe(ofRuns('r'))} AND r.state->>'open' = 'true' AND (r.state->>'dl')::float8 < ${nowMs - graceMs}::float8
          AND (NOT r.ranked OR (r.state->>'dl')::float8 + ${graceMs} < extract(epoch FROM r.closes_at) * 1000)
        ORDER BY (r.state->>'dl')::float8
        LIMIT ${limit}
      `;
        return due.map((r) => r.id);
      }
      const rows = await sql<Array<{ id: string }>>`
      SELECT r.id FROM ${sql.unsafe(RUNS)} r
      JOIN ${sql.unsafe(DAYS)} d ON d.day = r.day AND d.content_version = r.content_version${sql.unsafe(ofDays('d'))}
      WHERE NOT r.done${sql.unsafe(ofRuns('r'))} AND r.state->>'open' = 'true' AND (r.state->>'dl')::float8 + ${graceMs} < ${nowMs}
        AND (NOT r.ranked OR (r.state->>'dl')::float8 + ${graceMs} < extract(epoch FROM r.closes_at) * 1000)
      ORDER BY r.updated_at
      LIMIT ${limit}
    `;
      return rows.map((r) => r.id);
    },

    /** An unfinished ranked run whose day has closed (by the database clock) goes on as an unranked one; null while the day is still open. */
    async unrankClosedRun(tx: TransactionSql, id: string): Promise<Row | null> {
      const q = exec(tx);
      const [row] = await q<RawRow[]>`
      UPDATE ${q.unsafe(RUNS)} SET ranked = false
      WHERE id = ${id} AND ranked AND NOT done AND clock_timestamp() >= closes_at
      RETURNING ${q.unsafe(RUN_COLUMNS)}
    `;
      return toRow(row);
    },

    /**
     * An unfinished run left on superseded content (a correction, which already unranked it) moves onto the stored
     * content with `state`; never ranked again. Null unless `contentVersion` is the stored one.
     */
    async rebaseRun(tx: TransactionSql, id: string, contentVersion: number, state: State): Promise<Row | null> {
      const q = exec(tx);
      const [row] = await q<RawRow[]>`
      UPDATE ${q.unsafe(RUNS)} SET content_version = ${contentVersion}, state = ${q.json(state as never)}, ranked = false, state_version = state_version + 1
      WHERE id = ${id} AND NOT done AND content_version <> ${contentVersion}
        AND EXISTS (SELECT 1 FROM ${q.unsafe(DAYS)} d WHERE d.day = ${q.unsafe(RUNS)}.day AND d.content_version = ${contentVersion}${q.unsafe(ofDays('d'))})
      RETURNING ${q.unsafe(RUN_COLUMNS)}
    `;
      return toRow(row);
    },

    /** The database clock has passed `closesAt`. */
    async isClosed(closesAt: Date): Promise<boolean> {
      const [row] = await sql<Array<{ closed: boolean }>>`SELECT clock_timestamp() >= ${closesAt} AS closed`;
      return row?.closed === true;
    },

    /** The member's board row; null until the ranked run is finished or when the account is not board-visible. Same eligibility as the other public boards. */
    /** With `partition`, only a run on that board (a run on the other one has no place on it). */
    async rankOf(userId: string, day: string, tx?: TransactionSql, partition?: string): Promise<Entry | null> {
      const q = tx ? exec(tx) : sql;
      const [row] = await q<RawEntry[]>`
      SELECT
        1 + (
          SELECT count(*) FROM ${q.unsafe(RUNS)} o JOIN users ou ON ou.id = o.user_id
          WHERE o.day = me.day AND o.ranked AND o.done${q.unsafe(ofRuns('o'))}
            ${q.unsafe(opts.boardPartition ? `AND ${partitionOf('o')} = ${partitionOf('me')}` : '')}
            AND ou.is_ai = false AND ou.is_guest = false AND ou.is_seed = false AND ou.is_deleted = false
            AND ou.deleted_at IS NULL AND ou.pending_deletion_at IS NULL
            AND (o.score > me.score OR (o.score = me.score AND ${tiebreak
              ? q.unsafe(`(o.${STAT} ${STAT_BEATS} me.${STAT} OR (o.${STAT} = me.${STAT} AND (o.completed_at, o.id) < (me.completed_at, me.id)))`)
              : q.unsafe('(o.completed_at, o.id) < (me.completed_at, me.id)')}))
        )::int AS rank,
        u.id AS "userId",
        COALESCE(NULLIF(u.nickname, ''), 'Player') AS "username",
        u.avatar_url AS "avatarUrl",
        u.avatar_customization AS "avatarCustomization",
        u.country,
        CASE WHEN rp.placement_status = 'placed' THEN rp.tier END AS "tier",
        me.score,
        me.${q.unsafe(t.stat)}
      FROM ${q.unsafe(RUNS)} me
      JOIN users u ON u.id = me.user_id
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      WHERE me.user_id = ${userId} AND me.day = ${day} AND me.ranked AND me.done${q.unsafe(ofRuns('me'))}
        ${opts.boardPartition && partition !== undefined ? q`AND ${q.unsafe(partitionOf('me'))} = ${partition}` : q``}
        AND u.is_ai = false AND u.is_guest = false AND u.is_seed = false AND u.is_deleted = false
        AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
    `;
      if (!row) return null;
      const entry = toEntry(row);
      // A completion transaction only reads the rank.
      if (!tx) entry.ballId = (await portraitBalls([entry.userId])).get(entry.userId);
      return entry;
    },

    /**
     * The value of `key` most runs of a day froze in their state, among those whose `where` key has `whereValue` (e.g.
     * the Russian names version of the day's Cyrillic runs); null when none did. A closed day's runs no longer change.
     */
    async commonStateValue(day: string, key: string, where?: { key: string; value: string }): Promise<string | null> {
      for (const k of [key, where?.key]) if (k !== undefined && !/^[a-z]+$/.test(k)) throw new Error(`Bad state key: ${k}`);
      const [row] = await sql<Array<{ value: string }>>`
        SELECT state->>${key} AS value FROM ${sql.unsafe(RUNS)}
        WHERE day = ${day}${sql.unsafe(ofRuns())} AND state ? ${key} ${where ? sql`AND state->>${where.key} = ${where.value}` : sql``}
          -- Only runs started while the day was live: archive plays after it closed never change the answer.
          AND created_at < closes_at
        GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1
      `;
      return row?.value ?? null;
    },

    /** Top ranked, finished runs and the player count from one snapshot. Guest and unranked runs never appear. */
    async leaderboard(day: string, limit: number, partition = ''): Promise<{ players: number; top: Entry[] }> {
      const rows = await withStatementTimeout((tx) => exec(tx)<Array<RawEntry & { players: number }>>`
      WITH eligible AS MATERIALIZED (
        SELECT r.id, r.user_id, r.score, r.${exec(tx).unsafe(t.stat)}, r.completed_at
        FROM ${exec(tx).unsafe(RUNS)} r JOIN users u ON u.id = r.user_id
        WHERE r.day = ${day} AND r.ranked AND r.done${exec(tx).unsafe(ofRuns('r'))}
          ${opts.boardPartition ? exec(tx)`AND ${exec(tx).unsafe(partitionOf('r'))} = ${partition}` : exec(tx)``}
          AND u.is_ai = false AND u.is_guest = false AND u.is_seed = false AND u.is_deleted = false
          AND u.deleted_at IS NULL AND u.pending_deletion_at IS NULL
      ), leaders AS (
        SELECT r.*, (row_number() OVER (ORDER BY r.score DESC NULLS LAST, ${exec(tx).unsafe(tiebreak ? `r.${STAT} ${STAT_DIR} NULLS LAST, ` : '')}r.completed_at ASC, r.id ASC))::int AS rank,
               (count(*) OVER ())::int AS players
        FROM eligible r
        ORDER BY r.score DESC NULLS LAST, ${exec(tx).unsafe(tiebreak ? `r.${STAT} ${STAT_DIR} NULLS LAST, ` : '')}r.completed_at ASC, r.id ASC
        LIMIT ${limit}
      )
      SELECT r.rank, r.players,
        u.id AS "userId",
        COALESCE(NULLIF(u.nickname, ''), 'Player') AS "username",
        u.avatar_url AS "avatarUrl",
        u.avatar_customization AS "avatarCustomization",
        u.country,
        CASE WHEN rp.placement_status = 'placed' THEN rp.tier END AS "tier",
        r.score,
        r.${exec(tx).unsafe(t.stat)}
      FROM leaders r
      JOIN users u ON u.id = r.user_id
      LEFT JOIN ranked_profiles rp ON rp.user_id = u.id
      ORDER BY r.rank
    `, LEADERBOARD_STATEMENT_MS);
      const balls = await portraitBalls(rows.map((row) => row.userId));
      const top = rows.map(({ players: _players, ...row }) => ({
        ...toEntry(row as unknown as RawEntry),
        ballId: balls.get(row.userId),
      }));
      return { players: rows[0]?.players ?? 0, top };
    },

    /** Changes on every seed that writes (updated_at is touched by trigger), and on any insert or delete. */
    async daysFingerprint(): Promise<string> {
      const [row] = await sql<Array<{ fingerprint: string }>>`
      SELECT concat_ws(':', count(*), extract(epoch FROM max(updated_at)), sum(content_version)) AS fingerprint FROM ${sql.unsafe(DAYS)} WHERE true${sql.unsafe(ofDays())}
    `;
      return row?.fingerprint ?? '';
    },

    async loadDays(): Promise<DayRow[]> {
      const rows = await sql<Array<Record<string, unknown> & { contentVersion: string | number }>>`
      SELECT day::text AS day, number, content_version AS "contentVersion", ${sql.unsafe(named(t.payload, opts.payloadAs))} FROM ${sql.unsafe(DAYS)} WHERE true${sql.unsafe(ofDays())} ORDER BY day
    `;
      return rows.map((row) => ({ ...row, contentVersion: Number(row.contentVersion) }) as unknown as DayRow);
    },
  };
}

export type DailyRunsRepo<State, Row extends DailyRunRowBase<State>, Entry extends DailyBoardEntryBase, DayRow> =
  ReturnType<typeof createDailyRunsRepo<State, Row, Entry, DayRow>>;
