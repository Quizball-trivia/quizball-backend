/**
 * Season 3 play time ("hours on record"), rules v1 (docs/season3/IDENTITY-AND-COLLECTION.md §1.2, changelog 4b27).
 * Pure: the repo reads one row per finished play from the game tables; these rules turn it into counted time.
 *
 * - A play counts from the server's start to its end (room / duel / match start → end, a run's creation → completion,
 *   a daily challenge's first open → end), capped per game; time is never read from the client.
 * - Cap: 2× the game's measured median where it was measured (the 10-31 → 11-30 duration study), else 20 minutes (the
 *   replay's flat cap) until the game is measured. A slow or idle player can't bank long finishes.
 * - A play whose span is over 60 minutes was left open and finished later: it counts as a play, with no time.
 * - Walk-outs and idle forfeits (the seat the room's result marks withdrawn, or that left before the end) count as a
 *   play (a loss), with no time. A shared first place in a room is a draw.
 * - Auction: a flat 5 minutes a finished match (its row is written when it settles, so it has no real start).
 * - Quiz Match / Tic Tac Toe / Party (legacy match table): the side that forfeited or was dropped gets no time.
 * - Classic daily challenges cap at 10 minutes (an idle attempt is settled after 15 idle minutes); one never played
 *   (no item opened) is not a play.
 * - Weekend League: each game of a (non-test) event the member answered in, from their first question shown (first
 *   answer minus its answer time) to their last answer; won = 1st in that game. Cap 2× the measured median (owner 12-02).
 * - Unfinished, cancelled and abandoned plays count nothing; stake games (Squad Spin, Trivia Mines, Free Kicks, Road
 *   to Goal) are not read at, like XP; nor are lobbies, menus, searching and watching.
 * - A play's day is the UTC date of its end; "last two weeks" is today (UTC) and the 13 days before.
 *
 * Changing a rule bumps PLAY_TIME_RULES_VERSION: every member's rollup is rebuilt on its next read.
 */

export const PLAY_TIME_RULES_VERSION = 1;

const MINUTE = 60_000;
export const DEFAULT_CAP_MS = 20 * MINUTE;
export const ABANDONED_AFTER_MS = 60 * MINUTE;
export const AUCTION_ESTIMATE_MS = 5 * MINUTE;
export const RECENT_DAYS = 14;

/**
 * 2× the measured median (duration study, 3zzx): Buscaminas 157 s, Quiz Match 231 s, Tenable 89 s. Weekend League:
 * 343 s, measured 12-02 on the only WL history on disk (29 player-games of 5 rehearsal events, local; p90 345 s, the
 * show's fixed question clock), so 686 s; re-measure on prod's live events.
 */
const CAP_MS: Readonly<Record<string, number>> = {
  daily_challenges: 10 * MINUTE,
  weekend_league: 686_000,
  buscaminas: 314_000,
  quiz_match: 462_000,
  tenable: 178_000,
};

export const capFor = (game: string): number => CAP_MS[game] ?? DEFAULT_CAP_MS;

const STAKE_GAMES: ReadonlySet<string> = new Set(['squad_spin', 'road_to_goal', 'free_kicks', 'trivia_mines']);

const ALIASES: Readonly<Record<string, string>> = {
  zone_match: 'quiz_match',
  ranked_sim: 'quiz_match',
  friendly_possession: 'quiz_match',
  friendly_party_quiz: 'party_quiz',
  tic_tac_toe: 'football_grid',
  grid_daily: 'football_grid',
  tenable_daily: 'tenable',
  darts501_daily: 'darts501',
  codenames_daily: 'codenames',
  draft_free: 'draft',
  draft_budget: 'draft',
  draft_classic: 'draft',
  draft_knowledge: 'draft',
};

/** One game per name: ranked, daily and friend modes of a game are that game; null for stake games and blanks. */
export function canonicalPlayGame(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const key = ALIASES[raw] ?? raw;
  return STAKE_GAMES.has(key) ? null : key;
}

/** One finished play as the repo reads it (times in ms since the epoch). */
export interface PlayRow {
  game: string;
  startMs: number;
  endMs: number;
  /** The seat left (walked out, or dropped for being idle) before the end. */
  walkedOut: boolean;
  /** win / loss / draw where the play had an opponent; null for solo and daily runs. */
  outcome: 'win' | 'loss' | 'draw' | null;
  /** Counted instead of the span (Auction, which has no real start): the estimate. */
  fixedMs?: number;
}

/** The time one play counts. */
export function playedMs(row: PlayRow): number {
  if (row.walkedOut) return 0;
  if (row.fixedMs !== undefined) return row.fixedMs;
  const span = row.endMs - row.startMs;
  if (!Number.isFinite(span) || span <= 0 || span > ABANDONED_AFTER_MS) return 0;
  return Math.min(span, capFor(row.game));
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export interface RollupRow {
  game: string;
  day: string;
  ms: number;
  plays: number;
  wins: number;
  decided: number;
  lastAt: number;
}

/** Per game and UTC day: counted time, plays, wins, plays with a result, the last end. Stake games and blank keys are skipped. */
export function rollup(rows: readonly PlayRow[]): RollupRow[] {
  const out = new Map<string, RollupRow>();
  for (const row of rows) {
    const game = canonicalPlayGame(row.game);
    if (!game || !Number.isFinite(row.endMs)) continue;
    const day = utcDay(row.endMs);
    const key = `${game}|${day}`;
    let r = out.get(key);
    if (!r) out.set(key, (r = { game, day, ms: 0, plays: 0, wins: 0, decided: 0, lastAt: row.endMs }));
    r.ms += playedMs({ ...row, game });
    r.plays += 1;
    if (row.outcome) r.decided += 1;
    if (row.outcome === 'win') r.wins += 1;
    if (row.endMs > r.lastAt) r.lastAt = row.endMs;
  }
  return [...out.values()];
}

/** Days older than this are never rebuilt under the same rules: a game table's purge can't take counted hours away. */
export const FROZEN_AFTER_DAYS = 30;

/** The first day of the "last two weeks" window, for `today` (UTC). */
export function recentFrom(now: number): string {
  return utcDay(now - (RECENT_DAYS - 1) * 86_400_000);
}
