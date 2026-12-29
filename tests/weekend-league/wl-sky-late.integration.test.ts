import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';

/**
 * Opt-in, real PostgreSQL and Redis: a local database with the migrations applied, and a Redis nobody else uses:
 *   WL_SKY_LATE_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/quizball_room_test_show_late
 *   WL_SKY_LATE_TEST_REDIS_URL=redis://127.0.0.1:6511
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ sql: new Proxy(function () {}, { apply: (_t, _s, args) => (db.sql as unknown as (...a: unknown[]) => unknown)(...args), get: (_t, key) => Reflect.get(db.sql, key) }) }));
const { createClient } = await import('redis');
const redis = createClient({ url: process.env.WL_SKY_LATE_TEST_REDIS_URL ?? 'redis://127.0.0.1:1' });
vi.mock('../../src/modules/weekend-league/wl-redis.js', async (original) => ({
  ...(await original<object>()), wlRedis: () => redis, wlRedisNowMs: async () => (await redis.time()).getTime(),
}));

import type { Reading } from '../../src/modules/open-answers/open-answers.check.js';
import type { QuizballServer } from '../../src/realtime/socket-server.js';
import { wlEngineLive } from '../../src/modules/weekend-league/wl-engine.adapter.js';
import { answersKey, closedKey, SKY_ADMIT_SCRIPT, wlAcceptAnswer, wlAnswerHotCacheInternals, wlLiveEngineInternals } from '../../src/modules/weekend-league/wl-live-engine.js';
import { showJudge, wlSkyClaim, wlSkyClaims } from '../../src/modules/weekend-league/wl-sky-check.js';
import { wlSettleSkyClaims } from '../../src/modules/weekend-league/wl-sky-late.js';

const url = process.env.WL_SKY_LATE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^/]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z_]+$/.test(url)) throw new Error('Isolated local test database required');

// Invented universe: none of these players exist.
const evaluation = {
  people: true, kind: 'footballer', rule: 'Any footballer who wore the red shirt.', open: true,
  answers: [{ n: { en: 'Zorvan Peltik' }, a: [], t: 0 }, { n: { en: 'Tibor Quennel' }, a: [], t: 4 }],
};
const said = (over: Partial<Reading>): Reading => ({ verdict: 'yes', name: '', rarity: 3, source: null, ...over });
const pushed: Array<{ room: string; event: string; data: Record<string, unknown> }> = [];
const io = { to: (room: string) => ({ emit: (event: string, data: Record<string, unknown>) => { pushed.push({ room, event, data }); } }) } as unknown as QuizballServer;
const now = async () => (await redis.time()).getTime();

describe.skipIf(!url)('a show answer whose check ends after the question', () => {
  let t = '';
  let attempt = '';
  let users: string[] = [];
  const search = vi.fn(async (_q: unknown, typed: string): Promise<Reading | null> => said({ name: typed }));

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 4, onnotice: () => undefined });
    await redis.connect();
    // The model never knows: everything the list does not hold needs a search.
    Object.assign(showJudge, { enabled: () => true, take: async () => true, recall: async (_q: unknown, typed: string) => said({ verdict: 'unsure', name: typed }), search });
  });
  afterAll(async () => { await redis.quit(); await db.sql.end(); });

  /** Question `index` of a round of three, open for `ms` more. */
  async function question(index: number, ms: number): Promise<string> {
    const at = await now();
    const [q] = await db.sql<{ question_id: string }[]>`
      INSERT INTO wl_questions (tournament_id, game_index, round_index, question_index, kind, payload, evaluation)
      VALUES (${t}, 0, 0, ${index}, 'sky_shot', ${db.sql.json({ prompt: { en: `Name a red shirt footballer ${index}` } })}, ${db.sql.json(evaluation)}) RETURNING question_id`;
    const [run] = await db.sql<{ attempt_id: string }[]>`
      INSERT INTO wl_question_runs (tournament_id, game_index, round_index, question_index, question_id, status, playable_at_ms, deadline_at_ms)
      VALUES (${t}, 0, 0, ${index}, ${q!.question_id}, 'dispatched', ${at - 5_000}, ${at + ms}) RETURNING attempt_id`;
    return run!.attempt_id;
  }
  const close = async (id: string) => {
    const [run] = await db.sql`SELECT * FROM wl_question_runs WHERE attempt_id = ${id}`;
    await wlLiveEngineInternals.freezeAndReveal(t, run as never, await now());
  };
  const say = (answer: string, user = 0, id = attempt) => wlAcceptAnswer({ tournamentId: t, attemptId: id, userId: users[user]!, answer });
  /** Two passes: the first starts the searches, the second hands out what they found. */
  const settle = async () => { await wlSettleSkyClaims(io, t, await now()); await new Promise((r) => { setTimeout(r, 60); }); await wlSettleSkyClaims(io, t, await now()); };
  const stored = async (user = 0, id = attempt) => (await db.sql`SELECT answer, points, elapsed_ms, time_charge_ms FROM wl_answers WHERE attempt_id = ${id} AND user_id = ${users[user]!}`)[0];
  const show = async () => (await db.sql`SELECT * FROM wl_tournaments WHERE id = ${t}`)[0] as never;

  beforeEach(async () => {
    await redis.flushDb();
    pushed.length = 0;
    search.mockReset().mockImplementation(async (_q, typed) => said({ name: typed }));
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO wl_tournaments (is_test, status, config) VALUES (true, 'game_live', ${db.sql.json({ single_game: true, question_time_ms: 10_000, show_rounds: [{ kind: 'sky_shot', count: 3 }] } as never)}) RETURNING id`;
    t = row!.id;
    users = [];
    for (const name of ['a', 'b']) {
      const [user] = await db.sql<{ id: string }[]>`INSERT INTO users (nickname) VALUES (${`late-${name}-${t.slice(0, 8)}`}) RETURNING id`;
      users.push(user!.id);
      await db.sql`INSERT INTO wl_entries (tournament_id, user_id, state) VALUES (${t}, ${user!.id}, 'playing')`;
      await db.sql`INSERT INTO wl_game_participants (tournament_id, game_index, user_id) VALUES (${t}, 0, ${user!.id})`;
    }
    attempt = await question(0, 20_000);
  });

  it('counts while the question is still open', async () => {
    expect(await say('Naro Fintz')).toEqual({ accepted: false, reason: 'later', lock_ms: 0 });
    await settle();
    expect(pushed).toEqual([{ room: `user:${users[0]}`, event: 'wl:sky_late', data: expect.objectContaining({ attempt_id: attempt, typed: 'Naro Fintz', result: 'right', points: 85, added: 85, sky: { name: { en: 'Naro Fintz' }, tier: 3 } }) }]);
    expect(await say('Zorvan Peltik')).toMatchObject({ accepted: true, points: 85 });
    expect(await wlSkyClaims(t)).toEqual([]);
    await close(attempt);
    expect(await stored()).toMatchObject({ answer: 'j:3:Naro Fintz', points: 85 });
  });

  it('counts after the reveal, with the time it was sent, and everybody gets the new board', async () => {
    await say('Naro Fintz');
    const [claim] = await wlSkyClaims(t);
    await close(attempt);
    expect(await stored()).toBeUndefined();
    await settle();
    expect(await stored()).toEqual({ answer: 'j:3:Naro Fintz', points: 85, elapsed_ms: claim!.elapsedMs, time_charge_ms: claim!.elapsedMs });
    const events = await db.sql`SELECT payload FROM wl_events WHERE tournament_id = ${t} AND type = 'phase'`;
    expect(events).toHaveLength(1);
    expect((events[0]!.payload as { board: unknown[] }).board[0]).toMatchObject({ user_id: users[0], points: 85, rank: 1 });
    expect(pushed[0]!.data).toMatchObject({ result: 'right', added: 85 });
    await settle();
    expect(pushed).toHaveLength(1);
  });

  it('the better of two answers counts, before and after the question closed', async () => {
    await say('Naro Fintz');
    expect(await say('Zorvan Peltik')).toMatchObject({ accepted: true, points: 10 });
    await say('Naro Fintz', 1);
    expect(await say('Tibor Quennel', 1)).toMatchObject({ accepted: true, points: 100 });
    await close(attempt);
    await settle();
    expect((await stored())!.points).toBe(85);
    expect((await stored(1))!.points).toBe(100);
    expect(pushed.map((p) => p.data.added).sort()).toEqual([0, 75]);
    // Both typed the same: one search for the two of them.
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('a better answer on its way when the late one arrives still counts; one sent after it does not', async () => {
    await say('Naro Fintz');
    await settle();
    const aKey = answersKey(t, attempt);
    const held = JSON.parse((await redis.hGet(aKey, users[0]!))!) as { late: number };
    const admit = (sentMs: number) => redis.eval(SKY_ADMIT_SCRIPT, {
      keys: [aKey, closedKey(t, attempt), 'lock', 'last'],
      arguments: [users[0]!, JSON.stringify({ answer: '1', correct: true, points: 100, elapsedMs: 1 }), String(held.late + 60_000), '600', '1000', 'x', String(sentMs), '100'],
    });
    expect(await admit(held.late + 5)).toEqual([0]);
    expect(await admit(held.late - 5)).toEqual([1]);
    expect(await say('Naro Fintz')).toMatchObject({ points: 100 });
  });

  it('gives back the better points when the reply is asked for again after the question', async () => {
    await say('Naro Fintz');
    await say('Zorvan Peltik');
    await close(attempt);
    await settle();
    await db.sql`UPDATE wl_question_runs SET deadline_at_ms = playable_at_ms + 1 WHERE attempt_id = ${attempt}`;
    wlAnswerHotCacheInternals.caches.runHotCache.clear();
    expect(await say('Zorvan Peltik')).toMatchObject({ accepted: true, points: 85 });
  });

  it('an answer sent before the late one came is judged, though the late one is read first', async () => {
    await redis.hSet(answersKey(t, attempt), users[0]!, JSON.stringify({ answer: 'j:3:Naro Fintz', correct: true, points: 85, elapsedMs: 900, late: (await now()) + 60_000 }));
    expect(await say('Zorvan Peltik')).toMatchObject({ accepted: true, points: 85 });
    expect(await say('Tibor Quennel')).toMatchObject({ accepted: true, points: 100 });
  });

  it('of one player\'s late answers worth the same, the one sent first gives the time; of better ones the best stands', async () => {
    const [run] = await db.sql<{ question_id: string }[]>`SELECT question_id FROM wl_question_runs WHERE attempt_id = ${attempt}`;
    const until = (await now()) + 20_000;
    search.mockImplementation(async (_q, typed) => said({ name: typed, rarity: typed === 'Celo Dravik' ? 4 : 3 }));
    await close(attempt);
    const send = (user: number, typed: string, elapsedMs: number) => wlSkyClaim(t, { attemptId: attempt, questionId: run!.question_id, userId: users[user]!, typed, elapsedMs, until });
    await send(0, 'Evo Frink', 8_000);
    await send(0, 'Naro Fintz', 2_000);
    await send(1, 'Naro Fintz', 3_000);
    await send(1, 'Celo Dravik', 9_000);
    await settle();
    expect(await stored()).toMatchObject({ answer: 'j:3:Naro Fintz', points: 85, time_charge_ms: 2_000 });
    expect(await stored(1)).toMatchObject({ points: 100, time_charge_ms: 9_000 });
    expect(pushed.filter((p) => p.room === `user:${users[1]}`).map((p) => p.data.added)).toEqual([85, 15]);
    expect(JSON.parse((await redis.hGet(answersKey(t, attempt), users[1]!))!)).toMatchObject({ points: 100 });
  });

  it('the first of two equal answers gives the time also when it is settled last, before and after the question closed', async () => {
    const [run] = await db.sql<{ question_id: string }[]>`SELECT question_id FROM wl_question_runs WHERE attempt_id = ${attempt}`;
    const until = (await now()) + 20_000;
    const send = (user: number, typed: string, elapsedMs: number) => wlSkyClaim(t, { attemptId: attempt, questionId: run!.question_id, userId: users[user]!, typed, elapsedMs, until });
    await send(0, 'Evo Frink', 8_000);
    await settle();
    await send(0, 'Naro Fintz', 2_000);
    await settle();
    await send(1, 'Evo Frink', 8_000);
    await close(attempt);
    await settle();
    await send(1, 'Naro Fintz', 2_000);
    await settle();
    expect(await stored()).toMatchObject({ points: 85, time_charge_ms: 2_000 });
    expect(await stored(1)).toMatchObject({ points: 85, time_charge_ms: 2_000 });
    expect(pushed.map((p) => p.data.added)).toEqual([85, 0, 85, 0]);
  });

  it('a no and a doubt give nothing and are said', async () => {
    search.mockImplementation(async (_q, typed) => said({ verdict: typed === 'Bruk Ostra' ? 'no' : 'unsure', name: typed }));
    await say('Bruk Ostra');
    await say('Odd One', 1);
    await close(attempt);
    await settle();
    expect(pushed.map((p) => p.data.result).sort()).toEqual(['unsure', 'wrong']);
    expect(await db.sql`SELECT 1 FROM wl_answers WHERE attempt_id = ${attempt}`).toHaveLength(0);
    expect(await wlSkyClaims(t)).toEqual([]);
  });

  it('the final result waits for the check, never longer than its time', async () => {
    await db.sql`UPDATE wl_question_runs SET status = 'revealed', revealed_at_ms = 1 WHERE attempt_id = ${attempt}`;
    await question(1, -1).then((id) => db.sql`UPDATE wl_question_runs SET status = 'revealed', revealed_at_ms = 1 WHERE attempt_id = ${id}`);
    attempt = await question(2, 20_000);
    let release = () => {};
    search.mockImplementation((_q, typed) => new Promise((resolve) => { release = () => resolve(said({ name: typed })); }));
    await say('Naro Fintz');
    await close(attempt);
    await db.sql`UPDATE wl_question_runs SET revealed_at_ms = 1 WHERE attempt_id = ${attempt}`;
    await settle();
    await wlEngineLive.advance(await show(), await now());
    expect((await show() as { status: string }).status).toBe('game_live');
    // Its time is up, but it was not looked at since: still waited for, and not for ever.
    const [claim] = await wlSkyClaims(t);
    await wlEngineLive.advance(await show(), claim!.until + 1);
    expect((await show() as { status: string }).status).toBe('game_live');
    release();
    await settle();
    await wlEngineLive.advance(await show(), await now());
    expect((await show() as { status: string }).status).toBe('completed');
    expect((await db.sql`SELECT user_id, score FROM wl_game_results WHERE tournament_id = ${t} AND rank = 1`)[0]).toEqual({ user_id: users[0], score: 85 });
  });

  it('an answer nobody could settle in time is let go', async () => {
    search.mockImplementation(async () => null);
    await say('Naro Fintz');
    const [claim] = await wlSkyClaims(t);
    await settle();
    expect(await wlSkyClaims(t)).toHaveLength(1);
    await wlSettleSkyClaims(io, t, claim!.until);
    expect(await wlSkyClaims(t)).toEqual([]);
    expect(pushed.map((p) => p.data.result)).toEqual(['unsure']);
  });

  it('three hundred players with the same answer get their points in one pass', async () => {
    const at = await now();
    await close(attempt);
    const crowd = await db.sql<{ id: string }[]>`INSERT INTO users (nickname) SELECT ${`crowd-${t.slice(0, 8)}-`} || n FROM generate_series(1, 300) n RETURNING id`;
    await db.sql`INSERT INTO wl_game_participants (tournament_id, game_index, user_id) SELECT ${t}, 0, u FROM unnest(${db.sql.array(crowd.map((u) => u.id))}::uuid[]) u`;
    const [run] = await db.sql<{ question_id: string }[]>`SELECT question_id FROM wl_question_runs WHERE attempt_id = ${attempt}`;
    for (const u of crowd) await wlSkyClaim(t, { attemptId: attempt, questionId: run!.question_id, userId: u.id, typed: 'Naro Fintz', elapsedMs: 900, until: at + 20_000 });
    await settle();
    expect((await db.sql`SELECT count(*)::int AS n FROM wl_answers WHERE attempt_id = ${attempt} AND points = 85`)[0]!.n).toBe(300);
    expect(search).toHaveBeenCalledTimes(1);
    expect(pushed).toHaveLength(300);
    expect(await db.sql`SELECT 1 FROM wl_events WHERE tournament_id = ${t} AND type = 'phase'`).toHaveLength(1);
  });

  it('starts four searches at once and leaves the rest for later', async () => {
    const release: Array<() => void> = [];
    search.mockImplementation((_q, typed) => new Promise((resolve) => { release.push(() => resolve(said({ name: typed }))); }));
    for (const [i, name] of ['Aro Bintz', 'Celo Dravik', 'Evo Frink'].entries()) { await say(name, 0); await say(`${name.split(' ')[1]}ov Hask${i}`, 1); }
    await settle();
    expect(search).toHaveBeenCalledTimes(4);
    release.splice(0).forEach((go) => go());
    await settle();
    await settle();
    expect(search).toHaveBeenCalledTimes(6);
  });
});
