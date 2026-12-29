import { randomInt } from 'node:crypto';
import { newGames, type ListedGame, type NewGameKey } from '../games/new-games.js';
import { lackingDeclaredTexts, lackingLanguages, undeclaredTextFaults } from '../games/languages.js';
import { codeOf, type AnyNewGame, type Part } from '../new-games/new-games.code.js';
import { createDailyCalendar } from '../daily/daily.calendar.js';
import { contentHash } from '../wordgame-daily/wordgame-daily.seed.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import type { DayReader } from './harness.content-map.js';
import { seeded, type DayMaker, type JudgedItem, type MadeDay } from './harness.days.facts.js';

// The days of the games in new-games.ts. The game says what a good puzzle is and gives them; dealing them to days, keeping
// what was good of a day that is made again, and refusing a day without all twelve languages are the same for every game.

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const partsOf = (content: unknown): Part[] => (Array.isArray((content as { parts?: unknown } | null)?.parts) ? (content as { parts: Part[] }).parts : []);

/** Pure: checks explicitly declared player-facing texts, undeclared text fields/empty objects, and any translation map inside `parts`. */
export function dayLanguageFaults(code: Pick<AnyNewGame, 'texts'>, parts: readonly Part[]): string[] {
  const declared = parts.flatMap((part, i) => {
    const fields = code.texts(part);
    return [
      ...lackingDeclaredTexts(fields, `parts[${i}]`),
      ...undeclaredTextFaults(part, fields, `parts[${i}]`),
    ];
  });
  const scanned = lackingLanguages({ parts });
  return [...new Set([...declared, ...scanned])];
}

/** Pure: puzzles for one day out of those on offer; null when they do not fill it. `stay`: what was good of it before. */
export function deal(code: Pick<AnyNewGame, 'clash' | 'arrange'>, size: number, offer: readonly Part[], stay: readonly Part[], taken: ReadonlySet<string>): Part[] | null {
  const day = stay.slice(0, size);
  for (const p of offer) {
    if (day.length === size) break;
    if (!taken.has(p.key) && !day.some((d) => d.key === p.key || code.clash?.(d, p) || code.clash?.(p, d))) day.push(p);
  }
  return day.length === size ? code.arrange?.(day) ?? day : null;
}

interface Used { day: string; keys: string[] }
const within = (a: string, b: string, days: number): boolean => Math.abs(Date.parse(a) - Date.parse(b)) <= days * DAY_MS;
const storedParts = (tx: Parameters<DayMaker['rows']>[0], game: ListedGame, first: string, last: string) =>
  tx.unsafe<Array<{ day: string; content: unknown }>>(`SELECT day::text AS day, content FROM public.${game.days} WHERE day BETWEEN $1::date AND $2::date`, [addDays(first, -game.rest), addDays(last, game.rest)]);

export function makerFor(game: ListedGame, code: AnyNewGame): DayMaker {
  const calendar = createDailyCalendar({ contentStart: game.starts, rankedStart: game.ranked, publishedDays: 'open' });
  return {
    label: game.name, table: game.days, column: 'content', ahead: game.ahead, calendar, starts: game.starts, lock: `new-games.${game.key}`,
    // It has no rooms: nothing is stored there under its name.
    rooms: { table: 'room_pool', game: game.id },
    async rows(tx, days, today, seedOf = () => randomInt(0, 0x1_0000_0000), avoid = new Set(), kept = new Map()) {
      if (days.length === 0) return [];
      const [first, last] = [[...days].sort()[0]!, [...days].sort().at(-1)!];
      const used: Used[] = (await storedParts(tx, game, first, last)).map((r) => ({ day: r.day, keys: partsOf(r.content).map((p) => p.key) }));
      const takenFor = (day: string) => new Set([...avoid, ...used.filter((u) => within(u.day, day, game.rest)).flatMap((u) => u.keys)]);
      const stays = new Map<string, Part[]>();
      for (const day of days) {
        const [k, taken] = [kept.get(day), takenFor(day)];
        const stay = partsOf(k?.row.content).filter((p) => k!.keys.has(p.key) && !taken.has(p.key));
        stays.set(day, stay);
        if (stay.length) used.push({ day, keys: stay.map((p) => p.key) });
      }
      const need = days.length * game.puzzles;
      // What no day of these may have is not asked for; the rest is seen day by day.
      const never = days.map(takenFor).reduce((all, one) => new Set([...all].filter((k) => one.has(k))));
      const offer = (await code.make(tx, { count: need * 3 + new Set(used.flatMap((u) => u.keys)).size, today, random: seeded(seedOf()), taken: never })).map((p) => code.part.parse(p) as Part);
      const out: MadeDay[] = [];
      for (const day of days) {
        // One that was not asked at all comes before one that has rested.
        const asked = new Set(used.flatMap((u) => u.keys));
        const parts = deal(code, game.puzzles, [...offer.filter((p) => !asked.has(p.key)), ...offer.filter((p) => asked.has(p.key))], stays.get(day)!, takenFor(day));
        if (!parts) break;
        used.push({ day, keys: parts.map((p) => p.key) });
        const content = { parts };
        const lacking = dayLanguageFaults(code, parts);
        if (lacking.length) throw new Error(`${game.name}: not in all twelve languages, ${lacking.slice(0, 3).join('; ')}`);
        out.push({ day, number: calendar.dayNumber(day), contentVersion: contentHash(content), content });
      }
      return out;
    },
    /** Two that were made at the same time can hold the same puzzle: the second does not go in. */
    async spoilt(tx, rows) {
      if (rows.length === 0) return new Set();
      const days = rows.map((r) => r.day).sort();
      const stored = await storedParts(tx, game, days[0]!, days.at(-1)!);
      return new Set(rows.filter((r) => {
        const keys = new Set(partsOf(r.content).map((p) => p.key));
        return stored.some((s) => s.day !== r.day && within(s.day, r.day, game.rest) && partsOf(s.content).some((p) => keys.has(p.key)));
      }).map((r) => r.day));
    },
    items: async (_tx, rows) => rows.map((r) => partsOf(r.content).map((p): JudgedItem => { const { title, lines } = code.show(p); return { key: p.key, text: `${title}: ${lines.join('; ')}` }; })),
  };
}

export const NEW_MAKERS = Object.fromEntries(newGames.map((g) => [g.key, makerFor(g, codeOf(g.key)!)])) as Record<NewGameKey, DayMaker>;

export const newDayReader = (code: AnyNewGame): DayReader => ({
  column: 'content',
  read: (payload) => {
    const parts = partsOf(payload);
    const faults = dayLanguageFaults(code, parts);
    const lacking = new Set(faults.flatMap((l) => {
      const detail = l.split(': ')[1] ?? '';
      return detail.startsWith('must be') || detail.startsWith('empty list') ? ROOM_LOCALES : detail.split(', ');
    }));
    return { sections: parts.map((p) => code.show(p)), languages: [...ROOM_LOCALES].filter((l) => !lacking.has(l)) };
  },
});

/** What the Day Judge is told of a game he has no text for (quizball-agents, day-judge.ts). */
export function rulesFor(key: string): { rules?: { about: string; weak: Readonly<Record<string, string>> } } {
  const game = newGames.find((g) => g.key === key);
  return game ? { rules: { about: `THE GAME: ${game.name}. ${game.reading.about}\nGOOD: ${game.reading.good}`, weak: game.reading.weak } } : {};
}
