/**
 * First-load script for local-content stock, checks (points a–g), and pre-built Local Desk
 * cards & per-country summaries (`harness.local_desk_cards`, `harness.local_desk_summaries`).
 *
 * Safety rules (local-desk-6.md / local-desk-7.md / local-desk-8.md):
 * 1. Production dry runs use ONLY `PROD_READ_URL` (the dedicated read-only login; refuses main login
 *    `postgres.<ref>`, no fallback to `DATABASE_URL`). Missing schema/table permissions stop cleanly
 *    with a message asking the owner to grant reading.
 * 2. FIRST LOAD ONLY: write mode (`DATABASE_URL`, port 5432) locks ONLY the desk's own 4 tables in
 *    EXCLUSIVE mode (allowing plain gameplay SELECT on `daily_home_items` while blocking concurrent writes
 *    and FOR UPDATE), refuses if any destination row exists, and uses plain INSERT (zero ON CONFLICT).
 * 3. `--target production --write` requires exact `--expect-items <N> --expect-checks <N> --expect-cards <N>`.
 * 4. Undo (`--back`) is ALL-OR-NOTHING: takes NOWAIT EXCLUSIVE locks on the 7 desk/human-work tables in
 *    review()'s exact lock order (preventing undo from waiting during lock acquisition and eliminating
 *    deadlocks with `undoDecision()`), refuses completely once ANY decision, mark, flag, or person check
 *    exists, and rolls back completely if any loaded row changed or is missing.
 * 5. Forward load enforces a 90-second total limit and undo enforces a 15-second total limit (both
 *    overridable downward via `--timeout-ms`), using `SET LOCAL transaction_timeout` on PostgreSQL 17+
 *    plus per-query remaining `SET LOCAL statement_timeout`.
 * 6. All dry-run and write transactions set `SET LOCAL row_security = off` so PostgreSQL itself fails
 *    closed (`42501`) if any row-level security policy would filter rows on any checked table.
 *
 *   PROD_READ_URL="<ro-url>" npx tsx scripts/local-desk-load.ts --dir <dir> --target production
 *   DATABASE_URL="<5432-url>" npx tsx scripts/local-desk-load.ts \
 *     --dir /Users/user/dev/quizball-private/whole-audit-20261226/build/local-dailies \
 *     --target local|staging|production --write --expect-items <N> --expect-checks <N> --expect-cards <N>
 */
import 'dotenv/config';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { HOME_GAMES } from '../src/modules/harness/harness.home-checks.rules.js';
import {
  APPROVED_PROD_READ_ROLES,
  assertExpectedTotals,
  formatTable,
  isApprovedProdReadRole,
  LOAD_TOTAL_TIMEOUT_MS,
  loadBundleFromDir,
  LOCAL_DESK_LOAD_LOCK,
  parseServerVersionNum,
  PG_TRANSACTION_TIMEOUT_MIN_VERSION,
  planLocalDeskLoad,
  resolveScriptConnection,
  supportsTransactionTimeout,
  UNDO_TOTAL_TIMEOUT_MS,
  validateUndoRecord,
  wrapReadOnlyPermissionError,
  type CountryDayFutureRow,
  type DbQuestionRow,
  type ExistingCheckRow,
  type ExistingItemRow,
  type LocalDeskLoadTarget,
  type UndoRecord,
} from './local-desk-load.lib.js';

const CHUNK_READ = 200;
const CHUNK_WRITE = 250;
const CHUNK_UNDO_CHECKS = 1000;
const CHUNK_UNDO_CARDS = 500;
const GAMES = Object.keys(HOME_GAMES);

/** Sentinel thrown inside `BEGIN READ ONLY` so postgres.js ALWAYS executes `ROLLBACK`, even on success. */
class DryRunRollback extends Error {
  constructor() {
    super('DRY_RUN_ROLLBACK');
  }
}

/** Sentinel thrown when the client watchdog fires; server outcome is unknown until checked. */
class UncertainDeadlineError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

interface StatementBudget {
  startedAtMs: number;
  totalTimeoutMs: number;
  capMs: number;
}

interface TransactionDeadlineInfo {
  serverVersionNum: number;
  serverTransactionTimeout: boolean;
}

/**
 * Sets `SET LOCAL statement_timeout` to at most the remaining total wall-clock budget so Postgres
 * itself bounds each statement on the server. Throws BEFORE sending the next query if budget is gone.
 */
async function applyRemainingStatementTimeout(
  tx: postgres.Sql,
  startedAtMs: number,
  stage: string,
  limitMs: number,
  capMs = 30_000,
): Promise<void> {
  const elapsed = Math.floor(performance.now() - startedAtMs);
  const remaining = Math.floor(limitMs - elapsed);
  if (remaining <= 0) {
    throw new Error(`Exceeded total ${limitMs} ms time limit before ${stage}; transaction not committed`);
  }
  const bounded = Math.max(1, Math.min(capMs, remaining));
  await tx.unsafe(`SET LOCAL statement_timeout = '${bounded}ms'`);
}

/**
 * Applies a server-side transaction deadline (`SET LOCAL transaction_timeout`) on PostgreSQL 17+.
 * On older PostgreSQL servers (< 170000), logs clearly and relies on strict per-query remaining
 * `SET LOCAL statement_timeout` enforcement.
 */
async function applyTransactionDeadline(
  tx: postgres.Sql,
  totalTimeoutMs: number,
): Promise<TransactionDeadlineInfo> {
  const [row] = await tx<Array<{ server_version_num: string }>>`SHOW server_version_num`;
  const serverVersionNum = parseServerVersionNum(row?.server_version_num);
  if (supportsTransactionTimeout(serverVersionNum)) {
    await tx.unsafe(`SET LOCAL transaction_timeout = '${totalTimeoutMs}ms'`);
    return { serverVersionNum, serverTransactionTimeout: true };
  }
  console.warn(
    `[local-desk-load] PostgreSQL server_version_num=${serverVersionNum} (< ${PG_TRANSACTION_TIMEOUT_MIN_VERSION}) does not support SET LOCAL transaction_timeout; enforcing strict per-query remaining SET LOCAL statement_timeout only (${totalTimeoutMs} ms total limit).`,
  );
  return { serverVersionNum, serverTransactionTimeout: false };
}

/**
 * Inside a READ ONLY dry run, verifies:
 * 1. On production: `current_user` is in `APPROVED_PROD_READ_ROLES`.
 * 2. Sets `SET LOCAL row_security = off` so PostgreSQL itself raises `42501` whenever any RLS policy
 *    would filter rows on any table read by load or undo (without granting BYPASSRLS).
 */
async function assertDryRunVisibility(tx: postgres.Sql, targetKind: LocalDeskLoadTarget): Promise<void> {
  const [roleRow] = await tx<Array<{ role_name: string }>>`SELECT current_user AS role_name`;
  const roleName = roleRow?.role_name ?? '';
  if (targetKind === 'production' && !isApprovedProdReadRole(roleName)) {
    throw new Error(
      `Refusing production dry run: current_user "${roleName}" is not an approved read-only role (${APPROVED_PROD_READ_ROLES.join(', ')})`,
    );
  }
  await tx`SET LOCAL row_security = off`;
}

async function fetchDbQuestions(
  tx: postgres.Sql,
  ids: readonly string[],
  budget: StatementBudget,
): Promise<Map<string, DbQuestionRow>> {
  const map = new Map<string, DbQuestionRow>();
  for (let i = 0; i < ids.length; i += CHUNK_READ) {
    await applyRemainingStatementTimeout(
      tx,
      budget.startedAtMs,
      'fetch-questions',
      budget.totalTimeoutMs,
      budget.capMs,
    );
    const chunk = ids.slice(i, i + CHUNK_READ);
    const rows = await tx<DbQuestionRow[]>`
      SELECT q.id, q.type, q.difficulty, q.prompt, qp.payload,
             (q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible) AS eligible
        FROM questions q
        JOIN question_payloads qp ON qp.question_id = q.id
       WHERE q.id = ANY(${tx.array(chunk)}::uuid[])
    `;
    for (const row of rows) map.set(row.id, row);
  }
  return map;
}

async function runReadOnlyWithRollback<T>(
  sql: postgres.Sql,
  targetKind: LocalDeskLoadTarget,
  totalTimeoutMs: number,
  work: (tx: postgres.Sql, deadline: TransactionDeadlineInfo) => Promise<T>,
): Promise<T> {
  let captured!: T;
  let completed = false;
  try {
    await sql.begin('ISOLATION LEVEL READ COMMITTED, READ ONLY', async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`SET LOCAL statement_timeout = '5s'`;
      await tx`SET LOCAL lock_timeout = '2s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '10s'`;
      const deadline = await applyTransactionDeadline(tx, totalTimeoutMs);
      await assertDryRunVisibility(tx, targetKind);
      captured = await work(tx, deadline);
      completed = true;
      // Always finish a read-only dry run with explicit ROLLBACK (never COMMIT).
      throw new DryRunRollback();
    });
  } catch (err) {
    if (err instanceof DryRunRollback && completed) return captured;
    throw wrapReadOnlyPermissionError(err, targetKind, false);
  }
  return captured;
}

async function runBack(
  sql: postgres.Sql,
  targetLabel: string,
  targetKind: LocalDeskLoadTarget,
  undoPath: string,
  write: boolean,
  totalTimeoutMs = UNDO_TOTAL_TIMEOUT_MS,
): Promise<void> {
  if (!existsSync(undoPath)) throw new Error(`Undo file not found: ${undoPath}`);
  // Validates v2 schema, required loadedAt, manifest totals, and unique keys across all 4 tables.
  const undo: UndoRecord = validateUndoRecord(JSON.parse(readFileSync(undoPath, 'utf8')));
  if (undo.target !== targetKind) {
    throw new Error(`Undo file was recorded for --target ${undo.target}, refusing on --target ${targetKind}`);
  }

  const startedAtMs = performance.now();
  let commitSent = false;
  const loadedCardKeys = [
    ...new Map(
      [
        ...undo.addedCards.map((c) => ({ game: c.challenge_type, market: c.market, questionId: c.question_id })),
        ...undo.addedItems.map((i) => ({ game: i.game, market: i.market, questionId: i.questionId })),
      ].map((k) => [`${k.game}|${k.market}|${k.questionId}`, k]),
    ).values(),
  ];
  const cardGames = loadedCardKeys.map((k) => k.game);
  const cardMarkets = loadedCardKeys.map((k) => k.market);
  const cardQuestionIds = loadedCardKeys.map((k) => k.questionId);
  const loadedQuestionPairs = [
    ...new Map(loadedCardKeys.map((k) => [`${k.game}|${k.questionId}`, { game: k.game, questionId: k.questionId }])).values(),
  ];
  const pairGames = loadedQuestionPairs.map((k) => k.game);
  const pairQuestionIds = loadedQuestionPairs.map((k) => k.questionId);

  const statementCapMs = write ? totalTimeoutMs : 5_000;
  let deadlineInfo: TransactionDeadlineInfo | undefined;

  const executeBack = async (tx: postgres.Sql, existingDeadline?: TransactionDeadlineInfo) => {
    const loadedAt = undo.loadedAt;
    if (write) {
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-setup', totalTimeoutMs, statementCapMs);
      await tx`SET LOCAL idle_in_transaction_session_timeout = '15s'`;
      deadlineInfo = await applyTransactionDeadline(tx, totalTimeoutMs);
      await tx`SET LOCAL row_security = off`;
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-advisory-lock', totalTimeoutMs, statementCapMs);
      const [adv] = await tx<Array<{ acquired: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK})) AS acquired
      `;
      if (!adv?.acquired) {
        throw new Error('busy, try again');
      }
      // B2: NOWAIT EXCLUSIVE locks prevent undo from waiting during lock acquisition (eliminating
      // deadlocks with undoDecision()); writers arriving after acquisition can still wait briefly until undo finishes.
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-table-lock', totalTimeoutMs, statementCapMs);
      try {
        await tx`
          LOCK TABLE
            harness.local_desk_cards,
            harness.content_marks,
            daily_home_items,
            harness.local_desk_summaries,
            harness.home_item_checks,
            harness.local_desk_decisions,
            harness.local_desk_fact_flags
          IN EXCLUSIVE MODE NOWAIT
        `;
      } catch (err) {
        if ((err as { code?: string } | null)?.code === '55P03') {
          throw new Error('busy, try again');
        }
        throw err;
      }
    } else if (existingDeadline) {
      deadlineInfo = existingDeadline;
    }

    // B2: ALL-OR-NOTHING undo. Refresh statement_timeout before EACH query (never reuse across queries).
    // Under SET LOCAL row_security = off, querying all 7 tables also proves full visibility (42501 on any RLS filter).
    await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-human-activity', totalTimeoutMs, statementCapMs);
    let decisionsCount = 0;
    let marksCount = 0;
    let flagsCount = 0;
    if (loadedCardKeys.length > 0) {
      const [row] = await tx<Array<{ decisions: number; marks: number; flags: number }>>`
        WITH keys AS (
          SELECT * FROM unnest(
            ${tx.array(cardGames)}::text[],
            ${tx.array(cardMarkets)}::text[],
            ${tx.array(cardQuestionIds)}::uuid[]
          ) AS k(game, market, qid)
        )
        SELECT
          (SELECT count(*)::int FROM harness.local_desk_decisions d
             JOIN keys k ON d.game = k.game AND d.market = k.market AND d.question_id = k.qid) AS decisions,
          (SELECT count(*)::int FROM harness.content_marks m
             JOIN keys k ON m.game = 'local-' || k.game AND m.shelf = 'home:' || k.market AND m.item_id = k.qid::text) AS marks,
          (SELECT count(*)::int FROM harness.local_desk_fact_flags f
             JOIN keys k ON f.game = k.game AND f.market = k.market AND f.question_id = k.qid) AS flags
      `;
      decisionsCount = row?.decisions ?? 0;
      marksCount = row?.marks ?? 0;
      flagsCount = row?.flags ?? 0;
    } else {
      // Touch all 3 human-activity tables even on an empty journal so row_security = off fails closed on RLS.
      await tx`
        SELECT
          (SELECT 1 FROM harness.local_desk_decisions LIMIT 0),
          (SELECT 1 FROM harness.content_marks LIMIT 0),
          (SELECT 1 FROM harness.local_desk_fact_flags LIMIT 0)
      `;
    }

    await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-person-checks', totalTimeoutMs, statementCapMs);
    let personChecksCount = 0;
    if (loadedQuestionPairs.length > 0) {
      const [row] = await tx<Array<{ cnt: number }>>`
        SELECT count(*)::int AS cnt
          FROM harness.home_item_checks c
          JOIN unnest(${tx.array(pairGames)}::text[], ${tx.array(pairQuestionIds)}::uuid[]) AS k(game, qid)
            ON c.challenge_type = k.game AND c.question_id = k.qid
         WHERE c.checked_by LIKE 'person:%'
      `;
      personChecksCount = row?.cnt ?? 0;
    } else {
      await tx`SELECT 1 FROM harness.home_item_checks LIMIT 0`;
    }

    if (decisionsCount + marksCount + flagsCount + personChecksCount > 0) {
      throw new Error(
        `Refusing undo: people have worked on it: take single cards out instead (decisions=${decisionsCount}, marks=${marksCount}, flags=${flagsCount}, personChecks=${personChecksCount})`,
      );
    }

    if (!write) {
      // Dry run: single-pass set-based exact count check across all 4 tables (explicit ROLLBACK).
      let itemsExact = 0;
      if (undo.addedItems.length === 0) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-items', totalTimeoutMs, 5_000);
        await tx`SELECT 1 FROM daily_home_items LIMIT 0`;
      }
      for (let i = 0; i < undo.addedItems.length; i += CHUNK_UNDO_CHECKS) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-items', totalTimeoutMs, 5_000);
        const part = undo.addedItems.slice(i, i + CHUNK_UNDO_CHECKS);
        const [row] = await tx<Array<{ exact: number }>>`
          SELECT count(*)::int AS exact
            FROM daily_home_items h
            JOIN jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
              game text, market text, "questionId" uuid, why text, "readyAt" text
            )
              ON h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
           WHERE h.why = r.why
             AND h.out_at IS NULL
             AND h.created_at = ${loadedAt}::timestamptz
             AND h.ready_at IS NOT DISTINCT FROM r."readyAt"::timestamptz
        `;
        itemsExact += row?.exact ?? 0;
      }

      let checksExact = 0;
      for (let i = 0; i < undo.addedChecks.length; i += CHUNK_UNDO_CHECKS) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-checks', totalTimeoutMs, 5_000);
        const part = undo.addedChecks.slice(i, i + CHUNK_UNDO_CHECKS);
        const [row] = await tx<Array<{ exact: number }>>`
          SELECT count(*)::int AS exact
            FROM harness.home_item_checks c
            JOIN unnest(
              ${tx.array(part.map((r) => r.game))}::text[],
              ${tx.array(part.map((r) => r.questionId))}::uuid[],
              ${tx.array(part.map((r) => r.point))}::text[],
              ${tx.array(part.map((r) => r.market))}::text[],
              ${tx.array(part.map((r) => r.passed))}::boolean[],
              ${tx.array(part.map((r) => r.by))}::text[],
              ${tx.array(part.map((r) => r.guess))}::boolean[],
              ${tx.array(part.map((r) => r.note))}::text[],
              ${tx.array(part.map((r) => r.url))}::text[],
              ${tx.array(part.map((r) => r.seen))}::text[]
            ) AS r (game, qid, point, market, passed, by, guess, note, url, seen)
              ON c.challenge_type = r.game AND c.question_id = r.qid
             AND c.point = r.point AND c.market = r.market
           WHERE c.checked_by NOT LIKE 'person:%'
             AND c.passed = r.passed
             AND c.checked_by = r.by
             AND c.guess = r.guess
             AND c.note IS NOT DISTINCT FROM r.note
             AND c.url IS NOT DISTINCT FROM r.url
             AND c.seen = r.seen
             AND c.checked_at = ${loadedAt}::timestamptz
        `;
        checksExact += row?.exact ?? 0;
      }

      let cardsExact = 0;
      if (undo.addedCards.length === 0) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-cards', totalTimeoutMs, 5_000);
        await tx`SELECT 1 FROM harness.local_desk_cards LIMIT 0`;
      }
      for (let i = 0; i < undo.addedCards.length; i += CHUNK_UNDO_CARDS) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-cards', totalTimeoutMs, 5_000);
        const part = undo.addedCards.slice(i, i + CHUNK_UNDO_CARDS);
        const [row] = await tx<Array<{ exact: number }>>`
          SELECT count(*)::int AS exact
            FROM harness.local_desk_cards c
            JOIN jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
              challenge_type text, market text, question_id uuid, difficulty text, sort_order integer,
              all_passed boolean, has_failed boolean, blocked_reason text, blocked_reason_ka text,
              preview_en jsonb, preview_ka jsonb, proof jsonb, checks jsonb, live_for_all boolean
            )
              ON c.challenge_type = r.challenge_type AND c.market = r.market AND c.question_id = r.question_id
           WHERE c.difficulty = r.difficulty
             AND c.sort_order = r.sort_order
             AND c.all_passed = r.all_passed
             AND c.has_failed = r.has_failed
             AND c.blocked_reason IS NOT DISTINCT FROM r.blocked_reason
             AND c.blocked_reason_ka IS NOT DISTINCT FROM r.blocked_reason_ka
             AND c.preview_en = r.preview_en
             AND c.preview_ka = r.preview_ka
             AND c.proof = r.proof
             AND c.checks = r.checks
             AND c.live_for_all = r.live_for_all
             AND c.out_at IS NULL
             AND c.created_at = ${loadedAt}::timestamptz
             AND c.updated_at = ${loadedAt}::timestamptz
        `;
        cardsExact += row?.exact ?? 0;
      }

      let summariesExact = 0;
      if (undo.addedSummaries.length === 0) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-summaries', totalTimeoutMs, 5_000);
        await tx`SELECT 1 FROM harness.local_desk_summaries LIMIT 0`;
      } else {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-dry-summaries', totalTimeoutMs, 5_000);
        const [row] = await tx<Array<{ exact: number }>>`
          SELECT count(*)::int AS exact
            FROM harness.local_desk_summaries s
            JOIN jsonb_to_recordset(${tx.json(undo.addedSummaries as never)}::jsonb) AS r (
              market text, game text, places integer, items_total integer, items_ready integer,
              items_open integer, items_failed integer, items_soft integer, items_hard integer,
              days_consecutive integer, days_stored integer, owner_live boolean
            )
              ON s.market = r.market AND s.game = r.game
           WHERE s.places = r.places
             AND s.items_total = r.items_total
             AND s.items_ready = r.items_ready
             AND s.items_open = r.items_open
             AND s.items_failed = r.items_failed
             AND s.items_soft = r.items_soft
             AND s.items_hard = r.items_hard
             AND s.days_consecutive = r.days_consecutive
             AND s.days_stored = r.days_stored
             AND s.owner_live = r.owner_live
             AND s.updated_at = ${loadedAt}::timestamptz
        `;
        summariesExact = row?.exact ?? 0;
      }

      const diffs: string[] = [];
      if (itemsExact !== undo.addedItems.length) diffs.push(`items=${itemsExact}/${undo.addedItems.length}`);
      if (checksExact !== undo.addedChecks.length) diffs.push(`checks=${checksExact}/${undo.addedChecks.length}`);
      if (cardsExact !== undo.addedCards.length) diffs.push(`cards=${cardsExact}/${undo.addedCards.length}`);
      if (summariesExact !== undo.addedSummaries.length) diffs.push(`summaries=${summariesExact}/${undo.addedSummaries.length}`);
      if (diffs.length > 0) {
        throw new Error(`Refusing undo: loaded rows changed or missing since load (${diffs.join(', ')}); no partial undo`);
      }

      return {
        itemsToRemove: itemsExact,
        checksToRemove: checksExact,
        cardsToRemove: cardsExact,
        summariesToRemove: summariesExact,
      };
    }

    // WRITE mode: single-pass atomic DELETE across all 4 tables, each bounded by remaining server statement_timeout.
    let itemsRemoved = 0;
    for (let i = 0; i < undo.addedItems.length; i += CHUNK_UNDO_CHECKS) {
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-delete-items', totalTimeoutMs);
      const part = undo.addedItems.slice(i, i + CHUNK_UNDO_CHECKS);
      const res = await tx`
        DELETE FROM daily_home_items h
         USING jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
           game text, market text, "questionId" uuid, why text, "readyAt" text
         )
         WHERE h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
           AND h.why = r.why
           AND h.out_at IS NULL
           AND h.created_at = ${loadedAt}::timestamptz
           AND h.ready_at IS NOT DISTINCT FROM r."readyAt"::timestamptz
      `;
      itemsRemoved += res.count;
      if (res.count !== part.length) {
        throw new Error(
          `Refusing undo: loaded rows changed or missing since load (items=${itemsRemoved}/${i + part.length}); no partial undo`,
        );
      }
    }

    let checksRemoved = 0;
    for (let i = 0; i < undo.addedChecks.length; i += CHUNK_UNDO_CHECKS) {
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-delete-checks', totalTimeoutMs);
      const part = undo.addedChecks.slice(i, i + CHUNK_UNDO_CHECKS);
      const res = await tx`
        DELETE FROM harness.home_item_checks c
         USING unnest(
           ${tx.array(part.map((r) => r.game))}::text[],
           ${tx.array(part.map((r) => r.questionId))}::uuid[],
           ${tx.array(part.map((r) => r.point))}::text[],
           ${tx.array(part.map((r) => r.market))}::text[],
           ${tx.array(part.map((r) => r.passed))}::boolean[],
           ${tx.array(part.map((r) => r.by))}::text[],
           ${tx.array(part.map((r) => r.guess))}::boolean[],
           ${tx.array(part.map((r) => r.note))}::text[],
           ${tx.array(part.map((r) => r.url))}::text[],
           ${tx.array(part.map((r) => r.seen))}::text[]
         ) AS r (game, qid, point, market, passed, by, guess, note, url, seen)
         WHERE c.challenge_type = r.game AND c.question_id = r.qid
           AND c.point = r.point AND c.market = r.market
           AND c.checked_by NOT LIKE 'person:%'
           AND c.passed = r.passed
           AND c.checked_by = r.by
           AND c.guess = r.guess
           AND c.note IS NOT DISTINCT FROM r.note
           AND c.url IS NOT DISTINCT FROM r.url
           AND c.seen = r.seen
           AND c.checked_at = ${loadedAt}::timestamptz
      `;
      checksRemoved += res.count;
      if (res.count !== part.length) {
        throw new Error(
          `Refusing undo: loaded rows changed or missing since load (checks=${checksRemoved}/${i + part.length}); no partial undo`,
        );
      }
    }

    let cardsRemoved = 0;
    for (let i = 0; i < undo.addedCards.length; i += CHUNK_UNDO_CARDS) {
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-delete-cards', totalTimeoutMs);
      const part = undo.addedCards.slice(i, i + CHUNK_UNDO_CARDS);
      const res = await tx`
        DELETE FROM harness.local_desk_cards c
         USING jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
           challenge_type text, market text, question_id uuid, difficulty text, sort_order integer,
           all_passed boolean, has_failed boolean, blocked_reason text, blocked_reason_ka text,
           preview_en jsonb, preview_ka jsonb, proof jsonb, checks jsonb, live_for_all boolean
         )
         WHERE c.challenge_type = r.challenge_type AND c.market = r.market AND c.question_id = r.question_id
           AND c.difficulty = r.difficulty
           AND c.sort_order = r.sort_order
           AND c.all_passed = r.all_passed
           AND c.has_failed = r.has_failed
           AND c.blocked_reason IS NOT DISTINCT FROM r.blocked_reason
           AND c.blocked_reason_ka IS NOT DISTINCT FROM r.blocked_reason_ka
           AND c.preview_en = r.preview_en
           AND c.preview_ka = r.preview_ka
           AND c.proof = r.proof
           AND c.checks = r.checks
           AND c.live_for_all = r.live_for_all
           AND c.out_at IS NULL
           AND c.created_at = ${loadedAt}::timestamptz
           AND c.updated_at = ${loadedAt}::timestamptz
      `;
      cardsRemoved += res.count;
      if (res.count !== part.length) {
        throw new Error(
          `Refusing undo: loaded rows changed or missing since load (cards=${cardsRemoved}/${i + part.length}); no partial undo`,
        );
      }
    }

    let summariesRemoved = 0;
    if (undo.addedSummaries.length > 0) {
      await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-delete-summaries', totalTimeoutMs);
      const res = await tx`
        DELETE FROM harness.local_desk_summaries s
         USING jsonb_to_recordset(${tx.json(undo.addedSummaries as never)}::jsonb) AS r (
           market text, game text, places integer, items_total integer, items_ready integer,
           items_open integer, items_failed integer, items_soft integer, items_hard integer,
           days_consecutive integer, days_stored integer, owner_live boolean
         )
         WHERE s.market = r.market AND s.game = r.game
           AND s.places = r.places
           AND s.items_total = r.items_total
           AND s.items_ready = r.items_ready
           AND s.items_open = r.items_open
           AND s.items_failed = r.items_failed
           AND s.items_soft = r.items_soft
           AND s.items_hard = r.items_hard
           AND s.days_consecutive = r.days_consecutive
           AND s.days_stored = r.days_stored
           AND s.owner_live = r.owner_live
           AND s.updated_at = ${loadedAt}::timestamptz
      `;
      summariesRemoved = res.count;
      if (summariesRemoved !== undo.addedSummaries.length) {
        throw new Error(
          `Refusing undo: loaded rows changed or missing since load (summaries=${summariesRemoved}/${undo.addedSummaries.length}); no partial undo`,
        );
      }
    }

    await applyRemainingStatementTimeout(tx, startedAtMs, 'undo-pre-commit', totalTimeoutMs);
    commitSent = true;
    return { itemsRemoved, checksRemoved, cardsRemoved, summariesRemoved };
  };

  let timerId: ReturnType<typeof setTimeout> | undefined;
  const totalLimitPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      void sql.end({ timeout: 1 }).catch(() => undefined);
      // Never claim a rollback we did not receive from the server; keep undo file intact.
      reject(
        new UncertainDeadlineError(
          `Undo time limit (${totalTimeoutMs} ms) reached${commitSent ? ' around COMMIT' : ''} — result unknown, check the database (undo file kept at ${undoPath})`,
        ),
      );
    }, totalTimeoutMs);
  });

  const backPromise = write
    ? sql
        .begin('ISOLATION LEVEL READ COMMITTED, READ WRITE', (t) => executeBack(t as unknown as postgres.Sql))
        .catch((err) => {
          throw wrapReadOnlyPermissionError(err, targetKind, true);
        })
    : runReadOnlyWithRollback(sql, targetKind, totalTimeoutMs, (tx, deadline) => executeBack(tx, deadline));

  let result: Record<string, number>;
  try {
    result = await Promise.race([backPromise, totalLimitPromise]);
  } catch (err) {
    if (commitSent && !(err instanceof UncertainDeadlineError)) {
      throw new Error(
        `Undo failed around COMMIT — result unknown, check the database (undo file kept at ${undoPath}): ${(err as Error).message}`,
      );
    }
    throw err;
  } finally {
    if (timerId) clearTimeout(timerId);
  }

  const elapsedMs = Math.round(performance.now() - startedAtMs);
  if (write) {
    const archived = `${undoPath}.undone-${Date.now()}`;
    renameSync(undoPath, archived);
    chmodSync(archived, 0o600);
    console.log({
      target: targetLabel,
      mode: 'BACK WRITE',
      loadedAt: undo.loadedAt,
      ...result,
      elapsedMs,
      totalLimitMs: totalTimeoutMs,
      serverVersionNum: deadlineInfo?.serverVersionNum,
      serverTransactionTimeout: deadlineInfo?.serverTransactionTimeout ?? false,
      archivedUndo: archived,
    });
  } else {
    console.log({
      target: targetLabel,
      mode: 'BACK DRY RUN (ROLLBACK)',
      loadedAt: undo.loadedAt,
      ...result,
      elapsedMs,
      totalLimitMs: totalTimeoutMs,
      serverVersionNum: deadlineInfo?.serverVersionNum,
      serverTransactionTimeout: deadlineInfo?.serverTransactionTimeout ?? false,
      undoFile: undoPath,
    });
    console.log('Dry run: add --write to put the database back.');
  }
}

async function runLoad(
  sql: postgres.Sql,
  targetLabel: string,
  targetKind: LocalDeskLoadTarget,
  dir: string,
  undoPath: string,
  write: boolean,
  expectTotals: { items?: string; checks?: string; cards?: string },
  totalTimeoutMs = LOAD_TOTAL_TIMEOUT_MS,
): Promise<void> {
  const bundle = loadBundleFromDir(dir);
  const startedAtMs = performance.now();
  let wroteUndoFile = false;
  let reachedCommit = false;

  const targetShelves = [
    ...new Map(bundle.items.map((i) => [`${i.game}|${i.market}`, { game: i.game, market: i.market }])).values(),
  ];
  const allBundleIds = [
    ...new Set([...bundle.items.map((i) => i.questionId), ...bundle.checks.map((c) => c.questionId)]),
  ];

  const readStateAndPlan = async (tx: postgres.Sql, budget: StatementBudget) => {
    // Run sequentially and refresh SET LOCAL statement_timeout before EVERY query and chunk.
    await applyRemainingStatementTimeout(tx, budget.startedAtMs, 'plan-items', budget.totalTimeoutMs, budget.capMs);
    const existingItems = await tx<ExistingItemRow[]>`
      SELECT h.challenge_type, h.market, h.question_id, h.why, h.ready_at::text AS ready_at, h.out_at::text AS out_at
        FROM daily_home_items h
        JOIN jsonb_to_recordset(${tx.json(targetShelves as never)}::jsonb) AS s (game text, market text)
          ON h.challenge_type = s.game AND h.market = s.market
    `;

    const existingChecks: ExistingCheckRow[] = [];
    if (allBundleIds.length === 0) {
      await applyRemainingStatementTimeout(tx, budget.startedAtMs, 'plan-checks', budget.totalTimeoutMs, budget.capMs);
      await tx`SELECT 1 FROM harness.home_item_checks LIMIT 0`;
    }
    for (let i = 0; i < allBundleIds.length; i += CHUNK_READ) {
      await applyRemainingStatementTimeout(tx, budget.startedAtMs, 'plan-checks', budget.totalTimeoutMs, budget.capMs);
      const chunk = allBundleIds.slice(i, i + CHUNK_READ);
      const part = await tx<ExistingCheckRow[]>`
        SELECT challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen,
               checked_at::text AS checked_at
          FROM harness.home_item_checks
         WHERE question_id = ANY(${tx.array(chunk)}::uuid[])
           AND challenge_type = ANY(${tx.array(GAMES)}::text[])
      `;
      existingChecks.push(...part);
    }

    await applyRemainingStatementTimeout(tx, budget.startedAtMs, 'plan-cards', budget.totalTimeoutMs, budget.capMs);
    const existingCards = await tx<Array<{ market: string; challenge_type: string; question_id: string }>>`
      SELECT c.market, c.challenge_type, c.question_id
        FROM harness.local_desk_cards c
        JOIN jsonb_to_recordset(${tx.json(targetShelves as never)}::jsonb) AS s (game text, market text)
          ON c.challenge_type = s.game AND c.market = s.market
    `;

    await applyRemainingStatementTimeout(tx, budget.startedAtMs, 'plan-summaries', budget.totalTimeoutMs, budget.capMs);
    const existingSummaries = await tx<Array<{ market: string; game: string }>>`
      SELECT market, game FROM harness.local_desk_summaries
    `;

    await applyRemainingStatementTimeout(
      tx,
      budget.startedAtMs,
      'plan-country-days',
      budget.totalTimeoutMs,
      budget.capMs,
    );
    const futureCountryDays = await tx<CountryDayFutureRow[]>`
      SELECT game, market, day::text AS day
        FROM daily_country_days
       WHERE out_at IS NULL AND day > current_date
       ORDER BY game, market, day
    `;

    const dbQuestions = await fetchDbQuestions(tx, allBundleIds, budget);

    const plan = planLocalDeskLoad({
      target: targetKind,
      bundle,
      dbQuestions,
      existingItems,
      existingChecks,
      futureCountryDays,
      existingCardKeys: new Set(existingCards.map((c) => `${c.market}|${c.challenge_type}|${c.question_id}`)),
      existingSummaryKeys: new Set(existingSummaries.map((s) => `${s.market}|${s.game}`)),
    });

    const summaryKeySet = new Set(plan.preparedSummaries.map((s) => `${s.market}|${s.game}`));
    const existingMatchingSummaries = existingSummaries.filter((s) => summaryKeySet.has(`${s.market}|${s.game}`));

    return {
      plan,
      existingCounts: {
        items: existingItems.length,
        checks: existingChecks.length,
        cards: existingCards.length,
        summaries: existingMatchingSummaries.length,
      },
    };
  };

  try {
    if (!write) {
      let dryDeadline: TransactionDeadlineInfo | undefined;
      const dryBudget: StatementBudget = { startedAtMs, totalTimeoutMs, capMs: 5_000 };
      const { plan, existingCounts } = await runReadOnlyWithRollback(sql, targetKind, totalTimeoutMs, (tx, deadline) => {
        dryDeadline = deadline;
        return readStateAndPlan(tx, dryBudget);
      });
      const elapsedMs = Math.round(performance.now() - startedAtMs);
      const openCards = plan.preparedCards.filter((c) => !c.has_failed).length;
      const failedCards = plan.preparedCards.filter((c) => c.has_failed).length;
      console.log({
        target: targetLabel,
        mode: 'DRY RUN (ROLLBACK)',
        inFile: plan.inFile,
        matchedItems: plan.matchedItems,
        missingItems: plan.missingItems,
        existingInDestination: existingCounts,
        itemsToInsert: plan.itemsToInsert.length,
        checksToInsert: plan.undo.addedChecks.length,
        preparedCards: plan.preparedCards.length,
        openCards,
        failedCards,
        preparedSummaries: plan.preparedSummaries.length,
        readyAfter: plan.readyAfter,
        elapsedMs,
        serverVersionNum: dryDeadline?.serverVersionNum,
        serverTransactionTimeout: dryDeadline?.serverTransactionTimeout ?? false,
      });
      console.log(formatTable(plan.table));
      const anyExisting = Object.values(existingCounts).some((n) => n > 0);
      if (anyExisting) {
        console.log('Warning: destination already contains rows for these shelves — first-load --write will refuse.');
      } else {
        const flags = `--expect-items ${plan.itemsToInsert.length} --expect-checks ${plan.undo.addedChecks.length} --expect-cards ${plan.preparedCards.length}`;
        console.log(
          targetKind === 'production'
            ? `Dry run: add --write ${flags} to load them.`
            : `Dry run: add --write [${flags}] to load them.`,
        );
      }
      return;
    }

    // WRITE MODE: first load only, ISOLATION LEVEL READ COMMITTED, READ WRITE,
    // server-side transaction_timeout (PG 17+) + per-query remaining statement_timeout + row_security = off.
    let summary: ReturnType<typeof planLocalDeskLoad> | undefined;
    let totalChecksWritten = 0;
    let writeDeadline: TransactionDeadlineInfo | undefined;
    const writeBudget: StatementBudget = { startedAtMs, totalTimeoutMs, capMs: 30_000 };

    let timerId: ReturnType<typeof setTimeout> | undefined;
    const totalLimitPromise = new Promise<never>((_resolve, reject) => {
      timerId = setTimeout(() => {
        void sql.end({ timeout: 1 }).catch(() => undefined);
        // Never claim a rollback we did not receive from the server; keep undo file intact.
        reject(
          new UncertainDeadlineError(
            `Load time limit (${totalTimeoutMs} ms) reached${reachedCommit ? ' around COMMIT' : ''} — result unknown, check the database (undo file kept at ${undoPath})`,
          ),
        );
      }, totalTimeoutMs);
    });

    const writePromise = sql
      .begin('ISOLATION LEVEL READ COMMITTED, READ WRITE', async (t) => {
        const tx = t as unknown as postgres.Sql;
        await applyRemainingStatementTimeout(tx, startedAtMs, 'load-setup', totalTimeoutMs);
        await tx`SET LOCAL lock_timeout = '5s'`;
        await tx`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
        writeDeadline = await applyTransactionDeadline(tx, totalTimeoutMs);
        await tx`SET LOCAL row_security = off`;
        await applyRemainingStatementTimeout(tx, startedAtMs, 'load-advisory-lock', totalTimeoutMs);
        await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK}))`;
        // Lock ONLY the desk's own 4 tables in EXCLUSIVE mode (compatible with plain SELECT on daily_home_items,
        // conflicts with FOR UPDATE and all writes) in the same consistent order as review() and undo.
        await applyRemainingStatementTimeout(tx, startedAtMs, 'load-table-lock', totalTimeoutMs);
        await tx`
          LOCK TABLE
            harness.local_desk_cards,
            daily_home_items,
            harness.local_desk_summaries,
            harness.home_item_checks
          IN EXCLUSIVE MODE
        `;

        const { plan, existingCounts } = await readStateAndPlan(tx, writeBudget);
        summary = plan;

        // FIRST LOAD ONLY: refuse if ANY row already exists for the shelves/keys we are loading!
        const conflicts = Object.entries(existingCounts).filter(([, n]) => n > 0);
        if (conflicts.length > 0) {
          const detail = conflicts.map(([k, n]) => `${k}=${n}`).join(', ');
          throw new Error(`Refusing first-load write: destination already has rows (${detail}); clear or --back first`);
        }

        assertExpectedTotals({
          target: targetKind,
          write,
          plannedItems: plan.itemsToInsert.length,
          plannedChecks: plan.undo.addedChecks.length,
          plannedCards: plan.preparedCards.length,
          expectItemsRaw: expectTotals.items,
          expectChecksRaw: expectTotals.checks,
          expectCardsRaw: expectTotals.cards,
        });

        await applyRemainingStatementTimeout(tx, startedAtMs, 'load-timestamp', totalTimeoutMs);
        const [{ ts: loadedAt }] = await tx<Array<{ ts: string }>>`SELECT date_trunc('milliseconds', now())::text AS ts`;

      const readySet = new Set(
        plan.readyUpdates.filter((r) => r.ready).map((r) => `${r.game}|${r.market}|${r.questionId}`),
      );

      const itemRowsToInsert = plan.itemsToInsert.map((item) => {
        const ready = readySet.has(`${item.game}|${item.market}|${item.questionId}`);
        return {
          game: item.game,
          market: item.market,
          questionId: item.questionId,
          why: item.why.slice(0, 500),
          readyAt: ready ? loadedAt : null,
        };
      });

      const checkRowsToInsert = plan.undo.addedChecks;
      totalChecksWritten = checkRowsToInsert.length;

      if (existsSync(undoPath)) {
        throw new Error(`Undo file already exists (${undoPath}); move it or run --back first`);
      }
      // Undo file written BEFORE commit with owner-only permissions (0600), manifest counts, and validated unique keys.
      const undoPayload: UndoRecord = validateUndoRecord({
        version: 2,
        createdAt: new Date().toISOString(),
        loadedAt,
        target: targetKind,
        counts: {
          items: itemRowsToInsert.length,
          checks: checkRowsToInsert.length,
          cards: plan.preparedCards.length,
          summaries: plan.preparedSummaries.length,
        },
        addedItems: itemRowsToInsert,
        addedChecks: checkRowsToInsert,
        addedCards: plan.preparedCards,
        addedSummaries: plan.preparedSummaries,
      });
      writeFileSync(undoPath, JSON.stringify(undoPayload), { flag: 'wx', mode: 0o600 });
      chmodSync(undoPath, 0o600);
      wroteUndoFile = true;

      // Plain INSERT ONLY (zero ON CONFLICT) on all 4 tables: any unexpected conflict throws and rolls back!
      for (let i = 0; i < itemRowsToInsert.length; i += CHUNK_WRITE) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'daily_home_items', totalTimeoutMs);
        const part = itemRowsToInsert.slice(i, i + CHUNK_WRITE);
        await tx`
          INSERT INTO daily_home_items (challenge_type, market, question_id, why, created_at, ready_at)
          SELECT r.game, r.market, r."questionId", r.why, ${loadedAt}::timestamptz, r."readyAt"::timestamptz
            FROM jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
              game text, market text, "questionId" uuid, why text, "readyAt" text
            )
        `;
      }

      for (let i = 0; i < checkRowsToInsert.length; i += CHUNK_WRITE) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'home_item_checks', totalTimeoutMs);
        const part = checkRowsToInsert.slice(i, i + CHUNK_WRITE);
        await tx`
          INSERT INTO harness.home_item_checks (
            challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen, checked_at
          )
          SELECT r.game, r."questionId", r.point, r.market, r.passed, r.by, r.guess, r.note, r.url, r.seen, ${loadedAt}::timestamptz
            FROM jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
              game text, "questionId" uuid, point text, market text, passed boolean,
              by text, guess boolean, note text, url text, seen text
            )
        `;
      }

      for (let i = 0; i < plan.preparedCards.length; i += CHUNK_WRITE) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'local_desk_cards', totalTimeoutMs);
        const part = plan.preparedCards.slice(i, i + CHUNK_WRITE);
        await tx`
          INSERT INTO harness.local_desk_cards (
            challenge_type, market, question_id, difficulty, sort_order, all_passed, has_failed,
            blocked_reason, blocked_reason_ka, preview_en, preview_ka, proof, checks, live_for_all,
            created_at, updated_at
          )
          SELECT r.challenge_type, r.market, r.question_id, r.difficulty, r.sort_order, r.all_passed, r.has_failed,
                 r.blocked_reason, r.blocked_reason_ka, r.preview_en, r.preview_ka, r.proof, r.checks, r.live_for_all,
                 ${loadedAt}::timestamptz, ${loadedAt}::timestamptz
            FROM jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
              challenge_type text, market text, question_id uuid, difficulty text, sort_order integer,
              all_passed boolean, has_failed boolean, blocked_reason text, blocked_reason_ka text,
              preview_en jsonb, preview_ka jsonb, proof jsonb, checks jsonb, live_for_all boolean
            )
        `;
      }

      if (plan.preparedSummaries.length > 0) {
        await applyRemainingStatementTimeout(tx, startedAtMs, 'local_desk_summaries', totalTimeoutMs);
        await tx`
          INSERT INTO harness.local_desk_summaries (
            market, game, places, items_total, items_ready, items_open, items_failed,
            items_soft, items_hard, days_consecutive, days_stored, owner_live, updated_at
          )
          SELECT r.market, r.game, r.places, r.items_total, r.items_ready, r.items_open, r.items_failed,
                 r.items_soft, r.items_hard, r.days_consecutive, r.days_stored, r.owner_live, ${loadedAt}::timestamptz
            FROM jsonb_to_recordset(${tx.json(plan.preparedSummaries as never)}::jsonb) AS r (
              market text, game text, places integer, items_total integer, items_ready integer,
              items_open integer, items_failed integer, items_soft integer, items_hard integer,
              days_consecutive integer, days_stored integer, owner_live boolean
            )
        `;
      }

      await applyRemainingStatementTimeout(tx, startedAtMs, 'pre-commit', totalTimeoutMs);
      reachedCommit = true;
    })
      .catch((err) => {
        throw wrapReadOnlyPermissionError(err, targetKind, true);
      });

    try {
      await Promise.race([writePromise, totalLimitPromise]);
    } catch (err) {
      if (reachedCommit && !(err instanceof UncertainDeadlineError)) {
        throw new Error(
          `Load failed around COMMIT — result unknown, check the database (undo file kept at ${undoPath}): ${(err as Error).message}`,
        );
      }
      throw err;
    } finally {
      if (timerId) clearTimeout(timerId);
    }

    if (!summary) throw new Error('Load produced no summary');
    const elapsedMs = Math.round(performance.now() - startedAtMs);
    const openCards = summary.preparedCards.filter((c) => !c.has_failed).length;
    const failedCards = summary.preparedCards.filter((c) => c.has_failed).length;
    console.log({
      target: targetLabel,
      mode: 'WRITE',
      inFile: summary.inFile,
      matchedItems: summary.matchedItems,
      missingItems: summary.missingItems,
      itemsInserted: summary.itemsToInsert.length,
      checksInserted: totalChecksWritten,
      cardsInserted: summary.preparedCards.length,
      openCards,
      failedCards,
      summariesInserted: summary.preparedSummaries.length,
      readyAfter: summary.readyAfter,
      elapsedMs,
      totalLimitMs: totalTimeoutMs,
      serverVersionNum: writeDeadline?.serverVersionNum,
      serverTransactionTimeout: writeDeadline?.serverTransactionTimeout ?? false,
      undoFile: undoPath,
    });
    console.log(formatTable(summary.table));
    console.log(`Written in ${elapsedMs} ms. Undo with: --target ${targetKind} --back --undo ${undoPath} --write`);
  } catch (error) {
    // Only archive the undo file on a confirmed pre-commit error (never when watchdog fired or commit outcome is uncertain).
    if (wroteUndoFile && !reachedCommit && !(error instanceof UncertainDeadlineError) && existsSync(undoPath)) {
      const archived = `${undoPath}.not-written-${Date.now()}`;
      renameSync(undoPath, archived);
      chmodSync(archived, 0o600);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const dir = argValue('dir');
  const wanted = argValue('target');
  const expectItemsRaw = argValue('expect-items');
  const expectChecksRaw = argValue('expect-checks');
  const expectCardsRaw = argValue('expect-cards');
  const timeoutRaw = argValue('timeout-ms');
  const write = hasFlag('write');
  const back = hasFlag('back');
  const { url, target } = resolveScriptConnection({ wantedTarget: wanted, write });

  const defaultTimeoutMs = back ? UNDO_TOTAL_TIMEOUT_MS : LOAD_TOTAL_TIMEOUT_MS;
  let totalTimeoutMs = defaultTimeoutMs;
  if (timeoutRaw !== undefined) {
    const parsed = Number.parseInt(timeoutRaw, 10);
    if (!Number.isFinite(parsed) || parsed < 100 || parsed > defaultTimeoutMs) {
      throw new Error(`--timeout-ms must be between 100 and ${defaultTimeoutMs}`);
    }
    totalTimeoutMs = parsed;
  }

  if (!back && !dir) throw new Error('--dir <local-dailies-dir> is required');
  if (!back && write && target.kind === 'production') {
    const missing: string[] = [];
    if (expectItemsRaw === undefined) missing.push('--expect-items <N>');
    if (expectChecksRaw === undefined) missing.push('--expect-checks <N>');
    if (expectCardsRaw === undefined) missing.push('--expect-cards <N>');
    if (missing.length > 0) {
      throw new Error(`--target production --write requires ${missing.join(', ')} matching the dry-run totals`);
    }
  }
  const undoPath = argValue('undo')
    ?? (dir ? path.join(dir, 'home', `undo-local-desk-${target.kind}.json`) : undefined);
  if (!undoPath) throw new Error('--undo <undo.json> or --dir <local-dailies-dir> is required with --back');

  const sql = postgres(url, {
    max: 1,
    prepare: false,
    connect_timeout: 15,
    onnotice: () => undefined,
    ssl: target.kind === 'local' ? false : 'require',
  });

  try {
    if (back) await runBack(sql, target.label, target.kind, undoPath, write, totalTimeoutMs);
    else {
      await runLoad(
        sql,
        target.label,
        target.kind,
        dir!,
        undoPath,
        write,
        { items: expectItemsRaw, checks: expectChecksRaw, cards: expectCardsRaw },
        totalTimeoutMs,
      );
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
