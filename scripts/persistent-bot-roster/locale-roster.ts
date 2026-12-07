/**
 * Deterministic roster of localized bots: per-country quotas, names from that country's pool shaped like its real
 * players, a real city and its time zone, a favourite club drawn from what that country's players pick, and an
 * activity window placed where that country's players are actually online (local time).
 *
 * Same determinism contract as roster.ts: one master seed, one sub-stream per (bot, field); the only cross-bot
 * dependency is name uniqueness, resolved in fixed index order against the frozen exclusion set.
 */

import { createHash } from 'node:crypto';

import { isNicknameAllowed } from '../../src/modules/moderation/text-moderation.js';
import { exclusionMembership, nfcLower } from './exclusion.js';
import { buildLocaleCandidate, drawTemplate, isFamousName } from './locale-name-generator.js';
import type { LocalePatterns } from './locale-patterns.js';
import { LOCALES, QUOTAS } from './locales/index.js';
import type { LocaleCity, LocalePool } from './locales/types.js';
import type { RosterPatterns, ScheduleArchetype } from './patterns.js';
import { sampleAffinities, sampleAvatar, sampleSkillBand, type AvatarCustomization } from './roster.js';
import { chance, fieldRng, personalitySeed, quantileSample, weightedPick, type Rng } from './prng.js';

export type Cohort = 'new' | 'regular' | 'veteran';

export interface LocaleBot {
  index: number;
  nickname: string;
  country: string;
  language: string;
  cohort: Cohort;
  /** Account creation time (ISO), inside the cohort's window; every backdated fixture comes after it. */
  joinedAt: string;
  homeCity: string;
  homeLat: number;
  homeLng: number;
  tz: string;
  favoriteClub: string | null;
  avatarCustomization: AvatarCustomization | null;
  personalitySeed: bigint;
  baseSkill: number;
  skillBand: number;
  consistency: number;
  speedOffset: number;
  categoryAffinities: Record<string, number>;
  /** Hours are local to `tz`; endHour > 24 wraps past midnight, as in the existing roster. */
  schedule: { archetype: string; startHour: number; endHour: number; sessionLength: [number, number]; tz: string };
  dailyCap: number;
  renamePropensity: number;
  willRename: boolean;
  nameAttempts: number;
}

export interface LocaleRosterOptions {
  seed: number;
  base: RosterPatterns;
  locale: LocalePatterns;
  quotas?: Record<string, number>;
  /** The day the batch goes live (YYYY-MM-DD); new players joined in the weeks before it. */
  anchorDay?: string;
  /** Membership in the full measured set; defaults to the committed hits, which reproduce the same roster. */
  isTaken?: (name: string) => boolean;
}

export const DEFAULT_ANCHOR_DAY = '2026-12-06';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Join window per cohort: [from, to) as UTC dates; 'new' is relative to the anchor day. */
function joinWindow(cohort: Cohort, anchorDay: string): [number, number] {
  const anchor = Date.parse(`${anchorDay}T00:00:00Z`);
  if (cohort === 'new') return [anchor - 21 * DAY_MS, anchor - 2 * DAY_MS];
  if (cohort === 'regular') return [Date.parse('2026-09-01T00:00:00Z'), Date.parse('2026-11-20T00:00:00Z')];
  return [Date.parse('2026-07-01T00:00:00Z'), Date.parse('2026-09-01T00:00:00Z')];
}

/**
 * A join instant inside the cohort window (UTC instants, [from, to)), between 09:00 and 23:00 on the bot's own clock
 * that day. A local evening on the window's last day can fall past its UTC end (Atlanta, 31 August 22:53 is
 * 1 September in UTC), so such a draw is redrawn.
 */
function joinedAt(rng: Rng, cohort: Cohort, anchorDay: string, tz: string): string {
  const [from, to] = joinWindow(cohort, anchorDay);
  for (;;) {
    const day = from + Math.floor(rng() * Math.max(1, Math.floor((to - from) / DAY_MS))) * DAY_MS;
    const wall = day + (9 * 60 + Math.floor(rng() * 14 * 60)) * 60 * 1000;
    // Second pass picks up a DST change between the wall time and the first guess.
    const guess = wall - utcOffsetMs(tz, wall);
    const at = wall - utcOffsetMs(tz, guess);
    if (at >= from && at < to) return new Date(at).toISOString();
  }
}

/** Offset of a zone from UTC at a given instant, in ms (Kolkata's +5:30 included). */
function utcOffsetMs(tz: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return local - Math.floor(at / 60_000) * 60_000;
}

const MAX_NAME_ATTEMPTS = 60;
const CLUB_SET_RATE = 0.97;
/** New (joined in the last weeks) / regular (autumn) / veteran (summer) players; see BOT-LOCALIZATION-PLAN §4. */
const COHORTS: [Cohort, number][] = [['new', 30], ['regular', 50], ['veteran', 20]];
/** Languages of Georgians living abroad show up in some countries' measurements; a local bot never uses them. */
const FOREIGN_LANGUAGES = new Set(['ka']);
const MIN_LANGUAGE_SHARE = 0.05;
/** An hour holding under 1% of a country's daily match starts is a sleeping hour; no window starts or ends there. */
const DEAD_HOUR_SHARE = 0.01;
/** synthetic_profiles_daily_cap_rail allows 0..12; the measured quantiles reach 21 for the busiest archetype. */
const MAX_DAILY_CAP = 12;

/** Countries in a fixed order so bot indexes (and so every sub-stream) never depend on object key order. */
export function quotaOrder(quotas: Record<string, number>): [string, number][] {
  return Object.entries(quotas).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
}

/** Redraws that keep the bot's template before a taken name may switch to another template. */
const SAME_TEMPLATE_ATTEMPTS = 30;

function nickname(
  seed: number, index: number, pool: LocalePool, locale: LocalePatterns, country: string,
  isTaken: (name: string) => boolean, emitted: Set<string>,
): { nickname: string; attempts: number } {
  const rng = fieldRng(seed, index, 'name');
  const shape = locale.countries[country]!.name;
  const names = locale.nameTemplates;
  let template = drawTemplate(fieldRng(seed, index, 'nameTemplate'), names, country, pool);
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
    if (attempt >= SAME_TEMPLATE_ATTEMPTS) template = drawTemplate(rng, names, country, pool);
    const candidate = buildLocaleCandidate({
      rng, pool, country, shape, names, digitTokens: locale.trailingDigitTokens, template,
    }, attempt);
    const key = nfcLower(candidate);
    if (!key || key.length < 3 || emitted.has(key) || isTaken(candidate)) continue;
    if (isFamousName(candidate) || !isNicknameAllowed(candidate)) continue;
    emitted.add(key);
    return { nickname: candidate, attempts: attempt + 1 };
  }
  throw new Error(`No free ${country} nickname for bot #${index} after ${MAX_NAME_ATTEMPTS} attempts; widen the pool.`);
}

function city(rng: Rng, pool: LocalePool): LocaleCity {
  return weightedPick(rng, pool.cities, pool.cities.map((c) => c.weight));
}

/**
 * Place an archetype's window where this country's players are online: the start hour is drawn in proportion to the
 * share of local match seats the window would cover.
 */
function localSchedule(rng: Rng, archetype: ScheduleArchetype, hourShare: number[]): { startHour: number; endHour: number } {
  const length = Math.max(1, Math.round(((archetype.endHour - archetype.startHour) % 24 + 24) % 24) || 24);
  // A window never starts in a sleeping hour, so trimming below cannot leave one standing alone.
  const mass = hourShare.map((share, start) => {
    if (share < DEAD_HOUR_SHARE && hourShare.some((s) => s >= DEAD_HOUR_SHARE)) return 0;
    let m = 0;
    for (let h = 0; h < length; h++) m += hourShare[(start + h) % 24] ?? 0;
    return m + 1e-6;
  });
  const startHour = weightedPick(rng, hourShare.map((_, h) => h), mass);
  let trimmed = length;
  // Long archetype windows otherwise run into hours the country's players are asleep (04:00 local).
  while (trimmed > 1 && (hourShare[(startHour + trimmed - 1) % 24] ?? 0) < DEAD_HOUR_SHARE) trimmed -= 1;
  return { startHour, endHour: startHour + trimmed };
}

function language(rng: Rng, langs: { value: string; weight: number }[]): string {
  const total = langs.reduce((n, l) => n + l.weight, 0);
  // A handful of players with a far-off language (one Turkish-language Ecuadorian) is noise, not a pattern.
  const local = langs.filter((l) => !FOREIGN_LANGUAGES.has(l.value) && l.weight >= total * MIN_LANGUAGE_SHARE);
  return weightedPick(rng, local.map((l) => l.value), local.map((l) => l.weight));
}

export function generateLocaleRoster(options: LocaleRosterOptions): LocaleBot[] {
  const { seed, base, locale } = options;
  const quotas = options.quotas ?? QUOTAS;
  const anchorDay = options.anchorDay ?? DEFAULT_ANCHOR_DAY;
  const categories = base.categorySlugs ?? [];
  const isTaken = options.isTaken ?? exclusionMembership(locale.exclusion).has;
  const emitted = new Set<string>();
  const bots: LocaleBot[] = [];
  let index = 0;

  for (const [country, count] of quotaOrder(quotas)) {
    const pool = LOCALES[country];
    const measured = locale.countries[country];
    if (!pool || !measured) throw new Error(`No locale pool or measurement for ${country}`);
    for (let n = 0; n < count; n++, index++) {
      const { nickname: name, attempts } = nickname(seed, index, pool, locale, country, isTaken, emitted);
      const home = city(fieldRng(seed, index, 'geo'), pool);
      const clubRng = fieldRng(seed, index, 'club');
      const archetype = weightedPick(
        fieldRng(seed, index, 'schedule'),
        base.activity.scheduleArchetypes,
        base.activity.scheduleArchetypes.map((a) => a.weight),
      );
      const window = localSchedule(fieldRng(seed, index, 'localStart'), archetype, measured.localHourShare);
      const { band, baseSkill } = sampleSkillBand(fieldRng(seed, index, 'skill'), base);
      const cohort = weightedPick(fieldRng(seed, index, 'cohort'), COHORTS.map(([c]) => c), COHORTS.map(([, w]) => w));
      bots.push({
        index,
        nickname: name,
        country,
        language: language(fieldRng(seed, index, 'language'), measured.languages),
        cohort,
        joinedAt: joinedAt(fieldRng(seed, index, 'joinedAt'), cohort, anchorDay, home.tz),
        homeCity: home.name,
        homeLat: home.lat,
        homeLng: home.lng,
        tz: home.tz,
        favoriteClub: chance(clubRng, CLUB_SET_RATE)
          ? weightedPick(clubRng, measured.clubs.map((c) => c.value), measured.clubs.map((c) => c.weight))
          : null,
        avatarCustomization: sampleAvatar(fieldRng(seed, index, 'avatar'), base),
        personalitySeed: personalitySeed(seed, index),
        baseSkill: +baseSkill.toFixed(3),
        skillBand: band,
        consistency: +(0.35 + fieldRng(seed, index, 'consistency')() * 0.5).toFixed(3),
        speedOffset: +((fieldRng(seed, index, 'speedOffset')() - 0.5) * 0.6).toFixed(3),
        categoryAffinities: sampleAffinities(fieldRng(seed, index, 'affinity'), categories),
        schedule: {
          archetype: archetype.key,
          ...window,
          sessionLength: archetype.sessionLength,
          tz: home.tz,
        },
        dailyCap: Math.min(MAX_DAILY_CAP, quantileSample(fieldRng(seed, index, 'dailyCap'), archetype.dailyCapQuantiles)),
        renamePropensity: +(base.rename.lifetimeRate * (0.5 + fieldRng(seed, index, 'renamePropensity')())).toFixed(3),
        willRename: chance(fieldRng(seed, index, 'willRename'), base.rename.lifetimeRate),
        nameAttempts: attempts,
      });
    }
  }
  return bots;
}

export function localeRosterDigest(bots: LocaleBot[]): string {
  const canonical = bots.map((b) => JSON.stringify({ ...b, personalitySeed: b.personalitySeed.toString() }));
  return createHash('sha256').update(canonical.join('\n')).digest('hex');
}
