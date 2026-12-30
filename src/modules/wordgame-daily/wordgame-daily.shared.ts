import type { Request } from 'express';
import { z } from 'zod';
import { guestSessionRequired } from '../daily/daily.errors.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import { LoadFirst } from '../daily/daily.service.js';
import { activeGreekVersion, greekIndex, greekView, heldGreekIndex } from '../footballers/footballers.greek.js';
import { activeArabicVersion, arabicIndex, arabicView, heldArabicIndex } from '../footballers/footballers.arabic.js';
import { judgingUniverse, type ChainAlphabet } from '../footballers/footballers.overlay.js';
import { timesLoadedAgain } from '../footballers/footballers.same-man.js';
import { activeRussianVersion, heldRussianIndex, russianIndex, russianView } from '../footballers/footballers.russian.js';
import { footballersService } from '../footballers/footballers.service.js';
import type { ScopableIndex, Universe } from '../footballers/footballers.universe.js';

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
 * The served days with the footballers of their release attached. A day names its release, and the rules are
 * synchronous, so the release is loaded (once per process) before the days are handed out; a day whose release cannot
 * be loaded is left out rather than judged against the wrong names.
 */
export function withUniverses<Day extends { release: string }>(days: () => Promise<ReadonlyMap<string, Day>>): () => Promise<ReadonlyMap<string, Day & { universe: Universe }>> {
  let hydrated: { from: ReadonlyMap<string, Day>; loadedAgain: number; index: ReadonlyMap<string, Day & { universe: Universe }> } | null = null;
  return async () => {
    const index = await days();
    const loadedAgain = timesLoadedAgain();
    if (hydrated?.from === index && hydrated.loadedAgain === loadedAgain) return hydrated.index;
    const universes = new Map<string, Universe | null>();
    for (const release of new Set([...index.values()].map((day) => day.release))) {
      universes.set(release, await footballersService.universe(release).catch(() => null));
    }
    const out = new Map<string, Day & { universe: Universe }>();
    for (const [id, day] of index) {
      const universe = universes.get(day.release);
      if (universe) out.set(id, { ...day, universe });
    }
    // Only a complete hydration is kept: a release that failed to load is tried again on the next read.
    if (out.size === index.size) hydrated = { from: index, loadedAgain, index: out };
    return out;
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
 * A run's release read with the overlays it froze (`ov` Russian, `oe` Greek), on the letters it plays with. Under a
 * run's transaction only what this process holds (whatever is missing is loaded first, outside it, by `LoadFirst`); a
 * report or review (no transaction) may load. A run that froze nothing is the release itself.
 */
export async function frozenUniverse(universe: Universe, s: { ov?: string; oe?: string; oa?: string }, alphabet: ChainAlphabet, outsideTx: boolean): Promise<Universe> {
  if (!s.ov && !s.oe && !s.oa) return universe;
  const missing: Array<() => Promise<unknown>> = [];
  const pick = async (version: string | undefined, held: (v: string) => ScopableIndex | undefined, load: (v: string) => Promise<ScopableIndex>) => {
    if (!version) return null;
    const index = held(version) ?? (outsideTx ? await load(version) : undefined);
    if (!index) missing.push(() => load(version));
    return index ?? null;
  };
  const ru = await pick(s.ov, heldRussianIndex, russianIndex);
  const el = await pick(s.oe, heldGreekIndex, greekIndex);
  const ar = await pick(s.oa, heldArabicIndex, arabicIndex);
  if (missing.length > 0) throw new LoadFirst(() => Promise.all(missing.map((load) => load())));
  return judgingUniverse(universe, ru && russianView(universe, ru), alphabet, el && greekView(universe, el), ar && arabicView(universe, ar));
}
