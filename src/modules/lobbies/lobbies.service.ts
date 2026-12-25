import { profileFlairService, type Flair } from '../badges/badges.flair.js';
import { auctionPacksPaidOn, hostUnlockedAuctionPacks } from '../auction/v2/auction2.pack-access.js';
import { badgesVisible } from '../badges/badges.definitions.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { config } from '../../core/config.js';
import { lobbiesRepo, type FriendlyCategoryPool, type PoolCategoryRow, type LobbyStateRow } from './lobbies.repo.js';
import type { LobbyRow, LobbyMemberWithUser, LobbyCategoryWithDetails } from './lobbies.types.js';
import { isRankedSettleEligible } from '../users/ai-classification.js';
import type { DraftCategory, LobbyMember, LobbyState } from '../../realtime/socket.types.js';
import { logger, NotFoundError } from '../../core/index.js';
import { getRandom } from '../../core/rng.js';
import { parseStoredAvatarCustomization } from '../users/avatar-customization.js';
import { rankedService } from '../ranked/ranked.service.js';
import {
  RANKED_RECENT_CATEGORY_MODE,
  userRecentCategoriesRepo,
} from '../user-recent-categories/user-recent-categories.repo.js';
import { buildRecentExclusionSet, type RecentCategoryEntry } from './recent-category-filter.js';
import { lobbyCapacityForGameMode } from './lobby-capacity.js';
import { MIN_QUESTIONS_PER_CATEGORY } from './lobbies.constants.js';
import { canOffer, EVEN, marketMixService, marketsService, pickForMarkets, type WeightOf } from '../markets/index.js';

export { MIN_QUESTIONS_PER_CATEGORY } from './lobbies.constants.js';

function toDraftCategory(row: PoolCategoryRow): DraftCategory {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon ?? null,
    imageUrl: row.image_url ?? null,
  };
}

function toLobbyMember(
  row: LobbyMemberWithUser,
  hostUserId: string,
  rankPointsByUserId: Map<string, number>,
  flair: Map<string, Flair> | null = null
): LobbyMember {
  return {
    userId: row.user_id,
    username: row.nickname ?? 'Player',
    avatarUrl: row.avatar_url,
    avatarCustomization: parseStoredAvatarCustomization(row.avatar_customization),
    ...(rankPointsByUserId.has(row.user_id) ? { rankPoints: rankPointsByUserId.get(row.user_id) } : {}),
    isReady: row.is_ready,
    isHost: row.user_id === hostUserId,
    ...(row.is_guest ? { isGuest: true } : {}),
    ...(flair?.has(row.user_id) ? { flair: flair.get(row.user_id) } : {}),
  };
}

async function buildRankPointsByUserId(
  lobby: LobbyRow,
  members: LobbyMemberWithUser[]
): Promise<Map<string, number>> {
  if (lobby.mode !== 'ranked') return new Map();

  const entries = await Promise.all(
    members.map(async (member): Promise<[string, number] | null> => {
      // Persistent bots load their real profile RP; only ephemeral/auction AI
      // read the pinned anchor.
      if (!isRankedSettleEligible(member) && typeof lobby.ranked_context?.aiAnchorRp === 'number') {
        return [member.user_id, lobby.ranked_context.aiAnchorRp];
      }

      try {
        const profile = await rankedService.ensureProfile(member.user_id);
        return [member.user_id, profile.rp];
      } catch (error) {
        logger.warn(
          { error, lobbyId: lobby.id, userId: member.user_id },
          'Failed to include ranked RP in lobby state'
        );
        return null;
      }
    })
  );

  return new Map(entries.filter((entry): entry is [string, number] => entry !== null));
}

// ── Valid category cache ──
// Caches the expensive JSONB-validated category query results for 5 minutes.
// Categories/questions change infrequently, so a short TTL is safe.
const CATEGORY_CACHE_TTL_MS = 5 * 60 * 1000;

interface CategoryCacheEntry {
  rows: PoolCategoryRow[];
  expiresAt: number;
}

// Friendly possession and party quiz require different type coverage and pool
// depths. Key by both so neither mode can warm an eligibility result for the
// other one.
const validCategoryCache = new Map<string, CategoryCacheEntry>();
let rankedCategoryCache: CategoryCacheEntry | null = null;
// Bumped by every invalidation. A fill that started before an invalidation
// returns its rows but does not cache them: they may predate the change
// (for example a category that has just become market-only).
let categoryCacheGeneration = 0;

async function getValidCategories(
  minQuestions: number,
  pool: FriendlyCategoryPool
): Promise<PoolCategoryRow[]> {
  const now = Date.now();
  const cacheKey = `${pool}:${minQuestions}`;
  const cached = validCategoryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.rows;
  }
  // Fetch ALL valid categories (no LIMIT, no randomization) and cache the full set.
  // Callers shuffle/filter/slice from this cached set.
  const generation = categoryCacheGeneration;
  const rows = await lobbiesRepo.listAllValidCategories(minQuestions, pool);
  if (generation === categoryCacheGeneration) {
    validCategoryCache.set(cacheKey, { rows, expiresAt: now + CATEGORY_CACHE_TTL_MS });
  }
  return rows;
}

async function getRankedCategories(): Promise<PoolCategoryRow[]> {
  const now = Date.now();
  if (rankedCategoryCache && rankedCategoryCache.expiresAt > now) {
    return rankedCategoryCache.rows;
  }

  const generation = categoryCacheGeneration;
  const rows = await lobbiesRepo.listAllRankedEligibleCategories();
  if (generation === categoryCacheGeneration) {
    rankedCategoryCache = { rows, expiresAt: now + CATEGORY_CACHE_TTL_MS };
  }
  return rows;
}

interface PlayersPlace { markets: Array<string | null>; /** How likely each category is for them (market_mix, game `quiz`, shared by the old quiz games). */ levelOf: WeightOf }
/** Where these players are, and what HQ set for them there. A failed lookup is not "everywhere else": then nothing is set. */
async function placeOf(userIds: string[]): Promise<PlayersPlace> {
  let known = true;
  const markets = await marketsService.forPlayers(userIds, () => { known = false; });
  return { markets, levelOf: known ? await marketMixService.forMarkets('quiz', markets) : EVEN };
}
const drawFor = (rows: readonly PoolCategoryRow[], count: number, { markets, levelOf }: PlayersPlace): PoolCategoryRow[] =>
  pickForMarkets(rows, count, markets, getRandom, (row) => levelOf(row.id));

/** Invalidate the category cache (e.g., after question import). */
export function invalidateCategoryCache(): void {
  categoryCacheGeneration++;
  validCategoryCache.clear();
  rankedCategoryCache = null;
}

/** Members' flair (title + frame on lobby seats); never holds up the lobby: an error or a slow read shows none. */
async function lobbyFlair(userIds: string[]): Promise<Map<string, Flair> | null> {
  if (userIds.length === 0 || (!isSeason3ItemsEnabled() && !badgesVisible())) return null;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), 300);
  });
  try {
    return await Promise.race([profileFlairService.forUsers(userIds, { pins: 1 }).catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const lobbiesService = {
  async buildLobbyState(lobby: LobbyStateRow): Promise<LobbyState> {
    const members = lobby.snapshotMembers ?? await lobbiesRepo.listMembersWithUser(lobby.id);
    const auctionRoom = lobby.game_mode === 'auction' && config.AUCTION_V2_ENABLED && auctionPacksPaidOn();
    const host = members.find((m) => m.user_id === lobby.host_user_id);
    const [rankPointsByUserId, flair, auctionPacksUnlocked] = await Promise.all([
      buildRankPointsByUserId(lobby, members),
      lobbyFlair(members.filter((m) => !m.is_guest).map((m) => m.user_id)),
      auctionRoom ? (host?.is_guest ? [] : lobby.snapshotPacks ?? hostUnlockedAuctionPacks(lobby.host_user_id)) : null,
    ]);
    return {
      lobbyId: lobby.id,
      snapshotAtMs: lobby.snapshotAtMs,
      mode: lobby.mode,
      status: lobby.status,
      inviteCode: lobby.invite_code,
      displayName: lobby.display_name ?? 'Friendly Lobby',
      isPublic: lobby.is_public ?? false,
      hostUserId: lobby.host_user_id,
      settings: {
        gameMode: lobby.game_mode ?? (lobby.mode === 'ranked' ? 'ranked_sim' : 'friendly_possession'),
        duelGame: lobby.game_mode === 'duel' ? lobby.duel_game ?? null : null,
        roomGame: lobby.game_mode === 'room_game' ? lobby.room_game ?? null : null,
        roomOptions: lobby.game_mode === 'room_game' || (lobby.game_mode === 'football_grid' && config.FOOTBALL_GRID_RULES_ENABLED) || (lobby.game_mode === 'auction' && config.AUCTION_V2_ENABLED)
          ? lobby.room_options ?? null
          : null,
        gridRules: config.FOOTBALL_GRID_RULES_ENABLED,
        ...(auctionPacksUnlocked ? { auctionPacksUnlocked } : {}),
        friendlyRandom: lobby.friendly_random ?? true,
        friendlyCategoryAId: lobby.friendly_category_a_id ?? null,
        friendlyCategoryBId: lobby.friendly_category_b_id ?? null,
      },
      members: members.map((m) => toLobbyMember(m, lobby.host_user_id, rankPointsByUserId, flair)),
    };
  },

  async getLobbyOrThrow(lobbyId: string): Promise<LobbyRow> {
    const lobby = await lobbiesRepo.getById(lobbyId);
    if (!lobby) {
      throw new NotFoundError('Lobby not found');
    }
    return lobby;
  },

  /**
   * Every random selector below takes the match's players (`userIds`): a
   * category that is only for one market is offered only when every real
   * player is in it, and a player's home-market categories are drawn more
   * often (see modules/markets), as is what HQ set for the player's market.
   * Without players, only content for all markets is drawn.
   */
  async selectRandomCategories(
    count: number,
    minQuestions = MIN_QUESTIONS_PER_CATEGORY,
    pool: FriendlyCategoryPool = 'mcq',
    userIds: string[] = []
  ): Promise<DraftCategory[]> {
    const [allValid, place] = await Promise.all([
      getValidCategories(minQuestions, pool),
      placeOf(userIds),
    ]);
    return drawFor(allValid, count, place).map(toDraftCategory);
  },

  /**
   * Resolve specific categories to draft shape, preserving the requested order.
   * Reads the same validated-category cache as the random selectors, so a
   * category that no longer has enough questions simply resolves to nothing.
   */
  async getDraftCategoriesByIds(
    categoryIds: string[],
    minQuestions = MIN_QUESTIONS_PER_CATEGORY,
    pool: FriendlyCategoryPool = 'mcq'
  ): Promise<DraftCategory[]> {
    if (categoryIds.length === 0) return [];
    const allValid = await getValidCategories(minQuestions, pool);
    const byId = new Map(allValid.map((row) => [row.id, row]));

    return categoryIds
      .map((categoryId) => byId.get(categoryId))
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .map(toDraftCategory);
  },

  async selectRandomCategoriesExcluding(
    count: number,
    excludeCategoryIds: string[],
    pool: FriendlyCategoryPool = 'mcq',
    userIds: string[] = []
  ): Promise<DraftCategory[]> {
    const [allValid, place] = await Promise.all([
      getValidCategories(MIN_QUESTIONS_PER_CATEGORY, pool),
      placeOf(userIds),
    ]);
    const excludeSet = new Set(excludeCategoryIds);
    const filtered = allValid.filter((row) => !excludeSet.has(row.id));
    return drawFor(filtered, count, place).map(toDraftCategory);
  },

  async selectRandomRankedCategories(count: number, userIds: string[] = []): Promise<DraftCategory[]> {
    const [allRanked, place] = await Promise.all([getRankedCategories(), placeOf(userIds)]);
    return drawFor(allRanked, count, place).map(toDraftCategory);
  },

  /**
   * Ranked draft candidate selection with recent-category avoidance.
   *
   * Excludes categories any of `userIds` recently played (newest-first cap of
   * RECENT_CATEGORY_LIMIT per user, recorded only for categories actually
   * used in a ranked match). For bot matches pass only the human user id —
   * AI users never have recents recorded.
   *
   * Guarantees: always returns `count` categories when the pool (minus the
   * hard `excludeCategoryIds`) has at least `count` — if recents would shrink
   * the pool below that, the exclusion list is reduced starting from the
   * OLDEST recently played categories (newest stay excluded as priority).
   *
   * Fail-open: if the recents lookup fails, selection proceeds unfiltered —
   * a draft must never fail because of the recents feature.
   *
   * Markets: the pool is first narrowed to what these players may be offered
   * (a market-only category never enters it for players outside the market),
   * and the final draw favours their home-market categories.
   */
  async selectRankedCategoriesForDraft(params: {
    count: number;
    userIds: string[];
    /** Hard exclusions (e.g. halftime: first-half category + shown options) — never relaxed here. */
    excludeCategoryIds?: string[];
  }): Promise<{ categories: DraftCategory[]; recentFilterApplied: boolean }> {
    const { count, userIds } = params;
    const [allRanked, place] = await Promise.all([getRankedCategories(), placeOf(userIds)]);
    const hardExcluded = new Set(params.excludeCategoryIds ?? []);
    const pool = allRanked.filter((row) => !hardExcluded.has(row.id) && canOffer(row, place.markets));

    let recents: RecentCategoryEntry[] = [];
    if (userIds.length > 0) {
      try {
        const rows = await userRecentCategoriesRepo.listRecentCategoriesForUsers(
          userIds,
          RANKED_RECENT_CATEGORY_MODE
        );
        recents = rows.map((row) => ({
          categoryId: row.category_id,
          playedAtMs: new Date(row.played_at).getTime(),
        }));
      } catch (error) {
        logger.warn(
          { error, userIds },
          'Recent-category lookup failed; ranked draft selection proceeds unfiltered'
        );
      }
    }

    // What HQ set to "never" for these players is no reason to repeat or to offer it: it counts only when too little else is there.
    const wanted = pool.filter((row) => place.levelOf(row.id) > 0);
    const open = wanted.length >= count ? wanted : pool;
    const exclusion = buildRecentExclusionSet({
      poolIds: open.map((row) => row.id),
      recents,
      minRemaining: count,
    });

    const fresh = open.filter((row) => !exclusion.has(row.id));

    return {
      categories: drawFor(fresh, count, place).map(toDraftCategory),
      recentFilterApplied: exclusion.size > 0,
    };
  },

  async selectRandomRankedCategoriesExcluding(
    count: number,
    excludeCategoryIds: string[],
    userIds: string[] = []
  ): Promise<DraftCategory[]> {
    const [allRanked, place] = await Promise.all([getRankedCategories(), placeOf(userIds)]);
    const excludeSet = new Set(excludeCategoryIds);
    const filtered = allRanked.filter((row) => !excludeSet.has(row.id));
    return drawFor(filtered, count, place).map(toDraftCategory);
  },

  /** Every category the old quiz games can offer somebody by themselves. */
  async listOfferedCategoryIds(): Promise<string[]> {
    const pools = await Promise.all([
      getRankedCategories(),
      getValidCategories(MIN_QUESTIONS_PER_CATEGORY, 'mcq'),
      getValidCategories(MIN_QUESTIONS_PER_CATEGORY, 'possession'),
    ]);
    return [...new Set(pools.flat().map((row) => row.id))];
  },

  /**
   * Ranked categories that are for all markets — the pool for anything that
   * is not drawn for particular players.
   */
  async listRankedCategoryIdsForAllMarkets(): Promise<string[]> {
    const allRanked = await getRankedCategories();
    return allRanked.filter((row) => !row.market_only).map((row) => row.id);
  },

  async listRankedEligibleCategoryIds(categoryIds: string[]): Promise<string[]> {
    return lobbiesRepo.listRankedEligibleCategoryIds(categoryIds);
  },

  async listCategoryIdsWithMinPlainMcqCount(categoryIds: string[], minCount: number, matchId: string): Promise<string[]> {
    return lobbiesRepo.listCategoryIdsWithMinPlainMcqCount(categoryIds, minCount, matchId);
  },

  async getLobbyCategories(lobbyId: string): Promise<DraftCategory[]> {
    const rows: LobbyCategoryWithDetails[] = await lobbiesRepo.listLobbyCategoriesWithDetails(lobbyId);
    return rows.map((row) => ({
      id: row.category_id,
      name: row.name,
      icon: row.icon ?? null,
      imageUrl: row.image_url ?? null,
    }));
  },

  async listPublicLobbies(params: { limit: number; joinableOnly: boolean; hideRoomGames?: readonly string[] }) {
    const rows = await lobbiesRepo.listPublicLobbies(params);
    const flair = await lobbyFlair([...new Set(rows.map((row) => row.host_user_id))]);
    return rows.map((row) => ({
      lobbyId: row.lobby_id,
      inviteCode: row.invite_code,
      displayName: row.display_name ?? 'Friendly Lobby',
      gameMode: row.game_mode ?? 'friendly_possession',
      duelGame: row.game_mode === 'duel' ? row.duel_game ?? null : null,
      roomGame: row.game_mode === 'room_game' ? row.room_game ?? null : null,
      isPublic: row.is_public,
      createdAt: row.created_at,
      memberCount: row.member_count,
      participantAvatars: row.participant_avatars.map(parseStoredAvatarCustomization),
      maxMembers: lobbyCapacityForGameMode(row.game_mode ?? 'friendly_possession', row.room_game),
      host: {
        id: row.host_user_id,
        username: row.host_nickname ?? 'Player',
        avatarUrl: row.host_avatar_url ?? null,
        avatarCustomization: parseStoredAvatarCustomization(row.host_avatar_customization),
        ...(flair?.has(row.host_user_id) ? { flair: flair.get(row.host_user_id) } : {}),
      },
    }));
  },
};
