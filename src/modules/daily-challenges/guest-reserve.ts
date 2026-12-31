import { z } from 'zod';
import { logger } from '../../core/logger.js';
import { readJsonCache, writeJsonCache } from '../../core/json-cache.js';

// What this server knows by heart of the guests' sets of the countries (guest-days.ts). It comes with the switches, in one
// statement (local-questions.ts), so a server that knows that a game is open for guests knows what to keep from the members too.

const uuids = z.array(z.string());
const answerSchema = z.object({
  held: z.record(uuids).nullable(),
  sets: z.array(z.object({ day: z.string(), game: z.string(), country: z.string(), questions: uuids, own: uuids, instead: uuids, spares: uuids, in_time: z.boolean(), open: z.number() })),
});
export type GuestSet = z.infer<typeof answerSchema>['sets'][number];

const NONE: ReadonlySet<string> = new Set();
/** For a server that starts while the database does not answer: the last list any server read. */
const COPY = 'local-content:held:v1';
const COPY_SECONDS = 5 * 24 * 3600;
const COPY_MS = 300;

let held: ReadonlyMap<string, ReadonlySet<string>> | null = null;
let sets: readonly GuestSet[] = [];
let copied = '';

const byGame = (of: Record<string, string[]>) => new Map(Object.entries(of).map(([game, ids]) => [game, new Set(ids)]));
/** What the database said; null: there are no such sets. */
export function keepGuestDays(answer: unknown): void {
  const said = answer == null ? { held: {}, sets: [] } : answerSchema.parse(answer);
  held = byGame(said.held ?? {});
  sets = said.sets;
  const now = JSON.stringify(said.held ?? {});
  if (now === copied || (now === '{}' && !copied)) return;
  copied = now;
  void writeJsonCache(COPY, COPY_SECONDS, said.held ?? {}).catch((error: unknown) => logger.warn({ err: error }, 'The list of the guests\' questions was not put into the shared cache'));
}
export const forgetGuestDays = (): void => { held = null; sets = []; copied = ''; };

/** Whether this server has read them even once. */
export const knowsReserve = (): boolean => held !== null;
/** What is, was lately or will be tomorrow in a guests' set of this game: no member is dealt it. */
export const reservedNow = (game: string): ReadonlySet<string> => held?.get(game) ?? NONE;
/** The same out of the shared cache, for a server that does not know it yet and whose database did not say. */
export async function reservedCopy(game: string): Promise<ReadonlySet<string>> {
  const copy = await Promise.race([readJsonCache<Record<string, string[]>>(COPY), new Promise<null>((resolve) => { setTimeout(() => resolve(null), COPY_MS).unref(); })]).catch(() => null);
  return copy ? byGame(copy).get(game) ?? NONE : NONE;
}

/** `country`: '' for the world's questions that all countries' sets begin with. */
export const guestSet = (day: string, game: string, country: string): GuestSet | undefined => sets.find((s) => s.day === day && s.game === game && s.country === country);
export const guestSets = (): readonly GuestSet[] => sets;
/** What is in the guests' sets of these days: played, or being played. */
export const inGuestSets = (game: string, days: readonly string[]): string[] => sets.filter((s) => s.game === game && days.includes(s.day)).flatMap((s) => [...s.questions, ...s.instead, ...s.spares]);
