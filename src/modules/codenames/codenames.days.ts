import { config } from '../../core/config.js';
import { addDays, createDailyCalendar, dayEndsAt, releaseDay, RELEASE_TIME_ZONE } from '../daily/daily.calendar.js';

/** Football Codenames daily calendar: the daily-game calendar (Buenos Aires days). Mirrors the web calendar exactly. */
export { addDays, dayEndsAt, releaseDay, RELEASE_TIME_ZONE };

/** Board #1: the launch day (2026-10-20; the production seed is dated from it). */
export const CONTENT_START = '2026-10-20';
/** The first ranked day: the launch day itself. */
export const RANKED_START = '2026-10-20';
/**
 * The first day of the word boards, which take the picture boards' place: the picture calendar ends the day before, so a
 * tab still on the picture screen finds no new board and nobody can hold two different runs of one day.
 */
export const WORDS_START = config.CODENAMES_WORDS_START;
const DAY_MS = 86_400_000;
export const PUBLISHED_DAYS = Math.round((Date.parse(`${WORDS_START}T00:00:00Z`) - Date.parse(`${CONTENT_START}T00:00:00Z`)) / DAY_MS);

export const codenamesCalendar = createDailyCalendar({ contentStart: CONTENT_START, rankedStart: RANKED_START, publishedDays: PUBLISHED_DAYS });
export const { LAST_DAY, dayNumber, isPlayableDay, rankedDay, isClosedDay, boardDay } = codenamesCalendar;

/** The word boards' calendar: board #1 is their first day; HQ keeps the days ahead of today (harness.days.drawn). */
export const codenamesWordsCalendar = createDailyCalendar({ contentStart: WORDS_START, rankedStart: WORDS_START, publishedDays: 'open' });
