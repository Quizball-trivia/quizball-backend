import { describe, expect, it } from 'vitest';
import { avatarCustomizationSchema, parseStoredAvatarCustomization } from '../../src/modules/users/avatar-customization.js';
import { avatarMetadataSchema } from '../../src/modules/store/store.schemas.js';

describe('frame slot', () => {
  it('a stored customization with a frame survives parsing instead of nulling the whole avatar', () => {
    const stored = { skin: 'skin_male_white', jersey: 'jersey_wl_retro_home', frame: 'frame_wl_champion' };
    expect(parseStoredAvatarCustomization(stored)).toEqual(stored);
    expect(avatarCustomizationSchema.safeParse({ frame: 'Frame With Spaces' }).success).toBe(false);
  });

  it('frame products parse as avatar metadata, so inventory listing does not fail for their owners', () => {
    const parsed = avatarMetadataSchema.safeParse({
      avatarPartId: 'frame_wl_champion', slot: 'frame', assetUrl: '/assets/store/rewards/wl-frames/champion.svg', rewardOnly: true,
    });
    expect(parsed.success).toBe(true);
  });
});
