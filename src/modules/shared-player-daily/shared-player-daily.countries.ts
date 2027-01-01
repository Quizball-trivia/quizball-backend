import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { countryFront, createCountryDaily, WORLD, type WithCountry } from '../daily/daily.countries.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { cupDecided } from '../daily/daily.countries.settings.js';
import { PACK_PAIRS, sharedPlayerItemSchema, sharedPlayerPackSchema } from '../room/games/shared-player/shared-player.engine.js';
import { CONTENT_REFRESH_MS, withUniverses } from '../wordgame-daily/wordgame-daily.shared.js';
import { wordgameReportsService } from '../wordgame-reports/wordgame-reports.service.js';
import { sharedPlayerCalendar } from './shared-player-daily.days.js';
import {
  createSharedPlayerDailyService, createSharedPlayerRepo, SHARED_PLAYER_GAME, SHARED_PLAYER_RUNS, sharedPlayerDailyContent, worldSharedPlayerService,
  type IndexedDay, type LeaderboardResponse, type ReviewResponse, type RunResponse, type SharedPlayerService,
} from './shared-player-daily.service.js';

// Played for Both with some pairs of a country: a country's day is the world's day of the same date with a few of its easy pairs
// changed for pairs of that country. Only those few are stored, with the version of the world's day they were chosen beside; the
// others are the world's own, read from where the world's day stands. When the world's day is changed, nobody starts the country's
// any more until HQ has put it beside the new one (harness.days.pairs.countries.ts), which it does only before the day opens. Who has
// begun it keeps all ten pairs: the database writes the old world's day beside the country's in that very change (`beside`).
//
// The others are the open pairs of everybody: what holds for the world's day (its answers stay on the server until it has closed, and
// without an account only closed days are played) holds for a country's by the same clock and the same code.

export const homePairsSchema = z.object({
  release: z.string().min(3).max(40),
  /** The content version of the world's day these stand in. */
  world: z.number().int().min(1).max(2 ** 32),
  /** `at`: the place of the day, from 0. */
  pairs: z.array(z.object({ at: z.number().int().min(0).max(PACK_PAIRS - 1), pair: sharedPlayerItemSchema }).strict()).min(1).max(5),
  /** The world's day they stand in, once that one was changed. Written by the database alone (migration 20270102100500). */
  beside: sharedPlayerPackSchema.optional(),
}).strict().refine((c) => new Set(c.pairs.map((p) => p.at)).size === c.pairs.length && c.pairs.every((p) => p.pair.release === c.release), 'one place a pair, one release');
export type HomePairs = z.infer<typeof homePairsSchema>;
interface StoredHome { day: string; number: number; contentVersion: number; content: HomePairs }
/** `home`: the places with a pair of the country. */
type CountryDay = IndexedDay & { home: number[]; /** The world's day is another one since: none of these pairs is found there any more. */ alone: boolean };

/**
 * Pure: the country's day beside the world's day it was made beside, never beside another one. It can be started while that is the
 * world's day; begun, it is played to its end. Null: the world's day is another one here, and the old one is not known here yet.
 */
export function composePairs({ day, number, contentVersion, content }: StoredHome, world: IndexedDay | undefined): { day: CountryDay; open: boolean } | null {
  const open = world?.contentVersion === content.world && !content.beside;
  const theirs = open ? world : content.beside;
  // The names of one release judge the whole day.
  if (!theirs || theirs.release !== content.release) return null;
  const at = new Map(content.pairs.map((p) => [p.at, p.pair]));
  return { day: { day, number, release: theirs.release, contentVersion, pairs: theirs.pairs.map((pair, i) => at.get(i) ?? pair), home: [...at.keys()].sort((a, b) => a - b), alone: !open }, open };
}

export const sharedPlayerCountries = createCountryDaily<StoredHome, IndexedDay, CountryDay, SharedPlayerService>({
  game: SHARED_PLAYER_GAME,
  runs: SHARED_PLAYER_RUNS,
  label: 'Played for Both of countries',
  index: ({ day, number, contentVersion, content }) => { const parsed = homePairsSchema.safeParse(content); return parsed.success ? { day, number, contentVersion, content: parsed.data } : null; },
  worldDays: () => sharedPlayerDailyContent.get(),
  worldStale: () => sharedPlayerDailyContent.invalidate(),
  compose: composePairs,
  world: worldSharedPlayerService,
  mayBegin: () => cupDecided(SHARED_PLAYER_GAME),
  service: (market, content) => createSharedPlayerDailyService({
    repo: createSharedPlayerRepo(market), content: withUniverses(content.get), contentStale: content.stale, now: () => new Date(), reports: wordgameReportsService,
  }),
  refreshMs: CONTENT_REFRESH_MS,
});
const days = sharedPlayerCountries;
const front = countryFront<RunResponse, LeaderboardResponse, SharedPlayerService>(days, {
  world: worldSharedPlayerService, today: () => releaseDay(new Date()), boardDay: () => sharedPlayerCalendar.boardDay(new Date()),
  start: (service, day, player, contentVersion, locale) => service.start(day, player, contentVersion, locale),
});
const { named } = front;

/** Played for Both as players have it: everybody's own run, on the day it was started on. */
export const sharedPlayerDailyService = {
  start: front.start,
  next: (player: DailyPlayer, runId: string, version: number): Promise<WithCountry<RunResponse>> =>
    days.byRun(runId, async (service, market) => named(await service.next(player, runId, version), market)),
  answer: (player: DailyPlayer, runId: string, version: number, text: string): ReturnType<SharedPlayerService['answer']> =>
    days.byRun(runId, async (service, market) => named(await service.answer(player, runId, version, text), market)),
  report: async (player: DailyPlayer, day: string, pair: number, text: string): Promise<void> => (await front.reportTo(player, day))?.report(player, day, pair, text),
  refused: async (player: DailyPlayer, day: string, pair: number, text: string) => (await front.ofPlayer(player, day)).refused(player, day, pair, text),
  current: front.current,
  boards: front.boards,
  review: async (day: string, locale?: string, country?: string): Promise<ReviewResponse> => (await front.ofNamed(country, day)).review(day, locale),
  leaderboard: front.leaderboard,
  /** How many pairs of their country somebody from there gets who starts now. */
  async ownPairs(userId: string | null, home: string | null, now = new Date()): Promise<number> {
    const yesterday = new Date(Date.parse(`${releaseDay(now)}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const own = await front.own(userId, home, yesterday);
    return own ? (await days.day(own.market, own.day))?.home.length ?? 0 : 0;
  },
};

/** The clubs of a pair that stands only in the day of the player's own country ('a|b'), and null for one of the world's. `clubs` null: the country's day cannot be read as they had it, so nobody knows which it was. `own`: it is one of the country's pairs, not one of a world's day that was changed since. */
export async function homePairOf(player: DailyPlayer, day: string, place: number, /** Of the run. */ version: string): Promise<{ market: string; clubs: string | null; own: boolean } | null> {
  const market = await days.begun(player, day);
  if (!market) return null;
  let theirs = await days.day(market, day);
  // This server can hold the day as it was before it was made anew: another pair may have stood there.
  if (theirs && String(theirs.contentVersion) !== version) { days.refresh(); theirs = await days.day(market, day); }
  if (!theirs || String(theirs.contentVersion) !== version) return { market, clubs: null, own: false };
  const own = theirs.home.includes(place);
  const pair = own || theirs.alone ? theirs.pairs[place] : undefined;
  return pair ? { market, clubs: [pair.a.key, pair.b.key].sort().join('|'), own } : null;
}

const SETTLE_EVERY_MS = 30_000;
let settleTimer: NodeJS.Timeout | null = null;

const settleWorld = () => days.of(WORLD).settleOverdue();
async function settleCountries(): Promise<void> { for (const market of await days.swept()) await days.of(market).settleOverdue(); }
/** One pass: the world's runs, and those of every country that has one with an open clock, also one that was switched off since. */
export async function sweepSharedPlayerDaily(): Promise<void> {
  await Promise.all([settleWorld(), settleCountries()]);
}

/** Every replica sweeps (row locks make it safe to overlap): a run left with an expired clock is settled even if the player never returns. */
export function startSharedPlayerDailySweep(): void {
  if (settleTimer) return;
  // Each goes on by itself: the world's runs never wait for what is asked about the countries.
  const loops = [settleWorld, settleCountries].map((settle) => ({ settle, busy: false }));
  settleTimer = setInterval(() => {
    for (const loop of loops) {
      if (loop.busy) continue;
      loop.busy = true;
      void loop.settle().catch((error: unknown) => logger.warn({ err: error }, 'Played for both settle sweep failed')).finally(() => { loop.busy = false; });
    }
  }, SETTLE_EVERY_MS);
  settleTimer.unref?.();
}
