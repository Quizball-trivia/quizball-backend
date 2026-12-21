import { describe, expect, it } from 'vitest';
import { humanTimingPrior } from '../../src/modules/bots/calibration/human-timing-priors.js';

// Prod ranked human answers, 30 days to 2026-09-17, time_ms 200-9999.
describe('humanTimingPrior', () => {
  it('treats any non-penalty phase as normal and unknown difficulty as medium', () => {
    expect(humanTimingPrior('last_attack', 'medium', true)).toEqual(humanTimingPrior('normal', 'medium', true));
    expect(humanTimingPrior('shot', 'easy', false)).toEqual(humanTimingPrior('normal', 'easy', false));
    expect(humanTimingPrior(undefined, undefined, true)).toEqual(humanTimingPrior('normal', 'medium', true));
    expect(humanTimingPrior('penalty', 'legendary', true)).toEqual(humanTimingPrior('penalty', 'medium', true));
  });
});
