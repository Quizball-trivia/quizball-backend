/**
 * The live answer check of a show's Sky Shot round: the daily game's judge (sky-shot.judge.ts), with the show's own
 * allowance and its own store (Redis, for as long as the show's answers live), because a show question need not be in
 * the Sky Shot library.
 *
 * Every player shares one clock, so it cannot be stopped for one of them. Instead an answer counts from the moment it
 * was sent, and the question is not closed while an answer sent in time is still being checked (WL_SKY_LATE_MS at most).
 * What only a web search can settle is put in a list instead, and its points come later (wl-sky-late.ts).
 */

import { randomUUID } from 'node:crypto';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { checksEnabled, recall, search } from '../open-answers/open-answers.check.js';
import type { CheckStep } from '../open-answers/open-answers.budget.js';
import { coversAll, judgeNow, NOW_WAIT_MS, outranks, type JudgeDeps, type JudgementStore, type StoredJudgement } from '../sky-shot/sky-shot.judge.js';
import { answerKey, buildMatcher, type Matcher } from '../sky-shot/sky-shot.match.js';
import { ANSWER_KINDS, type AnswerKind, type SkyShotPrompt, type Verdict } from '../sky-shot/sky-shot.rules.js';
import { wlRedis } from './wl-redis.js';
import type { WlSkyAnswer } from './wl-sky-shot.js';

/** The longest the question stays open past its deadline for answers sent in time. */
export const WL_SKY_LATE_MS = 3_500;
/** Room for the writes around a verdict: a check is held this much longer than the player waits for it. */
const HOLD_MARGIN_MS = 700;
/** The last moment past the deadline at which a checked answer is still taken. */
export const WL_SKY_CLOSE_MS = WL_SKY_LATE_MS + HOLD_MARGIN_MS;
/**
 * A question is never closed sooner than this after its deadline: an answer sent in the last moment is still being read
 * (its seat, its question, the list) before it is registered as being checked.
 */
export const WL_SKY_GRACE_MS = 700;
/** Answers of one question a player may have a model asked about. Stored verdicts always answer. */
const CHECKS_PER_QUESTION = 4;
const TTL_SECONDS = 6 * 60 * 60;

export interface WlSkyQuestion { prompt: SkyShotPrompt; matcher: Matcher }

const served = new Map<Record<string, unknown>, WlSkyQuestion>();

/** A show question as the daily game's judge and matcher read it. */
export function wlSkyQuestion(questionId: string, promptEn: string, evaluation: Record<string, unknown>): WlSkyQuestion {
  const known = served.get(evaluation);
  if (known) return known;
  const people = evaluation['people'] === true;
  const kind = ANSWER_KINDS.includes(evaluation['kind'] as AnswerKind) ? (evaluation['kind'] as AnswerKind) : people ? 'person' : 'other';
  const stored = Array.isArray(evaluation['answers']) ? (evaluation['answers'] as WlSkyAnswer[]) : [];
  const rule = typeof evaluation['rule'] === 'string' ? evaluation['rule'].trim() : '';
  const answers = stored.map((a, i) => ({ id: String(i), name: { ...a.n, en: a.n['en'] ?? a.n['ka'] ?? '' }, alt: a.a ?? [], tier: a.t }));
  const question: WlSkyQuestion = {
    prompt: {
      id: questionId, kind, question: { en: promptEn }, answers,
      rule,
      // A question that says neither (a pack made before the check) keeps to its list: nobody told the judge what counts.
      open: typeof evaluation['open'] === 'boolean' ? evaluation['open'] : rule !== '',
    },
    matcher: buildMatcher(answers, people),
  };
  if (served.size >= 50) served.clear();
  served.set(evaluation, question);
  return question;
}

const verdictKey = (questionId: string, key: string) => `wl:sky:${questionId}:v:${key.slice(0, 120)}`;
const namedKey = (questionId: string) => `wl:sky:${questionId}:named`;
/** Every verdict of a question by what was typed, kept long enough to read a show the day after; no answer is judged by it. */
export const showLogKey = (questionId: string) => `wl:sky:${questionId}:log`;
const LOG_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Same rules as the daily's store: the first verdict stands, except a doubt that a later reading settles. One script, so
 * two servers settling the same doubt end up with one verdict. Returns the verdict that stands.
 * KEYS: [verdict]; ARGV: [row, ttl, unsure 0/1, searched 0/1]
 */
export const SKY_VERDICT_SCRIPT = `
  local before = redis.call('GET', KEYS[1])
  if before then
    local held = cjson.decode(before)
    if not (held.unsure and (ARGV[3] == '0' or (ARGV[4] == '1' and not held.searched))) then return before end
  end
  redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
  return ARGV[1]
`;

export const showJudgements: JudgementStore = {
  async get(questionId, key) {
    const raw = await wlRedis().get(verdictKey(questionId, key));
    return raw ? (JSON.parse(raw) as StoredJudgement) : null;
  },
  async put(questionId, key, row) {
    const redis = wlRedis();
    let verdict: StoredJudgement = { fits: row.fits, name: row.name, tier: row.tier, answerId: row.answerId, unsure: row.unsure, searched: row.searched, pending: true };
    if (row.name && !row.answerId) {
      // A new answer is judged once and is worth the same, however it is spelled.
      const name = answerKey(row.name);
      if (coversAll(verdict)) await redis.hSetNX(namedKey(questionId), name, JSON.stringify(verdict));
      await redis.expire(namedKey(questionId), TTL_SECONDS);
      const stands = await this.named(questionId, row.name);
      if (stands && outranks(row, stands)) {
        verdict = { ...verdict, tier: row.fits ? (stands.fits ? stands.tier : row.tier) : null };
        await redis.hSet(namedKey(questionId), name, JSON.stringify(verdict));
      } else if (stands) {
        verdict = { ...verdict, fits: stands.fits, tier: stands.tier, unsure: false, searched: row.searched || stands.searched };
      }
    }
    const stands = await redis.eval(SKY_VERDICT_SCRIPT, {
      keys: [verdictKey(questionId, key)],
      arguments: [JSON.stringify(verdict), String(TTL_SECONDS), verdict.unsure ? '1' : '0', verdict.searched ? '1' : '0'],
    }) as string;
    await redis.multi().hSet(showLogKey(questionId), row.typed, stands).expire(showLogKey(questionId), LOG_TTL_SECONDS).exec();
    logger.info({ questionId, typed: row.typed, name: row.name, fits: row.fits, unsure: row.unsure, searched: row.searched, listed: row.answerId !== null, tier: verdict.tier }, 'WL show: answer checked');
    return JSON.parse(stands) as StoredJudgement;
  },
  async named(questionId, name) {
    const raw = await wlRedis().hGet(namedKey(questionId), answerKey(name));
    return raw ? (JSON.parse(raw) as StoredJudgement) : null;
  },
  async touch() { /* the show keeps no counts */ },
};

/** The show's own daily allowance (UTC day), counted in Redis: a room full of guesses must not queue on one database row. */
async function takeShowCheck(step: CheckStep): Promise<boolean> {
  const cap = step === 'recall' ? config.ANSWER_CHECK_DAILY_RECALLS : config.ANSWER_CHECK_DAILY_SEARCHES;
  const key = `wl:sky:used:${new Date().toISOString().slice(0, 10)}:${step}`;
  const [used] = await wlRedis().multi().incr(key).expire(key, 2 * 24 * 60 * 60).exec();
  return Number(used) <= cap;
}

export const showJudge: JudgeDeps = { store: showJudgements, recall, search, enabled: checksEnabled, take: takeShowCheck };

/** An answer that waits for its background check. Counted from when it was sent, like any other. */
export interface WlSkyClaim {
  attemptId: string; questionId: string; userId: string; typed: string; elapsedMs: number;
  /** Not settled by then (Redis time): it stays unconfirmed, and nothing waits for it any longer. */
  until: number;
}
/** The show waits this long past a question's deadline for its background checks, and only before a cut or the final result. */
export const WL_SKY_CLAIM_MS = 20_000;
/** And this much longer while settled answers are still being handed out (each pass takes them out of the list). */
export const WL_SKY_HAND_OUT_MS = 10_000;
const claimsKey = (tournamentId: string) => `wl:${tournamentId}:skylate`;
const claimField = (c: WlSkyClaim) => `${c.attemptId}|${c.userId}|${answerKey(c.typed).slice(0, 120)}`;

/** Puts an answer in line. The same one sent again keeps the moment it was first sent. */
export async function wlSkyClaim(tournamentId: string, claim: WlSkyClaim): Promise<void> {
  await wlRedis().multi().hSetNX(claimsKey(tournamentId), claimField(claim), JSON.stringify(claim)).expire(claimsKey(tournamentId), TTL_SECONDS).exec();
}
export async function wlSkyClaims(tournamentId: string): Promise<WlSkyClaim[]> {
  return Object.values(await wlRedis().hGetAll(claimsKey(tournamentId))).map((raw) => JSON.parse(raw) as WlSkyClaim);
}
export async function wlSkyClaimDone(tournamentId: string, claim: WlSkyClaim): Promise<void> {
  await wlRedis().hDel(claimsKey(tournamentId), claimField(claim));
}

const pendingKey = (tournamentId: string, attemptId: string) => `wl:${tournamentId}:a:${attemptId}:skychecks`;
const closedKey = (tournamentId: string, attemptId: string) => `wl:${tournamentId}:a:${attemptId}:closed`;

/** Whether an answer sent in time is still with the judge (the question must not be closed yet). */
export async function wlSkyChecksPending(tournamentId: string, attemptId: string, redisNow: number): Promise<boolean> {
  return (await wlRedis().zCount(pendingKey(tournamentId, attemptId), redisNow, '+inf')) > 0;
}

/**
 * Registers a check unless the question is closed or the player has one running, in one step with the close marker.
 * KEYS: [own, pending, closed]; ARGV: [token|guess, holdMs, token, heldUntilMs, ttl]
 * Returns 'ok' | 'closed' | the running check's 'token|guess'
 */
export const SKY_BEGIN_SCRIPT = `
  if redis.call('EXISTS', KEYS[3]) == 1 then return 'closed' end
  local held = redis.call('GET', KEYS[1])
  if held then return held end
  redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
  redis.call('ZADD', KEYS[2], tonumber(ARGV[4]), ARGV[3])
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[5]))
  return 'ok'
`;
/**
 * Ends a check: only its own marks are removed, and what came out is left for a resend that waits for it.
 * KEYS: [own, pending, out]; ARGV: [token|guess, token, outcome ('' = none), outTtlMs]
 */
export const SKY_END_SCRIPT = `
  redis.call('ZREM', KEYS[2], ARGV[2])
  if ARGV[3] ~= '' then redis.call('SET', KEYS[3], ARGV[3], 'PX', tonumber(ARGV[4])) end
  if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
  return 1
`;
const OUT_TTL_MS = 15_000;
const RESEND_POLL_MS = 200;
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * `later`: only a search can tell, or the model was too slow: checked in the background. `off`: no answers are checked now, so only a typo of a listed answer counts. `unsure`: nobody could tell, or nobody
 * answered in time. `spent`: the same, but this player's checks for the question are used up. `busy`: another answer of this player is still being checked. `closed`: the question is over.
 * `which`: `unsure`, and only a part of several clubs' names.
 */
export type WlSkyChecked = Verdict | 'later' | 'which' | 'unsure' | 'spent' | 'off' | 'busy' | 'closed';

/** Whether another answer of this player is with the judge: the one sent first decides, a later one must wait. */
export async function wlSkyCheckRunning(tournamentId: string, attemptId: string, userId: string): Promise<boolean> {
  return (await wlRedis().exists(`${pendingKey(tournamentId, attemptId)}:${userId}`)) > 0;
}

/**
 * Checks an answer the list does not hold, sent at `now`, and holds the question open meanwhile. `settle` writes the
 * outcome while the hold still stands, so a verdict can never arrive after the question closed over it. Its result must
 * survive JSON: the same answer sent again (a lost reply, any server) is given the first one's result.
 */
export async function wlSkyCheck<T>(
  input: { tournamentId: string; attemptId: string; userId: string; typed: string; now: number; deadline: number },
  question: WlSkyQuestion,
  settle: (checked: WlSkyChecked) => Promise<T>,
  deps: JudgeDeps = showJudge,
): Promise<T> {
  if (!deps.enabled()) return settle('off');
  const redis = wlRedis();
  const pending = pendingKey(input.tournamentId, input.attemptId);
  const own = `${pending}:${input.userId}`;
  const askedKey = `${own}:asked`;
  const guess = answerKey(input.typed).slice(0, 120) || '-';
  const out = `${own}:out:${guess}`;
  const token = randomUUID();
  const mine = `${token}|${guess}`;
  const waitMs = Math.max(0, Math.min(config.ANSWER_CHECK_WAIT_MS, NOW_WAIT_MS, input.deadline + WL_SKY_LATE_MS - input.now));
  const holdMs = waitMs + HOLD_MARGIN_MS;

  const began = await redis.eval(SKY_BEGIN_SCRIPT, {
    keys: [own, pending, closedKey(input.tournamentId, input.attemptId)],
    arguments: [mine, String(holdMs), token, String(input.now + holdMs), String(TTL_SECONDS)],
  }) as string;
  if (began === 'closed') return settle('closed');
  if (began !== 'ok') {
    if (began.slice(began.indexOf('|') + 1) !== guess) return settle('busy');
    for (const until = Date.now() + holdMs; Date.now() < until; await sleep(RESEND_POLL_MS)) {
      const said = await redis.get(out);
      if (said) return JSON.parse(said) as T;
      if ((await redis.get(own)) !== began) break;
    }
    const said = await redis.get(out);
    return said ? JSON.parse(said) as T : settle('busy');
  }

  let result: T | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The whole check ends inside the hold, whatever it is waiting for (the model has its own, shorter, limit).
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs + HOLD_MARGIN_MS / 2); });
    let spent = false;
    let counted = false;
    const checked = (async () => {
      const asked = Number(await redis.get(askedKey) ?? 0);
      spent = asked >= CHECKS_PER_QUESTION;
      return judgeNow(question.prompt, question.matcher, input.typed, {
        pool: 'ranked',
        waitMs: spent ? 0 : waitMs,
        // Called again when the model is too slow: still one check.
        admitted: () => { if (counted) return; counted = true; void redis.multi().incr(askedKey).expire(askedKey, TTL_SECONDS).exec().catch(() => undefined); },
      }, deps);
    })().catch((error: unknown) => {
      logger.warn({ err: error, attemptId: input.attemptId }, 'WL show: answer check failed');
      return null;
    });
    result = await settle((await Promise.race([checked, late])) ?? (!deps.enabled() ? 'off' : spent ? 'spent' : 'unsure'));
    return result;
  } finally {
    clearTimeout(timer);
    await redis.eval(SKY_END_SCRIPT, { keys: [own, pending, out], arguments: [mine, token, result === undefined ? '' : JSON.stringify(result), String(OUT_TTL_MS)] }).catch(() => undefined);
  }
}
