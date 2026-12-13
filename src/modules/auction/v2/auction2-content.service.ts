import { logger } from '../../../core/logger.js';
import type { Auction2ManagerCard } from './auction2.managers.js';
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
import { buildMatchDeck, buildPackPool, isPackOpenTo, isPackPlayable, packSeatLimit, primeCardPicker, type Auction2AudienceMember, type Auction2Pack, type Auction2PackCardRow } from './auction2.packs.js';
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

interface PackContent extends Auction2ResolvedPool { pack: Auction2Pack; rows: Auction2PackCardRow[] }
const packCache = new Map<string, { at: number; value: Promise<PackContent> }>();

async function loadPackPool(pack: Auction2Pack): Promise<PackContent> {
  const rows = await auction2ContentRepo.listPackCards(pack.id);
  const pool = buildPackPool(rows, pack.ratingBasis);
  return { category: { id: pack.id, slug: pack.slug, title: pack.title }, pool, counts: poolCounts(pool), pack, rows };
}

/** The pack as one match plays it: a player with two cards shows the one this match drew, and the match is dealt its own deck from them. */
function poolForMatch(content: PackContent, matchId: string | null | undefined, seatCount?: number) {
  return matchId ? buildMatchDeck(buildPackPool(content.rows, content.pack.ratingBasis, primeCardPicker(matchId)), matchId, seatCount) : content.pool;
}

function getPackPool(pack: Auction2Pack, now: Date): Promise<PackContent> {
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

/** Each pack's managers, cached like its pool. */
const managerCache = new Map<string, { at: number; value: Promise<readonly Auction2ManagerCard[]> }>();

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
   *
   * `members` are the people at the table. A pack kept for an audience (a
   * country, a language) is drawn only when all of them belong to it; the
   * packs for everyone are always in the draw. If the table can draw nothing
   * that way (only audience packs are live), every playable pack is in:
   * an audience never stops a match from starting.
   */
  async pickRankedPool(
    random: () => number = Math.random,
    now: Date = new Date(),
    members: readonly Auction2AudienceMember[] = []
  ): Promise<Auction2ResolvedPool> {
    // Packs first. Categories are the pre-pack model, used only while no pack is live.
    const packs = await auction2ContentRepo.listRankedPacks();
    // The audience is read from the pack as just loaded, not from the cached pool: an edit to who a pack is for must not wait out the cache.
    const playablePacks = (await Promise.all(packs.map(async (pack) => ({ pack, entry: await getPackPool(pack, now) }))))
      .filter(({ entry }) => isPackPlayable(entry.pool));
    const open = playablePacks.filter(({ pack }) => isPackOpenTo(pack, members));
    const packPools = (open.length > 0 ? open : playablePacks).map(({ entry }) => entry);
    if (packPools.length > 0) return packPools[Math.min(packPools.length - 1, Math.floor(random() * packPools.length))];
    const categories = await auction2ContentRepo.listRankedCategories();
    const resolved = await Promise.all(categories.map((category) => this.getPool(category, now)));
    const playable = resolved.filter((entry) => isPoolPlayable(entry.pool));
    if (playable.length === 0) throw new Auction2NoPlayableCategoryError();
    return playable[Math.min(playable.length - 1, Math.floor(random() * playable.length))];
  },

  /**
   * The packs a host can choose for a friendly table: every active pack that can be played, whoever it is kept
   * for in ranked (friends choose what they play), each with the largest table it can seat.
   */
  async listFriendlyPacks(now: Date = new Date()): Promise<{ pack: Auction2Pack; counts: Auction2PoolCounts; maxSeats: number }[]> {
    const packs = (await auction2ContentRepo.listPacks()).filter((pack) => pack.status === 'active');
    const loaded = await Promise.all(packs.map(async (pack) => ({ pack, entry: await getPackPool(pack, now) })));
    return loaded
      .filter(({ entry }) => isPackPlayable(entry.pool))
      .map(({ pack, entry }) => ({ pack, counts: entry.counts, maxSeats: packSeatLimit(entry.pool) }));
  },

  /** The pack a friendly table plays: the host's choice when it can seat the table, else the first pack that can (the one for everyone first). Null when none can. */
  async pickFriendlyPool(packSlug: string | null | undefined, seatCount: number, now: Date = new Date()): Promise<Auction2ResolvedPool | null> {
    const packs = (await this.listFriendlyPacks(now)).filter((entry) => entry.maxSeats >= seatCount);
    const chosen = packs.find((entry) => entry.pack.slug === packSlug) ?? packs[0];
    return chosen ? getPackPool(chosen.pack, now) : null;
  },

  /**
   * The pool of a match already in progress. The category is looked up by id
   * whatever its status: archiving a category must not starve the matches
   * still playing it. A category that no longer exists gives an empty pool
   * (the engine then fills squads with academy players).
   */
  async getPoolByCategoryId(categoryId: string | null | undefined, now: Date = new Date(), matchId?: string | null, seatCount?: number): Promise<Auction2CardPool> {
    const [players, managers] = await Promise.all([this.getPlayerPoolByCategoryId(categoryId, now, matchId, seatCount), this.listManagers(categoryId, now)]);
    return { ...players, managers };
  },

  /** Who is at the table, for the packs kept for an audience. A failed read never fails a match: nobody is known, so only the packs for everyone are drawn. */
  async listAudienceMembers(userIds: readonly string[]): Promise<Auction2AudienceMember[]> {
    try {
      return await auction2ContentRepo.listAudienceMembers(userIds);
    } catch {
      return userIds.map(() => ({ country: null, language: null }));
    }
  },

  /**
   * The managers of the pack a match is played with, cached like the pools. A failed read never fails a match: it
   * serves the last good list (and retries next time), or none if there never was one.
   */
  async listManagers(packId: string | null | undefined, now: Date = new Date()): Promise<readonly Auction2ManagerCard[]> {
    if (!packId) return [];
    const hit = managerCache.get(packId);
    if (hit && now.getTime() - hit.at < POOL_TTL_MS) return hit.value;
    // A refresh that fails keeps the list it had: a match in the middle of its manager lots must not find the pool empty.
    const previous = hit?.value;
    const value = auction2ContentRepo.listManagers(packId).then(
      (rows) => rows,
      async (error) => {
        logger.warn({ err: error, packId }, 'Auction 2.0: could not read the managers of a pack');
        if (managerCache.get(packId)?.value === value) {
          if (previous) managerCache.set(packId, { at: 0, value: previous });
          else managerCache.delete(packId);
        }
        return previous ? await previous : [];
      }
    );
    managerCache.set(packId, { at: now.getTime(), value });
    return value;
  },

  async getPlayerPoolByCategoryId(categoryId: string | null | undefined, now: Date = new Date(), matchId?: string | null, seatCount?: number): Promise<Auction2CardPool> {
    if (!categoryId) return {};
    const packHit = packCache.get(categoryId);
    if (packHit && now.getTime() - packHit.at < POOL_TTL_MS) return poolForMatch(await packHit.value, matchId, seatCount);
    const pack = await auction2ContentRepo.getPack(categoryId);
    if (pack) return poolForMatch(await getPackPool(pack, now), matchId, seatCount);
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
    managerCache.clear();
  },
};
