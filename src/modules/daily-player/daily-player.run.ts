import { addDays, releaseDay } from '../daily/daily.calendar.js';
import { randomOf, Sheet, faultKey, type Fault, type GamePlayer, type PlayContext, type StockLine, type Unit } from './daily-player.sheet.js';

/** A fault somebody looked at and accepts for now. After `until` it is a fault again. */
export interface Known { game: string; kind?: string; day?: string; piece?: string; reason: string; until: string }
const fits = (k: Known, f: Fault): boolean =>
  k.game === f.game && (!k.kind || k.kind === f.kind) && (!k.day || k.day === f.day) && (!k.piece || f.piece.includes(k.piece));
export const isKnown = (known: readonly Known[], fault: Fault, today: string): boolean => known.some((k) => k.until >= today && k.reason.trim() !== '' && fits(k, fault));

export interface Line { game: string; name: string; day: string | null; unit: string; played: number; right: number; faults: number; known: number; notes: Record<string, number>; stock?: StockLine; ms: number }
export interface Outcome { today: string; until: string; lines: Line[]; faults: Fault[]; known: Fault[]; /** Met in one try only. */ once: Fault[] }

export function contextFor(now: Date, options: { days?: number; sample?: number; seed?: string } = {}): PlayContext {
  const today = releaseDay(now);
  const seed = options.seed ?? today;
  return { today, until: addDays(today, options.days ?? 30), sample: options.sample ?? 20, rand: (name) => randomOf(`${seed}|${name}`) };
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
    let units: Unit[];
    try {
      units = await player.units(ctx);
    } catch (error) {
      units = [{ day: ctx.today, id: 'start', play: () => Promise.reject(error) }];
    }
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
        notes: Object.fromEntries(first.notes), ...(first.stock ? { stock: first.stock } : {}), ms: Date.now() - started,
      };
      out.lines.push(line);
      out.faults.push(...real);
      out.known.push(...accepted);
      options.onLine?.(line, real);
    }
  }
  return out;
}
