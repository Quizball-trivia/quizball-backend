import { z } from 'zod';

const boolish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

export const analyticsQuerySchema = z.object({
  days: z.coerce.number().int().min(7).max(90).default(30),
  fresh: boolish.optional().default(false),
});
export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>;

export interface AnalyticsDay {
  date: string;
  newUsers: number;
  activePlayers: number;
  matches: number;
}

export interface AnalyticsPeriodBreakdown {
  quizball: number;
  members: number;
  guests: number;
  freecroco: number;
  tableDerby: number;
}

export interface Analytics {
  engine?: 'clickhouse';
  generatedAt: string;
  days: number;
  series: AnalyticsDay[];
  actives: {
    dau: number;
    wau: number;
    mau: number;
    breakdown?: {
      dau: AnalyticsPeriodBreakdown;
      wau: AnalyticsPeriodBreakdown;
      mau: AnalyticsPeriodBreakdown;
    };
  };
  /** All platforms combined in usersInclPartners = registeredUsers (Quizball) + freecrocoUsers + tableDerbyUsers. */
  totals: {
    registeredUsers: number;
    freecrocoUsers?: number;
    tableDerbyUsers?: number;
    usersInclPartners?: number;
  };
  tableDerby?: {
    day: string;
    updatedAt: string;
    totalUsers: number;
    dau: number;
    wau: number;
    mau: number;
    /** Whether dau/wau/mau are included in `actives` (its latest day is today). */
    inActives: boolean;
  } | null;
  modes: { mode: string; matches: number; share: number }[];
  modesByDay: ({ date: string } & Record<string, number | string>)[];
  modeLabels: Record<string, string>;
  countries: { country: string; players: number; registered: number }[];
  /** Sums over every country, before the top-30 cut. */
  countriesTotalPlayers: number;
  countriesTotalRegistered: number;
  retention: { cohortStart: string; size: number; d1: number | null; d7: number | null; d30: number | null }[];
}

/** The main numbers at the top of the HQ home page (see hq.main-numbers.ts for where each comes from). */
export interface MainNumbers {
  engine?: 'clickhouse';
  generatedAt: string;
  /** Unique visitors ever. `since` is the first day counted; null when no source could be read. */
  visitors: { total: number; since: string | null; source: 'posthog' | 'own' } | null;
  /** Players and guests who played at least one game, from `since`. */
  played: { total: number; since: string | null };
  registered: number;
  active: { last30Days: number; last7Days: number; last24Hours: number };
  /**
   * Visitors of the last 30 days in the 15 biggest countries, biggest first. Not of all time like `visitors`: that
   * is not kept by country. Null when it could not be read.
   */
  visitorCountries: { country: string; visitors: number }[] | null;
  /**
   * Every country with registered players, by the country on the account, most registered first; `played` is ever,
   * the actives are the last 30 and 7 days. Guests, partner players and accounts without a country are in the totals
   * above and in no country, so these add up to less. `active7` is null where that count is not kept.
   */
  countries: { country: string; registered: number; played: number; active30: number; active7: number | null }[];
}

export type PosthogAnalytics =
  | { connected: false }
  | { connected: true; error: string }
  | {
      connected: true;
      engine?: 'clickhouse';
      generatedAt?: string;
      source?: 'own' | 'posthog';
      visitorsByDay: { date: string; visitors: number; pageviews: number }[];
      topCountries: { country: string; visitors: number }[];
      topReferrers: { source: string; visitors: number }[];
      topPages: { path: string; views: number }[];
      funnel: { visitors: number; signups?: number; firstMatch?: number };
    };
