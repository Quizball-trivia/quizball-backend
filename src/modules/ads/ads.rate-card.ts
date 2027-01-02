/**
 * The rate card: markets, placements, settings and the inventory, read from `ads.*` with a short in-memory cache.
 * The inventory is refreshed from the HQ analytics snapshot when that snapshot's computedAt changes and the last good
 * value is kept (in `ads.settings.inventory`) whenever the snapshot is unavailable.
 */
import { z } from 'zod';
import { sql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { logger } from '../../core/logger.js';
import { readOverview, usesOverview } from '../analytics-board/overview.js';
import { deriveInventory, fallbackInventory, isInventory } from './ads.inventory.js';
import type { AdsSettings, Inventory, Market, Placement, RateCard } from './ads.types.js';

/**
 * The pool or a transaction on it. postgres.js types a transaction through Omit<Sql, …>, which drops the tagged-template
 * call signatures the runtime object still has, so a transaction is handed out under the pool's type.
 */
export type Db = typeof sql;

/** Run `work` in one transaction (the pool's gated `sql.begin`: admission and SET LOCAL timeouts included). */
export function inTx<T>(work: (tx: Db) => Promise<T>): Promise<T> {
  return sql.begin((tx) => work(tx as unknown as Db)) as Promise<T>;
}

const CACHE_MS = 60_000;
const INVENTORY_CHECK_MS = 30 * 60_000;

export const DEFAULT_SETTINGS: AdsSettings = {
  loop: { slots: 8, seconds: 6, sponsorSlots: 6 },
  pricing: { minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 },
  pacing: { headroom: 1.15, sellableShare: 0.85, minChance: 0.02 },
  credits: { pilotDefaultCents: 10000, matchCapCents: 25000, validDays: 30 },
  estimate: { low: 0.8, high: 1.15, inViewRate: 0.93 },
  blockedIndustries: ['betting', 'alcohol', 'crypto'],
};

/** The largest budget a campaign can ever hold: the settings may not go above it (the columns are 32-bit integers). */
export const MAX_BUDGET_CENTS = 100_000_000;

/** Each setting as staff may store it. A stored value that does not parse falls back to its default. */
export const settingSchemas = {
  loop: z.object({
    slots: z.number().int().min(1).max(64),
    seconds: z.number().min(1).max(120),
    sponsorSlots: z.number().int().min(0).max(64),
  }).strict().refine((v) => v.sponsorSlots <= v.slots, 'Sponsors cannot have more slots than the loop has'),
  pricing: z.object({
    minBudgetCents: z.number().int().min(100).max(MAX_BUDGET_CENTS),
    maxBudgetCents: z.number().int().min(100).max(MAX_BUDGET_CENTS),
    minDays: z.number().int().min(1).max(365),
    maxDays: z.number().int().min(1).max(365),
    leadDays: z.number().int().min(0).max(60),
    horizonDays: z.number().int().min(1).max(730),
  }).strict()
    .refine((v) => v.minBudgetCents <= v.maxBudgetCents, 'The smallest budget cannot be above the largest')
    .refine((v) => v.minDays <= v.maxDays, 'The shortest campaign cannot be longer than the longest')
    .refine((v) => v.leadDays + v.minDays - 1 <= v.horizonDays, 'No campaign would fit before the horizon'),
  pacing: z.object({
    headroom: z.number().min(1).max(3),
    sellableShare: z.number().min(0.05).max(1),
    minChance: z.number().min(0).max(1),
  }).strict(),
  credits: z.object({
    pilotDefaultCents: z.number().int().min(0).max(10_000_00),
    matchCapCents: z.number().int().min(0).max(100_000_00),
    validDays: z.number().int().min(1).max(730),
  }).strict(),
  estimate: z.object({
    low: z.number().min(0.1).max(1),
    high: z.number().min(1).max(3),
    inViewRate: z.number().min(0.01).max(1),
  }).strict(),
  blockedIndustries: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(50),
} as const;
export type SettingKey = keyof typeof settingSchemas;
export const SETTING_KEYS = Object.keys(settingSchemas) as SettingKey[];

function parseSettings(rows: Array<{ key: string; value: unknown }>): AdsSettings {
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  const out = structuredClone(DEFAULT_SETTINGS) as unknown as Record<string, unknown>;
  for (const key of SETTING_KEYS) {
    const parsed = settingSchemas[key].safeParse(stored.get(key));
    if (parsed.success) out[key] = parsed.data;
    else if (stored.has(key)) logger.warn({ key }, 'Ads setting does not parse; using the default');
  }
  return out as unknown as AdsSettings;
}

export async function loadRateCard(db: Db): Promise<RateCard> {
  const markets = await db<Market[]>`
    SELECT code, iso::text AS iso, name, tier::int AS tier, enabled, sort FROM ads.markets ORDER BY sort, code`;
  const placements = await db<Placement[]>`
    SELECT id, name, kind, mode, base, coverage::float8 AS coverage, rates,
           freq::float8 AS freq, enabled, sort
      FROM ads.placements ORDER BY sort, id`;
  const settings = await db<Array<{ key: string; value: unknown }>>`SELECT key, value FROM ads.settings`;
  const stored = settings.find((s) => s.key === 'inventory')?.value;
  return {
    markets: [...markets],
    placements: [...placements],
    settings: parseSettings(settings),
    inventory: isInventory(stored) ? stored : fallbackInventory(),
  };
}

let cached: { card: RateCard; at: number } | undefined;
let loading: Promise<RateCard> | undefined;
let inventoryCheckedAt = 0;
let refreshing: Promise<void> | undefined;

/** The current rate card, at most a minute old on this replica. */
export async function getRateCard(): Promise<RateCard> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.card;
  loading ??= loadRateCard(sql)
    .then((card) => {
      cached = { card, at: Date.now() };
      return card;
    })
    .finally(() => { loading = undefined; });
  return loading;
}

export function clearRateCardCache(): void {
  cached = undefined;
  inventoryCheckedAt = 0;
}

/**
 * Bring the stored inventory up to date with the HQ snapshot. Never throws: when the snapshot cannot be read, or does
 * not carry usable numbers, the stored inventory stays as it is. `read` is replaceable for tests.
 */
export async function refreshInventory(read: () => Promise<Parameters<typeof deriveInventory>[0]> = readOverview): Promise<Inventory | null> {
  try {
    const overview = await read();
    const card = await loadRateCard(sql);
    if (card.inventory.source === 'snapshot' && card.inventory.asOf === overview.computedAt) return null;
    // Never go back to an older snapshot (another replica may have stored a newer one).
    if (card.inventory.source === 'snapshot' && Date.parse(overview.computedAt) < Date.parse(card.inventory.asOf)) return null;
    const next = deriveInventory(overview, card.markets, card.inventory);
    if (!next) {
      logger.warn({ computedAt: overview.computedAt }, 'Ads inventory: snapshot has no usable traffic; keeping the last good value');
      return null;
    }
    // Checked again in the write itself: another replica may have stored a newer one since the read above.
    const stored = await sql`
      INSERT INTO ads.settings AS s (key, value, updated_at) VALUES ('inventory', ${sql.json(next as unknown as Json)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        WHERE CASE WHEN s.value->>'source' = 'snapshot'
                   THEN (s.value->>'asOf')::timestamptz < (EXCLUDED.value->>'asOf')::timestamptz ELSE true END
      RETURNING key`;
    if (stored.length === 0) return null;
    cached = undefined;
    return next;
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'unknown' }, 'Ads inventory refresh skipped; keeping the last good value');
    return null;
  }
}

/** Kick a refresh off in the background, at most every half hour, where the HQ snapshot exists (production). */
export function refreshInventorySoon(): void {
  if (!usesOverview() || refreshing || Date.now() - inventoryCheckedAt < INVENTORY_CHECK_MS) return;
  inventoryCheckedAt = Date.now();
  refreshing = refreshInventory().then(() => undefined).finally(() => { refreshing = undefined; });
}
