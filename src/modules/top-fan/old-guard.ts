import { sql, type TransactionSql } from '../../db/index.js';
import { BADGE_BY_KEY, badgesProjecting } from '../badges/badges.definitions.js';
import { badgesRepo } from '../badges/badges.repo.js';
import { getProgressionFromTotalXp, xpRequiredForLevel } from '../progression/progression.logic.js';

/**
 * Old Guard: "legacy level 20+ before Season 3 (the frozen 'Career' record, P2)" (IDENTITY-AND-COLLECTION.md #48;
 * BACKEND-COMPLETION-PLAN.md W5: "Old Guard = legacy level ≥ 20 at cutover (derived once)"). Not a derived badge:
 * users.total_xp keeps moving after the cutover (classic dailies, Tic Tac Toe, Guess the Goal, and admin edits that
 * write no XP event), so neither a live read nor a rebuild from user_xp_events gives the level at an earlier instant.
 * The snapshot IS the cutover: the first --apply, in one statement, pins the cutover as the database's own transaction
 * time (old_guard_cutover) and copies the total_xp of every member who is an earner and at level 20+ at that instant
 * into old_guard_frozen_xp. No past instant is ever accepted. An optional planned instant only guards the run (refused
 * unless the database clock is within the guard of it); it is never stored. Every later run (resume, rerun) reads only
 * the frozen values. No existing snapshot froze legacy XP (SEASON3_LEGACY_SNAPSHOT_UNTIL covers the Classics only).
 * Grants: one receipt per member (old_guard_receipts), each in its own transaction under the member's row lock; a
 * member banned or deleted since the freeze is skipped at delivery. A rerun writes nothing.
 */

export const OLD_GUARD_LEVEL = 20;
export const OLD_GUARD_SOURCE = 'old_guard';
/** Default guard around a planned cutover instant (--cutover): the freeze runs only this close to it. */
export const CUTOVER_GUARD_MINUTES = 15;

/** Total legacy XP at which `level` is reached. */
export function xpToReachLevel(level: number): number {
  let xp = 0;
  for (let l = 1; l < level; l += 1) xp += xpRequiredForLevel(l);
  return xp;
}

const db = (q: TransactionSql | typeof sql) => q as unknown as typeof sql;

export type OldGuardRefusal = 'outside_guard' | 'bad_guard' | 'badges_off' | 'tables_missing';
export class OldGuardRefused extends Error {
  constructor(readonly reason: OldGuardRefusal, message: string) {
    super(message);
  }
}

export interface OldGuardOptions {
  apply: boolean;
  /** Optional guard: the freeze is refused unless the database clock is within guardMinutes of this instant. */
  plannedCutover?: Date;
  guardMinutes?: number;
  /** Grant only these members (tests); the freeze always covers everyone. */
  userIds?: readonly string[];
  beforeGrant?: (userId: string) => Promise<void>;
}

export interface OldGuardReport {
  /** The pinned cutover (null: nothing is frozen yet). */
  cutover: string | null;
  /** The database clock when this run read it. */
  dbNow: string;
  apply: boolean;
  /** True: nothing is frozen yet and the counts come from live XP now (a preview, not the snapshot). */
  preview: boolean;
  /** Members frozen by this run (it pinned the cutover). */
  frozenNow: number;
  qualifying: number;
  alreadyGranted: number;
  granted: number;
  skipped: number;
  levels: Record<string, number>;
}

const BATCH = 500;
const band = (level: number) => (level >= 50 ? '50+' : level >= 30 ? '30-49' : '20-29');

/** One member: the frozen XP, the member still an earner now (delivery), the grant, the receipt. */
export async function grantOldGuardInTx(tx: TransactionSql, userId: string): Promise<'granted' | 'already' | 'not_eligible'> {
  const q = db(tx);
  const [me] = await q<Array<{ ok: boolean }>>`
    SELECT NOT (is_guest OR is_ai OR is_seed OR is_banned OR is_deleted OR partner_slug IS NOT NULL OR role = 'partner_staff'
                OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS ok
    FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
  if (!me?.ok) return 'not_eligible';
  const [has] = await q`SELECT 1 FROM old_guard_receipts WHERE user_id = ${userId}`;
  if (has) return 'already';
  const [frozen] = await q<Array<{ xp: string; cutover_at: Date }>>`SELECT total_xp::text AS xp, cutover_at FROM old_guard_frozen_xp WHERE user_id = ${userId}`;
  if (!frozen) return 'not_eligible';
  const xp = Number(frozen.xp);
  const level = getProgressionFromTotalXp(xp).level;
  if (level < OLD_GUARD_LEVEL) return 'not_eligible';
  const def = BADGE_BY_KEY.get('old_guard')!;
  await badgesRepo.upsertGrant(tx, {
    userId, badgeKey: 'old_guard', grade: 1, ruleVersion: def.ruleVersion, sourceRef: `${OLD_GUARD_SOURCE}:${frozen.cutover_at.toISOString()}`,
    evidence: { legacyLevel: level, legacyXp: xp, cutover: frozen.cutover_at.toISOString() }, occurredAt: frozen.cutover_at,
  });
  const [grant] = await q<Array<{ id: string }>>`SELECT id FROM badge_grants WHERE user_id = ${userId} AND badge_key = 'old_guard' AND scope_key = ''`;
  await q`
    INSERT INTO old_guard_receipts (user_id, cutover_at, legacy_xp, legacy_level, grant_id)
    VALUES (${userId}, ${frozen.cutover_at}, ${xp}, ${level}, ${grant?.id ?? null})`;
  return 'granted';
}

const HUMAN = (u: string) => sql`NOT (${sql(u)}.is_guest OR ${sql(u)}.is_ai OR ${sql(u)}.is_seed OR ${sql(u)}.is_banned OR ${sql(u)}.is_deleted
  OR ${sql(u)}.partner_slug IS NOT NULL OR ${sql(u)}.role = 'partner_staff' OR ${sql(u)}.deleted_at IS NOT NULL OR ${sql(u)}.pending_deletion_at IS NOT NULL)`;

/**
 * The cutover: one statement pins now() (the transaction's time) and copies XP and eligibility as of that instant.
 * Under the optional guard, the database clock is checked in the same transaction, so the checked instant is the pin.
 */
async function freeze(opts: OldGuardOptions, guardMs: number): Promise<{ pinnedNow: boolean; frozen: number }> {
  const threshold = xpToReachLevel(OLD_GUARD_LEVEL);
  return (await sql.begin(async (tx) => {
    const q = db(tx);
    await q`SET LOCAL statement_timeout = '300s'`;
    if (opts.plannedCutover) {
      const [clock] = await q<Array<{ now: Date }>>`SELECT now() AS now`;
      const off = Math.abs(clock!.now.getTime() - opts.plannedCutover.getTime());
      if (off > guardMs) {
        throw new OldGuardRefused('outside_guard', `The database clock (${clock!.now.toISOString()}) is ${Math.round(off / 60_000)} minutes from the planned cutover ${opts.plannedCutover.toISOString()} (guard ${guardMs / 60_000} minutes): nothing frozen`);
      }
    }
    const [r] = await q<Array<{ pinned: boolean; n: number }>>`
      WITH pin AS (
        INSERT INTO old_guard_cutover (id, cutover_at) VALUES (true, now()) ON CONFLICT (id) DO NOTHING RETURNING cutover_at
      ), copied AS (
        INSERT INTO old_guard_frozen_xp (user_id, total_xp, cutover_at)
        SELECT u.id, u.total_xp, pin.cutover_at FROM users u CROSS JOIN pin
        WHERE u.total_xp >= ${threshold} AND ${HUMAN('u')}
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM pin) AS pinned, (SELECT COUNT(*)::int FROM copied) AS n`;
    return { pinnedNow: Boolean(r?.pinned), frozen: r?.n ?? 0 };
  })) as { pinnedNow: boolean; frozen: number };
}

async function pinned(): Promise<Date | null> {
  const [row] = await sql<Array<{ cutover_at: Date }>>`SELECT cutover_at FROM old_guard_cutover`;
  return row?.cutover_at ?? null;
}

export async function runOldGuardSnapshot(opts: OldGuardOptions): Promise<OldGuardReport> {
  const guardMinutes = opts.guardMinutes ?? CUTOVER_GUARD_MINUTES;
  if (!(guardMinutes > 0) || (opts.plannedCutover && Number.isNaN(opts.plannedCutover.getTime()))) {
    throw new OldGuardRefused('bad_guard', 'The planned cutover must be a valid instant and the guard a positive number of minutes');
  }
  const [ready] = await sql<Array<{ ok: boolean }>>`
    SELECT to_regclass('public.old_guard_receipts') IS NOT NULL AND to_regclass('public.old_guard_cutover') IS NOT NULL
       AND to_regclass('public.old_guard_frozen_xp') IS NOT NULL AS ok`;
  if (!ready?.ok) throw new OldGuardRefused('tables_missing', 'old_guard_receipts / old_guard_cutover / old_guard_frozen_xp are missing on this database');
  if (opts.apply && !badgesProjecting()) throw new OldGuardRefused('badges_off', 'SEASON3_BADGES_ENABLED is off: Old Guard writes nothing (shadow or on needed)');

  const [clock] = await sql<Array<{ now: Date }>>`SELECT now() AS now`;
  const report: OldGuardReport = {
    cutover: null, dbNow: clock!.now.toISOString(), apply: opts.apply, preview: false, frozenNow: 0, qualifying: 0, alreadyGranted: 0, granted: 0, skipped: 0, levels: {},
  };
  let pin = await pinned();
  if (!pin) {
    if (!opts.apply) return preview(report, opts);
    const result = await freeze(opts, guardMinutes * 60_000);
    if (result.pinnedNow) report.frozenNow = result.frozen;
    pin = await pinned();
  }
  report.cutover = pin!.toISOString();

  const threshold = xpToReachLevel(OLD_GUARD_LEVEL);
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const batch = await sql<Array<{ id: string; xp: string; has: boolean }>>`
      SELECT f.user_id::text AS id, f.total_xp::text AS xp, EXISTS (SELECT 1 FROM old_guard_receipts r WHERE r.user_id = f.user_id) AS has
      FROM old_guard_frozen_xp f
      WHERE f.user_id > ${after} AND f.total_xp >= ${threshold}
        ${opts.userIds ? sql`AND f.user_id = ANY(${[...opts.userIds]}::uuid[])` : sql``}
      ORDER BY f.user_id LIMIT ${BATCH}`;
    if (batch.length === 0) break;
    for (const c of batch) {
      after = c.id;
      report.qualifying += 1;
      const b = band(getProgressionFromTotalXp(Number(c.xp)).level);
      report.levels[b] = (report.levels[b] ?? 0) + 1;
      if (c.has) {
        report.alreadyGranted += 1;
        continue;
      }
      if (!opts.apply) continue;
      await opts.beforeGrant?.(c.id);
      const outcome = await sql.begin((tx) => grantOldGuardInTx(tx, c.id));
      if (outcome === 'granted') report.granted += 1;
      else if (outcome === 'already') report.alreadyGranted += 1;
      else report.skipped += 1;
    }
  }
  return report;
}

/** Before the freeze: who would qualify on live XP now (labelled a preview). */
async function preview(report: OldGuardReport, opts: OldGuardOptions): Promise<OldGuardReport> {
  report.preview = true;
  const threshold = xpToReachLevel(OLD_GUARD_LEVEL);
  const rows = await sql<Array<{ xp: string }>>`
    SELECT u.total_xp::text AS xp FROM users u
    WHERE u.total_xp >= ${threshold}
      ${opts.userIds ? sql`AND u.id = ANY(${[...opts.userIds]}::uuid[])` : sql``}
      AND ${HUMAN('u')}`;
  for (const r of rows) {
    report.qualifying += 1;
    const b = band(getProgressionFromTotalXp(Number(r.xp)).level);
    report.levels[b] = (report.levels[b] ?? 0) + 1;
  }
  return report;
}
