import type { sql } from '../../db/index.js';
import type { RepeatsSummary } from './harness.repeats.js';

// The counter (harness.repeats.ts) goes by words and misses a fact told in quite different ones. So every Monday HQ's line has
// an agent read 100 random new questions beside the nearest of the bank (job kind repeat_sample, in the repository of the agents).

type Db = typeof sql;

/** `week`: its Monday. `read`: how many it gave a usable answer about. */
export interface RepeatSample { week: string; read: number; repeats: number }

/** Fewer say nothing about a week. */
const ENOUGH = 50;

/** The last week that is read to the end, if it is not older than two weeks. */
export async function readRepeatSample(tx: Db, today: string): Promise<RepeatSample | null> {
  const [row] = await tx<RepeatSample[]>`
    SELECT input ->> 'week' AS week, sum((result ->> 'read')::int)::int AS read, sum(jsonb_array_length(result -> 'repeats'))::int AS repeats
      FROM harness.jobs
     WHERE kind = 'repeat_sample' AND created_at > ${today}::date - interval '15 days'
     GROUP BY 1
    HAVING bool_and(status IN ('done', 'failed')) AND sum((result ->> 'read')::int) >= ${ENOUGH}
     ORDER BY 1 DESC LIMIT 1`;
  return row ?? null;
}

const pct = (part: number, of: number) => Math.round((part / of) * 1000) / 10;
/** From here HQ speaks of repeats, and from there in red: of either number. */
const SAY = 5;
const RED = 15;

/** Pure: what HQ says of repeats, with both numbers side by side; null when neither is worth a word. */
export function repeatsWords(counted: RepeatsSummary | undefined, sample: RepeatSample | null | undefined): { level: 'red' | 'orange'; text: string } | null {
  const c = counted && counted.checked >= 10 ? counted : null;
  const read = sample ? pct(sample.repeats, sample.read) : 0;
  const worst = Math.max(c?.ratePct ?? 0, read);
  if (worst < SAY) return null;
  const words = [
    c && `${c.ratePct}% of new questions in ${c.windowDays} days (${c.likelyRepeats} of ${c.checked}) look like repeats of the bank by their words`,
    sample && `of ${sample.read} random new ones that an agent read in the week of ${sample.week}, ${sample.repeats} repeat an older one`,
  ].filter((w): w is string => Boolean(w)).join('; ');
  return { level: worst >= RED ? 'red' : 'orange', text: `${words[0]!.toUpperCase()}${words.slice(1)} (goal under 1%)` };
}
