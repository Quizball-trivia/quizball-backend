import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { jobCauses } from './harness.job-causes.js';

// A question whose step broke off (the program crashed, took too long or gave no readable answer) was judged by nobody.
// It goes through that step again: by itself up to three times, or when a person presses "Check again".

const HOUR_MS = 3_600_000;
/** Of HQ's own tries; after them the question waits for a person. */
export const MOST_TRIES = 3;
const AT_ONCE = 10;

type Tx = typeof sql;
interface Stuck { id: string; version: number; last_issues: unknown }

/** The quality judge asks for the fact check himself, when he passes the question. */
const CHECKS = [{ kind: 'quality_judge', agent_slug: 'quality-judge' }];
/** The step that broke off, as harness.job_gave_up() wrote it; null: the question is here for another reason. */
export function brokenStep(issues: unknown): string | null {
  const first = Array.isArray(issues) ? (issues[0] as { code?: unknown; path?: unknown } | undefined) : undefined;
  return first?.code === 'job-failed' && typeof first.path === 'string' ? first.path : null;
}
/** Pure: true when the item escalated because writer provenance was unknown (Point 4: never passes through plain Approve). */
export function hasUnknownWriter(issues: unknown): boolean {
  return Array.isArray(issues) && issues.some((i) => (i as { code?: unknown } | undefined)?.code === 'unknown-writer');
}
type Job = { kind: string; agent_slug: string; input?: Record<string, unknown> };
/**
 * Pure: where a question goes to have that step done again, with what the broken job was told (`input`): the objections a
 * rewrite answers, the languages already accepted, the number of the attempt. Null: a rewrite nobody knows the reason of
 * cannot be repeated; the text as it stands was turned down.
 */
export function wayBack(step: string | null, input: Record<string, unknown> | null): { to: string; issues: unknown[]; jobs: Job[] } | null {
  const issues = Array.isArray(input?.issues) ? input.issues : [];
  if (step === 'make') return input ? { to: 'draft', issues, jobs: [{ kind: 'make', agent_slug: 'question-maker', input }] } : null;
  if (step === 'localize') return { to: 'verified', issues, jobs: [{ kind: 'localize', agent_slug: 'localizer', input: input ?? { attempt: 1 } }] };
  if (step === 'locale_check') return { to: 'localized', issues, jobs: [{ kind: 'locale_check', agent_slug: 'locale-checker', input: input ?? { attempt: 1 } }] };
  return { to: 'validated', issues: [], jobs: CHECKS };
}

/** Pure: the languages of the question were still being written/read, or writer provenance was unknown: nobody may pass over that by plain Approve. */
export const languagesOpen = (issues: unknown): boolean =>
  ['localize', 'locale_check'].includes(brokenStep(issues) ?? '') || hasUnknownWriter(issues);

/**
 * The languages of a question nobody has read to the end, whatever was tried after that (a rewrite that broke off leaves
 * the old text): the step its newest translating job left open. An escalation due to unknown writer provenance also keeps
 * languages open and requires a fresh `localize` so a real writer is recorded before reading.
 */
export async function openLanguages(tx: Tx, itemId: string): Promise<string | null> {
  const [last] = await tx<Array<{ kind: string; status: string; unknown_writer: boolean }>>`
    SELECT kind, status, coalesce(result ->> 'unknown_writer' = 'true', false) AS unknown_writer
      FROM harness.jobs WHERE item_id = ${itemId} AND kind IN ('localize', 'locale_check')
     ORDER BY created_at DESC, item_version DESC LIMIT 1`;
  if (!last) return null;
  if (last.unknown_writer) return 'localize';
  return last.status !== 'done' ? last.kind : null;
}

/**
 * Sends one stuck question back to its step; null when it moved meanwhile or its step cannot be repeated. `pressed`: the
 * button a person used. `step`: another one than the last that broke off.
 * Point 7: when `preserveReadings` is false (switch OFF), runs the exact base query and transition behaviour.
 */
export async function sendAgain(tx: Tx, item: Stuck, by: string, pressed: 'again' | 'approve' = 'again', step?: string | null, preserveReadings = false): Promise<string | null> {
  const unknownWriter = preserveReadings && hasUnknownWriter(item.last_issues);
  const resolvedStep = step !== undefined ? step : (unknownWriter ? 'localize' : brokenStep(item.last_issues));
  // Point 4: unknown writer must re-translate cleanly (fresh attempt: 1) so actual writer provenance is recorded.
  const freshLocalize = unknownWriter || (preserveReadings && pressed === 'approve' && resolvedStep === 'localize' && (await openLanguages(tx, item.id)) === 'localize' && brokenStep(item.last_issues) !== 'localize');
  const [broken] = resolvedStep && !freshLocalize
    ? (preserveReadings
        ? await tx<Array<{ input: Record<string, unknown>; result: unknown; item_version: number | null }>>`
            SELECT input, result, item_version FROM harness.jobs WHERE item_id = ${item.id} AND kind = ${resolvedStep} AND status IN ('failed', 'cancelled') ORDER BY created_at DESC, item_version DESC LIMIT 1`
        : await tx<Array<{ input: Record<string, unknown>; result?: unknown; item_version?: number | null }>>`
            SELECT input FROM harness.jobs WHERE item_id = ${item.id} AND kind = ${resolvedStep} AND status = 'failed' ORDER BY finished_at DESC NULLS LAST LIMIT 1`)
    : [];
  const way = wayBack(resolvedStep, freshLocalize ? { attempt: 1 } : (broken?.input ?? null));
  if (!way) return null;
  const moved = await tx<Array<{ version: number }>>`SELECT version FROM harness.transition(${item.id}, 'escalated', ${item.version}, ${way.to}, ${tx.json({ last_issues: way.issues } as never)}, ${tx.json(way.jobs as never)})`;
  if (moved.length !== 1) return null;
  // The giving up is the one step between the two versions, so the text is the same: what was read of it is not asked again (only while second reader is ON).
  if (preserveReadings && resolvedStep === 'locale_check' && broken?.item_version === item.version - 1) {
    const version = moved[0]!.version;
    await tx`INSERT INTO harness.verdicts (item_id, job_id, item_version, agent_slug, kind, decision, score, issues, sources)
             SELECT item_id, job_id, ${version}, agent_slug, kind, decision, score, issues, sources FROM harness.verdicts
              WHERE item_id = ${item.id} AND item_version = ${broken.item_version} AND kind = 'locale' ON CONFLICT DO NOTHING`;
    if (broken.result) await tx`UPDATE harness.jobs SET result = ${tx.json(broken.result as never)} WHERE item_id = ${item.id} AND item_version = ${version} AND kind = 'locale_check' AND status = 'queued'`;
  }
  const message = `${by}: ${pressed === 'approve' ? 'approved, its languages are read first' : 'check again'}`;
  await tx`INSERT INTO harness.events (type, message, item_id, data) VALUES ('editor', ${message}, ${item.id}, ${tx.json({ action: pressed, by, step: resolvedStep })})`;
  return way.to;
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
           -- A rewrite needs the objections it was to answer: they are in its broken job.
           AND (i.last_issues -> 0 ->> 'path' <> 'make' OR EXISTS (SELECT 1 FROM harness.jobs j WHERE j.item_id = i.id AND j.kind = 'make' AND j.status = 'failed'))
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
  await jobCauses.forgetOld().catch((err: unknown) => logger.warn({ err }, 'Old job logs were not thrown away'));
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
