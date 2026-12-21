/**
 * Season close (docs/season3/BACKEND-COMPLETION-PLAN.md W5 + §7): run by hand (scripts/season-close.ts), dry run by
 * default. Nothing on the server calls it.
 *
 * Reads: seasons, rated_admissions / rated_outcomes / room_matches (what is still to settle), game_ratings + users (the
 * snapshot), store_products (the season frames), user_inventory, users' wallet, its own tables.
 * Writes (--apply only): seasons (an OPEN season named with --end-now is closed: status, ends_at — this stops new rated
 * admissions, nothing else), whatever the rank layer's own reconciler writes while draining (it is the server's safety
 * net, run once more), season_close_runs + season_close_placements (the frozen snapshot), and per recipient in ONE
 * transaction under the member's row lock (users first, as rewards and the Road): badge_grants (season_tier, via the
 * badge writer, which grants the frame and announces it), item_grant_receipts + user_inventory (the frame, via the earn
 * grant), users.coins (coin debt repaid first by its trigger), store_transaction_logs, season_close_receipts. It never
 * writes game_ratings or any rank.
 */
import { logger } from '../../core/logger.js';
import { getRequestId } from '../../core/request-context.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { badgesRepo } from '../badges/badges.repo.js';
import { SEASON_TIER_BADGE, grantEarnedItemInTx } from '../items/items.grants.js';
import { PLACEMENT_GAMES, TIER_NAMES } from '../rank/rank.formula.js';
import { RANKED_GAMES } from '../rank/rank.games.js';
import { claimGuestRankTx } from '../rank/rank.claim.js';
import { storeRepo } from '../store/store.repo.js';
import { CLOSE_POLICY_VERSION, bestPlacement, closeFlags, coinBandOf, frameSlugOf, gradeOfPeak, tierScope, type CoinBand, type Placement } from './season-close.rules.js';

type Q = TransactionSql | typeof sql;
const db = (q: Q) => q as unknown as typeof sql;

export class SeasonCloseRefused extends Error {
  constructor(readonly code: 'flags_off' | 'not_migrated' | 'no_season' | 'season_open' | 'not_drained' | 'unclaimed' | 'catalogue' | 'bad_option', message: string) {
    super(message);
  }
}

/** A human member account today (the users row aliased `u`): what a close pays. */
const ELIGIBLE_SQL = `NOT (COALESCE(u.is_ai, false) OR COALESCE(u.is_guest, false) OR COALESCE(u.is_seed, false) OR COALESCE(u.is_banned, false)
  OR COALESCE(u.is_deleted, false) OR u.deleted_at IS NOT NULL OR u.pending_deletion_at IS NOT NULL OR u.partner_slug IS NOT NULL)`;
const eligible = () => sql.unsafe(ELIGIBLE_SQL);

interface SeasonRow { id: number; number: number; status: 'open' | 'closed'; ends_at: Date | null }
interface PlacementRow { user_id: string; game_key: string; peak_rp: number; final_rp: number; grade: number; games: number; wins: number }
const asPlacement = (r: PlacementRow): Placement & PlacementRow => ({ ...r, gameKey: r.game_key, peakRp: Number(r.peak_rp), finalRp: Number(r.final_rp), grade: Number(r.grade) });

export interface Pending {
  noOutcome: number;
  unsettled: number;
  /** Ranked Tic Tac Toe series pinned to the season, still running or not settled yet (no admission before settling). */
  gridSeries: number;
  oldest: Array<{ source: string; matchId: string; admittedAt: string }>;
}
const pendingTotal = (p: Pending): number => p.noOutcome + p.unsettled + p.gridSeries;

export interface CloseOptions {
  seasonNumber: number;
  apply: boolean;
  /** Close the named season now if it is still open (stops new rated admissions first). */
  endNow?: boolean;
  /** How long to wait for admitted matches to finish and settle before refusing (apply only). */
  waitMs?: number;
  pollMs?: number;
  /** At most this many recipients this run (resume with another run). */
  limit?: number;
  /** One pass of the rank layer's reconciler (tests inject one). */
  settle?: () => Promise<unknown>;
  /** Tests only: runs between the drain's two empty reads. */
  afterEmptyRead?: () => Promise<unknown>;
  /** Repairs one guest rank claim (tests inject one); default: the sign-up's own claim, retried. */
  claim?: (guestUserId: string, memberUserId: string) => Promise<unknown>;
  /** Tests only: the recipient after this many fails inside its transaction (after its first write). */
  failAfter?: number;
  log?: (line: string) => void;
}

export interface CloseReport {
  mode: 'dry_run' | 'apply';
  season: { id: number; number: number; status: string; closedNow: boolean };
  /** The numbers are live (no snapshot yet): a season still open can move until it is closed. */
  preview: boolean;
  pending: Pending;
  placements: number;
  accounts: number;
  /** Per tier: placements whose peak is that tier, and accounts whose BEST peak is that tier. */
  byTier: Record<string, { placements: number; best: number }>;
  /** What this run wrote (apply) or would write (dry run). */
  rewards: {
    recipients: number;
    stamps: number;
    tierGrants: number;
    frames: { newlyOwned: number; alreadyOwned: number };
    coins: { total: number; toDebt: number; byBand: Partial<Record<CoinBand, { accounts: number; coins: number }>> };
    skippedIneligible: number;
  };
  remaining: number;
  completed: boolean;
}

/** Everything a close needs before it may read or write; throws SeasonCloseRefused. */
export async function preflight(seasonNumber: number, endNow: boolean): Promise<SeasonRow> {
  const off = closeFlags().filter((f) => !f.on).map((f) => f.flag);
  if (off.length > 0) throw new SeasonCloseRefused('flags_off', `Refused: these switches must be on: ${off.join(', ')}`);
  const [schema] = await sql<Array<{ ok: boolean; goat: boolean }>>`
    SELECT to_regclass('public.season_close_receipts') IS NOT NULL AND to_regclass('public.game_ratings') IS NOT NULL
       AND to_regclass('public.rated_outcomes') IS NOT NULL AND to_regclass('public.badge_grants') IS NOT NULL
       AND to_regclass('public.item_grant_receipts') IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'rank_claims' AND column_name = 'link_clock_at')
       AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name = 'rank_evaluated_at') AS ok,
           COALESCE((SELECT pg_get_constraintdef(oid) LIKE '%<= 11)%' FROM pg_constraint WHERE conname = 'chk_badge_grants_grade'), false) AS goat`;
  if (!schema?.ok || !schema.goat) throw new SeasonCloseRefused('not_migrated', 'Refused: the season-close migrations (20261205170000…170060) are not applied here');
  const frames = await sql<Array<{ slug: string }>>`
    SELECT slug FROM store_products WHERE slug LIKE 'avatar\\_frame\\_season\\_%' AND metadata->'earn'->>'source' = 'season_tier'`;
  const missing = TIER_NAMES.map((_, i) => frameSlugOf(i + 1)!).filter((slug) => !frames.some((f) => f.slug === slug));
  if (missing.length > 0) throw new SeasonCloseRefused('catalogue', `Refused: season frames missing or not earnable (season_tier): ${missing.join(', ')}`);
  const [season] = await sql<SeasonRow[]>`SELECT id, number, status, ends_at FROM seasons WHERE number = ${seasonNumber}`;
  if (!season) throw new SeasonCloseRefused('no_season', `Refused: there is no season #${seasonNumber}`);
  if (season.status === 'open' && !endNow) {
    throw new SeasonCloseRefused('season_open', `Refused: season #${seasonNumber} is still open. Closing it ends rated admission for it; say so with --end-now`);
  }
  return season;
}

/** Admitted rated matches of the season whose result is not in a rank yet (a no-contest moves no rank). */
export async function pendingFor(seasonId: number): Promise<Pending> {
  // Grid admits a series when it settles: a pinned series without its admission is still to come while it is running
  // or one of its games is not settled, or settled with its contest still to be written (`rankContest`). A series that
  // settled as no contest has no admission and is done. One statement, one snapshot: a series admitted while this runs is either a running series or an unsettled result here.
  const [pin] = await sql<Array<{ ok: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'football_grid_series' AND column_name = 'rank_season_id') AS ok`;
  const admitted = sql`
    SELECT CASE WHEN o.match_id IS NULL THEN 'no_outcome' ELSE 'unsettled' END AS kind, a.source, a.match_id, a.created_at
    FROM rated_admissions a LEFT JOIN rated_outcomes o ON o.source = a.source AND o.match_id = a.match_id
    WHERE a.season_id = ${seasonId}
      AND (o.match_id IS NULL OR (o.settled_at IS NULL AND o.outcome->>'kind' = 'result'))`;
  const rows = await sql<Array<{ kind: 'no_outcome' | 'unsettled' | 'grid_series'; source: string; match_id: string; created_at: Date }>>`
    ${admitted}
    ${pin?.ok ? sql`
      UNION ALL
      SELECT 'grid_series', 'grid-series', s.id, s.created_at FROM football_grid_series s
      WHERE s.rank_season_id = ${seasonId}
        AND NOT EXISTS (SELECT 1 FROM rated_admissions a WHERE a.source = 'grid' AND a.match_id = s.id)
        AND (s.status = 'active' OR EXISTS (
          SELECT 1 FROM football_grid_matches m JOIN football_grid_settlement_outbox x ON x.match_id = m.match_id
          WHERE m.series_id = s.id AND (x.status <> 'completed' OR x.payload ? 'rankContest')))` : sql``}
    ORDER BY created_at`;
  return {
    noOutcome: rows.filter((r) => r.kind === 'no_outcome').length,
    unsettled: rows.filter((r) => r.kind === 'unsettled').length,
    gridSeries: rows.filter((r) => r.kind === 'grid_series').length,
    oldest: rows.slice(0, 5).map((r) => ({ source: r.source, matchId: r.match_id, admittedAt: new Date(r.created_at).toISOString() })),
  };
}

/**
 * Sign-ups linked by the season's end whose guest rank in it was never taken over (the claim at sign-up failed and the
 * reconciler has not repaired it yet): the same test as rankRepo.unclaimedSignups, without its 30-day window.
 */
async function unclaimedThrough(q: Q, season: SeasonRow): Promise<Array<{ guest_user_id: string; member_user_id: string; linked_at: Date }>> {
  return db(q)<Array<{ guest_user_id: string; member_user_id: string; linked_at: Date }>>`
    SELECT j.guest_user_id, j.linked_user_id AS member_user_id, j.linked_at FROM guest_journeys j
    JOIN users m ON m.id = j.linked_user_id
    WHERE (j.link_type = 'signup' OR (m.created_at > j.linked_at - interval '24 hours'
            AND NOT EXISTS (SELECT 1 FROM rating_changes c WHERE c.rated_user_id = m.id AND c.event_at < j.linked_at)))
      AND NOT m.is_deleted AND m.deleted_at IS NULL
      AND j.guest_user_id IS NOT NULL AND j.linked_at <= (SELECT e.ends_at FROM seasons e WHERE e.id = ${season.id})
      AND NOT EXISTS (SELECT 1 FROM rank_claims c WHERE c.guest_user_id = j.guest_user_id OR c.member_user_id = j.linked_user_id)
      AND EXISTS (SELECT 1 FROM game_ratings g WHERE g.subject_id = j.guest_user_id AND g.season_id = ${season.id})
    ORDER BY j.linked_at`;
}

/** Repairs every claim due through the season's end; what is still unrepaired after that blocks the freeze. */
async function reconcileClaims(season: SeasonRow, opts: CloseOptions): Promise<void> {
  const due = await unclaimedThrough(sql, season);
  for (const c of due) {
    await (opts.claim ? opts.claim(c.guest_user_id, c.member_user_id) : sql.begin((tx) => claimGuestRankTx(tx, c.guest_user_id, c.member_user_id, 'signup')));
  }
  if (due.length > 0) opts.log?.(`guest rank claims to repair: ${due.length}`);
}

async function refuseUnclaimed(q: Q, season: SeasonRow): Promise<void> {
  const left = await unclaimedThrough(q, season);
  if (left.length > 0) {
    throw new SeasonCloseRefused('unclaimed', `Refused: ${left.length} sign-ups made before the season ended still hold an unclaimed guest rank in it (guest → account, linked at): ${left.slice(0, 10).map((c) => `${c.guest_user_id} → ${c.member_user_id} @ ${new Date(c.linked_at).toISOString()}`).join('; ')}. Nothing was snapshotted`);
  }
}

/**
 * One reconciler pass, and what it settles is counted for Matchday / the Road at once, as the server's rewards listener
 * would (this process has none; the rewards catch-up only looks back 14 days).
 */
const defaultSettle = async (): Promise<void> => {
  const { rankSettleService } = await import('../rank/rank.settle.js');
  const { countRankedMatch } = await import('../rewards/rewards.ranked.js');
  const { rewardsReady } = await import('../rewards/rewards.service.js');
  // (The switch reads as on only once the tables were seen: at boot on the server, here.)
  await rewardsReady();
  const settled: Array<{ source: string; matchId: string }> = [];
  const stop = rankSettleService.onSettled((s) => { if (!s.noContest) settled.push(s); });
  try {
    await rankSettleService.reconcile(100);
  } finally {
    stop();
  }
  for (const s of settled) {
    await countRankedMatch(s.source, s.matchId).catch((error) => logger.warn({ err: error, matchId: s.matchId }, 'Season close: ranked finish not counted for rewards (the catch-up retries it)'));
  }
};

async function drain(seasonId: number, opts: CloseOptions): Promise<Pending> {
  const deadline = Date.now() + (opts.waitMs ?? 300_000);
  for (;;) {
    // Always one reconciler pass: it also repairs failed guest claims (checked through the season's end after this).
    await (opts.settle ?? defaultSettle)();
    let pending = await pendingFor(seasonId);
    // Empty twice in a row after the last pass before anything is frozen.
    if (pendingTotal(pending) === 0) {
      await opts.afterEmptyRead?.();
      pending = await pendingFor(seasonId);
      if (pendingTotal(pending) === 0) return pending;
    }
    if (Date.now() >= deadline) return pending;
    opts.log?.(`waiting: ${pending.noOutcome} admitted matches without a result, ${pending.unsettled} results to settle, ${pending.gridSeries} Tic Tac Toe series to finish`);
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 5_000));
  }
}

/** The live placed human peaks of a season (bots, guests, seeds, partner, banned and deleted accounts excluded). */
/**
 * Placed human peaks of the season. A rank that reached an account through a guest link made after the season ended
 * is not paid (it was the guest's when the season ended); claims only go to brand-new accounts, so every rank row of
 * such an account in that season came with the guest.
 */
async function livePlacements(q: Q, season: Pick<SeasonRow, 'id' | 'ends_at'>): Promise<PlacementRow[]> {
  const rows = await db(q)<Array<Omit<PlacementRow, 'grade'>>>`
    SELECT g.subject_id AS user_id, g.game_key, g.peak_rp, g.rp AS final_rp, g.games, g.wins
    FROM game_ratings g JOIN users u ON u.id = g.subject_id
    WHERE g.season_id = ${season.id} AND g.subject_kind = 'user' AND g.placement_played >= ${PLACEMENT_GAMES}
      AND g.game_key = ANY(${Object.keys(RANKED_GAMES)}::text[]) AND ${eligible()}
      AND NOT EXISTS (
        SELECT 1 FROM rank_claims c
        WHERE c.member_user_id = g.subject_id AND c.guest_user_id <> c.member_user_id
          -- When the link was made: the wall clock stamped by a claim made inside its link (linked_at is that
          -- transaction's start, which can be before the end for a sign-up that waited on a lock past it); else the
          -- link's own linked_at (a claim repaired later by the reconciler keeps the link's time, not the repair's);
          -- else the claim's.
          AND COALESCE(c.link_clock_at,
                (SELECT min(j.linked_at) FROM guest_journeys j WHERE j.guest_user_id = c.guest_user_id AND j.linked_user_id = c.member_user_id),
                c.claimed_at)
              > (SELECT e.ends_at FROM seasons e WHERE e.id = ${season.id}))
    ORDER BY g.subject_id, g.game_key`;
  return rows.map((r) => ({ ...r, grade: gradeOfPeak(r.game_key, Number(r.peak_rp)) }));
}

/** Freezes the recipients once; a later run reads the frozen rows, never the live ranks. */
async function snapshot(season: SeasonRow): Promise<void> {
  await sql.begin('isolation level repeatable read', async (tx) => {
    const q = db(tx);
    // Guest claims write rank_claims (after their rank-subject and user-row locks): a claim in flight commits before
    // this snapshot is taken (the lock comes first, the snapshot at the first read), a later one waits for the freeze.
    await q`SET LOCAL lock_timeout = '15s'`;
    await q`LOCK TABLE rank_claims IN SHARE MODE`;
    await refuseUnclaimed(tx, season);
    const rows = await livePlacements(tx, season);
    const accounts = new Set(rows.map((r) => r.user_id)).size;
    const run = await q`
      INSERT INTO season_close_runs (season_id, season_number, policy_version, placements, accounts)
      VALUES (${season.id}, ${season.number}, ${CLOSE_POLICY_VERSION}, ${rows.length}, ${accounts})
      ON CONFLICT (season_id) DO NOTHING RETURNING 1`;
    if (run.length === 0 || rows.length === 0) return;
    await q`
      INSERT INTO season_close_placements (season_id, user_id, game_key, peak_rp, final_rp, grade, games, wins)
      SELECT ${season.id}, * FROM unnest(${rows.map((r) => r.user_id)}::uuid[], ${rows.map((r) => r.game_key)}::text[],
        ${rows.map((r) => Number(r.peak_rp))}::int[], ${rows.map((r) => Number(r.final_rp))}::int[], ${rows.map((r) => r.grade)}::int[],
        ${rows.map((r) => Number(r.games))}::int[], ${rows.map((r) => Number(r.wins))}::int[])`;
  });
}

async function frozenPlacements(seasonId: number, users?: string[]): Promise<PlacementRow[]> {
  return sql<PlacementRow[]>`
    SELECT user_id, game_key, peak_rp, final_rp, grade, games, wins FROM season_close_placements
    WHERE season_id = ${seasonId} ${users ? sql`AND user_id = ANY(${users}::uuid[])` : sql``} ORDER BY user_id, game_key`;
}

/** Accounts of the frozen snapshot still missing a receipt (stamp + coins + a tier grant and a frame per game), eligible now. */
async function owedAccounts(seasonId: number, after: string, limit: number): Promise<string[]> {
  const rows = await sql<Array<{ user_id: string }>>`
    SELECT a.user_id FROM (
      SELECT user_id, count(*)::int AS games FROM season_close_placements WHERE season_id = ${seasonId} AND user_id > ${after} GROUP BY user_id
    ) a JOIN users u ON u.id = a.user_id
    WHERE ${eligible()}
      AND (SELECT count(*) FROM season_close_receipts r WHERE r.season_id = ${seasonId} AND r.user_id = a.user_id) < 2 + 2 * a.games
    ORDER BY a.user_id LIMIT ${limit}`;
  return rows.map((r) => r.user_id);
}

async function ineligibleAccounts(seasonId: number): Promise<number> {
  const [row] = await sql<Array<{ n: number }>>`
    SELECT count(DISTINCT p.user_id)::int AS n FROM season_close_placements p JOIN users u ON u.id = p.user_id
    WHERE p.season_id = ${seasonId} AND NOT ${eligible()}`;
  return row?.n ?? 0;
}

interface Written { stamps: number; tierGrants: number; framesNew: number; framesOwned: number; coins: number; toDebtMinor: number; band: CoinBand | null; skipped: boolean }

const MINOR = 100;

/**
 * One recipient, in the caller's transaction: the member's row first (FOR NO KEY UPDATE, the rewards and Road order),
 * then only the rewards whose receipt is missing. `faultAfterFirstWrite`: tests only.
 */
export async function grantRecipientInTx(tx: TransactionSql, season: { id: number; number: number; ends_at: Date | null }, userId: string, rows: PlacementRow[], frames: Map<string, string>, faultAfterFirstWrite = false): Promise<Written> {
  const q = db(tx);
  const out: Written = { stamps: 0, tierGrants: 0, framesNew: 0, framesOwned: 0, coins: 0, toDebtMinor: 0, band: null, skipped: false };
  const [user] = await q<Array<{ ok: boolean; coins: number; coin_fraction_minor: number; coin_debt_minor: string | number }>>`
    SELECT ${eligible()} AS ok, coins, coin_fraction_minor, coin_debt_minor FROM users u WHERE id = ${userId} FOR NO KEY UPDATE`;
  if (!user?.ok || rows.length === 0) return { ...out, skipped: true };
  const receipts = new Map((await q<Array<{ reward_key: string; ref: string | null }>>`
    SELECT reward_key, ref FROM season_close_receipts WHERE season_id = ${season.id} AND user_id = ${userId}`).map((r) => [r.reward_key, r.ref]));
  const held = new Set((await q<Array<{ product_id: string }>>`
    SELECT product_id FROM user_inventory WHERE user_id = ${userId} AND product_id = ANY(${[...frames.values()]}::uuid[])`).map((r) => r.product_id));
  const receipt = (key: string, kind: 'stamp' | 'tier' | 'item' | 'coins', ref: string | null, detail: Record<string, unknown>, money?: { coins: number; walletMinor: number; debtMinor: number }) => q`
    INSERT INTO season_close_receipts (season_id, user_id, reward_key, kind, ref, coins, wallet_delta_minor, debt_repaid_minor, detail)
    VALUES (${season.id}, ${userId}, ${key}, ${kind}, ${ref}, ${money?.coins ?? 0}, ${money?.walletMinor ?? 0}, ${money?.debtMinor ?? 0}, ${q.json(detail as Json)})`;
  const placements = rows.map(asPlacement);

  for (const p of placements) {
    const scopeKey = tierScope(season.number, p.gameKey);
    let grantId = receipts.get(`tier:${p.gameKey}`) ?? null;
    if (!receipts.has(`tier:${p.gameKey}`)) {
      await badgesRepo.upsertGrant(q, {
        userId, badgeKey: SEASON_TIER_BADGE, scopeKey, grade: p.grade, ruleVersion: CLOSE_POLICY_VERSION, sourceRef: `season_close:S${season.number}`,
        evidence: { peakRp: p.peakRp, finalRp: p.finalRp, games: Number(p.games), wins: Number(p.wins) }, occurredAt: season.ends_at ?? new Date(),
      });
      const [grant] = await q<Array<{ id: string; grade: number; revoked: boolean }>>`
        SELECT id, grade, revoked_at IS NOT NULL AS revoked FROM badge_grants WHERE user_id = ${userId} AND badge_key = ${SEASON_TIER_BADGE} AND scope_key = ${scopeKey}`;
      if (!grant) throw new Error(`season_tier grant not written for ${userId} ${scopeKey}`);
      await receipt(`tier:${p.gameKey}`, 'tier', grant.revoked ? null : grant.id, { scope: scopeKey, grade: p.grade, tier: TIER_NAMES[p.grade - 1], peakRp: p.peakRp, finalRp: p.finalRp, ...(grant.revoked ? { withheld: 'revoked' } : {}) });
      grantId = grant.revoked ? null : grant.id;
      out.tierGrants += grant.revoked ? 0 : 1;
      if (faultAfterFirstWrite) throw new Error('season close interrupted (test)');
    }
    if (!receipts.has(`item:${p.gameKey}`)) {
      const slug = frameSlugOf(p.grade)!;
      const productId = frames.get(slug);
      if (!productId) throw new Error(`season frame ${slug} missing`);
      // A withheld (revoked) stamp earns no frame; its receipt says so, so a rerun does not try again.
      if (grantId) await grantEarnedItemInTx(tx, userId, productId, `grant:${grantId}`);
      const alreadyOwned = held.has(productId);
      await receipt(`item:${p.gameKey}`, 'item', grantId ? productId : null, { slug, alreadyOwned, ...(grantId ? {} : { withheld: 'revoked' }) });
      if (grantId) {
        if (alreadyOwned) out.framesOwned += 1;
        else out.framesNew += 1;
        held.add(productId);
      }
    }
  }

  const best = bestPlacement(placements)!;
  if (!receipts.has('stamp')) {
    await receipt('stamp', 'stamp', null, {
      season: season.number, game: best.gameKey, grade: best.grade, tier: TIER_NAMES[best.grade - 1], peakRp: best.peakRp, finalRp: best.finalRp,
      placedGames: placements.map((p) => ({ game: p.gameKey, grade: p.grade })), policyVersion: CLOSE_POLICY_VERSION,
    });
    out.stamps += 1;
  }
  if (!receipts.has('coins')) {
    const { band, coins } = coinBandOf(best.grade);
    const beforeMinor = user.coins * MINOR + Number(user.coin_fraction_minor ?? 0);
    const after = await storeRepo.addCoinsInTx(tx, userId, coins);
    if (!after) throw new Error(`season close coins not credited to ${userId}`);
    // The debt trigger takes its share first: the log and the receipt show what really reached the wallet.
    const walletMinor = after.coins * MINOR + Number(after.coin_fraction_minor ?? 0) - beforeMinor;
    const debtMinor = Math.max(0, Number(user.coin_debt_minor ?? 0) - Number(after.coin_debt_minor ?? 0));
    await storeRepo.insertTransactionLogInTx(tx, {
      eventType: 'fulfillment_succeeded',
      outcome: 'success',
      userId,
      coinsDeltaMinor: walletMinor,
      reason: 'season_close_reward',
      requestId: getRequestId(),
      idempotencyKey: `season_close:${season.id}:${userId}`,
      metadata: { seasonId: season.id, season: season.number, band, awarded: coins, coinsToDebt: debtMinor / MINOR, game: best.gameKey, grade: best.grade, policyVersion: CLOSE_POLICY_VERSION } as unknown as Json,
    });
    await receipt('coins', 'coins', null, { band, game: best.gameKey, grade: best.grade }, { coins, walletMinor, debtMinor });
    out.coins = coins;
    out.toDebtMinor = debtMinor;
    out.band = band;
  }
  return out;
}

function emptyReport(mode: CloseReport['mode'], season: SeasonRow, closedNow: boolean, pending: Pending): CloseReport {
  return {
    mode, season: { id: season.id, number: season.number, status: season.status, closedNow }, preview: false, pending,
    placements: 0, accounts: 0, byTier: Object.fromEntries(TIER_NAMES.map((t) => [t, { placements: 0, best: 0 }])),
    rewards: { recipients: 0, stamps: 0, tierGrants: 0, frames: { newlyOwned: 0, alreadyOwned: 0 }, coins: { total: 0, toDebt: 0, byBand: {} }, skippedIneligible: 0 },
    remaining: 0, completed: false,
  };
}

function tally(report: CloseReport, rows: PlacementRow[]): Map<string, PlacementRow[]> {
  const byUser = new Map<string, PlacementRow[]>();
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);
  report.placements = rows.length;
  report.accounts = byUser.size;
  for (const r of rows) report.byTier[TIER_NAMES[r.grade - 1]!]!.placements += 1;
  for (const list of byUser.values()) report.byTier[TIER_NAMES[bestPlacement(list.map(asPlacement))!.grade - 1]!]!.best += 1;
  return byUser;
}

const addBand = (report: CloseReport, band: CoinBand, coins: number) => {
  const entry = report.rewards.coins.byBand[band] ?? { accounts: 0, coins: 0 };
  report.rewards.coins.byBand[band] = { accounts: entry.accounts + 1, coins: entry.coins + coins };
  report.rewards.coins.total += coins;
};

/** Dry run: what an apply would write now, from one read-only snapshot. Writes nothing. */
async function plan(season: SeasonRow, pending: Pending): Promise<CloseReport> {
  const report = emptyReport('dry_run', season, false, pending);
  await sql.begin('read only', async (tx) => {
    const q = db(tx);
    const [run] = await q<Array<{ completed_at: Date | null }>>`SELECT completed_at FROM season_close_runs WHERE season_id = ${season.id}`;
    report.preview = !run;
    const rows = run
      ? await q<PlacementRow[]>`SELECT user_id, game_key, peak_rp, final_rp, grade, games, wins FROM season_close_placements WHERE season_id = ${season.id} ORDER BY user_id, game_key`
      : await livePlacements(tx, season);
    const byUser = tally(report, rows);
    const users = [...byUser.keys()];
    const eligibleNow = new Set((await q<Array<{ id: string }>>`SELECT u.id FROM users u WHERE u.id = ANY(${users}::uuid[]) AND ${eligible()}`).map((r) => r.id));
    const receipts = new Set((await q<Array<{ k: string }>>`
      SELECT user_id || '|' || reward_key AS k FROM season_close_receipts WHERE season_id = ${season.id}`).map((r) => r.k));
    const frames = new Map((await q<Array<{ slug: string; id: string }>>`SELECT slug, id FROM store_products WHERE slug LIKE 'avatar\\_frame\\_season\\_%'`).map((r) => [r.slug, r.id]));
    const held = new Set((await q<Array<{ k: string }>>`
      SELECT user_id || '|' || product_id AS k FROM user_inventory WHERE user_id = ANY(${users}::uuid[]) AND product_id = ANY(${[...frames.values()]}::uuid[])`).map((r) => r.k));
    const wallets = new Map((await q<Array<{ id: string; debt: string | number }>>`SELECT id, coin_debt_minor AS debt FROM users WHERE id = ANY(${users}::uuid[])`).map((r) => [r.id, Number(r.debt ?? 0)]));
    for (const [userId, list] of byUser) {
      if (!eligibleNow.has(userId)) {
        report.rewards.skippedIneligible += 1;
        continue;
      }
      const has = (key: string) => receipts.has(`${userId}|${key}`);
      let touched = false;
      for (const p of list) {
        if (!has(`tier:${p.game_key}`)) { report.rewards.tierGrants += 1; touched = true; }
        if (!has(`item:${p.game_key}`)) {
          const frame = frames.get(frameSlugOf(p.grade)!);
          if (frame && held.has(`${userId}|${frame}`)) report.rewards.frames.alreadyOwned += 1;
          else report.rewards.frames.newlyOwned += 1;
          if (frame) held.add(`${userId}|${frame}`);
          touched = true;
        }
      }
      if (!has('stamp')) { report.rewards.stamps += 1; touched = true; }
      if (!has('coins')) {
        const { band, coins } = coinBandOf(bestPlacement(list.map(asPlacement))!.grade);
        addBand(report, band, coins);
        report.rewards.coins.toDebt += Math.min(coins, (wallets.get(userId) ?? 0) / MINOR);
        touched = true;
      }
      if (touched) report.rewards.recipients += 1;
    }
    report.remaining = report.rewards.recipients;
    report.completed = Boolean(run?.completed_at);
  });
  return report;
}

/** The close. Dry run unless `apply`; throws SeasonCloseRefused when it may not run. */
function validate(opts: CloseOptions): void {
  const bad: string[] = [];
  if (!Number.isInteger(opts.seasonNumber) || opts.seasonNumber < 1) bad.push(`season ${opts.seasonNumber}`);
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1)) bad.push(`limit ${opts.limit}`);
  if (opts.waitMs !== undefined && !(Number.isFinite(opts.waitMs) && opts.waitMs >= 0)) bad.push(`wait ${opts.waitMs}`);
  if (opts.pollMs !== undefined && !(Number.isFinite(opts.pollMs) && opts.pollMs > 0)) bad.push(`poll ${opts.pollMs}`);
  if (bad.length > 0) throw new SeasonCloseRefused('bad_option', `Refused: invalid options (${bad.join(', ')}); nothing was written`);
}

export async function runSeasonClose(opts: CloseOptions): Promise<CloseReport> {
  validate(opts);
  let season = await preflight(opts.seasonNumber, opts.endNow === true);
  const [existing] = await sql<Array<{ season_id: number }>>`SELECT season_id FROM season_close_runs WHERE season_id = ${season.id}`;
  if (!opts.apply) return plan(season, await pendingFor(season.id));

  let closedNow = false;
  if (season.status === 'open') {
    // Formation takes the open season row FOR SHARE: once this commits, no new match is admitted to it.
    const closed = await sql<SeasonRow[]>`
      UPDATE seasons SET status = 'closed', ends_at = now() WHERE id = ${season.id} AND status = 'open' RETURNING id, number, status, ends_at`;
    if (closed[0]) { season = closed[0]; closedNow = true; opts.log?.(`season #${season.number} closed: no new rated matches are admitted to it`); }
    else season = (await sql<SeasonRow[]>`SELECT id, number, status, ends_at FROM seasons WHERE id = ${season.id}`)[0]!;
  }
  try {
    return await grantClosed(season, closedNow, !existing, opts);
  } catch (error) {
    // From here on the season is closed whatever failed: say so, and how to carry on (a rerun resumes).
    if (error instanceof Error) {
      error.message = `${error.message}\nSeason #${season.number} IS NOW CLOSED${closedNow ? ' (closed by this run)' : ''}: no new rated matches are admitted to it. `
        + `Resume with: npx tsx scripts/season-close.ts --season ${season.number} --apply`;
    }
    throw error;
  }
}

async function grantClosed(season: SeasonRow, closedNow: boolean, freeze: boolean, opts: CloseOptions): Promise<CloseReport> {
  let pending: Pending = { noOutcome: 0, unsettled: 0, gridSeries: 0, oldest: [] };
  if (freeze) {
    pending = await drain(season.id, opts);
    if (pendingTotal(pending) > 0) {
      throw new SeasonCloseRefused('not_drained', `Refused: ${pending.noOutcome} admitted matches have no result, ${pending.unsettled} results are not settled yet and ${pending.gridSeries} ranked Tic Tac Toe series pinned to the season are not finished (oldest: ${pending.oldest.map((o) => `${o.source}:${o.matchId}`).join(', ')}). Nothing was snapshotted; run again later`);
    }
    await reconcileClaims(season, opts);
    await snapshot(season);
  }

  const report = emptyReport('apply', season, closedNow, pending);
  tally(report, await frozenPlacements(season.id));
  const frames = new Map((await sql<Array<{ slug: string; id: string }>>`SELECT slug, id FROM store_products WHERE slug LIKE 'avatar\\_frame\\_season\\_%'`).map((r) => [r.slug, r.id]));
  const limit = opts.limit ?? Infinity;
  let after = '00000000-0000-0000-0000-000000000000';
  let done = 0;
  while (done < limit) {
    const users = await owedAccounts(season.id, after, Math.min(500, limit - done));
    if (users.length === 0) break;
    const rows = await frozenPlacements(season.id, users);
    for (const userId of users) {
      after = userId;
      const fault = opts.failAfter !== undefined && done === opts.failAfter;
      const w = (await sql.begin((tx) => grantRecipientInTx(tx, season, userId, rows.filter((r) => r.user_id === userId), frames, fault))) as Written;
      if (w.skipped) continue;
      done += 1;
      // (Another run may have finished this member while we waited for the lock: nothing written, nothing counted.)
      if (w.stamps + w.tierGrants + w.framesNew + w.framesOwned === 0 && !w.band) continue;
      report.rewards.recipients += 1;
      report.rewards.stamps += w.stamps;
      report.rewards.tierGrants += w.tierGrants;
      report.rewards.frames.newlyOwned += w.framesNew;
      report.rewards.frames.alreadyOwned += w.framesOwned;
      if (w.band) addBand(report, w.band, w.coins);
      report.rewards.coins.toDebt += w.toDebtMinor / MINOR;
      if (done >= limit) break;
    }
    opts.log?.(`… ${done} recipients written (through ${after})`);
  }
  report.rewards.skippedIneligible = await ineligibleAccounts(season.id);
  report.remaining = (await owedAccounts(season.id, '00000000-0000-0000-0000-000000000000', 1_000_000)).length;
  if (report.remaining === 0) {
    await sql`UPDATE season_close_runs SET completed_at = now() WHERE season_id = ${season.id} AND completed_at IS NULL`;
    report.completed = true;
  }
  return report;
}

export function formatReport(r: CloseReport): string {
  const lines = [
    `${r.mode === 'dry_run' ? 'DRY RUN (nothing written)' : 'APPLIED'} · season #${r.season.number} (id ${r.season.id}, ${r.season.status}${r.season.closedNow ? ', closed by this run' : ''})`,
    ...(r.preview ? ['preview: no snapshot yet; these are the live placed peaks' + (r.season.status === 'open' ? ' of a season still open (they move until it is closed)' : '')] : []),
    `still to settle: ${r.pending.noOutcome} admitted without a result, ${r.pending.unsettled} results unsettled, ${r.pending.gridSeries} Tic Tac Toe series running`,
    `placed: ${r.placements} placements, ${r.accounts} accounts`,
    'per tier (placements · accounts whose best peak it is):',
    ...TIER_NAMES.map((t) => `  ${t.padEnd(15)} ${String(r.byTier[t]!.placements).padStart(6)} · ${String(r.byTier[t]!.best).padStart(6)}`),
    `${r.mode === 'dry_run' ? 'would write' : 'written'}: ${r.rewards.recipients} recipients · ${r.rewards.stamps} season stamps · ${r.rewards.tierGrants} season_tier grants · frames ${r.rewards.frames.newlyOwned} new + ${r.rewards.frames.alreadyOwned} already owned (receipt only)`,
    `coins: ${r.rewards.coins.total} (${r.rewards.coins.toDebt} of it to coin debt)`,
    ...Object.entries(r.rewards.coins.byBand).map(([band, v]) => `  ${band.padEnd(7)} ${String(v!.accounts).padStart(6)} accounts · ${v!.coins} coins`),
    `skipped (no longer eligible: banned, deleted…): ${r.rewards.skippedIneligible}`,
    `accounts still owed: ${r.remaining}${r.completed ? ' · close complete' : ''}`,
  ];
  return lines.join('\n');
}
