import type { sql } from '../../db/index.js';
import type { RepeatsSummary } from './harness.repeats.js';

// The counter (harness.repeats.ts) goes by words and misses a fact told in quite different ones. So every Monday HQ's line has
// an agent read 100 random new questions beside the nearest of the bank (job kind repeat_sample, in the repository of the agents).

type Db = typeof sql;

/**
 * `week`: its Monday. `read`: how many of the games' questions it gave a usable answer about, `repeats`: how many of these repeat another
 * question of the games and are both still there. Those of the quiz pages no game ever asks: `pages` has them apart, for the page alone.
 */
export interface RepeatSample { week: string; read: number; repeats: number; pages?: { read: number; repeats: number }; /** Some of them, the new one first. */ pairs?: Array<[string, string]> }

/** Fewer say nothing about a week. */
const ENOUGH = 50;
/** So many pairs are named in the alarm. */
const SHOWN = 3;

/** The last week that is read to the end, if it is not older than two weeks. */
export async function readRepeatSample(tx: Db, today: string): Promise<RepeatSample | null> {
  const inGames = (q: ReturnType<Db>) => tx`(${q}.ranked_eligible OR ${q}.visibility = 'local')`;
  const [row] = await tx<Array<{ week: string; read: number; repeats: number; pages_read: number; pages_repeats: number; pairs: Array<Array<[string, string]> | null> }>>`
    SELECT j.input ->> 'week' AS week, sum(greatest(0, (j.result ->> 'read')::int - i.pages))::int AS read, sum(r.games)::int AS repeats, sum(i.pages)::int AS pages_read, sum(r.pages)::int AS pages_repeats, jsonb_agg(r.pairs) AS pairs
      FROM harness.jobs j
      CROSS JOIN LATERAL (SELECT (count(*) FILTER (WHERE NOT ${inGames(tx`q`)}))::int AS pages FROM jsonb_array_elements_text(j.input -> 'items') AS x(id) JOIN questions q ON q.id = x.id::uuid WHERE j.status = 'done') i
      CROSS JOIN LATERAL (
        SELECT (count(*) FILTER (WHERE b.games))::int AS games, (count(*) FILTER (WHERE NOT b.games))::int AS pages, jsonb_agg(jsonb_build_array(b.prompt, b.older)) FILTER (WHERE b.games) AS pairs
          FROM (SELECT q.prompt ->> 'en' AS prompt, t.prompt ->> 'en' AS older, ${inGames(tx`q`)} AND ${inGames(tx`t`)} AS games
                  FROM jsonb_array_elements(j.result -> 'repeats') x JOIN questions q ON q.id = (x ->> 'id')::uuid AND q.status = 'published' JOIN questions t ON t.id = (x ->> 'twin')::uuid AND t.status = 'published') b) r
     WHERE j.kind = 'repeat_sample' AND j.created_at > ${today}::date - interval '15 days'
     GROUP BY 1
    HAVING bool_and(j.status IN ('done', 'failed')) AND sum((j.result ->> 'read')::int) >= ${ENOUGH}
     ORDER BY 1 DESC LIMIT 1`;
  if (!row) return null;
  return { week: row.week, read: row.read, repeats: row.repeats, pages: { read: row.pages_read, repeats: row.pages_repeats }, pairs: row.pairs.flatMap((p) => p ?? []).slice(0, SHOWN) };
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

/** Pure: both numbers of the games side by side, as far as they are known. */
export function repeatsInGames(counted: RepeatsSummary | null | undefined, sample: RepeatSample | null | undefined): string | null {
  const words = [
    counted && counted.checked >= 10 && `${counted.ratePct}% of new questions in ${counted.windowDays} days (${counted.likelyRepeats} of ${counted.checked}) look like repeats of the bank by their words`,
    sample && `of ${sample.read} random new ones that an agent read in the week of ${sample.week}, it calls ${sample.repeats} a repeat of an older one (about ${FALSE_OF_100} of 100 are false)`,
  ].filter((w): w is string => Boolean(w)).join('; ');
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}. The goal is under 1%` : null;
}

/** Pure: what HQ shows also when nothing is wrong: the games in one line and the quiz pages in another, so that neither hides the other. */
export function repeatsSaid(counted: RepeatsSummary | null | undefined, sample: RepeatSample | null | undefined): string | null {
  const [games, c, s] = [repeatsInGames(counted, sample), counted?.pages, sample?.pages];
  const pages = [
    c && c.checked >= 10 && `${c.ratePct}% of the new ones (${c.likelyRepeats} of ${c.checked}) look like repeats of the bank by their words`,
    s && s.read > 0 && `of ${s.read} that the agent read it calls ${s.repeats} a repeat`,
  ].filter((w): w is string => Boolean(w)).join('; ');
  return [games && `In the games: ${games}`, pages && `On the quiz pages, which no game asks: ${pages}`].filter(Boolean).join('\n') || null;
}

/** Pure: whether either number is an alarm. The quiz pages ring none. */
export function repeatsLevel(counted: RepeatsSummary | null | undefined, sample: RepeatSample | null | undefined): 'red' | 'orange' | null {
  const byWords = counted && counted.checked >= 10 && counted.ratePct >= COUNTED ? counted.ratePct : 0;
  const read = sample && sample.read >= READ ? pct(sample.repeats, sample.read) : 0;
  const worst = Math.max(byWords, read >= SAMPLED ? read : 0);
  return worst >= RED ? 'red' : worst > 0 ? 'orange' : null;
}

/** Pure: what to do about the alarm, with some of the pairs: those the agent read, else those the counter found. */
export function repeatsTodo(counted: RepeatsSummary | null | undefined, sample: RepeatSample | null | undefined): string {
  const pairs = sample?.pairs?.length ? sample.pairs : (counted?.topPairs ?? []).slice(0, SHOWN).map((p): [string, string] => [p.prompt, p.twinPrompt]);
  const named = pairs.map(([now, older]) => `“${now}” repeats “${older}”`).join('; ');
  return `What to do: open the newer one of each pair in HQ → Content and press “Take out”. When most are of one category, that category is full: order other facts for it${named ? `. For example ${named}` : ''}`;
}
