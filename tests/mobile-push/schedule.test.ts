import { expect, it } from 'vitest';
import { dayEndsAt } from '../../src/modules/daily/daily.calendar.js';
import { PUSH_LOCALES, dailyCopy, friendAcceptedCopy, friendPassedCopy, friendRequestCopy, gameInviteCopy, showCopy, streakCopy, streakMilestoneCopy } from '../../src/modules/notifications/mobile-push.copy.js';
import { PUSH_GAME_NAMES } from '../../src/modules/notifications/mobile-push.games.js';
import { RANKED_GAMES } from '../../src/modules/rank/rank.games.js';
import { localHour, showSoon, streakReminderAt, streakWindow } from '../../src/modules/notifications/mobile-push.schedule.js';

// Buenos Aires midnight: 03:00 UTC.
const dayEnd = dayEndsAt('2026-12-25');

it.each([
  ['America/Argentina/Buenos_Aires', '2026-12-25T22:00:00.000Z', 19],
  ['America/Los_Angeles', '2026-12-25T22:00:00.000Z', 14],
  ['Europe/Madrid', '2026-12-25T19:00:00.000Z', 20],
  ['Asia/Tbilisi', '2026-12-25T16:00:00.000Z', 20],
  ['Asia/Kolkata', '2026-12-25T14:30:00.000Z', 20],
  ['Asia/Jakarta', '2026-12-25T13:00:00.000Z', 20],
  ['Pacific/Auckland', '2026-12-25T22:00:00.000Z', 11],
])('reminds %s about the streak by day or at eight in the evening, inside the same games day', (zone, at, hour) => {
  const reminder = streakReminderAt(dayEnd, zone)!;
  expect(reminder.toISOString()).toBe(at);
  expect(localHour(reminder, zone)).toBe(hour);
  expect(reminder < dayEnd).toBe(true);
  expect(reminder > dayEndsAt('2026-12-24')).toBe(true);
});
it('never picks a night hour or a time outside the day, whatever the zone and the season', () => {
  for (const day of ['2026-01-15', '2026-03-29', '2026-07-01', '2026-10-25', '2026-12-25']) {
    for (const zone of Intl.supportedValuesOf('timeZone')) {
      const end = dayEndsAt(day), at = streakReminderAt(end, zone)!;
      const hour = localHour(at, zone)!;
      expect(hour >= 9 && hour < 21, `${zone} ${day} ${hour}`).toBe(true);
      const left = (end.getTime() - at.getTime()) / 3_600_000;
      expect(left >= 5 && left < 22, `${zone} ${day} ${left}`).toBe(true);
    }
  }
});
it('is ahead, open for two hours, then over', () => {
  const at = (iso: string) => streakWindow(new Date(iso), dayEnd, 'Asia/Tbilisi');
  expect(at('2026-12-25T15:59:00Z')).toBe('ahead');
  expect(at('2026-12-25T16:00:00Z')).toBe('open');
  expect(at('2026-12-25T17:59:00Z')).toBe('open');
  expect(at('2026-12-25T18:00:00Z')).toBe('over');
  expect(streakWindow(new Date(), dayEnd, 'Not/A_Zone')).toBe('over');
});
it('has every text in all twelve languages, short enough for a lock screen', () => {
  const name = 'Player_With_24_Characters';
  for (const copy of [dailyCopy, streakCopy(2), streakCopy(128), friendRequestCopy(name), friendAcceptedCopy(name), gameInviteCopy(name),
    showCopy, streakMilestoneCopy(3), streakMilestoneCopy(365), ...Object.values(PUSH_GAME_NAMES).map((game) => friendPassedCopy(name, game))]) {
    for (const locale of PUSH_LOCALES) {
      expect(copy.title[locale].length, `${locale} title`).toBeGreaterThan(3);
      expect(copy.title[locale].length, `${locale} title: ${copy.title[locale]}`).toBeLessThanOrEqual(56);
      expect(copy.body[locale].length, `${locale} body`).toBeGreaterThan(10);
      expect(copy.body[locale].length, `${locale} body: ${copy.body[locale]}`).toBeLessThanOrEqual(110);
    }
  }
});
it('counts days the way Russian and Arabic do', () => {
  expect([2, 5, 21, 22].map(n => streakCopy(n).title.ru)).toEqual(['Твоя серия: 2 дня', 'Твоя серия: 5 дней', 'Твоя серия: 21 день', 'Твоя серия: 22 дня']);
  expect([2, 5, 11, 100].map(n => streakCopy(n).title.ar)).toEqual(['حافظ على سلسلتك من يومين', 'حافظ على سلسلتك من 5 أيام', 'حافظ على سلسلتك من 11 يومًا', 'حافظ على سلسلتك من 100 يوم']);
});
it('knows the name of every ranked game', () => {
  expect(Object.keys(PUSH_GAME_NAMES).sort()).toEqual(Object.keys(RANKED_GAMES).sort());
});
it('is soon for the quarter of an hour before the show, not once it is on air', () => {
  const onAir = new Date('2026-12-28T18:00:00Z');
  expect(['17:44:59', '17:45:00', '17:59:59', '18:00:00'].map(time => showSoon(new Date(`2026-12-28T${time}Z`), onAir))).toEqual([false, true, true, false]);
});
