import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';

// QuizBall HQ data access (hq schema): who is acting in HQ, and the linked-guest day rollup.
// postgres.js returns timestamptz as Date and bigint as string.

type Ts = Date | string;

export interface MemberRow {
  id: string;
  slug: string;
  kind: 'human' | 'agent';
  user_id: string | null;
  name: string;
  title: string;
  avatar: string;
  color: string;
  description: string;
  instructions: string;
  model: string | null;
  tools: string[];
  autonomy: 'autonomous' | 'approval';
  runtime: 'hq' | 'question_agents' | 'bug_triage' | 'quiz_pages' | 'none';
  status: 'active' | 'paused' | 'archived';
  department: string;
  max_turns: number;
  tier: 'read' | 'act';
  is_founder: boolean;
  can_request_builds: boolean;
  role: 'agent' | 'director' | 'advisor';
  effort: string | null;
  daily_run_limit: number | null;
  max_run_cents: number | null;
  last_active_at: Ts | null;
  created_at: Ts;
  updated_at: Ts;
}

type Db = typeof sql;

// One batch re-rolls up to 4 days (~1.4-4.5 s on a synthetic production-sized rollup); 96 retained days take 24 batches.
const RECONCILE_MAX_DAYS = 4;
const RECONCILE_EVERY_MS = 60_000;
// Nothing was stale: today and yesterday are re-rolled by ensure_activity_days anyway, older days can wait.
const RECONCILE_IDLE_MS = 10 * 60_000;
let reconcileNextAt = 0;
let reconcileRunning: Promise<void> | null = null;
let reconcileStopped = false;

/**
 * Starts one hq.reconcile_linked_guest_days batch (rollup days computed before a guest linked to a member) unless one
 * is running or one started in the last minute on this replica (ten minutes after a batch that found nothing). Called
 * by the linked-guest worker. Returns the started batch, or null.
 */
export function reconcileLinkedGuestsInBackground(now: number = Date.now()): Promise<void> | null {
  if (reconcileStopped || reconcileRunning || now < reconcileNextAt) return null;
  reconcileNextAt = now + RECONCILE_EVERY_MS;
  const run: Promise<void> = hqRepo
    .reconcileLinkedGuestDays(RECONCILE_MAX_DAYS)
    .then(
      (days) => {
        if (days === 0) reconcileNextAt = now + RECONCILE_IDLE_MS;
      },
      (err: unknown) => {
        logger.warn({ err }, 'hq: linked-guest reconcile failed');
      }
    )
    .finally(() => {
      if (reconcileRunning === run) reconcileRunning = null;
    });
  reconcileRunning = run;
  return run;
}

/** Shutdown: starts no more batches and waits for the running one. */
export async function stopLinkedGuestReconcile(): Promise<void> {
  reconcileStopped = true;
  await reconcileRunning;
}

export const hqRepo = {
  async getMemberByUserId(userId: string): Promise<MemberRow | undefined> {
    const [row] = await sql<MemberRow[]>`SELECT * FROM hq.members WHERE user_id = ${userId}`;
    return row;
  },

  // Creates the hq.members row for a CMS user (idempotent) and returns it.
  async ensureHumanForUser(userId: string): Promise<MemberRow | undefined> {
    await sql`
      INSERT INTO hq.members (slug, kind, user_id, name, title, avatar, color, runtime)
      SELECT 'u-' || substr(replace(u.id::text, '-', ''), 1, 12), 'human', u.id,
             COALESCE(NULLIF(left(btrim(u.nickname), 80), ''), NULLIF(left(split_part(COALESCE(u.email, ''), '@', 1), 80), ''), 'Admin'),
             'Team', '🧑', 'slate', 'none'
      FROM public.users u WHERE u.id = ${userId}
      ON CONFLICT DO NOTHING
    `;
    return this.getMemberByUserId(userId);
  },

  /** One hq.reconcile_linked_guest_days batch in its own bounded transaction; returns the days it re-rolled. */
  async reconcileLinkedGuestDays(maxDays: number): Promise<number> {
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SET LOCAL statement_timeout = '15s'`;
      const [row] = await tx<{ n: number }[]>`SELECT hq.reconcile_linked_guest_days(${maxDays}::int) AS n`;
      return row?.n ?? 0;
    }) as Promise<number>;
  },
};
