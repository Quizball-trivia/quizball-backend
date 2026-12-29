/**
 * First-load script for local-content stock, checks (points a–g), and pre-built Local Desk
 * cards & per-country summaries (`harness.local_desk_cards`, `harness.local_desk_summaries`).
 *
 * Safety rules (local-desk-6.md):
 * 1. FIRST LOAD ONLY: write mode locks ONLY the desk's own 4 tables (no gameplay tables),
 *    refuses if any destination row already exists for the shelves/keys being loaded, and
 *    uses plain INSERT (zero ON CONFLICT) so any conflict rolls the entire transaction back.
 * 2. Dry run uses exact `BEGIN READ ONLY; SET LOCAL statement_timeout = '5s'; ...; ROLLBACK;`
 *    even on success, with small chunked reads only.
 * 3. `--target production --write` requires `--expect-cards <N>` matching the exact dry-run count.
 * 4. Undo file (v2) is written exclusively BEFORE commit with required `loadedAt` and full
 *    contents of every inserted row. `--back` removes a row ONLY if its entire content and
 *    `loadedAt` still match the undo file and it is untouched by any person.
 * 5. Enforces a 90-second total wall-clock time limit on the load transaction.
 *
 *   DATABASE_URL="<5432-url>" npx tsx scripts/local-desk-load.ts \
 *     --dir /Users/user/dev/quizball-private/whole-audit-20261226/build/local-dailies \
 *     --target local|staging|production [--write --expect-cards <N>] [--back] [--undo <undo.json>]
 */
import 'dotenv/config';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { HOME_GAMES } from '../src/modules/harness/harness.home-checks.rules.js';
import {
  assertExpectedCards,
  assertLoadTarget,
  formatTable,
  LOAD_TOTAL_TIMEOUT_MS,
  loadBundleFromDir,
  LOCAL_DESK_LOAD_LOCK,
  planLocalDeskLoad,
  undoRecordSchema,
  type CountryDayFutureRow,
  type DbQuestionRow,
  type ExistingCheckRow,
  type ExistingItemRow,
  type LocalDeskLoadTarget,
  type UndoRecord,
} from './local-desk-load.lib.js';

const CHUNK_READ = 200;
const CHUNK_WRITE = 250;
const GAMES = Object.keys(HOME_GAMES);

/** Sentinel thrown inside `BEGIN READ ONLY` so postgres.js ALWAYS executes `ROLLBACK`, even on success. */
class DryRunRollback extends Error {
  constructor() {
    super('DRY_RUN_ROLLBACK');
  }
}

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

function checkTotalBudget(startedAtMs: number, stage: string, limitMs = LOAD_TOTAL_TIMEOUT_MS): void {
  const elapsed = Math.round(performance.now() - startedAtMs);
  if (elapsed > limitMs) {
    throw new Error(`Load exceeded total ${Math.round(limitMs / 1000)}s time limit during ${stage} (${elapsed} ms); rolling back`);
  }
}

async function fetchDbQuestions(
  tx: postgres.Sql,
  ids: readonly string[],
): Promise<Map<string, DbQuestionRow>> {
  const map = new Map<string, DbQuestionRow>();
  for (let i = 0; i < ids.length; i += CHUNK_READ) {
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
  work: (tx: postgres.Sql) => Promise<T>,
): Promise<T> {
  let captured!: T;
  let completed = false;
  try {
    await sql.begin('READ ONLY', async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`SET LOCAL statement_timeout = '5s'`;
      await tx`SET LOCAL lock_timeout = '2s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '10s'`;
      captured = await work(tx);
      completed = true;
      // Always finish a read-only dry run with explicit ROLLBACK (never COMMIT).
      throw new DryRunRollback();
    });
  } catch (err) {
    if (err instanceof DryRunRollback && completed) return captured;
    throw err;
  }
  return captured;
}

async function runBack(
  sql: postgres.Sql,
  targetLabel: string,
  targetKind: LocalDeskLoadTarget,
  undoPath: string,
  write: boolean,
): Promise<void> {
  if (!existsSync(undoPath)) throw new Error(`Undo file not found: ${undoPath}`);
  // v2 schema requires `loadedAt` and full content of every inserted row.
  const undo: UndoRecord = undoRecordSchema.parse(JSON.parse(readFileSync(undoPath, 'utf8')));
  if (undo.target !== targetKind) {
    throw new Error(`Undo file was recorded for --target ${undo.target}, refusing on --target ${targetKind}`);
  }

  const executeBack = async (tx: postgres.Sql) => {
    const loadedAt = undo.loadedAt;
    if (write) {
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '30s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK}))`;
      await tx`LOCK TABLE daily_home_items, harness.home_item_checks, harness.local_desk_cards, harness.local_desk_summaries IN SHARE ROW EXCLUSIVE MODE`;
    }

    // 1. daily_home_items: remove ONLY if whole content (why, ready_at, created_at = loadedAt, out_at IS NULL) matches undo file AND untouched by any person.
    let itemsRemoved = 0;
    let itemsSkippedModified = 0;
    for (let i = 0; i < undo.addedItems.length; i += CHUNK_WRITE) {
      const part = undo.addedItems.slice(i, i + CHUNK_WRITE);
      const [counts] = await tx<Array<{ exact: number; modified: number }>>`
        SELECT
          count(*) FILTER (
            WHERE h.why = r.why
              AND h.out_at IS NULL
              AND h.created_at = ${loadedAt}::timestamptz
              AND h.ready_at IS NOT DISTINCT FROM r."readyAt"::timestamptz
              AND NOT EXISTS (
                SELECT 1 FROM harness.local_desk_decisions d
                 WHERE d.game = h.challenge_type AND d.market = h.market AND d.question_id = h.question_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM harness.content_marks m
                 WHERE m.game = 'local-' || h.challenge_type AND m.shelf = 'home:' || h.market AND m.item_id = h.question_id::text
              )
          )::int AS exact,
          count(*) FILTER (
            WHERE NOT (
              h.why = r.why
              AND h.out_at IS NULL
              AND h.created_at = ${loadedAt}::timestamptz
              AND h.ready_at IS NOT DISTINCT FROM r."readyAt"::timestamptz
              AND NOT EXISTS (
                SELECT 1 FROM harness.local_desk_decisions d
                 WHERE d.game = h.challenge_type AND d.market = h.market AND d.question_id = h.question_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM harness.content_marks m
                 WHERE m.game = 'local-' || h.challenge_type AND m.shelf = 'home:' || h.market AND m.item_id = h.question_id::text
              )
            )
          )::int AS modified
          FROM daily_home_items h
          JOIN jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
            game text, market text, "questionId" uuid, why text, "readyAt" text
          )
            ON h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
      `;
      itemsSkippedModified += counts?.modified ?? 0;
      if (write) {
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
             AND NOT EXISTS (
               SELECT 1 FROM harness.local_desk_decisions d
                WHERE d.game = h.challenge_type AND d.market = h.market AND d.question_id = h.question_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM harness.content_marks m
                WHERE m.game = 'local-' || h.challenge_type AND m.shelf = 'home:' || h.market AND m.item_id = h.question_id::text
             )
        `;
        itemsRemoved += res.count;
      } else {
        itemsRemoved += counts?.exact ?? 0;
      }
    }

    // 2. harness.home_item_checks: remove ONLY if every column matches undo file, checked_at = loadedAt, and not person:*.
    let checksRemoved = 0;
    let checksSkippedModified = 0;
    for (let i = 0; i < undo.addedChecks.length; i += CHUNK_WRITE) {
      const part = undo.addedChecks.slice(i, i + CHUNK_WRITE);
      const [counts] = await tx<Array<{ exact: number; modified: number }>>`
        SELECT
          count(*) FILTER (
            WHERE c.checked_by NOT LIKE 'person:%'
              AND c.passed = r.passed
              AND c.checked_by = r.by
              AND c.guess = r.guess
              AND c.note IS NOT DISTINCT FROM r.note
              AND c.url IS NOT DISTINCT FROM r.url
              AND c.seen = r.seen
              AND c.checked_at = ${loadedAt}::timestamptz
          )::int AS exact,
          count(*) FILTER (
            WHERE NOT (
              c.checked_by NOT LIKE 'person:%'
              AND c.passed = r.passed
              AND c.checked_by = r.by
              AND c.guess = r.guess
              AND c.note IS NOT DISTINCT FROM r.note
              AND c.url IS NOT DISTINCT FROM r.url
              AND c.seen = r.seen
              AND c.checked_at = ${loadedAt}::timestamptz
            )
          )::int AS modified
          FROM harness.home_item_checks c
          JOIN jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
            game text, "questionId" uuid, point text, market text, passed boolean,
            by text, guess boolean, note text, url text, seen text
          )
            ON c.challenge_type = r.game AND c.question_id = r."questionId"
           AND c.point = r.point AND c.market = r.market
      `;
      checksSkippedModified += counts?.modified ?? 0;
      if (write) {
        const res = await tx`
          DELETE FROM harness.home_item_checks c
           USING jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
             game text, "questionId" uuid, point text, market text, passed boolean,
             by text, guess boolean, note text, url text, seen text
           )
           WHERE c.challenge_type = r.game AND c.question_id = r."questionId"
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
      } else {
        checksRemoved += counts?.exact ?? 0;
      }
    }

    // 3. harness.local_desk_cards: remove ONLY if EVERY column equals undo record, loadedAt matches, and untouched by any person.
    let cardsRemoved = 0;
    let cardsSkippedModified = 0;
    for (let i = 0; i < undo.addedCards.length; i += CHUNK_WRITE) {
      const part = undo.addedCards.slice(i, i + CHUNK_WRITE);
      const [counts] = await tx<Array<{ exact: number; modified: number }>>`
        SELECT
          count(*) FILTER (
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
              AND NOT EXISTS (
                SELECT 1 FROM harness.local_desk_decisions d
                 WHERE d.game = c.challenge_type AND d.market = c.market AND d.question_id = c.question_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM harness.content_marks m
                 WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text
              )
          )::int AS exact,
          count(*) FILTER (
            WHERE NOT (
              c.difficulty = r.difficulty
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
              AND NOT EXISTS (
                SELECT 1 FROM harness.local_desk_decisions d
                 WHERE d.game = c.challenge_type AND d.market = c.market AND d.question_id = c.question_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM harness.content_marks m
                 WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text
              )
            )
          )::int AS modified
          FROM harness.local_desk_cards c
          JOIN jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
            challenge_type text, market text, question_id uuid, difficulty text, sort_order integer,
            all_passed boolean, has_failed boolean, blocked_reason text, blocked_reason_ka text,
            preview_en jsonb, preview_ka jsonb, proof jsonb, checks jsonb, live_for_all boolean
          )
            ON c.challenge_type = r.challenge_type AND c.market = r.market AND c.question_id = r.question_id
      `;
      cardsSkippedModified += counts?.modified ?? 0;
      if (write) {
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
             AND NOT EXISTS (
               SELECT 1 FROM harness.local_desk_decisions d
                WHERE d.game = c.challenge_type AND d.market = c.market AND d.question_id = c.question_id
             )
             AND NOT EXISTS (
               SELECT 1 FROM harness.content_marks m
                WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text
             )
        `;
        cardsRemoved += res.count;
      } else {
        cardsRemoved += counts?.exact ?? 0;
      }
    }

    // 4. harness.local_desk_summaries: remove ONLY if EVERY column equals undo record AND updated_at = loadedAt.
    let summariesRemoved = 0;
    let summariesSkippedModified = 0;
    if (undo.addedSummaries.length > 0) {
      const [counts] = await tx<Array<{ exact: number; modified: number }>>`
        SELECT
          count(*) FILTER (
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
              AND NOT EXISTS (
                SELECT 1 FROM harness.local_desk_decisions d
                 WHERE d.market = s.market AND d.game = s.game
              )
          )::int AS exact,
          count(*) FILTER (
            WHERE NOT (
              s.places = r.places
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
              AND NOT EXISTS (
                SELECT 1 FROM harness.local_desk_decisions d
                 WHERE d.market = s.market AND d.game = s.game
              )
            )
          )::int AS modified
          FROM harness.local_desk_summaries s
          JOIN jsonb_to_recordset(${tx.json(undo.addedSummaries as never)}::jsonb) AS r (
            market text, game text, places integer, items_total integer, items_ready integer,
            items_open integer, items_failed integer, items_soft integer, items_hard integer,
            days_consecutive integer, days_stored integer, owner_live boolean
          )
            ON s.market = r.market AND s.game = r.game
      `;
      summariesSkippedModified += counts?.modified ?? 0;
      if (write) {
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
             AND NOT EXISTS (
               SELECT 1 FROM harness.local_desk_decisions d
                WHERE d.market = s.market AND d.game = s.game
             )
        `;
        summariesRemoved = res.count;
      } else {
        summariesRemoved = counts?.exact ?? 0;
      }
    }

    return {
      itemsRemoved,
      itemsSkippedModified,
      checksRemoved,
      checksSkippedModified,
      cardsRemoved,
      cardsSkippedModified,
      summariesRemoved,
      summariesSkippedModified,
    };
  };

  const result = write
    ? await sql.begin('READ WRITE', (t) => executeBack(t as unknown as postgres.Sql))
    : await runReadOnlyWithRollback(sql, executeBack);

  if (write) {
    const archived = `${undoPath}.undone-${Date.now()}`;
    renameSync(undoPath, archived);
    console.log({ target: targetLabel, mode: 'BACK WRITE', loadedAt: undo.loadedAt, ...result, archivedUndo: archived });
  } else {
    console.log({ target: targetLabel, mode: 'BACK DRY RUN (ROLLBACK)', loadedAt: undo.loadedAt, ...result, undoFile: undoPath });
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
  expectCardsRaw: string | undefined,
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

  const readStateAndPlan = async (tx: postgres.Sql) => {
    // Small chunked reads only (works within 5s statement_timeout on dry run).
    const [existingItems, existingChecks, existingCards, existingSummaries, futureCountryDays] = await Promise.all([
      tx<ExistingItemRow[]>`
        SELECT h.challenge_type, h.market, h.question_id, h.why, h.ready_at::text AS ready_at, h.out_at::text AS out_at
          FROM daily_home_items h
          JOIN jsonb_to_recordset(${tx.json(targetShelves as never)}::jsonb) AS s (game text, market text)
            ON h.challenge_type = s.game AND h.market = s.market
      `,
      (async () => {
        const rows: ExistingCheckRow[] = [];
        for (let i = 0; i < allBundleIds.length; i += CHUNK_READ) {
          const chunk = allBundleIds.slice(i, i + CHUNK_READ);
          const part = await tx<ExistingCheckRow[]>`
            SELECT challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen,
                   checked_at::text AS checked_at
              FROM harness.home_item_checks
             WHERE question_id = ANY(${tx.array(chunk)}::uuid[])
               AND challenge_type = ANY(${tx.array(GAMES)}::text[])
          `;
          rows.push(...part);
        }
        return rows;
      })(),
      tx<Array<{ market: string; challenge_type: string; question_id: string }>>`
        SELECT c.market, c.challenge_type, c.question_id
          FROM harness.local_desk_cards c
          JOIN jsonb_to_recordset(${tx.json(targetShelves as never)}::jsonb) AS s (game text, market text)
            ON c.challenge_type = s.game AND c.market = s.market
      `,
      tx<Array<{ market: string; game: string }>>`
        SELECT market, game FROM harness.local_desk_summaries
      `,
      tx<CountryDayFutureRow[]>`
        SELECT game, market, day::text AS day
          FROM daily_country_days
         WHERE out_at IS NULL AND day > current_date
         ORDER BY game, market, day
      `,
    ]);

    const dbQuestions = await fetchDbQuestions(tx, allBundleIds);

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
      const { plan, existingCounts } = await runReadOnlyWithRollback(sql, readStateAndPlan);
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
      });
      console.log(formatTable(plan.table));
      const anyExisting = Object.values(existingCounts).some((n) => n > 0);
      if (anyExisting) {
        console.log('Warning: destination already contains rows for these shelves — first-load --write will refuse.');
      } else {
        console.log(
          targetKind === 'production'
            ? `Dry run: add --write --expect-cards ${plan.preparedCards.length} to load them.`
            : `Dry run: add --write [--expect-cards ${plan.preparedCards.length}] to load them.`,
        );
      }
      return;
    }

    // WRITE MODE: first load only, locked on desk's 4 own tables, plain INSERT (zero ON CONFLICT), 90s total limit.
    let summary: ReturnType<typeof planLocalDeskLoad> | undefined;
    let totalChecksWritten = 0;

    let timerId: ReturnType<typeof setTimeout> | undefined;
    const totalLimitPromise = new Promise<never>((_resolve, reject) => {
      timerId = setTimeout(() => {
        void sql.end({ timeout: 1 }).catch(() => undefined);
        reject(new Error(`Load exceeded total ${Math.round(totalTimeoutMs / 1000)}s time limit; connection aborted & rolled back`));
      }, totalTimeoutMs);
    });

    const writePromise = sql.begin('READ WRITE', async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`SET LOCAL lock_timeout = '5s'`;
      await tx`SET LOCAL statement_timeout = '30s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK}))`;
      // Lock ONLY the desk's own 4 tables (never any live gameplay table).
      await tx`LOCK TABLE daily_home_items, harness.home_item_checks, harness.local_desk_cards, harness.local_desk_summaries IN SHARE ROW EXCLUSIVE MODE`;
      checkTotalBudget(startedAtMs, 'lock', totalTimeoutMs);

      const { plan, existingCounts } = await readStateAndPlan(tx);
      summary = plan;

      // FIRST LOAD ONLY: refuse if ANY row already exists for the shelves/keys we are loading!
      const conflicts = Object.entries(existingCounts).filter(([, n]) => n > 0);
      if (conflicts.length > 0) {
        const detail = conflicts.map(([k, n]) => `${k}=${n}`).join(', ');
        throw new Error(`Refusing first-load write: destination already has rows (${detail}); clear or --back first`);
      }

      assertExpectedCards({
        target: targetKind,
        write,
        plannedCards: plan.preparedCards.length,
        expectCardsRaw,
      });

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
      // Undo file written BEFORE commit with required loadedAt and full content of every inserted row.
      const undoPayload: UndoRecord = {
        version: 2,
        createdAt: new Date().toISOString(),
        loadedAt,
        target: targetKind,
        addedItems: itemRowsToInsert,
        addedChecks: checkRowsToInsert,
        addedCards: plan.preparedCards,
        addedSummaries: plan.preparedSummaries,
      };
      writeFileSync(undoPath, JSON.stringify(undoPayload), { flag: 'wx' });
      wroteUndoFile = true;

      // Plain INSERT ONLY (zero ON CONFLICT) on all 4 tables: any unexpected conflict throws and rolls back!
      for (let i = 0; i < itemRowsToInsert.length; i += CHUNK_WRITE) {
        checkTotalBudget(startedAtMs, 'daily_home_items', totalTimeoutMs);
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
        checkTotalBudget(startedAtMs, 'home_item_checks', totalTimeoutMs);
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
        checkTotalBudget(startedAtMs, 'local_desk_cards', totalTimeoutMs);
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
        checkTotalBudget(startedAtMs, 'local_desk_summaries', totalTimeoutMs);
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

      checkTotalBudget(startedAtMs, 'pre-commit', totalTimeoutMs);
      reachedCommit = true;
    });

    try {
      await Promise.race([writePromise, totalLimitPromise]);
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
      undoFile: undoPath,
    });
    console.log(formatTable(summary.table));
    console.log(`Written in ${elapsedMs} ms. Undo with: --target ${targetKind} --back --undo ${undoPath} --write`);
  } catch (error) {
    // Only archive the undo file on a confirmed pre-commit rollback; keep it intact if commit outcome is uncertain.
    if (wroteUndoFile && !reachedCommit && existsSync(undoPath)) {
      renameSync(undoPath, `${undoPath}.not-written-${Date.now()}`);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const dir = argValue('dir');
  const wanted = argValue('target');
  const expectCardsRaw = argValue('expect-cards');
  const timeoutRaw = argValue('timeout-ms');
  const write = hasFlag('write');
  const back = hasFlag('back');
  const target = assertLoadTarget(process.env.DATABASE_URL, wanted);

  let totalTimeoutMs = LOAD_TOTAL_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    const parsed = Number.parseInt(timeoutRaw, 10);
    if (!Number.isFinite(parsed) || parsed < 100 || parsed > LOAD_TOTAL_TIMEOUT_MS) {
      throw new Error(`--timeout-ms must be between 100 and ${LOAD_TOTAL_TIMEOUT_MS}`);
    }
    totalTimeoutMs = parsed;
  }

  if (!back && !dir) throw new Error('--dir <local-dailies-dir> is required');
  if (!back && write && target.kind === 'production' && expectCardsRaw === undefined) {
    throw new Error('--target production --write requires --expect-cards <N> matching the dry-run card count');
  }
  const undoPath = argValue('undo')
    ?? (dir ? path.join(dir, 'home', `undo-local-desk-${target.kind}.json`) : undefined);
  if (!undoPath) throw new Error('--undo <undo.json> or --dir <local-dailies-dir> is required with --back');

  const sql = postgres(process.env.DATABASE_URL!, {
    max: 1,
    prepare: false,
    connect_timeout: 15,
    onnotice: () => undefined,
    ssl: target.kind === 'local' ? false : 'require',
  });

  try {
    if (back) await runBack(sql, target.label, target.kind, undoPath, write);
    else await runLoad(sql, target.label, target.kind, dir!, undoPath, write, expectCardsRaw, totalTimeoutMs);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
