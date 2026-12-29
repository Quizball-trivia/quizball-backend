import { describe, expect, it } from 'vitest';
import {
  toPublicProfileResponse,
  toUserResponse,
  type PublicProfileData,
  updateProfileSchema,
} from '../../src/modules/users/users.schemas.js';
import { avatarCustomizationSchema } from '../../src/modules/users/avatar-customization.js';

describe('country compatibility before the release constraint', () => {
  it('normalizes supported codes before persistence and leaves unrelated updates alone', () => {
    expect(updateProfileSchema.parse({ country: ' ge ' }).country).toBe('GE');
    expect(updateProfileSchema.parse({ country: 'US' }).country).toBe('US');
    expect(updateProfileSchema.parse({ nickname: 'Player' })).not.toHaveProperty('country');
  });
  it.each(['Georgia', 'ZZ', ''])('rejects %s before a database write', country => {
    expect(updateProfileSchema.safeParse({ country }).success).toBe(false);
  });
});

describe('avatarCustomizationSchema', () => {
  it('accepts bounded catalog identifiers added after backend deployment', () => {
    expect(avatarCustomizationSchema.safeParse({ hair: 'hair_leopard' }).success).toBe(true);
    expect(avatarCustomizationSchema.safeParse({ hair: `h${'a'.repeat(63)}` }).success).toBe(true);
  });

  it.each([
    { hair: 'x'.repeat(65) },
    { hair: '<script>' },
    { unknownSlot: 'hair_leopard' },
  ])('rejects invalid or unexpected avatar identifiers: %j', (value) => {
    expect(avatarCustomizationSchema.safeParse(value).success).toBe(false);
  });
});

describe('toPublicProfileResponse', () => {
  const fullProfile: PublicProfileData = {
    user: {
      id: 'user-123',
      nickname: 'TestPlayer',
      avatar_url: 'https://example.com/avatar.png',
      avatar_customization: null,
      country: 'US',
      favorite_club: 'Chelsea',
      total_xp: 250,
    },
    progression: {
      level: 3,
      totalXp: 250,
      currentLevelXp: 38,
      xpForNextLevel: 125,
      progressPct: 30,
    },
    ranked: {
      rp: 1200,
      tier: 'Captain',
      placementStatus: 'placed',
      placementPlayed: 3,
      placementRequired: 3,
      placementWins: 2,
      currentWinStreak: 5,
      lastRankedMatchAt: '2024-06-01T00:00:00.000Z',
    },
    stats: {
      overall: { gamesPlayed: 10, wins: 6, losses: 3, draws: 1, winRate: 60 },
      ranked: { gamesPlayed: 5, wins: 3, losses: 1, draws: 1, winRate: 60 },
      friendly: { gamesPlayed: 5, wins: 3, losses: 2, draws: 0, winRate: 60 },
    },
    headToHead: {
      userAId: 'viewer-1',
      userBId: 'user-123',
      winsA: 2,
      winsB: 3,
      draws: 1,
      total: 6,
      lastPlayedAt: '2024-06-01T00:00:00.000Z',
    },
    globalRank: { rank: 42, total: 500 },
    countryRank: { rank: 5, total: 50 },
  };


  it('excludes private fields (email, preferred_language, onboarding_complete)', () => {
    const result = toPublicProfileResponse(fullProfile);

    expect(result).not.toHaveProperty('email');
    expect(result).not.toHaveProperty('preferred_language');
    expect(result).not.toHaveProperty('onboarding_complete');
    expect(result).not.toHaveProperty('created_at');
  });


  it('handles null ranked, headToHead, and rank positions', () => {
    const profile: PublicProfileData = {
      ...fullProfile,
      ranked: null,
      headToHead: null,
      globalRank: null,
      countryRank: null,
    };
    const result = toPublicProfileResponse(profile);

    expect(result.ranked).toBeNull();
    expect(result.headToHead).toBeNull();
    expect(result.globalRank).toBeNull();
    expect(result.countryRank).toBeNull();
  });


  it('handles null user fields', () => {
    const profile: PublicProfileData = {
      ...fullProfile,
      user: {
        id: 'user-456',
        nickname: null,
        avatar_url: null,
        country: null,
        favorite_club: null,
        total_xp: 0,
      },
    };
    const result = toPublicProfileResponse(profile);

    expect(result.nickname).toBeNull();
    expect(result.avatarUrl).toBeNull();
    expect(result.country).toBeNull();
    expect(result.favoriteClub).toBeNull();
  });

  it('passes the Season 3 card animation and board places through', () => {
    const result = toPublicProfileResponse({
      ...fullProfile,
      cardAnimation: 'keepy-ups',
      boards: { ticTacToe: { rank: 3, total: 40, points: 120 }, auction: null },
    });
    expect(result.cardAnimation).toBe('keepy-ups');
    expect(result.boards).toEqual({ ticTacToe: { rank: 3, total: 40, points: 120 }, auction: null });
  });
});
describe('toUserResponse', () => {
  const baseUser = {
    id: '550e8400-e29b-41d4-a716-446655440000',
    email: 'player@example.com',
    role: 'user',
    nickname: 'Player',
    country: 'US',
    avatar_url: null,
    favorite_club: null,
    preferred_language: 'en',
    onboarding_complete: false,
    total_xp: 0,
    created_at: '2024-06-01T00:00:00.000Z',
  };

  it('normalizes invalid stored avatar customization to null instead of failing auth bootstrap', () => {
    const result = toUserResponse({
      ...baseUser,
      avatar_customization: 'null',
    });

    expect(result.avatar_customization).toBeNull();
  });
});

describe('adminSetProgressionBodySchema', () => {
  it('accepts a single game rank on its own', async () => {
    const { adminSetProgressionBodySchema } = await import('../../src/modules/users/users.schemas.js');
    const parsed = adminSetProgressionBodySchema.safeParse({ gameRanks: { auction: { mode: 'set', value: 1400 } }, reason: 'support grant' });
    expect(parsed.success).toBe(true);
  });

  it('refuses a request that changes nothing, and a rank beyond the ceiling', async () => {
    const { adminSetProgressionBodySchema } = await import('../../src/modules/users/users.schemas.js');
    expect(adminSetProgressionBodySchema.safeParse({ gameRanks: {}, reason: 'support grant' }).success).toBe(false);
    expect(adminSetProgressionBodySchema.safeParse({ reason: 'support grant' }).success).toBe(false);
    expect(adminSetProgressionBodySchema.safeParse({ gameRanks: { kickoff: { mode: 'set', value: 10_001 } }, reason: 'support grant' }).success).toBe(false);
    // A number the XP column could not hold is refused here, before anything is written.
    expect(adminSetProgressionBodySchema.safeParse({ xp: { mode: 'set', value: 1e20 }, gameRanks: { auction: { mode: 'delta', value: 100 } }, reason: 'support grant' }).success).toBe(false);
    expect(adminSetProgressionBodySchema.safeParse({ rp: { mode: 'set', value: 3_000_000_000 }, reason: 'support grant' }).success).toBe(false);
    expect(adminSetProgressionBodySchema.safeParse({ xp: { mode: 'set', value: 250_000 }, reason: 'support grant' }).success).toBe(true);
  });
});

describe('updateProfileSchema favorite_club', () => {
  it('takes a club, or null for none; an old client\'s empty text is refused and a missing field changes nothing', () => {
    expect(updateProfileSchema.parse({ favorite_club: 'Northwick Rovers' })).toEqual({ favorite_club: 'Northwick Rovers' });
    expect(updateProfileSchema.parse({ favorite_club: null })).toEqual({ favorite_club: null });
    expect(updateProfileSchema.safeParse({ favorite_club: '' }).success).toBe(false);
    expect(updateProfileSchema.parse({ nickname: 'Player' })).not.toHaveProperty('favorite_club');
  });
});
