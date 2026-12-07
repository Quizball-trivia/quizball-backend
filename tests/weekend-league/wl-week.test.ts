import { describe, it, expect } from 'vitest';
import { isInQpWindow, weekKeyFor } from '../../src/modules/weekend-league/wl-week.js';

// GE = UTC+4 fixed. Helper builds a UTC Date from a Georgia wall-clock time.
function geDate(iso: string): Date {
  return new Date(new Date(`${iso}Z`).getTime() - 4 * 60 * 60 * 1000);
}

describe('weekKeyFor', () => {
  it('maps Monday 00:00 GE (inclusive lower bound) to that week Saturday', () => {
    expect(weekKeyFor(geDate('2026-07-27T00:00:00'))).toBe('2026-08-01');
  });

  it('maps Saturday 00:00:00 GE (exclusive upper bound) to the next event', () => {
    expect(weekKeyFor(geDate('2026-08-01T00:00:00'))).toBe('2026-08-08');
  });

  it('every match accrues: pre-cutoff credits this event, post-cutoff the next', () => {
    const inside = geDate('2026-07-28T09:00:00'); // Tuesday
    const outside = geDate('2026-08-01T09:00:00'); // Saturday
    expect(isInQpWindow(inside)).toBe(true);
    expect(weekKeyFor(inside)).toBe('2026-08-01');
    expect(isInQpWindow(outside)).toBe(false);
    // Running balance: weekend grinding is never wasted — it credits the
    // NEXT event's week instead of evaporating.
    expect(weekKeyFor(outside)).toBe('2026-08-08');
  });
});

describe('wlUpcomingEventSchedule', () => {
  it('Sunday belongs to the ongoing event until the final starts', async () => {
    const { wlUpcomingEventSchedule } = await import('../../src/modules/weekend-league/wl-week.js');
    // Sunday 2026-08-02 21:59:59 GE — final not started: still week 2026-08-01.
    const beforeFinal = geDate('2026-08-02T21:59:59').getTime();
    expect(wlUpcomingEventSchedule(beforeFinal).weekKey).toBe('2026-08-01');
    // Exactly Sunday 22:00 GE — the final has started; creation/selection
    // rolls to next Saturday (the ongoing event is protected by
    // earliest-final DB selection, not by this function).
    const atFinal = geDate('2026-08-02T22:00:00').getTime();
    expect(wlUpcomingEventSchedule(atFinal).weekKey).toBe('2026-08-08');
    // Monday maps to its own week.
    const monday = geDate('2026-07-27T00:00:00').getTime();
    expect(wlUpcomingEventSchedule(monday).weekKey).toBe('2026-08-01');
    // Entry opens Monday 00:00 GE for the computed week.
    expect(wlUpcomingEventSchedule(monday).entryOpensAtMs).toBe(monday);
  });

  it('kicks off at 22:00 Georgia time on both days, with entry closing Friday midnight', async () => {
    const { wlUpcomingEventSchedule } = await import('../../src/modules/weekend-league/wl-week.js');
    const schedule = wlUpcomingEventSchedule(geDate('2026-10-07T12:00:00').getTime());

    expect(schedule.weekKey).toBe('2026-10-10');
    expect(new Date(schedule.entryClosesAtMs).toISOString()).toBe('2026-10-09T20:00:00.000Z');
    expect(new Date(schedule.qualifierStartsAtMs).toISOString()).toBe('2026-10-10T18:00:00.000Z');
    expect(new Date(schedule.finalStartsAtMs).toISOString()).toBe('2026-10-11T18:00:00.000Z');
  });
});
