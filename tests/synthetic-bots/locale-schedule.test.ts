import { describe, expect, it } from 'vitest';

import { isWithinScheduleWindow, scheduleTimeZone } from '../../src/modules/synthetic-bots/activity-window.js';

describe('localized bot schedules', () => {
  it('reads a bot zone from schedule.tz and falls back to Tbilisi', () => {
    expect(scheduleTimeZone({ tz: 'America/Sao_Paulo' })).toBe('America/Sao_Paulo');
    expect(scheduleTimeZone({ startHour: 18, endHour: 23 })).toBe('Asia/Tbilisi');
    expect(scheduleTimeZone({ tz: 'Mars/Olympus_Mons' })).toBe('Asia/Tbilisi');
    expect(scheduleTimeZone({ tz: '' })).toBe('Asia/Tbilisi');
    expect(scheduleTimeZone(null)).toBe('Asia/Tbilisi');
  });

  it('places the window in the bot zone, not Tbilisi', () => {
    const at = new Date('2026-12-06T22:30:00Z'); // 19:30 in São Paulo, 02:30 in Tbilisi
    expect(isWithinScheduleWindow({ startHour: 19, endHour: 23, tz: 'America/Sao_Paulo' }, at)).toBe(true);
    expect(isWithinScheduleWindow({ startHour: 19, endHour: 23 }, at)).toBe(false);
    expect(isWithinScheduleWindow({ startHour: 1, endHour: 4 }, at)).toBe(true);
  });

  it('wraps a past-midnight window in the bot zone', () => {
    const at = new Date('2026-12-06T23:30:00Z'); // 00:30 in Madrid
    expect(isWithinScheduleWindow({ startHour: 20, endHour: 25, tz: 'Europe/Madrid' }, at)).toBe(true);
    expect(isWithinScheduleWindow({ startHour: 20, endHour: 24, tz: 'Europe/Madrid' }, at)).toBe(false);
  });
});
