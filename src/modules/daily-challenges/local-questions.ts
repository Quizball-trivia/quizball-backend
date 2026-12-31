import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import type { QuestionContentRow } from './daily-challenges.types.js';
import { homeItemsRepo } from './home-items.repo.js';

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

let known: { games: ReadonlySet<LocalDaily>; at: number } | null = null;
let timer: NodeJS.Timeout | null = null;

/** Whether some country gets questions of its own in this daily now. Memory only. */
export const localQuestionsOn = (game: string, now = Date.now()): game is LocalDaily => known !== null && isLocalDaily(game) && known.games.has(game) && now - known.at < KEEP_MS;
export const forgetLocalSwitch = (): void => { known = null; };

/** What the timer does. Never called on a player's way. */
export async function readLocalSwitch(): Promise<void> {
  try {
    const rows = await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%'`;
    const value = new Map(rows.map((r) => [r.key, r.value]));
    const on = value.get('local-content.on') === true && rows.some((r) => /^local-content\.market\.[a-z]{2,8}\.on$/.test(r.key) && r.value === true);
    known = { games: new Set(on ? (Object.keys(LOCAL_DAILIES) as LocalDaily[]).filter((g) => { const n = value.get(`local-content.places.${LOCAL_DAILIES[g]}`); return typeof n === 'number' && n > 0; }) : []), at: Date.now() };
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

/** A question for this player, as one of the bank. `onShelf`: it stands on the local desk's own shelf, so the bank does not know its id. */
export interface LocalRow { row: QuestionContentRow; onShelf: boolean }

/**
 * `most`: how many of the set are played. `have`: what is in the set already. `hard`: the set has a hard one, so a hard local
 * one makes the day no harder; without it one comes every third day at most. Empty when there is nothing (left) for this player, or it
 * cannot be read: the daily goes on without.
 */
export async function drawLocal(userId: string, game: string, { most, have = [], hard = false }: { most: number; have?: string[]; hard?: boolean }): Promise<LocalRow[]> {
  if (!localQuestionsOn(game)) return [];
  try {
    const drawn = await withStatementTimeout((tx) => (tx as unknown as typeof sql)<Array<{ id: string; on_shelf: boolean; difficulty: string; prompt: Record<string, string> | null; options: unknown[] | null }>>`
      SELECT id, on_shelf, difficulty, prompt, options FROM harness.local_draw(${userId}::uuid, ${game}, ${most}::int, ${sql.array(have)}::uuid[], ${hard})`, DRAW_MS);
    const inBank = drawn.filter((d) => !d.on_shelf).map((d) => d.id);
    const rows = new Map((inBank.length ? await homeItemsRepo.listRows(inBank) : []).map((r) => [r.id, r]));
    return drawn.flatMap(({ id, on_shelf: onShelf, difficulty, prompt, options }): LocalRow[] => {
      if (onShelf) return [{ onShelf, row: { id, category_id: '', difficulty, prompt, explanation: null, payload: { type: 'mcq_single', options }, category_name: CATEGORY } as unknown as QuestionContentRow }];
      const row = rows.get(id);
      return row ? [{ onShelf, row: row.for_one_country ? { ...row, category_name: CATEGORY } : row }] : [];
    });
  } catch (error) {
    logger.warn({ err: error, userId, game }, 'Local questions could not be drawn; the daily goes on without');
    return [];
  }
}

/**
 * Pure. The set with the local questions in it: each takes the place of one that asks the same (`keysOf`), else of one of its
 * level, else of the last one. `among`: only so many of the first places are played. `spares`: which one it was.
 */
export function withLocal<T extends { row: { difficulty: string } }>(set: readonly T[], local: readonly T[], { keysOf = () => [], among = set.length }: { keysOf?: (item: T) => readonly string[]; among?: number } = {}): { dealt: T[]; spares: Map<T, T> } {
  const dealt = [...set];
  const spares = new Map<T, T>();
  for (const item of local) {
    const keys = new Set(keysOf(item));
    // Asked already by another of the country's own: one of them is enough.
    if (dealt.some((x) => local.includes(x) && keysOf(x).some((k) => keys.has(k)))) continue;
    const free = dealt.map((x, i) => ({ x, i })).filter(({ x }) => !local.includes(x));
    const twin = free.find(({ x }) => keysOf(x).some((k) => keys.has(k)));
    const played = free.filter(({ i }) => i < among);
    const place = twin ?? played.find(({ x }) => x.row.difficulty === item.row.difficulty) ?? played[played.length - 1];
    if (!place) continue;
    spares.set(item, place.x);
    dealt[place.i] = item;
  }
  return { dealt, spares };
}

/** What a game that keeps its set for the day keeps beside a local question. Gone before a browser sees the question (attempt.service's standIn). */
export interface DeskItem { id: string; desk: true; spare: { id: string } }
export const isDeskItem = (item: unknown): item is DeskItem => (item as { desk?: unknown } | null)?.desk === true;

/** Whether a kept local question may still be opened. What cannot be read is a no. */
export async function mayStillPlay(tx: TransactionSql, userId: string, game: string, questionId: string): Promise<boolean> {
  try {
    return await tx.savepoint(async (sp) => {
      const [row] = await (sp as unknown as typeof sql)<Array<{ yes: boolean }>>`SELECT harness.local_plays(${userId}::uuid, ${game}, ${questionId}::uuid) AS yes`;
      return row?.yes === true;
    }) as boolean;
  } catch (error) {
    logger.warn({ err: error, userId, game, questionId }, 'Whether a local question may still be played could not be read; the player gets another one');
    return false;
  }
}
