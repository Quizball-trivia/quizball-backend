import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import { deskCountry, guestsOn, isLocalDaily, localCountryOn, localQuestionsOn, localRow, LOCAL_DAILIES, NO_LOCAL_TODAY, type DeskItem, type LocalDaily, type LocalRow, type LocalToday } from './local-questions.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// The four games with questions of a country, for players without an account. A member's set is drawn for them alone out of the
// whole bank, and a guest's name costs nothing: played before, any set of guests would tell a member the answers. So the guests
// of a country have one set a day and game, written down the day before (guest-days.maker.ts), and from then until three days
// after its day no member is dealt a question of it. A game is open for them only with such a set, and with at least one
// question of their country in it that may be played now.
//
// A server knows the sets by heart and reads them once a minute: a guest's start asks the database nothing of all this.

const KEEP_MS = 5 * 60_000;
const READ_MS = 10_000;
/** A server that has just started: how long a member's draw waits for what it has to leave out. */
const FIRST_MS = 1_000;

export interface GuestSet { questions: string[]; inTime: boolean; open: number }
let sets = new Map<string, GuestSet>();
let held = new Map<string, ReadonlySet<string>>();
let readAt = 0;
let first: Promise<void> | null = null;

export const utcDay = (at: Date, add = 0): string => new Date(at.getTime() + add * 86_400_000).toISOString().slice(0, 10);
const setKey = (day: string, game: string, country: string) => `${day}|${game}|${country}`;
/** `country`: '' for the world's part, which all countries share. */
export const guestSet = (day: string, game: string, country: string): GuestSet | undefined => sets.get(setKey(day, game, country));

export async function readGuestDays(): Promise<void> {
  const reading = (async () => {
    try {
      const rows = await withStatementTimeout((t) => (t as unknown as typeof sql)<Array<{ day: string; game: string; country: string; questions: string[]; in_time: boolean; open: number }>>`SELECT * FROM harness.guest_days_now()`, READ_MS);
      sets = new Map(rows.map((r) => [setKey(r.day, r.game, r.country), { questions: r.questions, inTime: r.in_time, open: r.open }]));
      const of = new Map<string, Set<string>>();
      for (const r of rows) of.set(r.game, new Set([...(of.get(r.game) ?? []), ...r.questions]));
      held = of;
      readAt = Date.now();
    } catch (error) {
      // What is held stays held; the games close for guests a few minutes from now.
      logger.warn({ err: error }, 'The guests\' sets of the countries could not be read');
    }
  })();
  first ??= reading;
  await reading;
}
export const forgetGuestDays = (): void => { sets = new Map(); held = new Map(); readAt = 0; first = null; };

const NONE: ReadonlySet<string> = new Set();
/** What is, was lately or will be tomorrow in a guests' set of this game: no member is dealt it. */
export const heldFromMembers = (game: string): ReadonlySet<string> => held.get(game) ?? NONE;
/** What is in the guests' sets of these days: played, or being played. */
export const inGuestSets = (game: string, days: readonly string[]): string[] => [...sets].flatMap(([key, s]) => (days.some((day) => key.startsWith(setKey(day, game, ''))) ? s.questions : []));
/** The same as heldFromMembers for a draw. Only a server that has not read them even once waits for them, and not for long. */
export async function heldForDraw(game: string): Promise<ReadonlySet<string>> {
  if (first && readAt === 0 && isLocalDaily(game)) await Promise.race([first, new Promise((resolve) => { setTimeout(resolve, FIRST_MS).unref(); })]);
  return heldFromMembers(game);
}

/** The desk's name of the country whose set a guest from there may start in this game now; undefined: the game is closed for them. Memory only. */
export function guestCountryFor(game: string, code: string | null | undefined, now = new Date()): string | undefined {
  const country = deskCountry(code);
  if (!country || !guestsOn() || !localQuestionsOn(game) || !localCountryOn(country) || now.getTime() - readAt > KEEP_MS) return undefined;
  const day = utcDay(now);
  const [own, world] = [guestSet(day, game, country), guestSet(day, game, '')];
  return own?.inTime && own.open > 0 && world?.inTime ? country : undefined;
}

/** What the home page is told for a visitor without an account: a game with a number is open for them, one with 0 is not. */
export function guestToday(code: string | null | undefined, now = new Date()): LocalToday {
  const country = deskCountry(code);
  if (!country || !guestsOn() || !localCountryOn(country)) return NO_LOCAL_TODAY;
  const games = Object.fromEntries((Object.keys(LOCAL_DAILIES) as LocalDaily[]).map((game) => [game, guestCountryFor(game, code, now) ? guestSet(utcDay(now), game, country)!.open : 0]));
  return { country, games: games as LocalToday['games'] };
}

/** These questions of a country, those that may be played now, in this order. */
export async function countryQuestions(game: string, country: string, ids: readonly string[]): Promise<LocalRow[]> {
  const rows = await withStatementTimeout((t) => (t as unknown as typeof sql)<Array<QuestionContentRow & { version: string; for_one_country: boolean }>>`SELECT * FROM harness.guest_questions(${game}, ${country}, ${sql.array([...ids])}::uuid[])`, READ_MS);
  return rows.map(localRow);
}

/** Whether a guest may still open a question of their country. What cannot be read is a no. */
export async function guestMayStillPlay(tx: TransactionSql, game: string, { id: questionId, version, country }: DeskItem): Promise<boolean> {
  if (!country) return false;
  try {
    return await tx.savepoint(async (sp) => {
      const [row] = await (sp as unknown as typeof sql)<Array<{ yes: boolean }>>`SELECT harness.guest_plays(${game}, ${country}, ${questionId}::uuid, ${version ?? null}) AS yes`;
      return row?.yes === true;
    }) as boolean;
  } catch (error) {
    logger.warn({ err: error, game, questionId }, 'Whether a guest may still play a question of the country could not be read; they get another one');
    return false;
  }
}
