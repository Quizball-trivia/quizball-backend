import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { createDailyCalendar } from '../daily/daily.calendar.js';
import { createDailyContentStore } from '../daily/daily.content.js';
import { createDailyRunsRepo, type DailyBoardEntryBase, type DailyPlayer, type DailyRunRowBase } from '../daily/daily.repo.js';
import { createDailyService } from '../daily/daily.service.js';
import { newGames, type ListedGame } from '../games/new-games.js';
import { ANSWER_GRACE_MS, CONTENT_REFRESH_MS, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP } from '../wordgame-daily/wordgame-daily.shared.js';
import { codeOf, type AnyNewGame, type Clocked, type Part } from './new-games.code.js';

// The games of new-games.ts on the kit all daily games share: one run a day, moves under a lock, guests on past days, the board.

interface DayRow { day: string; number: number; contentVersion: number; content: unknown }
export interface Day { day: string; number: number; contentVersion: number; parts: Part[] }
type Run = DailyRunRowBase<Clocked> & { secs: number | null };
type Entry = DailyBoardEntryBase & { score: number; secs: number };
type Shown = { day: string; done: boolean; ranked: boolean };

export const calendarOf = (game: ListedGame) => createDailyCalendar({ contentStart: game.starts, rankedStart: game.ranked, publishedDays: 'open' });

export function createNewGame(game: ListedGame, code: AnyNewGame) {
  const stored = z.object({ parts: z.array(code.part).length(game.puzzles) });
  const repo = createDailyRunsRepo<Clocked, Run, Entry, DayRow>({ runs: game.runs, days: game.days, payload: 'content', stat: 'secs' }, { statTiebreak: true, statOrder: 'asc', openClockIndex: true });
  const content = createDailyContentStore<DayRow, Day>(
    { fingerprint: () => repo.daysFingerprint(), load: () => repo.loadDays() },
    (row) => { const read = stored.safeParse(row.content); return read.success ? { day: row.day, number: row.number, contentVersion: row.contentVersion, parts: read.data.parts as Part[] } : null; },
    { refreshMs: CONTENT_REFRESH_MS, now: () => Date.now(), log: logger, label: game.name },
  );
  /** When the clock decided something, that is when it happened, also if it is written down later. */
  const ranOutAt = (before: Clocked, after: Clocked) => (before !== after && before.open && before.dl ? before.dl + ANSWER_GRACE_MS : null);
  const core = createDailyService<Clocked, Run, Entry, Day, Shown>(
    { repo, content: () => content.get(), contentStale: () => content.invalidate(), now: () => new Date() },
    {
      newState: () => code.start(),
      project: (s, now) => (code.timeout && s.open && s.dl && now > s.dl + ANSWER_GRACE_MS ? code.timeout(s) : s),
      settledAt: ranOutAt,
      rebase: () => code.start(),
      completion: (s) => { const end = code.over(s); return end && { score: end.score, stat: end.secs }; },
      publicState: (s, run, day, now, extra) => ({
        open: !!s.open, deadline: s.open && s.dl ? new Date(s.dl).toISOString() : null, score: 0,
        ...code.view(s, day?.parts ?? null, now), ...code.over(s), fresh: code.seen(s) === 0, seen: code.seen(s), day: run.day, done: code.over(s) !== null, ranked: extra.ranked, serverNow: new Date(now).toISOString(), ...(extra.rank !== undefined && { rank: extra.rank }),
      }),
    },
    {
      rewards: { game: game.id, good: (s) => (code.over(s)?.score ?? 0) >= game.best, played: (s) => code.answered(s) > 0 },
      calendar: calendarOf(game), rankedFrom: game.ranked, leaderboardTop: LEADERBOARD_TOP, leaderboardCacheMs: LEADERBOARD_CACHE_MS, clock: 'database',
    },
  );
  /** One move. `late`: the clock ran out before it arrived; that is written down instead. */
  const play = (move: string, player: DailyPlayer, runId: string, version: number, body: Record<string, unknown>) =>
    core.mutate<{ result: 'ok' | 'late' }>(player, runId, version, (s, day, now, stored) => (s !== stored
      ? { state: s, extra: { result: 'late' }, settledAt: ranOutAt(stored, s) }
      : { state: code.moves[move]!.play(s, day.parts, body, now), extra: { result: 'ok' } }));
  /** Runs whose clock ran out with nobody coming back. */
  const settleOverdue = async (): Promise<void> => {
    if (!code.timeout) return;
    for (const id of await repo.overdueRuns(await repo.clock(), ANSWER_GRACE_MS, SETTLE_BATCH)) await core.settleExpired(id).catch((err: unknown) => logger.warn({ err, runId: id, game: game.key }, 'A run could not be settled'));
  };
  return { game, code, core, content, play, settleOverdue };
}

export const NEW_GAME_SERVICES = newGames.map((game) => createNewGame(game, codeOf(game.key)!));

const SETTLE_BATCH = 100;
const SETTLE_EVERY_MS = 30_000;
let sweep: NodeJS.Timeout | null = null;
let settling = false;
async function settleAll(): Promise<void> {
  if (settling) return;
  settling = true;
  for (const { game, settleOverdue } of NEW_GAME_SERVICES) await settleOverdue().catch((err: unknown) => logger.warn({ err, game: game.key }, 'The clocks of this game could not be settled'));
  settling = false;
}

/** Called once at boot; never blocks it. Without content every day answers 404. */
export function startNewGamesReadinessCheck(services = NEW_GAME_SERVICES): void {
  if (services.some((s) => s.game.clocked)) (sweep ??= setInterval(() => void settleAll(), SETTLE_EVERY_MS)).unref();
  for (const { game, content } of services) {
    void content.get().then(
      (days) => (days.size ? logger.info({ game: game.key, days: days.size }, 'Days loaded') : logger.warn({ game: game.key }, 'No days are stored for this game')),
      (err: unknown) => logger.warn({ err, game: game.key }, 'The days of this game could not be loaded at boot'),
    );
  }
}
