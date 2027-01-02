/** Shapes shared by the QuizBall Ads module. Money is integer US cents; dates are YYYY-MM-DD. */

export const MEMBER_ROLES = ['owner', 'manager', 'creative', 'billing', 'viewer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const CAMPAIGN_STATUSES = ['draft', 'review', 'scheduled', 'running', 'paused', 'done', 'rejected', 'cancelled'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];
/** A campaign in one of these holds a budget and counts against the impressions still open in its cells. */
export const BOOKED_STATUSES = ['review', 'scheduled', 'running', 'paused'] as const;

export const BASES = ['board', 'queue', 'result', 'daily', 'home', 'kickoff'] as const;
export type Base = (typeof BASES)[number];

export interface Market {
  code: string;
  iso: string | null;
  name: string;
  tier: number;
  enabled: boolean;
  sort: number;
}

export interface Placement {
  id: string;
  name: string;
  kind: 'board' | 'card' | 'custom';
  mode: 'self' | 'assist';
  base: Base;
  coverage: number;
  /** CPM: cents per 1,000 viewable impressions in tier A, B, C markets. */
  rates: number[];
  freq: number;
  enabled: boolean;
  sort: number;
}

/** The board loop: `sponsorSlots` of its `slots` can carry sponsors, the rest always show the game's own panels. */
export interface LoopSettings { slots: number; seconds: number; sponsorSlots: number }
/** What a campaign may be: budget limits in cents, flight length in days, days of notice, how far ahead it may end. */
export interface PricingSettings { minBudgetCents: number; maxBudgetCents: number; minDays: number; maxDays: number; leadDays: number; horizonDays: number }
/** Pacing: `headroom` serves a little ahead of need, `sellableShare` of the forecast is sold, `minChance` keeps a cell alive. */
export interface PacingSettings { headroom: number; sellableShare: number; minChance: number }
export interface CreditSettings { pilotDefaultCents: number; matchCapCents: number; validDays: number }
export interface EstimateSettings { low: number; high: number; inViewRate: number }

export interface AdsSettings {
  loop: LoopSettings;
  pricing: PricingSettings;
  pacing: PacingSettings;
  credits: CreditSettings;
  estimate: EstimateSettings;
  blockedIndustries: string[];
}

/** Real traffic the prices and estimates are built on. Derived from the HQ analytics snapshot, never from gameplay tables. */
export interface Inventory {
  /** The snapshot's computedAt (ISO), or the date of the built-in constants. */
  asOf: string;
  source: 'snapshot' | 'fallback';
  visitors7: number;
  visitors30: number;
  views7: number;
  views30: number;
  daily: Array<{ date: string; visitors: number; pageviews: number }>;
  /** Visitors by ISO country code, 30 and 7 days. */
  countries30: Array<{ country: string; visitors: number }>;
  countries7: Array<{ country: string; visitors: number }>;
  /** Last week's visitors per market code, `row` included. */
  weekVisitors: Record<string, number>;
  /** 30-day visitors per market code, `row` included. */
  monthVisitors: Record<string, number>;
  /** A market's share of last week's visitors. */
  share: Record<string, number>;
  /** Weekly volume each placement's impressions are derived from. */
  bases: Record<Base, number>;
}

export interface RateCard {
  markets: Market[];
  placements: Placement[];
  settings: AdsSettings;
  inventory: Inventory;
}

export interface LineInput { placementId: string }

export interface CreativeSpec { text?: string; line?: string; bg?: string; fg?: string }
export interface CampaignCard { headline?: string; line?: string; code?: string; url?: string }
