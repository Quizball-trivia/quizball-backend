// COPY of the web's src/features/zone-match/zoneMatch.shootout.ts (one rules implementation; keep byte-identical apart from import paths).
/**
 * The penalty shootout that decides a drawn match, with Ranked 1.0's rules (backend `possession-resolution.ts`):
 * kicks alternate (the side that kicked off shoots first, the other keeps goal), both answer the same question, and the
 * kick is a goal when the shooter is right and the keeper wrong, or both are right and the shooter was faster (more
 * points, see kickPoints). Exactly level is a save, both wrong a miss. Five kicks each, ending early once one side can't catch up; level
 * after that, sudden death in pairs until one scores and the other doesn't — at most SHOOTOUT_SUDDEN_DEATH_PAIRS of
 * them. Still level then, the side that answered right faster across the whole shootout wins. Pure.
 */

import type { ZoneSide as DuelSide } from './zoneMatch.rules.js';

export const SHOOTOUT_KICKS_EACH = 5;
export const SHOOTOUT_SUDDEN_DEATH_PAIRS = 3;
/** Every kick of a shootout that goes the distance; level after it, the faster side takes it (shootoutTiebreak). */
export const SHOOTOUT_MAX_KICKS = (SHOOTOUT_KICKS_EACH + SHOOTOUT_SUDDEN_DEATH_PAIRS) * 2;
/** Ranked 1.0's points: 10 per whole second left (after a short grace), 0 for a wrong answer. */
const GRACE_MS = 500;

export type KickResult = 'goal' | 'saved' | 'missed';

export interface Kick {
  shooter: DuelSide;
  result: KickResult;
  points: Record<DuelSide, number>;
  /** How long each right answer took (null when wrong or not answered): the last tiebreak. */
  timeMs?: Record<DuelSide, number | null>;
}

const other = (side: DuelSide): DuelSide => (side === 'player' ? 'opponent' : 'player');

export function answerPoints(correct: boolean, timeMs: number | null, questionMs: number): number {
  if (!correct || timeMs === null) return 0;
  const clamped = Math.min(Math.max(timeMs, 0), questionMs);
  const remaining = Math.max(0, questionMs - Math.max(0, clamped - GRACE_MS));
  return Math.ceil(remaining / 1000) * 10;
}

/**
 * Both sides' points for a kick from their right answers' times (null: wrong or none). Two right answers inside the
 * same second still differ: the slower one gets a step less, so the numbers always say who was faster.
 */
export function kickPoints(timeMs: Record<DuelSide, number | null>, questionMs: number): Record<DuelSide, number> {
  const points = {
    player: answerPoints(timeMs.player !== null, timeMs.player, questionMs),
    opponent: answerPoints(timeMs.opponent !== null, timeMs.opponent, questionMs),
  };
  if (timeMs.player === null || timeMs.opponent === null || timeMs.player === timeMs.opponent || points.player !== points.opponent) return points;
  const faster: DuelSide = timeMs.player < timeMs.opponent ? 'player' : 'opponent';
  if (points[faster] > 10) points[other(faster)] -= 10;
  else points[faster] += 10;
  return points;
}

/** One kick: who shot, and how it went given both answers' points. */
export function resolveKick(shooter: DuelSide, points: Record<DuelSide, number>, timeMs?: Record<DuelSide, number | null>): Kick {
  const keeper = other(shooter);
  const result: KickResult =
    points[shooter] > points[keeper] ? 'goal' : points[shooter] === 0 && points[keeper] === 0 ? 'missed' : 'saved';
  return timeMs ? { shooter, result, points, timeMs } : { shooter, result, points };
}

/** Who shoots the next kick: the opener, then alternating. */
export function nextShooter(kicks: Kick[], opener: DuelSide): DuelSide {
  return kicks.length % 2 === 0 ? opener : other(opener);
}

export function shootoutGoals(kicks: Kick[]): Record<DuelSide, number> {
  const goals = { player: 0, opponent: 0 };
  for (const kick of kicks) if (kick.result === 'goal') goals[kick.shooter] += 1;
  return goals;
}

/** The winner once it's decided, else null (keep kicking). */
export function shootoutWinner(kicks: Kick[], opener: DuelSide): DuelSide | null {
  const goals = shootoutGoals(kicks);
  const taken = { player: 0, opponent: 0 };
  for (const kick of kicks) taken[kick.shooter] += 1;
  const second = other(opener);
  if (taken[opener] <= SHOOTOUT_KICKS_EACH && taken[second] <= SHOOTOUT_KICKS_EACH) {
    // Regulation: over as soon as one side can't catch up with the kicks it has left.
    const left = { player: SHOOTOUT_KICKS_EACH - taken.player, opponent: SHOOTOUT_KICKS_EACH - taken.opponent };
    if (goals.player > goals.opponent + left.opponent) return 'player';
    if (goals.opponent > goals.player + left.player) return 'opponent';
    return null;
  }
  // Sudden death: decided after a full pair that ends unequal.
  if (taken[opener] !== taken[second]) return null;
  if (goals.player === goals.opponent) return null;
  return goals.player > goals.opponent ? 'player' : 'opponent';
}

/** How a shootout still level after every kick was settled. */
export type ShootoutDecider = 'points' | 'time' | 'coin';

/**
 * A shootout still level after every kick: more points across it (right and fast) wins; level points, the less total
 * time on right answers — only when every right answer's time is known (kicks from before times were kept have none);
 * otherwise null, and the caller tosses the coin.
 */
export function shootoutTiebreak(kicks: Kick[]): { winner: DuelSide; by: Exclude<ShootoutDecider, 'coin'> } | null {
  const points = { player: 0, opponent: 0 };
  const time = { player: 0, opponent: 0 };
  let timed = true;
  for (const kick of kicks) {
    for (const side of ['player', 'opponent'] as const) {
      points[side] += kick.points[side];
      if (kick.points[side] === 0) continue;
      const t = kick.timeMs?.[side];
      if (t === null || t === undefined) timed = false;
      else time[side] += t;
    }
  }
  if (points.player !== points.opponent) return { winner: points.player > points.opponent ? 'player' : 'opponent', by: 'points' };
  if (timed && points.player > 0 && time.player !== time.opponent) return { winner: time.player < time.opponent ? 'player' : 'opponent', by: 'time' };
  return null;
}

export function isSuddenDeath(kicks: Kick[]): boolean {
  return kicks.length >= SHOOTOUT_KICKS_EACH * 2;
}
