// What this server knows by heart of the guests' sets of the countries (guest-days.ts). It comes with the switches, in one
// statement, once a minute (local-questions.ts).

export interface GuestSet { day: string; game: string; country: string; questions: string[]; own: string[]; instead: string[]; spares: string[]; /** How many of `own` may be played now; counted on its day only. */ open: number }
export interface GuestDays { held: Record<string, string[]>; sets: GuestSet[] }

const KEEP_MS = 10 * 60_000;
const NONE: ReadonlySet<string> = new Set();
let held: ReadonlyMap<string, ReadonlySet<string>> = new Map();
let sets: readonly GuestSet[] = [];
let readAt = 0;

/** What the database said; null: there are no such sets. */
export function keepGuestDays(said: GuestDays | null | undefined): void {
  held = new Map(Object.entries(said?.held ?? {}).map(([game, ids]) => [game, new Set(ids)]));
  sets = said?.sets ?? [];
  readAt = Date.now();
}
export const forgetGuestDays = (): void => { keepGuestDays(null); readAt = 0; };

/** Whether this server has read them lately. One that has not gets them with a player's history. */
export const knowsReserve = (): boolean => Date.now() - readAt < KEEP_MS;
/**
 * What stands in a guests' set of this game from two days before its day until three days after: no member is dealt it. As read last, however long ago:
 * a set is written two days ahead, so a list of yesterday holds those of today.
 */
export const reservedNow = (game: string): ReadonlySet<string> => held.get(game) ?? NONE;
/** Another word as soon as anything of that is another one; '' while nothing is held. */
export const reserveVersion = (): string => sets.map((s) => `${s.day}${s.game}${s.country}`).join();

/** `country`: '' for the world's questions that all countries' sets begin with. */
export const guestSet = (day: string, game: string, country: string): GuestSet | undefined => sets.find((s) => s.day === day && s.game === game && s.country === country);
/** What is in the guests' sets of these days: played, or being played. */
export const inGuestSets = (game: string, days: readonly string[]): string[] => sets.filter((s) => s.game === game && days.includes(s.day)).flatMap((s) => [...s.questions, ...s.instead, ...s.spares]);
