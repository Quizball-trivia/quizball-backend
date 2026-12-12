import { readOverview, usesOverview, standardWindow, type WindowDays } from '../analytics-board/overview.js';
import { tbilisiDay } from '../partner-stats/partner-days.js';
import { readPartnerSnapshot, type PartnerSnapshot } from '../partner-stats/partner-totals.js';
import { adminStatsRepo, type GamesPerDayRow } from '../admin-stats/admin-stats.repo.js';
import type { ReadPriority } from '../analytics-board/analytics-board.db.js';
import { clearHqAnalyticsCache, readThroughHqCache, warmHqCacheScope } from './hq.analytics-cache.js';
import { unifiedWebsiteAnalytics } from './hq.analytics-unified.repo.js';
import { hqGoalsRepo, type AnalyticsSnapshotRow, type RetentionCohortRow } from './hq.goals.repo.js';
import type { Analytics, PosthogAnalytics } from './hq.schemas.js';

// Company analytics for the HQ page. Player activity and games come from the
// admin-stats queries (every play surface, guests included — the same numbers
// as the CMS Analytics page); signups, countries and registered totals from
// hq.analytics_snapshot; retention from hq.retention_cohorts.

/** Friendly names for the game keys admin-stats buckets games into. */
export const MODE_LABELS: Record<string, string> = {
  ranked: 'Kickoff',
  friendly: 'Friendly Kickoff',
  grid: 'Football Grid',
  party_quiz: 'Party Quiz',
  auction: 'Auction',
  daily: 'Daily games',
  squad_spin: 'Squad Spin',
  trivia_mines: 'Trivia Mines',
  free_kicks: 'Free Kicks',
  road_to_goal: 'Road to Goal',
  guess_the_goal: 'Guess the Goal',
  weekend_league: 'Weekend League',
  duel: 'Duels',
  room_aproximado: 'Aproximado (room)',
  room_shared_player: 'Shared Player (room)',
  room_name_chain: 'Name Chain (room)',
  room_tenable: 'Tenable (room)',
  room_football_race: 'Football Race (room)',
  room_codenames: 'Codenames (room)',
  room_dato_falso: 'Dato Falso (room)',
  room_conexiones: 'Conexiones (room)',
  room_darts501: 'Darts 501 (room)',
  room_draft: 'Football Draft (room)',
  other: 'Other',
};

/** Fallback label: 'room_new_game' → 'New game (room)', 'penalty_shootout' → 'Penalty shootout'. */
export function friendlyModeLabel(mode: string): string {
  const room = mode.startsWith('room_');
  const base = (room ? mode.slice(5) : mode).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  return room ? `${base} (room)` : base;
}

const TOP_MODES = 6;
const TOP_COUNTRIES = 30;
export const RETENTION_WEEKS = 16;

const round3 = (v: number | string | null) => (v === null || v === undefined ? null : Math.round(Number(v) * 1000) / 1000);

/** Pure shaping of the four sources into the API payload (exported for tests). */
export function buildAnalytics(input: {
  days: number;
  snapshot: AnalyticsSnapshotRow;
  games: GamesPerDayRow[];
  retention: RetentionCohortRow[];
  /** Table Derby's counts (latest synced day and its days), added to actives, series and totals. */
  partner?: PartnerSnapshot | null;
}): Analytics {
  const { snapshot } = input;
  const partner = input.partner ?? null;
  const partnerDays = new Map((partner?.days ?? []).map((d) => [d.day, d]));
  const lastDate = snapshot.series[snapshot.series.length - 1]?.date;
  const partnerToday = partner && partner.day === lastDate ? partner : null;
  const dates = snapshot.series.map((d) => d.date); // zero-filled, oldest first, ends today (Tbilisi)
  // Active players incl. guests (admin-stats identities), from the rollup.
  const actives = snapshot.actives_all ?? snapshot.actives;
  const inRange = input.games.filter((g) => g.day >= dates[0] && g.day <= dates[dates.length - 1]);

  const gamesByDay = new Map<string, number>();
  const totals = new Map<string, number>();
  for (const g of inRange) {
    gamesByDay.set(g.day, (gamesByDay.get(g.day) ?? 0) + Number(g.games));
    totals.set(g.mode, (totals.get(g.mode) ?? 0) + Number(g.games));
  }
  const allGames = [...totals.values()].reduce((a, b) => a + b, 0);
  const modes = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([mode, matches]) => ({ mode, matches, share: allGames ? Math.round((matches / allGames) * 1000) / 1000 : 0 }));

  const top = modes.slice(0, TOP_MODES).map((m) => m.mode);
  const hasOther = modes.length > TOP_MODES;
  const modesByDay = dates.map((date) => {
    const row: { date: string } & Record<string, number | string> = { date };
    for (const m of top) row[m] = 0;
    if (hasOther) row.other = 0;
    for (const g of inRange) {
      if (g.day !== date) continue;
      const key = top.includes(g.mode) ? g.mode : 'other';
      row[key] = Number(row[key] ?? 0) + Number(g.games);
    }
    return row;
  });

  const countries = snapshot.countries
    .map((c) => ({ country: c.country, players: Number(c.players), registered: Number(c.registered) }))
    .sort((a, b) => b.players - a.players || b.registered - a.registered || a.country.localeCompare(b.country));

  const modeLabels: Record<string, string> = {};
  for (const m of modes) modeLabels[m.mode] = MODE_LABELS[m.mode] ?? friendlyModeLabel(m.mode);
  if (hasOther) modeLabels.other = MODE_LABELS.other;

  return {
    generatedAt: new Date(snapshot.generated_at).toISOString(),
    days: input.days,
    series: snapshot.series.map((d) => ({
      date: d.date,
      newUsers: Number(d.new_users) + (partnerDays.get(d.date)?.newUsers ?? 0),
      activePlayers: Number(d.active_all ?? d.active_players) + (partnerDays.get(d.date)?.activeUsers ?? 0),
      matches: gamesByDay.get(d.date) ?? 0,
    })),
    // Table Derby's actives are those of its latest synced day: added only when that day is today, the day the
    // series ends on (as its per-day counts are); otherwise they are shown apart, with their day.
    actives: {
      dau: Number(actives.dau) + (partnerToday?.dau ?? 0),
      wau: Number(actives.wau) + (partnerToday?.wau ?? 0),
      mau: Number(actives.mau) + (partnerToday?.mau ?? 0),
      ...(snapshot.actives_breakdown
        ? {
            breakdown: {
              dau: { ...snapshot.actives_breakdown.dau, tableDerby: partnerToday?.dau ?? 0 },
              wau: { ...snapshot.actives_breakdown.wau, tableDerby: partnerToday?.wau ?? 0 },
              mau: { ...snapshot.actives_breakdown.mau, tableDerby: partnerToday?.mau ?? 0 },
            },
          }
        : {}),
    },
    totals: {
      registeredUsers: Number(snapshot.total_registered_users),
      ...(snapshot.freecroco_users !== undefined ? { freecrocoUsers: Number(snapshot.freecroco_users) } : {}),
      tableDerbyUsers: partner?.totalUsers ?? 0,
      usersInclPartners:
        Number(snapshot.total_registered_users) + Number(snapshot.freecroco_users ?? 0) + (partner?.totalUsers ?? 0),
    },
    tableDerby: partner
      ? {
          day: partner.day, updatedAt: partner.updatedAt, totalUsers: partner.totalUsers,
          dau: partner.dau, wau: partner.wau, mau: partner.mau, inActives: partnerToday !== null,
        }
      : null,
    modes,
    modesByDay,
    modeLabels,
    countries: countries.slice(0, TOP_COUNTRIES),
    // Totals over every country (before the top-N cut), for correct shares.
    countriesTotalPlayers: countries.reduce((sum, c) => sum + c.players, 0),
    countriesTotalRegistered: countries.reduce((sum, c) => sum + c.registered, 0),
    retention: input.retention.map((c) => ({
      cohortStart: c.cohort_start,
      size: Number(c.size),
      d1: round3(c.d1),
      d7: round3(c.d7),
      d30: round3(c.d30),
    })),
  };
}

async function computeAnalytics(days: number, priority: ReadPriority = 'interactive'): Promise<Analytics> {
  // SEQUENTIAL on purpose: never fan heavy aggregates out over the per-replica pool.
  const gamesDay = tbilisiDay(new Date());
  let games = await adminStatsRepo.gamesPerDay(days);
  const snapshot =
    priority === 'background'
      ? await hqGoalsRepo.analyticsSnapshot(days, 'background')
      : await hqGoalsRepo.analyticsSnapshot(days);
  const snapshotLast = snapshot.series.at(-1)?.date;
  if (snapshotLast && snapshotLast !== gamesDay) games = await adminStatsRepo.gamesPerDay(days);
  const retention =
    priority === 'background'
      ? await hqGoalsRepo.retentionCohorts(RETENTION_WEEKS, 'background')
      : await hqGoalsRepo.retentionCohorts(RETENTION_WEEKS);
  const firstDay = snapshot.series[0]?.date ?? tbilisiDay(new Date());
  const partner = await readPartnerSnapshot(firstDay);
  return buildAnalytics({ days, snapshot, games, retention, partner });
}

async function loadPlayers(days: WindowDays): Promise<Analytics> {
  const { core, computedAt } = await readOverview();
  const { daily, derby, countries, totals, periods, retention, games } = core;
  const [dau, wau, mau] = periods;
  const breakdown = ({ members, guests, freecroco }: typeof dau) => ({
    members,
    guests,
    freecroco,
    quizball: members + guests,
  });
  const latest = derby[0];
  const partner: PartnerSnapshot = {
    day: latest.day,
    updatedAt: new Date(latest.synced_at.replace(' ', 'T') + ':00+04:00').toISOString(),
    totalUsers: latest.total_users,
    newUsers: latest.new_users,
    matches: latest.matches,
    dau: latest.active_users,
    wau: latest.active_7d,
    mau: latest.active_30d,
    days: derby
      .map((x) => ({ day: x.day, newUsers: x.new_users, activeUsers: x.active_users, matches: x.matches }))
      .reverse(),
  };
  const snapshot: AnalyticsSnapshotRow = {
    generated_at: computedAt,
    timezone: 'Asia/Tbilisi',
    days,
    total_registered_users: totals.qb,
    freecroco_users: totals.fcUsers,
    series: daily
      .slice(-days)
      .map((x) => ({
        date: x.day,
        new_users: x.signups + x.newfc,
        active_players: x.members + x.partners,
        active_all: x.total,
        matches: 0,
      })),
    actives: {
      dau: dau.members + dau.freecroco,
      wau: wau.members + wau.freecroco,
      mau: mau.members + mau.freecroco,
    },
    actives_all: { dau: dau.total, wau: wau.total, mau: mau.total },
    actives_breakdown: { dau: breakdown(dau), wau: breakdown(wau), mau: breakdown(mau) },
    countries: countries.map((x) => ({
      country: x.country,
      players: x[`active${days}` as const],
      registered: x.registered,
    })),
    modes: [],
    modes_by_day: [],
  };
  return { ...buildAnalytics({ days, snapshot, games, retention, partner }), engine: 'clickhouse' };
}

export const HQ_WARM_WINDOWS = [30, 7, 90] as const;

export const hqAnalyticsService = {
  /**
   * 2-tier L1 + L2 Redis cache: fresh for 5 minutes, same-day SWR with Redis lock.
   */
  analytics(days: number, optsOrNow: (() => number) | { fresh?: boolean; now?: () => number } = {}): Promise<Analytics> {
    if (usesOverview() && standardWindow(days)) return loadPlayers(days);
    const opts = typeof optsOrNow === 'function' ? { now: optsOrNow } : optsOrNow;
    return readThroughHqCache(`players:${days}`, () => computeAnalytics(days, 'interactive'), opts);
  },

  /** First-party website & acquisition analytics directly from `analytics.events`, cached in L1 + L2 Redis. */
  posthog(days: number, opts: { fresh?: boolean; now?: () => number } = {}): Promise<PosthogAnalytics> {
    if (usesOverview() && standardWindow(days)) {
      return readOverview().then(({website,computedAt})=>({...website[days],generatedAt:computedAt,engine:'clickhouse' as const}));
    }
    return readThroughHqCache(`website:${days}`, () => unifiedWebsiteAnalytics(days, 'interactive'), opts);
  },

  async warmPlayers(days: number): Promise<'warmed' | 'skipped'> {
    if (usesOverview() && standardWindow(days)) return 'skipped';
    return warmHqCacheScope(`players:${days}`, () => computeAnalytics(days, 'background'));
  },

  async warmWebsite(days: number): Promise<'warmed' | 'skipped'> {
    if (usesOverview() && standardWindow(days)) return 'skipped';
    return warmHqCacheScope(`website:${days}`, () => unifiedWebsiteAnalytics(days, 'background'));
  },

  clearCache(): void {
    clearHqAnalyticsCache();
  },
};
