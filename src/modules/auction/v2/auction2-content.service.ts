import { displayLeagueName } from '../auction-content.service.js';
import { auction2ContentRepo } from './auction2-content.repo.js';
import {
  buildCategoryPool,
  isPoolPlayable,
  poolCounts,
  poolShortfall,
  type Auction2Category,
  type Auction2PoolCounts,
} from './auction2.categories.js';
import { buildPackPool, isPackPlayable, type Auction2Pack } from './auction2.packs.js';
import type { Auction2CardPool } from './auction2.types.js';

/**
 * A pool is a few hundred footballers and changes only when content does, so
 * it is cached per category for a few minutes instead of queried per lot.
 * A match takes its pool once, at creation, and keeps that copy to the end.
 */
const POOL_TTL_MS = 5 * 60_000;

export interface Auction2ResolvedPool {
  /** What the match is played with: a pack, or (until the cutover) a legacy category. */
  category: Pick<Auction2Category, 'id' | 'slug' | 'title'>;
  pool: Auction2CardPool;
  counts: Auction2PoolCounts;
}

const cache = new Map<string, { at: number; value: Promise<Auction2ResolvedPool> }>();

/** The league season in progress: July starts a new one (2026-12 → 2026, 2027-03 → 2026). */
export function currentSeasonStartYear(now: Date): number {
  return now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
}

async function loadPool(category: Auction2Category, now: Date): Promise<Auction2ResolvedPool> {
  const rows = category.kind === 'season'
    ? await auction2ContentRepo.listSeasonCandidates(category.seasonStartYear!)
    // "Recent" = this season or the last: an older season says nothing about today's form.
    : await auction2ContentRepo.listCurrentCandidates(currentSeasonStartYear(now) - 1);
  const pool = buildCategoryPool(rows, category, now, displayLeagueName);
  return { category, pool, counts: poolCounts(pool) };
}

const packCache = new Map<string, { at: number; value: Promise<Auction2ResolvedPool> }>();

async function loadPackPool(pack: Auction2Pack): Promise<Auction2ResolvedPool> {
  const pool = buildPackPool(await auction2ContentRepo.listPackCards(pack.id), pack.ratingBasis);
  return { category: { id: pack.id, slug: pack.slug, title: pack.title }, pool, counts: poolCounts(pool) };
}

function getPackPool(pack: Auction2Pack, now: Date): Promise<Auction2ResolvedPool> {
  const hit = packCache.get(pack.id);
  if (hit && now.getTime() - hit.at < POOL_TTL_MS) return hit.value;
  const value = loadPackPool(pack);
  packCache.set(pack.id, { at: now.getTime(), value });
  value.catch(() => { if (packCache.get(pack.id)?.value === value) packCache.delete(pack.id); });
  return value;
}

export class Auction2NoPlayableCategoryError extends Error {
  constructor() {
    super('No Auction 2.0 category has enough players for a match');
    this.name = 'Auction2NoPlayableCategoryError';
  }
}

export const auction2ContentService = {
  async getPool(category: Auction2Category, now: Date = new Date()): Promise<Auction2ResolvedPool> {
    const hit = cache.get(category.id);
    if (hit && now.getTime() - hit.at < POOL_TTL_MS) return hit.value;
    const value = loadPool(category, now);
    cache.set(category.id, { at: now.getTime(), value });
    // A failed load must not be served for five minutes.
    value.catch(() => { if (cache.get(category.id)?.value === value) cache.delete(category.id); });
    return value;
  },

  /**
   * The category a ranked match is played in: a random one of the active
   * ranked-rotation categories that can fill four squads.
   */
  async pickRankedPool(random: () => number = Math.random, now: Date = new Date()): Promise<Auction2ResolvedPool> {
    // Packs first. Categories are the pre-pack model, used only while no pack is live.
    const packs = await auction2ContentRepo.listRankedPacks();
    const packPools = (await Promise.all(packs.map((pack) => getPackPool(pack, now)))).filter((entry) => isPackPlayable(entry.pool));
    if (packPools.length > 0) return packPools[Math.min(packPools.length - 1, Math.floor(random() * packPools.length))];
    const categories = await auction2ContentRepo.listRankedCategories();
    const resolved = await Promise.all(categories.map((category) => this.getPool(category, now)));
    const playable = resolved.filter((entry) => isPoolPlayable(entry.pool));
    if (playable.length === 0) throw new Auction2NoPlayableCategoryError();
    return playable[Math.min(playable.length - 1, Math.floor(random() * playable.length))];
  },

  /**
   * The pool of a match already in progress. The category is looked up by id
   * whatever its status: archiving a category must not starve the matches
   * still playing it. A category that no longer exists gives an empty pool
   * (the engine then fills squads with academy players).
   */
  async getPoolByCategoryId(categoryId: string | null | undefined, now: Date = new Date()): Promise<Auction2CardPool> {
    if (!categoryId) return {};
    const packHit = packCache.get(categoryId);
    if (packHit && now.getTime() - packHit.at < POOL_TTL_MS) return (await packHit.value).pool;
    const pack = await auction2ContentRepo.getPack(categoryId);
    if (pack) return (await getPackPool(pack, now)).pool;
    const hit = cache.get(categoryId);
    if (hit && now.getTime() - hit.at < POOL_TTL_MS) return (await hit.value).pool;
    const category = await auction2ContentRepo.getCategory(categoryId);
    if (!category) return {};
    return (await this.getPool(category, now)).pool;
  },

  /** For HQ: what a category would serve right now, uncached. */
  async previewCategory(category: Auction2Category, now: Date = new Date()): Promise<Auction2ResolvedPool & {
    playable: boolean;
    shortfall: Partial<Auction2PoolCounts>;
  }> {
    const resolved = await loadPool(category, now);
    return { ...resolved, playable: isPoolPlayable(resolved.pool), shortfall: poolShortfall(resolved.pool) };
  },

  clearCache(): void {
    cache.clear();
    packCache.clear();
  },
};
