import { describe, expect, it } from 'vitest';
import { isWarningTime, streakMoments, type StreakStanding } from '../../src/modules/player-events/streak-moments.js';

/** The streak day runs 03:00 UTC to 03:00 UTC (midnight in Buenos Aires). */
const standing = (over: Partial<StreakStanding> = {}): StreakStanding => ({
  lastDay: '2026-12-09', covers: [], frozen: [], freezes: 0, lostRunEnd: null, lostDay: null, timeZone: 'Asia/Tbilisi', ...over,
});
const at = (iso: string) => new Date(iso);
const kinds = (s: StreakStanding, iso: string) => streakMoments(s, at(iso)).map((m) => m.kind);
const EVENING_TBILISI = '2026-12-10T15:30:00Z';

describe('streak moments', () => {
  it('warns in the evening when nothing would cover today', () => {
    expect(streakMoments(standing(), at(EVENING_TBILISI))).toEqual([{ kind: 'at_risk', day: '2026-12-10', runDay: '2026-12-09', hoursLeft: 11 }]);
  });

  it('says nothing once today was played', () => {
    expect(kinds(standing({ lastDay: '2026-12-10' }), EVENING_TBILISI)).toEqual([]);
  });

  it('does not say a streak ends tonight while a freeze would keep it', () => {
    expect(kinds(standing({ freezes: 1 }), EVENING_TBILISI)).toEqual([]);
  });

  it('counts the freezes a player who stayed away has already used up', () => {
    // The 10th was missed and takes the only freeze; tonight nothing is left.
    expect(streakMoments(standing({ freezes: 1 }), at('2026-12-11T15:30:00Z'))).toEqual([
      { kind: 'freeze_used', day: '2026-12-10', runDay: '2026-12-09', at: at('2026-12-11T03:00:00Z'), freezesLeft: 0 },
      { kind: 'at_risk', day: '2026-12-11', runDay: '2026-12-09', hoursLeft: 11 },
    ]);
  });

  it('reads freezes already settled in the database the same way', () => {
    expect(kinds(standing({ covers: ['2026-12-10'], freezes: 0 }), '2026-12-11T15:30:00Z')).toEqual(['at_risk']);
  });

  it('declares the loss on the first day nothing covered, with the repair deadline', () => {
    expect(streakMoments(standing(), at('2026-12-11T04:00:00Z'))).toEqual([
      { kind: 'lost', day: '2026-12-10', runDay: '2026-12-09', at: at('2026-12-11T03:00:00Z'), repairUntil: at('2026-12-13T03:00:00Z') },
    ]);
    expect(streakMoments(standing({ freezes: 2 }), at('2026-12-13T04:00:00Z'))[0]).toMatchObject({ kind: 'lost', day: '2026-12-12' });
  });

  it('waits half an hour after midnight, when a last game may still be settling', () => {
    expect(kinds(standing(), '2026-12-11T03:10:00Z')).toEqual([]);
    expect(kinds(standing(), '2026-12-11T03:31:00Z')).toEqual(['lost']);
  });

  it('reports a loss the player already saw, and drops one too old to repair', () => {
    const settled = standing({ lostRunEnd: '2026-12-09', lostDay: '2026-12-10', freezes: 3 });
    expect(kinds(settled, '2026-12-11T12:00:00Z')).toEqual(['lost']);
    expect(kinds(settled, '2026-12-13T12:00:00Z')).toEqual([]);
    expect(kinds(standing(), '2026-12-20T12:00:00Z')).toEqual([]);
  });

  it('still reports a loss, or a freeze, after the player has already played again', () => {
    const back = '2026-12-11T12:00:00Z';
    expect(streakMoments(standing({ lastDay: '2026-12-11', lostRunEnd: '2026-12-09', lostDay: '2026-12-10' }), at(back))).toMatchObject([{ kind: 'lost', day: '2026-12-10', runDay: '2026-12-09' }]);
    expect(streakMoments(standing({ lastDay: '2026-12-11', frozen: ['2026-12-10'], freezes: 2 }), at(back))).toMatchObject([{ kind: 'freeze_used', runDay: '2026-12-10', freezesLeft: 2 }]);
  });

  it('does not repeat an old loss once a new streak runs', () => {
    expect(kinds(standing({ lastDay: '2026-12-15', lostRunEnd: '2026-12-09', lostDay: '2026-12-10' }), '2026-12-15T15:30:00Z')).toEqual([]);
  });
});

describe('when the warning goes out', () => {
  const hoursLeft = (iso: string) => {
    const end = at('2026-12-11T03:00:00Z').getTime();
    return (end - at(iso).getTime()) / 3_600_000;
  };
  /** Every ten minutes of one streak day: the first moment the warning may go out, in UTC. */
  const firstWarning = (zone: string): string | null => {
    for (let t = at('2026-12-10T03:00:00Z').getTime(); t < at('2026-12-11T03:00:00Z').getTime(); t += 600_000) {
      const iso = new Date(t).toISOString();
      if (isWarningTime(new Date(t), zone, hoursLeft(iso))) return iso.slice(11, 16);
    }
    return null;
  };

  it.each([
    ['Asia/Tbilisi', '15:00'], // 19:00 there
    ['Europe/Istanbul', '16:00'], // 19:00
    ['Europe/London', '19:00'], // 19:00
    ['America/Sao_Paulo', '22:00'], // 19:00
    ['America/New_York', '22:00'], // 17:00, five hours before the day ends
    ['America/Los_Angeles', '22:00'], // 14:00, the day ends at 19:00 there
    ['Asia/Jakarta', '12:00'], // 19:00
    ['Asia/Tokyo', '10:00'], // 19:00
    ['Not/AZone', '19:00'], // read as UTC
  ])('%s: %s UTC', (zone, expected) => {
    expect(firstWarning(zone)).toBe(expected);
  });

  it('never at night', () => {
    expect(isWarningTime(at('2026-12-11T01:00:00Z'), 'Asia/Tbilisi', 2)).toBe(false);
  });
});
