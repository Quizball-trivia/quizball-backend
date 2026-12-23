import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { appMetrics } from '../../core/metrics.js';
import { besideTx } from '../../db/beside.js';
import { sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { getMatchXpReward } from '../progression/progression.logic.js';
import { progressionRepo } from '../progression/progression.repo.js';
import { RANKED_GAME_COINS } from '../rank/rank.games.js';
import { earnRankedCoins } from '../rank/rank.payout.js';
import { finishCoinsByUser, isRewardsEnabled, recordFinishSafely } from '../rewards/rewards.service.js';
import { reservationService } from '../synthetic-bots/reservation.service.js';
import { footballGridBotGovernorService } from './football-grid-bot-governor.service.js';
import { gridRatedSeason, recordGridContestTx } from './football-grid.rank.js';

// Ranked parity: same win/loss coin payout as RANKED_WIN_COINS /
// RANKED_LOSS_COINS in season-rp-formula.ts (a draw pays the non-win amount,
// exactly as a ranked non-win does).
/**
 * On a held coin event's reason: the hold took room in the ranked daily allowance on this UTC day (`…;ranked_allowance:
 * YYYY-MM-DD`). Read back when the hold is denied, to give the room back.
 */
export const RANKED_ALLOWANCE_MARK = ';ranked_allowance:';

const COIN_REWARDS = { win: 700, draw: 250, loss: 250 } as const;
// Tic Tac Toe Points — the grid's own leaderboard currency, mirroring auction
// AP amounts (1st 50 / 2nd 30 / 3rd 10) mapped onto 1v1 results.
const TP_REWARDS = { win: 50, draw: 30, loss: 10 } as const;
// Cap scaled with the ranked-parity amounts so a player can still have the
// same ~5 rewarded matches per day as under the old 300-coin win.
const COIN_DAILY_CAP = 3_500;
const HUMAN_PAIR_DAILY_LIMIT = 3;
const BOT_MATCH_DAILY_LIMIT = 5;
const WORKER_INTERVAL_MS = 5_000;
const WORKER_BATCH_SIZE = 20;
const GOVERNOR_IDLE_INTERVAL_MS = 60_000;
const PARKED_CONTEST_INTERVAL_MS = 60_000;

interface SettlementRow {
  outbox_id: string;
  match_id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  attempt_count: number;
  base_status: string;
  origin: string;
  winner_user_id: string | null;
  completion_reason: string | null;
  match_created_at: string;
  ended_at: string | null;
}

interface ParticipantFacts {
  user_id: string;
  is_bot: boolean;
  is_guest: boolean;
  claim_count: number;
  answer_turn_count: number;
}

interface RewardRiskDecision {
  decision: 'clear' | 'held' | 'ineligible';
  reason: string;
  signals: Record<string, unknown>;
}

export interface FootballGridRewardResult {
  xp: number;
  coins: number;
  /** Tic Tac Toe Points — the mode leaderboard currency. */
  tp: number;
  /** Backward-compatible primary reason. TP is the competitive progression
   * reward, so this mirrors tpEligibilityReason. */
  eligibilityReason: string;
  coinEligibilityReason: string;
  tpEligibilityReason: string;
}

let workerTimer: NodeJS.Timeout | null = null;
let workerRunning = false;
let nextGovernorScanAt = 0;
let nextParkedContestScanAt = 0;

function isForfeitReason(reason: string | null): boolean {
  return reason === 'forfeit' || reason === 'no_action_timeouts' || reason === 'disconnect_timeout';
}

async function readParticipants(tx: TransactionSql, matchId: string): Promise<ParticipantFacts[]> {
  return tx.unsafe<ParticipantFacts[]>(
    `SELECT p.user_id, p.is_bot, COALESCE(u.is_guest, false) AS is_guest,
            (SELECT count(*)::int FROM football_grid_claims c
              WHERE c.match_id = p.match_id AND c.claimant_user_id = p.user_id) AS claim_count,
            (SELECT count(DISTINCT a.turn_number)::int FROM football_grid_attempts a
              WHERE a.match_id = p.match_id AND a.actor_user_id = p.user_id
                AND a.cell_index IS NOT NULL) AS answer_turn_count
       FROM football_grid_participants p
       LEFT JOIN users u ON u.id = p.user_id
      WHERE p.match_id = $1
      ORDER BY p.user_id`,
    [matchId],
  );
}

async function lockBudgets(tx: TransactionSql, userIds: string[]): Promise<void> {
  for (const userId of [...userIds].sort()) {
    await tx.unsafe(
      `INSERT INTO football_grid_reward_budgets (user_id)
       VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
  }
  if (userIds.length > 0) {
    await tx.unsafe(
      `SELECT user_id FROM football_grid_reward_budgets
        WHERE user_id = ANY($1::uuid[]) ORDER BY user_id FOR UPDATE`,
      [[...userIds].sort()],
    );
  }
}

async function countRecentHumanPair(
  tx: TransactionSql,
  userId: string,
  opponentId: string,
  currentMatchId: string,
): Promise<number> {
  const rows = await tx.unsafe<Array<{ count: string }>>(
    `SELECT count(*)::text AS count
       FROM football_grid_matches gm
      WHERE gm.origin = 'random'
        AND gm.status IN ('completed', 'forfeited')
        AND gm.match_id <> $3
        AND gm.ended_at >= now() - interval '24 hours'
        AND EXISTS (SELECT 1 FROM football_grid_participants p WHERE p.match_id = gm.match_id AND p.user_id = $1)
        AND EXISTS (SELECT 1 FROM football_grid_participants p WHERE p.match_id = gm.match_id AND p.user_id = $2)`,
    [userId, opponentId, currentMatchId],
  );
  return Number(rows[0]?.count ?? 0);
}

async function rollingBudget(tx: TransactionSql, userId: string): Promise<{ coins: number; botMatches: number }> {
  const rows = await tx.unsafe<Array<{ coins: string; bot_matches: string }>>(
    `SELECT
       COALESCE((SELECT sum(original.amount)
                   FROM football_grid_coin_events original
                  WHERE original.user_id = $1
                    AND original.reversal_of IS NULL
                    AND original.status IN ('committed', 'held')
                    AND (
                      original.status = 'held'
                      OR (original.status = 'committed' AND original.credited_at >= now() - interval '24 hours')
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM football_grid_coin_events reversal
                       WHERE reversal.reversal_of = original.id
                    )), 0)::text AS coins,
       COALESCE((SELECT count(*) FROM football_grid_reward_eligibility
                 WHERE user_id = $1 AND opponent_type = 'bot'
                   AND (
                     decision IN ('eligible','held')
                     OR points_decision IN ('eligible','held')
                   )
                   AND evaluated_at >= now() - interval '24 hours'), 0)::text AS bot_matches`,
    [userId],
  );
  return { coins: Number(rows[0]?.coins ?? 0), botMatches: Number(rows[0]?.bot_matches ?? 0) };
}

async function readRiskDecision(
  tx: TransactionSql,
  matchId: string,
  userId: string,
): Promise<RewardRiskDecision | null> {
  const rows = await tx.unsafe<RewardRiskDecision[]>(
    `SELECT decision, reason, signals
       FROM football_grid_reward_risk_decisions
      WHERE match_id = $1 AND user_id = $2
      ORDER BY evaluator_version DESC
      LIMIT 1`,
    [matchId, userId],
  );
  return rows[0] ?? null;
}

async function evaluateRiskDecision(
  tx: TransactionSql,
  matchId: string,
  userId: string,
  opponentId: string,
  repeatedPairCount: number,
): Promise<RewardRiskDecision> {
  const existing = await readRiskDecision(tx, matchId, userId);
  if (existing) return existing;
  const observations = await tx.unsafe<Array<{
    user_id: string;
    device_hash: string | null;
    network_hash: string | null;
  }>>(
    `SELECT user_id, device_hash, network_hash
       FROM football_grid_reward_risk_observations
      WHERE match_id = $1 AND user_id = ANY($2::uuid[])`,
    [matchId, [userId, opponentId]],
  );
  const mine = observations.find((observation) => observation.user_id === userId);
  const opponent = observations.find((observation) => observation.user_id === opponentId);
  const velocityRows = await tx.unsafe<Array<{ count: string }>>(
    `SELECT count(*)::text AS count
      FROM football_grid_reward_eligibility
      WHERE user_id = $1 AND evaluated_at >= now() - interval '10 minutes'
        AND (
          decision IN ('eligible', 'held')
          OR points_decision IN ('eligible', 'held')
        )`,
    [userId],
  );
  const velocity = Number(velocityRows[0]?.count ?? 0);
  let decision: RewardRiskDecision['decision'] = 'clear';
  let reason = 'automated_clear';
  if (!mine?.network_hash) {
    decision = 'held';
    reason = 'missing_trusted_network_signal';
  } else if (mine.device_hash && opponent?.device_hash === mine.device_hash) {
    decision = 'held';
    reason = 'linked_device';
  } else if (
    repeatedPairCount > 0
    && mine.network_hash
    && opponent?.network_hash === mine.network_hash
  ) {
    decision = 'held';
    reason = 'linked_network_repeat';
  } else if (velocity >= 4) {
    decision = 'held';
    reason = 'reward_velocity';
  }
  const signals = {
    hasDeviceSignal: Boolean(mine?.device_hash),
    hasNetworkSignal: Boolean(mine?.network_hash),
    sameDevice: Boolean(mine?.device_hash && opponent?.device_hash === mine.device_hash),
    sameNetwork: Boolean(mine?.network_hash && opponent?.network_hash === mine.network_hash),
    repeatedPairCount,
    rewardedMatchesLast10m: velocity,
  };
  await tx.unsafe(
    `INSERT INTO football_grid_reward_risk_decisions (
       match_id, user_id, evaluator_version, decision, reason, signals, source
     ) VALUES ($1,$2,1,$3,$4,$5::jsonb,'football_grid_internal_v1')
     ON CONFLICT (match_id, user_id, evaluator_version) DO NOTHING`,
    [matchId, userId, decision, reason, sql.json(signals)],
  );
  return { decision, reason, signals };
}

/** The rank layer's part of a settlement: a failure is logged and never rolls back or delays the match's own rewards. */
const besideSettlement = <T, F>(tx: TransactionSql, matchId: string, what: string, work: (sp: TransactionSql) => Promise<T>, failed: () => F): Promise<T | F> =>
  besideTx(tx, work, (error) => {
    logger.error({ err: error, matchId }, `Football Grid ${what} failed; the match settled without it`);
    return failed();
  });

type RankContest = Parameters<typeof recordGridContestTx>[1];
/** A rated contest that could not be written, kept on its settlement's outbox row until it is. */
type ParkedContest = Omit<RankContest, 'withheld' | 'held'> & { withheld: string[]; held: string[] };

/**
 * Keeps a contest the rank layer could not take on the settled outbox row (`payload.rankContest`): Grid paid no coins
 * for it (the ranked payout does), so it must not be lost. `next_retry_at` on a completed row means only this.
 */
async function parkContestInTx(tx: TransactionSql, outboxId: string, contest: RankContest): Promise<void> {
  const parked: ParkedContest = { ...contest, withheld: [...contest.withheld], held: [...contest.held] };
  await tx.unsafe(
    `UPDATE football_grid_settlement_outbox
        SET payload = payload || jsonb_build_object('rankContest', $2::jsonb), next_retry_at = now() + interval '30 seconds'
      WHERE id = $1`,
    [outboxId, sql.json(parked as unknown as Json)],
  );
}

/**
 * Writes parked contests, once each (the outbox row's lock, and the admission's key), with the facts of their
 * settlement; a risk hold an admin decided meanwhile counts as decided. One that fails again waits longer each time.
 */
async function writeParkedContests(): Promise<void> {
  const due = await sql<Array<{ id: string; match_id: string }>>`
    SELECT id, match_id FROM football_grid_settlement_outbox
     WHERE status = 'completed' AND next_retry_at <= now() AND payload ? 'rankContest'
     ORDER BY next_retry_at LIMIT ${WORKER_BATCH_SIZE}`;
  for (const { id, match_id: matchId } of due) {
    try {
      const written = await sql.begin(async (tx) => {
        const [row] = await tx.unsafe<Array<{ contest: ParkedContest | null }>>(
          `SELECT payload->'rankContest' AS contest FROM football_grid_settlement_outbox
            WHERE id = $1 AND next_retry_at <= now() FOR UPDATE SKIP LOCKED`, [id]); // another replica has it, or just tried
        if (!row?.contest) return false;
        const withheld = new Set(row.contest.withheld);
        const held = new Set<string>();
        for (const userId of row.contest.held) {
          // Locked as the admin's decision locks it, so the decision either finds the contest or is read here (by a
          // second statement: a denial only adds a row, which the locking one may have been too early to see).
          const heldEvent = 'match_id = $1 AND user_id = $2 AND reversal_of IS NULL';
          await tx.unsafe(`SELECT id FROM football_grid_point_events WHERE ${heldEvent} FOR UPDATE`, [matchId, userId]);
          // A reversal carries its event's match and player, which are indexed; `reversal_of` is not.
          const [event] = await tx.unsafe<Array<{ status: string; reversed: boolean }>>(
            `SELECT status, EXISTS (SELECT 1 FROM football_grid_point_events r
                                     WHERE r.match_id = e.match_id AND r.user_id = e.user_id AND r.reversal_of = e.id) AS reversed
               FROM football_grid_point_events e WHERE ${heldEvent}`,
            [matchId, userId]);
          if (event?.reversed) withheld.add(userId);
          else if (event?.status === 'held') held.add(userId);
        }
        await recordGridContestTx(tx, { ...row.contest, withheld, held });
        await tx.unsafe(`UPDATE football_grid_settlement_outbox SET payload = payload - 'rankContest', next_retry_at = null WHERE id = $1`, [id]);
        return true;
      });
      if (written) logger.info({ matchId }, 'Football Grid rated contest written after a failure');
    } catch (error) {
      logger.error({ err: error, matchId }, 'Football Grid rated contest still cannot be written; retried later');
      await sql`
        UPDATE football_grid_settlement_outbox
           SET attempt_count = attempt_count + 1, next_retry_at = now() + LEAST(attempt_count, 60) * interval '1 minute'
         WHERE id = ${id} AND status = 'completed' AND payload ? 'rankContest' AND next_retry_at <= now()`.catch(() => {});
    }
  }
}

async function settleInTx(tx: TransactionSql, matchId: string): Promise<Map<string, FootballGridRewardResult>> {
  const rows = await tx.unsafe<SettlementRow[]>(
    `SELECT o.id AS outbox_id, o.match_id, o.status, o.attempt_count,
            m.status AS base_status, gm.origin, m.winner_user_id,
            gm.completion_reason, gm.created_at AS match_created_at, gm.ended_at
       FROM football_grid_settlement_outbox o
       JOIN matches m ON m.id = o.match_id
       JOIN football_grid_matches gm ON gm.match_id = o.match_id
      WHERE o.match_id = $1
      FOR UPDATE OF o`,
    [matchId],
  );
  const row = rows[0];
  if (!row) return new Map();
  if (row.status === 'completed') {
    return readSettledRewardsInTx(tx, matchId);
  }
  const series = await readSeriesOutcome(tx, matchId);
  if (series?.deferred) {
    // The realtime worker may still be recording the result or transferring
    // the bot into the next game. Neither zero rewards nor reservation release
    // is final until the series closes or current_match_id moves atomically.
    await tx.unsafe(
      `UPDATE football_grid_settlement_outbox
          SET status = 'pending', next_retry_at = now() + interval '1 second'
        WHERE id = $1`,
      [row.outbox_id],
    );
    return new Map();
  }
  await tx.unsafe(
    `UPDATE football_grid_settlement_outbox
        SET status = 'processing', attempt_count = attempt_count + 1, last_error = null
      WHERE id = $1`,
    [row.outbox_id],
  );
  const participants = await readParticipants(tx, matchId);
  // Guests stay in `participants` (opponent lookup, scoring) but never receive rewards.
  const humans = participants.filter((participant) => !participant.is_bot && !participant.is_guest);
  const results = new Map<string, FootballGridRewardResult>();
  let lostContest: RankContest | null = null;
  // Durable: readSettledRewardsInTx rebuilds rewards from eligibility rows, and
  // result delivery is deferred while any human lacks one — a guest without a
  // row would stall the member's results on every replay.
  for (const guest of participants.filter((participant) => participant.is_guest)) {
    const opponent = participants.find((candidate) => candidate.user_id !== guest.user_id);
    await tx.unsafe(
      `INSERT INTO football_grid_reward_eligibility (
         match_id, user_id, evaluator_version, opponent_type, origin,
         participation, decision, reason, points_decision, points_reason
       ) VALUES ($1,$2,1,$3,$4,'{}'::jsonb,'ineligible','guest','ineligible','guest')
       ON CONFLICT (match_id, user_id, evaluator_version) DO NOTHING`,
      [matchId, guest.user_id, opponent?.is_bot ? 'bot' : 'human', row.origin],
    );
    results.set(guest.user_id, { xp: 0, coins: 0, tp: 0, eligibilityReason: 'guest', coinEligibilityReason: 'guest', tpEligibilityReason: 'guest' });
  }
  // Best-of-N: rewards are paid once, on the game that decides the series,
  // for the series result. Earlier games settle as 'series_in_progress'.
  if (series?.pending) {
    for (const human of humans) {
      const opponent = participants.find((candidate) => candidate.user_id !== human.user_id);
      await tx.unsafe(
        `INSERT INTO football_grid_reward_eligibility (
           match_id, user_id, evaluator_version, opponent_type, origin,
           participation, decision, reason, points_decision, points_reason
         ) VALUES (
           $1,$2,1,$3,$4,'{}'::jsonb,
           'ineligible','series_in_progress','ineligible','series_in_progress'
         )
         ON CONFLICT (match_id, user_id, evaluator_version) DO NOTHING`,
        [matchId, human.user_id, opponent?.is_bot ? 'bot' : 'human', row.origin],
      );
      results.set(human.user_id, {
        xp: 0,
        coins: 0,
        tp: 0,
        eligibilityReason: 'series_in_progress',
        coinEligibilityReason: 'series_in_progress',
        tpEligibilityReason: 'series_in_progress',
      });
    }
    await markSettledInTx(tx, row.outbox_id, matchId);
    return results;
  }
  if (series && !series.pending) {
    // The deciding game pays for the whole series.
    row.winner_user_id = series.winnerUserId;
    if (series.closedReason && series.closedReason !== 'decided' && series.closedReason !== 'series_draw') {
      row.completion_reason = series.closedReason;
    }
  }
  if (row.base_status !== 'completed' || row.completion_reason === 'loading_no_show' || row.completion_reason === 'simultaneous_disconnect') {
    for (const human of humans) {
      const opponent = participants.find((candidate) => candidate.user_id !== human.user_id);
      await tx.unsafe(
        `INSERT INTO football_grid_reward_eligibility (
           match_id, user_id, evaluator_version, opponent_type, origin,
           participation, decision, reason, points_decision, points_reason
         ) VALUES (
           $1,$2,1,$3,$4,'{}'::jsonb,
           'ineligible','no_contest','ineligible','no_contest'
         )
         ON CONFLICT (match_id, user_id, evaluator_version) DO NOTHING`,
        [matchId, human.user_id, opponent?.is_bot ? 'bot' : 'human', row.origin],
      );
      results.set(human.user_id, {
        xp: 0,
        coins: 0,
        tp: 0,
        eligibilityReason: 'no_contest',
        coinEligibilityReason: 'no_contest',
        tpEligibilityReason: 'no_contest',
      });
    }
  } else {
    await lockBudgets(tx, humans.map((human) => human.user_id));
    // Season 3 rank layer: a queue series settling while Tic Tac Toe's ranked switch is on (and a season is open) is
    // one rated contest; the ranked payout path then pays its coins instead of the coins below. Null: today's rules.
    // Not guarded: a lookup that fails must fail the settlement (the outbox retries it whole), never settle a ranked
    // series as unrated.
    const ratedSeasonId = await gridRatedSeason(tx, row.origin, matchId);
    const withheld = new Set<string>();
    const heldForCheck = new Set<string>();
    const startedAtMs = Date.parse(row.match_created_at);
    const endedAtMs = row.ended_at ? Date.parse(row.ended_at) : Number.NaN;
    const durationMs = Number.isFinite(startedAtMs) && Number.isFinite(endedAtMs)
      ? Math.max(0, endedAtMs - startedAtMs)
      : null;
    for (const human of [...humans].sort((a, b) => a.user_id.localeCompare(b.user_id))) {
      const isDraw = row.winner_user_id === null;
      const result: 'win' | 'draw' | 'loss' = isDraw ? 'draw' : row.winner_user_id === human.user_id ? 'win' : 'loss';
      const xp = config.FOOTBALL_GRID_XP_ENABLED
        ? getMatchXpReward({ mode: 'friendly', result, isForfeitLoss: result === 'loss' && isForfeitReason(row.completion_reason) })
        : 0;
      if (xp > 0) {
        await progressionRepo.grantXpInTx(tx, {
          userId: human.user_id,
          sourceType: 'match_result',
          sourceKey: matchId,
          xpDelta: xp,
          metadata: { matchId, mode: 'friendly', variant: 'football_grid', result, completionReason: row.completion_reason },
        });
      }
      const opponent = participants.find((candidate) => candidate.user_id !== human.user_id)!;
      const opponentType = opponent.is_bot ? 'bot' : 'human';
      const repeatedPairCount = opponent.is_bot
        ? 0
        : await countRecentHumanPair(tx, human.user_id, opponent.user_id, matchId);
      const budget = await rollingBudget(tx, human.user_id);
      const risk = (config.FOOTBALL_GRID_COINS_ENABLED || config.FOOTBALL_GRID_POINTS_ENABLED)
        && row.origin === 'random'
        ? await evaluateRiskDecision(
            tx,
            matchId,
            human.user_id,
            opponent.user_id,
            repeatedPairCount,
          )
        : await readRiskDecision(tx, matchId, human.user_id);
      // Season 3 rewards on, outside a rated season: this queue match is paid by the rewards (the flat ranked amount
      // inside the day's ranked allowance, recorded below), never by Grid's own table as well.
      const rewardsPay = ratedSeasonId === null && isRewardsEnabled();
      const proposedCoins = rewardsPay ? RANKED_GAME_COINS : COIN_REWARDS[result];
      let sharedReason = 'eligible';
      if (opponentType === 'human' && repeatedPairCount >= HUMAN_PAIR_DAILY_LIMIT) sharedReason = 'repeated_pair_cap';
      else if (opponentType === 'bot' && budget.botMatches >= BOT_MATCH_DAILY_LIMIT) sharedReason = 'bot_match_cap';
      else if (result === 'loss' && !(human.claim_count >= 1 || (human.answer_turn_count >= 2 && durationMs !== null && durationMs >= 45_000))) sharedReason = 'insufficient_participation';
      else if (risk?.decision === 'ineligible') sharedReason = `risk_ineligible:${risk.reason}`;
      else if (risk?.decision === 'held') sharedReason = `risk_hold:${risk.reason}`;

      let coinReason = sharedReason;
      if (ratedSeasonId !== null) {
        // One payout owner: the rank layer pays this result (through its daily allowance), never both.
        if (risk?.decision === 'ineligible') withheld.add(human.user_id);
        coinReason = 'ranked_layer_pays';
      } else if (rewardsPay && !sharedReason.startsWith('risk_hold:')) {
        coinReason = 'ranked_layer_pays';
        // A risk hold is the exception: the rewards record a held finish as not played and cannot pay it later, so
        // the coins wait as Grid's own held event (the flat amount), which an admin's release pays or refuses.
      } else if (!config.FOOTBALL_GRID_COINS_ENABLED) coinReason = 'coins_disabled';
      else if (row.origin !== 'random') coinReason = 'friend_match_no_coins';
      else if (isForfeitReason(row.completion_reason)) coinReason = 'forfeit_no_coins';
      else if (budget.coins + proposedCoins > COIN_DAILY_CAP) coinReason = 'daily_coin_cap';

      let pointsReason = sharedReason;
      if (!config.FOOTBALL_GRID_POINTS_ENABLED) pointsReason = 'points_disabled';
      else if (row.origin !== 'random') pointsReason = 'friend_match_no_points';
      else if (isForfeitReason(row.completion_reason)) pointsReason = 'forfeit_no_points';

      const coinDecision = coinReason.startsWith('risk_hold:')
        ? 'held'
        : coinReason === 'eligible'
          ? 'eligible'
          : 'ineligible';
      const pointsDecision = pointsReason.startsWith('risk_hold:')
        ? 'held'
        : pointsReason === 'eligible'
          ? 'eligible'
          : 'ineligible';
      let coinEventAmount = coinDecision === 'eligible' || coinDecision === 'held'
        ? proposedCoins
        : 0;
      // A hold under the Season 3 rewards takes its place in the day's ranked allowance now, as a paid finish would:
      // a later release then never pays past the day's three ranked games (nothing is held once the day is used up).
      // The event's reason carries the day it was reserved on, so a denied hold gives that room back (reverseCoin).
      let coinEventReason = coinReason;
      if (rewardsPay && coinDecision === 'held' && coinEventAmount > 0) {
        // Only for a match the rewards would have paid: really played (the same rule as the finish recorded below),
        // so an unplayed agreed draw or a walk-out holds nothing.
        const reallyPlayed = !(isForfeitReason(row.completion_reason) && result === 'loss') && (human.claim_count >= 1 || human.answer_turn_count >= 2);
        if (!reallyPlayed) coinEventAmount = 0;
        else {
          const at = row.ended_at ? new Date(row.ended_at) : new Date();
          // The account's row first, then its ranked day: the order every other writer of the allowance takes them in.
          // An account the rewards would not pay (deleted or leaving, a partner identity) holds nothing either.
          const [account] = await tx.unsafe<Array<{ member: boolean }>>(
            `SELECT NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_deleted OR deleted_at IS NOT NULL OR pending_deletion_at IS NOT NULL) AS member
               FROM users WHERE id = $1 FOR NO KEY UPDATE`,
            [human.user_id],
          );
          if (!account?.member) coinEventAmount = 0;
          else {
            const reserved = await earnRankedCoins(tx, { userId: human.user_id, amount: coinEventAmount, at, credit: false });
            coinEventAmount = reserved.coins;
            coinEventReason = `${coinReason}${RANKED_ALLOWANCE_MARK}${at.toISOString().slice(0, 10)}`;
          }
        }
      }
      const coins = coinDecision === 'eligible' ? proposedCoins : 0;
      // What the rewards paid this finish (their own receipts), reported with the result like Grid's own coins.
      let rewardsCoins = 0;
      const proposedPoints = TP_REWARDS[result];
      const pointEventAmount = pointsDecision === 'eligible' || pointsDecision === 'held'
        ? proposedPoints
        : 0;
      const tp = pointsDecision === 'eligible' ? proposedPoints : 0;
      await tx.unsafe(
        `INSERT INTO football_grid_reward_eligibility (
           match_id, user_id, evaluator_version, opponent_type, origin,
           participation, repeated_pair_count, rolling_coin_total,
           rolling_bot_matches, risk_decision, risk_signals, decision, reason,
           points_decision, points_reason
         ) VALUES ($1,$2,1,$3,$4,$5::jsonb,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14)
         ON CONFLICT (match_id, user_id, evaluator_version) DO NOTHING`,
        [
          matchId, human.user_id, opponentType, row.origin,
          sql.json({ claimCount: human.claim_count, answerTurnCount: human.answer_turn_count, durationMs }),
          repeatedPairCount, budget.coins, budget.botMatches,
          risk?.decision ?? 'clear', sql.json((risk?.signals ?? {}) as Json),
          coinDecision, coinReason, pointsDecision, pointsReason,
        ],
      );
      if (coinEventAmount > 0) {
        const inserted = await tx.unsafe<Array<{ amount: number }>>(
          `INSERT INTO football_grid_coin_events (
             match_id, user_id, amount, status, eligibility_reason, credited_at
           ) VALUES ($1,$2,$3,$4,$5,CASE WHEN $4 = 'committed' THEN now() ELSE null END)
           ON CONFLICT (match_id, user_id, reward_type) DO NOTHING
           RETURNING amount`,
          [matchId, human.user_id, coinEventAmount, coinDecision === 'held' ? 'held' : 'committed', coinEventReason],
        );
        if (inserted[0] && coinDecision === 'eligible') {
          await tx.unsafe(
            `UPDATE users SET coins = coins + $2, updated_at = now() WHERE id = $1`,
            [human.user_id, coins],
          );
        }
      }
      // Season 3 rewards: a member's finished queue match (vs a bot or a person; not a friend match) counts for
      // Matchday and first-finish pay. A rated contest is counted from its rank receipt instead (one producer). Tic Tac
      // Toe keeps its own coins above until its ranked adapter ships.
      if (row.origin === 'random' && row.ended_at && ratedSeasonId === null) {
        const walkedOut = isForfeitReason(row.completion_reason) && result === 'loss';
        const tookPart = human.claim_count >= 1 || human.answer_turn_count >= 2;
        const riskBlocked = risk?.decision === 'ineligible' || risk?.decision === 'held';
        const played = !walkedOut && tookPart && !riskBlocked;
        const counted = await recordFinishSafely(tx, {
          userId: human.user_id, source: 'ttt', ref: matchId, game: 'tic_tac_toe', kind: 'game',
          finishedAt: new Date(row.ended_at), good: result === 'win', played,
          reason: played ? undefined : walkedOut ? 'forfeit' : riskBlocked ? `risk_${risk?.decision}` : 'participation',
          online: { win: result === 'win' },
        });
        rewardsCoins = counted?.coins ?? 0;
      }
      // Ranked coins wait only where the hold has a handle to clear it: the held points event an admin releases or
      // refuses. A risk hold that leaves no such event (another rule already took the points) cannot be cleared, so
      // those coins are paid by the ranked rules instead of waiting for ever (with the exception below).
      if (ratedSeasonId !== null && pointsDecision === 'held' && pointEventAmount > 0) heldForCheck.add(human.user_id);
      // The exception: a risk-held player who won because the opponent walked out or idled gets no coins for it, as in
      // Grid itself (walk-out wins are the easiest thing to farm; orchestrator's decision 2026-11-29).
      else if (ratedSeasonId !== null && risk?.decision === 'held' && result === 'win' && isForfeitReason(row.completion_reason)) withheld.add(human.user_id);
      if (pointEventAmount > 0) {
        const inserted = await tx.unsafe<Array<{ amount: number }>>(
          `INSERT INTO football_grid_point_events (
             match_id, user_id, amount, status, eligibility_reason, credited_at
           ) VALUES ($1,$2,$3,$4,$5,CASE WHEN $4 = 'committed' THEN now() ELSE null END)
           ON CONFLICT (match_id, user_id, reward_type) DO NOTHING
           RETURNING amount`,
          [matchId, human.user_id, pointEventAmount, pointsDecision === 'held' ? 'held' : 'committed', pointsReason],
        );
        if (inserted[0] && pointsDecision === 'eligible') {
          await tx.unsafe(
            `UPDATE users
                SET tic_tac_toe_points = tic_tac_toe_points + $2,
                    tic_tac_toe_points_updated_at = now(),
                    updated_at = now()
              WHERE id = $1`,
            [human.user_id, tp],
          );
        }
      }
      results.set(human.user_id, {
        xp,
        coins: coins + rewardsCoins,
        tp,
        eligibilityReason: pointsReason,
        coinEligibilityReason: coinReason,
        tpEligibilityReason: pointsReason,
      });
      appMetrics.footballGridRewardEligibility.add(1, {
        reason: coinReason,
        origin: row.origin,
        opponent_type: opponentType,
        reward_type: 'coins',
      });
      appMetrics.footballGridRewardEligibility.add(1, {
        reason: pointsReason,
        origin: row.origin,
        opponent_type: opponentType,
        reward_type: 'tp',
      });
    }
    if (ratedSeasonId !== null) {
      const contest: RankContest = {
        seasonId: ratedSeasonId, matchId, participants, winnerUserId: row.winner_user_id,
        forfeit: isForfeitReason(row.completion_reason), durationMs, endedAt: row.ended_at, withheld, held: heldForCheck,
      };
      await besideSettlement(tx, matchId, 'Rated contest', (sp) => recordGridContestTx(sp, contest), () => { lostContest = contest; return null; });
    }
  }
  await markSettledInTx(tx, row.outbox_id, matchId);
  if (lostContest) await parkContestInTx(tx, row.outbox_id, lostContest);
  return results;
}

async function markSettledInTx(tx: TransactionSql, outboxId: string, matchId: string): Promise<void> {
  await tx.unsafe(
    `UPDATE football_grid_settlement_outbox
        SET status = 'completed', completed_at = now(), next_retry_at = null
      WHERE id = $1`,
    [outboxId],
  );
  await tx.unsafe(
    `UPDATE matches
        SET state_payload = COALESCE(state_payload, '{}'::jsonb)
              || '{"footballGridRewardsSettled":true}'::jsonb,
            updated_at = now()
      WHERE id = $1`,
    [matchId],
  );
}

/**
 * For a match inside a best-of-N series: whether the series is still running
 * (nothing to pay yet) or, on the deciding game, the series result to pay for.
 * Single-game series and legacy matches without a series settle as before.
 */
async function readSeriesOutcome(
  tx: TransactionSql,
  matchId: string,
): Promise<{ deferred: boolean; pending: boolean; winnerUserId: string | null; closedReason: string | null } | null> {
  const rows = await tx.unsafe<Array<{
    format: string;
    status: string;
    current_match_id: string | null;
    winner_user_id: string | null;
    closed_reason: string | null;
    closed_at: string | null;
  }>>(
    `SELECT s.format, s.status, s.current_match_id, s.winner_user_id, s.closed_reason, s.closed_at
       FROM football_grid_matches gm
       JOIN football_grid_series s ON s.id = gm.series_id
      WHERE gm.match_id = $1`,
    [matchId],
  );
  const series = rows[0];
  if (!series || series.format === 'single') return null;
  // closed_at marks a finished series even while a rematch window keeps the
  // row in 'rematch_pending'.
  if (!series.closed_at && series.current_match_id === matchId) {
    return { deferred: true, pending: true, winnerUserId: null, closedReason: null };
  }
  if (!series.closed_at) return { deferred: false, pending: true, winnerUserId: null, closedReason: null };
  // Closed on a later game: this earlier game was already settled as in-progress.
  if (series.current_match_id && series.current_match_id !== matchId) {
    return { deferred: false, pending: true, winnerUserId: null, closedReason: null };
  }
  return { deferred: false, pending: false, winnerUserId: series.winner_user_id, closedReason: series.closed_reason };
}

async function readSettledRewardsInTx(
  tx: TransactionSql,
  matchId: string,
): Promise<Map<string, FootballGridRewardResult>> {
  const rows = await tx.unsafe<Array<{
    user_id: string;
    amount: number | null;
    coin_status: string | null;
    point_amount: number | null;
    point_status: string | null;
    xp_delta: number | null;
    coin_reason: string;
    points_reason: string | null;
  }>>(
    `SELECT e.user_id, c.amount, c.status AS coin_status,
            p.amount AS point_amount, p.status AS point_status,
            x.xp_delta, e.reason AS coin_reason, e.points_reason
       FROM football_grid_reward_eligibility e
       LEFT JOIN football_grid_coin_events c ON c.match_id = e.match_id AND c.user_id = e.user_id
          AND c.reversal_of IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM football_grid_coin_events reversal WHERE reversal.reversal_of = c.id
          )
       LEFT JOIN football_grid_point_events p ON p.match_id = e.match_id AND p.user_id = e.user_id
          AND p.reversal_of IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM football_grid_point_events reversal WHERE reversal.reversal_of = p.id
          )
       LEFT JOIN user_xp_events x ON x.user_id = e.user_id
          AND x.source_type = 'match_result' AND x.source_key = e.match_id::text
      WHERE e.match_id = $1 AND e.evaluator_version = 1`,
    [matchId],
  );
  // An unrated queue match paid by the Season 3 rewards has its coins on their receipts, not on Grid's own events.
  const paidByRewards = await finishCoinsByUser('ttt', matchId, rows.map((row) => row.user_id), tx);
  const result = new Map<string, FootballGridRewardResult>();
  for (const row of rows) {
    const pointsReason = row.points_reason ?? 'points_not_recorded';
    result.set(row.user_id, {
      xp: row.xp_delta ?? 0,
      coins: (row.coin_status === 'committed' ? row.amount ?? 0 : 0) + (paidByRewards[row.user_id] ?? 0),
      tp: row.point_status === 'committed' ? row.point_amount ?? 0 : 0,
      eligibilityReason: pointsReason,
      coinEligibilityReason: row.coin_reason,
      tpEligibilityReason: pointsReason,
    });
  }
  return result;
}

async function processPending(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;
  try {
    const rows = await sql<Array<{ match_id: string }>>`
      SELECT match_id FROM football_grid_settlement_outbox
       WHERE status IN ('pending','failed')
         AND (next_retry_at IS NULL OR next_retry_at <= now())
       ORDER BY created_at
       LIMIT ${WORKER_BATCH_SIZE}
    `;
    for (const row of rows) await footballGridSettlementService.settleMatch(row.match_id);
    if (Date.now() >= nextParkedContestScanAt) {
      nextParkedContestScanAt = Date.now() + PARKED_CONTEST_INTERVAL_MS;
      await writeParkedContests().catch((error) => logger.error({ err: error }, 'Football Grid parked rated contests could not be read'));
    }
    await processGovernorBacklog(rows.length > 0);
  } finally {
    workerRunning = false;
  }
}

async function processGovernorBacklog(settledPendingWork: boolean): Promise<void> {
  // Rewards still retry every five seconds. Only an empty calibration backlog
  // backs off; newly settled work bypasses the delay and failures retry promptly.
  if (!settledPendingWork && Date.now() < nextGovernorScanAt) return;
  nextGovernorScanAt = 0;
  try {
    const matchIds = await footballGridBotGovernorService
      .listUnobservedCompletedMatchIds(WORKER_BATCH_SIZE);
    if (matchIds.length === 0) nextGovernorScanAt = Date.now() + GOVERNOR_IDLE_INTERVAL_MS;
    for (const matchId of matchIds) await processGovernorMatch(matchId);
  } catch (error) {
    logger.error({ error }, 'Football Grid bot governor recovery scan failed');
    appMetrics.footballGridBotGovernorProcessing.add(1, { outcome: 'scan_failed' });
  }
}

async function processGovernorMatch(matchId: string): Promise<void> {
  try {
    const result = await footballGridBotGovernorService.observeCompletedMatch(matchId);
    appMetrics.footballGridBotGovernorProcessing.add(1, {
      outcome: result ? 'observed' : 'skipped_or_replayed',
    });
    if (result) {
      appMetrics.footballGridBotGovernorObservations.add(1, {
        tier: result.botTier,
        model_version: String(result.modelVersion),
        trigger: result.decision.trigger,
      });
    }
  } catch (error) {
    // Governor calibration is deliberately outside the reward/result critical
    // path. The completed settlement remains a durable retry source and the
    // next worker pass will try this match again.
    logger.error({ error, matchId }, 'Football Grid bot governor processing failed');
    appMetrics.footballGridBotGovernorProcessing.add(1, { outcome: 'failed' });
  }
}

export const footballGridSettlementService = {
  async settleMatch(matchId: string): Promise<Map<string, FootballGridRewardResult>> {
    try {
      const rewards = await sql.begin((tx) => settleInTx(tx, matchId)) as Map<string, FootballGridRewardResult>;
      if (rewards.size === 0) return rewards;
      await reservationService.releaseIfSettled(matchId, 'completion');
      appMetrics.footballGridSettlements.add(1, { outcome: 'completed' });
      return rewards;
    } catch (error) {
      logger.error({ error, matchId }, 'Football Grid settlement failed');
      appMetrics.footballGridSettlements.add(1, { outcome: 'failed' });
      await sql`
        UPDATE football_grid_settlement_outbox
           SET status = 'failed', last_error = ${error instanceof Error ? error.message.slice(0, 500) : 'unknown'},
               next_retry_at = now() + interval '5 seconds'
         WHERE match_id = ${matchId} AND status <> 'completed'
      `.catch(() => {});
      return new Map();
    }
  },

  /** Rated contests a settlement could not write (the worker's own pass; also for tests). */
  writeParkedContests,

  start(): void {
    if (workerTimer) return;
    workerTimer = setInterval(() => void processPending().catch((error) => {
      logger.error({ error }, 'Football Grid settlement worker failed');
    }), WORKER_INTERVAL_MS);
    workerTimer.unref?.();
    void processPending().catch(() => {});
  },

  stop(): void {
    if (workerTimer) clearInterval(workerTimer);
    workerTimer = null;
  },
};
