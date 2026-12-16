import { describe, expect, it } from 'vitest';
import { canRepair, isCelebration, nextCelebration, qualifies, repairUntilDay, settleGap, weekView } from '../../src/modules/rewards/streak.rules.js';

describe('streak rules', () => {
  it('qualifies: win needs a win, play any online result, nothing without one', () => {
    expect(qualifies('sky_shot', undefined, 'sky_shot')).toBe(true);
    expect(qualifies('sky_shot', { win: true }, 'rank:zone_match')).toBe(false);
    expect(qualifies('sky_shot', undefined, 'minuto')).toBe(false);
    expect(qualifies('win', { win: true })).toBe(true);
    expect(qualifies('win', { win: false })).toBe(false);
    expect(qualifies('play', { win: false })).toBe(true);
    expect(qualifies('play', undefined)).toBe(false);
  });

  it('settleGap: nothing missed, covered when freezes cover all, lost on the first uncovered day', () => {
    expect(settleGap({ lastDay: '2026-12-01', coveredThrough: '2026-12-01', today: '2026-12-02', held: 0 })).toEqual({ kind: 'none' });
    expect(settleGap({ lastDay: '2026-12-01', coveredThrough: '2026-12-01', today: '2026-12-04', held: 2 }))
      .toEqual({ kind: 'cover', days: ['2026-12-02', '2026-12-03'] });
    expect(settleGap({ lastDay: '2026-12-01', coveredThrough: '2026-12-02', today: '2026-12-06', held: 2 }))
      .toEqual({ kind: 'lost', lostDay: '2026-12-05' });
    // Across a month and a year end.
    expect(settleGap({ lastDay: '2026-12-30', coveredThrough: '2026-12-30', today: '2027-01-02', held: 3 }))
      .toEqual({ kind: 'cover', days: ['2026-12-31', '2027-01-01'] });
  });

  it('repair: open from the day after the loss for two more days, for streaks of 3+', () => {
    expect(repairUntilDay('2026-12-06')).toBe('2026-12-08');
    expect(canRepair({ lostDay: '2026-12-06', lostLength: 5, today: '2026-12-06' })).toBe(false);
    expect(canRepair({ lostDay: '2026-12-06', lostLength: 5, today: '2026-12-07' })).toBe(true);
    expect(canRepair({ lostDay: '2026-12-06', lostLength: 5, today: '2026-12-08' })).toBe(true);
    expect(canRepair({ lostDay: '2026-12-06', lostLength: 5, today: '2026-12-09' })).toBe(false);
    expect(canRepair({ lostDay: '2026-12-06', lostLength: 2, today: '2026-12-07' })).toBe(false);
  });

  it('celebrations: the early list, then every 100 after 365', () => {
    expect([3, 7, 14, 30, 50, 100, 365, 400, 500].every(isCelebration)).toBe(true);
    expect([1, 2, 8, 31, 366, 450].some(isCelebration)).toBe(false);
    expect(nextCelebration(0)).toBe(3);
    expect(nextCelebration(30)).toBe(50);
    expect(nextCelebration(365)).toBe(400);
  });

  it('week view: Monday to Sunday with wins, ice, repair, missed, today and days before the first use', () => {
    const week = weekView({
      today: '2026-12-03', // Thursday
      countedToday: false,
      streakDays: new Set(['2026-12-01']),
      covers: new Map([['2026-12-02', 'freeze' as const]]),
      startedOn: '2026-12-01',
    });
    expect(week.map((d) => d.state)).toEqual(['before', 'win', 'freeze', 'today', 'future', 'future', 'future']);
    expect(week[0]!.day).toBe('2026-11-30');
  });
});
