/**
 * The background check of a show's Sky Shot answers, as the daily game has one (sky-shot.lookups.ts). A web search takes
 * longer than the shared clock can wait, so the player goes on and the points come when the search is done, also when the
 * next question is open already. The orchestrator drives it, under its lock: one server at a time starts searches and
 * hands out points, so they can never race the closing of a question, a cut or the final result.
 */

import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import type { QuizballServer } from '../../realtime/socket-server.js';
import { isDoubt, settleLater, storedVerdict, type JudgeDeps } from '../sky-shot/sky-shot.judge.js';
import { answerKey } from '../sky-shot/sky-shot.match.js';
import type { Verdict } from '../sky-shot/sky-shot.rules.js';
import { wlEventsRepo } from './wl-events.repo.js';
import { answersKey, closedKey, firstRefusal, recordShowAnswer, wlLiveEngineInternals } from './wl-live-engine.js';
import { wlRedis, wlRedisNowMs } from './wl-redis.js';
import { showJudge, WL_SKY_HAND_OUT_MS, wlSkyCheckRunning, wlSkyClaimDone, wlSkyClaims, wlSkyQuestion, type WlSkyClaim, type WlSkyQuestion } from './wl-sky-check.js';
import { wlSkyAnswerName, wlSkyJudgedAnswer, wlSkyTierPoints } from './wl-sky-shot.js';

/** Searches at once, over all servers. The checker takes 8 in all, and players waiting for its memory come first. */
const AT_ONCE = 4;
/** Longer than a check can take: past it the server that had it is gone. */
const LEASE_MS = 45_000;
const RETRY_MS = 4_000;
/** One pass takes no longer: it runs under the orchestrator's lock, in the way of the show itself. The rest waits for the next one. */
const PASS_MS = 3_000;
/** Players told at once: hundreds may have typed the same answer, and the show waits only so long for them. */
const HAND_OUT_AT_ONCE = 10;
const lookingKey = 'wl:sky:looking';

interface Asked extends WlSkyQuestion { evaluation: Record<string, unknown> }
interface Award { answer: string; points: number }

/** The show's stored question; its evaluation object is kept, so that its answers are read into a matcher once. */
const questions = new Map<string, Asked>();
async function questionOf(id: string): Promise<Asked | null> {
  const known = questions.get(id);
  if (known) return known;
  const [row] = await sql<Array<{ prompt: string | null; evaluation: Record<string, unknown> }>>`
    SELECT COALESCE(payload->'prompt'->>'en', payload->'prompt'->>'ka') AS prompt, evaluation FROM wl_questions WHERE question_id = ${id}`;
  if (!row) return null;
  if (questions.size >= 50) questions.clear();
  const asked = { ...wlSkyQuestion(id, row.prompt ?? '', row.evaluation), evaluation: row.evaluation };
  questions.set(id, asked);
  return asked;
}

/** Starts the search of one answer, unless it is under way somewhere; false when enough are. Nobody waits for it here: a later pass reads what it stored. */
async function lookUp(asked: Asked, typed: string, now: number, deps: JudgeDeps): Promise<boolean> {
  const redis = wlRedis();
  const member = `${asked.prompt.id}|${answerKey(typed)}`;
  await redis.zRemRangeByScore(lookingKey, '-inf', now);
  if (await redis.zScore(lookingKey, member) !== null) return true;
  if ((await redis.zCard(lookingKey)) >= AT_ONCE) return false;
  await redis.zAdd(lookingKey, { score: now + LEASE_MS, value: member });
  void settleLater(asked.prompt, asked.matcher, typed, 'ranked', deps)
    .catch((error: unknown) => { logger.warn({ err: error, questionId: asked.prompt.id }, 'WL show: background check failed'); return null; })
    // Not now (the checker is busy, say): its place is kept until it is tried again.
    .then(async (out) => (out ? redis.zRem(lookingKey, member) : redis.zAdd(lookingKey, { score: (await wlRedisNowMs()) + RETRY_MS, value: member })))
    .catch(() => undefined);
  return true;
}

/**
 * While the question is open: the answer goes where the others are, over a lesser one (or an equal one sent
 * later) the player gave meanwhile. `late`
 * (Redis time) lets a better one through that is on its way at this moment (SKY_ADMIT_SCRIPT).
 * KEYS: [answers, closed]; ARGV: [userId, packed, ttl]
 * Returns the points it adds (0: a better one stands), or -1 once the question is closed.
 */
export const SKY_LATE_SCRIPT = `
  if redis.call('EXISTS', KEYS[2]) == 1 then return -1 end
  local held = redis.call('HGET', KEYS[1], ARGV[1])
  local was = held and cjson.decode(held) or { points = 0 }
  local had = was.points
  local t = redis.call('TIME')
  local packed = cjson.decode(ARGV[2])
  if held and (had > packed.points or (had == packed.points and was.elapsedMs <= packed.elapsedMs)) then return 0 end
  packed.late = t[1] * 1000 + math.floor(t[2] / 1000)
  redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(packed))
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
  return packed.points - had
`;
const ANSWERS_TTL_SECONDS = 6 * 60 * 60;

/** Counts a right answer. `added`: what is new of its points; null: the question is just being closed, so not in this pass. */
async function award(tournamentId: string, claim: WlSkyClaim, hit: Award): Promise<{ added: number; /** Everybody's board is to be sent again (also when an earlier try got only as far as the points). */ board: boolean; gameIndex: number } | null> {
  const [run] = await sql<Array<{ status: string; game_index: number }>>`
    SELECT status, game_index FROM wl_question_runs WHERE attempt_id = ${claim.attemptId} AND tournament_id = ${tournamentId}`;
  if (!run || run.status === 'voided') return { added: 0, board: false, gameIndex: 0 };
  if (run.status === 'dispatched') {
    const added = Number(await wlRedis().eval(SKY_LATE_SCRIPT, {
      keys: [answersKey(tournamentId, claim.attemptId), closedKey(tournamentId, claim.attemptId)],
      arguments: [claim.userId, JSON.stringify({ answer: hit.answer, correct: true, points: hit.points, elapsedMs: claim.elapsedMs }), String(ANSWERS_TTL_SECONDS)],
    }));
    return added < 0 ? null : { added, board: false, gameIndex: run.game_index };
  }
  if (run.status !== 'revealed') return null;
  const [row] = await sql<Array<{ added: number }>>`
    WITH open_run AS (
      SELECT r.attempt_id, r.tournament_id, r.game_index, LEAST(${claim.elapsedMs}::int, GREATEST(1, r.deadline_at_ms - r.playable_at_ms))::int AS ms
      FROM wl_question_runs r
      JOIN wl_tournaments t ON t.id = r.tournament_id AND t.status IN ('game_live', 'final_live')
      JOIN wl_game_participants p ON p.tournament_id = r.tournament_id AND p.game_index = r.game_index AND p.user_id = ${claim.userId}::uuid
      WHERE r.attempt_id = ${claim.attemptId} AND r.status = 'revealed'
      -- A show that is just being finished: never points after its final ranking.
      FOR SHARE OF t
    ), had AS (
      SELECT points FROM wl_answers WHERE attempt_id = ${claim.attemptId} AND user_id = ${claim.userId}
    ), written AS (
      INSERT INTO wl_answers AS a (attempt_id, user_id, tournament_id, game_index, answer, correct, points, elapsed_ms, time_charge_ms, timing_source)
      SELECT attempt_id, ${claim.userId}::uuid, tournament_id, game_index, to_jsonb(${hit.answer}::text), true, ${hit.points}::int, ms, ms, 'redis_accept' FROM open_run
      ON CONFLICT (attempt_id, user_id) DO UPDATE SET
        answer = EXCLUDED.answer, correct = true, points = EXCLUDED.points, elapsed_ms = EXCLUDED.elapsed_ms, time_charge_ms = EXCLUDED.time_charge_ms
      -- Worth the same: the one sent first gives the time.
      WHERE a.points < EXCLUDED.points OR (a.points = EXCLUDED.points AND a.time_charge_ms > EXCLUDED.time_charge_ms)
      RETURNING points
    )
    SELECT (written.points - COALESCE((SELECT points FROM had), 0))::int AS added FROM written`;
  // A reply asked for again is answered from Redis first: it gets what stands now, also when an earlier try stopped halfway.
  const [stands] = await sql<Array<{ answer: unknown; correct: boolean; points: number; elapsedMs: number }>>`
    SELECT answer, correct, points, elapsed_ms AS "elapsedMs" FROM wl_answers WHERE attempt_id = ${claim.attemptId} AND user_id = ${claim.userId}`;
  if (stands) await wlRedis().hSet(answersKey(tournamentId, claim.attemptId), claim.userId, JSON.stringify(stands));
  return { added: row?.added ?? 0, board: row !== undefined || stands?.answer === hit.answer, gameIndex: run.game_index };
}

/** Everybody's board after points that came once their question was over; the next reveal would bring them too. */
async function tellBoard(tournamentId: string, gameIndex: number, now: number): Promise<void> {
  await wlLiveEngineInternals.applyAbsoluteStandings(tournamentId, gameIndex);
  const board = await wlLiveEngineInternals.topBoard(tournamentId, gameIndex, Number.MAX_SAFE_INTEGER);
  await sql.begin(async (tx) => {
    await wlEventsRepo.append(tx as unknown as typeof sql, { tournamentId, type: 'phase', payload: { sky_late: true, game_index: gameIndex, board }, redisTimeMs: now });
  });
}

/** One pass over the answers that wait: hands out what is settled, starts the searches of the rest. */
export async function wlSettleSkyClaims(io: QuizballServer, tournamentId: string, now: number, deps: JudgeDeps = showJudge): Promise<void> {
  const claims = (await wlSkyClaims(tournamentId)).sort((a, b) => a.until - b.until || a.elapsedMs - b.elapsedMs);
  if (claims.length === 0) return;
  const started = Date.now();
  // One read for everybody who typed the same.
  const rowKey = (c: WlSkyClaim) => `${c.questionId}|${answerKey(c.typed)}`;
  const texts = new Map(claims.map((c) => [rowKey(c), c]));
  const read = new Map(await Promise.all([...texts].map(async ([key, c]) => {
    const asked = await questionOf(c.questionId);
    const row = asked && await deps.store.get(c.questionId, answerKey(c.typed));
    return [key, { asked, row: row && !isDoubt(asked.prompt, row) ? row : null }] as const;
  })));

  const ready = claims.filter((c) => { const { asked, row } = read.get(rowKey(c))!; return !asked || row !== null || now >= c.until; });
  // One player's answers go one after the other, the first sent first: which one stands, and what it adds, depends on the others.
  const players = new Map<string, WlSkyClaim[]>();
  for (const claim of ready) players.set(claim.userId, [...(players.get(claim.userId) ?? []), claim]);
  const each = [...players.values()];
  let boardOf: number | null = null;
  const give = async (claim: WlSkyClaim) => {
    const { asked, row } = read.get(rowKey(claim))!;
    try {
      const given = await handOut(io, tournamentId, claim, asked, asked && row ? storedVerdict(asked.prompt, asked.matcher, row) : null);
      if (given?.board) boardOf = given.gameIndex;
    } catch (error) {
      logger.warn({ err: error, tournamentId, attemptId: claim.attemptId }, 'WL show: late answer failed');
      // Tried again as long as the show waits for it.
      if (now >= claim.until + WL_SKY_HAND_OUT_MS) await wlSkyClaimDone(tournamentId, claim).catch(() => undefined);
    }
  };
  for (let i = 0; i < each.length && Date.now() - started < PASS_MS; i += HAND_OUT_AT_ONCE) {
    await Promise.all(each.slice(i, i + HAND_OUT_AT_ONCE).map(async (mine) => { for (const claim of mine) await give(claim); }));
  }
  if (boardOf !== null) await tellBoard(tournamentId, boardOf, now);

  for (const c of texts.values()) {
    const { asked, row } = read.get(rowKey(c))!;
    if (asked && !row && now < c.until && !(await lookUp(asked, c.typed, now, deps))) break;
  }
}

/** Tells one player what became of an answer, and counts it when it was right. Null: not in this pass. */
async function handOut(io: QuizballServer, tournamentId: string, claim: WlSkyClaim, asked: Asked | null, verdict: Verdict | null): Promise<Awaited<ReturnType<typeof award>>> {
  let given: Awaited<ReturnType<typeof award>> = { added: 0, board: false, gameIndex: 0 };
  let hit: Award | null = null;
  if (asked && verdict?.fits) {
    const tier = verdict.answer !== null ? asked.prompt.answers[verdict.answer]!.tier : verdict.tier;
    hit = { answer: verdict.answer !== null ? String(verdict.answer) : wlSkyJudgedAnswer(verdict.name, tier), points: wlSkyTierPoints(tier) };
    // Another answer of this player is being judged for the same question: the better of the two counts, so that one first.
    if (await wlSkyCheckRunning(tournamentId, claim.attemptId, claim.userId)) return null;
    given = await award(tournamentId, claim, hit);
    if (!given) return null;
  }
  const result = !verdict ? 'unsure' : verdict.fits ? 'right' : 'wrong';
  if (asked && result !== 'right' && await firstRefusal({ ...claim, tournamentId }, claim.typed, 60_000)) {
    recordShowAnswer({}, claim.questionId, asked.evaluation, result === 'wrong' ? 'miss' : 'unknown', claim.typed);
  }
  const named = asked && hit ? wlSkyAnswerName(asked.evaluation, hit.answer) : null;
  io.to(`user:${claim.userId}`).emit('wl:sky_late', {
    tournamentId, attempt_id: claim.attemptId, typed: claim.typed, result, points: hit?.points ?? 0, added: given.added, elapsedMs: claim.elapsedMs,
    ...(hit ? { answer_id: hit.answer } : {}), ...(named ? { sky: named } : {}),
  });
  // Last: after a crash the player hears it twice rather than never.
  await wlSkyClaimDone(tournamentId, claim);
  logger.info({ tournamentId, attemptId: claim.attemptId, typed: claim.typed, result, added: given.added }, 'WL show: late answer settled');
  return given;
}
