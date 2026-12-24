import { z } from 'zod';
import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';

// HQ → Content → Live map → Answer checks: how each game decides that an answer is right, and what a person or an agent
// found when they read real answers one by one. Written by the check, read here.

const count = z.number().int().nonnegative();
const judged = z.object({ judged: count, wrong: count });
const state = z.enum(['open', 'fixing', 'staging', 'live']);
const share = z.number().min(0).max(100);
/** Of right answers typed in this alphabet, how many the game accepts: with the rules players have, and with the next ones. */
const alphabet = z.object({ alphabet: z.enum(['latin', 'georgian', 'russian', 'greek', 'arabic']), judged: count, live: share, next: share.nullable().default(null) });
const gameSchema = z.object({
  name: z.string(),
  boxes: z.array(z.string()).default([]),
  kind: z.enum(['typed', 'choice', 'number', 'none']),
  health: z.enum(['good', 'weak', 'bad', 'blind']),
  how: z.array(z.string()),
  numbers: z.object({ refused: judged.nullable(), accepted: judged.nullable(), unclear: count.default(0) }).nullable().default(null),
  keys: judged.extend({ doubtful: count.default(0) }).nullable().default(null),
  alphabets: z.array(alphabet).default([]),
  note: z.string().default(''),
  causes: z.array(z.object({ what: z.string(), fix: z.string(), state })).default([]),
  examples: z.array(z.object({ typed: z.string(), question: z.string().default(''), verdict: z.string().default(''), why: z.string().default('') })).default([]),
});
const causeSchema = z.object({ title: z.string(), where: z.string(), fix: z.string(), state });

export interface AnswerCheckRow { id: string; kind: 'game' | 'cause'; data: unknown; checked_at: Date }

/** Pure: the rows as the page shows them. A row that cannot be read is left out, and named in the log. */
export function checksOf(rows: readonly AnswerCheckRow[]) {
  const games: Array<z.infer<typeof gameSchema> & { id: string; checkedAt: string }> = [];
  const causes: Array<z.infer<typeof causeSchema>> = [];
  for (const row of rows) {
    const parsed = row.kind === 'game' ? gameSchema.safeParse(row.data) : causeSchema.safeParse(row.data);
    if (!parsed.success) logger.warn({ id: row.id, error: parsed.error.message }, 'An answer check cannot be read');
    else if (row.kind === 'game') games.push({ ...(parsed.data as z.infer<typeof gameSchema>), id: row.id, checkedAt: row.checked_at.toISOString() });
    else causes.push(parsed.data as z.infer<typeof causeSchema>);
  }
  return { checkedAt: games.map((g) => g.checkedAt).sort().at(-1) ?? null, games, causes };
}

export const answerChecks = async () =>
  checksOf(await sql<AnswerCheckRow[]>`SELECT id, kind, data, checked_at FROM harness.answer_checks ORDER BY kind, position, id LIMIT 300`);
