import { sql, type TransactionSql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import type { RoomSeatRow } from './room.repo.js';
import type { RoomGameId } from './room.types.js';

/**
 * How players answer each private question: an estimate made once when the question was added (scripts/seed-item-crowd.ts)
 * and the real answers of finished matches, which outweigh the estimate as they come in. Only computer players' play is
 * decided from it; it says which option is right, so it never reaches a client.
 */

/** One seat's own first answer to a question (the option picked), or how far off its typed number was (a share of the true value). */
export type SeatItemAnswer = { seat: number; itemId: string } & ({ pick: number } | { off: number });

export interface ItemCrowd {
  itemId: string;
  difficulty: string | null;
  /** Share picking each option; null when never estimated and nobody has answered. */
  options: number[] | null;
  guess: { error: number; bias: number } | null;
}

/** The estimate counts as this many real answers. */
export const ESTIMATE_WEIGHT = 25;

export function blendCrowd(row: { expected: number[] | null; picks: number[] | null; guess_error: number | null; guess_bias: number | null; guesses: number; off_sum: number; bias_sum: number; sq_sum?: number }): Pick<ItemCrowd, 'options' | 'guess'> {
  const picks = row.picks ?? [0, 0, 0, 0];
  const answered = picks.reduce((a, b) => a + b, 0);
  const estimate = row.expected && row.expected.length === 4 ? row.expected : null;
  const base = estimate ?? [25, 25, 25, 25];
  const total = base.reduce((a, b) => a + b, 0);
  const options = estimate || answered >= ESTIMATE_WEIGHT
    ? base.map((share, i) => (ESTIMATE_WEIGHT * (share / total) + picks[i]) / (ESTIMATE_WEIGHT + answered))
    : null;
  // Real guesses: their lean, and their typical miss around it (0.674 of the spread, as `guessNumber` reads it).
  const lean = row.guesses > 0 ? row.bias_sum / row.guesses : 0;
  const spread = row.guesses > 0 ? 0.674 * Math.sqrt(Math.max(0, (row.sq_sum ?? 0) / row.guesses - lean * lean)) : 0;
  const guess = row.guess_error !== null
    ? { error: (ESTIMATE_WEIGHT * row.guess_error + row.guesses * spread) / (ESTIMATE_WEIGHT + row.guesses), bias: (ESTIMATE_WEIGHT * (row.guess_bias ?? 0) + row.bias_sum) / (ESTIMATE_WEIGHT + row.guesses) }
    : row.guesses >= ESTIMATE_WEIGHT ? { error: spread, bias: lean } : null;
  return { options, guess };
}

/** The crowd on these questions; an empty map when it can't be read (the caller falls back to ordinary play). */
export async function itemCrowds(game: RoomGameId, itemIds: readonly string[]): Promise<Map<string, ItemCrowd>> {
  try {
    const rows = await sql<Array<Parameters<typeof blendCrowd>[0] & { item_id: string; difficulty: string | null }>>`
      SELECT i.item_id, i.difficulty, c.expected, c.picks, c.guess_error, c.guess_bias, coalesce(c.guesses, 0) AS guesses, coalesce(c.off_sum, 0) AS off_sum, coalesce(c.bias_sum, 0) AS bias_sum, coalesce(c.sq_sum, 0) AS sq_sum
      FROM room_pool i LEFT JOIN room_item_crowd c ON c.game = i.game AND c.item_id = i.item_id
      WHERE i.game = ${game} AND i.item_id = ANY(${[...itemIds]}::text[])`;
    return new Map(rows.map((r) => [r.item_id, { itemId: r.item_id, difficulty: r.difficulty, ...blendCrowd(r) }]));
  } catch (error) {
    logger.warn({ err: error, game }, 'Question crowd unavailable');
    return new Map();
  }
}

/** Adds a finished match's answers (signed-in and guest humans), in the caller's transaction. Best effort: never fails it. */
export async function recordItemAnswers(tx: TransactionSql, matchId: string, game: RoomGameId, seats: readonly RoomSeatRow[], answers: readonly SeatItemAnswer[]): Promise<void> {
  const humans = new Set(seats.filter((s) => s.admitted && s.seat !== null && !s.is_ai).map((s) => s.seat!));
  const byItem = new Map<string, { picks: number[]; guesses: number; off: number; bias: number; sq: number }>();
  for (const a of answers) {
    if (!humans.has(a.seat)) continue;
    const row = byItem.get(a.itemId) ?? { picks: [0, 0, 0, 0], guesses: 0, off: 0, bias: 0, sq: 0 };
    if ('pick' in a) { if (a.pick in row.picks) row.picks[a.pick] += 1; } else { const signed = Math.max(-1, Math.min(1, a.off)); row.guesses += 1; row.off += Math.abs(signed); row.bias += signed; row.sq += signed * signed; }
    byItem.set(a.itemId, row);
  }
  if (byItem.size === 0) return;
  // One order for every match, so two ending at once never wait on each other in a circle.
  const rows = [...byItem].sort(([a], [b]) => (a < b ? -1 : 1));
  const pick = (i: number) => rows.map(([, r]) => r.picks[i]);
  try {
    await tx.savepoint(async (savepoint) => {
      await (savepoint as unknown as typeof sql)`
        INSERT INTO room_item_crowd AS c (game, item_id, picks, guesses, off_sum, bias_sum, sq_sum)
        SELECT ${game}, r.item_id, ARRAY[r.a, r.b, r.c, r.d], r.guesses, r.off, r.bias, r.sq
        FROM unnest(${rows.map(([id]) => id)}::text[], ${pick(0)}::int[], ${pick(1)}::int[], ${pick(2)}::int[], ${pick(3)}::int[],
          ${rows.map(([, r]) => r.guesses)}::int[], ${rows.map(([, r]) => r.off)}::float8[], ${rows.map(([, r]) => r.bias)}::float8[], ${rows.map(([, r]) => r.sq)}::float8[]) WITH ORDINALITY AS r(item_id, a, b, c, d, guesses, off, bias, sq, n)
        ORDER BY r.n
        ON CONFLICT (game, item_id) DO UPDATE SET
          picks = ARRAY[c.picks[1] + EXCLUDED.picks[1], c.picks[2] + EXCLUDED.picks[2], c.picks[3] + EXCLUDED.picks[3], c.picks[4] + EXCLUDED.picks[4]],
          guesses = c.guesses + EXCLUDED.guesses, off_sum = c.off_sum + EXCLUDED.off_sum, bias_sum = c.bias_sum + EXCLUDED.bias_sum, sq_sum = c.sq_sum + EXCLUDED.sq_sum, updated_at = now()`;
    });
  } catch (error) {
    logger.warn({ err: error, matchId }, 'Question answers not recorded');
  }
}
