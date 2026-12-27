import { randomUUID } from 'node:crypto';
import { addDays } from '../../daily/daily.calendar.js';
import { MemoryRuns } from '../daily-player.runs.js';
import type { GamePlayer, PlayContext, Sheet, Unit } from '../daily-player.sheet.js';
import { LOCALES, type Locale } from '../daily-player.texts.js';

export type DayIndex<Day> = () => Promise<ReadonlyMap<string, Day>>;
interface Versioned { contentVersion: number }

/** Every day a player will meet: today and tomorrow always, then on to the last stored one. A day left out between them is a hole. */
export function daysToPlay(stored: Iterable<string>, ctx: Pick<PlayContext, 'today' | 'until'>, first = ctx.today): string[] {
  const end = [...stored].sort().at(-1) ?? ctx.today;
  const last = end > ctx.until ? ctx.until : end;
  const from = first > ctx.today ? first : ctx.today;
  const until = last > addDays(from, 1) ? last : addDays(from, 1);
  const out: string[] = [];
  for (let day = from; day <= until; day = addDays(day, 1)) out.push(day);
  return out;
}

/** The languages a day is played in: all of them today and tomorrow, English and two more on a later day (another two each day). */
export function localesFor(day: string, ctx: Pick<PlayContext, 'today'>): readonly Locale[] {
  if (day <= addDays(ctx.today, 1)) return LOCALES;
  const n = Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
  const others = LOCALES.slice(1);
  return ['en', others[n % others.length]!, others[(n + 5) % others.length]!];
}

export interface DailyGame<Day extends Versioned> {
  id: string;
  name: string;
  covers: readonly string[];
  /** The stored days as the game serves them: a day it leaves out is a day nobody can play. */
  days: DayIndex<Day>;
  refresh(): void;
  /** The first day of a game that has not opened yet. */
  startsOn?: string;
  /** The runs table's second column. */
  stat: string;
  play(day: Day & { day: string }, sheet: Sheet, at: { runs: () => MemoryRuns; ctx: PlayContext }): Promise<void>;
}

export function dailyPlayer<Day extends Versioned>(game: DailyGame<Day>): GamePlayer {
  return {
    id: game.id, name: game.name, covers: game.covers, refresh: game.refresh,
    async units(ctx): Promise<Unit[]> {
      const stored = await game.days();
      return daysToPlay(stored.keys(), ctx, game.startsOn).map((day) => ({
        day, id: 'day',
        async play(sheet) {
          const content = (await game.days()).get(day);
          if (!content) { sheet.check(false, 'missing', 'day', 'No day is stored, or the stored one cannot be read by the game.'); return; }
          const versionOf = async (d: string) => (await game.days()).get(d)?.contentVersion ?? null;
          await game.play({ ...content, day }, sheet, { ctx, runs: () => new MemoryRuns(day, versionOf, game.stat) });
        },
      }));
    },
  };
}

/** What a game tells a player who did something it does not take. */
export const saidNo = (error: unknown): string => {
  const e = error as { message?: string; details?: { reason?: string } };
  return e?.details?.reason ?? e?.message ?? String(error);
};
export const commandId = (): string => randomUUID();
