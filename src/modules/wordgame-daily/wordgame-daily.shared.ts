import type { Request } from 'express';
import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { guestSessionRequired } from '../daily/daily.errors.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import { LoadFirst } from '../daily/daily.service.js';
import { activeGreekVersion, greekIndex, greekView, heldGreekIndex } from '../footballers/footballers.greek.js';
import { activeArabicVersion, arabicIndex, arabicView, heldArabicIndex } from '../footballers/footballers.arabic.js';
import { judgingUniverse, type ChainAlphabet } from '../footballers/footballers.overlay.js';
import { activeRussianVersion, heldRussianIndex, russianIndex, russianView } from '../footballers/footballers.russian.js';
import { footballersRepo } from '../footballers/footballers.repo.js';
import { footballersService } from '../footballers/footballers.service.js';
import { MATCHER_VERSION, type ScopableIndex, type Universe } from '../footballers/footballers.universe.js';

/** What the two word-game dailies share: request shapes, who is playing, and the footballers a day is played on. */

/** A real calendar date: a malformed one is a 422, never a database error. */
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').refine((day) => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}, 'Expected a valid date');

export const ANSWER_MAX_LENGTH = 60;
// Content versions are content hashes: positive integers up to 2^32.
/** The interface language decides how a word game is played in Russian; anything else plays as before. */
const localeSchema = z.enum(['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']).optional();
export const startSchema = z.object({ day: daySchema, contentVersion: z.number().int().min(1).max(2 ** 32).optional(), locale: localeSchema });
export type StartRequest = z.infer<typeof startSchema>;
/** Every move names the run and the version the client last saw; the server row decides. */
export const moveSchema = z.object({ runId: z.string().uuid(), version: z.number().int().min(0).max(2 ** 31 - 1) });
export type MoveRequest = z.infer<typeof moveSchema>;
export const answerSchema = moveSchema.extend({ answer: z.string().max(ANSWER_MAX_LENGTH).regex(/[\p{L}\p{N}]/u, 'An answer needs a letter or a digit') });
export type AnswerRequest = z.infer<typeof answerSchema>;
const reportText = z.string().max(ANSWER_MAX_LENGTH).regex(/[\p{L}\p{N}]/u, 'A report needs a letter or a digit');
/** A refused answer of the player's own run of `day` (and, where the day has pairs, of which pair). */
export const pairReportSchema = z.object({ day: daySchema, pair: z.number().int().min(0).max(63), text: reportText });
export type PairReportRequest = z.infer<typeof pairReportSchema>;
export const nameReportSchema = z.object({ day: daySchema, text: reportText });
export type NameReportRequest = z.infer<typeof nameReportSchema>;
export const dayQuerySchema = z.object({ day: daySchema.optional(), locale: localeSchema });
export type DayQuery = z.infer<typeof dayQuerySchema>;
export const reviewQuerySchema = z.object({ day: daySchema, locale: localeSchema });
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;

/** Set by the routes' identity middleware: a member session, else a guest session. */
export function playerOf(req: Request): DailyPlayer {
  if (req.user) return { kind: 'member', userId: req.user.id };
  if (req.guest) return { kind: 'guest', guestId: req.guest.id };
  throw guestSessionRequired();
}

/** Network slack on every deadline: an answer sent in time is not refused for its trip. */
export const ANSWER_GRACE_MS = 1_500;
export const LEADERBOARD_TOP = 20;
export const LEADERBOARD_CACHE_MS = 15_000;
/** How often a replica checks the days table for a newer seed (a cheap fingerprint query). */
export const CONTENT_REFRESH_MS = 30_000;

/**
 * The served days, without their footballers: a release is the largest thing a server holds, so it is loaded when a day of it is played
 * (frozenUniverse) and never to list the days; only what today and tomorrow are played on is loaded at once. A day whose
 * release is not here, or was built for another matcher, is left out rather than judged against the wrong names.
 */
export function withReleases<Day extends { day: string; release: string }>(
  days: () => Promise<ReadonlyMap<string, Day>>, now: () => Date = () => new Date(),
): { days(): Promise<ReadonlyMap<string, Day>>; /** Resolves when today's footballers are here. */ warm(): Promise<ReadonlyMap<string, Day>> } {
  let known: { from: ReadonlyMap<string, Day>; index: ReadonlyMap<string, Day> } | null = null;
  const loadNear = async (index: ReadonlyMap<string, Day>) => {
    const today = releaseDay(now());
    const near = new Set([today, addDays(today, 1)].flatMap((id) => index.get(id)?.release ?? []));
    // One after another: each can be a whole release.
    for (const release of near) {
      await footballersService.universe(release).catch((error: unknown) => logger.warn({ err: error, release }, 'The footballers of a day could not be loaded ahead'));
    }
  };
  const served = async () => {
    const index = await days();
    if (known?.from === index) return known.index;
    const here = await footballersRepo.playable([...new Set([...index.values()].map((day) => day.release))], MATCHER_VERSION);
    const out = new Map([...index].filter(([, day]) => here.has(day.release)));
    // Only a complete list is kept: a release that was not here is looked for again on the next read.
    if (out.size === index.size) {
      known = { from: index, index: out };
      void loadNear(out);
    }
    return out;
  };
  return {
    days: served,
    async warm() {
      const index = await served();
      await loadNear(index);
      return index;
    },
  };
}

/** The name overlays a run starting now freezes, loaded before its transaction; a version that cannot be loaded now is not frozen. */
export async function overlaysForStart(locale?: string): Promise<{ russianVersion: string | null; greekVersion: string | null; arabicVersion?: string | null }> {
  const [russianVersion, greekVersion] = await Promise.all([
    activeRussianVersion().catch(() => null).then((v) => v && russianIndex(v).then(() => v, () => null)),
    activeGreekVersion().catch(() => null).then((v) => v && greekIndex(v).then(() => v, () => null)),
  ]);
  const arabicVersion = locale === 'ar'
    ? await activeArabicVersion().catch(() => null).then(v => v && arabicIndex(v).then(() => v, () => null))
    : null;
  return { russianVersion, greekVersion, ...(arabicVersion ? { arabicVersion } : {}) };
}

/**
 * A run's release (the footballers, or its id) read with the overlays it froze (`ov` Russian, `oe` Greek), on the letters
 * it plays with. Under a run's transaction only what this process holds (whatever is missing is loaded first, outside it,
 * by `LoadFirst`); a report or review (no transaction) may load. A run that froze nothing is the release itself.
 */
export async function frozenUniverse(of: Universe | string, s: { ov?: string; oe?: string; oa?: string }, alphabet: ChainAlphabet, outsideTx: boolean): Promise<Universe> {
  const missing: Array<() => Promise<unknown>> = [];
  const universe = typeof of !== 'string' ? of : outsideTx ? await footballersService.universe(of) : footballersService.held(of);
  if (!universe) missing.push(() => footballersService.universe(of as string));
  const pick = async (version: string | undefined, held: (v: string) => ScopableIndex | undefined, load: (v: string) => Promise<ScopableIndex>) => {
    if (!version) return null;
    const index = held(version) ?? (outsideTx ? await load(version) : undefined);
    if (!index) missing.push(() => load(version));
    return index ?? null;
  };
  const ru = await pick(s.ov, heldRussianIndex, russianIndex);
  const el = await pick(s.oe, heldGreekIndex, greekIndex);
  const ar = await pick(s.oa, heldArabicIndex, arabicIndex);
  if (!universe || missing.length > 0) throw new LoadFirst(() => Promise.all(missing.map((load) => load())));
  if (!s.ov && !s.oe && !s.oa) return universe;
  return judgingUniverse(universe, ru && russianView(universe, ru), alphabet, el && greekView(universe, el), ar && arabicView(universe, ar));
}
