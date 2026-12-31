import { getOrLoadJson } from '../../core/json-cache.js';
import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// A member's own share of a daily: questions about the player's country, or made for it alone, that passed the checks and the
// gate of the country. The database decides whether there are any and for whom (harness.local_draw, which asks
// harness.local_item_open) and gives each to a player once. Too few for this country, or none: the world's set.
//
// Whether anything is switched on at all stands in memory and is read by a timer: a player's request asks nobody. Not read
// yet, or not for a while, is off. Players without an account get the world's set: it is one set for all of them.

/** The dailies that deal such questions, by their own key, and the setting with their number of places. */
export const LOCAL_DAILIES = { moneyDrop: 'money-drop', careerPath: 'career-path', missingXi: 'missing-xi', countdown: 'countdown' } as const;
export type LocalDaily = keyof typeof LOCAL_DAILIES;
const isLocalDaily = (game: string): game is LocalDaily => Object.hasOwn(LOCAL_DAILIES, game);

const DRAW_MS = 1_500;
const READ_EVERY_MS = 60_000;
const KEEP_MS = 5 * 60_000;
const CATEGORY = {
  en: 'Local football', es: 'Fútbol local', ka: 'ადგილობრივი ფეხბურთი', tr: 'Yerel futbol', ru: 'Местный футбол', pt: 'Futebol local', de: 'Lokaler Fußball', fr: 'Football local', el: 'Τοπικό ποδόσφαιρο',
  it: 'Calcio locale', id: 'Sepak bola lokal', ar: 'كرة القدم المحلية',
};

let known: { games: ReadonlySet<LocalDaily>; countries: ReadonlySet<string>; at: number } | null = null;
let timer: NodeJS.Timeout | null = null;

/** Whether some country gets questions of its own in this daily now. Memory only. */
export const localQuestionsOn = (game: string, now = Date.now()): game is LocalDaily => known !== null && isLocalDaily(game) && known.games.has(game) && now - known.at < KEEP_MS;
/** Whether any daily of any country does. */
export const anyLocalQuestions = (): boolean => Object.keys(LOCAL_DAILIES).some((game) => localQuestionsOn(game));
export const forgetLocalSwitch = (): void => { known = null; };

/** What the timer does. Never called on a player's way. */
export async function readLocalSwitch(): Promise<void> {
  try {
    const rows = await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%'`;
    const value = new Map(rows.map((r) => [r.key, r.value]));
    const countries = new Set(rows.flatMap((r) => (r.value === true ? /^local-content\.market\.([a-z]{2,8})\.on$/.exec(r.key)?.[1] ?? [] : [])));
    known = { countries, games: new Set(value.get('local-content.on') === true && countries.size > 0 ? (Object.keys(LOCAL_DAILIES) as LocalDaily[]).filter((g) => { const n = value.get(`local-content.places.${LOCAL_DAILIES[g]}`); return typeof n === 'number' && n > 0; }) : []), at: Date.now() };
  } catch (error) {
    // What was known holds for a few minutes more, then it is off.
    logger.warn({ err: error }, 'Whether local questions are switched on could not be read');
  }
}
export function startLocalQuestionsTimer(): void {
  if (timer) return;
  timer = setInterval(() => void readLocalSwitch(), READ_EVERY_MS);
  timer.unref();
  void readLocalSwitch();
}
export function stopLocalQuestionsTimer(): void { if (timer) clearInterval(timer); timer = null; }

/** What the home page is told: of how many places today's set has questions of the player's own country. `country`: only while one is switched on for them. */
export interface LocalToday { country: string | null; games: Record<LocalDaily, number> }
export const NO_LOCAL_TODAY: LocalToday = { country: null, games: { moneyDrop: 0, careerPath: 0, missingXi: 0, countdown: 0 } };
const TODAY_SECONDS = 10 * 60;

/** For one player, kept for ten minutes and never into the next day. Promises no more than the draw could give; when it cannot be read, nothing. */
export async function localToday(user: { id: string; country: string | null } | undefined, now = new Date()): Promise<LocalToday> {
  const code = user?.country?.trim().toUpperCase();
  // The database has the last word on whose country this is (harness.local_desk_country); this only spares it the others.
  if (!user || !code || !anyLocalQuestions() || !known?.countries.has(code === 'GB' ? 'uk' : code.toLowerCase())) return NO_LOCAL_TODAY;
  try {
    const found = await getOrLoadJson(`local-content:me:v1:${user.id}:${code}:${now.toISOString().slice(0, 10)}`, TODAY_SECONDS, () => withStatementTimeout(async (t) => {
      const rows = await (t as unknown as typeof sql)<Array<{ country: string; game: LocalDaily; places: number }>>`SELECT * FROM harness.local_today(${user.id}::uuid)`;
      return { country: rows[0]?.country ?? null, games: { ...NO_LOCAL_TODAY.games, ...Object.fromEntries(rows.map((r) => [r.game, r.places])) } };
    }, DRAW_MS));
    // A game switched off since is off within a minute.
    return { ...found, games: Object.fromEntries(Object.entries(found.games).map(([game, n]) => [game, localQuestionsOn(game) ? n : 0])) as LocalToday['games'] };
  } catch (error) {
    logger.warn({ err: error, userId: user.id }, 'How many questions of the country a player gets today could not be read');
    return NO_LOCAL_TODAY;
  }
}

/** A question for this player, as one of the bank. `onShelf`: it stands on the local desk's own shelf, so the bank does not know its id. `version`: which text of it this is. */
export interface LocalRow { row: QuestionContentRow; onShelf: boolean; version: string }

/**
 * `have`: what is in the set already. `hard`: the set has a hard one, so a hard local one makes the day no harder; without it one
 * comes every third day at most. `choose` gets what this player may have, more than the `places` there are, and says which ids it
 * took. Null when there is nothing (left) for this player, or it cannot be read: the daily goes on without.
 */
export async function drawLocal<T>(userId: string, game: string, { have = [], hard = false }: { have?: string[]; hard?: boolean }, choose: (found: LocalRow[], places: number) => { took: string[]; set: T }): Promise<T | null> {
  if (!localQuestionsOn(game)) return null;
  try {
    // One transaction, and the question comes whole out of the statement that asked whether it is open.
    return await withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
      const found = await tx<Array<QuestionContentRow & { places: number; on_shelf: boolean; version: string; for_one_country: boolean }>>`
        SELECT * FROM harness.local_draw(${userId}::uuid, ${game}, ${sql.array(have)}::uuid[], ${hard})`;
      if (!found.length) return null;
      const { took, set } = choose(found.map(({ places: _places, on_shelf: onShelf, version, for_one_country: own, ...row }) => ({ onShelf, version, row: { ...row, category_id: row.category_id ?? '', category_name: own ? CATEGORY : row.category_name } as QuestionContentRow })), found[0]!.places);
      if (!took.length) return null;
      await tx`SELECT harness.local_took(${userId}::uuid, ${game}, ${sql.array(took)}::uuid[])`;
      return set;
    }, DRAW_MS);
  } catch (error) {
    logger.warn({ err: error, userId, game }, 'Local questions could not be drawn; the daily goes on without');
    return null;
  }
}

/**
 * Pure. The set with local questions in it, at most `places`: each takes the place of one that asks the same (`keysOf`), else of
 * one of its level, else of the last one. `among`: only so many of the first places are played. `spares`: which one it was. No
 * answer is there twice, neither in the set nor when a spare stands in for one of them.
 */
export function withLocal<T extends { row: { difficulty: string } }>(set: readonly T[], found: readonly T[], { places, keysOf = () => [], among = set.length }: { places: number; keysOf?: (item: T) => readonly string[]; among?: number }): { dealt: T[]; spares: Map<T, T> } {
  const dealt = [...set];
  const spares = new Map<T, T>();
  for (const item of found) {
    if (spares.size >= places) break;
    const keys = new Set(keysOf(item));
    const asksSame = (x: T) => keysOf(x).some((k) => keys.has(k));
    // With one of the country's own, or with what would stand in for it.
    if ([...spares].flat().some(asksSame)) continue;
    const free = dealt.map((x, i) => ({ x, i })).filter(({ x }) => !spares.has(x));
    const twins = free.filter(({ x }) => asksSame(x));
    if (twins.length > 1 || twins.some(({ i }) => i >= among)) continue;
    const played = free.filter(({ i }) => i < among);
    const place = twins[0] ?? played.find(({ x }) => x.row.difficulty === item.row.difficulty) ?? played[played.length - 1];
    if (!place) break;
    spares.set(item, place.x);
    dealt[place.i] = item;
  }
  return { dealt, spares };
}

/** What a game that keeps its set for the day keeps beside a local question. Gone before a browser sees the question (attempt.service's standIn). */
export interface DeskItem { id: string; desk: true; version?: string; spare: { id: string } }
export const isDeskItem = (item: unknown): item is DeskItem => (item as { desk?: unknown } | null)?.desk === true;

/** Whether a kept local question may still be opened: as it was prepared, for this player. What cannot be read is a no. */
export async function mayStillPlay(tx: TransactionSql, userId: string, game: string, { id: questionId, version }: DeskItem): Promise<boolean> {
  try {
    return await tx.savepoint(async (sp) => {
      const [row] = await (sp as unknown as typeof sql)<Array<{ yes: boolean }>>`SELECT harness.local_plays(${userId}::uuid, ${game}, ${questionId}::uuid, ${version ?? null}) AS yes`;
      return row?.yes === true;
    }) as boolean;
  } catch (error) {
    logger.warn({ err: error, userId, game, questionId }, 'Whether a local question may still be played could not be read; the player gets another one');
    return false;
  }
}
