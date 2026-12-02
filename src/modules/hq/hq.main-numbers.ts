import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { hqAnalyticsService } from './hq.analytics.service.js';
import { fetchPosthogVisitorsEver } from './hq.posthog.js';
import type { MainNumbers } from './hq.schemas.js';

// The company's main numbers, for the top of the HQ home page: how many people ever visited, how many of them
// played, how many registered, how many played lately, and the ten biggest countries.
//
// Where each comes from:
//   visitors    PostHog, every $pageview it holds; when PostHog is not connected or does not answer, our own
//               events (analytics.events), which start later. `since` says how far back the count goes.
//   played      hq.activity_days, the same identities as the Active numbers (registered players and guests, every
//               play surface), from the first day the rollup holds.
//   registered  real accounts (no bots, seeds, guests or deleted).
//   active      the same identities over the last 30 and 7 Georgia days (today included) and the last 24 hours.
//   countries   registered accounts by the country on the account; guests have none.

export const TOP_COUNTRIES = 10;
const CACHE_MS = 5 * 60_000;
const STALE_MS = 30 * 60_000;

export interface MainNumbersRow {
  registered: number;
  played: number;
  d30: number;
  d7: number;
  since: string | null;
  countries: { country: string; registered: number; played: number; active30: number }[];
}

export interface VisitorsEver {
  total: number;
  /** First day counted (YYYY-MM-DD), when known. */
  since: string | null;
  source: 'posthog' | 'own';
}

/** Pure shaping (exported for tests): the ten countries with the most registered players; accounts without one apart. */
export function buildMainNumbers(input: { row: MainNumbersRow; last24Hours: number; visitors: VisitorsEver | null; now: Date }): MainNumbers {
  const { row } = input;
  const all = row.countries.map((c) => ({ country: c.country, registered: Number(c.registered), played: Number(c.played), active30: Number(c.active30) }));
  const known = all
    .filter((c) => c.country !== 'unknown')
    .sort((a, b) => b.registered - a.registered || b.played - a.played || a.country.localeCompare(b.country));
  return {
    generatedAt: input.now.toISOString(),
    visitors: input.visitors,
    played: { total: Number(row.played), since: row.since },
    registered: Number(row.registered),
    active: { last30Days: Number(row.d30), last7Days: Number(row.d7), last24Hours: input.last24Hours },
    countries: known.slice(0, TOP_COUNTRIES),
    countriesCount: known.length,
    noCountry: all.filter((c) => c.country === 'unknown').reduce((n, c) => n + c.registered, 0),
  };
}

export const mainNumbersRepo = {
  /** One pass over the accounts and the activity rollup. */
  async totals(): Promise<MainNumbersRow> {
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
      const [row] = await tx<MainNumbersRow[]>`
        WITH real_users AS MATERIALIZED (
          SELECT u.id, COALESCE(NULLIF(upper(btrim(u.country)), ''), 'unknown') AS country
            FROM public.users u
           WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND NOT u.is_deleted
        ),
        -- As hq.analytics_snapshot: an account deleted or flagged since its day was rolled up stops counting.
        activity AS MATERIALIZED (
          SELECT ad.ident, ad.user_id, max(ad.day) AS last_day
            FROM hq.activity_days ad
           WHERE ad.user_id IS NULL OR ad.user_id IN (SELECT id FROM real_users)
           GROUP BY ad.ident, ad.user_id
        ),
        people AS (SELECT ident, max(last_day) AS last_day FROM activity GROUP BY ident),
        by_user AS (SELECT user_id, max(last_day) AS last_day FROM activity WHERE user_id IS NOT NULL GROUP BY user_id),
        today AS (SELECT (now() AT TIME ZONE 'Asia/Tbilisi')::date AS d)
        SELECT (SELECT count(*) FROM real_users)::int AS registered,
               (SELECT count(*) FROM people)::int AS played,
               (SELECT count(*) FROM people, today WHERE last_day > d - 30)::int AS d30,
               (SELECT count(*) FROM people, today WHERE last_day > d - 7)::int AS d7,
               (SELECT min(day)::text FROM hq.activity_days) AS since,
               COALESCE((
                 SELECT jsonb_agg(c) FROM (
                   SELECT ru.country, count(*)::int AS registered, count(bu.user_id)::int AS played,
                          (count(*) FILTER (WHERE bu.last_day > today.d - 30))::int AS active30
                     FROM real_users ru
                     LEFT JOIN by_user bu ON bu.user_id = ru.id
                    CROSS JOIN today
                    GROUP BY ru.country
                 ) c
               ), '[]'::jsonb) AS countries`;
      return row!;
    });
  },

  /** Everyone who played in the last 24 hours, straight from the play tables (the rollup is per day). */
  async last24Hours(): Promise<number> {
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
      const [row] = await tx<{ n: number }[]>`
        SELECT count(DISTINCT ident)::int AS n FROM hq.activity_source(now() - interval '24 hours', now())`;
      return row?.n ?? 0;
    });
  },

  /** Visitors in our own events, which hold less history than PostHog. Null when there are none (or no table). */
  async ownVisitors(): Promise<VisitorsEver | null> {
    try {
      return await withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
        const [row] = await tx<{ n: number; since: string | null }[]>`
          SELECT count(DISTINCT distinct_id)::int AS n, (min(ts) AT TIME ZONE 'Asia/Tbilisi')::date::text AS since
            FROM analytics.events WHERE event = '$pageview' AND source = 'web'`;
        return row && row.n > 0 ? { total: row.n, since: row.since, source: 'own' as const } : null;
      });
    } catch (err) {
      logger.warn({ err }, 'hq: main numbers could not count our own visitors');
      return null;
    }
  },
};

type Deps = {
  repo: typeof mainNumbersRepo;
  posthogVisitors: () => Promise<{ total: number; since: string | null } | null>;
  /** Brings the activity rollup up to date (the analytics snapshot refreshes it as it reads). */
  refresh: () => Promise<unknown>;
};

const defaults: Deps = { repo: mainNumbersRepo, posthogVisitors: fetchPosthogVisitorsEver, refresh: () => hqAnalyticsService.analytics(30) };

export async function computeMainNumbers(now: () => number = Date.now, deps: Deps = defaults): Promise<MainNumbers> {
  // One after the other, like the analytics page: never fan heavy reads out over the small pool.
  await deps.refresh();
  const row = await deps.repo.totals();
  const last24Hours = await deps.repo.last24Hours();
  const fromPosthog = await deps.posthogVisitors();
  const visitors: VisitorsEver | null = fromPosthog ? { ...fromPosthog, source: 'posthog' } : await deps.repo.ownVisitors();
  return buildMainNumbers({ row, last24Hours, visitors, now: new Date(now()) });
}

let cached: { at: number; value: MainNumbers } | null = null;
let running: Promise<MainNumbers> | null = null;

function recompute(now: () => number): Promise<MainNumbers> {
  if (running) return running;
  running = computeMainNumbers(now)
    .then((value) => {
      cached = { at: now(), value };
      return value;
    })
    .finally(() => {
      running = null;
    });
  return running;
}

export const hqMainNumbers = {
  /** Fresh for 5 minutes; then the stale copy is returned at once (for up to 30 minutes) while a new one is computed. */
  async get(now: () => number = Date.now): Promise<MainNumbers> {
    const age = cached ? now() - cached.at : Infinity;
    if (cached && age < CACHE_MS) return cached.value;
    if (cached && age < STALE_MS) {
      recompute(now).catch((err) => logger.warn({ err }, 'hq: main numbers background refresh failed'));
      return cached.value;
    }
    return recompute(now);
  },
  clearCache(): void {
    cached = null;
    running = null;
  },
};
