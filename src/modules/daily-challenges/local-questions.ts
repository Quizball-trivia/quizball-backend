import { logger } from '../../core/logger.js';
import { withStatementTimeout, type sql } from '../../db/index.js';
import { countryDailySwitches } from '../daily/daily.countries.settings.js';
import { playerMarkets } from '../markets/markets.service.js';
import type { QuestionContentRow } from './daily-challenges.types.js';

// A member's own share of a daily: questions made at the local desk for the player's country, checked, and called good by a
// person. They are not in the question bank. The database decides whether there are any (harness.local_desk_draw) and gives
// each to a player once. With the switches off nothing is asked and nothing changes.

const DRAW_MS = 1_500;
const CATEGORY = {
  en: 'Local football', es: 'Fútbol local', ka: 'ადგილობრივი ფეხბურთი', tr: 'Yerel futbol', ru: 'Местный футбол', pt: 'Futebol local', de: 'Lokaler Fußball', fr: 'Football local', el: 'Τοπικό ποδόσφαιρο',
  it: 'Calcio locale', id: 'Sepak bola lokal', ar: 'كرة القدم المحلية',
};

export interface LocalOption { id: string; text: Record<string, string>; is_correct: boolean }
export interface LocalQuestion { row: QuestionContentRow; payload: { type: 'mcq_single'; options: LocalOption[] } }

/** For Money Drop. Empty when anything is off, there is nothing left for this player, or it cannot be read: the daily goes on without. */
export async function localMoneyDrop(userId: string): Promise<LocalQuestion[]> {
  try {
    const { places, markets } = await countryDailySwitches.get();
    if (!places.get('moneyDrop') || markets.size === 0) return [];
    const [market] = await playerMarkets([userId]);
    if (!market || !markets.has(market)) return [];
    const rows = await withStatementTimeout((tx) => (tx as unknown as typeof sql)<Array<{ id: string; difficulty: string; prompt: Record<string, string>; options: LocalOption[] }>>`
      SELECT id, difficulty, prompt, options FROM harness.local_desk_draw(${userId}::uuid, ${market})`, DRAW_MS);
    return rows.map(({ id, difficulty, prompt, options }) => {
      const payload = { type: 'mcq_single' as const, options };
      return { row: { id, category_id: '', difficulty, prompt, explanation: null, payload, category_name: CATEGORY } as unknown as QuestionContentRow, payload };
    });
  } catch (error) {
    logger.warn({ err: error, userId }, 'Local questions could not be drawn; Money Drop goes on without');
    return [];
  }
}

/** Pure. The set with the local questions in it: each takes the place of one of its level, or of the last one. */
export function withLocal<T extends { row: { difficulty: string } }>(set: readonly T[], local: readonly T[]): T[] {
  const dealt = [...set];
  for (const item of local) {
    const free = dealt.map((x, i) => ({ x, i })).filter(({ x }) => !local.includes(x));
    const place = free.find(({ x }) => x.row.difficulty === item.row.difficulty) ?? free[free.length - 1];
    if (place) dealt[place.i] = item;
  }
  return dealt;
}
