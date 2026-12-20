/**
 * Tournament content seeder — copies frozen question content into
 * wl_questions at content_pending, days before play.
 *
 * Sourcing rules:
 *  - Draws ONLY published questions with BOTH locales present on every
 *    display field. Competitive kinds prefer visibility='wl_private'
 *    (player APIs can never list those); the public bank is a fallback
 *    ONLY when the tournament config sets allow_public_bank (test
 *    tournaments and the launch edition).
 *  - Repeat-avoidance: source ids used by any tournament created in the
 *    last WL_REPEAT_AVOID_DAYS are excluded.
 *  - Higher/Lower: one source row's matchups become the round's step
 *    slots (each slot = one matchup), so a chain always compares within
 *    one stat.
 *  - Reserves: +WL_RESERVES_PER_KIND rows per (game, kind) for crash
 *    replacement of voided attempts.
 *  - Insufficient stock ⇒ returns { ok: false } and seeds NOTHING (the
 *    tournament stays content_pending; the orchestrator retries and ops
 *    sees the log) — never a partially seeded event.
 */

import { sql } from '../../db/index.js';
import { inKickOffPool } from '../room/content-checks.js';
import { logger } from '../../core/logger.js';
import { WL_QUESTIONS_PER_ROUND, WL_ROUND_ORDER, type WlRoundKind } from './wl-rules.js';

export const WL_RESERVES_PER_KIND = 2;
export const WL_REPEAT_AVOID_DAYS = 35;
export const WL_GAME_COUNT = 4; // 3 qualifier games + the Sunday final

export const KIND_TO_SOURCE: Record<WlRoundKind, string> = {
  true_false: 'true_false',
  higher_lower: 'high_low',
  mcq: 'mcq_single',
  career_path: 'career_path',
  sky_shot: 'sky_shot',
  who_am_i: 'clue_chain',
  // Money drop bets on regular MCQs — same bank as the mcq round (the two
  // draws are deduped in-pass so one tournament never repeats a question).
  money_drop: 'mcq_single',
  put_in_order: 'put_in_order',
};

export interface SourceRow {
  id: string;
  prompt: Record<string, unknown>;
  payload: Record<string, unknown>;
}

function hasBothLocales(value: unknown): boolean {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record['en'] === 'string' && record['en'].trim() !== ''
    && typeof record['ka'] === 'string' && record['ka'].trim() !== '';
}

/** Every i18n-looking object in the payload must carry en + ka. */
export function payloadFullyBilingual(prompt: unknown, payload: unknown): boolean {
  if (!hasBothLocales(prompt)) return false;
  const walk = (node: unknown): boolean => {
    if (node == null || typeof node !== 'object') return true;
    if (Array.isArray(node)) return node.every(walk);
    const record = node as Record<string, unknown>;
    // An object with EITHER locale key is an i18n field — require both.
    if ('en' in record || 'ka' in record) return hasBothLocales(record);
    return Object.values(record).every(walk);
  };
  return walk(payload);
}

/** How many SOURCE rows a full tournament needs per kind (slots + reserves). */
export function wlSourceNeedPerKind(kind: WlRoundKind, games: number = WL_GAME_COUNT): number {
  const perGame = kind === 'higher_lower'
    ? 1 // one source row covers the whole matchup chain
    : WL_QUESTIONS_PER_ROUND[kind];
  return games * (perGame + WL_RESERVES_PER_KIND);
}

export async function drawSources(
  kind: WlRoundKind,
  need: number,
  allowPublicBank: boolean,
  deterministic: boolean,
  pagingSeed: string,
  excludeIds?: ReadonlySet<string>,
  reseedOf?: string,
  priorityIds: readonly string[] = [],
  /** Public bank only: for public events (podcast night) whose answers are
   *  revealed live, so protected wl_private stock is never exposed. */
  publicOnly = false
): Promise<SourceRow[]> {
  const sourceType = KIND_TO_SOURCE[kind];
  // Owner's product call (2026-08-07): the mcq round is the VISUAL round —
  // image questions outrank even protected text stock there. Money drop is
  // the opposite: curated wl_private TEXT first, images left for mcq.
  const preferImages = kind === 'mcq';
  const preferText = kind === 'money_drop';
  // A high_low source must carry one matchup per question in the round.
  const minMatchups = kind === 'higher_lower' ? WL_QUESTIONS_PER_ROUND.higher_lower : 0;
  // Stable within one seeding pass: RANDOM() would reshuffle every page,
  // repeating and skipping rows across OFFSETs. The per-tournament seed
  // keeps selection pseudo-random ACROSS tournaments yet deterministic
  // within this draw.
  const order = deterministic
    ? sql`md5(q.id::text)`
    : sql`md5(q.id::text || ${pagingSeed})`;
  const visibility = publicOnly
    ? sql`q.visibility = 'public'`
    : allowPublicBank
      ? sql`q.visibility IN ('wl_private', 'public')`
      : sql`q.visibility = 'wl_private'`;
  // Protected stock is ALWAYS preferred over public fallback (SQL-level
  // priority, before any randomization), and pages keep fetching until the
  // bilingual filter has enough rows or the pool is exhausted — a batch of
  // monolingual rows must not masquerade as a shortage.
  const picked: SourceRow[] = [];
  const pageSize = Math.max(need * 3, 50);
  const skip = excludeIds ?? new Set<string>();
  for (let offset = 0; picked.length < need; offset += pageSize) {
    const rows = await sql<SourceRow[]>`
      SELECT q.id, q.prompt, qp.payload
      FROM questions q
      JOIN question_payloads qp ON qp.question_id = q.id
      WHERE q.status = 'published'
        AND q.type = ${sourceType}
        AND ${visibility}
        AND (${minMatchups} = 0 OR jsonb_array_length(qp.payload->'matchups') >= ${minMatchups})
        AND NOT ${inKickOffPool(sql`q.id`, sql`q.prompt`)}
        AND NOT EXISTS (
          SELECT 1 FROM wl_questions w
          JOIN wl_tournaments wt ON wt.id = w.tournament_id
          WHERE w.source_question_id = q.id
            AND wt.id <> ${reseedOf ?? '00000000-0000-0000-0000-000000000000'}::uuid
            AND wt.created_at > NOW() - make_interval(days => ${WL_REPEAT_AVOID_DAYS})
            -- Test events must not burn the weekly pool: on staging the
            -- harness runs many compressed tournaments a day, and with a
            -- repeat-avoid that counted them, thin kinds (high_low!)
            -- starve within a single afternoon of testing.
            AND wt.is_test = false
        )
      -- Questions the editor asked for (CMS "Use in next weekend") come first of all.
      ORDER BY (q.id = ANY(${sql.array([...priorityIds])}::uuid[])) DESC,
               (${preferImages}
                 AND qp.payload->'image' IS NOT NULL
                 AND qp.payload->>'image' <> 'null') DESC,
               (q.visibility = 'wl_private') DESC,
               (${preferText}
                 AND (qp.payload->'image' IS NULL OR qp.payload->>'image' = 'null')) DESC,
               -- Editor content (CMS batch or script-ingested, created_by NULL)
               -- outranks anything the agent pipeline left in the pool.
               (q.created_by IS NULL OR EXISTS (
                 SELECT 1 FROM wl_content_batch_rows b WHERE b.question_id = q.id
               )) DESC,
               ${order}
      LIMIT ${pageSize} OFFSET ${offset}
    `;
    if (rows.length === 0) break;
    for (const r of rows) {
      if (picked.length >= need) break;
      if (skip.has(r.id)) continue;
      if (payloadFullyBilingual(r.prompt, r.payload)) picked.push(r);
    }
    if (rows.length < pageSize) break;
  }
  return picked;
}

export interface SlotInsert {
  gameIndex: number;
  roundIndex: number | null;
  questionIndex: number | null;
  reserveOrdinal: number;
  kind: WlRoundKind;
  payload: Record<string, unknown>;
  evaluation: Record<string, unknown>;
  /** Null for hand-written show-pack questions (no bank source). */
  sourceQuestionId: string | null;
}

/** Split a source row into WL payload (display) + evaluation (answers). */
export function splitSource(kind: WlRoundKind, source: SourceRow, matchupIndex?: number): {
  payload: Record<string, unknown>;
  evaluation: Record<string, unknown>;
} {
  const p = source.payload;
  switch (kind) {
    case 'mcq': {
      const options = (p['options'] as Array<Record<string, unknown>> ?? []);
      return {
        payload: {
          prompt: source.prompt,
          options: options.map((o) => ({ id: o['id'], text: o['text'] })),
          image: p['image'] ?? null,
        },
        evaluation: { correct_id: options.find((o) => o['is_correct'] === true)?.['id'] ?? null },
      };
    }
    case 'true_false': {
      const options = (p['options'] as Array<Record<string, unknown>> ?? []);
      return {
        payload: { prompt: source.prompt },
        evaluation: { correct_id: options.find((o) => o['is_correct'] === true)?.['id'] ?? null },
      };
    }
    case 'higher_lower': {
      const matchups = (p['matchups'] as Array<Record<string, unknown>> ?? []);
      const m = matchups[matchupIndex ?? 0] ?? matchups[0]!;
      return {
        payload: {
          stat_label: p['stat_label'],
          left_name: m['left_name'],
          right_name: m['right_name'],
        },
        evaluation: {
          left_value: m['left_value'],
          right_value: m['right_value'],
        },
      };
    }
    case 'career_path':
      return {
        payload: { clubs: p['clubs'] },
        evaluation: {
          display_answer: p['display_answer'],
          accepted_answers: p['accepted_answers'],
        },
      };
    case 'who_am_i':
      return {
        payload: { clues: p['clues'] },
        evaluation: {
          display_answer: p['display_answer'],
          accepted_answers: p['accepted_answers'],
        },
      };
    case 'put_in_order': {
      const items = (p['items'] as Array<Record<string, unknown>> ?? []);
      // sort_value is a RANK (1 = first slot), not a metric: ranked's engine
      // sorts ascending unconditionally and the instruction text carries the
      // direction wording. Honoring the payload's direction field here
      // REVERSED the answer key on every 'desc' question (Aug-8 launch bug —
      // correct answers scored 0, backwards answers scored full).
      const sorted = [...items].sort((a, b) => Number(a['sort_value']) - Number(b['sort_value']));
      // Deterministic display shuffle (id order ≠ answer order); details are
      // deliberately DROPPED — they can carry the sort value in plain text.
      const display = [...items].sort((a, b) => String(a['id']).localeCompare(String(b['id'])));
      return {
        payload: {
          prompt: source.prompt,
          instruction: p['instruction'] ?? null,
          items: display.map((i) => ({ id: i['id'], label: i['label'], emoji: i['emoji'] ?? null })),
        },
        evaluation: { order: sorted.map((i) => String(i['id'])) },
      };
    }
    case 'money_drop': {
      // Same mcq_single source shape; no image — the betting board carries
      // sliders and bill stacks, there is no room for artwork (and image
      // stock is reserved for the mcq round's visual preference).
      const options = (p['options'] as Array<Record<string, unknown>> ?? []);
      return {
        payload: {
          prompt: source.prompt,
          options: options.map((o) => ({ id: o['id'], text: o['text'] })),
        },
        evaluation: { correct_id: options.find((o) => o['is_correct'] === true)?.['id'] ?? null },
      };
    }
    case 'sky_shot':
      // Show packs only: never drawn from the bank.
      return { payload: { prompt: source.prompt }, evaluation: {} };
  }
}

export interface WlSeedResult {
  ok: boolean;
  inserted: number;
  shortages?: Partial<Record<WlRoundKind, { need: number; have: number }>>;
}

export interface WlSeedPlan {
  ok: boolean;
  slots: SlotInsert[];
  shortages?: WlSeedResult['shortages'];
}

/**
 * Every writer that picks pool questions for an event (automatic seeding, CMS
 * re-draw, CMS lineup save) takes this transaction-scoped lock around its
 * write, so two of them can never both hand out the same pool question. It
 * is released at commit, which also makes it safe behind the transaction pooler.
 */
export async function wlLockContentAllocation(tx: typeof sql): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'))`;
}

/**
 * Under the allocation lock: planned sources another weekend took meanwhile
 * (a plan is drawn before the lock). A non-empty result means re-plan.
 */
export async function wlSourcesTakenElsewhere(tx: typeof sql, tournamentId: string, sourceIds: readonly string[]): Promise<string[]> {
  if (!sourceIds.length) return [];
  const rows = await tx<{ id: string }[]>`
    SELECT DISTINCT w.source_question_id AS id FROM wl_questions w JOIN wl_tournaments t ON t.id = w.tournament_id
    WHERE w.source_question_id = ANY(${tx.array([...sourceIds])}::uuid[]) AND t.id <> ${tournamentId} AND t.is_test = false
      AND t.created_at > NOW() - make_interval(days => ${WL_REPEAT_AVOID_DAYS})
    UNION
    SELECT q.id FROM questions q WHERE q.id = ANY(${tx.array([...sourceIds])}::uuid[]) AND ${inKickOffPool(sql`q.id`, sql`q.prompt`)}`;
  return rows.map((r) => r.id);
}

/** Insert planned slots (exported so a reseed can do it inside its own transaction). */
/** A league question Kick Off also has: refused at the one place every lineup, seed and reseed is written. */
export class WlKickOffClashError extends Error {
  constructor(count: number) {
    super(`${count} question(s) of this lineup are in Kick Off (same bank question or the same wording in any language); the league would reveal their answers. Replace them; nothing was saved`);
    this.name = 'WlKickOffClashError';
  }
}

export async function wlInsertTournamentSlots(tx: typeof sql, tournamentId: string, slots: readonly SlotInsert[], opts: { storedShowPack?: boolean } = {}): Promise<void> {
  // The questions as the league will deal them (a lineup's own uploads included), checked under the caller's allocation
  // lock, which Kick Off's publishers also take: what passes here cannot be published to Kick Off before it is stored.
  // A stored show pack is itself the reservation (Kick Off keeps its questions off), so installing it is not refused.
  const dealt = opts.storedShowPack ? [] : slots.map((s) => ({ id: s.sourceQuestionId, prompt: (s.payload as { prompt?: unknown } | null)?.prompt ?? null }));
  if (dealt.length > 0) {
    const [{ clash }] = await tx<{ clash: number }[]>`
      SELECT count(*)::int AS clash FROM jsonb_to_recordset(${sql.json(dealt as never)}::jsonb) AS d(id text, prompt jsonb)
       WHERE ${inKickOffPool(sql`d.id`, sql`d.prompt`)}`;
    if (clash > 0) throw new WlKickOffClashError(clash);
  }
  for (const slot of slots) {
    await tx`
      INSERT INTO wl_questions (
        tournament_id, game_index, round_index, question_index,
        reserve_ordinal, kind, payload, evaluation, source_question_id
      )
      VALUES (
        ${tournamentId}, ${slot.gameIndex}, ${slot.roundIndex},
        ${slot.questionIndex}, ${slot.reserveOrdinal}, ${slot.kind},
        ${sql.json(slot.payload as never)}, ${sql.json(slot.evaluation as never)},
        ${slot.sourceQuestionId}
      )
    `;
  }
}

export async function wlSeedTournamentContent(input: {
  tournamentId: string;
  allowPublicBank: boolean;
  deterministic?: boolean;
  /** Games to draw (default all four); a single-game event needs one. */
  gameCount?: number;
  publicOnly?: boolean;
}): Promise<WlSeedResult> {
  const already = await sql<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM wl_questions WHERE tournament_id = ${input.tournamentId}
  `;
  if ((already[0]?.n ?? 0) > 0) return { ok: true, inserted: 0 };
  const plan = await wlPlanTournamentContent(input);
  if (!plan.ok) return { ok: false, inserted: 0, shortages: plan.shortages };
  const inserted = await sql.begin(async (tx) => {
    const x = tx as unknown as typeof sql;
    // Lock order everywhere: tournament row, then the allocation lock.
    await x`SELECT id FROM wl_tournaments WHERE id = ${input.tournamentId} FOR UPDATE`;
    await wlLockContentAllocation(x);
    // A CMS lineup save may have filled the event while this draw was planned.
    const [{ n }] = await x<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM wl_questions WHERE tournament_id = ${input.tournamentId}`;
    if (n > 0) return 0;
    const taken = input.deterministic ? [] : await wlSourcesTakenElsewhere(x, input.tournamentId, plan.slots.map((sl) => sl.sourceQuestionId).filter((id): id is string => id != null));
    if (taken.length) return -1;
    await wlInsertTournamentSlots(x, input.tournamentId, plan.slots);
    return plan.slots.length;
  });
  if (inserted === -1) {
    logger.warn({ tournamentId: input.tournamentId }, 'WL content draw raced another weekend for the same questions — will re-draw on the next tick');
    return { ok: false, inserted: 0 };
  }
  if (!inserted) {
    logger.info({ tournamentId: input.tournamentId }, 'WL content already present when the draw committed — kept');
    return { ok: true, inserted: 0 };
  }
  logger.info({ tournamentId: input.tournamentId, inserted }, 'WL content seeded');
  return { ok: true, inserted };
}

/**
 * Draw a full tournament's worth of slots WITHOUT inserting — the seeder
 * inserts them; a CMS reseed inserts them inside its own transaction after
 * deleting the previous draw, so the event is never left empty.
 * `reseedOf` lets that tournament's own frozen rows stay eligible.
 */
export async function wlPlanTournamentContent(input: {
  tournamentId: string;
  allowPublicBank: boolean;
  deterministic?: boolean;
  reseedOf?: string;
  /** Drawn before anything else, so they fill the earliest main slots (Game 1 onward) before reserves. */
  priorityIds?: readonly string[];
  gameCount?: number;
  publicOnly?: boolean;
}): Promise<WlSeedPlan> {
  const games = Math.min(WL_GAME_COUNT, Math.max(1, input.gameCount ?? WL_GAME_COUNT));

  // Draw everything first; only insert when EVERY kind is satisfiable.
  // Kinds sharing a source bank (mcq + money_drop are both mcq_single) are
  // deduped in-pass: the cross-tournament repeat-avoid can't see rows we
  // haven't inserted yet, and test events are exempt from it entirely.
  const drawn = new Map<WlRoundKind, SourceRow[]>();
  const shortages: WlSeedResult['shortages'] = {};
  const usedSourceIds = new Set<string>();
  for (const kind of WL_ROUND_ORDER) {
    const need = wlSourceNeedPerKind(kind, games);
    const rows = await drawSources(
      kind, need, input.allowPublicBank, input.deterministic ?? false,
      input.tournamentId, usedSourceIds, input.reseedOf, input.priorityIds, input.publicOnly === true
    );
    if (rows.length < need) {
      shortages[kind] = { need, have: rows.length };
    }
    for (const r of rows) usedSourceIds.add(r.id);
    drawn.set(kind, rows);
  }
  if (Object.keys(shortages).length > 0) {
    logger.error({ tournamentId: input.tournamentId, shortages }, 'WL content seeding short on stock');
    return { ok: false, slots: [], shortages };
  }

  const slots: SlotInsert[] = [];
  for (let game = 0; game < games; game += 1) {
    for (let round = 0; round < WL_ROUND_ORDER.length; round += 1) {
      const kind = WL_ROUND_ORDER[round]!;
      const pool = drawn.get(kind)!;
      if (kind === 'higher_lower') {
        const source = pool.shift()!;
        for (let step = 0; step < WL_QUESTIONS_PER_ROUND[kind]; step += 1) {
          const { payload, evaluation } = splitSource(kind, source, step);
          slots.push({
            gameIndex: game, roundIndex: round, questionIndex: step,
            reserveOrdinal: 0, kind, payload, evaluation, sourceQuestionId: source.id,
          });
        }
      } else {
        for (let qi = 0; qi < WL_QUESTIONS_PER_ROUND[kind]; qi += 1) {
          const source = pool.shift()!;
          const { payload, evaluation } = splitSource(kind, source);
          slots.push({
            gameIndex: game, roundIndex: round, questionIndex: qi,
            reserveOrdinal: 0, kind, payload, evaluation, sourceQuestionId: source.id,
          });
        }
      }
    }
  }
  // Reserves per (game, kind) only after EVERY game's main slots: the pools are
  // ordered by preference (editor-requested first), so best content plays first.
  for (let game = 0; game < games; game += 1) {
    for (const kind of WL_ROUND_ORDER) {
      const pool = drawn.get(kind)!;
      for (let r = 1; r <= WL_RESERVES_PER_KIND; r += 1) {
        const source = pool.shift()!;
        const { payload, evaluation } = splitSource(kind, source, 0);
        slots.push({
          gameIndex: game, roundIndex: null, questionIndex: null,
          reserveOrdinal: r, kind, payload, evaluation, sourceQuestionId: source.id,
        });
      }
    }
  }

  return { ok: true, slots };
}
