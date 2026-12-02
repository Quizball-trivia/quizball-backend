import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { BADGE_BY_KEY, badgesVisible } from '../badges/badges.definitions.js';
import { earnedRecords, ownedTitles, publicBadgesFor } from '../badges/badges.compose.js';
import { nameCategories, type BadgeSummary } from '../badges/badges.flair.js';
import type { TitleSeal } from '../badges/badges.titles.js';
import { coinBuyable, itemMetaOf, type ItemAcquire, type ItemRarity } from '../items/items.meta.js';
import { ownedShares, type OwnedShare } from '../items/items.ownership.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { SHOWCASE_MAX } from './profile-privacy.js';

/**
 * A member's Collection (changelog 4b27, COLLECTIBLES-EARN-SYSTEM §4): everything they own that can be shown, Steam
 * inventory style: profile and Quiz Match cosmetics, kit, frames, earned titles and badges. Consumables (helplines,
 * chance cards), packs, chests and bundles are not collectibles. Never in it: when or how an item was got, purchase
 * rows, what was paid, quantities. The item's catalogue price is shown only while it is on sale for coins.
 */

export const COLLECTION_SLOTS = ['frame', 'jersey', 'kit', 'ball', 'celebration', 'card_animation', 'tifo', 'stadium', 'title', 'badge', 'style'] as const;
export type CollectionSlot = (typeof COLLECTION_SLOTS)[number];

export interface EarnPathView {
  source: 'badge' | 'road' | 'season_tier' | 'event';
  badge?: string;
  grade?: number;
  target: number | null;
  level?: number;
  season?: number;
  tier?: string;
  event?: string;
  place?: number;
}

export interface CollectionEntry {
  /** 'p:<product slug>' | 't:<title id>|<source ref>' | 'b:<badge ref>': the showcase picks these. */
  key: string;
  kind: 'item' | 'title' | 'badge';
  slot: CollectionSlot;
  /** Items: the store slot (jersey, boots, hair…) and its id (cosmetic itemId, avatar part id or avatar key). */
  part?: string;
  itemId?: string;
  name?: Record<string, string>;
  rarity: ItemRarity | null;
  /** Can't be bought (earned items, titles, badges). */
  earnedOnly: boolean;
  acquire?: ItemAcquire;
  /** Earned items: how many members own it (live share). */
  ownedShare?: { pct: number; below: boolean; owners: number } | null;
  /** Iconic items: the order it was earned in ("No. 7 · S3"; "of N" once its season closed). */
  serial?: { no: number; of: number | null; season: number | null } | null;
  path?: EarnPathView | null;
  /** Coin price while it's on sale (the catalogue's, not what anyone paid). */
  price?: number | null;
  title?: { id: string; seal: TitleSeal; params: Record<string, string> };
  badge?: BadgeSummary;
  /** Set per request: the viewer owns this item too. */
  viewerOwns?: boolean;
}

const COSMETIC_SLOTS: ReadonlySet<string> = new Set(['frame', 'card_animation', 'stadium', 'ball', 'celebration', 'tifo']);
const KIT: ReadonlySet<string> = new Set(['shorts', 'socks', 'boots']);
const STYLE: ReadonlySet<string> = new Set(['hair', 'glasses', 'facialHair', 'headwear', 'earwear']);
const RANK: Record<ItemRarity, number> = { starter: 0, common: 1, rare: 2, epic: 3, legendary: 4, iconic: 5 };
export const rarityRank = (r: ItemRarity | null | undefined): number => (r ? RANK[r] : -1);

/** A sold item's tier from its coin price (web `rarityOfPrice`: the bands every slot shares). */
function rarityOfPrice(price: number): ItemRarity | null {
  if (price <= 0) return null;
  if (price < 1500) return 'starter';
  if (price < 3000) return 'common';
  if (price < 5000) return 'rare';
  if (price < 8000) return 'epic';
  return 'legendary';
}

interface ProductRow {
  id: string;
  slug: string;
  type: 'cosmetic' | 'avatar';
  name: Record<string, string> | null;
  metadata: Record<string, unknown>;
  is_active: boolean;
  price_cents: number;
}

/** Where an owned product sits in the Collection (null: not a collectible). */
export function placeOf(p: Pick<ProductRow, 'type' | 'metadata'>): { slot: CollectionSlot; part: string; itemId: string } | null {
  const m = p.metadata ?? {};
  const slot = typeof m.slot === 'string' ? m.slot : null;
  if (p.type === 'cosmetic') {
    if (!slot || !COSMETIC_SLOTS.has(slot) || typeof m.itemId !== 'string') return null;
    if (m.game !== 'profile' && m.game !== 'zone_match') return null;
    return { slot: slot as CollectionSlot, part: slot, itemId: m.itemId };
  }
  if (typeof m.avatarPartId === 'string' && slot) {
    if (slot === 'frame' || slot === 'jersey') return { slot, part: slot, itemId: m.avatarPartId };
    if (KIT.has(slot)) return { slot: 'kit', part: slot, itemId: m.avatarPartId };
    if (STYLE.has(slot)) return { slot: 'style', part: slot, itemId: m.avatarPartId };
    return null;
  }
  if (typeof m.avatarKey === 'string') return { slot: 'style', part: 'avatar', itemId: m.avatarKey };
  return null;
}

function pathView(meta: ReturnType<typeof itemMetaOf>): EarnPathView | null {
  const earn = meta.earn;
  if (!earn) return null;
  if (earn.source === 'badge') {
    return { source: 'badge', badge: earn.badge, grade: earn.grade, target: BADGE_BY_KEY.get(earn.badge)?.thresholds[earn.grade - 1] ?? null, ...(earn.season ? { season: earn.season } : {}) };
  }
  if (earn.source === 'road') return { source: 'road', level: earn.level, season: earn.season, target: earn.level };
  if (earn.source === 'season_tier') return { source: 'season_tier', tier: earn.tier, target: null };
  return { source: 'event', event: earn.event, place: earn.place, target: null };
}

/** Earned-only first, then rarer, then by slot, then by name. */
export function compareEntries(a: CollectionEntry, b: CollectionEntry): number {
  if (a.earnedOnly !== b.earnedOnly) return a.earnedOnly ? -1 : 1;
  const r = rarityRank(b.rarity) - rarityRank(a.rarity);
  if (r !== 0) return r;
  const s = COLLECTION_SLOTS.indexOf(a.slot) - COLLECTION_SLOTS.indexOf(b.slot);
  if (s !== 0) return s;
  if (a.badge && b.badge && a.badge.grade !== b.badge.grade) return b.badge.grade - a.badge.grade;
  return (a.name?.en ?? a.title?.id ?? a.badge?.badge ?? a.key).localeCompare(b.name?.en ?? b.title?.id ?? b.badge?.badge ?? b.key);
}

/**
 * The order Iconic items were earned in, humans only: by when each owner qualified (the badge reached the item's grade,
 * from the grade history; else the grant's own event time; else the receipt), ties by member id. Never by grant time
 * alone, so a catch-up grant can't reorder people.
 */
async function serials(userId: string, products: Array<{ id: string; season: number | null; grade: number }>): Promise<Map<string, { no: number; of: number | null; season: number | null }>> {
  const out = new Map<string, { no: number; of: number | null; season: number | null }>();
  if (products.length === 0) return out;
  const rows = await sql<Array<{ product_id: string; no: number; total: number }>>`
    WITH wanted AS (
      SELECT * FROM unnest(${products.map((p) => p.id)}::uuid[], ${products.map((p) => p.grade)}::int[]) AS w(product_id, grade)
    ), q AS (
      SELECT r.product_id, r.user_id,
        -- The grant's own event time when its first grade already earned the item; else when a later grade was reached.
        min(CASE
          WHEN bg.id IS NULL THEN r.granted_at
          WHEN COALESCE((SELECT min(h.grade) FROM badge_grade_history h WHERE h.grant_id = bg.id), bg.grade) >= w.grade THEN bg.occurred_at
          ELSE COALESCE((SELECT min(h.at) FROM badge_grade_history h WHERE h.grant_id = bg.id AND h.grade >= w.grade), bg.occurred_at)
        END) AS at
      FROM item_grant_receipts r
      JOIN wanted w ON w.product_id = r.product_id
      JOIN users u ON u.id = r.user_id AND NOT (u.is_ai OR u.is_guest)
      LEFT JOIN badge_grants bg ON bg.id = CASE WHEN r.source_ref ~ '^grant:[0-9a-fA-F-]{36}$' THEN substr(r.source_ref, 7)::uuid END
      WHERE r.revoked_at IS NULL
      GROUP BY r.product_id, r.user_id
    )
    SELECT me.product_id,
      (SELECT count(*) FROM q o WHERE o.product_id = me.product_id AND (o.at, o.user_id) < (me.at, me.user_id))::int + 1 AS no,
      (SELECT count(*) FROM q o WHERE o.product_id = me.product_id)::int AS total
    FROM q me WHERE me.user_id = ${userId}`;
  const closed = new Set((await sql<Array<{ number: number }>>`SELECT number FROM seasons WHERE ends_at IS NOT NULL AND ends_at < now()`).map((s) => s.number));
  for (const row of rows) {
    const season = products.find((p) => p.id === row.product_id)?.season ?? null;
    out.set(row.product_id, { no: row.no, of: season !== null && closed.has(season) ? row.total : null, season });
  }
  return out;
}

/** Everything the member owns that the Collection shows, sorted. Bots never show earned items, titles or badges. */
export async function buildCollection(userId: string, opts: { isAi: boolean }): Promise<CollectionEntry[]> {
  const itemsOn = isSeason3ItemsEnabled();
  const products = await sql<ProductRow[]>`
    SELECT p.id, p.slug, p.type, p.name, p.metadata, p.is_active, p.price_cents
    FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
    WHERE ui.user_id = ${userId} AND p.type IN ('cosmetic', 'avatar')`;
  const shares: Map<string, OwnedShare> = itemsOn ? await ownedShares().catch((error: unknown) => {
    logger.warn({ err: error }, 'Owned shares not read for a collection');
    return new Map<string, OwnedShare>();
  }) : new Map();
  const entries: CollectionEntry[] = [];
  const iconic: Array<{ id: string; season: number | null; grade: number }> = [];
  const byId = new Map<string, CollectionEntry>();
  for (const p of products) {
    const place = placeOf(p);
    if (!place) continue;
    // Store frames, card moves, stadiums and Quiz Match looks exist only while Season 3 items are on.
    if (p.type === 'cosmetic' && !itemsOn) continue;
    const meta = itemMetaOf(p.metadata);
    const earnedOnly = meta.acquire === 'earn';
    if (earnedOnly && opts.isAi) continue;
    const buyable = coinBuyable(meta) && p.is_active;
    const rarity = meta.rarity ?? ((place.slot === 'jersey' || place.slot === 'kit') && coinBuyable(meta) ? rarityOfPrice(p.price_cents) : null);
    const share = earnedOnly ? shares.get(p.id) ?? null : null;
    const entry: CollectionEntry = {
      key: `p:${p.slug}`,
      kind: 'item',
      slot: place.slot,
      part: place.part,
      itemId: place.itemId,
      name: p.name ?? {},
      rarity,
      earnedOnly,
      acquire: meta.acquire,
      ownedShare: share ? { pct: share.pct, below: share.below, owners: share.owners } : null,
      path: meta.acquire === 'buy' ? null : pathView(meta),
      price: buyable ? p.price_cents : null,
    };
    if (rarity === 'iconic' && earnedOnly) iconic.push({ id: p.id, season: meta.season, grade: meta.earn?.source === 'badge' ? meta.earn.grade : 0 });
    entries.push(entry);
    byId.set(p.id, entry);
  }
  if (iconic.length > 0) {
    try {
      for (const [id, serial] of await serials(userId, iconic)) byId.get(id)!.serial = serial;
    } catch (error) {
      logger.warn({ err: error, userId }, 'Item serials not read');
    }
  }
  if (!opts.isAi && badgesVisible()) {
    const now = Date.now();
    const records = await earnedRecords(userId);
    const badges = await publicBadgesFor(userId, records);
    const titles = ownedTitles(records).filter((t) => !t.validUntil || Date.parse(t.validUntil) > now);
    await nameCategories(titles.map((t) => t.params));
    for (const t of titles) {
      entries.push({ key: `t:${t.id}|${t.ref}`, kind: 'title', slot: 'title', rarity: null, earnedOnly: true, title: { id: t.id, seal: t.seal, params: t.params } });
    }
    for (const b of badges.badges) {
      entries.push({ key: `b:${b.ref}`, kind: 'badge', slot: 'badge', rarity: null, earnedOnly: true, badge: b });
    }
  }
  return entries.sort(compareEntries);
}

/** The showcase: the member's picks still owned, in order; with none picked, their rarest (no badges, no style). */
export function resolveShowcase(entries: readonly CollectionEntry[], picked: readonly string[] | null): CollectionEntry[] {
  if (picked && picked.length > 0) {
    const byKey = new Map(entries.map((e) => [e.key, e]));
    return picked.flatMap((k) => byKey.get(k) ?? []).slice(0, SHOWCASE_MAX);
  }
  return entries.filter((e) => e.kind !== 'badge' && e.slot !== 'style' && (e.earnedOnly || rarityRank(e.rarity) >= RANK.rare)).slice(0, SHOWCASE_MAX);
}

export type CollectionFilter = 'all' | 'rare' | 'earned';

export function filterEntries(entries: readonly CollectionEntry[], filter: CollectionFilter, slot: CollectionSlot | null): CollectionEntry[] {
  return entries.filter((e) => {
    if (slot && e.slot !== slot) return false;
    if (filter === 'rare') return e.kind === 'item' && rarityRank(e.rarity) >= RANK.rare;
    if (filter === 'earned') return e.earnedOnly;
    return true;
  });
}

export interface CollectionSummary {
  /** Items and titles (badges counted apart). */
  items: number;
  earnedOnly: number;
  badges: number;
  bySlot: Partial<Record<CollectionSlot, number>>;
}

export function summarize(entries: readonly CollectionEntry[]): CollectionSummary {
  const bySlot: Partial<Record<CollectionSlot, number>> = {};
  let items = 0;
  let earnedOnly = 0;
  let badges = 0;
  for (const e of entries) {
    bySlot[e.slot] = (bySlot[e.slot] ?? 0) + 1;
    if (e.kind === 'badge') {
      badges += 1;
      continue;
    }
    items += 1;
    if (e.earnedOnly) earnedOnly += 1;
  }
  return { items, earnedOnly, badges, bySlot };
}
