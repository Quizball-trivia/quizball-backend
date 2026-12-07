/**
 * PR10 activity scaling: the operator knob that throttles how much the whole
 * roster plays, applied to each bot's generated daily_cap at selection time.
 */
import { describe, it, expect } from 'vitest';
import '../setup.js';
import { operatorDailyCap, isThrottled } from '../../src/modules/synthetic-bots/synthetic-bot-selection.service.js';
import { MAX_DAILY_CAP } from '../../src/modules/bots/tuning/tuning.schemas.js';

const defaults = { activityScale: 1, maxDailyCap: MAX_DAILY_CAP };

describe('PR10 operatorDailyCap', () => {
  it('is a no-op at scale 1 within the rail', () => {
    expect(operatorDailyCap(8, defaults)).toBe(8);
  });

  it('IDLES the roster completely at scale 0 (the incident lever)', () => {
    // Must reach 0, not floor at 1: "stop the bots playing" has to be reachable.
    expect(operatorDailyCap(12, { ...defaults, activityScale: 0 })).toBe(0);
  });

  it('clamps to the roster-wide max even when scaling up', () => {
    expect(operatorDailyCap(10, { activityScale: 2, maxDailyCap: MAX_DAILY_CAP })).toBe(MAX_DAILY_CAP);
  });

  it('floors fractional results (a partial match is not a match)', () => {
    expect(operatorDailyCap(5, { ...defaults, activityScale: 0.3 })).toBe(1);
  });
});

describe('PR10 isThrottled: the operator cap is hard ONLY when actually throttling', () => {
  it('is NOT throttled at defaults, so the generated cap stays ladder-relaxable', () => {
    // Guards a real regression found on rebase: applying the operator cap
    // unconditionally silently promoted the SOFT generated daily_cap into a
    // hard constraint, changing PR7 selection semantics for every deployment
    // that never touches the knob.
    expect(isThrottled({ activityScale: 1, maxDailyCap: MAX_DAILY_CAP })).toBe(false);
  });

  it('IS throttled once the operator scales activity down', () => {
    expect(isThrottled({ activityScale: 0.5, maxDailyCap: MAX_DAILY_CAP })).toBe(true);
    expect(isThrottled({ activityScale: 0, maxDailyCap: MAX_DAILY_CAP })).toBe(true);
  });
});
