import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

const fillGuestCountryMock = vi.fn();
const getByIdMock = vi.fn();
const updateMock = vi.fn();
const getActiveByPhoneNumberMock = vi.fn();
const isNicknameTakenMock = vi.fn();
const requestDeletionMock = vi.fn();
const cancelPendingDeletionMock = vi.fn();
const createWithIdentityMock = vi.fn();
const searchByNicknameRepoMock = vi.fn();
const getByProviderSubjectMock = vi.fn();
const getCachedUserMock = vi.fn();
const setCachedUserMock = vi.fn();
const updateCachedUserMock = vi.fn();
const invalidateByUserIdMock = vi.fn();
const invalidateUserMock = vi.fn();
const getProfileMock = vi.fn();
const getUserRankMock = vi.fn();
const getUserStatsSummaryMock = vi.fn();
const getHeadToHeadMock = vi.fn();
const getRelationshipStatusesMock = vi.fn();
const listInventoryWithProductsMock = vi.fn();
const isNicknameReservedMock = vi.fn();
const changeNicknameInTxMock = vi.fn();
const getPublicNicknameHistoryMock = vi.fn();
const getNicknameQuotaMock = vi.fn();
const hasConsumedSignupNamingMock = vi.fn();
const getIdentityDerivedNicknameMock = vi.fn();
const trackAccountCreatedMock = vi.fn();

vi.mock('../../src/core/index.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/core/analytics.js', () => ({
  trackAccountCreated: (...args: unknown[]) => trackAccountCreatedMock(...args),
}));

vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: {
    fillGuestCountry: (...args: unknown[]) => fillGuestCountryMock(...args),
    getById: (...args: unknown[]) => getByIdMock(...args),
    searchByNickname: (...args: unknown[]) => searchByNicknameRepoMock(...args),
    update: (...args: unknown[]) => updateMock(...args),
    isNicknameTaken: (...args: unknown[]) => isNicknameTakenMock(...args),
    getActiveByPhoneNumber: (...args: unknown[]) => getActiveByPhoneNumberMock(...args),
    requestDeletion: (...args: unknown[]) => requestDeletionMock(...args),
    cancelPendingDeletion: (...args: unknown[]) => cancelPendingDeletionMock(...args),
    createWithIdentity: (...args: unknown[]) => createWithIdentityMock(...args),
    isNicknameReserved: (...args: unknown[]) => isNicknameReservedMock(...args),
    changeNicknameInTx: (...args: unknown[]) => changeNicknameInTxMock(...args),
    getPublicNicknameHistory: (...args: unknown[]) => getPublicNicknameHistoryMock(...args),
    getNicknameQuota: (...args: unknown[]) => getNicknameQuotaMock(...args),
    hasConsumedSignupNaming: (...args: unknown[]) => hasConsumedSignupNamingMock(...args),
    getIdentityDerivedNickname: (...args: unknown[]) => getIdentityDerivedNicknameMock(...args),
  },
  NICKNAME_FREE_CHANGES: 2,
  NICKNAME_COOLDOWN_DAYS: 30,
  NICKNAME_RESERVATION_DAYS: 30,
  isUserAccountInactive: (user: { is_deleted?: boolean; deleted_at?: string | null; pending_deletion_at?: string | null }) =>
    Boolean(user.is_deleted || user.deleted_at || user.pending_deletion_at),
  isUserBanned: (user: { is_banned?: boolean }) => Boolean(user.is_banned),
}));

vi.mock('../../src/modules/store/store.repo.js', () => ({
  storeRepo: {
    listInventoryWithProducts: (...args: unknown[]) => listInventoryWithProductsMock(...args),
  },
}));

vi.mock('../../src/modules/friends/friends.repo.js', () => ({
  friendsRepo: {
    getRelationshipStatuses: (...args: unknown[]) => getRelationshipStatusesMock(...args),
  },
}));

vi.mock('../../src/modules/users/identities.repo.js', () => ({
  identitiesRepo: {
    getByProviderSubject: (...args: unknown[]) => getByProviderSubjectMock(...args),
  },
}));

vi.mock('../../src/modules/users/user-cache.js', () => ({
  getCachedUser: (...args: unknown[]) => getCachedUserMock(...args),
  setCachedUser: (...args: unknown[]) => setCachedUserMock(...args),
  updateCachedUser: (...args: unknown[]) => updateCachedUserMock(...args),
  invalidateByUserId: (...args: unknown[]) => invalidateByUserIdMock(...args),
  invalidateUser: (...args: unknown[]) => invalidateUserMock(...args),
}));

const disconnectUserSocketsMock = vi.fn();
vi.mock('../../src/realtime/services/auth-realtime.service.js', () => ({
  disconnectUserSockets: (...args: unknown[]) => disconnectUserSocketsMock(...args),
}));

vi.mock('../../src/modules/ranked/ranked.repo.js', () => ({
  rankedRepo: {
    getProfile: (...args: unknown[]) => getProfileMock(...args),
    getUserRank: (...args: unknown[]) => getUserRankMock(...args),
  },
}));

vi.mock('../../src/modules/stats/stats.repo.js', () => ({
  statsRepo: {
    getUserModeStats: vi.fn().mockResolvedValue([]),
    getHeadToHead: vi.fn().mockResolvedValue({
      wins_a: 0,
      wins_b: 0,
      draws: 0,
      total: 0,
      last_played_at: null,
    }),
  },
}));

vi.mock('../../src/modules/stats/stats.service.js', () => ({
  statsService: {
    getUserStatsSummary: (...args: unknown[]) => getUserStatsSummaryMock(...args),
    getHeadToHead: (...args: unknown[]) => getHeadToHeadMock(...args),
  },
}));

const MOCK_USER = {
  id: 'user-target-id',
  email: 'target@example.com',
  nickname: 'TargetUser',
  country: 'US',
  avatar_url: 'https://example.com/avatar.png',
  avatar_customization: null,
  favorite_club: 'Arsenal',
  preferred_language: 'en',
  onboarding_complete: true,
  total_xp: 250,
  created_at: '2024-01-01T00:00:00.000Z',
  deletion_requested_at: null,
  pending_deletion_at: null,
  deleted_at: null,
  is_deleted: false,
};

const MOCK_RANKED_PROFILE = {
  user_id: 'user-target-id',
  rp: 1500,
  tier: 'Captain',
  placement_status: 'placed',
  placement_played: 3,
  placement_required: 3,
  placement_wins: 2,
  current_win_streak: 3,
  last_ranked_match_at: '2024-06-01T00:00:00.000Z',
};

const MOCK_GLOBAL_RANK = { rank: 42, total: 500, trendWins: 2, trendTotal: 3 };
const MOCK_COUNTRY_RANK = { rank: 5, total: 50, trendWins: 2, trendTotal: 3 };

const MOCK_STATS_SUMMARY = {
  overall: { gamesPlayed: 10, wins: 6, losses: 3, draws: 1, winRate: 60 },
  ranked: { gamesPlayed: 5, wins: 3, losses: 1, draws: 1, winRate: 60 },
  friendly: { gamesPlayed: 5, wins: 3, losses: 2, draws: 0, winRate: 60 },
};

const MOCK_H2H = {
  userAId: 'viewer-id',
  userBId: 'user-target-id',
  winsA: 3,
  winsB: 2,
  draws: 1,
  total: 6,
  lastPlayedAt: '2024-06-01T00:00:00.000Z',
};

function ownedAvatarPart(
  slot: 'skin' | 'jersey' | 'hair' | 'glasses' | 'facialHair' | 'headwear' | 'earwear' | 'frame',
  partId: string,
) {
  return {
    product_slug: `avatar_${partId}`,
    product_type: 'avatar',
    product_metadata: {
      avatarPartId: partId,
      slot,
      assetUrl: `/assets/store/${partId}.webp`,
    },
  };
}

describe('usersService.getPublicProfile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getByIdMock.mockResolvedValue(MOCK_USER);
    updateMock.mockResolvedValue({ ...MOCK_USER, avatar_customization: { skin: 'skin_male_white' } });
    isNicknameTakenMock.mockResolvedValue(false);
    // Nickname limits: default to "change allowed, nothing reserved, no history".
    isNicknameReservedMock.mockResolvedValue(false);
    hasConsumedSignupNamingMock.mockResolvedValue(true);
    getIdentityDerivedNicknameMock.mockResolvedValue(null);
    getPublicNicknameHistoryMock.mockResolvedValue([]);
    getNicknameQuotaMock.mockResolvedValue({ countedChanges: 0, nextChangeAt: null });
    changeNicknameInTxMock.mockImplementation(
      async (params: { userId: string; newNickname: string }) => ({
        ...MOCK_USER,
        id: params.userId,
        nickname: params.newNickname,
      })
    );
    listInventoryWithProductsMock.mockResolvedValue([]);
    getProfileMock.mockResolvedValue(MOCK_RANKED_PROFILE);
    getUserRankMock.mockImplementation((_userId: string, country?: string) =>
      Promise.resolve(country ? MOCK_COUNTRY_RANK : MOCK_GLOBAL_RANK),
    );
    getUserStatsSummaryMock.mockResolvedValue(MOCK_STATS_SUMMARY);
    getHeadToHeadMock.mockResolvedValue(MOCK_H2H);
  });

  it('returns full public profile with ranked, stats, and H2H for different viewer', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.getPublicProfile('user-target-id', 'viewer-id');

    expect(getByIdMock).toHaveBeenCalledWith('user-target-id');
    expect(getProfileMock).toHaveBeenCalledWith('user-target-id');
    expect(getUserStatsSummaryMock).toHaveBeenCalledWith('user-target-id');
    expect(getHeadToHeadMock).toHaveBeenCalledWith('viewer-id', 'user-target-id');

    expect(result.user).toEqual({
      id: 'user-target-id',
      nickname: 'TargetUser',
      avatar_url: 'https://example.com/avatar.png',
      avatar_customization: null,
      country: 'US',
      favorite_club: 'Arsenal',
      total_xp: 250,
    });
    // Excludes private fields
    expect(result.user).not.toHaveProperty('email');
    expect(result.user).not.toHaveProperty('preferred_language');
    expect(result.user).not.toHaveProperty('onboarding_complete');

    expect(result.ranked).toEqual({
      rp: 1500,
      tier: 'Captain',
      placementStatus: 'placed',
      placementPlayed: 3,
      placementRequired: 3,
      placementWins: 2,
      currentWinStreak: 3,
      lastRankedMatchAt: '2024-06-01T00:00:00.000Z',
    });

    expect(result.progression).toEqual({
      level: 3,
      totalXp: 250,
      currentLevelXp: 38,
      xpForNextLevel: 125,
      progressPct: 30,
    });
    expect(result.stats).toEqual(MOCK_STATS_SUMMARY);
    expect(result.headToHead).toEqual(MOCK_H2H);
    expect(result.globalRank).toEqual({ rank: 42, total: 500 });
    expect(result.countryRank).toEqual({ rank: 5, total: 50 });
  });

  it('throws NotFoundError when user does not exist', async () => {
    getByIdMock.mockResolvedValue(null);
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const { NotFoundError } = await import('../../src/core/errors.js');

    await expect(usersService.getPublicProfile('nonexistent-id', 'viewer-id'))
      .rejects
      .toThrow(NotFoundError);
  });

  it('hides users pending deletion from public profiles', async () => {
    getByIdMock.mockResolvedValue({
      ...MOCK_USER,
      deletion_requested_at: '2026-05-07T12:00:00.000Z',
      pending_deletion_at: '2026-06-06T12:00:00.000Z',
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const { NotFoundError } = await import('../../src/core/errors.js');

    await expect(usersService.getPublicProfile('user-target-id', 'viewer-id'))
      .rejects
      .toThrow(NotFoundError);
    expect(getProfileMock).not.toHaveBeenCalled();
  });

  it('returns null ranked when user has no ranked profile', async () => {
    getProfileMock.mockResolvedValue(null);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.getPublicProfile('user-target-id', 'viewer-id');

    expect(result.ranked).toBeNull();
  });

  it('maps updated total_xp into refreshed profile progression', async () => {
    getByIdMock.mockResolvedValue({
      ...MOCK_USER,
      total_xp: 370,
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.getPublicProfile('user-target-id', 'viewer-id');

    expect(result.user.total_xp).toBe(370);
    expect(result.progression).toEqual({
      level: 4,
      totalXp: 370,
      currentLevelXp: 33,
      xpForNextLevel: 140,
      progressPct: 23,
    });
  });

  it('skips H2H call when viewer is the same as target', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.getPublicProfile('user-target-id', 'user-target-id');

    expect(getHeadToHeadMock).not.toHaveBeenCalled();
    expect(result.headToHead).toBeNull();
  });

  it('rejects a Weekend League frame the player has not won', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    await expect(usersService.updateProfile('user-target-id', { avatarCustomization: { frame: 'frame_wl_champion' } }))
      .rejects.toMatchObject({ statusCode: 400, details: { missingParts: [{ slot: 'frame', partId: 'frame_wl_champion' }] } });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each(['headwear', 'earwear'] as const)('rejects an unowned %s item', async (slot) => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    await expect(usersService.updateProfile('user-target-id', { avatarCustomization: { [slot]: slot === 'headwear' ? 'headwear_cech' : 'earwear_hoop' } })).rejects.toMatchObject({ statusCode: 400 });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('rejects avatar customization with unowned paid items', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        hair: 'hair_ramos',
      },
    })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Avatar customization includes unowned items',
      details: {
        missingParts: [{ slot: 'hair', partId: 'hair_ramos' }],
      },
    });

    expect(updateMock).not.toHaveBeenCalled();
  });

  it('allows local admin avatar customization preview with unowned paid items', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white_alt',
        hair: 'hair_ramos',
      },
    }, {
      requesterRole: 'admin',
    });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white_alt',
        hair: 'hair_ramos',
      },
    });
  });

  it('allows avatar customization with free and owned paid items', async () => {
    listInventoryWithProductsMock.mockResolvedValue([
      ownedAvatarPart('hair', 'hair_ramos'),
    ]);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        hair: 'hair_ramos',
      },
    });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        hair: 'hair_ramos',
      },
    });
  });

  it('equips a won Weekend League frame alongside the rest of the avatar', async () => {
    listInventoryWithProductsMock.mockResolvedValue([
      ownedAvatarPart('jersey', 'jersey_wl_retro_home'),
      ownedAvatarPart('frame', 'frame_wl_champion'),
    ]);
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const avatarCustomization = { skin: 'skin_male_white', jersey: 'jersey_wl_retro_home', frame: 'frame_wl_champion' };

    await usersService.updateProfile('user-target-id', { avatarCustomization });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', { avatarCustomization });
  });

  it('does not accept a frame owned under another slot', async () => {
    listInventoryWithProductsMock.mockResolvedValue([ownedAvatarPart('jersey', 'frame_wl_champion')]);
    const { usersService } = await import('../../src/modules/users/users.service.js');
    await expect(usersService.updateProfile('user-target-id', { avatarCustomization: { frame: 'frame_wl_champion' } }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it('allows keeping an already-equipped paid item while changing another slot', async () => {
    getByIdMock.mockResolvedValue({
      ...MOCK_USER,
      avatar_customization: {
        skin: 'skin_male_white',
        jersey: 'jersey_real',
        hair: 'hair_ronaldo_goat',
      },
    });
    listInventoryWithProductsMock.mockResolvedValue([
      ownedAvatarPart('jersey', 'jersey_real'),
      ownedAvatarPart('jersey', 'jersey_milan'),
    ]);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        jersey: 'jersey_milan',
        hair: 'hair_ronaldo_goat',
      },
    });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        jersey: 'jersey_milan',
        hair: 'hair_ronaldo_goat',
      },
    });
  });

  it('allows newly cataloged owned hair, jersey, and facial-hair parts', async () => {
    listInventoryWithProductsMock.mockResolvedValue([
      ownedAvatarPart('hair', 'hair_leopard'),
      ownedAvatarPart('jersey', 'jersey_man_united'),
      ownedAvatarPart('facialHair', 'handlebar'),
    ]);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        hair: 'hair_leopard',
        jersey: 'jersey_man_united',
        facialHair: 'handlebar',
      },
    });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_white',
        hair: 'hair_leopard',
        jersey: 'jersey_man_united',
        facialHair: 'handlebar',
      },
    });
  });

  it('rejects an owned part when it is submitted in the wrong slot', async () => {
    listInventoryWithProductsMock.mockResolvedValue([
      ownedAvatarPart('hair', 'hair_leopard'),
    ]);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        jersey: 'hair_leopard',
      },
    })).rejects.toMatchObject({
      statusCode: 400,
      details: {
        missingParts: [{ slot: 'jersey', partId: 'hair_leopard' }],
      },
    });

    expect(updateMock).not.toHaveBeenCalled();
  });

  it('does not treat a legacy avatarKey-only product as an owned layered part', async () => {
    listInventoryWithProductsMock.mockResolvedValue([{
      product_slug: 'avatar_ronaldo',
      product_type: 'avatar',
      product_metadata: {
        avatarKey: 'ronaldo',
        assetUrl: '/assets/avatars/ronaldo.webp',
      },
    }]);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.updateProfile('user-target-id', {
      avatarCustomization: { hair: 'ronaldo' },
    })).rejects.toMatchObject({
      statusCode: 400,
      details: {
        missingParts: [{ slot: 'hair', partId: 'ronaldo' }],
      },
    });
  });

  it('ignores chance-card and malformed avatar inventory metadata', async () => {
    listInventoryWithProductsMock.mockResolvedValue([
      {
        product_slug: 'chance_card_5050',
        product_type: 'chance_card',
        product_metadata: { effect: 'fifty_fifty' },
      },
      {
        product_slug: 'avatar_broken',
        product_type: 'avatar',
        product_metadata: { avatarPartId: 'broken_without_asset' },
      },
      ownedAvatarPart('hair', 'hair_leopard'),
    ]);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: { hair: 'hair_leopard' },
    });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', {
      avatarCustomization: { hair: 'hair_leopard' },
    });
  });

  it('preserves an already-equipped paid part in the same slot without inventory', async () => {
    getByIdMock.mockResolvedValue({
      ...MOCK_USER,
      avatar_customization: { hair: 'hair_leopard' },
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        jersey: 'jersey_green',
        hair: 'hair_leopard',
      },
    });

    expect(updateMock).toHaveBeenCalled();
  });

  it('does not preserve an already-equipped part when moved to another slot', async () => {
    getByIdMock.mockResolvedValue({
      ...MOCK_USER,
      avatar_customization: { hair: 'hair_leopard' },
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        hair: 'hair_leopard',
        jersey: 'hair_leopard',
      },
    })).rejects.toMatchObject({
      statusCode: 400,
      details: {
        missingParts: [{ slot: 'jersey', partId: 'hair_leopard' }],
      },
    });
  });

  it('allows all skin tones without inventory ownership', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_dark_alt',
      },
    });

    expect(updateMock).toHaveBeenCalledWith('user-target-id', {
      avatarCustomization: {
        skin: 'skin_male_dark_alt',
      },
    });
  });

  it('rejects prohibited nicknames before checking uniqueness', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.updateProfile('user-target-id', {
      nickname: `Ni${'gge'}R`,
    })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Nickname is not allowed',
      details: {
        field: 'nickname',
        reason: 'prohibited_content',
      },
    });

    expect(isNicknameTakenMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('trims nickname before uniqueness checks and persistence', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await usersService.updateProfile('user-target-id', {
      nickname: '  CleanName  ',
    });

    expect(isNicknameTakenMock).toHaveBeenCalledWith('CleanName', 'user-target-id');
    // Nickname writes now go through changeNicknameInTx so the rename and its
    // history row land in one transaction — usersRepo.update no longer sees it.
    expect(changeNicknameInTxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-target-id',
        newNickname: 'CleanName',
      })
    );
  });
});

describe('usersService.searchByNickname', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchByNicknameRepoMock.mockResolvedValue([
      {
        id: '11111111-1111-1111-1111-111111111111',
        nickname: 'LevelFourUser',
        avatar_url: 'https://example.com/a.png',
        total_xp: 370,
        ranked_rp: 1420,
        ranked_tier: 'Rotation',
        ranked_placement_status: 'in_progress',
        ranked_placement_played: 1,
        ranked_placement_required: 3,
        ranked_placement_wins: 1,
        ranked_current_win_streak: 1,
        ranked_last_ranked_match_at: '2024-01-01T00:00:00.000Z',
      },
      {
        id: '22222222-2222-2222-2222-222222222222',
        nickname: 'PendingUser',
        avatar_url: null,
        total_xp: 0,
        ranked_rp: null,
        ranked_tier: null,
        ranked_placement_status: null,
        ranked_placement_played: null,
        ranked_placement_required: null,
        ranked_placement_wins: null,
        ranked_current_win_streak: null,
        ranked_last_ranked_match_at: null,
      },
    ]);
    getRelationshipStatusesMock.mockResolvedValue(new Map([
      ['11111111-1111-1111-1111-111111111111', 'friends'],
      ['22222222-2222-2222-2222-222222222222', 'pending_sent'],
    ]));
  });

  it('maps total_xp to progression level and includes ranked placement data', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.searchByNickname('user', 'viewer-id');

    expect(searchByNicknameRepoMock).toHaveBeenCalledWith('user', 'viewer-id');
    expect(getRelationshipStatusesMock).toHaveBeenCalledWith('viewer-id', [
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    ]);
    expect(result).toEqual([
      {
        id: '11111111-1111-1111-1111-111111111111',
        nickname: 'LevelFourUser',
        avatarUrl: 'https://example.com/a.png',
        avatarCustomization: null,
        level: 4,
        pendingDeletion: false,
        ranked: {
          rp: 1420,
          tier: 'Rotation',
          placementStatus: 'in_progress',
          placementPlayed: 1,
          placementRequired: 3,
          placementWins: 1,
          currentWinStreak: 1,
          lastRankedMatchAt: '2024-01-01T00:00:00.000Z',
        },
        friendStatus: 'friends',
      },
      {
        id: '22222222-2222-2222-2222-222222222222',
        nickname: 'PendingUser',
        avatarUrl: null,
        avatarCustomization: null,
        level: 1,
        pendingDeletion: false,
        ranked: null,
        friendStatus: 'pending_sent',
      },
    ]);
  });

  it('defaults missing relationship rows to none', async () => {
    getRelationshipStatusesMock.mockResolvedValue(new Map());
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.searchByNickname('user', 'viewer-id');

    expect(result[0]?.friendStatus).toBe('none');
    expect(result[1]?.friendStatus).toBe('none');
  });
});

describe('usersService account deletion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('schedules deletion and invalidates cached auth state', async () => {
    requestDeletionMock.mockResolvedValue({
      ...MOCK_USER,
      deletion_requested_at: '2026-05-07T12:00:00.000Z',
      pending_deletion_at: '2026-06-06T12:00:00.000Z',
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');

    const result = await usersService.requestAccountDeletion('user-target-id');

    expect(requestDeletionMock).toHaveBeenCalledWith('user-target-id');
    expect(invalidateByUserIdMock).toHaveBeenCalledWith('user-target-id');
    expect(disconnectUserSocketsMock).toHaveBeenCalledWith('user-target-id', 'account_deleted');
    expect(result).toEqual({
      deletionRequestedAt: '2026-05-07T12:00:00.000Z',
      pendingDeletionAt: '2026-06-06T12:00:00.000Z',
    });
  });

  it('restores pending deletion before the grace period expires', async () => {
    cancelPendingDeletionMock.mockResolvedValue(MOCK_USER);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.restorePendingDeletion('user-target-id')).resolves.toEqual(MOCK_USER);

    expect(cancelPendingDeletionMock).toHaveBeenCalledWith('user-target-id');
    expect(invalidateByUserIdMock).toHaveBeenCalledWith('user-target-id');
  });

  it('rejects restore when the account is not restorable', async () => {
    cancelPendingDeletionMock.mockResolvedValue(null);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.restorePendingDeletion('user-target-id')).rejects.toMatchObject({
      statusCode: 400,
      message: 'Account is not pending deletion or grace period has expired',
    });
  });

  it('blocks auth resolution for pending deletion identities', async () => {
    getCachedUserMock.mockReturnValue(null);
    getByProviderSubjectMock.mockResolvedValue({
      id: 'identity-id',
      provider: 'supabase',
      subject: 'provider-sub',
      user_id: 'user-target-id',
      email: 'target@example.com',
      created_at: '2026-05-07T12:00:00.000Z',
      user: {
        ...MOCK_USER,
        pending_deletion_at: '2026-06-06T12:00:00.000Z',
      },
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      claims: {},
    })).rejects.toMatchObject({
      statusCode: 401,
      message: 'Account is scheduled for deletion',
      details: { reason: 'pending_deletion' },
    });

    expect(setCachedUserMock).not.toHaveBeenCalled();
    expect(updateCachedUserMock).not.toHaveBeenCalled();
  });

  it('self-restores a pending deletion account from a verified identity', async () => {
    getByProviderSubjectMock.mockResolvedValue({
      id: 'identity-id',
      provider: 'supabase',
      subject: 'provider-sub',
      user_id: 'user-target-id',
      email: 'target@example.com',
      created_at: '2026-05-07T12:00:00.000Z',
      user: {
        ...MOCK_USER,
        deletion_requested_at: '2026-05-07T12:00:00.000Z',
        pending_deletion_at: '2026-06-06T12:00:00.000Z',
      },
    });
    cancelPendingDeletionMock.mockResolvedValue(MOCK_USER);
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.restorePendingDeletionFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      claims: {},
    })).resolves.toEqual(MOCK_USER);

    expect(cancelPendingDeletionMock).toHaveBeenCalledWith('user-target-id');
    expect(invalidateByUserIdMock).toHaveBeenCalledWith('user-target-id');
  });

  it('treats self-restore as success when the matching account is already active', async () => {
    getByProviderSubjectMock.mockResolvedValue({
      id: 'identity-id',
      provider: 'supabase',
      subject: 'provider-sub',
      user_id: 'user-target-id',
      email: 'target@example.com',
      created_at: '2026-05-07T12:00:00.000Z',
      user: MOCK_USER,
    });
    const { usersService } = await import('../../src/modules/users/users.service.js');

    await expect(usersService.restorePendingDeletionFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      claims: {},
    })).resolves.toEqual(MOCK_USER);

    expect(cancelPendingDeletionMock).not.toHaveBeenCalled();
    expect(invalidateByUserIdMock).not.toHaveBeenCalled();
  });
});

describe('usersService.getOrCreateFromIdentity phone backfill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['android', 'ios', 'web'] as const)('passes %s source to the atomic account insert and canonical signup event', async (clientPlatform) => {
    getCachedUserMock.mockReturnValue(null);
    getByProviderSubjectMock.mockResolvedValue(null);
    createWithIdentityMock.mockResolvedValue({ user: MOCK_USER, created: true });
    const { usersService } = await import('../../src/modules/users/users.service.js');
    await usersService.getOrCreateFromIdentity({
      provider: 'supabase', subject: 'platform-sub', email: 'target@example.com', claims: {},
    }, undefined, { accountCreation: { method: 'google', clientPlatform } });
    expect(createWithIdentityMock).toHaveBeenCalledWith(
      expect.objectContaining({ signupPlatform: clientPlatform }), expect.any(Object),
    );
    expect(trackAccountCreatedMock).toHaveBeenCalledTimes(1);
    expect(trackAccountCreatedMock).toHaveBeenCalledWith(
      MOCK_USER, 'google', undefined, undefined, clientPlatform,
    );
  });

  it('looks up an authenticated player once and skips geo for a known country even on a cache miss', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const user = { ...MOCK_USER, country: 'GE' };
    const identity = { provider: 'supabase' as const, subject: 'provider-sub', claims: {} };
    const resolveCountry = vi.fn(async () => 'BR');
    getCachedUserMock.mockResolvedValueOnce(user).mockResolvedValueOnce(null);
    getByProviderSubjectMock.mockResolvedValueOnce({ user });
    for (let i = 1; i <= 2; i++) {
      await usersService.getOrCreateFromIdentity(identity, undefined, { resolveCountry });
      expect(getCachedUserMock).toHaveBeenCalledTimes(i);
    }
    expect(resolveCountry).not.toHaveBeenCalled();
  });

  it('still resolves and saves a missing country', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const resolveCountry = vi.fn(async () => 'GE');
    getCachedUserMock.mockResolvedValueOnce({ ...MOCK_USER, country: null });
    updateMock.mockResolvedValueOnce({ ...MOCK_USER, country: 'GE' });
    await usersService.getOrCreateFromIdentity(
      { provider: 'supabase', subject: 'provider-sub', claims: {} }, undefined, { resolveCountry },
    );
    expect(resolveCountry).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith(MOCK_USER.id, expect.objectContaining({ country: 'GE' }));
  });

  const phone = '+995577123456';
  const verified = '2026-01-01T12:00:00.000Z';
  const phoneIdentity = { provider: 'supabase', subject: 'provider-sub', claims: {}, phoneNumber: phone };

  it('keeps an already verified phone without a network check or timestamp rewrite', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const resolvePhoneConfirmation = vi.fn();
    getCachedUserMock.mockResolvedValueOnce({ ...MOCK_USER, phone_number: phone, phone_verified_at: verified });
    const result = await usersService.getOrCreateFromIdentity({ ...phoneIdentity, resolvePhoneConfirmation });
    expect(result.phone_verified_at).toBe(verified);
    expect(resolvePhoneConfirmation).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each([null, 'malformed', 'offline'])('keeps a previous number when proof is %s', async proof => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const prior = { ...MOCK_USER, phone_number: '+995577000000', phone_verified_at: verified };
    getCachedUserMock.mockResolvedValueOnce(prior);
    getActiveByPhoneNumberMock.mockResolvedValueOnce(null);
    const resolvePhoneConfirmation = vi.fn(async () => {
      if (proof === 'offline') throw new Error('offline');
      return proof;
    });
    expect(await usersService.getOrCreateFromIdentity({ ...phoneIdentity, resolvePhoneConfirmation })).toBe(prior);
    expect(resolvePhoneConfirmation).toHaveBeenCalledOnce();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each([null, phone, '+995577000000'])('uses exact confirmed time on a phone update from %s', async previous => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    getCachedUserMock.mockResolvedValueOnce({ ...MOCK_USER, phone_number: previous, phone_verified_at: null });
    getActiveByPhoneNumberMock.mockResolvedValue(null);
    updateMock.mockResolvedValueOnce({ ...MOCK_USER, phone_number: phone, phone_verified_at: verified });
    await usersService.getOrCreateFromIdentity({ ...phoneIdentity, resolvePhoneConfirmation: async () => verified });
    expect(updateMock).toHaveBeenCalledWith(MOCK_USER.id, {
      expectedPhoneNumber: previous, phoneNumber: phone, phoneVerifiedAt: verified,
    });
  });

  it.each([null, verified])('only links confirmed phones at signup with proof %s', async proof => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    getCachedUserMock.mockResolvedValueOnce(null);
    getByProviderSubjectMock.mockResolvedValueOnce(null);
    createWithIdentityMock.mockResolvedValueOnce({ user: MOCK_USER, created: true });
    await usersService.getOrCreateFromIdentity({ ...phoneIdentity, phoneVerifiedAt: proof });
    expect(createWithIdentityMock.mock.calls[0][0]).toMatchObject({
      phoneNumber: proof ? phone : null, phoneVerifiedAt: proof,
    });
  });

  it('normalizes blank identity phone numbers before creating a new user', async () => {
    getCachedUserMock.mockReturnValue(null);
    getByProviderSubjectMock.mockResolvedValue(null);
    createWithIdentityMock.mockResolvedValue({ user: MOCK_USER, created: true });

    const { usersService } = await import('../../src/modules/users/users.service.js');
    await usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      phoneNumber: '',
      claims: {},
    });

    expect(createWithIdentityMock).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneNumber: null,
        phoneVerifiedAt: null,
      }),
      expect.objectContaining({
        provider: 'supabase',
        subject: 'provider-sub',
      })
    );
    expect(trackAccountCreatedMock).toHaveBeenCalledWith(
      MOCK_USER,
      'email',
      undefined,
      undefined,
      'unknown',
    );
  });

  it('does not emit the new-user callback when the repository resolved a provisioning race', async () => {
    getCachedUserMock.mockReturnValue(null);
    getByProviderSubjectMock.mockResolvedValue(null);
    createWithIdentityMock.mockResolvedValue({ user: MOCK_USER, created: false });
    const onUserCreated = vi.fn();

    const { usersService } = await import('../../src/modules/users/users.service.js');
    await usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      claims: {},
    }, undefined, { onUserCreated });

    expect(onUserCreated).not.toHaveBeenCalled();
    expect(trackAccountCreatedMock).not.toHaveBeenCalled();
  });

  it('passes validated campaign context to the canonical account-created event', async () => {
    getCachedUserMock.mockReturnValue(null);
    getByProviderSubjectMock.mockResolvedValue(null);
    createWithIdentityMock.mockResolvedValue({ user: MOCK_USER, created: true });
    const attribution = {
      source: 'campaign_quiz' as const,
      quiz_slug: 'liverpool',
      cta_placement: 'score' as const,
      captured_at: '2026-08-10T10:00:00.000Z',
      campaign_conversion_id: '11111111-1111-4111-8111-111111111111',
      quiz_score: 11,
      quiz_total_questions: 15,
    };

    const { usersService } = await import('../../src/modules/users/users.service.js');
    await usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      claims: {},
    }, undefined, {
      accountCreation: { method: 'google', attribution },
    });

    expect(trackAccountCreatedMock).toHaveBeenCalledWith(
      MOCK_USER,
      'google',
      attribution,
      undefined,
      'unknown',
    );
  });

  it('passes UTM attribution to the canonical account-created event', async () => {
    getCachedUserMock.mockReturnValue(null);
    getByProviderSubjectMock.mockResolvedValue(null);
    createWithIdentityMock.mockResolvedValue({ user: MOCK_USER, created: true });
    const utm = {
      utm_source: 'tiktok',
      utm_medium: 'creator',
      utm_campaign: 'quizball-launch',
      captured_at: '2026-08-30T18:00:00.000Z',
    };

    const { usersService } = await import('../../src/modules/users/users.service.js');
    await usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      claims: {},
    }, undefined, {
      accountCreation: { method: 'google', utm },
    });

    expect(trackAccountCreatedMock).toHaveBeenCalledWith(
      MOCK_USER,
      'google',
      undefined,
      utm,
      'unknown',
    );
  });

  it('skips the phone backfill when the number is already held by another active user', async () => {
    // Cached user has no phone yet; the identity carries a phone already linked
    // to a different active account — backfilling it would violate
    // uq_users_phone_number_active and break this otherwise-valid login.
    getCachedUserMock.mockReturnValue({ ...MOCK_USER, phone_number: null, phone_verified_at: null });
    getActiveByPhoneNumberMock.mockResolvedValue({ ...MOCK_USER, id: 'someone-else', phone_number: '+995577123456' });

    const { usersService } = await import('../../src/modules/users/users.service.js');
    const result = await usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      phoneNumber: '+995577123456',
      claims: {},
    });

    expect(getActiveByPhoneNumberMock).toHaveBeenCalledWith('+995577123456');
    // No update at all (only field would have been the conflicting phone) → login still succeeds.
    expect(updateMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'user-target-id' });
  });

  it('backfills the phone when the number is free', async () => {
    getCachedUserMock.mockReturnValue({ ...MOCK_USER, phone_number: null, phone_verified_at: null });
    getActiveByPhoneNumberMock.mockResolvedValue(null);
    updateMock.mockResolvedValue({ ...MOCK_USER, phone_number: '+995577123456', phone_verified_at: '2026-05-29T00:00:00.000Z' });

    const { usersService } = await import('../../src/modules/users/users.service.js');
    await usersService.getOrCreateFromIdentity({
      provider: 'supabase',
      subject: 'provider-sub',
      email: 'target@example.com',
      phoneNumber: '+995577123456',
      phoneVerifiedAt: '2026-05-29T00:00:00.000Z',
      claims: {},
    });

    expect(updateMock).toHaveBeenCalledWith(
      'user-target-id',
      expect.objectContaining({
        phoneNumber: '+995577123456',
        phoneVerifiedAt: '2026-05-29T00:00:00.000Z',
      })
    );
  });
});

describe('usersService.getOrCreateGuest country recovery', () => {
  const identity = { provider: 'guest', subject: 'guest-session', claims: {} };
  const guest = { ...MOCK_USER, is_guest: true, country: null };
  beforeEach(() => {
    vi.clearAllMocks();
    getByProviderSubjectMock.mockReset();
    fillGuestCountryMock.mockReset();
    getCachedUserMock.mockReset();
  });

  it.each([true, false])('does not cache an old nickname when country is filled (cache hit: %s)', async (cached) => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    getCachedUserMock.mockResolvedValueOnce(cached ? guest : null);
    if (!cached) getByProviderSubjectMock.mockResolvedValueOnce({ user: guest });
    fillGuestCountryMock.mockResolvedValueOnce(true);
    const result = await usersService.getOrCreateGuest(identity, 'ge', { allowCreate: false });
    expect(fillGuestCountryMock).toHaveBeenCalledWith(guest.id, identity.subject, 'GE');
    expect(result).toEqual({ created: false, user: { ...guest, country: 'GE' } });
    expect(invalidateUserMock).toHaveBeenCalledWith(identity.provider, identity.subject, guest.id);
    expect(updateCachedUserMock).not.toHaveBeenCalled();
    expect(setCachedUserMock).not.toHaveBeenCalled();

    // A profile update committed while the country write was pending.
    const updated = { ...guest, nickname: 'Updated', country: 'GE' };
    getCachedUserMock.mockResolvedValueOnce(null);
    getByProviderSubjectMock.mockResolvedValueOnce({ user: updated });
    expect((await usersService.getOrCreateGuest(identity, 'BR')).user).toEqual(updated);
    expect(setCachedUserMock).toHaveBeenCalledWith(identity.provider, identity.subject, updated);
    expect(fillGuestCountryMock).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('returns the winning country without caching a snapshot after a concurrent fill (cache hit: %s)', async (cached) => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    const winner = { ...guest, country: 'GE', nickname: 'Updated' };
    getCachedUserMock.mockResolvedValueOnce(cached ? guest : null);
    if (!cached) getByProviderSubjectMock.mockResolvedValueOnce({ user: guest });
    fillGuestCountryMock.mockResolvedValueOnce(false);
    getByProviderSubjectMock.mockResolvedValueOnce({ user: winner });

    expect(await usersService.getOrCreateGuest(identity, 'BR')).toEqual({ user: winner, created: false });
    expect(getByProviderSubjectMock).toHaveBeenLastCalledWith(identity.provider, identity.subject);
    expect(invalidateUserMock).toHaveBeenCalledWith(identity.provider, identity.subject, guest.id);
    expect(updateCachedUserMock).not.toHaveBeenCalled();
    expect(setCachedUserMock).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'Guest identity is no longer active'],
    [{ user: { ...guest, id: 'another-guest' } }, 'Guest identity is no longer active'],
    [{ user: { ...guest, is_banned: true } }, 'Account is banned'],
  ] as const)('rejects an invalid identity after a lost fill race (%s)', async (current, message) => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    getCachedUserMock.mockResolvedValueOnce(guest);
    fillGuestCountryMock.mockResolvedValueOnce(false);
    getByProviderSubjectMock.mockResolvedValueOnce(current);
    await expect(usersService.getOrCreateGuest(identity, 'BR')).rejects.toThrow(message);
    expect(updateCachedUserMock).not.toHaveBeenCalled();
    expect(setCachedUserMock).not.toHaveBeenCalled();
  });

  it('does not overwrite a country on travel or a VPN reconnect', async () => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    getCachedUserMock.mockResolvedValueOnce(null);
    getByProviderSubjectMock.mockResolvedValueOnce({ user: { ...guest, country: 'GE' } });
    expect((await usersService.getOrCreateGuest(identity, 'BR')).user.country).toBe('GE');
    expect(fillGuestCountryMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('still admits a guest if country persistence fails (cache hit: %s)', async (cached) => {
    const { usersService } = await import('../../src/modules/users/users.service.js');
    getCachedUserMock.mockResolvedValueOnce(cached ? guest : null);
    if (!cached) getByProviderSubjectMock.mockResolvedValueOnce({ user: guest });
    fillGuestCountryMock.mockRejectedValueOnce(new Error('unavailable'));
    expect(await usersService.getOrCreateGuest(identity, 'BR')).toEqual({ user: guest, created: false });
    expect(updateCachedUserMock).not.toHaveBeenCalled();
    expect(setCachedUserMock).not.toHaveBeenCalled();
  });
});
