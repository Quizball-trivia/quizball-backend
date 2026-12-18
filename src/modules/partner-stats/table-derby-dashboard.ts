import { sql } from '../../db/index.js';
import { TABLE_DERBY, addDays, tbilisiDay } from './partner-days.js';

/**
 * Table Derby's dashboard for HQ → Partners (owner, 2026-12-17), from the
 * counts the partner-stats sync stores (today every 5 minutes, all days every 30): today, the last 7
 * and 30 days, and each of the last 30 days. Players are unique people over a
 * period (Table Derby counts them); everything else is summed over its days. A
 * period figure is null unless every one of its days has it, so a gap is never
 * shown as a smaller number.
 */

export const DASHBOARD_DAYS = 30;

const GAMES = ['statSniper', 'footballLogic', 'putInOrder', 'careerPath'] as const;
type Game = (typeof GAMES)[number];
const GAME_COLUMN: Record<Game, string> = {
  statSniper: 'stat_sniper',
  footballLogic: 'football_logic',
  putInOrder: 'put_in_order',
  careerPath: 'career_path',
};

export interface StoredDay {
  day: string;
  total_users: number;
  new_users: number;
  active_users: number;
  active_7d: number;
  active_30d: number;
  matches: number;
  matches_created: number | null;
  matches_voided: number | null;
  stat_sniper_attempts: number | null;
  stat_sniper_completed: number | null;
  football_logic_attempts: number | null;
  football_logic_completed: number | null;
  put_in_order_attempts: number | null;
  put_in_order_completed: number | null;
  career_path_attempts: number | null;
  career_path_completed: number | null;
  practice_runs: number | null;
  updated_at: Date | string;
  detail_updated_at: Date | string | null;
}

export interface DailyCounts {
  attempts: number;
  completed: number;
}

export interface TableDerbyDay {
  day: string;
  activePlayers: number;
  newPlayers: number;
  matchesSettled: number;
  matchesCreated: number | null;
  matchesVoided: number | null;
  dailies: (DailyCounts & { games: Record<Game, DailyCounts> }) | null;
  practiceRuns: number | null;
}

export interface TableDerbyPeriod {
  fromDay: string;
  toDay: string;
  /** Unique people who played in the period. */
  players: number | null;
  newPlayers: number | null;
  matchesSettled: number | null;
  matchesCreated: number | null;
  matchesVoided: number | null;
  dailies: (DailyCounts & { games: Record<Game, DailyCounts> }) | null;
  practiceRuns: number | null;
}

export interface TableDerbyDashboard {
  timezone: 'Asia/Tbilisi';
  /** The latest synced day (today, unless the sync has fallen behind). */
  day: string | null;
  /** When the counts and the detail were last written. */
  countsUpdatedAt: string | null;
  detailUpdatedAt: string | null;
  totalUsers: number | null;
  today: TableDerbyPeriod | null;
  last7Days: TableDerbyPeriod | null;
  last30Days: TableDerbyPeriod | null;
  /** The last 30 days ending on `day`, oldest first; a day never synced is absent. */
  days: TableDerbyDay[];
}

const iso = (value: Date | string | null) => (value == null ? null : new Date(value).toISOString());

function dailiesOf(row: StoredDay): TableDerbyDay['dailies'] {
  const games = {} as Record<Game, DailyCounts>;
  for (const game of GAMES) {
    const attempts = row[`${GAME_COLUMN[game]}_attempts` as keyof StoredDay] as number | null;
    const completed = row[`${GAME_COLUMN[game]}_completed` as keyof StoredDay] as number | null;
    if (attempts == null || completed == null) return null;
    games[game] = { attempts, completed };
  }
  return {
    attempts: GAMES.reduce((n, g) => n + games[g].attempts, 0),
    completed: GAMES.reduce((n, g) => n + games[g].completed, 0),
    games,
  };
}

export function toDay(row: StoredDay): TableDerbyDay {
  return {
    day: row.day,
    activePlayers: row.active_users,
    newPlayers: row.new_users,
    matchesSettled: row.matches,
    matchesCreated: row.matches_created,
    matchesVoided: row.matches_voided,
    dailies: dailiesOf(row),
    practiceRuns: row.practice_runs,
  };
}

/** The sum over every day from `fromDay` to `toDay`; null when one of them is missing or lacks the figure. */
function sum(days: Map<string, TableDerbyDay>, fromDay: string, toDay: string, pick: (d: TableDerbyDay) => number | null): number | null {
  let total = 0;
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
    const value = days.get(day);
    const n = value ? pick(value) : null;
    if (n == null) return null;
    total += n;
  }
  return total;
}

function period(days: Map<string, TableDerbyDay>, fromDay: string, toDay: string, players: number): TableDerbyPeriod {
  const dailies = (() => {
    const games = {} as Record<Game, DailyCounts>;
    for (const game of GAMES) {
      const attempts = sum(days, fromDay, toDay, (d) => d.dailies?.games[game].attempts ?? null);
      const completed = sum(days, fromDay, toDay, (d) => d.dailies?.games[game].completed ?? null);
      if (attempts == null || completed == null) return null;
      games[game] = { attempts, completed };
    }
    return {
      attempts: GAMES.reduce((n, g) => n + games[g].attempts, 0),
      completed: GAMES.reduce((n, g) => n + games[g].completed, 0),
      games,
    };
  })();
  return {
    fromDay,
    toDay,
    players,
    newPlayers: sum(days, fromDay, toDay, (d) => d.newPlayers),
    matchesSettled: sum(days, fromDay, toDay, (d) => d.matchesSettled),
    matchesCreated: sum(days, fromDay, toDay, (d) => d.matchesCreated),
    matchesVoided: sum(days, fromDay, toDay, (d) => d.matchesVoided),
    dailies,
    practiceRuns: sum(days, fromDay, toDay, (d) => d.practiceRuns),
  };
}

/** The dashboard from stored rows, newest first (as read). */
export function buildTableDerbyDashboard(rows: readonly StoredDay[]): TableDerbyDashboard {
  const latest = rows[0];
  if (!latest) {
    return {
      timezone: 'Asia/Tbilisi',
      day: null,
      countsUpdatedAt: null,
      detailUpdatedAt: null,
      totalUsers: null,
      today: null,
      last7Days: null,
      last30Days: null,
      days: [],
    };
  }
  const day = latest.day;
  const first = addDays(day, -(DASHBOARD_DAYS - 1));
  const inRange = rows.filter((r) => r.day >= first && r.day <= day);
  const byDay = new Map(inRange.map((r) => [r.day, toDay(r)]));
  return {
    timezone: 'Asia/Tbilisi',
    day,
    countsUpdatedAt: iso(latest.updated_at),
    // Today's, as the counts' time is: the days before today are re-read every 30 minutes.
    detailUpdatedAt: iso(latest.detail_updated_at),
    totalUsers: latest.total_users,
    today: period(byDay, day, day, latest.active_users),
    last7Days: period(byDay, addDays(day, -6), day, latest.active_7d),
    last30Days: period(byDay, first, day, latest.active_30d),
    days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

export const tableDerbyDashboardRepo = {
  /** The newest rows up to today: at most 31 rows by primary key. */
  async latestDays(now = new Date()): Promise<StoredDay[]> {
    return sql<StoredDay[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, total_users, new_users, active_users, active_7d, active_30d, matches,
             matches_created, matches_voided, stat_sniper_attempts, stat_sniper_completed, football_logic_attempts,
             football_logic_completed, put_in_order_attempts, put_in_order_completed, career_path_attempts,
             career_path_completed, practice_runs, updated_at, detail_updated_at
      FROM partner_daily_stats
      WHERE partner = ${TABLE_DERBY} AND day <= ${tbilisiDay(now)}::date
      ORDER BY day DESC
      LIMIT ${DASHBOARD_DAYS}
    `;
  },
};

export async function getTableDerbyDashboard(now = new Date()): Promise<TableDerbyDashboard> {
  return buildTableDerbyDashboard(await tableDerbyDashboardRepo.latestDays(now));
}
