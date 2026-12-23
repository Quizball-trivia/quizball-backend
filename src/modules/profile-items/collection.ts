import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { BADGE_BY_KEY, BADGE_DEFS, CLASSIC_IDS, badgesVisible } from '../badges/badges.definitions.js';
import { earnedRecords, ownedTitles, publicBadgesFor } from '../badges/badges.compose.js';
import { nameCategories, type BadgeSummary } from '../badges/badges.flair.js';
import { familyOffered } from '../badges/badges.offered.js';
import { TITLE_DEFS, type TitleSeal } from '../badges/badges.titles.js';
import { coinBuyable, itemMetaOf, type ItemAcquire, type ItemRarity } from '../items/items.meta.js';
import { ownedShares, type OwnedShare } from '../items/items.ownership.js';
import { roadItemsLive } from '../season-road/season-road.flags.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';

/**
 * A member's Collection (changelog 4b27, owner 12-02 v3: "leave only the things you need to EARN"): every earn-only
 * collectible, each marked earned or not — earned frames, Road / badge / ranked / Top Fan / GOAT / event items in every
 * slot, titles and badges. Anything that can be bought (store frames, jerseys, kit, balls, celebrations, tifos,
 * stadiums, card moves, style) is not a collectible here; it lives in the locker. Never in it: when or how an item was
 * got, purchase rows, what was paid, quantities.
 */

export const COLLECTION_SLOTS = ['frame', 'jersey', 'kit', 'ball', 'celebration', 'card_animation', 'tifo', 'stadium', 'title', 'badge', 'style'] as const;
export type CollectionSlot = (typeof COLLECTION_SLOTS)[number];

export interface EarnPathView {
  source: 'badge' | 'road' | 'season_tier' | 'event' | 'ranked_wins';
  badge?: string;
  wins?: number;
  grade?: number;
  target: number | null;
  level?: number;
  season?: number;
  tier?: string;
  event?: string;
  place?: number;
}

export interface CollectionEntry {
  /** 'p:<product slug>' | 't:<title id>|<source ref>' | 'b:<badge ref>'; not held: 'tl:<title id>' | 'bl:<badge>'. */
  key: string;
  kind: 'item' | 'title' | 'badge';
  slot: CollectionSlot;
  /** The member holds it (a bot never holds an earned item). */
  owned: boolean;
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
  if (earn.source === 'ranked_wins') return { source: 'ranked_wins', wins: earn.wins, season: earn.season, target: earn.wins };
  return { source: 'event', event: earn.event, place: earn.place, target: null };
}

/** Owned first, then earned-only, then rarer, then by slot, then by name. */
export function compareEntries(a: CollectionEntry, b: CollectionEntry): number {
  if (a.owned !== b.owned) return a.owned ? -1 : 1;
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

const CATALOGUE_MS = 5 * 60_000;
let catalogueCache: { at: number; rows: ProductRow[] } | null = null;
export const resetCatalogueForTests = (): void => {
  catalogueCache = null;
};

/** Every earn-only collectible, on sale or not (one read, kept 5 minutes). */
async function catalogue(): Promise<ProductRow[]> {
  if (catalogueCache && Date.now() - catalogueCache.at < CATALOGUE_MS) return catalogueCache.rows;
  const rows = await sql<ProductRow[]>`
    SELECT id, slug, type, name, metadata, is_active, price_cents FROM store_products
    WHERE type IN ('cosmetic', 'avatar') AND (metadata->>'acquire' = 'earn' OR metadata @> '{"rewardOnly":true}')`;
  catalogueCache = { at: Date.now(), rows: rows.filter((r) => placeOf(r) && itemMetaOf(r.metadata).acquire === 'earn') };
  return catalogueCache.rows;
}

/** How a title is earned, for its sheet and the viewer's progress (the badge and grade behind it). */
function titlePath(def: (typeof TITLE_DEFS)[number]): EarnPathView | null {
  const src = def.source;
  if (src.kind === 'grant') return { source: 'badge', badge: src.badge, grade: src.minGrade, target: BADGE_BY_KEY.get(src.badge)?.thresholds[src.minGrade - 1] ?? null };
  if (src.kind === 'legacy') return { source: 'badge', badge: src.achievement, grade: 0, target: null };
  if (src.kind === 'event') return { source: 'event', event: src.event, place: src.places[0] ?? 1, target: null };
  return null;
}

/** Badges anyone can hold that the cabinet lists while locked: the classics and the unscoped live badges (not Professor, a title source). */
function lockableBadges(): Array<{ badge: string; family: BadgeSummary['family'] }> {
  return [
    ...CLASSIC_IDS.map((id) => ({ badge: id as string, family: 'classics' as BadgeSummary['family'] })),
    ...BADGE_DEFS.filter((d) => (d.source === 'facts' || d.source === 'derived') && d.scope === 'none' && d.key !== 'professor')
      .map((d) => ({ badge: d.key, family: d.family as BadgeSummary['family'] })),
  ];
}

/**
 * The whole Collection of a member, sorted: the catalogue with what they hold marked owned, their titles and badges
 * (held ones per source, then the ones not held yet). Bots never hold an earned item, title or badge.
 */
export async function buildCollection(userId: string, opts: { isAi: boolean }): Promise<CollectionEntry[]> {
  const itemsOn = isSeason3ItemsEnabled();
  const roadLive = roadItemsLive();
  const [all, ownedRows] = await Promise.all([
    catalogue(),
    sql<ProductRow[]>`
      SELECT p.id, p.slug, p.type, p.name, p.metadata, p.is_active, p.price_cents
      FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
      WHERE ui.user_id = ${userId} AND p.type IN ('cosmetic', 'avatar')`,
  ]);
  const ownedIds = new Set(ownedRows.map((r) => r.id));
  // Earn-only items the member holds that the catalogue no longer lists (a retired reward) still count as theirs.
  const products = [...all, ...ownedRows.filter((r) => itemMetaOf(r.metadata).acquire === 'earn' && !all.some((c) => c.id === r.id))];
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
    const owned = ownedIds.has(p.id) && !(earnedOnly && opts.isAi);
    // The Road's items are listed while the Road is live (as in the Earn row); one already held stays listed.
    if (meta.earn?.source === 'road' && !roadLive && !owned) continue;
    // Frames are not tied to rank (owner 2026-12-20): a tier's frame is never offered as a rank reward.
    if (meta.earn?.source === 'season_tier' && !owned) continue;
    const buyable = coinBuyable(meta) && p.is_active;
    const rarity = meta.rarity ?? ((place.slot === 'jersey' || place.slot === 'kit') && coinBuyable(meta) ? rarityOfPrice(p.price_cents) : null);
    const share = earnedOnly ? shares.get(p.id) ?? null : null;
    const entry: CollectionEntry = {
      key: `p:${p.slug}`,
      kind: 'item',
      slot: place.slot,
      owned,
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
    if (owned && rarity === 'iconic' && earnedOnly) iconic.push({ id: p.id, season: meta.season, grade: meta.earn?.source === 'badge' ? meta.earn.grade : 0 });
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
  if (badgesVisible()) {
    const now = Date.now();
    const records = opts.isAi ? null : await earnedRecords(userId);
    const titles = records ? ownedTitles(records).filter((t) => !t.validUntil || Date.parse(t.validUntil) > now) : [];
    const badges = records ? (await publicBadgesFor(userId, records)).badges : [];
    await nameCategories(titles.map((t) => t.params));
    for (const t of titles) {
      entries.push({ key: `t:${t.id}|${t.ref}`, kind: 'title', slot: 'title', owned: true, rarity: null, earnedOnly: true, title: { id: t.id, seal: t.seal, params: t.params } });
    }
    const heldTitles = new Set(titles.map((t) => t.id));
    for (const def of TITLE_DEFS) {
      // Not offered while it can't be earned: no source yet, a one-off event that is over, a past season's award, or
      // its feature is switched off (the Season Road's titles).
      if (def.source.kind === 'pending' || (def.source.kind === 'event' && def.source.event === 'world_cup') || def.group === 'season' || !familyOffered(def.group) || heldTitles.has(def.id)) continue;
      entries.push({ key: `tl:${def.id}`, kind: 'title', slot: 'title', owned: false, rarity: null, earnedOnly: true, title: { id: def.id, seal: def.seal, params: {} }, path: titlePath(def) });
    }
    for (const b of badges) entries.push({ key: `b:${b.ref}`, kind: 'badge', slot: 'badge', owned: true, rarity: null, earnedOnly: true, badge: b });
    const heldBadges = new Set(badges.map((b) => b.badge));
    for (const b of lockableBadges()) {
      if (heldBadges.has(b.badge)) continue;
      entries.push({ key: `bl:${b.badge}`, kind: 'badge', slot: 'badge', owned: false, rarity: null, earnedOnly: true, badge: { ref: '', badge: b.badge, family: b.family, grade: 0, params: {} } });
    }
  }
  return entries.sort(compareEntries);
}

export type CollectionFilter = 'all' | 'rare' | 'earned';
export type CollectionScope = 'all' | 'owned';

export function filterEntries(entries: readonly CollectionEntry[], filter: CollectionFilter, slot: CollectionSlot | null, scope: CollectionScope = 'all'): CollectionEntry[] {
  return entries.filter((e) => {
    if (scope === 'owned' && !e.owned) return false;
    if (slot && e.slot !== slot) return false;
    if (filter === 'rare') return e.kind === 'item' && rarityRank(e.rarity) >= RANK.rare;
    if (filter === 'earned') return e.earnedOnly;
    return true;
  });
}

export interface CollectionSummary {
  /** Collected / in the catalogue, every slot together (titles and badges included). */
  owned: number;
  total: number;
  /** Owned earned-only items and titles (badges apart). */
  earnedOnly: number;
  /** Badges held. */
  badges: number;
  bySlot: Partial<Record<CollectionSlot, { owned: number; total: number }>>;
}

export function summarize(entries: readonly CollectionEntry[]): CollectionSummary {
  const bySlot: Partial<Record<CollectionSlot, { owned: number; total: number }>> = {};
  let owned = 0;
  let earnedOnly = 0;
  let badges = 0;
  for (const e of entries) {
    const slot = (bySlot[e.slot] ??= { owned: 0, total: 0 });
    slot.total += 1;
    if (!e.owned) continue;
    slot.owned += 1;
    owned += 1;
    if (e.kind === 'badge') badges += 1;
    else if (e.earnedOnly) earnedOnly += 1;
  }
  return { owned, total: entries.length, earnedOnly, badges, bySlot };
}
