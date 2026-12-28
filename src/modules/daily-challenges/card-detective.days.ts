import { createDailyCalendar } from '../daily/daily.calendar.js';

/** The first day players had Card Detective. */
const START = '2026-09-06';
/** Card Detective's days as HQ keeps them. The game itself goes by its own table, one set per UTC day. */
export const cardDetectiveCalendar = { ...createDailyCalendar({ contentStart: START, rankedStart: START, publishedDays: 'open' }), START };
/** Pure: the day players are on. It turns at 00:00 UTC, three hours before the other daily games. */
export const cardDetectiveToday = (now: Date): string => now.toISOString().slice(0, 10);
