import { readOverview, usesOverview } from '../analytics-board/overview.js';
import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import type { ReadPriority } from '../analytics-board/analytics-board.db.js';
import { clearHqAnalyticsCache, readThroughHqCache, warmHqCacheScope } from './hq.analytics-cache.js';
import { unifiedMainNumbersData } from './hq.analytics-unified.repo.js';
import type { MainNumbers } from './hq.schemas.js';

// The company's main numbers, for the top of the HQ home page: how many people ever visited, how many of them
// played, how many registered, how many played lately, and each of those by country.
//
// Where each comes from:
//   visitors    PostHog, every $pageview it holds; when PostHog is not connected or does not answer, our own
//               events (analytics.events), which start later. `since` says how far back the count goes. Either way
//               a browser that later signed in counts once, as that account.
//   played      hq.activity_days, the same identities as the Active numbers (registered players and guests, every
//               play surface), from the first day the rollup holds. A guest who later made an account is one person.
//   registered  real accounts (no bots, seeds, guests or deleted).
//   active      the same identities over the last 30 and 7 Georgia days (today included) and the last 24 hours.
//   countries   registered accounts by the country on the account; guests have none.

export interface MainNumbersRow {
  registered: number;
  played: number;
  d30: number;
  d7: number;
  since: string | null;
  countries: { country: string; registered: number; played: number; active30: number; active7?: number }[];
}

export interface VisitorsEver {
  total: number;
  /** First day counted (YYYY-MM-DD), when known. */
  since: string | null;
  source: 'posthog' | 'own';
}

/** Pure shaping (exported for tests): countries with the most registered players first; accounts without one are left out. */
export function buildMainNumbers(input: { row: MainNumbersRow; last24Hours: number; visitors: VisitorsEver | null; visitorCountries?: MainNumbers['visitorCountries']; now: Date }): MainNumbers {
  const { row } = input;
  const countries = row.countries
    .filter((c) => c.country !== 'unknown')
    .map((c) => ({ country: c.country, registered: Number(c.registered), played: Number(c.played), active30: Number(c.active30), active7: c.active7 === undefined ? null : Number(c.active7) }))
    .sort((a, b) => b.registered - a.registered || b.played - a.played || a.country.localeCompare(b.country));
  return {
    generatedAt: input.now.toISOString(),
    visitors: input.visitors,
    played: { total: Number(row.played), since: row.since },
    registered: Number(row.registered),
    active: { last30Days: Number(row.d30), last7Days: Number(row.d7), last24Hours: input.last24Hours },
    visitorCountries: input.visitorCountries ?? null,
    countries,
  };
}

export const mainNumbersRepo = {
  /** One pass over the accounts and the activity rollup, which is brought up to date first. */
  async totals(): Promise<MainNumbersRow> {
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
      // Today's plays reach the rollup here (it re-rolls today and yesterday when it is over a minute old), so the
      // totals never depend on another page having been opened lately.
      await tx`SELECT hq.ensure_activity_days((now() AT TIME ZONE 'Asia/Tbilisi')::date - 29)`;
      const [row] = await tx<MainNumbersRow[]>`
        WITH real_users AS MATERIALIZED (
          SELECT u.id, COALESCE(NULLIF(upper(btrim(u.country)), ''), 'unknown') AS country
            FROM public.users u
           WHERE NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND NOT u.is_deleted
        ),
        -- As hq.analytics_snapshot: an account deleted or flagged since its day was rolled up stops counting.
        -- A guest who made an account since an old day was rolled up is that member (days older than the rollup's
        -- own repair window keep the guest ident, so it is resolved here).
        linked AS MATERIALIZED (SELECT l.ident, l.member_id FROM hq.linked_guest_idents() l),
        activity AS MATERIALIZED (
          -- Only who it is changes: a day played as a guest stays out of the member's country, as in the rollup.
          SELECT COALESCE('u:' || l.member_id::text, ad.ident) AS ident, ad.user_id, max(ad.day) AS last_day
            FROM hq.activity_days ad
            LEFT JOIN linked l ON ad.user_id IS NULL AND l.ident = ad.ident
           WHERE ad.user_id IS NULL OR ad.user_id IN (SELECT id FROM real_users)
           GROUP BY 1, 2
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
                          (count(*) FILTER (WHERE bu.last_day > today.d - 30))::int AS active30,
                          (count(*) FILTER (WHERE bu.last_day > today.d - 7))::int AS active7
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

  /**
   * Visitors in our own events, which hold less history than PostHog: a browser that signed in counts as its
   * account, like the analytics pages. Null when there are none (or no table).
   */
  async ownVisitors(): Promise<VisitorsEver | null> {
    try {
      return await withStatementTimeout(async (t) => {
        const tx = t as unknown as typeof sql;
        const [row] = await tx<{ n: number; since: string | null }[]>`
          WITH idl AS (
            SELECT DISTINCT ON (i.props->>'$anon_distinct_id') i.props->>'$anon_distinct_id' AS anon, i.user_id
              FROM analytics.events i
             WHERE i.event = '$identify' AND i.user_id IS NOT NULL AND i.props ? '$anon_distinct_id'
             ORDER BY i.props->>'$anon_distinct_id', i.ts
          )
          SELECT count(DISTINCT COALESCE(l.user_id::text, e.user_id::text, e.distinct_id))::int AS n,
                 (min(e.ts) AT TIME ZONE 'Asia/Tbilisi')::date::text AS since
            FROM analytics.events e
            LEFT JOIN idl l ON l.anon = e.distinct_id
           WHERE e.event = '$pageview' AND e.source = 'web'`;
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
};

const defaults: Deps = { repo: mainNumbersRepo, posthogVisitors: async () => null };

export async function computeMainNumbers(now: () => number = Date.now, deps?: Deps): Promise<MainNumbers> {
  if (deps) {
    const row = await deps.repo.totals();
    const last24Hours = await deps.repo.last24Hours();
    const fromPosthog = await deps.posthogVisitors();
    const visitors: VisitorsEver | null = fromPosthog ? { ...fromPosthog, source: 'posthog' } : await deps.repo.ownVisitors();
    return buildMainNumbers({ row, last24Hours, visitors, now: new Date(now()) });
  }
  const { row, todayActive, visitors } = await unifiedMainNumbersData('interactive');
  return buildMainNumbers({ row, last24Hours: todayActive, visitors, now: new Date(now()) });
}

async function computeMainNumbersWithPriority(priority: ReadPriority, now: () => number = Date.now): Promise<MainNumbers> {
  const { row, todayActive, visitors } = await unifiedMainNumbersData(priority);
  return buildMainNumbers({ row, last24Hours: todayActive, visitors, now: new Date(now()) });
}

export const hqMainNumbers = {
  /** 2-tier L1 + L2 Redis cache: fresh for 5 minutes, same-day SWR with Redis lock. */
  get(optsOrNow: (() => number) | { fresh?: boolean; now?: () => number } = {}): Promise<MainNumbers> {
    if (usesOverview())
      return readOverview().then(({ core, computedAt, tiles, website }) => {
        const [today, week, month] = tiles['12142642'];
        const row: MainNumbersRow = {
          registered: Number(tiles['11916540'][0].registered_members),
          played: core.totals.played + core.derby[0].total_users,
          since: core.totals.since,
          d30: Number(month.including_guests),
          d7: Number(week.including_guests),
          countries: core.countries,
        };
        return {
          ...buildMainNumbers({
            row,
            last24Hours: Number(today.including_guests),
            visitors: { ...core.visitors, source: 'own' },
            visitorCountries: website[30].topCountries.filter((c) => c.country !== 'unknown').sort((a, b) => b.visitors - a.visitors),
            now: new Date(computedAt),
          }),
          engine: 'clickhouse' as const,
        };
      });
    const opts = typeof optsOrNow === 'function' ? { now: optsOrNow } : optsOrNow;
    const now = opts.now ?? Date.now;
    return readThroughHqCache('main', () => computeMainNumbersWithPriority('interactive', now), opts);
  },

  warm(): Promise<'warmed' | 'skipped'> {
    if (usesOverview()) return Promise.resolve('skipped');
    return warmHqCacheScope('main', () => computeMainNumbersWithPriority('background'));
  },

  clearCache(): void {
    clearHqAnalyticsCache();
  },
};

export { defaults as _mainNumbersDefaults };
