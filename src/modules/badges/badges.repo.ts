import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { CLASSIC_IDS } from './badges.definitions.js';
import { grantItemsForBadgeInTx } from '../items/items.grants.js';
import { recordGrantUnlocksInTx } from '../unlocks/unlocks.record.js';

type Q = TransactionSql | typeof sql;
export const db = (q?: Q) => (q ?? sql) as typeof sql;

export interface BadgeGrantRow {
  id: string;
  user_id: string;
  badge_key: string;
  scope_key: string;
  grade: number;
  rule_version: number;
  first_source_ref: string | null;
  evidence: Record<string, unknown>;
  occurred_at: Date;
  granted_at: Date;
  graded_at: Date;
  seen_at: Date | null;
  revoked_at: Date | null;
  valid_from: Date | null;
  valid_until: Date | null;
}

/** A grant that was created or rose a grade (what the unlock strip shows). */
export interface GrantChange { id: string; badgeKey: string; scopeKey: string; grade: number; isNew: boolean }

export interface GrantInput {
  userId: string;
  badgeKey: string;
  scopeKey?: string;
  grade: number;
  ruleVersion: number;
  sourceRef?: string | null;
  evidence?: Record<string, unknown>;
  occurredAt?: Date;
}

export const badgesRepo = {
  /**
   * Creates the grant or raises its grade; never lowers it and never touches a revoked one. The ON CONFLICT row lock
   * serializes two writers crossing a threshold at once: the second sees the first's grade and changes nothing.
   */
  async upsertGrant(q: Q, input: GrantInput): Promise<GrantChange | null> {
    if (input.grade < 1) return null;
    const [row] = await db(q)<Array<{ id: string; grade: number; inserted: boolean }>>`
      INSERT INTO badge_grants (user_id, badge_key, scope_key, grade, rule_version, first_source_ref, evidence, occurred_at)
      VALUES (${input.userId}, ${input.badgeKey}, ${input.scopeKey ?? ''}, ${input.grade}, ${input.ruleVersion}, ${input.sourceRef ?? null},
              ${db(q).json((input.evidence ?? {}) as Json)}, ${input.occurredAt ?? new Date()})
      ON CONFLICT (user_id, badge_key, scope_key) DO UPDATE SET
        grade = EXCLUDED.grade, rule_version = EXCLUDED.rule_version, evidence = EXCLUDED.evidence, graded_at = now(), seen_at = NULL
      WHERE badge_grants.grade < EXCLUDED.grade AND badge_grants.revoked_at IS NULL
      RETURNING id, grade, (xmax = 0) AS inserted`;
    if (!row) return null;
    await db(q)`
      INSERT INTO badge_grade_history (grant_id, grade, source_ref) VALUES (${row.id}, ${row.grade}, ${input.sourceRef ?? null})
      ON CONFLICT DO NOTHING`;
    const change = { id: row.id, badgeKey: input.badgeKey, scopeKey: input.scopeKey ?? '', grade: row.grade, isNew: row.inserted };
    await recordGrantUnlocksInTx(q, input.userId, change);
    // The items this grade earns, in the same transaction (one receipt each).
    await grantItemsForBadgeInTx(q, input.userId, change);
    return change;
  },

  /** True when this fact is new (the caller then moves its counter); false on a retry. */
  async insertFact(q: Q, userId: string, badgeKey: string, scopeKey: string, sourceRef: string): Promise<boolean> {
    const rows = await db(q)`
      INSERT INTO badge_facts (user_id, badge_key, scope_key, source_ref) VALUES (${userId}, ${badgeKey}, ${scopeKey}, ${sourceRef})
      ON CONFLICT DO NOTHING RETURNING 1`;
    return rows.length > 0;
  },

  async addToCounter(q: Q, userId: string, badgeKey: string, scopeKey: string, add: { count?: number; answered?: number; correct?: number }) {
    const [row] = await db(q)<Array<{ count: number; answered: number; correct: number }>>`
      INSERT INTO badge_counters (user_id, badge_key, scope_key, count, answered, correct)
      VALUES (${userId}, ${badgeKey}, ${scopeKey}, ${add.count ?? 0}, ${add.answered ?? 0}, ${add.correct ?? 0})
      ON CONFLICT (user_id, badge_key, scope_key) DO UPDATE SET
        count = badge_counters.count + EXCLUDED.count,
        answered = badge_counters.answered + EXCLUDED.answered,
        correct = badge_counters.correct + EXCLUDED.correct,
        updated_at = now()
      RETURNING count, answered, correct`;
    return row!;
  },

  /** False when the match already has its receipt (its facts were counted, or it had none). */
  async insertMatchReceipt(q: Q, matchId: string, ruleVersion: number): Promise<boolean> {
    const rows = await db(q)`
      INSERT INTO badge_match_receipts (match_id, feat_rule_version) VALUES (${matchId}, ${ruleVersion}) ON CONFLICT DO NOTHING RETURNING 1`;
    return rows.length > 0;
  },

  async grantsFor(userId: string, q?: Q): Promise<BadgeGrantRow[]> {
    return db(q)<BadgeGrantRow[]>`SELECT * FROM badge_grants WHERE user_id = ${userId} AND revoked_at IS NULL ORDER BY granted_at`;
  },

  async countersFor(userId: string, q?: Q): Promise<Array<{ badge_key: string; scope_key: string; count: number; answered: number; correct: number }>> {
    return db(q)`SELECT badge_key, scope_key, count, answered, correct FROM badge_counters WHERE user_id = ${userId}`;
  },

  /** Grants made or raised in the last `minutes` and not seen yet (the unlock strip). */
  async recentUnseen(userId: string, minutes: number): Promise<BadgeGrantRow[]> {
    return sql<BadgeGrantRow[]>`
      SELECT * FROM badge_grants
      WHERE user_id = ${userId} AND revoked_at IS NULL AND seen_at IS NULL AND graded_at > now() - make_interval(mins => ${minutes})
      ORDER BY graded_at`;
  },

  async markSeen(userId: string, refs: readonly string[]): Promise<void> {
    const grantIds = refs.flatMap((r) => (r.startsWith('grant:') ? [r.slice(6)] : [])).filter(isUuid);
    const legacy = refs.filter((r) => r.startsWith('legacy:') && (CLASSIC_IDS as readonly string[]).includes(r.slice(7)));
    const events = refs.flatMap((r) => (r.startsWith('event:') ? [r.slice(6)] : [])).filter(isUuid);
    if (grantIds.length > 0) {
      await sql`UPDATE badge_grants SET seen_at = now() WHERE user_id = ${userId} AND id = ANY(${grantIds}::uuid[]) AND seen_at IS NULL`;
    }
    if (legacy.length > 0) {
      await sql`INSERT INTO badge_seen (user_id, ref) SELECT ${userId}, r FROM unnest(${legacy}::text[]) AS r ON CONFLICT DO NOTHING`;
    }
    if (events.length > 0) {
      // Only the player's own awards.
      await sql`
        INSERT INTO badge_seen (user_id, ref)
        SELECT ${userId}, 'event:' || e.id FROM event_awards e WHERE e.user_id = ${userId} AND e.id = ANY(${events}::uuid[])
        ON CONFLICT DO NOTHING`;
    }
  },

  async seenRefs(userId: string): Promise<Set<string>> {
    const rows = await sql<Array<{ ref: string }>>`SELECT ref FROM badge_seen WHERE user_id = ${userId}`;
    return new Set(rows.map((r) => r.ref));
  },
};

export const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
