/**
 * The localized roster from invented measurements (the real ones are private): the same seed gives the same roster,
 * and every bot is a valid, local-looking player (quota, unique name, real zone, cap the DB accepts, a window that
 * never opens or closes in that country's sleeping hours, a join date inside its cohort).
 */
import { describe, expect, it } from 'vitest';

import { isNicknameAllowed } from '../../src/modules/moderation/text-moderation.js';
import { exclusionMembership, nfcLower } from '../../scripts/persistent-bot-roster/exclusion.js';
import { isFamousName } from '../../scripts/persistent-bot-roster/locale-name-generator.js';
import { generateLocaleRoster, localeRosterDigest } from '../../scripts/persistent-bot-roster/locale-roster.js';
import { LOCALES, QUOTAS } from '../../scripts/persistent-bot-roster/locales/index.js';
import { dictionaryFor, explainNickname } from '../../scripts/persistent-bot-roster/name-templates.js';
import { makeLocalePatterns, makePatterns } from './fixtures.js';

const base = makePatterns();
const locale = makeLocalePatterns();
const SEED = 4242;
const ANCHOR_DAY = '2026-12-06';
const FEW = { BR: 20, PT: 15 };
const bots = generateLocaleRoster({ seed: SEED, base, locale, anchorDay: ANCHOR_DAY });

const localHour = (tz: string, at: string) =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date(at)));

describe('localized roster', () => {
  it('regenerates the same roster from the same seed, and another one from another seed', () => {
    const digest = (seed: number) => localeRosterDigest(generateLocaleRoster({ seed, base, locale, quotas: FEW, anchorDay: ANCHOR_DAY }));
    expect(digest(SEED)).toBe(digest(SEED));
    expect(digest(SEED + 1)).not.toBe(digest(SEED));
  });

  it('draws another name when one is taken', () => {
    const first = generateLocaleRoster({ seed: SEED, base, locale, quotas: FEW, anchorDay: ANCHOR_DAY });
    const without = makeLocalePatterns(first.map((b) => b.nickname));
    const { has } = exclusionMembership(without.exclusion);
    const redrawn = generateLocaleRoster({ seed: SEED, base, locale: without, quotas: FEW, anchorDay: ANCHOR_DAY });
    expect(redrawn).toHaveLength(first.length);
    expect(redrawn.filter((b) => has(b.nickname))).toEqual([]);
  });

  it('fills every country quota', () => {
    for (const [country, quota] of Object.entries(QUOTAS)) {
      expect(bots.filter((b) => b.country === country), country).toHaveLength(quota);
    }
  });

  it('uses unique, allowed, non-famous names', () => {
    const keys = new Set(bots.map((b) => nfcLower(b.nickname)));
    expect(keys.size).toBe(bots.length);
    for (const b of bots) {
      expect(isNicknameAllowed(b.nickname), b.nickname).toBe(true);
      expect(isFamousName(b.nickname), b.nickname).toBe(false);
      expect(b.nickname.length).toBeGreaterThanOrEqual(3);
      expect(b.nickname.length).toBeLessThanOrEqual(20);
    }
  });

  it('gives every bot a real zone, a cap the DB accepts and a never-Georgian language', () => {
    for (const b of bots) {
      expect(() => new Intl.DateTimeFormat('en-US', { timeZone: b.tz })).not.toThrow();
      expect(b.schedule.tz).toBe(b.tz);
      expect(b.dailyCap).toBeGreaterThanOrEqual(0);
      expect(b.dailyCap).toBeLessThanOrEqual(12);
      expect(b.language).not.toBe('ka');
    }
  });

  it('never opens or closes a window in a sleeping hour of the bot country', () => {
    for (const b of bots) {
      const share = locale.countries[b.country]!.localHourShare;
      const { startHour, endHour } = b.schedule;
      expect(endHour).toBeGreaterThan(startHour);
      expect(share[startHour % 24]!, `${b.nickname} start`).toBeGreaterThanOrEqual(0.01);
      expect(share[(endHour - 1) % 24]!, `${b.nickname} end`).toBeGreaterThanOrEqual(0.01);
    }
  });

  it('joins inside its cohort window, on a waking local hour', () => {
    const anchor = Date.parse(`${ANCHOR_DAY}T00:00:00Z`);
    const window: Record<string, [number, number]> = {
      new: [anchor - 21 * 86_400_000, anchor - 2 * 86_400_000],
      regular: [Date.parse('2026-09-01T00:00:00Z'), Date.parse('2026-11-20T00:00:00Z')],
      veteran: [Date.parse('2026-07-01T00:00:00Z'), Date.parse('2026-09-01T00:00:00Z')],
    };
    for (const b of bots) {
      const t = Date.parse(b.joinedAt);
      const [from, to] = window[b.cohort]!;
      expect(t, `${b.nickname} ${b.cohort} ${b.joinedAt}`).toBeGreaterThanOrEqual(from);
      expect(t, `${b.nickname} ${b.cohort} ${b.joinedAt}`).toBeLessThan(to);
      const h = localHour(b.tz, b.joinedAt);
      expect(h, `${b.nickname} joined ${b.joinedAt} ${b.tz}`).toBeGreaterThanOrEqual(9);
      expect(h, `${b.nickname} joined ${b.joinedAt} ${b.tz}`).toBeLessThan(23);
    }
  });

  it('builds every name from the country\'s real names, the way its players build theirs', () => {
    const unexplained = bots.filter((b) => {
      const dict = dictionaryFor(LOCALES[b.country]!);
      const roots = [...new Set([...dict.first, ...dict.surname, ...dict.short])].sort();
      return explainNickname(b.nickname, dict, roots) === null;
    });
    expect(unexplained.map((b) => `${b.country}:${b.nickname}`)).toEqual([]);
  });
});
