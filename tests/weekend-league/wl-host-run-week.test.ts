import { describe, expect, it } from 'vitest';
import { wlHostRunUpcoming, wlHostRunWeek } from '../../src/modules/weekend-league/wl-week.js';

const ms = (iso: string) => Date.parse(iso);

describe('wlHostRunWeek (weekly Orshabatoba)', () => {
  it('maps a Monday evening in Georgia to that Monday', () => {
    const w = wlHostRunWeek(ms('2026-11-23T21:00:00+04:00'));
    expect(w.eventDate).toBe('2026-11-23');
    expect(w.entryOpensAtMs).toBe(ms('2026-11-23T00:00:00+04:00'));
    expect(w.entryClosesAtMs).toBe(ms('2026-11-30T00:00:00+04:00'));
  });

  it('opens exactly at Monday 00:00 Georgian time', () => {
    expect(wlHostRunWeek(ms('2026-11-22T23:59:59+04:00')).eventDate).toBe('2026-11-16');
    expect(wlHostRunWeek(ms('2026-11-23T00:00:00+04:00')).eventDate).toBe('2026-11-23');
  });
});

describe('wlHostRunUpcoming / wlHostRunShowAt', () => {
  it('moves to next Monday, open from now, once this week finished', () => {
    const now = ms('2026-11-23T23:30:00+04:00');
    const w = wlHostRunUpcoming(now, new Set(['2026-11-23']));
    expect(w.eventDate).toBe('2026-11-30');
    expect(w.entryOpensAtMs).toBe(now);
    expect(w.entryClosesAtMs).toBe(ms('2026-12-07T00:00:00+04:00'));
  });

  it('skips any number of finished Mondays in a row (no fixed cap)', () => {
    const now = ms('2026-11-25T12:00:00+04:00');
    const finished = new Set(Array.from({ length: 60 }, (_, i) =>
      new Date(Date.parse('2026-11-23T00:00:00Z') + i * 7 * 86_400_000).toISOString().slice(0, 10)));
    const w = wlHostRunUpcoming(now, finished);
    expect(finished.has(w.eventDate)).toBe(false);
    expect(w.eventDate).toBe(new Date(Date.parse('2026-11-23T00:00:00Z') + 60 * 7 * 86_400_000).toISOString().slice(0, 10));
  });
});
