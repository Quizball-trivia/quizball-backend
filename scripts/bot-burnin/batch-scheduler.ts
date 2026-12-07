/**
 * Fixture plan for ONE staged roster batch (localized bots). Unlike the global engine, nobody is seeded onto the
 * Season-2 ladder: every bot starts where a real player starts (450 RP, unplaced) and climbs through the real formula,
 * placement included. How far it got depends on how long it has "been playing":
 *
 *   - depth by cohort: new 0-8 matches, regular 20-80, veteran 100-250 (capped by days since joining x daily cap);
 *   - fixtures fall on the bot's play days only, spread from its join date to the season end, with one play day in
 *     the final week so an active-looking profile has a recent match;
 *   - each fixture sits inside the bot's own local window (schedule.tz), so a Brazilian's history is Brazilian
 *     evenings, not Tbilisi ones.
 *
 * The plan is a pure function of its inputs; pairing is the chronological greedy of scheduler.ts (fixtures come out
 * in start order, so the writer's projected-RP equality check holds), with the same hard ceiling below humans.
 */
import { computeSeasonRpDelta } from '../../src/modules/ranked/season-rp-formula.js';
import type { BotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import { fixtureContentDigest, fixtureMatchIdFromDigest } from './manifest.js';
import { deriveSeed, makeRng, type Rng } from './rng.js';
import { MAX_WIN_DELTA } from './scheduler.js';
import { simulateLiveShapedFixture } from './live-shape.js';
import { winProbability } from './simulator.js';
import type { PlannedFixture } from './types.js';

export type Cohort = 'new' | 'regular' | 'veteran';

export interface BatchBot {
  userId: string;
  nickname: string;
  baseSkill: number;
  dailyCap: number;
  cohort: Cohort;
  joinedAt: Date;
  tz: string;
  /** Local hours; endHour > 24 wraps past midnight. */
  startHour: number;
  endHour: number;
  sessionLength: [number, number];
}

export interface BatchBotOutcome {
  userId: string;
  nickname: string;
  cohort: Cohort;
  baseSkill: number;
  targetDepth: number;
  /** NaN when the bot has too few matches to be steered. */
  targetRp: number;
  played: number;
  wins: number;
  rp: number;
  placementStatus: 'unplaced' | 'in_progress' | 'placed';
  lastPlayedAt: Date | null;
}

export const COHORT_DEPTH: Record<Cohort, [number, number]> = { new: [0, 8], regular: [10, 60], veteran: [80, 250] };
const PLACEMENT_MATCHES = 3;
const START_RP = 450;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_FIXTURE_MS = 7 * 60 * 1000;
const SESSION_REST_MS = 90 * 60 * 1000;
const RECENT_OPPONENTS = 5;
const MIN_ACCURACY_CAP = 0.5;
const RETRY_NUDGE_MS = 37 * 60 * 1000;

interface State extends BatchBot {
  rng: Rng;
  targetDepth: number;
  targetRp: number;
  remaining: number;
  playDays: number[];
  playDaySet: Set<number>;
  /** The play day in the final week; the last planned match waits for it so the profile looks recently active. */
  finalDay: number | null;
  perDay: Map<number, number>;
  freeAt: number;
  sessionCount: number;
  sessionMax: number;
  sessionLastEnd: number;
  recent: string[];
  rp: number;
  placementPlayed: number;
  placementStatus: 'unplaced' | 'in_progress' | 'placed';
  streak: number;
  played: number;
  wins: number;
  lastPlayedAt: number | null;
  slot: number | null;
}

/**
 * UTC offset of a zone at an instant, in ms, sampled once per UTC hour. Zones switch DST on an hour boundary, so this
 * is exact; a per-day sample put a Santiago fixture an hour outside its window on the night Chile changed clocks.
 */
type Offset = (tz: string, atMs: number) => number;
type LocalWindow = { tz: string; startHour: number; endHour: number };

/** Play-day index: the local date the window opened on, so a session past midnight stays on its day. */
export function playDay(offset: Offset, w: LocalWindow, t: number): number {
  return Math.floor((t + offset(w.tz, t) - w.startHour * HOUR_MS) / DAY_MS);
}

/**
 * The instants local day d's window opens and closes: local wall time → UTC, re-resolved once for a DST-day offset.
 * It closes at the local end hour, not a fixed span after opening, so a DST switch inside the window moves the close.
 */
export function windowBounds(offset: Offset, w: LocalWindow, d: number): { start: number; end: number } {
  const toUtc = (local: number) => local - offset(w.tz, local - offset(w.tz, local));
  return {
    start: toUtc(d * DAY_MS + w.startHour * HOUR_MS),
    end: toUtc(d * DAY_MS + (w.startHour + Math.max(1, w.endHour - w.startHour)) * HOUR_MS),
  };
}

export function offsetResolver(): (tz: string, atMs: number) => number {
  const cache = new Map<string, number>();
  const formatters = new Map<string, Intl.DateTimeFormat>();
  return (tz, atMs) => {
    const hour = Math.floor(atMs / HOUR_MS);
    const key = `${tz}|${hour}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let f = formatters.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
      formatters.set(tz, f);
    }
    const at = hour * HOUR_MS + 30 * 60_000;
    const parts = f.formatToParts(new Date(at));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    const offset = local - at;
    cache.set(key, offset);
    return offset;
  };
}

export function buildBatchSchedule(opts: {
  bots: BatchBot[];
  params: BotModelParams;
  seed: number;
  /** Nothing before this (the current ranked season's start). */
  seasonStart: Date;
  /** The plan's horizon: no fixture ends after it. */
  seasonEnd: Date;
  ceilingRp: number;
  /** RP at percentiles 0..100 of real players' placed ranked seats (measure-ladder.ts). */
  ladder: readonly number[];
  categoryIds: string[];
  manifestHash: string;
}): { fixtures: PlannedFixture[]; outcomes: BatchBotOutcome[] } {
  const { params, seed, ceilingRp, categoryIds, manifestHash } = opts;
  // The schema allows any cap in [0, 1]; under about a coin flip per question the live-shaped matches cannot be drawn
  // (every scorecard is redrawn until the fallback). The shipped calibration carries 0.93.
  if (!(params.clamps.finalProbCap >= MIN_ACCURACY_CAP)) {
    throw new Error(`params.clamps.finalProbCap ${params.clamps.finalProbCap} is under ${MIN_ACCURACY_CAP}; refusing to plan.`);
  }
  const endMs = opts.seasonEnd.getTime();
  const offset = offsetResolver();
  const windowMs = (b: State) => Math.max(1, b.endHour - b.startHour) * HOUR_MS;
  const dayKey = (b: State, t: number) => playDay(offset, b, t);
  const windowStart = (b: State, d: number) => windowBounds(offset, b, d).start;
  const windowEnd = (b: State, d: number) => windowBounds(offset, b, d).end;

  const states: State[] = [...opts.bots]
    .sort((a, b) => (a.userId < b.userId ? -1 : 1))
    .map((bot) => {
      const rng = makeRng(deriveSeed(seed, bot.userId));
      const from = Math.max(bot.joinedAt.getTime(), opts.seasonStart.getTime());
      const [lo, hi] = COHORT_DEPTH[bot.cohort];
      const perDayTarget = Math.max(1, Math.min(bot.dailyCap, Math.round(bot.dailyCap * 0.7)));
      const proto = { ...bot } as State;
      const firstDay = dayKey(proto, from) + 1;
      const lastDay = dayKey(proto, endMs - windowMs(proto) - MAX_FIXTURE_MS);
      const days = Math.max(0, lastDay - firstDay + 1);
      const targetDepth = Math.min(rng.int(lo, hi), days * bot.dailyCap);
      const dayCount = Math.min(days, Math.ceil(targetDepth / perDayTarget));
      const pool = Array.from({ length: days }, (_, i) => firstDay + i);
      const chosen = new Set<number>();
      let finalDay: number | null = null;
      if (dayCount > 0) {
        // Days whose window opens in the last 7 days before the horizon (the last 7 pool days can start earlier).
        const lastWeek = pool.filter((d) => windowStart(proto, d) >= endMs - 7 * DAY_MS);
        const recent = lastWeek.length > 0 ? lastWeek : pool.slice(-1);
        finalDay = recent[Math.floor(rng.next() * recent.length)]!;
        chosen.add(finalDay);
      }
      while (chosen.size < dayCount) chosen.add(pool[Math.floor(rng.next() * pool.length)]!);
      const playDays = [...chosen].sort((a, b) => a - b);
      return {
        ...bot,
        rng,
        targetDepth,
        targetRp: START_RP,
        remaining: targetDepth,
        playDays,
        playDaySet: new Set(playDays),
        finalDay,
        perDay: new Map(),
        freeAt: from,
        sessionCount: 0,
        sessionMax: Math.max(1, bot.sessionLength[1]),
        sessionLastEnd: Number.NEGATIVE_INFINITY,
        recent: [],
        rp: START_RP,
        placementPlayed: 0,
        placementStatus: 'unplaced',
        streak: 0,
        played: 0,
        wins: 0,
        lastPlayedAt: null,
        slot: null,
      };
    });

  const inWindow = (b: State, t: number) => {
    const d = dayKey(b, t);
    return t >= windowStart(b, d) && t + MAX_FIXTURE_MS <= windowEnd(b, d) && t + MAX_FIXTURE_MS <= endMs;
  };
  const sessionSpent = (b: State, t: number) => t - b.sessionLastEnd <= SESSION_REST_MS && b.sessionCount >= b.sessionMax;

  /** Earliest instant >= freeAt the bot could start a fixture, or null if none is left before the horizon. */
  const nextSlot = (b: State): number | null => {
    if (b.remaining <= 0) return null;
    let t = b.freeAt;
    for (let guard = 0; guard < 10_000 && t < endMs; guard++) {
      const d = dayKey(b, t);
      const holdingLast = b.remaining === 1 && b.finalDay !== null && d < b.finalDay;
      if (holdingLast || !b.playDaySet.has(d) || (b.perDay.get(d) ?? 0) >= b.dailyCap || !inWindow(b, t)) {
        const next = holdingLast ? b.finalDay! : b.playDays.find((p) => p > d);
        if (next === undefined) return null;
        const start = windowStart(b, next);
        // Around a DST switch the day boundary can sit an hour off; step past it instead of looping.
        // Players drift in during their window rather than all logging on the minute it opens.
        t = start > t ? start + Math.floor(b.rng.next() * Math.min(windowMs(b) / 2, 3 * HOUR_MS)) : t + 15 * 60_000;
        continue;
      }
      if (sessionSpent(b, t)) {
        t = b.sessionLastEnd + SESSION_REST_MS + 60_000;
        continue;
      }
      return t;
    }
    return null;
  };
  /** `anyDay`: a partner for someone's final-week match may play off its own play days. */
  const admissibleAt = (b: State, t: number, anyDay = false) => {
    if (b.remaining <= 0 || b.freeAt > t) return false;
    const d = dayKey(b, t);
    if (b.remaining === 1 && b.finalDay !== null && d < b.finalDay) return false;
    return (anyDay || b.playDaySet.has(d)) && (b.perDay.get(d) ?? 0) < b.dailyCap && inWindow(b, t) && !sessionSpent(b, t);
  };

  assignTargets(states, opts.ladder, ceilingRp, seed);
  for (const s of states) s.slot = nextSlot(s);
  const pairRng = makeRng(deriveSeed(seed, 'batch-pairing'));
  const fixtures: PlannedFixture[] = [];

  for (;;) {
    let bot: State | null = null;
    for (const s of states) {
      if (s.slot === null) continue;
      if (!bot || s.slot < bot.slot! || (s.slot === bot.slot && s.userId < bot.userId)) bot = s;
    }
    if (!bot) break;
    const at = bot.slot!;
    const botUnsafe = bot.rp + MAX_WIN_DELTA > ceilingRp;
    const finalMatch = bot.finalDay !== null && dayKey(bot, at) >= bot.finalDay;
    const candidates = states.filter((o) => o !== bot && admissibleAt(o, at, finalMatch)
      && !bot!.recent.includes(o.userId) && !o.recent.includes(bot!.userId)
      && !(botUnsafe && o.rp + MAX_WIN_DELTA > ceilingRp));
    if (candidates.length === 0) {
      bot.freeAt = at + RETRY_NUDGE_MS;
      bot.slot = nextSlot(bot);
      continue;
    }
    // Nearest RP first, but a partner whose target pulls the other way lets one climb while the other drops; two
    // bots that both need to lose would otherwise just trade the +50/-25 coin flip upward.
    const cost = (o: State) => Math.abs(o.rp - bot!.rp) / RP_GAP_SCALE - COMPLEMENT_WEIGHT * Math.abs(need(bot!) - need(o));
    candidates.sort((x, y) => cost(x) - cost(y) || (x.userId < y.userId ? -1 : 1));
    const opp = bot.rng.pick(candidates.slice(0, 4));

    const aSafe = bot.rp + MAX_WIN_DELTA <= ceilingRp;
    const bSafe = opp.rp + MAX_WIN_DELTA <= ceilingRp;
    const forceA = !aSafe && bSafe ? false : aSafe && !bSafe ? true : !aSafe && !bSafe ? bot.rp <= opp.rp
      : pairRng.bernoulli(steeredWinProbability(bot, opp, winProbability(bot.baseSkill, opp.baseSkill, params)));
    const sim = simulateLiveShapedFixture(bot.baseSkill, opp.baseSkill, params, pairRng, forceA);
    const startedAt = new Date(at);
    const endedAt = new Date(at + pairRng.int(3, 7) * 60_000);
    const winnerUserId = sim.winnerIsA ? bot.userId : opp.userId;
    const key = fixtureContentDigest(manifestHash, {
      botAUserId: bot.userId, botBUserId: opp.userId, startedAt, endedAt, winnerUserId,
      decision: sim.decision, scoreA: sim.scoreA, scoreB: sim.scoreB, questionsPlayed: sim.questionsPlayed,
    });
    const isPlacementContext = bot.placementStatus !== 'placed' || opp.placementStatus !== 'placed';
    const marginA = sim.scoreA.goals - sim.scoreB.goals;
    const aWeaker = opp.rp > bot.rp;
    const bWeaker = bot.rp > opp.rp;
    settle(bot, sim.winnerIsA, sim.decision, marginA, aWeaker);
    settle(opp, !sim.winnerIsA, sim.decision, -marginA, bWeaker);
    fixtures.push({
      key, matchId: fixtureMatchIdFromDigest(key), ordinal: fixtures.length,
      botAUserId: bot.userId, botBUserId: opp.userId, startedAt, endedAt, winnerUserId, decision: sim.decision,
      isPlacementContext, scoreA: sim.scoreA, scoreB: sim.scoreB,
      ...(sim.questionsPlayed !== undefined ? { questionsPlayed: sim.questionsPlayed } : {}),
      categoryAId: pairRng.pick(categoryIds), categoryBId: pairRng.pick(categoryIds),
      projectedRpA: bot.rp, projectedRpB: opp.rp, projectionChecked: true,
    });

    const gap = (8 + pairRng.int(0, 12)) * 60_000;
    for (const [s, other] of [[bot, opp], [opp, bot]] as const) {
      const d = dayKey(s, at);
      s.perDay.set(d, (s.perDay.get(d) ?? 0) + 1);
      s.sessionCount = at - s.sessionLastEnd <= SESSION_REST_MS ? s.sessionCount + 1 : 1;
      s.sessionLastEnd = endedAt.getTime();
      s.recent = [other.userId, ...s.recent].slice(0, RECENT_OPPONENTS);
      s.remaining -= 1;
      s.played += 1;
      s.lastPlayedAt = endedAt.getTime();
      s.freeAt = endedAt.getTime() + gap;
      s.slot = nextSlot(s);
    }
  }

  return {
    fixtures,
    outcomes: states.map((s) => ({
      userId: s.userId, nickname: s.nickname, cohort: s.cohort, baseSkill: s.baseSkill, targetDepth: s.targetDepth,
      targetRp: s.targetRp,
      played: s.played, wins: s.wins, rp: s.rp, placementStatus: s.placementStatus,
      lastPlayedAt: s.lastPlayedAt === null ? null : new Date(s.lastPlayedAt),
    })),
  };
}

const COHORT_RANK_BOOST: Record<Cohort, number> = { new: 0, regular: 0.1, veteran: 0.2 };
/** RP a bot can plausibly reach in `depth` matches at a top player's ~70% win rate (+50/-25 a match, plus bonuses). */
const reachableRp = (depth: number) => START_RP + depth * 25;
/** A handful of matches cannot carry a target; those results follow skill alone. */
const MIN_TARGETED_DEPTH = 6;
const RP_GAP_SCALE = 1500;
const COMPLEMENT_WEIGHT = 2;
const STEER = 4;
const AVG_SWING = 37.5;
const NEED_CAP = 4;
/**
 * No single result is more certain than 85/15, for either seat (B's chance is 1 - A's): real players with 20+ ranked
 * games run from 19% (p5) to 84% (p95) wins on prod, 2026-12-06, and a profile reading 87-1 would give a bot away.
 */
const MAX_STEERED_P = 0.85;
const MIN_STEERED_P = 1 - MAX_STEERED_P;
/** Bots finish about 70% of their planned matches (partners are not always online), so steer as if fewer remain. */
const EXPECTED_FILL = 0.6;

/**
 * Give every bot the RP it should end near: bots ranked by hidden skill (with a lift for older accounts and a little
 * noise), mapped onto real players' ladder, and capped by what its match count could reach and by the ceiling.
 */
function assignTargets(states: State[], ladder: readonly number[], ceilingRp: number, seed: number): void {
  if (ladder.length !== 101) throw new Error('ladder must hold percentiles 0..100');
  const rng = makeRng(deriveSeed(seed, 'batch-targets'));
  const bySkill = [...states].sort((a, b) => a.baseSkill - b.baseSkill || (a.userId < b.userId ? -1 : 1));
  const skillPct = new Map(bySkill.map((s, i) => [s.userId, i / Math.max(1, states.length - 1)]));
  const targeted = states.filter((s) => s.targetDepth >= MIN_TARGETED_DEPTH);
  for (const s of states) s.targetRp = Number.NaN;
  const keyed = targeted.map((s) => ({ s, key: skillPct.get(s.userId)! * 0.65 + COHORT_RANK_BOOST[s.cohort] + rng.next() * 0.15 }));
  keyed.sort((a, b) => a.key - b.key || (a.s.userId < b.s.userId ? -1 : 1));
  keyed.forEach(({ s }, i) => {
    const q = ((i + 0.5) / keyed.length) * 100;
    const lo = Math.floor(q);
    const rp = ladder[lo]! + (ladder[Math.min(100, lo + 1)]! - ladder[lo]!) * (q - lo);
    s.targetRp = Math.round(Math.min(rp, reachableRp(s.targetDepth), ceilingRp - MAX_WIN_DELTA));
  });
}

/** How hard a bot must win (+) or lose (-) per remaining match to land on its target. */
function need(s: State): number {
  if (Number.isNaN(s.targetRp)) return 0;
  return Math.max(-NEED_CAP, Math.min(NEED_CAP, (s.targetRp - s.rp) / (Math.max(1, s.remaining * EXPECTED_FILL) * AVG_SWING)));
}

/** Skill decides most results; a bot far from its target (per match left) wins or loses a little more often. */
function steeredWinProbability(a: State, b: State, pSkill: number): number {
  const p = Math.min(0.98, Math.max(0.02, pSkill));
  const logit = Math.log(p / (1 - p)) + STEER * (need(a) - need(b));
  return Math.min(MAX_STEERED_P, Math.max(MIN_STEERED_P, 1 / (1 + Math.exp(-logit))));
}

/** Mirrors computeParticipantSettlement for a bot-vs-bot ranked result (no coins, no draws). */
function settle(s: State, isWin: boolean, decision: 'goals' | 'penalty_goals' | 'forfeit', margin: number, opponentStronger: boolean) {
  s.rp = Math.max(0, s.rp + computeSeasonRpDelta(isWin, decision, margin, opponentStronger));
  s.streak = isWin ? s.streak + 1 : 0;
  if (isWin) s.wins += 1;
  if (s.placementStatus !== 'placed') {
    s.placementPlayed = Math.min(PLACEMENT_MATCHES, s.placementPlayed + 1);
    s.placementStatus = s.placementPlayed >= PLACEMENT_MATCHES ? 'placed' : 'in_progress';
  }
}
