import { cellEase, gridFame, nameFootballer } from './football-grid-bot-fame.js';
import { footballGridJudge } from './football-grid-judge.service.js';
import { footballGridBotMiss, rememberFootballGridNames } from './football-grid-bot-miss.js';
import { getFootballGridBoardPlayers } from './football-grid-options.js';
import { footballGridLocalNames, type FootballGridLocalNames } from './football-grid-roster-names.js';
import { config } from '../../core/config.js';
import { appMetrics } from '../../core/metrics.js';
import { applyResolvedAnswer, FOOTBALL_GRID_WIN_LINES, passTurn,
  countWinnableLines,
} from './football-grid.engine.js';
import { parseFootballGridBotStrengthAdjustment } from './football-grid-bot-governor.js';
import { footballGridBotGovernorService } from './football-grid-bot-governor.service.js';
import { footballGridRepo } from './football-grid.repo.js';
import { challengeQuizPossible } from './football-grid-challenge-eligibility.js';
import type { FootballGridState } from './football-grid.types.js';

const TIER_ORDER = [
  'Academy', 'Youth Prospect', 'Reserve', 'Bench', 'Rotation', 'Starting11',
  'Key Player', 'Captain', 'World-Class', 'Legend', 'GOAT',
] as const;

function seededUnit(seed: number, turnNumber: number, salt: number): number {
  let value = (seed ^ Math.imul(turnNumber + 1, 0x9e3779b1) ^ salt) >>> 0;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return (value >>> 0) / 0x1_0000_0000;
}

/**
 * The same draw with its bits mixed. `seededUnit` only XORs the salt and the turn in, so its draws for one match hang
 * together: a bot that went for the winning cell nearly always missed it, and one that missed was right two turns later.
 */
function mixedUnit(seed: number, turnNumber: number, salt: number): number {
  let value = Math.imul(seed ^ salt, 0x9e3779b1) ^ Math.imul(turnNumber + 1, 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
  value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
  return ((value ^ (value >>> 16)) >>> 0) / 0x1_0000_0000;
}

const unitOf = (policy: FootballGridBotTierPolicy | undefined) => (policy?.independentDraws ? mixedUnit : seededUnit);
/** One draw (0..1) of a match's bot under its policy. */
export const footballGridBotDraw = (policy: FootballGridBotTierPolicy, seed: number, turnNumber: number, salt: number): number => unitOf(policy)(seed, turnNumber, salt);

function tierIndex(tier: string): number {
  const index = TIER_ORDER.indexOf(tier as typeof TIER_ORDER[number]);
  return index < 0 ? 2 : index;
}

export interface FootballGridBotTierPolicy {
  accuracy: number;
  tacticalOptimality: number;
  passOnMiss: number;
  minDelayMs: number;
  maxDelayMs: number;
  /** Rated games: every decision has a draw of its own (the older policies keep theirs, their strength was set with it). */
  independentDraws?: true;
}

export function footballGridBotTierPolicy(tier: string): FootballGridBotTierPolicy {
  const skill = tierIndex(tier) / (TIER_ORDER.length - 1);
  return {
    accuracy: Math.min(0.94, 0.46 + tierIndex(tier) * 0.048),
    tacticalOptimality: 0.48 + skill * 0.50,
    passOnMiss: 0.34 - skill * 0.25,
    minDelayMs: Math.round(3_500 - skill * 1_000),
    maxDelayMs: Math.round(14_000 - skill * 8_500),
  };
}

export function footballGridBotTierPolicyV2(tier: string): FootballGridBotTierPolicy {
  const index = tierIndex(tier);
  const skill = index / (TIER_ORDER.length - 1);
  return {
    accuracy: Number((0.42 + index * 0.04).toFixed(2)),
    tacticalOptimality: Number((0.45 + index * 0.04).toFixed(2)),
    passOnMiss: Number((0.38 - index * 0.02).toFixed(2)),
    minDelayMs: Math.round(7_000 - skill * 2_500),
    maxDelayMs: Math.round(16_000 - skill * 5_000),
  };
}

/** The policy of rated queue games. (Retuned in place, not under a new version: a server of the build before would refuse to play its turns during a deploy.) */
export const RATED_GRID_BOT = { modelVersion: 2, configVersion: 2 } as const;
const isRatedGridBot = (modelVersion: number, configVersion: number): boolean => (
  modelVersion === RATED_GRID_BOT.modelVersion && configVersion === RATED_GRID_BOT.configVersion
);

/**
 * How often each tier (Academy to GOAT) is right on an ordinary cell, and how often it sees the winning or blocking
 * one. Set by playing series against people as they play here (production 2026-12-22, 16,800 turns: right on 76% of
 * ordinary cells at 1000 Elo, the winning or blocking cell seen in 86%), so that a bot wins about as often as its Elo says.
 */
const RATED_ACCURACY = [0.47, 0.55, 0.615, 0.695, 0.77, 0.84, 0.9, 0.94, 0.96, 0.97, 0.98] as const;
const RATED_TACTICS = [0.78, 0.8, 0.82, 0.85, 0.87, 0.9, 0.93, 0.95, 0.97, 0.98, 0.99] as const;

function footballGridBotTierPolicyRated(tier: string): FootballGridBotTierPolicy {
  const index = tierIndex(tier);
  return {
    ...footballGridBotTierPolicyV2(tier),
    accuracy: RATED_ACCURACY[index],
    tacticalOptimality: RATED_TACTICS[index],
    independentDraws: true,
  };
}

export function footballGridBotTierPolicyForVersion(
  modelVersion: number,
  configVersion: number,
  tier: string,
): FootballGridBotTierPolicy {
  // Version 1 is intentionally an immutable dispatch branch. New deployments
  // must add a new branch rather than changing the coefficients used by live
  // or replayed v1 matches.
  if (modelVersion === 1 && configVersion === 1) return footballGridBotTierPolicy(tier);
  if (modelVersion === 2 && configVersion === 1) return footballGridBotTierPolicyV2(tier);
  if (isRatedGridBot(modelVersion, configVersion)) return footballGridBotTierPolicyRated(tier);
  throw new Error(`Unsupported Football Grid bot policy ${modelVersion}/${configVersion}`);
}

export function footballGridBotScarcityMultiplier(
  modelVersion: number,
  configVersion: number,
  chosenCellUnusedAnswerCount: number,
): number {
  if (modelVersion === 1 && configVersion === 1) return 1;
  if (modelVersion !== 2 || (configVersion !== 1 && !isRatedGridBot(modelVersion, configVersion))) {
    throw new Error(`Unsupported Football Grid bot policy ${modelVersion}/${configVersion}`);
  }
  if (chosenCellUnusedAnswerCount <= 9) return 0.85;
  if (chosenCellUnusedAnswerCount <= 14) return 0.92;
  return 1;
}

export type FootballGridBotDifficulty = 'easy' | 'adaptive';

// Ceilings for FOOTBALL_GRID_BOT_DIFFICULTY=easy. The tier model still picks
// the bot and its delays; only knowledge and tactics are capped so a casual
// player wins more often than not.
export const FOOTBALL_GRID_EASY_BOT_CAPS = Object.freeze({
  accuracy: 0.38,
  tacticalOptimality: 0.45,
  passOnMiss: 0.5,
});

export function footballGridBotDifficulty(): FootballGridBotDifficulty {
  return config.FOOTBALL_GRID_BOT_DIFFICULTY;
}

export function applyFootballGridBotDifficulty(
  policy: FootballGridBotTierPolicy,
  difficulty: FootballGridBotDifficulty,
): FootballGridBotTierPolicy {
  if (difficulty !== 'easy') return policy;
  return {
    ...policy,
    accuracy: Math.min(policy.accuracy, FOOTBALL_GRID_EASY_BOT_CAPS.accuracy),
    tacticalOptimality: Math.min(policy.tacticalOptimality, FOOTBALL_GRID_EASY_BOT_CAPS.tacticalOptimality),
    passOnMiss: Math.max(policy.passOnMiss, FOOTBALL_GRID_EASY_BOT_CAPS.passOnMiss),
  };
}

/** How much a cell's ease moves the odds of a right answer (people's rated turns, production 2026-12-22). */
const EASE_COUNTS = 0.6;

export function footballGridBotEffectiveAccuracy(input: {
  modelVersion: number;
  configVersion: number;
  tier: string;
  strengthAdjustment: number;
  chosenCellUnusedAnswerCount: number;
  difficulty?: FootballGridBotDifficulty;
  /** How much easier than an ordinary cell the chosen one is (rated bots, once it is known): replaces the answer count. */
  ease?: number;
}): { baseAccuracy: number; scarcityMultiplier: number; effectiveAccuracy: number } {
  const policy = footballGridBotTierPolicyForVersion(
    input.modelVersion,
    input.configVersion,
    input.tier,
  );
  const cap = input.difficulty === 'easy' ? FOOTBALL_GRID_EASY_BOT_CAPS.accuracy : 1;
  if (input.modelVersion === 1 && input.configVersion === 1) {
    const effectiveAccuracy = Math.min(cap, policy.accuracy);
    return { baseAccuracy: policy.accuracy, scarcityMultiplier: 1, effectiveAccuracy };
  }
  const strengthAdjustment = parseFootballGridBotStrengthAdjustment(
    input.strengthAdjustment,
    { required: true },
  );
  const scarcityMultiplier = footballGridBotScarcityMultiplier(
    input.modelVersion,
    input.configVersion,
    input.chosenCellUnusedAnswerCount,
  );
  if (input.chosenCellUnusedAnswerCount <= 0) {
    return { baseAccuracy: policy.accuracy, scarcityMultiplier, effectiveAccuracy: 0 };
  }
  if (input.ease !== undefined && isRatedGridBot(input.modelVersion, input.configVersion)) {
    const odds = (policy.accuracy / (1 - policy.accuracy)) * Math.exp(EASE_COUNTS * input.ease);
    return { baseAccuracy: policy.accuracy, scarcityMultiplier: 1, effectiveAccuracy: Math.min(0.98, odds / (1 + odds)) };
  }
  // The governor trims the tier baseline first; cell scarcity then makes the
  // selected intersection no easier. Final clamp is the invariant that no
  // modifier may ever strengthen a bot above its tier's safe v2 baseline.
  const effectiveAccuracy = Math.min(
    cap,
    policy.accuracy,
    Math.max(0, policy.accuracy + strengthAdjustment) * scarcityMultiplier,
  );
  return { baseAccuracy: policy.accuracy, scarcityMultiplier, effectiveAccuracy };
}

export function footballGridBotRecognizableCandidates(
  modelVersion: number,
  configVersion: number,
  orderedCandidateIds: string[],
): string[] {
  if (modelVersion === 1 && configVersion === 1) return orderedCandidateIds;
  if ((modelVersion === 2 && configVersion === 1) || isRatedGridBot(modelVersion, configVersion)) return orderedCandidateIds.slice(0, 5);
  throw new Error(`Unsupported Football Grid bot policy ${modelVersion}/${configVersion}`);
}

export function footballGridBotAccuracy(tier: string): number {
  return footballGridBotTierPolicy(tier).accuracy;
}

export function footballGridBotDelayMs(tier: string, seed: number, turnNumber: number): number {
  const policy = footballGridBotTierPolicy(tier);
  return Math.round(
    policy.minDelayMs
      + seededUnit(seed, turnNumber, 0x51f15e) * Math.max(500, policy.maxDelayMs - policy.minDelayMs),
  );
}

export function footballGridBotActionIsOnTime(nowMs: number, deadlineAt: string | null): boolean {
  const deadlineMs = Date.parse(deadlineAt ?? '');
  return Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs <= deadlineMs;
}

function scarcityBucket(candidateCount: number): 'scarce_0_9' | 'limited_10_14' | 'broad_15_plus' {
  if (candidateCount <= 9) return 'scarce_0_9';
  if (candidateCount <= 14) return 'limited_10_14';
  return 'broad_15_plus';
}

function completingCell(state: FootballGridState, userId: string): number | null {
  const occupied = new Map(state.claims.map((claim) => [claim.cellIndex, claim.claimantUserId]));
  for (const line of FOOTBALL_GRID_WIN_LINES) {
    const mine = line.filter((cell) => occupied.get(cell) === userId);
    const open = line.filter((cell) => !occupied.has(cell));
    if (mine.length === 2 && open.length === 1) return open[0];
  }
  return null;
}

export function chooseFootballGridBotCell(
  state: FootballGridState,
  botUserId: string,
  seed: number,
  tier = 'Reserve',
  pinnedPolicy?: FootballGridBotTierPolicy,
  /** How easy each open cell is for people (a rated bot): it goes where it has an answer, as they do. */
  ease?: (cell: number) => number,
): number {
  const unit = unitOf(pinnedPolicy);
  const open = [4, 0, 2, 6, 8, 1, 3, 5, 7].filter(
    (cell) => !state.claims.some((claim) => claim.cellIndex === cell),
  );
  if (ease) {
    const place = (cell: number) => (cell === 4 ? 0.5 : cell % 2 === 0 ? 0.25 : 0);
    const appeal = new Map(open.map((cell) => [cell, ease(cell) + place(cell) + 0.8 * unit(seed, state.turnNumber * 9 + cell, 0x3ad8f1)]));
    open.sort((a, b) => appeal.get(b)! - appeal.get(a)!);
  }
  if (unit(seed, state.turnNumber, 0x44aa91) <= (pinnedPolicy ?? footballGridBotTierPolicy(tier)).tacticalOptimality) {
    const win = completingCell(state, botUserId);
    if (win !== null) return win;
    const opponent = state.players.find((player) => player.userId !== botUserId)!;
    const block = completingCell(state, opponent.userId);
    if (block !== null) return block;
    return open[0] ?? 0;
  }
  // (Somebody who misses the winning or blocking cell still plays one it fancies.)
  const among = ease ? Math.min(3, open.length) : open.length;
  return open[Math.floor(unit(seed, state.turnNumber, 0x72d5c3) * among)] ?? 0;
}

/**
 * Draw policy: a bot takes a draw when it cannot win, or when the human is
 * ahead on open lines; with equal chances it settles once the board is late
 * (easy bots settle earlier). It never accepts while it is the only side that
 * can still win.
 */
export function footballGridBotShouldAcceptDraw(
  state: FootballGridState,
  botUserId: string,
  difficulty: FootballGridBotDifficulty,
): boolean {
  const opponent = state.players.find((player) => player.userId !== botUserId);
  const botLines = countWinnableLines(state.claims, botUserId);
  if (botLines === 0) return true;
  const opponentLines = opponent ? countWinnableLines(state.claims, opponent.userId) : 0;
  if (opponentLines === 0) return false;
  if (opponentLines > botLines) return true;
  if (opponentLines < botLines) return false;
  const lateBoardClaims = difficulty === 'easy' ? 4 : 6;
  return state.claims.length >= lateBoardClaims;
}

export const footballGridBotService = {
  /** A bot takes a draw only once it has no winnable line left; otherwise it plays on. */
  shouldAcceptDraw(
    state: FootballGridState,
    botUserId: string,
    difficulty: FootballGridBotDifficulty = footballGridBotDifficulty(),
  ): boolean {
    return footballGridBotShouldAcceptDraw(state, botUserId, difficulty);
  },

  async getSchedule(matchId: string, state: FootballGridState): Promise<{
    delayMs: number;
    expectedStateVersion: number;
    turnNumber: number;
  } | null> {
    if (state.phase !== 'turn' || !state.currentPlayerUserId) return null;
    const actor = state.players.find((player) => player.userId === state.currentPlayerUserId);
    if (!actor?.isBot) return null;
    const runtime = await footballGridRepo.getBotRuntime(matchId);
    if (!runtime || runtime.botUserId !== actor.userId) return null;
    const policy = footballGridBotTierPolicyForVersion(runtime.modelVersion, runtime.configVersion, runtime.botTier);
    return {
      delayMs: Math.round(
        policy.minDelayMs
          + unitOf(policy)(runtime.rngSeed, state.turnNumber, 0x51f15e)
            * Math.max(500, policy.maxDelayMs - policy.minDelayMs),
      ),
      expectedStateVersion: state.stateVersion,
      turnNumber: state.turnNumber,
    };
  },

  async performTurn(input: {
    matchId: string;
    expectedStateVersion: number;
    turnNumber: number;
  }): Promise<{
    state: FootballGridState;
    changed: boolean;
    actorUserId: string | null;
    cellIndex: number | null;
    outcome: 'correct' | 'wrong' | 'pass' | null;
    resolvedPlayerId: string | null;
    /** With 'wrong': the footballer the miss names, shown to the rival like a person's. */
    attempted?: { name: string } & FootballGridLocalNames;
  }> {
    const runtime = await footballGridRepo.getBotRuntime(input.matchId);
    if (!runtime) throw new Error('Football Grid bot runtime is missing');
    // A versioned match's cells are read before the transaction: no second pool connection while it holds the lock.
    const pin = await footballGridRepo.getMatchJudgePin(input.matchId);
    const judged = pin?.judgeVersionId ? await footballGridJudge.getJudgedBoard(pin.boardId, pin.judgeVersionId) : null;
    // What a miss can name: the version's cells, or the board's own list (kept in memory per board). Never worth a turn.
    const boardPlayers = judged?.boardPlayers ?? (pin ? await getFootballGridBoardPlayers(pin.boardId).catch(() => null) : null);
    const execution = await footballGridRepo.runInTransaction(async (tx) => {
      const previous = await footballGridRepo.loadStateForUpdate(tx, input.matchId);
      if (!previous) throw new Error('Football Grid match not found');
      if (
        previous.phase !== 'turn'
        || previous.currentPlayerUserId !== runtime.botUserId
        || previous.stateVersion !== input.expectedStateVersion
        || previous.turnNumber !== input.turnNumber
      ) {
        return {
          result: {
            state: previous,
            changed: false,
            actorUserId: null,
            cellIndex: null,
            outcome: null,
            resolvedPlayerId: null,
          },
          telemetry: null,
        };
      }
      const nowMs = await footballGridRepo.databaseNowMs(tx);
      // A delayed bot callback is never allowed to steal the match-row lock
      // after the advertised turn cutoff. The phase-deadline reconciler owns
      // timeout advancement in that case.
      if (!footballGridBotActionIsOnTime(
        nowMs,
        previous.turnDeadlineAt ?? previous.phaseDeadlineAt,
      )) {
        return {
          result: {
            state: previous,
            changed: false,
            actorUserId: null,
            cellIndex: null,
            outcome: null,
            resolvedPlayerId: null,
          },
          telemetry: null,
        };
      }
      // A rated bot's rating is its strength: the easy setting is for unrated games.
      const difficulty = isRatedGridBot(runtime.modelVersion, runtime.configVersion) ? 'adaptive' : footballGridBotDifficulty();
      const policy = applyFootballGridBotDifficulty(
        footballGridBotTierPolicyForVersion(runtime.modelVersion, runtime.configVersion, runtime.botTier),
        difficulty,
      );
      const openCells = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((cell) => !previous.claims.some((claim) => claim.cellIndex === cell));
      const known = isRatedGridBot(runtime.modelVersion, runtime.configVersion) ? gridFame() : null;
      let answers = known ? await footballGridRepo.getUnusedAnswersForCellsInTx(tx, input.matchId, openCells, judged) : null;
      const ease = known ? (cell: number) => cellEase(known, answers?.get(cell) ?? []) : undefined;
      const cellIndex = chooseFootballGridBotCell(
        previous,
        runtime.botUserId,
        runtime.rngSeed,
        runtime.botTier,
        policy,
        ease,
      );
      answers ??= await footballGridRepo.getUnusedAnswersForCellsInTx(tx, input.matchId, [cellIndex], judged);
      const candidates = answers.get(cellIndex) ?? [];
      const recognizableCandidates = footballGridBotRecognizableCandidates(
        runtime.modelVersion,
        runtime.configVersion,
        candidates,
      );
      const accuracy = footballGridBotEffectiveAccuracy({
        modelVersion: runtime.modelVersion,
        configVersion: runtime.configVersion,
        tier: runtime.botTier,
        strengthAdjustment: runtime.strengthAdjustment,
        chosenCellUnusedAnswerCount: candidates.length,
        difficulty,
        ease: ease?.(cellIndex),
      });
      const unit = unitOf(policy);
      const accurate = recognizableCandidates.length > 0
        && unit(runtime.rngSeed, previous.turnNumber, 0x19660d) <= accuracy.effectiveAccuracy;
      const footballPlayerId = accurate
        ? (known && nameFootballer(known, candidates, tierIndex(runtime.botTier) / (TIER_ORDER.length - 1), unit(runtime.rngSeed, previous.turnNumber, 0x3c6ef3)))
          ?? recognizableCandidates[Math.floor(
            unit(runtime.rngSeed, previous.turnNumber, 0x3c6ef3) * recognizableCandidates.length,
          )]
        : null;
      const passes = !accurate
        && unit(runtime.rngSeed, previous.turnNumber, 0xa53c9e) <= policy.passOnMiss;
      const next = passes
        ? passTurn(previous, runtime.botUserId, previous.stateVersion, nowMs)
        : applyResolvedAnswer(previous, {
            userId: runtime.botUserId,
            expectedStateVersion: previous.stateVersion,
            cellIndex,
            outcome: accurate ? 'correct' : 'wrong',
            footballPlayerId,
            nowMs,
            challengeable: await challengeQuizPossible(tx, previous.board, cellIndex, { outcome: accurate ? 'correct' : 'wrong', playerId: footballPlayerId }),
          });
      await footballGridRepo.persistStateInTx(tx, previous, next, {
        eventType: accurate ? 'bot_cell_claimed' : passes ? 'bot_passed' : 'bot_wrong_answer',
        eventPayload: {
          actorUserId: runtime.botUserId,
          cellIndex,
          modelVersion: runtime.modelVersion,
          configVersion: runtime.configVersion,
        },
        ...(accurate && footballPlayerId ? {
          acceptedClaim: {
            cellIndex,
            footballPlayerId,
            claimantUserId: runtime.botUserId,
            turnNumber: previous.turnNumber,
            aliasId: null,
            locale: 'en' as const,
          },
        } : {}),
      });
      const outcome: 'correct' | 'wrong' | 'pass' = accurate ? 'correct' : passes ? 'pass' : 'wrong';
      if (boardPlayers) rememberFootballGridNames(boardPlayers);
      const missed = outcome === 'wrong' && boardPlayers
        ? footballGridBotMiss({ cellIndex, boardPlayers, claims: previous.claims, unit: unit(runtime.rngSeed, previous.turnNumber, 0x7f4a7c) })
        : null;
      if (runtime.modelVersion === 2 && runtime.configVersion === 1) {
        await footballGridBotGovernorService.recordActionInTx(tx, {
          matchId: input.matchId,
          turnNumber: previous.turnNumber,
          botUserId: runtime.botUserId,
          cellIndex,
          outcome,
          modelVersion: runtime.modelVersion,
          configVersion: runtime.configVersion,
          botTier: runtime.botTier,
          baseAccuracy: accuracy.baseAccuracy,
          scarcityMultiplier: accuracy.scarcityMultiplier,
          effectiveAccuracy: accuracy.effectiveAccuracy,
          tacticalOptimality: policy.tacticalOptimality,
          passOnMiss: policy.passOnMiss,
          candidateCount: candidates.length,
          recognizablePoolSize: recognizableCandidates.length,
          pinnedStrengthAdjustment: runtime.strengthAdjustment,
        });
      }
      return {
        result: {
          state: next,
          changed: true,
          actorUserId: runtime.botUserId,
          cellIndex,
          outcome,
          resolvedPlayerId: accurate ? footballPlayerId : null,
          ...(missed ? { attempted: { name: missed.name, ...footballGridLocalNames(missed.playerId, missed) } } : {}),
        },
        telemetry: {
          tier: runtime.botTier,
          modelVersion: runtime.modelVersion,
          outcome,
          candidateCount: candidates.length,
        },
      };
    });
    if (execution.telemetry) {
      appMetrics.footballGridBotActions.add(1, {
        tier: execution.telemetry.tier,
        model_version: String(execution.telemetry.modelVersion),
        outcome: execution.telemetry.outcome,
        scarcity_bucket: scarcityBucket(execution.telemetry.candidateCount),
      });
    }
    return execution.result;
  },
};
