import { describe, expect, it } from 'vitest';
import {
  calendarStep, currentStreak, firstFinishCoins, localDay, matchdayFor, nextGoal, nextMidnight, runContaining, streakRewardsFor,
} from '../../src/modules/rewards/rewards.rules.js';

const at = (iso: string) => new Date(iso);

const w = (localDay: string, timeZone: string, endsAt: string) => ({ localDay, timeZone, endsAt: at(endsAt) });

describe('Matchday day rule (player zone, windows)', () => {
  it('labels a finish by the player zone, and the window ends at local midnight', () => {
    // 22:30 in Buenos Aires (UTC-3) is already the next UTC day.
    expect(localDay(at('2026-12-02T01:30:00Z'), 'America/Argentina/Buenos_Aires')).toBe('2026-12-01');
    expect(matchdayFor(at('2026-12-02T01:30:00Z'), 'America/Argentina/Buenos_Aires', null)).toEqual({ day: '2026-12-01', counted: false, endsAt: at('2026-12-02T03:00:00Z') });
  });

  it('next local midnight is DST-safe', () => {
    expect(nextMidnight(at('2026-03-08T12:00:00Z'), 'America/New_York').toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect(nextMidnight(at('2026-11-01T12:00:00Z'), 'America/New_York').toISOString()).toBe('2026-11-02T05:00:00.000Z');
    expect(nextMidnight(at('2026-12-01T23:59:59Z'), 'UTC').toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });

  it('a second finish inside the window is the same Matchday', () => {
    const prev = w('2026-12-01', 'America/Argentina/Buenos_Aires', '2026-12-02T03:00:00Z');
    expect(matchdayFor(at('2026-12-02T02:50:00Z'), 'America/Argentina/Buenos_Aires', prev).counted).toBe(true);
    expect(matchdayFor(at('2026-12-02T03:05:00Z'), 'America/Argentina/Buenos_Aires', prev)).toMatchObject({ day: '2026-12-02', counted: false });
  });

  it('a hop east cannot open two days in one sitting, and keeps the streak consecutive', () => {
    // Dec 1 earned in UTC (window ends Dec 2 00:00Z); the zone moves to UTC+14.
    const prev = w('2026-12-01', 'UTC', '2026-12-02T00:00:00Z');
    const first = matchdayFor(at('2026-12-02T10:01:00Z'), 'Pacific/Kiritimati', prev);
    expect(first).toEqual({ day: '2026-12-02', counted: false, endsAt: at('2026-12-03T10:00:00Z') });
    // One minute later: inside that window (Codex plan review #3).
    expect(matchdayFor(at('2026-12-02T10:02:00Z'), 'Pacific/Kiritimati', { localDay: first.day, timeZone: 'Pacific/Kiritimati', endsAt: first.endsAt }).counted).toBe(true);
    // Before the old window ends, nothing new opens whatever the zone says.
    expect(matchdayFor(at('2026-12-01T23:00:00Z'), 'Pacific/Kiritimati', prev).counted).toBe(true);
  });

  it('a streak stays consecutive after the zone moves east (no gap on the next real day)', () => {
    // Default UTC: 05:00 Tokyo Dec 6 = Dec 5 UTC. Then Tokyo: 01:00 Dec 7, 01:00 Dec 8 are the next two real days.
    const d1 = matchdayFor(at('2026-12-05T20:00:00Z'), 'UTC', null);
    const d2 = matchdayFor(at('2026-12-06T16:00:00Z'), 'Asia/Tokyo', { localDay: d1.day, timeZone: 'UTC', endsAt: d1.endsAt });
    const d3 = matchdayFor(at('2026-12-07T16:00:00Z'), 'Asia/Tokyo', { localDay: d2.day, timeZone: 'Asia/Tokyo', endsAt: d2.endsAt });
    expect([d1.day, d2.day, d3.day]).toEqual(['2026-12-05', '2026-12-06', '2026-12-07']);
    // A real missed day still breaks it.
    const d5 = matchdayFor(at('2026-12-09T16:00:00Z'), 'Asia/Tokyo', { localDay: d3.day, timeZone: 'Asia/Tokyo', endsAt: d3.endsAt });
    expect(d5.day).toBe('2026-12-09'); // label 12-08 missed (real Dec 9 Tokyo)
  });

  it('a hop west waits for the new zone midnight', () => {
    const prev = w('2026-12-01', 'Asia/Tbilisi', '2026-12-01T20:00:00Z');
    // 00:30 Dec 2 in Tbilisi is still Dec 1 in Buenos Aires.
    expect(matchdayFor(at('2026-12-01T20:30:00Z'), 'America/Argentina/Buenos_Aires', prev)).toMatchObject({ day: '2026-12-01', counted: true });
    expect(matchdayFor(at('2026-12-02T03:30:00Z'), 'America/Argentina/Buenos_Aires', prev)).toMatchObject({ day: '2026-12-02', counted: false });
  });
});

describe('calendar', () => {
  it('pays 100·100·100·100·125·150·550 and no helpline (the step-7 helpline became coins), then cycles', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => calendarStep(n).coins)).toEqual([100, 100, 100, 100, 125, 150, 550]);
    expect(calendarStep(7).helplines).toBe(0);
    expect(calendarStep(6).helplines).toBe(0);
    expect(calendarStep(8)).toEqual({ step: 1, coins: 100, helplines: 0 });
    expect(calendarStep(14).step).toBe(7);
  });
});

describe('streak', () => {
  it('finds the run containing a day and the current streak', () => {
    const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05'];
    expect(runContaining(days, '2026-12-02')).toEqual({ start: '2026-12-01', end: '2026-12-03', length: 3 });
    expect(currentStreak(days, '2026-12-05')).toEqual({ length: 1, countedToday: true });
    expect(currentStreak(days, '2026-12-06')).toEqual({ length: 1, countedToday: false });
    expect(currentStreak(days, '2026-12-07')).toEqual({ length: 0, countedToday: false });
  });

  it('milestones at 3, 7, 14 and every 30 days beyond those already paid in the run', () => {
    const due = streakRewardsFor({ start: '2026-12-01', length: 30 }, 0);
    expect(due.milestones.map((m) => m.days)).toEqual([3, 7, 14]);
    expect(due.every).toEqual([{ reachedOn: '2026-12-30', days: 30 }]);
    // Days 3–32 already paid one; a late day 2 joins them into 32 days: nothing more (Codex plan review #5).
    expect(streakRewardsFor({ start: '2026-11-01', length: 32 }, 1).every).toEqual([]);
    expect(streakRewardsFor({ start: '2026-11-01', length: 61 }, 1).every).toEqual([{ reachedOn: '2026-12-30', days: 60 }]);
  });
});

describe('first finish and next goal', () => {
  it('pays 75 (+25 good) for a game and 100 (+50 perfect) for a daily', () => {
    expect(firstFinishCoins('game', false)).toEqual({ base: 75, bonus: 0 });
    expect(firstFinishCoins('game', true)).toEqual({ base: 75, bonus: 25 });
    expect(firstFinishCoins('ranked', true)).toEqual({ base: 75, bonus: 25 });
    expect(firstFinishCoins('daily', true)).toEqual({ base: 100, bonus: 50 });
  });

  it('one next goal in the approved order', () => {
    const none = new Set<number>();
    expect(nextGoal({ placementLeft: 2, matchdays: 1, countedToday: true, streak: 1, paidMilestones: none })).toEqual({ kind: 'placement', left: 2 });
    expect(nextGoal({ placementLeft: null, matchdays: 0, countedToday: false, streak: 0, paidMilestones: none }).kind).toBe('matchday_today');
    expect(nextGoal({ placementLeft: null, matchdays: 2, countedToday: true, streak: 2, paidMilestones: none })).toEqual({ kind: 'streak', days: 3, coins: 100, helplines: 0, inDays: 1 });
    expect(nextGoal({ placementLeft: null, matchdays: 2, countedToday: true, streak: 2, paidMilestones: new Set([3]) })).toEqual({ kind: 'calendar', number: 3, step: 3, coins: 100, helplines: 0 });
    expect(nextGoal({ placementLeft: null, matchdays: 29, countedToday: true, streak: 29, paidMilestones: new Set([3, 7, 14]) }).kind).toBe('streak');
  });
});
