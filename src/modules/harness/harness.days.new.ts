import { randomInt } from 'node:crypto';
import { newGames, type ListedGame, type NewGameKey } from '../games/new-games.js';
import { lackingLanguages } from '../games/languages.js';
import { codeOf, type AnyNewGame, type Part } from '../new-games/new-games.code.js';
import { createDailyCalendar } from '../daily/daily.calendar.js';
import { contentHash } from '../wordgame-daily/wordgame-daily.seed.js';
import type { DayReader } from './harness.content-map.js';
import { seeded, type DayMaker, type JudgedItem, type MadeDay } from './harness.days.facts.js';

// The days of the games in new-games.ts. The game says what a good puzzle is and gives them; dealing them to days, keeping
// what was good of a day that is made again, and refusing a day without all twelve languages are the same for every game.

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const partsOf = (content: unknown): Part[] => (Array.isArray((content as { parts?: unknown } | null)?.parts) ? (content as { parts: Part[] }).parts : []);

/** Pure: puzzles for one day out of those on offer; null when they do not fill it. `stay`: what was good of it before. */
export function deal(code: Pick<AnyNewGame, 'clash' | 'arrange'>, size: number, offer: readonly Part[], stay: readonly Part[], taken: ReadonlySet<string>): Part[] | null {
  const day = stay.slice(0, size);
  for (const p of offer) {
    if (day.length === size) break;
    if (!taken.has(p.key) && !day.some((d) => d.key === p.key || code.clash?.(d, p) || code.clash?.(p, d))) day.push(p);
  }
  return day.length === size ? code.arrange?.(day) ?? day : null;
}

export function makerFor(game: ListedGame, code: AnyNewGame): DayMaker {
  const calendar = createDailyCalendar({ contentStart: game.starts, rankedStart: game.ranked, publishedDays: 'open' });
  return {
    label: game.name, table: game.days, column: 'content', ahead: game.ahead, calendar, starts: game.starts, lock: `new-games.${game.key}`,
    // It has no rooms: nothing is stored there under its name.
    rooms: { table: 'room_pool', game: game.id },
    async rows(tx, days, today, seedOf = () => randomInt(0, 0x1_0000_0000), avoid = new Set(), kept = new Map()) {
      if (days.length === 0) return [];
      const [first, last] = [[...days].sort()[0]!, [...days].sort().at(-1)!];
      const near = await tx.unsafe<Array<{ content: unknown }>>(`SELECT content FROM public.${game.days} WHERE day BETWEEN $1::date AND $2::date`, [addDays(first, -game.rest), addDays(last, game.rest)]);
      const taken = new Set([...avoid, ...near.flatMap((r) => partsOf(r.content).map((p) => p.key))]);
      const stays = new Map(days.map((day) => { const k = kept.get(day); return [day, partsOf(k?.row.content).filter((p) => k!.keys.has(p.key) && !taken.has(p.key))] as const; }));
      for (const stay of stays.values()) for (const p of stay) taken.add(p.key);
      const need = days.length * game.puzzles;
      const offer = (await code.make(tx, { count: need * 3, today, random: seeded(seedOf()), taken })).map((p) => code.part.parse(p) as Part);
      const out: MadeDay[] = [];
      for (const day of days) {
        const parts = deal(code, game.puzzles, offer, stays.get(day)!, taken);
        if (!parts) break;
        for (const p of parts) taken.add(p.key);
        const content = { parts };
        const lacking = lackingLanguages(content);
        if (lacking.length) throw new Error(`${game.name}: not in all twelve languages, ${lacking.slice(0, 3).join('; ')}`);
        out.push({ day, number: calendar.dayNumber(day), contentVersion: contentHash(content), content });
      }
      return out;
    },
    items: async (_tx, rows) => rows.map((r) => partsOf(r.content).map((p): JudgedItem => { const { title, lines } = code.show(p); return { key: p.key, text: `${title}: ${lines.join('; ')}` }; })),
  };
}

export const NEW_MAKERS = Object.fromEntries(newGames.map((g) => [g.key, makerFor(g, codeOf(g.key)!)])) as Record<NewGameKey, DayMaker>;

export const newDayReader = (code: AnyNewGame): DayReader => ({
  column: 'content',
  read: (payload) => {
    const parts = partsOf(payload);
    const lacking = new Set(lackingLanguages(parts).flatMap((l) => l.split(': ')[1]!.split(', ')));
    return { sections: parts.map((p) => code.show(p)), languages: ['ar', 'de', 'el', 'en', 'es', 'fr', 'id', 'it', 'ka', 'pt', 'ru', 'tr'].filter((l) => !lacking.has(l)) };
  },
});

/** What the Day Judge is told of a game he has no text for (quizball-agents, day-judge.ts). */
export function rulesFor(key: string): { rules?: { about: string; weak: Readonly<Record<string, string>> } } {
  const game = newGames.find((g) => g.key === key);
  return game ? { rules: { about: `THE GAME: ${game.name}. ${game.reading.about}\nGOOD: ${game.reading.good}`, weak: game.reading.weak } } : {};
}
