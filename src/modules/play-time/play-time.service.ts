import { logger } from '../../core/logger.js';
import { PLACEMENT_GAMES, TIER_NAMES, tierOf, type TierName } from '../rank/rank.formula.js';
import { playTimeRepo } from './play-time.repo.js';
import { FROZEN_AFTER_DAYS, PLAY_TIME_RULES_VERSION, canonicalPlayGame, recentFrom, rollup, utcDay } from './play-time.rules.js';

/**
 * A member's play time per game (changelog 4b27). The rollup is rebuilt from the game tables when it is older than
 * FRESH_MS or was built under older rules, on the read that needs it: the first read is the member's whole back-fill;
 * later ones rebuild only the last FROZEN_AFTER_DAYS days, so a game table's purge of old rows never takes hours away.
 * At most MAX_REBUILDS run at once per server; past that a read answers from what is stored (or "pending" before the
 * first build). Answers are kept for a minute per member.
 */

const FRESH_MS = 10 * 60_000;
const MAX_REBUILDS = 4;
const ANSWER_MS = 60_000;
const ANSWER_MAX = 500;

export interface GamePlayStats {
  game: string;
  /** Counted time (ms), lifetime and in the last two weeks. */
  ms: number;
  recentMs: number;
  plays: number;
  wins: number;
  /** Plays with a result (win, loss or draw): the win rate's base. */
  decided: number;
  /** UTC day of the last play (never the time: a profile doesn't tell when someone was online). */
  lastPlayedAt: string;
  /** Highest tier ever held in this game (a season with placement done), if it has ranks. */
  bestTier: TierName | null;
}

export interface PlayStats {
  rulesVersion: number;
  /** When the numbers were last rebuilt; null with `pending` (the first count is still running). */
  computedAt: string | null;
  pending: boolean;
  /** First day with a counted play (UTC), null with none. */
  since: string | null;
  totals: { ms: number; recentMs: number; plays: number };
  mostPlayed: string | null;
  games: GamePlayStats[];
}

const answers = new Map<string, { at: number; stats: PlayStats }>();
const inFlight = new Map<string, Promise<void>>();

export const resetPlayStatsCacheForTests = (): void => {
  answers.clear();
  inFlight.clear();
  failedAt.clear();
};

/** Rebuilds the member's rollup now (full when `full` or never built under these rules). Returns whether it wrote. */
export async function rebuildPlayTime(rawUserId: string, opts: { full?: boolean } = {}): Promise<boolean> {
  const userId = rawUserId.toLowerCase();
  const state = await playTimeRepo.state(userId);
  const full = opts.full || !state || state.rules_version !== PLAY_TIME_RULES_VERSION;
  const readAt = await playTimeRepo.clock();
  // From 30 days back, or from the day before the last build when that is older (days between were never read).
  const since = full ? null : Math.min(readAt.getTime() - FROZEN_AFTER_DAYS * 86_400_000, new Date(state.computed_at).getTime() - 86_400_000);
  const fromDay = since === null ? null : utcDay(since);
  const rows = rollup(await playTimeRepo.finishedPlays(userId, fromDay === null ? null : new Date(`${fromDay}T00:00:00Z`)));
  return playTimeRepo.replace(userId, rows, PLAY_TIME_RULES_VERSION, fromDay, readAt);
}

const FAILED_BACKOFF_MS = 10 * 60_000;
const failedAt = new Map<string, number>();

function startRebuild(userId: string): Promise<void> {
  let running = inFlight.get(userId);
  if (running) return running;
  running = rebuildPlayTime(userId)
    .then(() => { failedAt.delete(userId); })
    .catch((error: unknown) => {
      if (failedAt.size >= ANSWER_MAX) failedAt.delete(failedAt.keys().next().value!);
      failedAt.set(userId, Date.now());
      logger.warn({ err: error, userId }, 'Play time not rebuilt');
    })
    .finally(() => inFlight.delete(userId));
  inFlight.set(userId, running);
  return running;
}

/**
 * Brings the rollup up to date when stale. A member built under the current rules gets the stored answer at once and
 * the rebuild runs behind it; only the first build is waited for. A failed rebuild isn't retried for 10 minutes.
 * Returns the state the answer is built on (null: never built).
 */
async function refreshIfStale(userId: string): Promise<{ computed_at: Date } | null> {
  const state = await playTimeRepo.state(userId);
  // Built by a newer server (rolling deploy): its numbers stand; this one never rebuilds over them.
  if (state && state.rules_version > PLAY_TIME_RULES_VERSION) return state;
  const current = state && state.rules_version === PLAY_TIME_RULES_VERSION ? state : null;
  if (current && Date.now() - new Date(current.computed_at).getTime() < FRESH_MS) return current;
  const failed = failedAt.get(userId);
  if (failed !== undefined && Date.now() - failed < FAILED_BACKOFF_MS) return current;
  if (!inFlight.has(userId) && inFlight.size >= MAX_REBUILDS) return current;
  const running = startRebuild(userId);
  if (current) return current;
  await running;
  const after = await playTimeRepo.state(userId);
  return after && after.rules_version >= PLAY_TIME_RULES_VERSION ? after : null;
}

const tierIndex = (tier: string | null): number => (tier ? (TIER_NAMES as readonly string[]).indexOf(tier) : -1);

export async function playStatsFor(rawUserId: string, now = Date.now()): Promise<PlayStats> {
  const userId = rawUserId.toLowerCase();
  const cached = answers.get(userId);
  if (cached && now - cached.at < ANSWER_MS) return cached.stats;
  const state = await refreshIfStale(userId);
  const [rows, peaks] = await Promise.all([playTimeRepo.totals(userId, recentFrom(now)), playTimeRepo.peaks(userId, PLACEMENT_GAMES)]);
  const best = new Map<string, TierName>();
  const raise = (game: string | null, tier: TierName | null) => {
    if (!game || !tier) return;
    const held = best.get(game) ?? null;
    if (tierIndex(tier) > tierIndex(held)) best.set(game, tier);
  };
  for (const r of peaks.ratings) raise(canonicalPlayGame(r.game_key), tierOf(r.game_key, r.peak));
  for (const tier of peaks.legacyTiers) if ((TIER_NAMES as readonly string[]).includes(tier)) raise('quiz_match', tier as TierName);

  const games: GamePlayStats[] = rows
    .map((r) => ({
      game: r.game_key,
      ms: Math.round(Number(r.ms)),
      recentMs: Math.round(Number(r.ms_recent)),
      plays: r.plays,
      wins: r.wins,
      decided: r.decided,
      lastPlayedAt: r.last_day,
      bestTier: best.get(r.game_key) ?? null,
    }))
    .sort((a, b) => b.ms - a.ms || b.plays - a.plays || a.game.localeCompare(b.game));
  const stats: PlayStats = {
    rulesVersion: PLAY_TIME_RULES_VERSION,
    computedAt: state ? new Date(state.computed_at).toISOString() : null,
    pending: !state,
    since: rows.reduce<string | null>((min, r) => (min === null || r.first_day < min ? r.first_day : min), null),
    totals: {
      ms: games.reduce((s, g) => s + g.ms, 0),
      recentMs: games.reduce((s, g) => s + g.recentMs, 0),
      plays: games.reduce((s, g) => s + g.plays, 0),
    },
    mostPlayed: games.find((g) => g.ms > 0)?.game ?? null,
    games,
  };
  if (!state) return stats;
  if (answers.size >= ANSWER_MAX) answers.delete(answers.keys().next().value!);
  answers.set(userId, { at: now, stats });
  return stats;
}
