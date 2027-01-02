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
import { buildMatchDeck, buildPackPool, isPackOpenTo, isPackPlayable, packSeatLimit, primeCardPicker, type Auction2AudienceMember, type Auction2DeckRule, type Auction2Pack, type Auction2PackCardRow } from './auction2.packs.js';
import type { Auction2CardPool } from './auction2.types.js';
import type { AuctionFootballer } from '../auction.types.js';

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
  /** From `pickRankedPool`: the slugs of everything this table's draw was made from, the one drawn included. */
  drawnFrom?: string[];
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
/** How one match's deck is dealt: the rule it was made under, and the cards its table saw lately. Both are the match's own, from its state. */
export interface Auction2MatchDeal {
  rule?: Auction2DeckRule;
  avoid?: readonly string[] | null;
}

const MATCH_DECK_CACHE_MAX = 128;
/** Bounded per-PackContent LRU cache of dealt match decks; automatically GC'd when packCache refreshes. */
const matchDeckCache = new WeakMap<PackContent, Map<string, Auction2CardPool>>();

function freezeDeck(deck: Auction2CardPool): Auction2CardPool {
  for (const group of ['GK', 'DEF', 'MID', 'FWD'] as const) {
    if (deck[group]) Object.freeze(deck[group]);
    if (deck.reserve?.[group]) Object.freeze(deck.reserve[group]);
  }
  if (deck.reserve) Object.freeze(deck.reserve);
  return Object.freeze(deck);
}

function poolForMatch(content: PackContent, matchId: string | null | undefined, seatCount?: number, deal: Auction2MatchDeal = {}) {
  if (!matchId) return content.pool;
  const key = `${matchId}|${seatCount ?? ''}|${deal.rule ?? ''}|${deal.avoid?.length ? deal.avoid.join(',') : ''}`;
  let byPack = matchDeckCache.get(content);
  if (!byPack) {
    byPack = new Map();
    matchDeckCache.set(content, byPack);
  }
  const hit = byPack.get(key);
  if (hit) {
    byPack.delete(key);
    byPack.set(key, hit);
    return hit;
  }
  const options = { ...(deal.rule ? { rule: deal.rule } : {}), ...(deal.avoid?.length ? { avoid: new Set(deal.avoid) } : {}) };
  const built = freezeDeck(buildMatchDeck(buildPackPool(content.rows, content.pack.ratingBasis, primeCardPicker(matchId)), matchId, seatCount, options));
  byPack.set(key, built);
  if (byPack.size > MATCH_DECK_CACHE_MAX) {
    const oldest = byPack.keys().next().value;
    if (oldest !== undefined) byPack.delete(oldest);
  }
  return built;
}

function getPackPool(pack: Auction2Pack, now: Date): Promise<PackContent> {
  const hit = packCache.get(pack.id);
  if (hit && now.getTime() - hit.at < POOL_TTL_MS) return hit.value;
  const value = loadPackPool(pack);
  packCache.set(pack.id, { at: now.getTime(), value });
  value.catch(() => { if (packCache.get(pack.id)?.value === value) packCache.delete(pack.id); });
  return value;
}

export interface PackCoverStar {
  name: string;
  imageUrl: string;
}

/** The faces on a pack's wrapper: its best-rated players with a photo, one card per player. No ratings: they stay for owners. */
function coverStars(pool: Partial<Record<'GK' | 'DEF' | 'MID' | 'FWD', readonly AuctionFootballer[]>>, count = 3): PackCoverStar[] {
  const everyone = (['FWD', 'MID', 'DEF', 'GK'] as const).flatMap((group) => pool[group] ?? []);
  const stars: PackCoverStar[] = [];
  for (const card of [...everyone].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.name.localeCompare(b.name))) {
    if (stars.length >= count) break;
    if (card.imageUrl && !stars.some((star) => star.name === card.name)) stars.push({ name: card.name, imageUrl: card.imageUrl });
  }
  return stars;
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
    members: readonly Auction2AudienceMember[] = [],
    /** Packs the people at this table played last: left out of the draw while another pack can be played. */
    lastPackIds: readonly string[] = []
  ): Promise<Auction2ResolvedPool> {
    // Packs first. Categories are the pre-pack model, used only while no pack is live.
    const { fresh, played } = await this.rankedPacksFor(now, members, lastPackIds);
    const packPools = fresh.length > 0 ? fresh : played;
    // What the draw was made from goes with the answer: the reel a player watches shows these and no others.
    if (packPools.length > 0) {
      return { ...packPools[Math.min(packPools.length - 1, Math.floor(random() * packPools.length))], drawnFrom: packPools.map((entry) => entry.category.slug) };
    }
    const categories = await auction2ContentRepo.listRankedCategories();
    const resolved = await Promise.all(categories.map((category) => this.getPool(category, now)));
    const playable = resolved.filter((entry) => isPoolPlayable(entry.pool));
    if (playable.length === 0) throw new Auction2NoPlayableCategoryError();
    return { ...playable[Math.min(playable.length - 1, Math.floor(random() * playable.length))], drawnFrom: playable.map((entry) => entry.category.slug) };
  },

  /**
   * The packs a table settles between by blocking: `count` different ones at random, from those `pickRankedPool`
   * could draw. The packs these people have just played come in only when there are not enough others. Null: too few
   * packs for a draft, and the pack is drawn as before (at a friendly table: the first its host may play).
   * `friendly`: only packs that seat its table and that its host may put on it.
   */
  async pickDraftPacks(
    count: number,
    random: () => number = Math.random,
    now: Date = new Date(),
    members: readonly Auction2AudienceMember[] = [],
    lastPackIds: readonly string[] = [],
    friendly?: { seatCount: number; usable?: (slug: string) => boolean }
  ): Promise<Auction2ResolvedPool['category'][] | null> {
    const drawn = await this.rankedPacksFor(now, members, lastPackIds);
    const fits = ({ category, pool }: Auction2ResolvedPool) => !friendly
      || (packSeatLimit(pool) >= friendly.seatCount && (friendly.usable?.(category.slug) ?? true));
    const fresh = drawn.fresh.filter(fits);
    const played = drawn.played.filter(fits);
    const draw = (from: readonly Auction2ResolvedPool[], most: number) => {
      const left = [...from];
      const out: Auction2ResolvedPool[] = [];
      while (out.length < most && left.length > 0) out.push(...left.splice(Math.min(left.length - 1, Math.floor(random() * left.length)), 1));
      return out;
    };
    const chosen = draw(fresh, count);
    chosen.push(...draw(played, count - chosen.length));
    return chosen.length === count ? chosen.map(({ category }) => category) : null;
  },

  /** The packs a ranked table of these people may play, apart: those none of them has just played, and the others. */
  async rankedPacksFor(
    now: Date,
    members: readonly Auction2AudienceMember[],
    lastPackIds: readonly string[]
  ): Promise<{ fresh: Auction2ResolvedPool[]; played: Auction2ResolvedPool[] }> {
    const packs = await auction2ContentRepo.listRankedPacks();
    // The audience is read from the pack as just loaded, not from the cached pool: an edit to who a pack is for must not wait out the cache.
    const loadedPacks = (await Promise.all(packs.map(async (pack) => ({ pack, entry: await getPackPool(pack, now) }))))
      .filter(({ entry }) => isPackPlayable(entry.pool));
    // Paid packs gate only what a host puts on a friendly table (owner 2026-12-18): ranked, the queue and practice draw
    // every pack in the rotation, bought or not.
    const playablePacks = loadedPacks;
    const open = playablePacks.filter(({ pack }) => isPackOpenTo(pack, members));
    const drawable = (open.length > 0 ? open : playablePacks).map(({ entry }) => entry);
    // Not the pack a player at this table has just played, while there is another to deal.
    const fresh = drawable.filter((entry) => !lastPackIds.includes(entry.pack.id));
    return { fresh, played: drawable.filter((entry) => !fresh.includes(entry)) };
  },

  /** What ranked deals from, as `pickRankedPool` chooses: the ranked packs while any can be played, else the ranked categories. */
  async rankedRotation(now: Date = new Date()): Promise<{ from: 'packs' | 'categories'; entries: { title: string; players: number; playable: boolean }[] }> {
    const total = (counts: Auction2PoolCounts) => counts.GK + counts.DEF + counts.MID + counts.FWD;
    const packs = await Promise.all((await auction2ContentRepo.listRankedPacks()).map(async (pack) => {
      const entry = await getPackPool(pack, now);
      return { title: pack.title.en ?? pack.slug, players: total(entry.counts), playable: isPackPlayable(entry.pool) };
    }));
    if (packs.some((p) => p.playable)) return { from: 'packs', entries: packs };
    const categories = await Promise.all((await auction2ContentRepo.listRankedCategories()).map(async (category) => {
      const entry = await this.getPool(category, now);
      return { title: category.title.en ?? category.slug, players: total(entry.counts), playable: isPoolPlayable(entry.pool) };
    }));
    return { from: 'categories', entries: categories };
  },

  /**
   * The packs a host can choose for a friendly table: every active pack that can be played, whoever it is kept
   * for in ranked (friends choose what they play), each with the largest table it can seat.
   */
  async listFriendlyPacks(now: Date = new Date()): Promise<{ pack: Auction2Pack; counts: Auction2PoolCounts; maxSeats: number; cover: PackCoverStar[] }[]> {
    const packs = (await auction2ContentRepo.listPacks()).filter((pack) => pack.status === 'active');
    const loaded = await Promise.all(packs.map(async (pack) => ({ pack, entry: await getPackPool(pack, now) })));
    return loaded
      .filter(({ entry }) => isPackPlayable(entry.pool))
      .map(({ pack, entry }) => ({ pack, counts: entry.counts, maxSeats: packSeatLimit(entry.pool), cover: coverStars(entry.pool) }));
  },

  /**
   * The pack a friendly table plays: the host's choice when the host may play it and it seats the table, else the first
   * such pack (the one for everyone first). Null when none can.
   */
  async pickFriendlyPool(
    packSlug: string | null | undefined,
    seatCount: number,
    now: Date = new Date(),
    usable: (slug: string) => boolean = () => true
  ): Promise<Auction2ResolvedPool | null> {
    const packs = (await this.listFriendlyPacks(now)).filter((entry) => entry.maxSeats >= seatCount && usable(entry.pack.slug));
    const chosen = packs.find((entry) => entry.pack.slug === packSlug) ?? packs[0];
    return chosen ? getPackPool(chosen.pack, now) : null;
  },

  /** A pack's headline cards for its opening: the best of each line, then the best left, one card per player. */
  async previewPack(packSlug: string, count = 5, now: Date = new Date()): Promise<AuctionFootballer[] | null> {
    const entry = (await this.listFriendlyPacks(now)).find((candidate) => candidate.pack.slug === packSlug);
    if (!entry) return null;
    const { pool } = await getPackPool(entry.pack, now);
    const byRating = (a: AuctionFootballer, b: AuctionFootballer) => (b.rating ?? 0) - (a.rating ?? 0) || a.name.localeCompare(b.name);
    const picked: AuctionFootballer[] = [];
    const names = new Set<string>();
    const take = (cards: readonly AuctionFootballer[]) => {
      const card = [...cards].sort(byRating).find((candidate) => !names.has(candidate.name));
      if (!card || picked.length >= count) return;
      picked.push(card);
      names.add(card.name);
    };
    for (const group of ['FWD', 'MID', 'DEF', 'GK'] as const) take(pool[group] ?? []);
    const everyone = (['FWD', 'MID', 'DEF', 'GK'] as const).flatMap((group) => pool[group] ?? []);
    while (picked.length < count && everyone.some((card) => !names.has(card.name))) take(everyone);
    return picked.sort(byRating);
  },

  /**
   * The pool of a match already in progress. The category is looked up by id
   * whatever its status: archiving a category must not starve the matches
   * still playing it. A category that no longer exists gives an empty pool
   * (the engine then fills squads with academy players).
   */
  async getPoolByCategoryId(
    categoryId: string | null | undefined,
    now: Date = new Date(),
    matchId?: string | null,
    seatCount?: number,
    /** The match's own deal (its `deckRule` and `avoidCardKeys`): the same deck on every call. */
    deal?: Auction2MatchDeal
  ): Promise<Auction2CardPool> {
    const [players, managers] = await Promise.all([this.getPlayerPoolByCategoryId(categoryId, now, matchId, seatCount, deal), this.listManagers(categoryId, now)]);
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

  async getPlayerPoolByCategoryId(
    categoryId: string | null | undefined,
    now: Date = new Date(),
    matchId?: string | null,
    seatCount?: number,
    deal?: Auction2MatchDeal
  ): Promise<Auction2CardPool> {
    if (!categoryId) return {};
    const packHit = packCache.get(categoryId);
    if (packHit && now.getTime() - packHit.at < POOL_TTL_MS) return poolForMatch(await packHit.value, matchId, seatCount, deal);
    const pack = await auction2ContentRepo.getPack(categoryId);
    if (pack) return poolForMatch(await getPackPool(pack, now), matchId, seatCount, deal);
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
