import { randomUUID } from 'node:crypto';
import { logger } from '../../core/logger.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { acquireLock, releaseLock, startLockHeartbeat } from '../../realtime/locks.js';
import { getRedisClient } from '../../realtime/redis.js';
import type { RoomResult } from '../room/room.types.js';
import { applyStake, canSettle, eloScaleOf, FORMULA_VERSION, shownStakes, stakeOf, stakesFor } from './rank.formula.js';
import { coinsFor, rankedGame } from './rank.games.js';
import { claimGuestRankTx, rankClaimsOn } from './rank.claim.js';
import { writeRoomOutcomeTx } from './rank.outcome.js';
import { db, lockRankSubject, rankLayerKnown, rankLayerReady } from './rank.db.js';
import { creditRankedCoins, earnRankedCoins } from './rank.payout.js';
import { grantItemsForRankedWinsInTx } from '../items/items.grants.js';
import { rankRepo } from './rank.repo.js';
import { besideTx } from '../../db/beside.js';
import { karmaService } from '../karma/karma.service.js';
import type { AdmittedSeat, CoinRule, RatedSide, RatedSource, SubjectKind } from './rank.types.js';

/** What a settlement did, for whoever tells the players. */
export interface Settled { source: RatedSource; matchId: string; gameKey: string; userIds: string[]; noContest: boolean }

/**
 * Settles one rated outcome in one transaction: the outcome row is locked (a second worker skips it), each seat's rank
 * owner is resolved (a guest whose rank an account claimed is rated on the account), the rank rows are locked in id
 * order, each seat gets what its finishing place was worth when the table formed, and the receipts, the new ranks and
 * the coins commit together. The receipt's key makes a replay a no-op. Null: nothing to do (settled or held).
 */
async function settleInTx(tx: TransactionSql, source: RatedSource, matchId: string): Promise<Settled | null> {
  const pending = await rankRepo.lockPendingOutcome(tx, source, matchId);
  if (!pending) return null;
  const admission = await rankRepo.admission(tx, source, matchId);
  if (!admission) throw new Error('rated outcome without an admission');
  // Guest seats first take the claim lock (in id order, before any rank row): a sign-up claiming that guest's rank
  // either finished before everything read below or waits for this settlement.
  // (Every person's seat, not only guests': a claim locks the guest AND the account, so a match played as the account
  // waits for a claim in flight too and then sees the guest's earlier results as its own.)
  for (const subject of admission.seats.filter((s) => s.kind !== 'bot').map((s) => s.userId).sort()) await lockRankSubject(tx, subject);
  // An earlier match of either player (as any of their identities) is still waiting: this one keeps its place in the queue.
  if (await rankRepo.hasEarlierPending(tx, pending.seat_user_ids, pending.finished_at, source, matchId)) return null;
  const done = async (noContest: boolean): Promise<Settled> => {
    await rankRepo.markSettled(tx, source, matchId);
    return { source, matchId, gameKey: admission.game_key, userIds: admission.seats.filter((s) => s.kind !== 'bot').map((s) => s.userId), noContest };
  };
  const outcome = pending.outcome;
  if (outcome.kind === 'no_contest' || outcome.sides.length < 2) return done(true);
  // (Before any verdict on its shape: a newer replica's admission is left to one that knows it.)
  if (!canSettle(admission.formula_version)) throw new Error(`unknown formula version ${admission.formula_version}`);
  if (outcome.sides.length !== admission.seats.length) return done(true);

  // Whose rank each seat moves: the seat itself, or the account that claimed that guest's rank.
  const owners = new Map<string, { ratedId: string; kind: SubjectKind; seat: AdmittedSeat; /** Whose seat it really is (the claiming account, also for an unrated seat). */ person: string }>();
  for (const seat of admission.seats) {
    const claimedBy = seat.kind === 'guest' ? await rankRepo.claimedBy(tx, seat.userId) : null;
    // (A seat admitted as unrated stays itself: its match never reaches the account.)
    const owner = seat.unrated ? null : claimedBy;
    owners.set(seat.userId, { ratedId: owner ?? seat.userId, kind: owner ? 'user' : seat.kind, seat, person: claimedBy ?? seat.userId });
  }
  const table = outcome.sides.flatMap((side) => { const owner = owners.get(side.userId); return owner ? [{ side, owner }] : []; });
  // A result that names someone who was not admitted, or one person on two seats, moves nothing.
  const distinct = (ids: string[]) => new Set(ids).size === admission.seats.length;
  if (!distinct(table.map((x) => x.owner.ratedId)) || !distinct(table.map((x) => x.owner.person))) return done(true);

  // A side whose account deletion was finalized meanwhile has no rank any more and gets none back: nothing is written
  // or paid for it, and the others are rated against the Elo it was admitted with.
  const gone = await rankRepo.deleted(tx, table.map((x) => x.owner.ratedId));
  // A per-match computer seat has no rank row either (the same handling).
  for (const x of table) if (x.owner.seat.ephemeral || x.owner.seat.unrated) gone.add(x.owner.ratedId);
  const ratings = await rankRepo.lockRatings(tx, admission.game_key, admission.season_id, table.filter((x) => !gone.has(x.owner.ratedId))
    .map((x) => ({ userId: x.owner.ratedId, kind: x.owner.kind, startMmr: x.owner.seat.mmr })));
  const at = pending.finished_at;
  const game = rankedGame(admission.game_key);
  const placeOf = (side: RatedSide): number => side.place ?? (side.result === 'loss' ? 2 : 1);

  for (const me of table) {
    const mine = ratings.get(me.owner.ratedId);
    if (!mine) continue;
    const rivals = table.filter((x) => x !== me);
    const seat = me.owner.seat;
    const repeat = seat.repeat ?? 1;
    const place = placeOf(me.side);
    const level = table.filter((x) => placeOf(x.side) === place).length;
    const state = { mmr: mine.mmr, rp: mine.rp, placementPlayed: mine.placement_played };
    const stakes = seat.stakes ?? stakesFor({ ...state, bot: seat.kind === 'bot' }, rivals.map((x) => x.owner.seat.mmr), repeat, eloScaleOf(admission.game_key));
    // Walking out never gains, however strong the table it left.
    const shared = stakeOf(stakes, place, level);
    // Never a deeper loss than the floor let the seat see when the table formed (a result settled since can't deepen it).
    const moved = applyStake(state, shownStakes([me.side.forfeit ? Math.min(shared, -1) : shared], seat.mmr)[0]);
    // A receipt has room for one opponent: at a bigger table it names none and keeps the rivals' average Elo.
    const other = rivals.length === 1 ? rivals[0] : null;
    const opponentMmr = rivals.reduce((sum, x) => sum + x.owner.seat.mmr, 0) / rivals.length;
    const context = { byForfeit: outcome.cause === 'forfeit', playedMs: outcome.playedMs ?? null, units: outcome.units ?? null, repeatFactor: repeat };
    // Coins: decided and paid here only, once per match and seat (the receipt below is the guard), through the payout
    // module (the account's UTC-day row of the day the match ended).
    const fresh = !(await rankRepo.hasChange(tx, source, matchId, me.side.userId));
    const owed = coinsFor(game, {
      admittedAs: me.owner.seat.kind === 'guest' ? 'user' : me.owner.seat.kind, result: me.side.result, forfeit: me.side.forfeit,
      points: me.side.points, turns: me.side.turns ?? null, ...(me.side.scored !== undefined ? { scored: me.side.scored } : {}), ...(me.side.withhold ? { withhold: true } : {}),
    }, context);
    let coins = 0;
    let held = 0;
    let pending = 0;
    let rule: CoinRule | null = owed.rule;
    // Every rated result of a person is counted on their day (a result that pays nothing too): the day row is the
    // account's once a guest is claimed, the guest's until then (it moves with the claim).
    if (fresh && game?.coins && me.owner.seat.kind !== 'bot') {
      // A side whose producing game still has a check open: the amount and its place in the day are decided now, the
      // wallet is credited when the check clears (`releaseHeldRankedCoins`).
      const onHold = me.side.hold === true && me.owner.seat.kind === 'user';
      const earned = await earnRankedCoins(tx, { userId: me.owner.ratedId, amount: owed.coins, at, credit: me.owner.seat.kind === 'user' && !onHold });
      if (earned.limited) rule = 'daily_limit';
      if (onHold) { if (earned.coins > 0) { pending = earned.coins; rule = 'held'; } }
      else if (me.owner.seat.kind === 'user') coins = earned.coins;
      else if (me.owner.kind === 'user') {
        // A guest seat already claimed by an account (a late result): paid to that account now, inside the sign-up cap.
        coins = (await rankRepo.payGuestCoins(tx, me.side.userId, earned.coins))?.paid ?? 0;
        await creditRankedCoins(tx, me.owner.ratedId, coins);
      } else held = earned.coins; // a guest: held on the receipt until it signs up
    }
    const inserted = await rankRepo.insertChange(tx, {
      source, match_id: matchId, seat_user_id: me.side.userId, rated_user_id: me.owner.ratedId, subject_kind: me.owner.kind,
      game_key: admission.game_key, season_id: admission.season_id, result: me.side.result, forfeit: me.side.forfeit,
      old_mmr: mine.mmr, new_mmr: moved.mmr, old_rp: mine.rp, new_rp: moved.rp, delta_rp: moved.deltaRp, placement_game_no: moved.placementGameNo,
      repeat_factor: repeat, opponent_kind: other ? other.owner.kind : rivals.some((x) => x.owner.kind !== 'bot') ? 'user' : 'bot',
      opponent_user_id: other ? other.owner.ratedId : null, opponent_mmr: opponentMmr, opponent_skill: other?.owner.seat.botSkill ?? null,
      place: table.length > 2 ? place : null, coins, coin_rule: rule, held_coins: held, pending_coins: pending, formula_version: FORMULA_VERSION, event_at: at,
    });
    if (!inserted) continue;
    await rankRepo.saveRating(tx, { subject_id: mine.subject_id, game_key: mine.game_key, season_id: mine.season_id, mmr: moved.mmr, rp: moved.rp, placement_played: moved.placementPlayed }, me.side.result, at);
    // A season's ranked-wins item (Corner Flag, 100 wins in S3): accounts only, counted from the saved ratings.
    if (me.owner.kind === 'user' && me.side.result === 'win') await grantItemsForRankedWinsInTx(tx, me.owner.ratedId, admission.season_id);
  }
  // Beside the rank: karma that cannot be written never holds up a result.
  const people = table.filter((x) => x.owner.seat.kind !== 'bot' && !x.owner.seat.unrated && !gone.has(x.owner.person)).map((x) => ({ seatUserId: x.side.userId, userId: x.owner.person, forfeit: x.side.forfeit }));
  await besideTx(tx, (sp) => karmaService.settleTx(sp, { source, matchId, gameKey: admission.game_key, endedAt: at, people }), (error) => {
    logger.error({ err: error, source, matchId }, 'Karma could not be written; the match settled without it');
  });
  return done(false);
}

type Listener = (settled: Settled) => void;
const listeners = new Set<Listener>();
let reconcileTimer: NodeJS.Timeout | null = null;
let reconciling = false;
const RECONCILE_MS = 5_000;
/** Matches whose outcome could not be written, and when each is tried again (they must not fill every pass's batch). */
const outcomeRetryAt = new Map<string, number>();
const OUTCOME_RETRY_MS = 60_000;
/**
 * What went missing (tables that ended without an outcome, sign-ups whose claim failed) is looked for among the last
 * minutes on every pass, and through every rated match and guest only on every 12th (once a minute).
 */
const RECENT_MINUTES = 10;
const LOST_EVERY = 12;
const RECONCILE_LOCK_KEY = 'lock:rank:reconcile';
const RECONCILE_LOCK_TTL_MS = 25_000;
const LOST_CADENCE_KEY = 'lock:rank:reconcile:lost';
const LOST_CADENCE_MS = 55_000;
let passes = 0;
let recoverLost: (() => Promise<void>) | null = null;

/** Claims the cluster-wide heavy ("lost") pass cadence gate; retained until expiry so staggered replicas don't repeat it. */
async function claimLostCadence(localDue: boolean): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return localDue;
  try {
    const ok = await redis.set(LOST_CADENCE_KEY, randomUUID(), { NX: true, PX: LOST_CADENCE_MS });
    return ok === 'OK';
  } catch (error) {
    logger.warn({ err: error }, 'Rank reconcile cadence gate failed; falling back to local cadence');
    return localDue;
  }
}

async function runScheduledPass(): Promise<void> {
  passes += 1;
  const localLostDue = passes % LOST_EVERY === 0;
  let lock: { acquired: boolean; token?: string };
  try {
    lock = await acquireLock(RECONCILE_LOCK_KEY, RECONCILE_LOCK_TTL_MS);
  } catch (error) {
    logger.warn({ err: error }, 'Rank reconcile lock failed; falling back to local pass');
    await rankSettleService.reconcile(25, localLostDue);
    return;
  }
  if (!lock.acquired) return;
  const heartbeat = lock.token ? startLockHeartbeat(RECONCILE_LOCK_KEY, lock.token, RECONCILE_LOCK_TTL_MS) : null;
  try {
    const lost = await claimLostCadence(localLostDue);
    await rankSettleService.reconcile(25, lost);
  } finally {
    heartbeat?.stop();
    if (lock.token) {
      await releaseLock(RECONCILE_LOCK_KEY, lock.token).catch((error) => {
        logger.warn({ err: error }, 'Rank reconcile lock release failed');
      });
    }
  }
}

export const rankSettleService = {
  /** Realtime subscribes here to tell the players once a result is in. */
  onSettled(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /** A game whose live state is outside the database writes the outcomes its tables still owe here. */
  onRecover(recover: () => Promise<void>): void {
    recoverLost = recover;
  },

  /** Settles one outcome now. A failure is recorded on the outcome and retried by the reconciler; it never throws. */
  async settle(source: RatedSource, matchId: string): Promise<Settled | null> {
    // Before the rank layer's tables exist there is nothing rated to settle (every room's end calls this).
    if (!rankLayerKnown()) return null;
    try {
      const settled = await sql.begin((tx) => settleInTx(tx, source, matchId)) as Settled | null;
      if (settled) for (const listener of listeners) { try { listener(settled); } catch (error) { logger.warn({ err: error }, 'Rank settled listener failed'); } }
      return settled;
    } catch (error) {
      logger.error({ err: error, source, matchId }, 'Rated result could not be settled; it stays queued');
      await rankRepo.markFailed(source, matchId, error instanceof Error ? error.message : String(error)).catch(() => undefined);
      return null;
    }
  },

  /**
   * The safety net: outcomes still waiting (a crash between a match's end and its settlement, a failed attempt), and
   * rated room matches a replica from before this layer ended without writing an outcome.
   */
  async reconcile(limit = 25, lost = true): Promise<number> {
    if (!(await rankLayerReady())) return 0;
    let done = 0;
    const waiting = [...outcomeRetryAt].filter(([, at]) => at > Date.now()).map(([id]) => id);
    for (const missing of await rankRepo.endedWithoutOutcome(limit, waiting, lost ? undefined : RECENT_MINUTES)) {
      // One at a time: a match whose outcome cannot be written must not hold up the others or the settlements below.
      await sql.begin(async (tx) => {
        const admission = await rankRepo.admission(tx, 'room', missing.match_id);
        if (!admission) return;
        // The same writer as the match's own end: dated by when the match really ended, walk-outs counted.
        await writeRoomOutcomeTx(tx, missing.match_id, admission, { status: missing.status, state: missing.state, result: missing.result as RoomResult | null });
        await db(tx)`DELETE FROM synthetic_bot_reservations WHERE match_id = ${missing.match_id} AND holder LIKE 'room:%'`;
      }).then(() => { outcomeRetryAt.delete(missing.match_id); }, (error) => {
        outcomeRetryAt.set(missing.match_id, Date.now() + OUTCOME_RETRY_MS);
        logger.error({ err: error, matchId: missing.match_id }, 'Missing rated outcome could not be written; retried in a minute');
      });
    }
    if (lost) {
      await recoverLost?.().catch((error) => logger.warn({ err: error }, 'Rated tables without an outcome could not be read'));
    }
    for (const due of await rankRepo.dueOutcomes(limit)) if (await this.settle(due.source, due.match_id)) done += 1;
    // A sign-up whose claim failed inside it (the sign-up never waits on the rank layer) is claimed here, after the
    // settlements above (a guest whose only match came to nothing has no record to claim).
    for (const signup of rankClaimsOn() ? await rankRepo.unclaimedSignups(limit, lost ? undefined : RECENT_MINUTES) : []) {
      await sql.begin((tx) => claimGuestRankTx(tx, signup.guest_user_id, signup.member_user_id, 'signup')).catch((error) => logger.warn({ err: error }, 'Guest rank claim retry failed'));
    }
    return done;
  },

  start(): void {
    if (reconcileTimer) return;
    void rankLayerReady();
    reconcileTimer = setInterval(() => {
      if (reconciling) return;
      reconciling = true;
      void runScheduledPass()
        .catch((error) => logger.warn({ err: error }, 'Rank reconcile pass failed'))
        .finally(() => { reconciling = false; });
    }, RECONCILE_MS);
    reconcileTimer.unref?.();
  },

  stop(): void {
    if (reconcileTimer) clearInterval(reconcileTimer);
    reconcileTimer = null;
  },
};
