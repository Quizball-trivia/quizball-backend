import { randomInt, randomUUID } from 'node:crypto';
import { noteWeak } from './harness.days.weak.js';
import { sql } from '../../db/index.js';
import { boardId, isBoardId } from '../football-grid/football-grid-board-id.js';
import { gridDailyCalendar, releaseDay } from '../grid-daily/grid-daily.days.js';
import { switchesOf } from '../daily/daily.countries.settings.js';
import { DAYS_LOCK } from './harness.days.out.js';
import { GRID_DAILY_GAME } from '../grid-daily/grid-daily.repo.js';
import { bringForward, markPlain, PLACES, withWishes } from './harness.wishes.days.js';

// Daily Tic Tac Toe days, drawn by HQ. A day is one board from the pool the online game already plays.
//
// A closed day's answers are public, so a daily board must never be dealt online. Online play already leaves a
// board alone once a day names it, but a match may have picked that board in the moment before the day was
// stored. So a day is first written as reserved (`board.reserved`, this run's own token): online play leaves the
// board alone, the daily game does not serve it yet. HQ then waits for every database transaction that began
// before that write to end, drops any reserved day whose board a live match is using (it was never shown, so the
// board goes back to online play) and only then publishes the rest. A run that dies in between leaves reserved
// days; the next run takes them over and finishes them. Two runs at once cannot publish each other's days: every
// change names the token the day was checked under. (The same steps as scripts/grid-daily-seed-days.ts.)

type Db = typeof sql;

export const GRID_DAILY = { label: 'Daily Tic Tac Toe', table: 'grid_daily_days', ahead: 30, minScore: 0.55 } as const;
const LOCK = DAYS_LOCK['grid-daily']!;
/** The boards of a day nobody asked to be about one country. */
const EVERYWHERE = 'european';
/** How long to wait for transactions that began before the reservation; they are match starts, seconds long. */
const BARRIER_TIMEOUT_MS = 90_000;
const BARRIER_POLL_MS = 2_000;
export const MAX_PASSES = 3;
const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Reserving, publishing and cancelling a wish follow one another: each sees what the one before it did. */
export async function lockGrid(tx: Db, wait: '5s' | '10s' | '30s'): Promise<void> {
  await tx`SELECT set_config('lock_timeout', ${wait}, true)`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
}

/**
 * Lets go of the boards held for a wish, in the transaction that cancels it. Returns how many of its days are in the
 * game: those stay. Waits for a run that is reserving or publishing now.
 */
export async function releaseGridWish(tx: Db, wishId: string): Promise<number> {
  await lockGrid(tx, '10s');
  await tx`
    DELETE FROM grid_daily_days g USING harness.day_wish_days d
     WHERE d.wish_id = ${wishId} AND d.game = 'grid-daily' AND g.day = d.day AND jsonb_exists(g.board, 'reserved')`;
  const [row] = await tx<[{ n: number }]>`
    SELECT count(*)::int AS n FROM grid_daily_days g JOIN harness.day_wish_days d ON d.day = g.day WHERE d.wish_id = ${wishId} AND d.game = 'grid-daily'`;
  return row.n;
}

/** Pure: the days from today to `ahead` days after it with no row, then any other day asked for that has none. */
export function gridDaysToFill(today: string, ahead: number, stored: ReadonlySet<string>, also: readonly string[], lastAllowed: string): string[] {
  const out: string[] = [];
  for (let i = 0; i <= ahead; i++) {
    const day = addDays(today, i);
    if (day > lastAllowed) break;
    if (!stored.has(day)) out.push(day);
  }
  for (const day of also) if (day >= today && day <= lastAllowed && !stored.has(day) && !out.includes(day)) out.push(day);
  return out.sort();
}

/** Pure: the score a board needs, from the setting; anything that is not a number between 0 and 1 is the default. */
export function gridMinScore(value: unknown): number {
  return typeof value === 'number' && value > 0 && value < 1 ? value : GRID_DAILY.minScore;
}

/** Pure: how many days ahead, from the setting. */
export function gridAhead(value: unknown): number {
  const n = Number(value);
  return typeof value === 'number' && Number.isFinite(n) && n >= 0 ? Math.min(90, Math.trunc(n)) : GRID_DAILY.ahead;
}

export async function policy(db: Db, key: string, lock: boolean): Promise<unknown> {
  const [row] = lock
    ? await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key} FOR SHARE`
    : await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`;
  return row?.value;
}

/** Reserves a board for each missing day under `token`. Returns how many days it could not find a board for. */
async function reserve(token: string, also: readonly string[], now: Date): Promise<{ reserved: number; short: number }> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SET LOCAL statement_timeout = '30s'`;
    await lockGrid(tx, '5s');
    // The switch is read under a lock held to the end: once it reads "off" to an owner, nothing is reserved after it.
    if ((await policy(tx, 'days.grid-daily.store', true)) !== true) return { reserved: 0, short: 0 };
    const ahead = gridAhead(await policy(tx, 'days.grid-daily.ahead', true));
    const minScore = gridMinScore(await policy(tx, 'days.grid-daily.min-score', true));
    const today = releaseDay(now);
    // Every row counts as stored, a reserved one too: it already holds its day.
    const stored = new Set((await tx<Array<{ day: string }>>`SELECT day::text AS day FROM grid_daily_days WHERE day >= ${today}::date`).map((r) => r.day));
    const { days, leans } = await withWishes(tx, 'grid-daily', GRID_DAILY.table, today, gridDaysToFill(today, ahead, stored, also, gridDailyCalendar.LAST_DAY), stored, gridDailyCalendar.LAST_DAY);
    if (days.length === 0) return { reserved: 0, short: 0 };
    const given = new Set<string>();
    const reserveFor = async (theme: string, wanted: string[]) => { for (const day of await reserveBoards(tx, token, theme, minScore, wanted)) given.add(day); };
    // Where a country has days of its own, both take from one allowance: a third of its boards stays for online play.
    const shared = new Map((leans.size ? await countriesOn(tx) : []).map((c) => [c.theme, c.market]));
    const room = shared.size ? await roomOf(tx, [...shared.keys()]) : new Map<string, number>();
    for (const theme of new Set([...leans.values()].flatMap((p) => p.boards ?? []))) {
      const wanted = days.filter((d) => leans.get(d)?.boards === theme);
      const fits = shared.has(theme) ? wanted.slice(0, room.get(theme) ?? 0) : wanted;
      await reserveFor(theme, fits);
      if (fits.length < wanted.length) await tx`INSERT INTO harness.events (type, level, message) VALUES ('day_build', 'warn', ${`${GRID_DAILY.label}: not enough boards for ${shared.get(theme)!.toUpperCase()}. ${wanted.length - fits.length} of the days asked for ${wanted.length - fits.length === 1 ? 'gets' : 'get'} a board like any other day: the rest of the country's boards stay for its own days and for online play`})`;
    }
    // Every other day, and those a country has too few good boards for.
    const rest = days.filter((d) => !given.has(d));
    await reserveFor(EVERYWHERE, rest);
    await markPlain(tx, 'grid-daily', rest.filter((d) => leans.has(d) && given.has(d)));
    return { reserved: given.size, short: days.length - given.size };
  }) as Promise<{ reserved: number; short: number }>;
}

/** Only a board the active judge version can answer in every square, with no pointless one. No active version: every board stands. (As the online picker asks.) */
export const DEALABLE = (tx: Db) => tx`((SELECT id FROM football_grid_judge_versions WHERE status = 'active') IS NULL OR EXISTS (
             SELECT 1 FROM football_grid_board_certifications jc
              WHERE jc.judge_version_id = (SELECT id FROM football_grid_judge_versions WHERE status = 'active') AND jc.board_id = b.id
                AND jc.status = 'certified' AND jc.metrics->>'dealable' IS DISTINCT FROM 'false'))`;

/** Nobody has switched the board or its release off. (As the online picker asks.) */
export const NOT_OFF = (tx: Db) => tx`NOT EXISTS (
             SELECT 1 FROM football_grid_content_quarantines q
              WHERE q.release_id = b.release_id AND (q.board_id IS NULL OR q.board_id = b.id) AND q.action = 'disable'
                AND (q.expires_at IS NULL OR q.expires_at > now())
                AND NOT EXISTS (
                  SELECT 1 FROM football_grid_content_quarantines newer
                   WHERE newer.release_id = q.release_id AND newer.board_id IS NOT DISTINCT FROM q.board_id
                     AND newer.action = 'enable' AND (newer.created_at, newer.id) > (q.created_at, q.id)
                )
           )`;

/** Of a country's boards at most so many become days: the rest stays for its players online. */
const DAYS_SHARE = 2 / 3;
/** Pure: how many more days a country gets out of `all` its boards, `used` of which were a day already. */
export const daysOfBoards = (all: number, used: number): number => Math.max(0, Math.floor(all * DAYS_SHARE) - used);

/** The countries whose daily is switched on and that have boards of their own. Inside a transaction the switches are held to its end. */
export async function countriesOn(tx: Db, hold = true): Promise<Array<{ market: string; theme: string }>> {
  const rows = await tx<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('local-content.on', ${`local-content.game.${GRID_DAILY_GAME}.on`}) OR key LIKE 'local-content.market.%.on' ORDER BY key ${hold ? tx`FOR SHARE` : tx``}`;
  const { games, markets } = switchesOf(rows);
  return games.has(GRID_DAILY_GAME) ? Object.entries(PLACES).flatMap(([market, { boards }]) => (boards && markets.has(market) ? [{ market, theme: boards }] : [])) : [];
}

/** How many more boards of each theme may become a day, the world's or the country's, with enough left for online play. */
export async function roomOf(tx: Db, themes: readonly string[]): Promise<Map<string, number>> {
  const rows = await tx<Array<{ theme: string; all: number; used: number }>>`
    SELECT b.theme, count(DISTINCT b.canonical_checksum)::int AS all, count(DISTINCT b.canonical_checksum) FILTER (WHERE EXISTS (SELECT 1 FROM grid_daily_boards g LEFT JOIN football_grid_boards o ON g.checksum IS NULL AND o.id = ${boardId(tx, tx`g.board_id`)} WHERE coalesce(g.checksum, o.canonical_checksum) = b.canonical_checksum))::int AS used
      FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published' WHERE b.theme = ANY(${tx.array([...themes])}::text[]) AND ${DEALABLE(tx)} AND ${NOT_OFF(tx)} GROUP BY 1`;
  return new Map(rows.map((r) => [r.theme, daysOfBoards(r.all, r.used)]));
}

/**
 * The boards of a theme that can still become a day. Best-known boards first, a measured difficulty before an estimated one. No
 * board is used for two days, the world's or a country's, whatever release it is in, and a board someone is playing online right
 * now is not made public under them.
 */
export function boardsLeft(tx: Db, { theme, minScore, limit, dealable = false, easiest = false }: { theme: string; minScore: number; limit: number; dealable?: boolean; /** The board players get furthest on comes first. */ easiest?: boolean }): Promise<Array<{ id: string; checksum: string }>> {
  return tx<Array<{ id: string; checksum: string }>>`
    SELECT pool.id, pool.checksum
      FROM (
        SELECT DISTINCT ON (b.canonical_checksum)
               b.id, b.canonical_checksum AS checksum, (d.basis = 'measured') AS measured, b.familiarity_score, d.score
          FROM football_grid_boards b
          JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published'
          JOIN football_grid_board_difficulty d ON d.board_id = b.id
         WHERE b.theme = ${theme} AND d.verdict <> 'retire' AND d.score >= ${minScore}
           AND NOT EXISTS (SELECT 1 FROM grid_daily_boards g WHERE g.board_id = b.id::text)
           AND NOT EXISTS (SELECT 1 FROM grid_daily_boards g WHERE g.checksum = b.canonical_checksum)
           -- A day stored before days kept the board's checksum: the same content under a newer board id is still used.
           AND NOT EXISTS (
             SELECT 1 FROM grid_daily_boards g
               JOIN football_grid_boards ob ON ob.id = ${boardId(tx, tx`g.board_id`)}
              WHERE g.checksum IS NULL AND ob.canonical_checksum = b.canonical_checksum
           )
           AND NOT EXISTS (
             SELECT 1 FROM football_grid_matches m
               JOIN football_grid_boards mb ON mb.id = m.board_id
              WHERE mb.canonical_checksum = b.canonical_checksum AND m.phase <> 'terminal'
           )
           AND ${NOT_OFF(tx)}
           ${dealable ? tx`AND ${DEALABLE(tx)}` : tx``}
         ORDER BY b.canonical_checksum, (d.basis = 'measured') DESC, b.familiarity_score DESC, md5(b.id::text)
      ) pool
     ORDER BY ${easiest ? tx`pool.score DESC,` : tx``} pool.measured DESC, pool.familiarity_score DESC, md5(pool.id::text)
     LIMIT ${limit}`;
}

/** A day and the six clues of its board, as players read them. */
export interface ShownClues { day: string; clues: readonly string[] }
/** So many clues at most are the same as on either of the two boards before, and the two after. */
const MOST_SHARED = 3;
const NEIGHBOURS = 2;
/** On so many days running at most the same clue stands. */
const MOST_RUNNING = 2;
/**
 * In any so many days no clue stands on more than a third of the days, from so many boards on: of two or three a third says nothing.
 * Days, not boards: between two boards of a country with few clues of its own the world's boards stand, and its players see those.
 */
const WINDOW = 30;
const THIRD_FROM = 6;
/** Pure: whether a board with these clues goes between the days that have one already. */
export function variedEnough(day: string, clues: readonly string[], shown: readonly ShownClues[]): boolean {
  const own = new Set(clues);
  const others = shown.filter((s) => s.day !== day).sort((a, b) => (a.day < b.day ? -1 : 1));
  const near = [...others.filter((s) => s.day < day).slice(-NEIGHBOURS), ...others.filter((s) => s.day > day).slice(0, NEIGHBOURS)];
  if (near.some((s) => new Set(s.clues.filter((c) => own.has(c))).size > MOST_SHARED)) return false;
  const has = (c: string, on: string) => others.some((s) => s.day === on && s.clues.includes(c));
  const running = (c: string) => { let n = 1; for (const step of [-1, 1]) for (let d = addDays(day, step); n <= MOST_RUNNING && has(c, d); d = addDays(d, step)) n += 1; return n; };
  if ([...own].some((c) => running(c) > MOST_RUNNING)) return false;
  // Every span it stands in that ends with a day that has a board: the days after the last one are not known yet.
  const ends = [day, ...others.map((s) => s.day).filter((d) => d > day && d < addDays(day, WINDOW))];
  return ends.every((end) => {
    const inside = others.filter((s) => s.day <= end && s.day > addDays(end, -WINDOW));
    const boards = inside.length + 1;
    if (boards < THIRD_FROM) return true;
    const first = inside.reduce((min, s) => (s.day < min ? s.day : min), day);
    const most = Math.ceil(((Date.parse(end) - Date.parse(first)) / 86_400_000 + 1) / 3);
    return [...own].every((c) => inside.filter((s) => s.clues.includes(c)).length + 1 <= most);
  });
}
/** Pure: of the boards that go there the one whose clues were seen least in those days; `boards` in the order they are wanted, and the first of equals wins. */
export function mostDifferent<T extends { clues: readonly string[] }>(day: string, boards: readonly T[], shown: readonly ShownClues[]): T | undefined {
  const seen = new Map<string, number>();
  for (const s of shown) if (s.day > addDays(day, -WINDOW) && s.day < addDays(day, WINDOW)) for (const c of s.clues) seen.set(c, (seen.get(c) ?? 0) + 1);
  const often = (b: T) => b.clues.reduce((n, c) => n + (seen.get(c) ?? 0), 0);
  let best: { board: T; often: number } | undefined;
  for (const board of boards) {
    const n = often(board);
    if ((!best || n < best.often) && variedEnough(day, board.clues, shown)) best = { board, often: n };
  }
  return best?.board;
}
/** Stored days whose board is no board's id: they are left out everywhere, and said once a day, for only a person can put them right. */
export async function sayBadBoards(): Promise<void> {
  const bad = await sql<Array<{ where: string }>>`
    SELECT concat_ws(' ', nullif(upper(market), ''), day::text) AS where FROM grid_daily_boards WHERE day >= current_date - 1 AND ${boardId(sql, sql`board_id`)} IS NULL ORDER BY day, market LIMIT 20`;
  if (bad.length === 0) return;
  const message = `${GRID_DAILY.label}: these days name no board and are left out: ${bad.map((b) => b.where).join(', ')}`;
  await sql`INSERT INTO harness.events (type, level, message) SELECT 'day_build', 'warn', ${message} WHERE NOT EXISTS (
    SELECT 1 FROM harness.events WHERE type = 'day_build' AND message = ${message} AND created_at > now() - interval '24 hours')`;
}

/** The clues of these boards, by board. */
export async function cluesOf(tx: Db, ids: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await tx<Array<{ id: string; clues: string[] }>>`
    SELECT b.id, array_agg(c.label_en) AS clues FROM football_grid_boards b JOIN football_grid_criteria c ON c.id = ANY(b.row_criteria || b.column_criteria)
     WHERE b.id = ANY(${tx.array(ids.filter(isBoardId))}::uuid[]) GROUP BY b.id`;
  return new Map(rows.map((r) => [r.id, r.clues]));
}

/** The best-known boards the world's days are picked from, beside as many as there are days. */
const WORLD_CHOICE = 60;
/** Gives each of these days a board of one theme, as long as there are boards: another one than the days around it where that can be had. Returns the days that got one. */
async function reserveBoards(tx: Db, token: string, theme: string, minScore: number, days: readonly string[]): Promise<string[]> {
  if (days.length === 0) return [];
  const pool = await boardsLeft(tx, { theme, minScore, limit: days.length + WORLD_CHOICE });
  const stored = await tx<Array<{ day: string; id: string }>>`SELECT day::text AS day, board->>'boardId' AS id FROM grid_daily_days WHERE day BETWEEN ${addDays(days[0]!, -WINDOW)}::date AND ${addDays(days.at(-1)!, WINDOW)}::date`;
  const clues = await cluesOf(tx, [...pool.map((b) => b.id), ...stored.map((s) => s.id)]);
  const shown: ShownClues[] = stored.map((s) => ({ day: s.day, clues: clues.get(s.id) ?? [] }));
  const left = pool.map((b) => ({ ...b, clues: clues.get(b.id) ?? [] }));
  const reserved: string[] = [];
  // The nearest days first: when the pool runs short, it is the far days that wait.
  for (const day of days) {
    // Everybody's day is never empty: when no board is different enough, the best-known one.
    const varied = left.find((b) => variedEnough(day, b.clues, shown));
    const board = varied ?? left[0];
    if (!board) break;
    left.splice(left.indexOf(board), 1);
    shown.push({ day, clues: board.clues });
    const out = await tx<Array<{ day: string; version: string }>>`
      INSERT INTO grid_daily_days (day, number, content_version, board)
      VALUES (${day}::date, ${gridDailyCalendar.dayNumber(day)}, ${randomInt(1, 2 ** 32)},
              jsonb_build_object('boardId', ${board.id}::text, 'checksum', ${board.checksum}::text, 'reserved', ${token}::text))
      ON CONFLICT (day) DO NOTHING RETURNING day::text AS day, content_version::text AS version`;
    reserved.push(...out.map((r) => r.day));
    // Noted at once; should the board be taken out again before it is published, its version is gone and it is not counted.
    if (!varied && out[0]) await noteWeak(tx, 'grid-daily', day, out[0].version, 'no board was different enough from the days around it');
  }
  return reserved;
}

/** The wait below needs to see every session of the database. Asked before anything is written. */
export async function assertSeesAll(): Promise<void> {
  const [sight] = await sql<Array<{ full: boolean }>>`
    SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false)
           OR pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS full`;
  if (!sight?.full) throw new Error('This database role cannot see other sessions, so HQ cannot tell when earlier match starts have ended; no Tic Tac Toe day was added');
}

/** Whether every transaction in this database that began before `since` has ended (match starts among them). */
export async function earlierTransactionsEnded(since: string): Promise<boolean> {
  const deadline = Date.now() + BARRIER_TIMEOUT_MS;
  for (;;) {
    const [row] = await sql<Array<{ open: number }>>`
      SELECT count(*)::int AS open
        FROM pg_stat_activity
       WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
         AND xact_start IS NOT NULL AND xact_start < ${since}::timestamptz`;
    if ((row?.open ?? 0) === 0) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, BARRIER_POLL_MS));
  }
}

/** Publishes the reserved days no live match stands on and nobody has switched off; drops the others and says which days they were. */
async function settle(token: string, now: Date): Promise<{ published: string[]; dropped: string[]; waiting: boolean }> {
  // Days another run left reserved become this run's: from here only this token can change them, and the wait
  // below starts after the takeover, so whatever is published was checked under it.
  const taken = await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lockGrid(tx, '30s');
    return tx<Array<{ day: string }>>`
      UPDATE grid_daily_days SET board = jsonb_set(board, '{reserved}', to_jsonb(${token}::text))
       WHERE jsonb_exists(board, 'reserved')
      RETURNING day::text AS day`;
  }) as Array<{ day: string }>;
  if (taken.length === 0) return { published: [], dropped: [], waiting: false };
  const [clock] = await sql<Array<{ since: string }>>`SELECT clock_timestamp()::text AS since`;
  // Still open after the wait: the days stay reserved (not playable, their boards out of online play) for the next run.
  if (!(await earlierTransactionsEnded(clock!.since))) return { published: [], dropped: [], waiting: true };
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await lockGrid(tx, '30s');
    await tx`SET LOCAL lock_timeout = '5s'`;
    // The switch again, under a lock held to the end: turned off during the wait, the picked days stay reserved
    // (not playable) and nothing is published after an owner read "off".
    if ((await policy(tx, 'days.grid-daily.store', true)) !== true) return { published: [], dropped: [], waiting: false };
    // Of a day `g`: somebody switched its board or the whole release off since it was reserved (a run that died can have left it days ago).
    const off = tx`(EXISTS (
           SELECT 1 FROM football_grid_boards b
             JOIN football_grid_content_quarantines q ON q.release_id = b.release_id AND (q.board_id IS NULL OR q.board_id = b.id) AND q.action = 'disable'
              AND (q.expires_at IS NULL OR q.expires_at > now())
              AND NOT EXISTS (
                SELECT 1 FROM football_grid_content_quarantines newer
                 WHERE newer.release_id = q.release_id AND newer.board_id IS NOT DISTINCT FROM q.board_id
                   AND newer.action = 'enable' AND (newer.created_at, newer.id) > (q.created_at, q.id)
              )
            WHERE b.id = ${boardId(tx, tx`g.board->>'boardId'`)}) OR ${boardId(tx, tx`g.board->>'boardId'`)} IS NULL)`;
    // Only ever a row still reserved under this run's token: a published day is never taken back, and a day
    // another run has taken over is left to it.
    const dropped = await tx<Array<{ day: string }>>`
      DELETE FROM grid_daily_days g
       WHERE g.board->>'reserved' = ${token}
         AND (${off} OR EXISTS (
           SELECT 1 FROM football_grid_matches m
             JOIN football_grid_boards mb ON mb.id = m.board_id
            WHERE m.phase <> 'terminal' AND mb.canonical_checksum = g.board->>'checksum'
         ))
      RETURNING g.day::text AS day`;
    // Asked again by the very statement that publishes: whoever switches a board off takes no lock of this, and can do it between the two.
    const published = await tx<Array<{ day: string }>>`
      UPDATE grid_daily_days g SET board = board - 'reserved'
       WHERE g.board->>'reserved' = ${token} AND NOT ${off}
      RETURNING g.day::text AS day`;
    const late = await tx<Array<{ day: string }>>`DELETE FROM grid_daily_days WHERE board->>'reserved' = ${token} RETURNING day::text AS day`;
    await bringForward(tx, 'grid-daily', GRID_DAILY.table, releaseDay(now), published.map((r) => r.day));
    return { published: published.map((r) => r.day).sort(), dropped: [...dropped, ...late].map((r) => r.day), waiting: false };
  }) as Promise<{ published: string[]; dropped: string[]; waiting: boolean }>;
}

/** Pure: the line HQ's log keeps for a round. */
export function gridRoundMessage(published: readonly string[], short: number, waiting: boolean, by: string): string | null {
  const parts: string[] = [];
  if (published.length) {
    const span = published.length === 1 ? published[0]! : `${published[0]} to ${published[published.length - 1]}`;
    parts.push(`HQ drew ${published.length} day${published.length === 1 ? '' : 's'} (${span})`);
  }
  if (short > 0) parts.push(`${short} day${short === 1 ? ' has' : 's have'} no board: the pool has too few boards that score high enough`);
  if (waiting) parts.push('picked boards are held back until older database work ends; the next round finishes them');
  return parts.length ? `${GRID_DAILY.label}: ${parts.join('; ')}, asked by ${by}`.slice(0, 1000) : null;
}

/** Adds the missing Daily Tic Tac Toe days. Returns the days it published. A stored day is never changed. */
export async function buildGridDays(by: string, now: Date = new Date()): Promise<string[]> {
  // Off means off: nothing reserved, and nothing left by an earlier run is published either.
  if ((await policy(sql, 'days.grid-daily.store', false)) !== true) return [];
  await sayBadBoards();
  await assertSeesAll();

  const token = randomUUID();
  const published: string[] = [];
  let again: string[] = [];
  let short = 0;
  let waiting = false;
  for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
    short = (await reserve(token, again, now)).short;
    const settled = await settle(token, now);
    published.push(...settled.published);
    waiting = settled.waiting;
    // A dropped day may lie outside the days ahead (taken over from an earlier run): it still gets a board.
    again = settled.dropped;
    if (waiting || again.length === 0) break;
  }
  published.sort();
  const message = gridRoundMessage(published, short + again.length, waiting, by);
  // A shortage alone is not logged every round: the content map already shows the empty days.
  if (message && (published.length > 0 || waiting)) await sql`INSERT INTO harness.events (type, level, message) VALUES ('day_build', ${short + again.length > 0 || waiting ? 'warn' : 'info'}, ${message})`;
  return published;
}
