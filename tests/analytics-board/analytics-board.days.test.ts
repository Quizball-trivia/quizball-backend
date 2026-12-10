import { describe, expect, it } from 'vitest';
import { addDays, georgiaToday, monthStart, weekStart } from '../../src/modules/analytics-board/analytics-board.days.js';

describe('analytics-board Georgia days', () => {
  it('rolls over at Tbilisi midnight, not UTC midnight', () => {
    expect(georgiaToday(new Date('2026-11-24T19:59:59Z'))).toBe('2026-11-24');
    expect(georgiaToday(new Date('2026-11-24T20:00:00Z'))).toBe('2026-11-25');
  });

  it('does calendar arithmetic across month and year ends', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDays('2026-11-24', -29)).toBe('2026-10-26');
  });

  it('finds the month start and the Monday of the week', () => {
    expect(monthStart('2026-11-24')).toBe('2026-11-01');
    expect(weekStart('2026-11-24')).toBe('2026-11-23'); // Tuesday -> Monday
    expect(weekStart('2026-11-23')).toBe('2026-11-23');
    expect(weekStart('2026-11-29')).toBe('2026-11-23'); // Sunday belongs to the week that began Monday
  });
});
