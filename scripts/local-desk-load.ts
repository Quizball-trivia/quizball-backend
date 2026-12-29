/**
 * Loads existing local-content stock, checks (points a to g), AND pre-built Local Desk cards
 * & per-country summaries (`harness.local_desk_cards`, `harness.local_desk_summaries`) from
 * check-table.csv and build/local-dailies/home so GET /local-desk runs in <= 10 ms.
 *
 * Dry run by default (BEGIN READ ONLY). Writes only with --write, keeping an undo file in the
 * private store; reverses cleanly with --back [--write].
 * Restricted to --target local|staging for now (refuses production, port 6543, and PGOPTIONS).
 * Uses BEGIN + SET LOCAL timeouts only on the 5432 pooler (never plain SET).
 *
 *   DATABASE_URL="<5432-url>" npx tsx scripts/local-desk-load.ts \
 *     --dir /Users/user/dev/quizball-private/whole-audit-20261226/build/local-dailies \
 *     --target local|staging [--write] [--back] [--undo <undo.json>]
 */
import 'dotenv/config';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { HOME_GAMES } from '../src/modules/harness/harness.home-checks.rules.js';
import {
  assertLoadTarget,
  formatTable,
  loadBundleFromDir,
  LOCAL_DESK_LOAD_LOCK,
  planLocalDeskLoad,
  undoRecordSchema,
  type CountryDayFutureRow,
  type DbQuestionRow,
  type ExistingCheckRow,
  type ExistingItemRow,
  type UndoRecord,
} from './local-desk-load.lib.js';

const CHUNK_READ = 200;
const CHUNK_WRITE = 250;
const GAMES = Object.keys(HOME_GAMES);

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > 0 ? process.argv[idx + 1] : undefined;
}

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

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

async function runBack(
  sql: postgres.Sql,
  targetLabel: string,
  targetKind: string,
  undoPath: string,
  write: boolean,
): Promise<void> {
  if (!existsSync(undoPath)) throw new Error(`Undo file not found: ${undoPath}`);
  const undo: UndoRecord = undoRecordSchema.parse(JSON.parse(readFileSync(undoPath, 'utf8')));
  if (undo.target !== targetKind) {
    throw new Error(`Undo file was recorded for --target ${undo.target}, refusing on --target ${targetKind}`);
  }

  let result: {
    itemsPresent: number;
    itemsRestored: number;
    checksPresent: number;
    checksSkippedPerson: number;
    checksRestored: number;
    cardsRemoved: number;
    summariesRemoved: number;
  } | undefined;

  await sql.begin(write ? 'READ WRITE' : 'READ ONLY', async (t) => {
    const tx = t as unknown as postgres.Sql;
    await tx`SET LOCAL lock_timeout = '5s'`;
    if (write) await tx`SET LOCAL statement_timeout = '120s'`;
    else await tx`SET LOCAL statement_timeout = '30s'`;
    await tx`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
    if (write) await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK}))`;

    let itemsPresent = 0;
    for (let i = 0; i < undo.addedItems.length; i += CHUNK_WRITE) {
      const part = undo.addedItems.slice(i, i + CHUNK_WRITE);
      if (write) {
        const res = await tx`
          DELETE FROM daily_home_items h
           USING jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid)
           WHERE h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
        `;
        itemsPresent += res.count;
      } else {
        const [row] = await tx<Array<{ n: number }>>`
          SELECT count(*)::int AS n
            FROM daily_home_items h
            JOIN jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid)
              ON h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
        `;
        itemsPresent += row?.n ?? 0;
      }
    }

    let itemsRestored = 0;
    if (undo.previousItems.length > 0) {
      if (write) {
        for (let i = 0; i < undo.previousItems.length; i += CHUNK_WRITE) {
          const part = undo.previousItems.slice(i, i + CHUNK_WRITE);
          const res = await tx`
            UPDATE daily_home_items h
               SET ready_at = r."readyAt"::timestamptz
              FROM jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid, "readyAt" text)
             WHERE h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
          `;
          itemsRestored += res.count;
        }
      } else {
        itemsRestored = undo.previousItems.length;
      }
    }

    let checksPresent = 0;
    let checksSkippedPerson = 0;
    for (let i = 0; i < undo.addedChecks.length; i += CHUNK_WRITE) {
      const part = undo.addedChecks.slice(i, i + CHUNK_WRITE);
      const [counts] = await tx<Array<{ deletable: number; person: number }>>`
        SELECT count(*) FILTER (WHERE c.checked_by NOT LIKE 'person:%')::int AS deletable,
               count(*) FILTER (WHERE c.checked_by LIKE 'person:%')::int AS person
          FROM harness.home_item_checks c
          JOIN jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, "questionId" uuid, point text, market text)
            ON c.challenge_type = r.game AND c.question_id = r."questionId" AND c.point = r.point AND c.market = r.market
      `;
      checksSkippedPerson += counts?.person ?? 0;
      if (write) {
        const res = await tx`
          DELETE FROM harness.home_item_checks c
           USING jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, "questionId" uuid, point text, market text)
           WHERE c.challenge_type = r.game AND c.question_id = r."questionId" AND c.point = r.point AND c.market = r.market
             AND c.checked_by NOT LIKE 'person:%'
        `;
        checksPresent += res.count;
      } else {
        checksPresent += counts?.deletable ?? 0;
      }
    }

    let checksRestored = 0;
    if (undo.previousChecks.length > 0) {
      if (write) {
        for (let i = 0; i < undo.previousChecks.length; i += CHUNK_WRITE) {
          const part = undo.previousChecks.slice(i, i + CHUNK_WRITE);
          const res = await tx`
            INSERT INTO harness.home_item_checks (
              challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen, checked_at
            )
            SELECT r.challenge_type, r.question_id, r.point, r.market, r.passed, r.checked_by,
                   r.guess, r.note, r.url, r.seen, r.checked_at::timestamptz
              FROM jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (
                challenge_type text, question_id uuid, point text, market text, passed boolean,
                checked_by text, guess boolean, note text, url text, seen text, checked_at text
              )
            ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
              SET passed = EXCLUDED.passed, checked_by = EXCLUDED.checked_by, guess = EXCLUDED.guess,
                  note = EXCLUDED.note, url = EXCLUDED.url, seen = EXCLUDED.seen, checked_at = EXCLUDED.checked_at
          `;
          checksRestored += res.count;
        }
      } else {
        checksRestored = undo.previousChecks.length;
      }
    }

    let cardsRemoved = 0;
    for (let i = 0; i < undo.addedCardKeys.length; i += CHUNK_WRITE) {
      const part = undo.addedCardKeys.slice(i, i + CHUNK_WRITE);
      if (write) {
        const res = await tx`
          DELETE FROM harness.local_desk_cards c
           USING jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid)
           WHERE c.challenge_type = r.game AND c.market = r.market AND c.question_id = r."questionId"
        `;
        cardsRemoved += res.count;
      } else {
        const [row] = await tx<Array<{ n: number }>>`
          SELECT count(*)::int AS n
            FROM harness.local_desk_cards c
            JOIN jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid)
              ON c.challenge_type = r.game AND c.market = r.market AND c.question_id = r."questionId"
        `;
        cardsRemoved += row?.n ?? 0;
      }
    }

    let summariesRemoved = 0;
    if (undo.addedSummaryKeys.length > 0) {
      if (write) {
        const res = await tx`
          DELETE FROM harness.local_desk_summaries s
           USING jsonb_to_recordset(${tx.json(undo.addedSummaryKeys)}::jsonb) AS r (market text, game text)
           WHERE s.market = r.market AND s.game = r.game
        `;
        summariesRemoved = res.count;
      } else {
        const [row] = await tx<Array<{ n: number }>>`
          SELECT count(*)::int AS n
            FROM harness.local_desk_summaries s
            JOIN jsonb_to_recordset(${tx.json(undo.addedSummaryKeys)}::jsonb) AS r (market text, game text)
              ON s.market = r.market AND s.game = r.game
        `;
        summariesRemoved = row?.n ?? 0;
      }
    }

    result = { itemsPresent, itemsRestored, checksPresent, checksSkippedPerson, checksRestored, cardsRemoved, summariesRemoved };
  });

  if (write) {
    const archived = `${undoPath}.undone-${Date.now()}`;
    renameSync(undoPath, archived);
    console.log({ target: targetLabel, mode: 'BACK WRITE', ...result, archivedUndo: archived });
  } else {
    console.log({ target: targetLabel, mode: 'BACK DRY RUN', ...result, undoFile: undoPath });
    console.log('Dry run: add --write to put the database back.');
  }
}

async function runLoad(
  sql: postgres.Sql,
  targetLabel: string,
  targetKind: 'local' | 'staging',
  dir: string,
  undoPath: string,
  write: boolean,
): Promise<void> {
  const bundle = loadBundleFromDir(dir);
  let wroteUndoFile = false;

  try {
    let summary: ReturnType<typeof planLocalDeskLoad> | undefined;

    await sql.begin(write ? 'READ WRITE' : 'READ ONLY', async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`SET LOCAL lock_timeout = '5s'`;
      if (write) await tx`SET LOCAL statement_timeout = '120s'`;
      else await tx`SET LOCAL statement_timeout = '30s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
      if (write) await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCAL_DESK_LOAD_LOCK}))`;

      const existingItems = await tx<ExistingItemRow[]>`
        SELECT challenge_type, market, question_id, why, ready_at::text AS ready_at, out_at::text AS out_at
          FROM daily_home_items
         WHERE challenge_type = ANY(${tx.array(GAMES)}::text[])
      `;
      const allIds = [
        ...new Set([
          ...bundle.items.map((i) => i.questionId),
          ...bundle.checks.map((c) => c.questionId),
          ...existingItems.map((i) => i.question_id),
        ]),
      ];

      const [dbQuestions, futureCountryDays, existingCards, existingSummaries] = await Promise.all([
        fetchDbQuestions(tx, allIds),
        tx<CountryDayFutureRow[]>`
          SELECT game, market, day::text AS day
            FROM daily_country_days
           WHERE out_at IS NULL AND day > current_date
           ORDER BY game, market, day
        `,
        tx<Array<{ market: string; challenge_type: string; question_id: string }>>`
          SELECT market, challenge_type, question_id FROM harness.local_desk_cards
        `,
        tx<Array<{ market: string; game: string }>>`
          SELECT market, game FROM harness.local_desk_summaries
        `,
      ]);

      const existingChecks: ExistingCheckRow[] = [];
      for (let i = 0; i < allIds.length; i += CHUNK_WRITE) {
        const chunk = allIds.slice(i, i + CHUNK_WRITE);
        const rows = await tx<ExistingCheckRow[]>`
          SELECT challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen,
                 checked_at::text AS checked_at
            FROM harness.home_item_checks
           WHERE question_id = ANY(${tx.array(chunk)}::uuid[])
             AND challenge_type = ANY(${tx.array(GAMES)}::text[])
        `;
        existingChecks.push(...rows);
      }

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
      summary = plan;

      if (!write) return;

      if (existsSync(undoPath)) {
        throw new Error(`Undo file already exists (${undoPath}); move it or run --back first`);
      }
      writeFileSync(undoPath, JSON.stringify(plan.undo), { flag: 'wx' });
      wroteUndoFile = true;

      for (let i = 0; i < plan.itemsToInsert.length; i += CHUNK_WRITE) {
        const part = plan.itemsToInsert.slice(i, i + CHUNK_WRITE).map((item) => ({
          game: item.game,
          market: item.market,
          questionId: item.questionId,
          why: item.why.slice(0, 500),
        }));
        await tx`
          INSERT INTO daily_home_items (challenge_type, market, question_id, why)
          SELECT r.game, r.market, r."questionId", r.why
            FROM jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid, why text)
          ON CONFLICT (challenge_type, market, question_id) DO NOTHING
        `;
      }

      const allCheckRows = [...plan.checksToUpsert, ...plan.codeChecksToUpsert].map((c) => ({
        game: c.game,
        question_id: c.questionId,
        point: c.point,
        market: c.point === 'c' ? (c.market ?? '') : '',
        passed: c.passed,
        checked_by: c.by,
        guess: c.guess ?? false,
        note: c.note?.trim().slice(0, 600) || null,
        url: c.url ?? null,
        seen: c.seen,
      }));
      for (let i = 0; i < allCheckRows.length; i += CHUNK_WRITE) {
        const part = allCheckRows.slice(i, i + CHUNK_WRITE);
        await tx`
          INSERT INTO harness.home_item_checks (
            challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen
          )
          SELECT r.game, r.question_id, r.point, r.market, r.passed, r.checked_by, r.guess, r.note, r.url, r.seen
            FROM jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (
              game text, question_id uuid, point text, market text, passed boolean,
              checked_by text, guess boolean, note text, url text, seen text
            )
          ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
            SET passed = EXCLUDED.passed, checked_by = EXCLUDED.checked_by, guess = EXCLUDED.guess,
                note = EXCLUDED.note, url = EXCLUDED.url, seen = EXCLUDED.seen, checked_at = now()
        `;
      }

      if (plan.codeChecksToDelete.length > 0) {
        await tx`
          DELETE FROM harness.home_item_checks c
           USING jsonb_to_recordset(${tx.json(plan.codeChecksToDelete)}::jsonb) AS u (game text, "questionId" uuid)
           WHERE c.challenge_type = u.game AND c.question_id = u."questionId"
             AND c.point = 'g' AND NOT c.passed AND c.checked_by = 'code'
        `;
      }

      for (let i = 0; i < plan.readyUpdates.length; i += CHUNK_WRITE) {
        const part = plan.readyUpdates.slice(i, i + CHUNK_WRITE);
        await tx`
          UPDATE daily_home_items h
             SET ready_at = CASE WHEN r.ready THEN coalesce(h.ready_at, now()) END
            FROM jsonb_to_recordset(${tx.json(part)}::jsonb) AS r (game text, market text, "questionId" uuid, ready boolean)
           WHERE h.challenge_type = r.game AND h.market = r.market AND h.question_id = r."questionId"
             AND (h.ready_at IS NOT NULL) <> r.ready
        `;
      }

      // Write pre-built cards for <= 10 ms GET /local-desk
      for (let i = 0; i < plan.preparedCards.length; i += CHUNK_WRITE) {
        const part = plan.preparedCards.slice(i, i + CHUNK_WRITE);
        await tx`
          INSERT INTO harness.local_desk_cards (
            challenge_type, market, question_id, difficulty, sort_order, all_passed, has_failed,
            blocked_reason, blocked_reason_ka, preview_en, preview_ka, proof, checks, live_for_all
          )
          SELECT r.challenge_type, r.market, r.question_id, r.difficulty, r.sort_order, r.all_passed, r.has_failed,
                 r.blocked_reason, r.blocked_reason_ka, r.preview_en, r.preview_ka, r.proof, r.checks, r.live_for_all
            FROM jsonb_to_recordset(${tx.json(part as never)}::jsonb) AS r (
              challenge_type text, market text, question_id uuid, difficulty text, sort_order integer,
              all_passed boolean, has_failed boolean, blocked_reason text, blocked_reason_ka text,
              preview_en jsonb, preview_ka jsonb, proof jsonb, checks jsonb, live_for_all boolean
            )
          ON CONFLICT (market, challenge_type, question_id) DO UPDATE
            SET difficulty = EXCLUDED.difficulty, sort_order = EXCLUDED.sort_order,
                all_passed = EXCLUDED.all_passed, has_failed = EXCLUDED.has_failed,
                blocked_reason = EXCLUDED.blocked_reason, blocked_reason_ka = EXCLUDED.blocked_reason_ka,
                preview_en = EXCLUDED.preview_en, preview_ka = EXCLUDED.preview_ka,
                proof = EXCLUDED.proof, checks = EXCLUDED.checks, live_for_all = EXCLUDED.live_for_all,
                updated_at = now()
        `;
      }

      // Write pre-built per-country, per-game inventory summaries (shortages computed on read)
      if (plan.preparedSummaries.length > 0) {
        await tx`
          INSERT INTO harness.local_desk_summaries (
            market, game, places, items_total, items_ready, items_open, items_failed,
            items_soft, items_hard, days_consecutive, days_stored, owner_live
          )
          SELECT r.market, r.game, r.places, r.items_total, r.items_ready, r.items_open, r.items_failed,
                 r.items_soft, r.items_hard, r.days_consecutive, r.days_stored, r.owner_live
            FROM jsonb_to_recordset(${tx.json(plan.preparedSummaries as never)}::jsonb) AS r (
              market text, game text, places integer, items_total integer, items_ready integer,
              items_open integer, items_failed integer, items_soft integer, items_hard integer,
              days_consecutive integer, days_stored integer, owner_live boolean
            )
          ON CONFLICT (market, game) DO UPDATE
            SET places = EXCLUDED.places, items_total = EXCLUDED.items_total, items_ready = EXCLUDED.items_ready,
                items_open = EXCLUDED.items_open, items_failed = EXCLUDED.items_failed,
                items_soft = EXCLUDED.items_soft, items_hard = EXCLUDED.items_hard,
                days_consecutive = EXCLUDED.days_consecutive, days_stored = EXCLUDED.days_stored,
                owner_live = EXCLUDED.owner_live, updated_at = now()
        `;
      }
    });

    if (!summary) throw new Error('Load produced no summary');
    console.log({
      target: targetLabel,
      mode: write ? 'WRITE' : 'DRY RUN',
      inFile: summary.inFile,
      matchedItems: summary.matchedItems,
      missingItems: summary.missingItems,
      itemsToInsert: summary.itemsToInsert.length,
      checksToSave: summary.checksToUpsert.length,
      checksSkippedOld: summary.checksSkippedOld,
      checksSkippedUnknown: summary.checksSkippedUnknown,
      checksSkippedPerson: summary.checksSkippedPerson,
      codeChecksToSave: summary.codeChecksToUpsert.length,
      preparedCards: summary.preparedCards.length,
      preparedSummaries: summary.preparedSummaries.length,
      readyAfter: summary.readyAfter,
      ...(write ? { undoFile: undoPath } : {}),
    });
    console.log(formatTable(summary.table));
    if (!write) console.log('Dry run: add --write to load them.');
    else console.log(`Written. Undo with: --back --undo ${undoPath} --write`);
  } catch (error) {
    if (wroteUndoFile && existsSync(undoPath)) {
      renameSync(undoPath, `${undoPath}.not-written-${Date.now()}`);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const dir = argValue('dir');
  const wanted = argValue('target');
  const write = hasFlag('write');
  const back = hasFlag('back');
  const target = assertLoadTarget(process.env.DATABASE_URL, wanted);

  if (!back && !dir) throw new Error('--dir <local-dailies-dir> is required');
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
    else await runLoad(sql, target.label, target.kind, dir!, undoPath, write);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
