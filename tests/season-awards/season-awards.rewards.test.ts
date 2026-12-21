import { describe, expect, it } from 'vitest';
import '../setup.js';
import { TIER_NAMES } from '../../src/modules/rank/rank.formula.js';
import { rewardsOf } from '../../src/modules/season-awards/season-awards.service.js';

describe('what one member is owed', () => {
  it('a final tier is a stamp, never a frame', () => {
    for (const [i, tier] of TIER_NAMES.entries()) {
      expect(rewardsOf(2, { tier }, [])).toEqual([{ key: 'badge', kind: 'badge' }, { key: 'tier', kind: 'tier', grade: i + 1 }]);
    }
  });

  it('an award keeps its own frame', () => {
    const frame = { award: 'frame', scope: '', userId: 'u', exclusive: false, params: {} } as never;
    expect(rewardsOf(2, { tier: 'Captain' }, [frame]).filter((r) => r.kind === 'item').map((r) => r.slug)).toEqual(['avatar_frame_s2_member']);
  });
});
