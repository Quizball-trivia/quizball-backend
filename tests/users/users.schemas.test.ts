import { describe, expect, it } from 'vitest';
import {
  toUserResponse,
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
