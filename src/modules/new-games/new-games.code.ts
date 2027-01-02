import type { z } from 'zod';
import type { sql } from '../../db/index.js';
import type { LocalizedText } from '../games/languages.js';
import type { NewGameKey } from '../games/new-games.js';

/** One puzzle as it is stored. `key` says what it asks: the same key never comes back while it rests. */
export interface Part { key: string }

export interface Ask {
  /** About how many are needed. More is fine; fewer means that nothing good is left. */
  count: number;
  today: string;
  /** From 0 to 1, the same for the same seed. */
  random: () => number;
  /** Keys that may not come: used lately, or turned down. */
  taken: ReadonlySet<string>;
}

/** What the state of a run has when a clock runs in it: `dl` is when it ends, and it runs while `open`. */
export interface Clocked { open?: boolean; dl?: number | null }

/** What a game is, beside its entry in new-games.ts. Times are the database's, in milliseconds. */
export interface NewGameCode<State extends Clocked, P extends Part> {
  part: z.ZodType<P>;
  /** Every player-facing text field of a puzzle, verified explicitly against all twelve languages (localizedTextSchema). */
  texts(part: P): Readonly<Record<string, LocalizedText | readonly LocalizedText[]>>;
  /** Good puzzles from checked records, the best first. Every text in all twelve languages, or the day is refused. */
  make(db: typeof sql, ask: Ask): Promise<P[]>;
  /** Two that may not stand in one day. */
  clash?(a: P, b: P): boolean;
  /** The order inside a day, such as from easy to hard. */
  arrange?(parts: P[]): P[];
  /** As a person reads it, the right answer included. HQ, the Day Judge and the doubt check all read this. */
  show(part: P): { title: string; lines: string[] };
  start(): State;
  /** The moves by name; the website's shared daily screens send `next` and `answer`. A move that is not allowed throws `rejected(reason)` (daily.errors.ts). */
  moves: Readonly<Record<string, Move<State, P>>>;
  /** The run once its clock ran out: closed, with nothing gained. Required when `clocked: true` in new-games.ts; omitted when `clocked: false`. */
  timeout?(state: State): State;
  /** Points and seconds once it is over, else null. */
  over(state: State): { score: number; secs: number } | null;
  /** How many puzzles were in front of the player so far: only those can be reported. */
  seen(state: State): number;
  /** How many he answered himself, right or wrong. A run without one earns nothing: a clock that ran out is no answer. */
  answered(state: State): number;
  /** What the player gets. No answer before he has given his own. `parts` is null when the day was corrected since. */
  view(state: State, parts: readonly P[] | null, now: number): object;
  /** What anybody may see of a day that is over. */
  review(parts: readonly P[]): object;
}
export interface Move<State extends Clocked, P extends Part> { body: z.ZodRawShape; play(state: State, parts: readonly P[], body: Record<string, unknown>, now: number): State }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyNewGame = NewGameCode<any, any>;

/** The code of every game in new-games.ts. */
export const NEW_GAME_CODE: Readonly<Record<NewGameKey, AnyNewGame>> = {
};
export const codeOf = (key: string): AnyNewGame | undefined => (NEW_GAME_CODE as Readonly<Record<string, AnyNewGame>>)[key];
