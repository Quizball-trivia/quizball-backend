import { describe, expect, it } from 'vitest';
import { finalReminder30mContent, qualifiedContent } from '../../src/modules/weekend-league/wl-notifications.js';

const TEN_MIN = 10 * 60_000;
// Sunday 2026-10-11 22:00 Georgia time (UTC+4).
const FINAL_22_GE = Date.parse('2026-10-11T18:00:00Z');

describe('Weekend League final-day copy', () => {
  it('names the Georgia weekday of the final, not a fixed Sunday', () => {
    // 2026-10-11T20:05Z is Monday 00:05 Georgia time; check-in opens Sunday 23:55.
    const overMidnight = qualifiedContent(Date.parse('2026-10-11T20:05:00Z'), TEN_MIN);
    expect(overMidnight.titleEn).toBe('You made the final! Check in again Sunday 23:55 – Monday 00:05 Georgia time');
    expect(overMidnight.bodyEn).toContain('starts Monday at 00:05 Georgia time');
    expect(overMidnight.titleKa).toBe('ფინალში გახვედი! ჩექინი კვირას 23:55 – ორშაბათს 00:05');

    // A midweek rehearsal final (Wednesday 2026-10-07 19:00 Georgia time).
    const rehearsal = qualifiedContent(Date.parse('2026-10-07T15:00:00Z'), TEN_MIN);
    expect(rehearsal.bodyEn).toContain('starts Wednesday at 19:00');
    expect(rehearsal.bodyKa).toContain('ფინალი ოთხშაბათს 19:00-ზეა');
    expect(JSON.stringify(rehearsal)).not.toMatch(/Sunday|კვირას/);
  });

  it('the 30-minute reminder gives the absolute start and check-in opening, without "today"', () => {
    const copy = finalReminder30mContent(FINAL_22_GE, TEN_MIN);

    expect(copy.titleEn).toBe('The final starts at 22:00 Georgia time!');
    expect(copy.bodyEn).toContain('Check-in opens at 21:50 Georgia time');
    expect(copy.titleKa).toBe('ფინალი 22:00-ზე იწყება!');
    expect(copy.bodyKa).toContain('21:50-ზე');
    expect(JSON.stringify(copy)).not.toMatch(/today|დღეს/);
  });
});
