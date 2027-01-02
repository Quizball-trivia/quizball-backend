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
/** From here the counter's number is an alarm, and from there both are red. */
const COUNTED = 5;
const RED = 15;
/**
 * The reading itself calls some 4 of 100 good questions a repeat (measured on 100). From 10 % on, and with 80 read, a week without
 * any repeat would ring less than once in a hundred; from 5 % on it was one in three.
 */
const FALSE_OF_100 = 4;
const SAMPLED = 10;
const READ = 80;

/** Pure: both numbers side by side, as far as they are known. HQ shows it also when nothing is wrong. */
export function repeatsSaid(counted: RepeatsSummary | null | undefined, sample: RepeatSample | null | undefined): string | null {
  const words = [
    counted && counted.checked >= 10 && `${counted.ratePct}% of new questions in ${counted.windowDays} days (${counted.likelyRepeats} of ${counted.checked}) look like repeats of the bank by their words`,
    sample && `of ${sample.read} random new ones that an agent read in the week of ${sample.week}, it calls ${sample.repeats} a repeat of an older one (about ${FALSE_OF_100} of 100 are false)`,
  ].filter((w): w is string => Boolean(w)).join('; ');
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}. The goal is under 1%` : null;
}

/** Pure: whether either number is an alarm. */
export function repeatsLevel(counted: RepeatsSummary | null | undefined, sample: RepeatSample | null | undefined): 'red' | 'orange' | null {
  const byWords = counted && counted.checked >= 10 && counted.ratePct >= COUNTED ? counted.ratePct : 0;
  const read = sample && sample.read >= READ ? pct(sample.repeats, sample.read) : 0;
  const worst = Math.max(byWords, read >= SAMPLED ? read : 0);
  return worst >= RED ? 'red' : worst > 0 ? 'orange' : null;
}
