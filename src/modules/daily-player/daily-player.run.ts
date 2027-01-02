import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { randomOf, Sheet, faultKey, type Fault, type GamePlayer, type PlayContext, type StockLine, type Unit } from './daily-player.sheet.js';

/** A fault somebody looked at and accepts for now. After `until`, a day or a moment (2026-01-31T12:00+04:00), it is a fault again. */
export interface Known { game: string; kind?: string; day?: string; unit?: string; piece?: string; reason: string; until: string }
const fits = (k: Known, f: Fault): boolean =>
  k.game === f.game && (!k.kind || k.kind === f.kind) && (!k.day || k.day === f.day) && (!k.unit || k.unit === f.unit) && (!k.piece || f.piece.includes(k.piece));
const stillKnown = (until: string, today: string, now: Date): boolean => (until.includes('T') ? Date.parse(until) > now.getTime() : until >= today);
export const isKnown = (known: readonly Known[], fault: Fault, today: string, now = new Date()): boolean =>
  known.some((k) => stillKnown(k.until, today, now) && k.reason.trim() !== '' && fits(k, fault));

export interface Line { game: string; name: string; day: string | null; unit: string; played: number; right: number; faults: number; known: number; notes: Record<string, number>; playedIn: string[]; readIn: string[]; undecided?: string[]; stock?: StockLine; ms: number }
export interface Outcome { today: string; until: string; lines: Line[]; faults: Fault[]; known: Fault[]; /** Met in one try only. */ once: Fault[] }

export function contextFor(now: Date, options: { days?: number; sample?: number; seed?: string; womensSide?: readonly string[] } = {}): PlayContext {
  const today = releaseDay(now);
  const seed = options.seed ?? today;
  return { today, until: addDays(today, options.days ?? 30), sample: options.sample ?? 20, womensSide: new Set(options.womensSide), rand: (name) => randomOf(`${seed}|${name}`) };
}

async function playOnce(player: GamePlayer, unit: Unit): Promise<Sheet> {
  const sheet = new Sheet(player.id, unit.day, unit.id);
  try {
    await unit.play(sheet);
  } catch (error) {
    // The game itself fell over: a player would see an error screen.
    sheet.check(false, 'broken', 'the game', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  }
  return sheet;
}

const fellOver = (sheet: Sheet): boolean => sheet.faults.some((f) => f.kind === 'broken' && f.piece === 'the game');

/** Plays every unit of every game, one after another. What goes wrong is played again, on content read again: only what goes wrong twice is a fault. */
export async function playAll(players: readonly GamePlayer[], ctx: PlayContext, options: { known?: readonly Known[]; onLine?: (line: Line, faults: readonly Fault[]) => void } = {}): Promise<Outcome> {
  const out: Outcome = { today: ctx.today, until: ctx.until, lines: [], faults: [], known: [], once: [] };
  for (const player of players) {
    const unread = (error: unknown): Unit[] => [{ day: ctx.today, id: 'start', play: () => Promise.reject(error) }];
    // One slow moment of the database is no fault of the game: its days are read once more.
    const units = await player.units(ctx).catch(() => { player.refresh?.(); return player.units(ctx).catch(unread); });
    let readAgain = false;
    for (const unit of units) {
      const started = Date.now();
      const tries = [await playOnce(player, unit)];
      if (tries[0]!.faults.length) {
        if (!readAgain) { player.refresh?.(); readAgain = true; }
        tries.push(await playOnce(player, unit));
        // One of the two fell over and saw only half: a third says which of the other's faults are real.
        if (fellOver(tries[0]!) !== fellOver(tries[1]!)) tries.push(await playOnce(player, unit));
      }
      const met = new Map<string, Fault[]>();
      for (const fault of tries.flatMap((t) => t.faults)) met.set(faultKey(fault), [...(met.get(faultKey(fault)) ?? []), fault]);
      const faults = [...met.values()].filter((f) => f.length > 1).map((f) => f[0]!);
      out.once.push(...[...met.values()].filter((f) => f.length === 1).map((f) => f[0]!));
      const first = tries.find((t) => !fellOver(t)) ?? tries[0]!;
      const accepted = faults.filter((f) => isKnown(options.known ?? [], f, ctx.today));
      const real = faults.filter((f) => !accepted.includes(f));
      const line: Line = {
        game: player.id, name: player.name, day: unit.day, unit: unit.id, played: first.played, right: first.right, faults: real.length, known: accepted.length,
        notes: Object.fromEntries(first.notes), playedIn: [...first.playedIn], readIn: [...first.readIn], ...(first.undecided.size ? { undecided: [...first.undecided] } : {}), ...(first.stock ? { stock: first.stock } : {}), ms: Date.now() - started,
      };
      out.lines.push(line);
      out.faults.push(...real);
      out.known.push(...accepted);
      options.onLine?.(line, real);
    }
  }
  return out;
}
