import { createHash } from 'node:crypto';
import { deleteJsonCacheKeys, getOrLoadJson, getOrLoadJsonOnce } from '../../core/json-cache.js';
import { logger } from '../../core/logger.js';
import { countryDailySwitches, withGamesThatHadDays } from '../daily/daily.countries.settings.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import { forgetGuestDays, keepGuestDays, reservedNow, reserveVersion, type GuestDays } from './guest-reserve.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// A member's own share of a daily: questions about the player's country, or made for it alone, that passed the checks and the
// gate of the country. The database decides whether there are any and for whom (harness.local_draw, which asks
// harness.local_item_open) and gives each to a player once. Too few for this country, or none: the world's set.
//
// Whether anything is switched on at all stands in memory and is read by a timer: a player's request asks nobody. Not read
// yet, or not for a while, is off. Players without an account have one set for all of them: guest-days.ts.

/** The dailies that deal such questions, by their own key, and the setting with their number of places. */
export const LOCAL_DAILIES = { moneyDrop: 'money-drop', careerPath: 'career-path', missingXi: 'missing-xi', countdown: 'countdown' } as const;
export type LocalDaily = keyof typeof LOCAL_DAILIES;
export const isLocalDaily = (game: string): game is LocalDaily => Object.hasOwn(LOCAL_DAILIES, game);

const DRAW_MS = 1_500;
const READ_EVERY_MS = 60_000;
const KEEP_MS = 5 * 60_000;
const GUEST_DAYS = '(guest days)';
/** A new guest is let in for one minute more at most when the switches cannot be read again. */
const GUESTS_KEEP_MS = 2 * READ_EVERY_MS;
const CATEGORY = {
  en: 'Local football', es: 'Fútbol local', ka: 'ადგილობრივი ფეხბურთი', tr: 'Yerel futbol', ru: 'Местный футбол', pt: 'Futebol local', de: 'Lokaler Fußball', fr: 'Football local', el: 'Τοπικό ποδόσφαιρο',
  it: 'Calcio locale', id: 'Sepak bola lokal', ar: 'كرة القدم المحلية',
};

let known: { games: ReadonlySet<LocalDaily>; countries: ReadonlySet<string>; guests: boolean; at: number } | null = null;
let timer: NodeJS.Timeout | null = null;

/** Whether some country gets questions of its own in this daily now. Memory only. */
export const localQuestionsOn = (game: string, now = Date.now()): game is LocalDaily => known !== null && isLocalDaily(game) && known.games.has(game) && now - known.at < KEEP_MS;
/** harness.local_desk_country: the desk's name of a player's country. */
const DESK_COUNTRIES: Readonly<Record<string, string>> = { GE: 'ge', TR: 'tr', GB: 'uk', DE: 'de', ES: 'es', IT: 'it', FR: 'fr', BR: 'br', PT: 'pt', AR: 'ar', NL: 'nl' };
/** The countries somebody can come from by it. */
export const DESK_MARKETS: readonly string[] = Object.values(DESK_COUNTRIES);
export const deskCountry = (code: string | null | undefined): string | undefined => DESK_COUNTRIES[code?.trim().toUpperCase() ?? ''];
export const localCountryOn = (country: string): boolean => anyLocalQuestions() && known!.countries.has(country);
/** Whether players without an account may have any of it. */
export const guestsOn = (now = Date.now()): boolean => anyLocalQuestions() && known!.guests && now - known!.at < GUESTS_KEEP_MS;
/** The countries that are switched on, by the desk's name. */
export const countriesOn = (): readonly string[] => (anyLocalQuestions() ? [...known!.countries] : []);
/** Whether any daily of any country does. */
export const anyLocalQuestions = (): boolean => Object.keys(LOCAL_DAILIES).some((game) => localQuestionsOn(game));
export const forgetLocalSwitch = (): void => { known = null; forgetGuestDays(); here.clear(); openHere.clear(); };

let newest = 0;
/** What the timer does. Never called on a player's way. */
export async function readLocalSwitch(): Promise<void> {
  try {
    // With the guests' sets in one statement: whoever knows the one knows the other. While there are none it is a look into an empty table.
    const { rows, asked } = await withGamesThatHadDays((beside) => sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%' UNION ALL SELECT ${GUEST_DAYS}, harness.guest_days_now() ${beside}`);
    // One that was begun before the last one that came back says nothing new: it may be from before a switch-off.
    countryDailySwitches.learn(rows, asked);
    if (asked < newest) return;
    newest = asked;
    const value = new Map(rows.map((r) => [r.key, r.value]));
    keepGuestDays(value.get(GUEST_DAYS) as GuestDays | null);
    const countries = new Set(rows.flatMap((r) => (r.value === true ? /^local-content\.market\.([a-z]{2,8})\.on$/.exec(r.key)?.[1] ?? [] : [])));
    known = { countries, guests: value.get('local-content.guests') === true, games: new Set(value.get('local-content.on') === true && countries.size > 0 ? (Object.keys(LOCAL_DAILIES) as LocalDaily[]).filter((g) => { const n = value.get(`local-content.places.${LOCAL_DAILIES[g]}`); return typeof n === 'number' && n > 0; }) : []), at: Date.now() };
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
/** This server's own memory of it, also of a look-up that failed: while the shared cache or the database is away, nobody asks again for a minute. */
const OPEN_SECONDS = 60;
const OPEN_MS = 10_000;
/** How long one word of the shared cache is waited for. */
const CACHE_MS = 300;
const HERE_MS = 60_000;
const HERE_MOST = 5_000;
const here = new Map<string, { value: Promise<LocalToday>; until: number }>();
/** Another one when the guests' sets are, so a number is never older than they are. Says nothing of whose it is: the shared cache writes a key it could not read into the log. */
const todayKey = (userId: string, country: string, now = new Date()): string => `local-content:me:v1:${createHash('sha256').update(`${userId}|${country}|${now.toISOString().slice(0, 10)}${reserveVersion()}`).digest('hex').slice(0, 32)}`;

/** `due`: those of them that a campaign has for today. */
type Open = Partial<Record<LocalDaily, { places: number; soft: string[]; hard: string[]; due?: string[] }>>;
const openHere = new Map<string, { value: Promise<Open>; until: number }>();
/** What stands open for a country now, game by game. The same for all its players, so it is worked out once a minute for all servers together, and by each at most once a minute, also when that fails. */
export function openIn(country: string): Promise<Open> {
  const known = openHere.get(country);
  if (known && known.until > Date.now()) return known.value;
  const value = getOrLoadJsonOnce(`local-content:open:v1:${country}`, OPEN_SECONDS, () => withStatementTimeout(async (t) => {
    const rows = await (t as unknown as typeof sql)<Array<{ game: LocalDaily; places: number; soft: string[]; hard: string[]; due: string[] }>>`SELECT game, places, soft, hard, due FROM harness.local_open_now(${country})`;
    return Object.fromEntries(rows.map(({ game, ...r }) => [game, r])) as Open;
  }, OPEN_MS), { waitMs: OPEN_MS, answerMs: CACHE_MS });
  value.catch(() => undefined);
  openHere.set(country, { value, until: Date.now() + HERE_MS });
  return value;
}

/**
 * For one player, kept for ten minutes and never into the next day. Promises no more than the draw could give, but for a question
 * the game drops because another one of the day has the same answer; when it cannot be read, nothing.
 */
export async function localToday(user: { id: string; country: string | null } | undefined, now = new Date()): Promise<LocalToday> {
  const country = deskCountry(user?.country);
  if (!user || !country || !localCountryOn(country)) return NO_LOCAL_TODAY;
  const key = todayKey(user.id, country, now);
  const mine = here.get(key);
  const value = await (mine && mine.until > Date.now() ? mine.value : lookUp(key, user.id, country));
  // A game switched off since is off within a minute.
  return { ...value, games: Object.fromEntries(Object.entries(value.games).map(([game, n]) => [game, localQuestionsOn(game) ? n : 0])) as LocalToday['games'] };
}
/** What the guests' sets hold is not dealt to this player, so it is not promised either. */
const withoutReserved = (open: Open): Open => Object.fromEntries(Object.entries(open).map(([game, o]) => { const held = reservedNow(game); return [game, held.size ? { ...o, soft: o.soft.filter((id) => !held.has(id)), hard: o.hard.filter((id) => !held.has(id)) } : o]; }));
/** Asked once by this server while it is on its way, however many pages of the player ask meanwhile. */
function lookUp(key: string, userId: string, country: string): Promise<LocalToday> {
  const asked = (async () => {
    let value = NO_LOCAL_TODAY;
    try {
      const open = withoutReserved(await openIn(country));
      value = Object.keys(open).length === 0 ? NO_LOCAL_TODAY : await getOrLoadJson(key, TODAY_SECONDS, () => withStatementTimeout(async (t) => {
        const rows = await (t as unknown as typeof sql)<Array<{ game: LocalDaily; places: number }>>`SELECT * FROM harness.local_today(${userId}::uuid, ${sql.json(open as never)})`;
        return { country, games: { ...NO_LOCAL_TODAY.games, ...Object.fromEntries(rows.map((r) => [r.game, r.places])) } };
      }, DRAW_MS), CACHE_MS);
    } catch (error) {
      logger.warn({ err: error }, 'How many questions of the country a player gets today could not be read');
    }
    return value;
  })();
  if (here.size >= HERE_MOST) here.clear();
  here.set(key, { value: asked, until: Date.now() + HERE_MS });
  return asked;
}

/** A question for this player, as one of the bank. `version`: harness.local_parts, all of it as it is now. */
export interface LocalRow { row: QuestionContentRow; version: string }
/** As the database gives it; one made for a country alone says so in the place of its category. */
export const localRow = ({ version, for_one_country: own, ...row }: QuestionContentRow & { version: string; for_one_country: boolean }): LocalRow => ({ version, row: { ...row, category_id: row.category_id ?? '', category_name: own ? CATEGORY : row.category_name } as QuestionContentRow });

/**
 * `have`: what is in the set already. `hard`: the set has a hard one, so a hard local one makes the day no harder; without it one
 * comes every third day at most. `choose` gets what this player may have, more than the `places` there are, and says which ids it
 * took. Null when there is nothing (left) for this player, or it cannot be read: the daily goes on without.
 */
export async function drawLocal<T>(userId: string, game: string, { have = [], hard = false }: { have?: string[]; hard?: boolean }, choose: (found: LocalRow[], places: number) => { took: string[]; set: T }): Promise<T | null> {
  if (!localQuestionsOn(game)) return null;
  try {
    // One transaction, and the question comes whole out of the statement that asked whether it is open.
    const drawn = await withStatementTimeout(async (t) => {
      const tx = t as unknown as typeof sql;
      const found = await tx<Array<QuestionContentRow & { places: number; on_shelf: boolean; version: string; for_one_country: boolean }>>`
        SELECT * FROM harness.local_draw(${userId}::uuid, ${game}, ${sql.array(have)}::uuid[], ${hard})`;
      if (!found.length) return null;
      const { took, set } = choose(found.map(({ places: _places, on_shelf: _shelf, ...row }) => localRow(row)), found[0]!.places);
      if (!took.length) return null;
      await tx`SELECT harness.local_took(${userId}::uuid, ${game}, ${sql.array(took)}::uuid[])`;
      return set;
    }, DRAW_MS);
    // The home page tells what is in the set now, not what might have been.
    if (drawn !== null) {
      const keys = Object.values(DESK_COUNTRIES).map((country) => todayKey(userId, country));
      for (const key of keys) here.delete(key);
      void deleteJsonCacheKeys(keys).catch(() => undefined);
    }
    return drawn;
  } catch (error) {
    logger.warn({ err: error, game }, 'Local questions could not be drawn; the daily goes on without');
    return null;
  }
}

/**
 * Pure. The set with local questions in it, at most `places`: each takes the place of one that asks the same (`keysOf`), else of
 * one of its level, else of the last one. `among`: only so many of the first places are played. `spares`: which one it was. No
 * answer is there twice, neither in the set nor when a spare stands in for one of them.
 */
export function withLocal<T extends { row: { difficulty: string } }>(set: readonly T[], found: readonly T[], { places, keysOf = () => [], same = () => false, among = set.length }: { places: number; keysOf?: (item: T) => readonly string[]; /** What the keys alone do not tell. */ same?: (a: T, b: T) => boolean; among?: number }): { dealt: T[]; spares: Map<T, T> } {
  const dealt = [...set];
  const spares = new Map<T, T>();
  for (const item of found) {
    if (spares.size >= places) break;
    const keys = new Set(keysOf(item));
    const asksSame = (x: T) => keysOf(x).some((k) => keys.has(k)) || same(x, item);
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
export interface DeskItem { id: string; desk: true; version?: string; /** Of a guests' set: whose it is. */ country?: string; spare: { id: string } }
export const isDeskItem = (item: unknown): item is DeskItem => (item as { desk?: unknown } | null)?.desk === true;

/** Whether a kept local question may still be opened: as it was prepared, for this player. What cannot be read is a no. */
export async function mayStillPlay(tx: TransactionSql, userId: string, game: string, { id: questionId, version }: DeskItem): Promise<boolean> {
  try {
    return await tx.savepoint(async (sp) => {
      const [row] = await (sp as unknown as typeof sql)<Array<{ yes: boolean }>>`SELECT harness.local_plays(${userId}::uuid, ${game}, ${questionId}::uuid, ${version ?? null}) AS yes`;
      return row?.yes === true;
    }) as boolean;
  } catch (error) {
    logger.warn({ err: error, game, questionId }, 'Whether a local question may still be played could not be read; the player gets another one');
    return false;
  }
}
