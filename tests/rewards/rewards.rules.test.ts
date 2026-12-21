import { describe, expect, it } from 'vitest';
import {
  STREAK_DAY_COINS, calendarStep, currentStreak, firstFinishCoins, localDay, matchdayFor, nextGoal, nextMidnight, nextStreakTier, runContaining, streakDayCoins,
} from '../../src/modules/rewards/rewards.rules.js';
import { repairCoins } from '../../src/modules/rewards/streak.rules.js';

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
  it('keeps its seven steps but no longer pays (the Sky Shot streak does)', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => calendarStep(n).coins)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(calendarStep(8)).toEqual({ step: 1, coins: 0 });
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

  it('the day\'s Sky Shot pays by the streak length it reaches: 300 · 400 · 500 · 650 · 800 · 1,000', () => {
    expect(STREAK_DAY_COINS.map((tier) => [tier.from, tier.coins])).toEqual([[1, 300], [3, 400], [7, 500], [14, 650], [30, 800], [60, 1_000]]);
    expect([1, 2, 3, 6, 7, 13, 14, 29, 30, 59, 60, 365].map(streakDayCoins)).toEqual([300, 300, 400, 400, 500, 500, 650, 650, 800, 800, 1_000, 1_000]);
    // Never less than the first tier, whatever it is asked.
    expect(streakDayCoins(0)).toBe(300);
    // A full first month from nothing.
    let month = 0;
    for (let day = 1; day <= 30; day += 1) month += streakDayCoins(day);
    expect(month).toBe(16_900);
  });

  it('the next streak length that pays more, and none at the top', () => {
    expect(nextStreakTier(0)).toEqual({ days: 1, coins: 300 });
    expect(nextStreakTier(1)).toEqual({ days: 3, coins: 400 });
    expect(nextStreakTier(7)).toEqual({ days: 14, coins: 650 });
    expect(nextStreakTier(59)).toEqual({ days: 60, coins: 1_000 });
    expect(nextStreakTier(60)).toBeNull();
  });

  it('a repair costs more for a longer lost streak: 1,000 · 2,500 · 4,000', () => {
    expect([3, 13, 14, 29, 30, 200].map(repairCoins)).toEqual([1_000, 1_000, 2_500, 2_500, 4_000, 4_000]);
  });
});

describe('first finish and next goal', () => {
  it('pays a token 25 for a game or a daily; nothing for a ranked result, the streak game or a main ranked mode', () => {
    expect(firstFinishCoins('game', 'pistas')).toEqual({ base: 25, bonus: 0 });
    expect(firstFinishCoins('daily', 'conexiones')).toEqual({ base: 25, bonus: 0 });
    expect(firstFinishCoins('ranked', 'ranked:zone_match')).toEqual({ base: 0, bonus: 0 });
    expect(firstFinishCoins('daily', 'sky_shot')).toEqual({ base: 0, bonus: 0 });
    expect(firstFinishCoins('game', 'auction')).toEqual({ base: 0, bonus: 0 });
    expect(firstFinishCoins('game', 'tic_tac_toe')).toEqual({ base: 0, bonus: 0 });
  });

  it('one next goal: placement, then today\'s Sky Shot, then the next streak length that pays more', () => {
    expect(nextGoal({ placementLeft: 2, streak: 1, streakCountedToday: true })).toEqual({ kind: 'placement', left: 2 });
    expect(nextGoal({ placementLeft: null, streak: 0, streakCountedToday: false })).toEqual({ kind: 'streak_today', days: 1, coins: 300 });
    expect(nextGoal({ placementLeft: null, streak: 6, streakCountedToday: false })).toEqual({ kind: 'streak_today', days: 7, coins: 500 });
    expect(nextGoal({ placementLeft: null, streak: 2, streakCountedToday: true })).toEqual({ kind: 'streak_next', days: 3, coins: 400, inDays: 1 });
    expect(nextGoal({ placementLeft: null, streak: 20, streakCountedToday: true })).toEqual({ kind: 'streak_next', days: 30, coins: 800, inDays: 10 });
    expect(nextGoal({ placementLeft: null, streak: 75, streakCountedToday: true })).toEqual({ kind: 'streak_keep', days: 76, coins: 1_000 });
  });
});
