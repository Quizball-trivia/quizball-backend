/**
 * Server-verified classic Daily Challenges (Season 3, flag SEASON3_REWARDS_ENABLED). One attempt per member,
 * challenge and UTC day keeps the day's set with its answers; the browser opens items one at a time, every step is
 * judged here against the database clock under the attempt's row lock, and the attempt settles itself (completion,
 * XP, Season 3 reward finish) in the transaction that resolves its last item. Same model as the partner dailies
 * (partners/games/dailies/daily-play.service.ts), rules in attempt.rules.ts.
 */

import { z } from 'zod';
import { sql, type TransactionSql } from '../../../db/index.js';
import { logger } from '../../../core/logger.js';
import { DailyChallengeAlreadyCompletedError, DailyChallengeContentUnavailableError, NotFoundError, ValidationError } from '../../../core/errors.js';
import { progressionRepo } from '../../progression/progression.repo.js';
import { guestRepo } from '../../guest/guest.repo.js';
import { recordFinishSafely, type FinishRewards } from '../../rewards/rewards.service.js';
import { recordGuestFinishSafely } from '../../rewards/rewards.guest.js';
import { dailyChallengesRepo } from '../daily-challenges.repo.js';
import { dailyChallengesService } from '../daily-challenges.service.js';
import { guestMayStillPlay } from '../guest-days.js';
import { isDeskItem, isLocalDaily, mayStillPlay } from '../local-questions.js';
import type { DailyChallengeType } from '../daily-challenges.types.js';
import { verifiedDailies } from './flag.js';
import { contentGaps } from '../../content-gaps/content-gaps.recorder.js';
import { revisionOf } from '../../content-gaps/content-gaps.context.js';
import { safeGap, type GapSeen } from '../../content-gaps/content-gaps.buffer.js';
import { UNTIMED_CAP_S, headerOf, rulesFor, type AttemptRules, type EndCause, type ItemStateBase } from './attempt.rules.js';

/** A step sent before the deadline may arrive this much after it. */
export const ANSWER_GRACE_MS = 1_500;
/** Minimum time from the first item's opening to the settle for the finish to count (participation is the main rule). */
export const MIN_PLAY_MS = 5_000;
export const REWARD_SOURCE = 'daily_challenge';
export const rewardGameOf = (type: DailyChallengeType) => `dc:${type}`;

/** `country`: of a guest, in a game with questions of their country (guest-days.ts), whose set they get. */
export type AttemptPlayer = { kind: 'member'; userId: string } | { kind: 'guest'; guestId: string; country?: string };

interface AttemptRow {
  id: string;
  user_id: string | null;
  guest_id: string | null;
  challenge_type: DailyChallengeType;
  challenge_day: string;
  locale: string;
  header: Record<string, unknown>;
  items: unknown[];
  item_states: Array<ItemStateBase | null>;
  run: Record<string, unknown>;
  current_index: number;
  item_opened_at: Date | null;
  item_deadline: Date | null;
  first_opened_at: Date | null;
  score: number;
  state: 'playing' | 'finished';
  ended_at: Date | null;
  result: AttemptResult | null;
  version: number;
  updated_at: Date;
}

export interface AttemptResult {
  score: number;
  perfect: boolean;
  played: boolean;
  completion: {
    challengeType: DailyChallengeType;
    completedToday: true;
    coinsAwarded: number;
    streakBonusAwarded: number;
    dailyStreakDays: number;
    nextStreakBonusCoins: number;
    xpAwarded: number;
  } | null;
  rewards: { outcome: FinishRewards['outcome']; coins: number } | null;
}

export interface AttemptView {
  id: string;
  challengeType: DailyChallengeType;
  version: number;
  state: 'playing' | 'finished';
  itemCount: number;
  /** The item being played (-1 before the first is opened). */
  index: number;
  /** Opened items as the player may see them; unopened ones are null. */
  items: unknown[];
  resolved: boolean[];
  /** The answer fields of each resolved item (named as the legacy session named them). */
  reveals: unknown[];
  points: Array<number | null>;
  /** Server-measured time left on the open item; null when nothing is open or the game shows no clock. */
  remainingMs: number | null;
  timed: boolean;
  score: number;
  run: unknown;
  result: AttemptResult | null;
  rewardRef: { source: string; ref: string };
}

const SELECT = sql`
  SELECT id, user_id, guest_id, challenge_type, challenge_day::text AS challenge_day, locale, header, items, item_states, run,
         current_index, item_opened_at, item_deadline, first_opened_at, score, state, ended_at, result, version, updated_at
  FROM daily_challenge_attempts`;

const db = (tx: TransactionSql) => tx as unknown as typeof sql;
const utcDay = (at: Date) => at.toISOString().slice(0, 10);
const dayEnd = (day: string) => Date.parse(`${day}T00:00:00.000Z`) + 86_400_000;

function rulesOf(type: DailyChallengeType): AttemptRules {
  const rules = rulesFor(type);
  if (!rules) throw new NotFoundError('Daily challenge not available');
  return rules;
}

function owns(row: AttemptRow, player: AttemptPlayer): boolean {
  return player.kind === 'member' ? row.user_id === player.userId : row.guest_id === player.guestId;
}

async function dbNow(tx: TransactionSql): Promise<number> {
  const [{ now }] = await db(tx)<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  return now.getTime();
}

/** The browser's id for an item: never the question (or card) id, which other routes could look up. */
const itemRef = (row: AttemptRow, i: number) => `${row.id.slice(0, 8)}-${i}`;

function withRef(view: unknown, ref: string): unknown {
  return view && typeof view === 'object' && !Array.isArray(view) ? { ...(view as Record<string, unknown>), id: ref } : view;
}

function toView(row: AttemptRow, now: number): AttemptView {
  const rules = rulesOf(row.challenge_type);
  const states = row.item_states;
  const opened = (i: number) => i <= row.current_index && states[i] != null;
  const current = row.current_index >= 0 ? states[row.current_index] : null;
  const live = row.state === 'playing' && current != null && !current.resolved;
  const seconds = row.current_index >= 0 ? rules.seconds(row.header, row.items[row.current_index]) : null;
  return {
    id: row.id,
    challengeType: row.challenge_type,
    version: row.version,
    state: row.state,
    itemCount: row.items.length,
    index: row.current_index,
    items: row.items.map((item, i) => (opened(i) ? withRef(rules.view(item, states[i], row.run), itemRef(row, i)) : null)),
    resolved: row.items.map((_, i) => Boolean(states[i]?.resolved)),
    reveals: row.items.map((item, i) => (states[i]?.resolved ? rules.reveal(item, states[i]) : null)),
    points: row.items.map((item, i) => (states[i]?.resolved ? rules.points(item, states[i]) : null)),
    remainingMs: live && row.item_deadline && (seconds !== null || rules.deadline) ? Math.max(0, row.item_deadline.getTime() - now) : null,
    timed: seconds !== null,
    score: row.state === 'finished' ? row.score : rules.total(row.items, states, row.run),
    run: rules.publicRun ? rules.publicRun(row.run) : null,
    result: row.result,
    rewardRef: { source: REWARD_SOURCE, ref: row.id },
  };
}

/** `bump` false: a save of what the clock alone opened (a clue), which must not make a step in flight stale. */
async function save(tx: TransactionSql, row: AttemptRow, bump = true): Promise<void> {
  if (bump) row.version += 1;
  const q = db(tx);
  await q`
    UPDATE daily_challenge_attempts
    SET item_states = ${q.json(row.item_states as never)}, run = ${q.json(row.run as never)}, current_index = ${row.current_index},
        item_opened_at = ${row.item_opened_at}, item_deadline = ${row.item_deadline}, first_opened_at = ${row.first_opened_at},
        score = ${row.score}, state = ${row.state}, ended_at = ${row.ended_at}, result = ${row.result ? q.json(row.result as never) : null},
        version = ${row.version}, updated_at = now()
    WHERE id = ${row.id}`;
}

/**
 * Before an item is seen for the first time: a local question that was withdrawn or changed meanwhile, or whose country is switched off,
 * gives way to the one it had displaced. One that may still be played is an item like any other from here on: what marks it
 * and what would have stood in go, so no game's view can send them. Sets without such an item ask nothing.
 */
async function standIn(tx: TransactionSql, row: AttemptRow, index: number): Promise<void> {
  const item = row.items[index];
  if (!isDeskItem(item)) return;
  const { desk: _desk, version: _version, country: _country, spare, ...own } = item;
  const stays = row.user_id !== null ? await mayStillPlay(tx, row.user_id, row.challenge_type, item) : await guestMayStillPlay(tx, row.challenge_type, item);
  row.items = row.items.map((x, k) => (k === index ? (stays ? own : spare) : x));
  const q = db(tx);
  await q`UPDATE daily_challenge_attempts SET items = ${q.json(row.items as never)} WHERE id = ${row.id}`;
  if (stays) return;
  const userId = row.user_id;
  // Its history is a nicety: the question itself may be gone from the bank since, and the game goes on.
  if (userId) await tx.savepoint((sp) => dailyChallengesRepo.recordServedQuestions(userId, [{ id: spare.id, answerKeys: [] }], db(sp))).catch((error) => logger.warn({ err: error, attemptId: row.id }, 'A question that stood in was not written into the history'));
}

async function lockAttempt(tx: TransactionSql, player: AttemptPlayer, id: string): Promise<AttemptRow> {
  const [row] = await db(tx)<AttemptRow[]>`${SELECT} WHERE id = ${id} FOR UPDATE`;
  if (!row || !owns(row, player)) throw new NotFoundError('Attempt not found');
  return row;
}

function deadlineOf(rules: AttemptRules, row: AttemptRow, i: number, openedAt: number): Date {
  const state = row.item_states[i]!;
  const moving = rules.deadline?.(row.items[i], state, row.header);
  if (moving != null) return new Date(moving);
  const seconds = rules.seconds(row.header, row.items[i]);
  return new Date(openedAt + (seconds ?? UNTIMED_CAP_S) * 1000);
}

/** Closes the open item with `cause`; true when the run is over afterwards. */
function closeCurrent(rules: AttemptRules, row: AttemptRow, cause: EndCause): boolean {
  const i = row.current_index;
  const closed = rules.close(row.items[i], row.item_states[i], cause, row.run, { index: i, itemCount: row.items.length });
  row.item_states = row.item_states.map((s, k) => (k === i ? closed.state : s));
  if (closed.run) row.run = closed.run;
  return closed.runEnds === true;
}

/**
 * What the clock decided by `now`: a clue opened (Who Am I), an item past its deadline and grace closed as a timeout.
 * Mutates `row`; returns whether anything changed and whether the run ended.
 */
function applyClock(rules: AttemptRules, row: AttemptRow, now: number): { changed: boolean; runEnds: boolean } {
  if (row.state !== 'playing' || row.current_index < 0) return { changed: false, runEnds: false };
  const i = row.current_index;
  const state = row.item_states[i];
  if (!state || state.resolved) return { changed: false, runEnds: false };
  let changed = false;
  if (rules.project) {
    // Clues open on the server a grace behind the browser: a guess sent while k clues showed is scored for k.
    const projected = rules.project(row.items[i], state, now - ANSWER_GRACE_MS, row.header);
    if (projected !== state) {
      row.item_states = row.item_states.map((s, k) => (k === i ? projected : s));
      row.item_deadline = deadlineOf(rules, row, i, row.item_opened_at?.getTime() ?? now);
      changed = true;
    }
  }
  if (row.item_deadline && now > row.item_deadline.getTime() + ANSWER_GRACE_MS) {
    return { changed: true, runEnds: closeCurrent(rules, row, 'timeout') };
  }
  return { changed, runEnds: false };
}

const lastResolved = (row: AttemptRow) => row.current_index === row.items.length - 1 && Boolean(row.item_states[row.current_index]?.resolved);

/**
 * Ends the attempt: the server's score, the completion (members: coins 0 under Season 3, the config's XP), and the
 * Season 3 reward finish, all in this transaction. A guest's finish fills the guest tray.
 */
async function settle(tx: TransactionSql, rules: AttemptRules, row: AttemptRow, now: number): Promise<void> {
  if (row.state !== 'playing') return;
  const states = row.item_states;
  const score = Math.max(0, Math.floor(rules.total(row.items, states, row.run)));
  const perfect = rules.perfect(row.items, states, row.run, score);
  const played = states.some((s) => s?.answered === true);
  const finishedAt = new Date(now);
  // A run still going when its UTC day closed is that day's practice (as in the daily kit): its completion is kept for
  // that day, but it counts for no reward (the next day's first finish is the next day's own).
  const inDay = finishedAt.getTime() < dayEnd(row.challenge_day);
  row.state = 'finished';
  row.ended_at = finishedAt;
  row.score = score;
  const reward = {
    source: REWARD_SOURCE, ref: row.id, game: rewardGameOf(row.challenge_type), kind: 'daily' as const, finishedAt,
    startedAt: row.first_opened_at, minPlayMs: MIN_PLAY_MS, good: played && perfect, played,
  };

  if (row.guest_id) {
    // Guest identities are free and the guest paper is shared: Matchday 1 + Debut only, no coins.
    if (inDay) await recordGuestFinishSafely(tx, { ...reward, guestId: row.guest_id, trayOnly: true });
    row.result = { score, perfect, played, completion: null, rewards: null };
    await save(tx, row);
    return;
  }

  const userId = row.user_id!;
  const type = row.challenge_type;
  // Read in this transaction: a second pool slot taken while this one is held can starve the pool under load.
  const [config] = await db(tx)<Array<{ xp_reward: number }>>`SELECT xp_reward FROM daily_challenge_configs WHERE challenge_type = ${type}`;
  const xp = config?.xp_reward ?? 0;
  let completion: AttemptResult['completion'] = null;
  let rewards: AttemptResult['rewards'] = null;
  const existing = await dailyChallengesRepo.getCompletionForUserOnDayInTx(tx, userId, type, row.challenge_day);
  if (!existing) {
    const created = await dailyChallengesRepo.createCompletionInTx(tx, { userId, challengeType: type, challengeDay: row.challenge_day, score, coinsAwarded: 0, xpAwarded: xp });
    const outcomes = rules.cardOutcomes?.(row.items, states) ?? [];
    if (created?.id && outcomes.length > 0) await dailyChallengesRepo.createCardOutcomesInTx(tx, created.id, outcomes);
    if (xp > 0) {
      await progressionRepo.grantXpInTx(tx, {
        userId, sourceType: 'daily_challenge_completion', sourceKey: `${type}:${row.challenge_day}`, xpDelta: xp,
        metadata: { challengeType: type, challengeDay: row.challenge_day, verified: true },
      });
    }
    const days = await dailyChallengesRepo.listDistinctCompletionDaysInTx(tx, userId, row.challenge_day, 370);
    completion = {
      challengeType: type, completedToday: true, coinsAwarded: 0, streakBonusAwarded: 0,
      dailyStreakDays: consecutiveDays(days, row.challenge_day), nextStreakBonusCoins: 0, xpAwarded: xp,
    };
    const finish = inDay ? await recordFinishSafely(tx, { ...reward, userId, reason: played ? undefined : 'no_answer' }) : null;
    rewards = finish ? { outcome: finish.outcome, coins: finish.coins } : null;
  } else {
    logger.warn({ userId, type, attemptId: row.id }, 'Verified daily attempt settled over an existing completion; nothing recorded');
  }
  row.result = { score, perfect, played, completion, rewards };
  await save(tx, row);
}

function consecutiveDays(days: string[], through: string): number {
  const set = new Set(days);
  let streak = 0;
  const cursor = new Date(`${through}T00:00:00.000Z`);
  while (set.has(cursor.toISOString().slice(0, 10))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

/** Applies the clock, saving and settling when it changed anything. */
async function withClock(tx: TransactionSql, rules: AttemptRules, row: AttemptRow, now: number): Promise<void> {
  const clock = applyClock(rules, row, now);
  if (!clock.changed) return;
  if (clock.runEnds || lastResolved(row)) await settle(tx, rules, row, now);
  else await save(tx, row, Boolean(row.item_states[row.current_index]?.resolved));
}

/** Guest settles also keep the day's best score (the guest results screen), outside the attempt's transaction. */
async function afterSettle(row: AttemptRow, wasPlaying: boolean): Promise<void> {
  if (!wasPlaying || row.state !== 'finished' || !row.guest_id) return;
  await guestRepo.upsertDailyCompletion({ guestId: row.guest_id, challengeType: row.challenge_type, challengeDay: row.challenge_day, score: row.score })
    .catch((error) => logger.warn({ err: error, attemptId: row.id }, 'Guest daily best score could not be kept'));
}

const gameName = (rules: AttemptRules): string => rules.type.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** What stayed unmatched on an item that has just closed, in a game that reads the box while it is typed in. */
export function leftoverGaps(rules: AttemptRules, item: unknown, state: ItemStateBase | null | undefined): GapSeen[] {
  if (!rules.leftover || !state?.resolved) return [];
  return safeGap(() => rules.leftover!(item, state).map((typed): GapSeen => (
    { game: gameName(rules), boardKey: typed.unit, context: revisionOf(typed.answers), verdict: 'miss', text: typed.text }
  ))) ?? [];
}

async function inAttempt<T>(player: AttemptPlayer, id: string, fn: (tx: TransactionSql, row: AttemptRow, rules: AttemptRules, now: number, seenVersion: number) => Promise<T>): Promise<T> {
  let settled: { row: AttemptRow; wasPlaying: boolean } | null = null;
  let left: GapSeen[] = [];
  const out = await sql.begin(async (tx) => {
    const row = await lockAttempt(tx, player, id);
    const at = row.current_index;
    const wasOpen = row.item_states[at]?.resolved === false;
    const wasPlaying = row.state === 'playing';
    const rules = rulesOf(row.challenge_type);
    const now = await dbNow(tx);
    // The version the player could have seen: a clue the clock opened since must not make their step stale.
    const seenVersion = row.version;
    await withClock(tx, rules, row, now);
    const result = await fn(tx, row, rules, now, seenVersion);
    settled = { row, wasPlaying };
    left = wasOpen ? leftoverGaps(rules, row.items[at], row.item_states[at]) : [];
    return result;
  }) as T;
  if (settled) {
    const { row, wasPlaying } = settled as { row: AttemptRow; wasPlaying: boolean };
    await afterSettle(row, wasPlaying);
    contentGaps.recordAll(left.map((gap) => ({ ...gap, mode: 'daily', locale: row.locale })));
  }
  return out;
}

async function insertAttempt(player: AttemptPlayer, type: DailyChallengeType, day: string, locale: string, session: Record<string, unknown>): Promise<AttemptRow | null> {
  const rules = rulesOf(type);
  const { items, run } = rules.build(session);
  if (items.length === 0) throw new DailyChallengeContentUnavailableError({ challengeType: type, challengeDay: day });
  const header = headerOf(session, rules.itemsKey);
  const states = items.map(() => null);
  const userId = player.kind === 'member' ? player.userId : null;
  const guestId = player.kind === 'guest' ? player.guestId : null;
  const [row] = await sql<AttemptRow[]>`
    INSERT INTO daily_challenge_attempts (user_id, guest_id, challenge_type, challenge_day, locale, header, items, item_states, run)
    VALUES (${userId}, ${guestId}, ${type}, ${day}, ${locale}, ${sql.json(header as never)}, ${sql.json(items as never)},
            ${sql.json(states as never)}, ${sql.json(run as never)})
    ON CONFLICT DO NOTHING
    RETURNING id`;
  return row ? findAttempt(row.id) : null;
}

async function findAttempt(id: string): Promise<AttemptRow | null> {
  const [row] = await sql<AttemptRow[]>`${SELECT} WHERE id = ${id}`;
  return row ?? null;
}

async function openAttemptOf(player: AttemptPlayer, type: DailyChallengeType, day: string): Promise<AttemptRow | null> {
  if (player.kind === 'member') {
    const [row] = await sql<AttemptRow[]>`${SELECT} WHERE user_id = ${player.userId} AND challenge_type = ${type} AND challenge_day = ${day}`;
    return row ?? null;
  }
  const [row] = await sql<AttemptRow[]>`
    ${SELECT} WHERE guest_id = ${player.guestId} AND challenge_type = ${type} AND challenge_day = ${day} AND state = 'playing'`;
  return row ?? null;
}

/** An attempt nobody has touched for this long is settled with what it earned (its player has gone). */
export const IDLE_SETTLE_MS = 15 * 60_000;

/**
 * Settles attempts their players left: idle for IDLE_SETTLE_MS (an open item, or between items). What was earned
 * counts; unopened items score nothing. Row-locked like a step; an attempt moved meanwhile is left alone.
 */
export async function sweepIdleAttempts(limit = 50): Promise<number> {
  if (!verifiedDailies()) return 0;
  const due = await sql<Array<{ id: string }>>`
    SELECT id FROM daily_challenge_attempts
    WHERE state = 'playing' AND current_index >= 0 AND updated_at < now() - make_interval(secs => ${IDLE_SETTLE_MS / 1000})
    ORDER BY updated_at LIMIT ${limit}`;
  let settled = 0;
  for (const { id } of due) {
    try {
      let finished: AttemptRow | null = null;
      let left: GapSeen[] = [];
      await sql.begin(async (tx) => {
        const [row] = await db(tx)<AttemptRow[]>`${SELECT} WHERE id = ${id} AND state = 'playing' FOR UPDATE SKIP LOCKED`;
        if (!row) return;
        const now = await dbNow(tx);
        // Re-checked under the lock: the player may have moved since the scan.
        if (now - row.updated_at.getTime() < IDLE_SETTLE_MS) return;
        const rules = rulesOf(row.challenge_type);
        const at = row.current_index;
        const wasOpen = row.item_states[at]?.resolved === false;
        applyClock(rules, row, now);
        const current = row.item_states[row.current_index];
        if (current && !current.resolved) closeCurrent(rules, row, 'timeout');
        await settle(tx, rules, row, now);
        left = wasOpen ? leftoverGaps(rules, row.items[at], row.item_states[at]) : [];
        finished = row;
      });
      if (finished) {
        settled += 1;
        const { locale } = finished as AttemptRow;
        contentGaps.recordAll(left.map((gap) => ({ ...gap, mode: 'daily', locale })));
        await afterSettle(finished, true);
      }
    } catch (error) {
      logger.error({ err: error, attemptId: id }, 'Daily attempt sweeper could not settle an attempt');
    }
  }
  return settled;
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;
export function startDailyAttemptSweeper(everyMs = 60_000): void {
  if (sweepTimer) return;
  let working = false;
  sweepTimer = setInterval(() => {
    if (working) return;
    working = true;
    void sweepIdleAttempts().catch((error) => logger.warn({ err: error }, 'Daily attempt sweep failed')).finally(() => { working = false; });
  }, everyMs);
  sweepTimer.unref?.();
}
export function stopDailyAttemptSweeper(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

export type AttemptAction = { type: 'timeout' } | Record<string, unknown>;

export const attemptOpenBodySchema = z.object({ index: z.number().int().min(0).max(100) });
export const attemptActBodySchema = z.object({
  index: z.number().int().min(0).max(100),
  version: z.number().int().min(0),
  action: z.record(z.unknown()).and(z.object({ type: z.string().min(1).max(30) })),
});
export const attemptIdParamSchema = z.object({ attemptId: z.string().uuid() });

/** A text typed in a daily that keeps no record of refused ones, as an observation; null for any other step. */
export function typedGap(rules: AttemptRules, item: unknown, action: unknown, feedback: unknown): GapSeen | null {
  return safeGap(() => {
    const typed = rules.typed?.(item, action);
    const said = feedback as { correct?: boolean; ok?: boolean; stale?: boolean } | null;
    if (!typed || !said || said.stale) return null;
    return {
      game: gameName(rules), boardKey: typed.unit, context: revisionOf(typed.answers),
      verdict: said.correct || said.ok ? 'accepted' : 'miss', text: typed.text,
    };
  });
}

export const dailyChallengeAttempts = {
  /**
   * The day's attempt for this player: created from the existing selection on first call, resumed after (a member
   * never gets a second set for the day). Returns the legacy session header plus the attempt.
   */
  async start(player: AttemptPlayer, type: DailyChallengeType, locale: string | undefined): Promise<Record<string, unknown>> {
    rulesOf(type);
    const config = await dailyChallengesRepo.getConfig(type);
    if (!config || !config.is_active) throw new NotFoundError('Daily challenge not available');
    const day = utcDay(new Date());
    let row = await openAttemptOf(player, type, day);
    if (row?.state === 'finished') throw new DailyChallengeAlreadyCompletedError({ challengeType: type });
    if (!row) {
      if (player.kind === 'member' && (await dailyChallengesRepo.getCompletionForUserOnDay(player.userId, type, day))) {
        throw new DailyChallengeAlreadyCompletedError({ challengeType: type });
      }
      const session = (player.kind === 'member'
        ? await dailyChallengesService.getChallengeSession(player.userId, type, locale, { kept: true })
        : isLocalDaily(type) ? await dailyChallengesService.getGuestCountrySession(player.country, type, locale)
          : await dailyChallengesService.getGuestChallengeSession(type, locale)) as Record<string, unknown>;
      // A concurrent start (another tab) may have won the insert: that attempt is the day's.
      row = (await insertAttempt(player, type, day, String(locale ?? 'en'), session)) ?? (await openAttemptOf(player, type, day));
      if (!row) throw new NotFoundError('Attempt not found');
      if (row.state === 'finished') throw new DailyChallengeAlreadyCompletedError({ challengeType: type });
    }
    const view = await this.get(player, row.id);
    // Reading a resumed attempt can itself settle an expired round. Never
    // mount a game with an unopened item that the server can no longer serve.
    if (view.attempt.state === 'finished') throw new DailyChallengeAlreadyCompletedError({ challengeType: type });
    return { ...row.header, attempt: view.attempt };
  },

  /** Whether this guest is in the middle of today's set: it may be finished, whatever was switched off since. */
  async underWay(guestId: string, type: DailyChallengeType): Promise<boolean> {
    return (await openAttemptOf({ kind: 'guest', guestId }, type, utcDay(new Date()))) !== null;
  },

  /** The attempt as it stands (a reload resumes here); a deadline that passed is applied first. */
  async get(player: AttemptPlayer, id: string): Promise<{ attempt: AttemptView }> {
    return inAttempt(player, id, async (_tx, row, _rules, now) => ({ attempt: toView(row, now) }));
  },

  /** Opens item `index`: the first, or the one after a resolved item. Repeating it changes nothing. */
  async open(player: AttemptPlayer, id: string, index: number): Promise<{ attempt: AttemptView; stale?: true }> {
    return inAttempt(player, id, async (tx, row, rules, now) => {
      if (row.state !== 'playing') return { attempt: toView(row, now), stale: true };
      if (index === row.current_index && row.item_states[index] != null) return { attempt: toView(row, now) };
      const first = row.current_index === -1 && index === 0;
      const next = index === row.current_index + 1 && index < row.items.length && Boolean(row.item_states[row.current_index]?.resolved);
      if (!first && !next) return { attempt: toView(row, now), stale: true };
      await standIn(tx, row, index);
      row.item_states = row.item_states.map((s, k) => (k === index ? rules.initialState(row.items[index], now, row.header) : s));
      row.current_index = index;
      row.item_opened_at = new Date(now);
      row.item_deadline = deadlineOf(rules, row, index, now);
      row.first_opened_at = row.first_opened_at ?? new Date(now);
      await save(tx, row);
      return { attempt: toView(row, now) };
    });
  },

  /**
   * One judged step on the open item. `version` must be the attempt's current version (a retried or out-of-order
   * step comes back `stale` with the attempt as it is). `{type:'timeout'}` is the player's own clock running out.
   */
  async act(player: AttemptPlayer, id: string, body: { index: number; version: number; action: AttemptAction }): Promise<{ attempt: AttemptView; feedback: unknown; stale?: true }> {
    // A Pass Chain link is judged against the player universe: loaded (if cold) before the row lock is taken.
    if (body.action.type === 'link') await dailyChallengesService.warmPassChainUniverse();
    const seen: { gap: GapSeen | null; locale: string | null } = { gap: null, locale: null };
    const out = await inAttempt<{ attempt: AttemptView; feedback: unknown; stale?: true }>(player, id, async (tx, row, rules, now, seenVersion) => {
      seen.gap = null;
      const i = row.current_index;
      const state = i >= 0 ? row.item_states[i] : null;
      if (row.state !== 'playing' || body.index !== i || !state || state.resolved || body.version !== seenVersion) {
        return { attempt: toView(row, now), feedback: null, stale: true };
      }
      let runEnds = false;
      let feedback: unknown = null;
      if (body.action.type === 'timeout') {
        runEnds = closeCurrent(rules, row, 'timeout');
      } else {
        const parsed = rules.action.safeParse(body.action);
        if (!parsed.success) throw new ValidationError('Invalid step for this challenge', parsed.error.flatten());
        const judged = await rules.act(row.items[i], state, parsed.data, {
          index: i, itemCount: row.items.length, now, run: row.run,
          passChainLink: (input) => dailyChallengesService.judgePassChainLink(input, row.locale),
        });
        row.item_states = row.item_states.map((s, k) => (k === i ? judged.state : s));
        if (judged.run) row.run = judged.run;
        if (!judged.state.resolved) row.item_deadline = deadlineOf(rules, row, i, row.item_opened_at?.getTime() ?? now);
        runEnds = judged.runEnds === true;
        feedback = judged.feedback;
        seen.gap = typedGap(rules, row.items[i], parsed.data, judged.feedback);
        seen.locale = row.locale;
      }
      if (runEnds || lastResolved(row)) await settle(tx, rules, row, now);
      else await save(tx, row);
      return { attempt: toView(row, now), feedback };
    });
    if (seen.gap) contentGaps.record({ ...seen.gap, mode: 'daily', locale: seen.locale });
    return out;
  },

  /** Dev reset: today's attempt goes with today's completion. */
  async resetForToday(userId: string, type: DailyChallengeType): Promise<void> {
    await sql`DELETE FROM daily_challenge_attempts WHERE user_id = ${userId} AND challenge_type = ${type} AND challenge_day = ${utcDay(new Date())}`
      .catch((error) => logger.warn({ err: error }, 'Daily attempt reset failed'));
  },
};
