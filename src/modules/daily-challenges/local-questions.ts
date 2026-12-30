import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout, type TransactionSql } from '../../db/index.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// A member's own share of a daily: questions made at the local desk for the player's country, checked, and called good by a
// person. They are not in the question bank. The database decides whether there are any and for whom (harness.local_desk_draw)
// and gives each to a player once.
//
// Whether anything is switched on at all stands in memory and is read by a timer: a player's request asks nobody. Not read
// yet, or not for a while, is off.

const DRAW_MS = 1_500;
const READ_EVERY_MS = 60_000;
const KEEP_MS = 5 * 60_000;
const CATEGORY = {
  en: 'Local football', es: 'Fútbol local', ka: 'ადგილობრივი ფეხბურთი', tr: 'Yerel futbol', ru: 'Местный футбол', pt: 'Futebol local', de: 'Lokaler Fußball', fr: 'Football local', el: 'Τοπικό ποδόσφαιρο',
  it: 'Calcio locale', id: 'Sepak bola lokal', ar: 'كرة القدم المحلية',
};

let known: { on: boolean; at: number } | null = null;
let timer: NodeJS.Timeout | null = null;

/** Whether some country gets questions of its own in Money Drop now. Memory only. */
export const localQuestionsOn = (now = Date.now()): boolean => known !== null && known.on && now - known.at < KEEP_MS;
export const forgetLocalSwitch = (): void => { known = null; };

/** What the timer does. Never called on a player's way. */
export async function readLocalSwitch(): Promise<void> {
  try {
    const [row] = await sql<Array<{ on: boolean }>>`
      SELECT count(*) FILTER (WHERE key = 'local-content.on' AND value = 'true'::jsonb) > 0
         AND count(*) FILTER (WHERE key ~ '^local-content[.]market[.][a-z]{2,8}[.]on$' AND value = 'true'::jsonb) > 0
         AND count(*) FILTER (WHERE key = 'local-content.places.money-drop' AND jsonb_typeof(value) = 'number' AND value > '0'::jsonb) > 0 AS on
        FROM harness.policies WHERE key LIKE 'local-content.%'`;
    known = { on: row?.on === true, at: Date.now() };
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

export interface LocalOption { id: string; text: Record<string, string>; is_correct: boolean }
export interface LocalQuestion { row: QuestionContentRow; payload: { type: 'mcq_single'; options: LocalOption[] } }

/** For Money Drop. Empty when there is nothing (left) for this player, or it cannot be read: the daily goes on without. */
export async function localMoneyDrop(userId: string): Promise<LocalQuestion[]> {
  if (!localQuestionsOn()) return [];
  try {
    const rows = await withStatementTimeout((tx) => (tx as unknown as typeof sql)<Array<{ id: string; difficulty: string; prompt: Record<string, string>; options: LocalOption[] }>>`
      SELECT id, difficulty, prompt, options FROM harness.local_desk_draw(${userId}::uuid)`, DRAW_MS);
    return rows.map(({ id, difficulty, prompt, options }) => {
      const payload = { type: 'mcq_single' as const, options };
      return { row: { id, category_id: '', difficulty, prompt, explanation: null, payload, category_name: CATEGORY } as unknown as QuestionContentRow, payload };
    });
  } catch (error) {
    logger.warn({ err: error, userId }, 'Local questions could not be drawn; Money Drop goes on without');
    return [];
  }
}

/** Pure. The set with the local questions in it: each takes the place of one of its level, or of the last one. `spares`: which one that was. */
export function withLocal<T extends { row: { difficulty: string } }>(set: readonly T[], local: readonly T[]): { dealt: T[]; spares: Map<T, T> } {
  const dealt = [...set];
  const spares = new Map<T, T>();
  for (const item of local) {
    const free = dealt.map((x, i) => ({ x, i })).filter(({ x }) => !local.includes(x));
    const place = free.find(({ x }) => x.row.difficulty === item.row.difficulty) ?? free[free.length - 1];
    if (!place) continue;
    spares.set(item, place.x);
    dealt[place.i] = item;
  }
  return { dealt, spares };
}

/** What a game that keeps its set for the day keeps beside a local question. Never sent to a browser. */
export interface DeskItem { id: string; desk: true; spare: { id: string } }
export const isDeskItem = (item: unknown): item is DeskItem => (item as { desk?: unknown } | null)?.desk === true;

/** Whether a kept local question may still be opened. What cannot be read is a no. */
export async function mayStillPlay(tx: TransactionSql, userId: string, questionId: string): Promise<boolean> {
  try {
    return await tx.savepoint(async (sp) => {
      const [row] = await (sp as unknown as typeof sql)<Array<{ yes: boolean }>>`SELECT harness.local_desk_plays(${userId}::uuid, ${questionId}::uuid) AS yes`;
      return row?.yes === true;
    }) as boolean;
  } catch (error) {
    logger.warn({ err: error, userId, questionId }, 'Whether a local question may still be played could not be read; the player gets another one');
    return false;
  }
}
