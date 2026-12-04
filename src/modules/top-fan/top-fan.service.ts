import { sql, type TransactionSql } from '../../db/index.js';
import { BADGE_BY_KEY, badgesProjecting } from '../badges/badges.definitions.js';
import { canonicalGame } from '../badges/badges.games.js';
import { badgesRepo } from '../badges/badges.repo.js';
import {
  COMPETITION_MODES, TOP_FAN_RULE_VERSION, computeStandings, monthWindow, topFanScope,
  type Activation, type CompetitionMode, type FanDayRow, type GroupStanding, type GroupStatus, type MonthWindow,
} from './top-fan.rules.js';

/**
 * The Top Fan monthly writer (rule: top-fan.rules.ts). Run by hand for one finished month (scripts/top-fan-month.ts);
 * nothing calls it on its own.
 * 1. Standings from reward_finishes: members only, verified outcomes, recorded before the month's late-result cut-off.
 *    A game counts from its recorded activation (top_fan_games: date and competition mode, set by hand).
 * 2. Freeze (--apply), once per month: under a per-month advisory lock, from ONE repeatable-read snapshot in one
 *    transaction, the month marker (top_fan_months, with the activation roster that decided it), a top_fan_groups row
 *    per activated game and a top_fan_awards receipt per qualifier. A game activated after its month was frozen is
 *    never frozen for it. Later runs resume from the stored receipts without reading the month again. A ban after the
 *    freeze only stops that member's delivery (no place moves to anyone else).
 * 3. Grant: each receipt still owed in its own transaction, the member's row first (the badge writers' lock order):
 *    the `top_fan` grant (scope topfan:<game>:<month>) through badgesRepo.upsertGrant, which also grants the items that
 *    depend on it (the Iconic stadium) and records the unlock events. Shadow badges: the grant is written silently, as
 *    every badge writer does. The title is worn the following month (valid_from / valid_until on the grant).
 * A rerun writes nothing; an interrupted run resumes with the receipts still owed.
 */

const db = (q: TransactionSql | typeof sql) => q as unknown as typeof sql;

export type TopFanRefusal =
  | 'bad_month' | 'month_not_over' | 'badges_off' | 'tables_missing' | 'bad_game' | 'bad_date' | 'bad_mode' | 'activation_frozen' | 'in_progress';
export class TopFanRefused extends Error {
  constructor(readonly reason: TopFanRefusal, message: string) {
    super(message);
  }
}

export interface TopFanRunOptions {
  month: string;
  apply: boolean;
  /** Only these canonical games in the report and the grants (the freeze always covers the whole month). */
  games?: readonly string[];
  now?: Date;
  /** Tests only: called before each receipt's transaction, and when the month's finishes are read. */
  beforeGrant?: (award: { userId: string; game: string }) => Promise<void>;
  onMonthRead?: () => void;
  /** Tests only: called inside the freeze transaction after its snapshot was read, before it writes. */
  beforeFreezeWrite?: () => Promise<void>;
}

/** Report-only statuses: not_activated (no activation), activated_after_freeze (activated once the month was frozen). */
export type ReportStatus = GroupStatus | 'activated_after_freeze';

export interface GroupReport {
  game: string;
  status: ReportStatus;
  mode: CompetitionMode | null;
  players: number | null;
  places: number | null;
  cutDays: number | null;
  qualifiers: Array<{ userId: string; fanDays: number; finishes: number; goodDays: number; position: number }>;
  /** Frozen by an earlier run (its stored cohort is used). */
  frozenBefore: boolean;
  eligibleFrom: string | null;
  heldDays: number | null;
  nextBest: { fanDays: number; position: number } | null;
}

export interface TopFanReport {
  month: string;
  window: MonthWindow;
  apply: boolean;
  badgesMode: 'projecting' | 'off';
  /** When the month was frozen (null: not yet). */
  frozenAt: Date | null;
  groups: GroupReport[];
  /** Games frozen by this run. */
  frozenNow: number;
  granted: number;
  alreadyGranted: number;
  /** Receipts left owed: the member is no longer an earner (banned, deleted…) since the freeze. */
  skipped: number;
}

let tablesKnown = false;
async function tablesReady(): Promise<boolean> {
  if (tablesKnown) return true;
  const [row] = await sql<Array<{ ok: boolean }>>`
    SELECT to_regclass('public.top_fan_groups') IS NOT NULL AND to_regclass('public.top_fan_awards') IS NOT NULL
       AND to_regclass('public.top_fan_games') IS NOT NULL AND to_regclass('public.top_fan_months') IS NOT NULL AS ok`;
  tablesKnown = Boolean(row?.ok);
  return tablesKnown;
}

/** Every activation with a mode (a row without one is not an activation). */
async function readActivations(q: typeof sql): Promise<Map<string, Activation>> {
  const rows = await q<Array<{ game_key: string; eligible_from: string; mode: CompetitionMode }>>`
    SELECT game_key, eligible_from::text AS eligible_from, mode FROM top_fan_games WHERE mode IS NOT NULL`;
  return new Map(rows.map((r) => [r.game_key, { eligibleFrom: r.eligible_from, mode: r.mode }]));
}

/** The month's verified finishes per member, raw game and Matchday day. */
async function readMonth(q: typeof sql, window: MonthWindow): Promise<FanDayRow[]> {
  const rows = await q<Array<{ user_id: string; game_key: string; day: string; all_n: number; live: number; live_good: number; gtg: number; gtg_good: number; play: number }>>`
    WITH f AS (
      SELECT f.user_id, f.game_key, COALESCE(f.local_day, f.utc_day) AS day, f.good,
             (f.kind = 'daily' OR (f.kind = 'game' AND f.source = 'buscaminas')) AS live,
             (f.kind = 'game' AND f.game_key = 'guess_the_goal') AS gtg,
             COALESCE(rc.repeat_factor, 1) < 1 AS reduced
      FROM reward_finishes f
      JOIN users u ON u.id = f.user_id
      -- A ranked finish is its rating change (source 'rank:<source>', ref = match id); CASE keeps the cast off other refs.
      LEFT JOIN rating_changes rc
        ON f.kind = 'ranked' AND rc.source = substr(f.source, 6) AND rc.seat_user_id = f.user_id
       AND rc.match_id = (CASE WHEN f.kind = 'ranked' THEN f.ref::uuid END)
      WHERE f.outcome IN ('counted', 'replay', 'capped')
        AND COALESCE(f.local_day, f.utc_day) BETWEEN ${window.first}::date AND ${window.last}::date
        AND f.created_at < ${window.cutoff}
        AND NOT (u.is_guest OR u.is_ai OR u.is_seed OR u.is_banned OR u.is_deleted OR u.partner_slug IS NOT NULL
                 OR u.role = 'partner_staff' OR u.deleted_at IS NOT NULL OR u.pending_deletion_at IS NOT NULL)
    )
    SELECT user_id::text AS user_id, game_key, day::text AS day, COUNT(*)::int AS all_n,
           COUNT(*) FILTER (WHERE live)::int AS live, COUNT(*) FILTER (WHERE live AND good)::int AS live_good,
           COUNT(*) FILTER (WHERE gtg)::int AS gtg, COUNT(*) FILTER (WHERE gtg AND good)::int AS gtg_good,
           COUNT(*) FILTER (WHERE NOT live AND NOT gtg AND NOT reduced)::int AS play
    FROM f GROUP BY 1, 2, 3`;
  return rows.map((r) => ({
    userId: r.user_id, game: r.game_key, day: r.day, all: r.all_n, live: r.live, liveGood: r.live_good, gtg: r.gtg, gtgGood: r.gtg_good, play: r.play,
  }));
}

const rosterOf = (activations: Map<string, Activation>, window: MonthWindow) =>
  Object.fromEntries([...activations].filter(([, a]) => a.eligibleFrom <= window.last).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Dry run before the month is frozen: the standings from one read-only snapshot. */
async function previewMonth(window: MonthWindow, onRead?: () => void): Promise<GroupStanding[]> {
  return (await sql.begin('isolation level repeatable read read only', async (tx) => {
    const q = db(tx);
    await q`SET LOCAL statement_timeout = '300s'`;
    onRead?.();
    return computeStandings(await readMonth(q, window), await readActivations(q), window);
  })) as GroupStanding[];
}

type FreezeResult = { kind: 'frozen'; computed: GroupStanding[]; frozen: Set<string> } | { kind: 'already' };

/**
 * The month's freeze: the per-month advisory lock (a second run is refused, not queued behind the snapshot), then one
 * repeatable-read snapshot for the finishes and the activation roster, then the marker, every activated game's cohort
 * and the receipts, all in this transaction. top_fan_games is share-locked first: no activation changes under it.
 */
async function freezeMonth(window: MonthWindow, opts: TopFanRunOptions): Promise<FreezeResult> {
  return (await sql.begin('isolation level repeatable read', async (tx) => {
    const q = db(tx);
    await q`SET LOCAL statement_timeout = '300s'`;
    await q`LOCK TABLE top_fan_games IN SHARE MODE`;
    const [lock] = await q<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('top_fan_month'), hashtext(${window.month})) AS ok`;
    if (!lock?.ok) throw new TopFanRefused('in_progress', `Another Top Fan run is freezing ${window.month}: try again when it has finished`);
    const [marker] = await q`SELECT 1 FROM top_fan_months WHERE month = ${window.month}`;
    if (marker) return { kind: 'already' };
    opts.onMonthRead?.();
    const activations = await readActivations(q);
    const computed = computeStandings(await readMonth(q, window), activations, window);
    await opts.beforeFreezeWrite?.();
    // A marker another run committed after this snapshot began fails here with 40001 (the caller retries once).
    const inserted = await q`
      INSERT INTO top_fan_months (month, roster, rule_version) VALUES (${window.month}, ${q.json(rosterOf(activations, window) as unknown as Parameters<typeof q.json>[0])}, ${TOP_FAN_RULE_VERSION})
      ON CONFLICT (month) DO NOTHING RETURNING 1`;
    if (inserted.length === 0) return { kind: 'already' };
    const frozen = new Set<string>();
    for (const g of computed) {
      if (g.status === 'not_activated') continue;
      await q`
        INSERT INTO top_fan_groups (month, game_key, status, players, places, qualifiers, cut_days, rule_version, detail)
        VALUES (${window.month}, ${g.game}, ${g.status}, ${g.players}, ${g.places}, ${g.qualifiers.length}, ${g.cutDays}, ${TOP_FAN_RULE_VERSION},
                ${q.json({ mode: g.mode, eligibleFrom: g.eligibleFrom, heldDays: g.heldDays, nextBest: g.nextBest && { fanDays: g.nextBest.fanDays, position: g.nextBest.position } })})`;
      frozen.add(g.game);
      if (g.qualifiers.length === 0) continue;
      await q`
        INSERT INTO top_fan_awards (month, game_key, user_id, fan_days, finishes, good_days, position)
        SELECT ${window.month}, ${g.game}, r.user_id, r.fan_days, r.finishes, r.good_days, r.position
        FROM unnest(${g.qualifiers.map((s) => s.userId)}::uuid[], ${g.qualifiers.map((s) => s.fanDays)}::int[], ${g.qualifiers.map((s) => s.finishes)}::int[],
                    ${g.qualifiers.map((s) => s.goodDays)}::int[], ${g.qualifiers.map((s) => s.position)}::int[])
             AS r(user_id, fan_days, finishes, good_days, position)`;
    }
    return { kind: 'frozen', computed, frozen };
  })) as FreezeResult;
}

async function freezeWithRetry(window: MonthWindow, opts: TopFanRunOptions): Promise<FreezeResult> {
  try {
    return await freezeMonth(window, opts);
  } catch (error) {
    if ((error as { code?: string }).code !== '40001') throw error;
    return freezeMonth(window, opts);
  }
}

type GrantOutcome = 'granted' | 'already' | 'not_earner';

/** One owed receipt: the member's row, the receipt, the grant (and what depends on it), validity, the equipped title. */
export async function grantAwardInTx(tx: TransactionSql, award: { month: string; game: string; userId: string }, window: MonthWindow): Promise<GrantOutcome> {
  const q = db(tx);
  const [me] = await q<Array<{ ok: boolean }>>`
    SELECT NOT (is_guest OR is_ai OR is_seed OR is_banned OR is_deleted OR partner_slug IS NOT NULL OR role = 'partner_staff'
                OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS ok
    FROM users WHERE id = ${award.userId} FOR NO KEY UPDATE`;
  if (!me?.ok) return 'not_earner';
  const [receipt] = await q<Array<{ granted_at: Date | null; fan_days: number; finishes: number; good_days: number; position: number }>>`
    SELECT granted_at, fan_days, finishes, good_days, position FROM top_fan_awards
    WHERE month = ${award.month} AND game_key = ${award.game} AND user_id = ${award.userId} FOR UPDATE`;
  if (!receipt || receipt.granted_at) return 'already';
  const scopeKey = topFanScope(award.game, award.month);
  const def = BADGE_BY_KEY.get('top_fan')!;
  await badgesRepo.upsertGrant(tx, {
    userId: award.userId, badgeKey: 'top_fan', scopeKey, grade: 1, ruleVersion: def.ruleVersion, sourceRef: `topfan:${award.month}:${award.game}`,
    evidence: { month: award.month, game: award.game, fanDays: receipt.fan_days, finishes: receipt.finishes, goodDays: receipt.good_days, position: receipt.position, rule: TOP_FAN_RULE_VERSION },
    occurredAt: window.cutoff,
  });
  // A grant this scope already had (a revoked one is left as staff left it) is the one the receipt points at.
  const [grant] = await q<Array<{ id: string; revoked: boolean }>>`
    SELECT id, revoked_at IS NOT NULL AS revoked FROM badge_grants WHERE user_id = ${award.userId} AND badge_key = 'top_fan' AND scope_key = ${scopeKey}`;
  if (grant && !grant.revoked) {
    await q`UPDATE badge_grants SET valid_from = ${window.validFrom}, valid_until = ${window.validUntil} WHERE id = ${grant.id}`;
    // A Top Fan title of the same game from an earlier month, if worn, now points at this month's grant.
    const prefix = `topfan:${award.game}:`;
    await q`
      UPDATE user_profile_loadouts l SET title_ref = ${`grant:${grant.id}`}, updated_at = now()
      WHERE l.user_id = ${award.userId} AND l.title_id = 'top_fan'
        AND l.title_ref IN (
          SELECT 'grant:' || g.id FROM badge_grants g
          WHERE g.user_id = ${award.userId} AND g.badge_key = 'top_fan' AND starts_with(g.scope_key, ${prefix}) AND g.scope_key < ${scopeKey})`;
  }
  await q`
    UPDATE top_fan_awards SET grant_id = ${grant?.id ?? null}, granted_at = now()
    WHERE month = ${award.month} AND game_key = ${award.game} AND user_id = ${award.userId}`;
  return 'granted';
}

export async function runTopFanMonth(opts: TopFanRunOptions): Promise<TopFanReport> {
  const window = monthWindow(opts.month);
  if (!window) throw new TopFanRefused('bad_month', `Not a month: ${opts.month} (expected YYYY-MM)`);
  const now = opts.now ?? new Date();
  if (now < window.cutoff) {
    throw new TopFanRefused('month_not_over', `${opts.month} is not over: its results freeze at ${window.cutoff.toISOString()} (the 2nd at 06:00 UTC)`);
  }
  if (!(await tablesReady())) throw new TopFanRefused('tables_missing', 'top_fan_groups / top_fan_awards / top_fan_games / top_fan_months are missing on this database');
  const projecting = badgesProjecting();
  if (opts.apply && !projecting) throw new TopFanRefused('badges_off', 'SEASON3_BADGES_ENABLED is off: Top Fan writes nothing (shadow or on needed)');

  const wanted = (game: string) => !opts.games || opts.games.includes(game);
  const toReport = (g: GroupStanding, frozenBefore: boolean): GroupReport => ({
    game: g.game, status: g.status, mode: g.mode, players: g.players, places: g.places, cutDays: g.cutDays, frozenBefore, eligibleFrom: g.eligibleFrom,
    heldDays: g.heldDays, qualifiers: g.qualifiers.map((s) => ({ userId: s.userId, fanDays: s.fanDays, finishes: s.finishes, goodDays: s.goodDays, position: s.position })),
    nextBest: g.nextBest && { fanDays: g.nextBest.fanDays, position: g.nextBest.position },
  });

  let [marker] = await sql<Array<{ roster: Record<string, Activation>; frozen_at: Date }>>`SELECT roster, frozen_at FROM top_fan_months WHERE month = ${opts.month}`;
  const groups: GroupReport[] = [];
  let frozenByMe = new Set<string>();
  if (!marker && !opts.apply) {
    groups.push(...(await previewMonth(window, opts.onMonthRead)).filter((g) => wanted(g.game)).map((g) => toReport(g, false)));
  } else if (!marker) {
    const result = await freezeWithRetry(window, opts);
    if (result.kind === 'frozen') {
      frozenByMe = result.frozen;
      groups.push(...result.computed.filter((g) => g.status === 'not_activated' && wanted(g.game)).map((g) => toReport(g, false)));
    }
    [marker] = await sql<Array<{ roster: Record<string, Activation>; frozen_at: Date }>>`SELECT roster, frozen_at FROM top_fan_months WHERE month = ${opts.month}`;
  }

  if (marker) {
    // The frozen month, from its stored cohort (the month's finishes are not read again).
    const stored = await sql<Array<{ game_key: string; status: GroupStatus; players: number; places: number; cut_days: number | null; detail: { mode?: CompetitionMode; heldDays?: number; eligibleFrom?: string; nextBest?: { fanDays: number; position: number } | null } }>>`
      SELECT game_key, status, players, places, cut_days, detail FROM top_fan_groups WHERE month = ${opts.month} ORDER BY game_key`;
    const storedGames = stored.map((r) => r.game_key).filter(wanted);
    const awards = storedGames.length === 0 ? [] : await sql<Array<{ game_key: string; user_id: string; fan_days: number; finishes: number; good_days: number; position: number }>>`
      SELECT game_key, user_id::text AS user_id, fan_days, finishes, good_days, position FROM top_fan_awards
      WHERE month = ${opts.month} AND game_key = ANY(${storedGames}::text[]) ORDER BY game_key, position, user_id`;
    for (const f of stored.filter((r) => wanted(r.game_key))) {
      groups.push({
        game: f.game_key, status: f.status, mode: f.detail?.mode ?? null, players: f.players, places: f.places, cutDays: f.cut_days, frozenBefore: !frozenByMe.has(f.game_key),
        eligibleFrom: f.detail?.eligibleFrom ?? null, heldDays: f.detail?.heldDays ?? null,
        qualifiers: awards.filter((a) => a.game_key === f.game_key).map((a) => ({ userId: a.user_id, fanDays: a.fan_days, finishes: a.finishes, goodDays: a.good_days, position: a.position })),
        nextBest: f.detail?.nextBest ?? null,
      });
    }
    const late = await readActivations(sql);
    for (const [game, a] of late) {
      if (a.eligibleFrom > window.last || marker.roster[game] || !wanted(game)) continue;
      groups.push({ game, status: 'activated_after_freeze', mode: a.mode, players: null, places: null, cutDays: null, qualifiers: [], frozenBefore: false, eligibleFrom: a.eligibleFrom, heldDays: null, nextBest: null });
    }
  }
  groups.sort((a, b) => (a.game < b.game ? -1 : a.game > b.game ? 1 : 0));

  const report: TopFanReport = {
    month: opts.month, window, apply: opts.apply, badgesMode: projecting ? 'projecting' : 'off', frozenAt: marker?.frozen_at ?? null, groups,
    frozenNow: frozenByMe.size, granted: 0, alreadyGranted: 0, skipped: 0,
  };
  if (!marker) return report;
  const games = groups.filter((g) => g.players !== null && g.status !== 'not_activated').map((g) => g.game);
  if (games.length === 0) return report;
  const [done] = await sql<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM top_fan_awards WHERE month = ${opts.month} AND game_key = ANY(${games}::text[]) AND granted_at IS NOT NULL`;
  report.alreadyGranted = done?.n ?? 0;
  if (!opts.apply) return report;

  const owed = await sql<Array<{ game_key: string; user_id: string }>>`
    SELECT game_key, user_id::text AS user_id FROM top_fan_awards
    WHERE month = ${opts.month} AND game_key = ANY(${games}::text[]) AND granted_at IS NULL ORDER BY game_key, user_id`;
  for (const a of owed) {
    const award = { month: opts.month, game: a.game_key, userId: a.user_id };
    await opts.beforeGrant?.({ userId: a.user_id, game: a.game_key });
    const outcome = (await sql.begin((tx) => grantAwardInTx(tx, award, window))) as GrantOutcome;
    if (outcome === 'granted') report.granted += 1;
    else if (outcome === 'already') report.alreadyGranted += 1;
    else report.skipped += 1;
  }
  return report;
}

export interface ActivationResult {
  game: string;
  previous: Activation | null;
  activation: Activation;
  outcome: 'unchanged' | 'would_record' | 'recorded';
}

/**
 * Records (by hand) the day a game's Top Fan counting starts and its competition mode: a month counts when the date is
 * on or before its 1st. Neither changes once any month was frozen with the game in it (its cohort or its roster).
 * Dry run by default.
 */
export async function recordActivation(game: string, eligibleFrom: string, mode: string, apply: boolean, note?: string): Promise<ActivationResult> {
  if (!/^[a-z0-9_]{1,64}$/.test(game) || canonicalGame(game) !== game) {
    throw new TopFanRefused('bad_game', `${game} is not a canonical game key (badges.games.ts)`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eligibleFrom) || Number.isNaN(Date.parse(`${eligibleFrom}T00:00:00Z`)) || new Date(`${eligibleFrom}T00:00:00Z`).toISOString().slice(0, 10) !== eligibleFrom) {
    throw new TopFanRefused('bad_date', `Not a date: ${eligibleFrom} (expected YYYY-MM-DD)`);
  }
  if (!(COMPETITION_MODES as readonly string[]).includes(mode)) {
    throw new TopFanRefused('bad_mode', `Not a competition mode: ${mode} (${COMPETITION_MODES.join(' / ')})`);
  }
  if (!(await tablesReady())) throw new TopFanRefused('tables_missing', 'top_fan_games is missing on this database');
  const activation: Activation = { eligibleFrom, mode: mode as CompetitionMode };
  const run = async (q: typeof sql): Promise<ActivationResult> => {
    // Self-conflicting and conflicting with the freeze's SHARE lock: an activation never changes under a freeze.
    if (apply) await q`LOCK TABLE top_fan_games IN SHARE ROW EXCLUSIVE MODE`;
    const [current] = await q<Array<{ eligible_from: string; mode: CompetitionMode | null }>>`
      SELECT eligible_from::text AS eligible_from, mode FROM top_fan_games WHERE game_key = ${game}`;
    const previous = current?.mode ? { eligibleFrom: current.eligible_from, mode: current.mode } : null;
    if (previous && previous.eligibleFrom === eligibleFrom && previous.mode === mode) return { game, previous, activation, outcome: 'unchanged' };
    const [frozen] = await q<Array<{ month: string }>>`
      SELECT month FROM top_fan_groups WHERE game_key = ${game}
      UNION SELECT month FROM top_fan_months WHERE roster ? ${game}
      ORDER BY 1 LIMIT 1`;
    if (frozen) {
      throw new TopFanRefused('activation_frozen', `${game} is in a frozen month (${frozen.month}): its activation stays ${previous ? `${previous.eligibleFrom} ${previous.mode}` : 'unrecorded'}`);
    }
    if (!apply) return { game, previous, activation, outcome: 'would_record' };
    await q`
      INSERT INTO top_fan_games (game_key, eligible_from, mode, note) VALUES (${game}, ${eligibleFrom}, ${mode}, ${note ?? null})
      ON CONFLICT (game_key) DO UPDATE SET eligible_from = EXCLUDED.eligible_from, mode = EXCLUDED.mode, note = EXCLUDED.note, recorded_at = now()`;
    return { game, previous, activation, outcome: 'recorded' };
  };
  return apply ? ((await sql.begin((tx) => run(db(tx)))) as ActivationResult) : run(sql);
}
