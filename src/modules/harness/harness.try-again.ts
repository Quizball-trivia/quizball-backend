import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';

// A question whose step broke off (the program crashed, took too long or gave no readable answer) was judged by nobody.
// It goes through that step again: by itself up to three times, or when a person presses "Check again".

const HOUR_MS = 3_600_000;
/** Of HQ's own tries; after them the question waits for a person. */
export const MOST_TRIES = 3;
const AT_ONCE = 10;

type Tx = typeof sql;
interface Stuck { id: string; version: number; last_issues: unknown }

const CHECKS = [{ kind: 'fact_check', agent_slug: 'fact-checker' }, { kind: 'quality_judge', agent_slug: 'quality-judge' }];
/** The step that broke off, as harness.job_gave_up() wrote it; null: the question is here for another reason. */
export function brokenStep(issues: unknown): string | null {
  const first = Array.isArray(issues) ? (issues[0] as { code?: unknown; path?: unknown } | undefined) : undefined;
  return first?.code === 'job-failed' && typeof first.path === 'string' ? first.path : null;
}
/** Pure: where a question goes to have that step done again. Unknown: both checks, which lead to every later step. */
export function wayBack(step: string | null): { to: string; jobs: Array<{ kind: string; agent_slug: string; input?: { attempt: number } }> } {
  if (step === 'localize') return { to: 'verified', jobs: [{ kind: 'localize', agent_slug: 'localizer', input: { attempt: 1 } }] };
  if (step === 'locale_check') return { to: 'localized', jobs: [{ kind: 'locale_check', agent_slug: 'locale-checker', input: { attempt: 1 } }] };
  return { to: 'validated', jobs: CHECKS };
}

/** Sends one stuck question back to its step; false when it moved meanwhile. */
export async function sendAgain(tx: Tx, item: Stuck, by: string): Promise<string | null> {
  const step = brokenStep(item.last_issues);
  const { to, jobs } = wayBack(step);
  const moved = await tx`SELECT id FROM harness.transition(${item.id}, 'escalated', ${item.version}, ${to}, ${tx.json({ last_issues: [] })}, ${tx.json(jobs as never)})`;
  if (moved.length !== 1) return null;
  await tx`INSERT INTO harness.events (type, message, item_id, data) VALUES ('editor', ${`${by}: check again`}, ${item.id}, ${tx.json({ action: 'again', by, step })})`;
  return to;
}

export const tryAgain = {
  /** Up to ten that broke off more than an hour ago, the oldest first. Answers how many went back. */
  async runDue(): Promise<number> {
    return sql.begin(async (t) => {
      const tx = t as unknown as Tx;
      // Paused: nothing new starts. Two servers at once: the second takes other questions.
      const items = await tx<Stuck[]>`
        SELECT i.id, i.version, i.last_issues FROM harness.items i
         WHERE i.stage = 'escalated' AND i.last_issues -> 0 ->> 'code' = 'job-failed' AND i.updated_at < now() - interval '1 hour'
           AND NOT (SELECT paused FROM harness.settings WHERE id)
           AND (SELECT count(*) FROM harness.events e WHERE e.item_id = i.id AND e.data ->> 'action' = 'again' AND e.data ->> 'by' = 'HQ') < ${MOST_TRIES}
         ORDER BY i.updated_at LIMIT ${AT_ONCE} FOR UPDATE OF i SKIP LOCKED`;
      let sent = 0;
      for (const item of items) if (await sendAgain(tx, item, 'HQ')) sent += 1;
      return sent;
    }) as Promise<number>;
  },
};

let timer: NodeJS.Timeout | undefined;
let running = false;
async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const sent = await tryAgain.runDue();
    if (sent) logger.info({ sent }, 'Questions whose check broke off go through it again');
  } catch (err) {
    logger.warn({ err }, 'Questions whose check broke off were not sent again');
  } finally {
    running = false;
  }
}

/** Production only, like the agents. */
export function startTryAgainLoop(): void {
  if (timer || config.NODE_ENV !== 'prod') return;
  timer = setInterval(() => void tick(), HOUR_MS);
  timer.unref();
  void tick();
}
export function stopTryAgainLoop(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
