import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import { guestSet } from './guest-reserve.js';
import { deskCountry, guestsOn, localCountryOn, localQuestionsOn, localRow, LOCAL_DAILIES, NO_LOCAL_TODAY, type DeskItem, type LocalDaily, type LocalRow, type LocalToday } from './local-questions.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// The four games with questions of a country, for players without an account. A member's set is drawn for them alone out of the
// whole bank, and a guest's name costs nothing: played before, any set of guests would tell a member the answers. So the guests
// of a country have one set a day and game, question by question the same in every language, written down two days before
// (guest-days.maker.ts), and from then until three days after its day no member is dealt a question of it. A game is open for
// them only with such a set, with at least one question of their country in it that may be played now.
//
// All of it is known by heart: a guest's start asks the database nothing of this, and a member's draw waits for nothing.

const READ_MS = 10_000;

export const utcDay = (at: Date, add = 0): string => new Date(at.getTime() + add * 86_400_000).toISOString().slice(0, 10);

/** The desk's name of the country whose set a guest from there may start in this game now; undefined: the game is closed for them. Memory only. */
export function guestCountryFor(game: string, code: string | null | undefined, now = new Date()): string | undefined {
  const country = deskCountry(code);
  if (!country || !guestsOn(now.getTime()) || !localQuestionsOn(game, now.getTime()) || !localCountryOn(country)) return undefined;
  return (guestSet(utcDay(now), game, country)?.open ?? 0) > 0 ? country : undefined;
}

/** What the home page is told for a visitor without an account: a game with a number is open for them, one with 0 is not. */
export function guestToday(code: string | null | undefined, now = new Date()): LocalToday {
  const country = deskCountry(code);
  if (!country || !guestsOn(now.getTime()) || !localCountryOn(country)) return NO_LOCAL_TODAY;
  const games = Object.fromEntries((Object.keys(LOCAL_DAILIES) as LocalDaily[]).map((game) => [game, guestCountryFor(game, code, now) ? guestSet(utcDay(now), game, country)!.open : 0]));
  return { country, games: games as LocalToday['games'] };
}

/** What the sets hold by now, the one written down a moment ago too. */
export const heldForGuests = async (game: string): Promise<string[]> => (await sql<Array<{ id: string }>>`SELECT id FROM harness.guest_held(${game}) AS id`).map((r) => r.id);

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
