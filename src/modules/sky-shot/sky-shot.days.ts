import { createDailyCalendar } from '../daily/daily.calendar.js';

/** Sky Shot's release calendar: the daily-game calendar (Buenos Aires days). Mirrors the web calendar exactly. */
/** The first playable day. */
export const CONTENT_START = '2026-12-13';
/** The first ranked day (the public launch); earlier days are unranked practice for everyone. */
export const RANKED_START = '2026-12-21';
/** Open-ended: a day exists once its row is seeded (HQ builds days from the question library). */
export const PUBLISHED_DAYS = 'open';

export const skyShotCalendar = createDailyCalendar({ contentStart: CONTENT_START, rankedStart: RANKED_START, publishedDays: PUBLISHED_DAYS });
