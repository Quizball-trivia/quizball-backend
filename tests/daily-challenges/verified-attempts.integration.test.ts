import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (the rewards test clone, every migration applied incl. daily_challenge_attempts):
 *   REWARDS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_rewards_test
 * Server-verified classic dailies: one attempt a day, items opened one at a time, steps judged under the row lock
 * against the database clock, no answer before an item closes, settle once (completion + Season 3 daily reward), the
 * guest tray, the idle sweeper and the day-close rule. Sessions are invented (the selection code is mocked).
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const rewards = await import('../../src/modules/rewards/rewards.service.js');
const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');
const { dailyChallengeAttempts, sweepIdleAttempts } = await import('../../src/modules/daily-challenges/verified/attempt.service.js');
const { contentGaps } = await import('../../src/modules/content-gaps/content-gaps.recorder.js');
const { dailyChallengesController } = await import('../../src/modules/daily-challenges/daily-challenges.controller.js');

const SECRET = 'Zorvatheq';
const tfSession = () => ({
  challengeType: 'trueFalse', title: 'True or False', description: 'Invented', questionCount: 3, secondsPerQuestion: 15,
  questions: [true, false, true].map((answer, i) => ({ id: randomUUID(), category: 'Invented', difficulty: 'easy', prompt: `Invented statement ${i}`, trueLabel: 'True', falseLabel: 'False', correctAnswer: answer })),
});
const sniperSession = () => ({
  challengeType: 'statSniper', title: 'Stat Sniper', description: 'Invented', questionCount: 2, secondsPerQuestion: 30,
  questions: [{ id: randomUUID(), difficulty: 'easy', kind: 'count', prompt: 'Invented stat A', unit: '', value: 137, min: 0, max: 400, step: 1 }, { id: randomUUID(), difficulty: 'easy', kind: 'count', prompt: 'Invented stat B', unit: '', value: 9, min: 0, max: 40, step: 1 }],
});
const cardSession = () => ({
  challengeType: 'cardDetective', title: 'Card Detective', description: 'Invented', cardCount: 1, startCoins: 100, clueCosts: {}, wrongGuessCost: 15,
  cards: [{ id: randomUUID(), edition: 'e', editionLabel: 'Invented Ed', name: `Pavo ${SECRET}`, acceptedAnswers: [`Pavo ${SECRET}`], overall: 87, position: 'ST', nation: 'Nowhere', nationCode: 'xx', league: 'Invented League', club: 'Invented Club', stats: { pac: 81, sho: 82, pas: 83, dri: 84, def: 35, phy: 76 }, faceUrl: 'https://example.invalid/f.png', difficulty: 'easy' }],
});

const countdownSession = () => ({
  challengeType: 'countdown', title: 'Countdown', description: 'Invented', roundCount: 1, secondsPerRound: 30,
  rounds: [{ id: randomUUID(), prompt: 'Invented list', answerGroups: [{ id: 'g1', display: 'Tarvin Quellbrook', acceptedAnswers: ['Tarvin Quellbrook'] }, { id: 'g2', display: 'Ezio Galterone', acceptedAnswers: ['Ezio Galterone'] }] }],
});

const newUser = async () => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, coins) VALUES (${id}, ${`dc-${id.slice(0, 8)}`}, false, 0)`;
  return id;
};
const member = (userId: string) => ({ kind: 'member' as const, userId });
const today = () => new Date().toISOString().slice(0, 10);
const finishesOf = (ref: string) => db.sql<Array<{ outcome: string; kind: string; good: boolean; game_key: string; reason: string | null }>>`
  SELECT outcome, kind, good, game_key, reason FROM reward_finishes WHERE source = 'daily_challenge' AND ref = ${ref}`;
/** Tests play in milliseconds: the first item opened a minute ago (the minimum play time is a real-time rule). */
const backdate = (id: string) => db.sql`UPDATE daily_challenge_attempts SET first_opened_at = now() - interval '1 minute' WHERE id = ${id}`;
const coinsOf = async (id: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins);

async function playTrueFalse(userId: string, answers: Array<boolean | null>) {
  const start = await dailyChallengeAttempts.start(member(userId), 'trueFalse', 'en') as any;
  let attempt = start.attempt;
  for (const [i, value] of answers.entries()) {
    attempt = (await dailyChallengeAttempts.open(member(userId), attempt.id, i)).attempt;
    if (i === 0) await backdate(attempt.id);
    const out = await dailyChallengeAttempts.act(member(userId), attempt.id, { index: i, version: attempt.version, action: { type: 'answer', value } });
    attempt = out.attempt;
  }
  return { start, attempt };
}

describe.skipIf(!url)('Verified classic dailies on real Postgres', { timeout: 30_000 }, () => {
  let session: ReturnType<typeof tfSession>;
  beforeAll(async () => {
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
    for (const [type, settings] of [
      ['moneyDrop', { categoryIds: [], challengeType: 'moneyDrop', questionCount: 2, startingMoney: 1000, secondsPerQuestion: 30 }],
      ['trueFalse', { categoryIds: [], challengeType: 'trueFalse', questionCount: 3, secondsPerQuestion: 15 }],
      ['statSniper', { categoryIds: [], challengeType: 'statSniper', questionCount: 2, secondsPerQuestion: 30 }],
      ['cardDetective', { challengeType: 'cardDetective', cardCount: 1 }],
      ['countdown', { categoryIds: [], challengeType: 'countdown', roundCount: 1, secondsPerRound: 30 }],
    ] as const) {
      await db.sql`
        INSERT INTO daily_challenge_configs (challenge_type, is_active, coin_reward, xp_reward, settings)
        VALUES (${type}, true, 999, 40, ${db.sql.json(settings as never)})
        ON CONFLICT (challenge_type) DO UPDATE SET is_active = true, xp_reward = 40, settings = EXCLUDED.settings`;
    }
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    vi.restoreAllMocks();
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(() => {
    rewards.setRewardsEnabledForTests(true);
    session = tfSession();
    vi.spyOn(dailyChallengesService, 'getChallengeSession').mockImplementation(async (_u, type) => (
      type === 'trueFalse' ? structuredClone(session) : type === 'statSniper' ? sniperSession() : type === 'countdown' ? countdownSession() : cardSession()) as never);
    vi.spyOn(dailyChallengesService, 'getGuestChallengeSession').mockImplementation(async () => sniperSession() as never);
  });

  it('serves no answer and no question id before an item closes; items open one at a time', async () => {
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    const json = JSON.stringify(start);
    expect(json).not.toContain('correctAnswer');
    for (const q of session.questions) expect(json).not.toContain(q.id);
    expect(start.attempt.items).toEqual([null, null, null]);
    expect(start.questionCount).toBe(3);
    const opened = await dailyChallengeAttempts.open(member(u), start.attempt.id, 0);
    expect(opened.attempt.items[0]).toMatchObject({ prompt: 'Invented statement 0' });
    expect(opened.attempt.items[1]).toBeNull();
    expect(JSON.stringify(opened)).not.toContain('correctAnswer');
    // Item 2 cannot be opened before item 1 is played.
    expect((await dailyChallengeAttempts.open(member(u), start.attempt.id, 1)).stale).toBe(true);
    const card = await newUser();
    const cd = await dailyChallengeAttempts.start(member(card), 'cardDetective', 'en') as any;
    const cdOpen = await dailyChallengeAttempts.open(member(card), cd.attempt.id, 0);
    expect(JSON.stringify(cdOpen)).not.toContain(SECRET);
    expect(JSON.stringify(cdOpen)).not.toContain('example.invalid');
  });

  it('judges on the server, settles once: completion with the server score, XP, and the token 25 coins of a daily', async () => {
    const u = await newUser();
    const { attempt } = await playTrueFalse(u, [true, false, true]);
    expect(attempt.state).toBe('finished');
    expect(attempt.result).toMatchObject({ score: 3, perfect: true, played: true, completion: { xpAwarded: 40 }, rewards: { outcome: 'counted' } });
    const [completion] = await db.sql<Array<{ score: number; coins_awarded: number }>>`
      SELECT score, coins_awarded FROM daily_challenge_completions WHERE user_id = ${u} AND challenge_type = 'trueFalse' AND challenge_day = ${today()}`;
    expect(completion).toMatchObject({ score: 3, coins_awarded: 0 });
    expect(await finishesOf(attempt.id)).toEqual([expect.objectContaining({ outcome: 'counted', kind: 'daily', good: true, game_key: 'dc:trueFalse' })]);
    const [receipt] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM reward_receipts WHERE user_id = ${u} AND kind = 'first_finish'`;
    expect(receipt!.coins).toBe(25);
    expect(attempt.reveals[0]).toMatchObject({ correctAnswer: true });
    await expect(dailyChallengeAttempts.start(member(u), 'trueFalse', 'en')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a wrong answer pays the same token 25 (no bonus for a perfect score any more)', async () => {
    const u = await newUser();
    const { attempt } = await playTrueFalse(u, [true, true, true]);
    expect(attempt.result).toMatchObject({ score: 2, perfect: false });
    const [receipt] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM reward_receipts WHERE user_id = ${u} AND kind = 'first_finish'`;
    expect(receipt!.coins).toBe(25);
  });

  it('one attempt a day: a second start (or two at once) resumes the same set', async () => {
    const u = await newUser();
    const [a, b] = await Promise.all([
      dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as Promise<any>,
      dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as Promise<any>,
    ]);
    expect(a.attempt.id).toBe(b.attempt.id);
    session = tfSession();
    const again = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    expect(again.attempt.id).toBe(a.attempt.id);
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM daily_challenge_attempts WHERE user_id = ${u}`;
    expect(n).toBe(1);
  });

  it('a retried or out-of-order step is stale and changes nothing', async () => {
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    const opened = await dailyChallengeAttempts.open(member(u), start.attempt.id, 0);
    const first = await dailyChallengeAttempts.act(member(u), start.attempt.id, { index: 0, version: opened.attempt.version, action: { type: 'answer', value: false } });
    expect(first.feedback).toEqual({ correct: false });
    const retry = await dailyChallengeAttempts.act(member(u), start.attempt.id, { index: 0, version: opened.attempt.version, action: { type: 'answer', value: true } });
    expect(retry.stale).toBe(true);
    expect(retry.attempt.reveals[0]).toMatchObject({ correct: false });
    const wrongIndex = await dailyChallengeAttempts.act(member(u), start.attempt.id, { index: 2, version: retry.attempt.version, action: { type: 'answer', value: true } });
    expect(wrongIndex.stale).toBe(true);
    await expect(dailyChallengeAttempts.act(member(u), start.attempt.id, { index: 0, version: 0, action: { type: 'nope' } })).resolves.toMatchObject({ stale: true });
  });

  it('returns completed on the first resume when the expired Money Drop question ends the run', async () => {
    const player = member(await newUser());
    vi.mocked(dailyChallengesService.getChallengeSession).mockResolvedValueOnce({
      challengeType: 'moneyDrop', title: 'Money Drop', description: 'Invented', questionCount: 2,
      secondsPerQuestion: 30, startingMoney: 1000,
      questions: ['A', 'B'].map(prompt => ({ id: randomUUID(), category: 'Invented', difficulty: 'easy',
        prompt, options: ['North', 'West', 'East', 'South'], correctAnswerIndex: 0 })),
    } as never);
    const { attempt } = await dailyChallengeAttempts.start(player, 'moneyDrop', 'en') as { attempt: { id: string } };
    await dailyChallengeAttempts.open(player, attempt.id, 0);
    await db.sql`UPDATE daily_challenge_attempts SET item_deadline = now() - interval '1 minute' WHERE id = ${attempt.id}`;
    for (let i = 0; i < 2; i++) {
      await expect(dailyChallengeAttempts.start(player, 'moneyDrop', 'en')).rejects.toMatchObject({
        code: 'DAILY_CHALLENGE_ALREADY_COMPLETED',
      });
    }
    expect((await dailyChallengeAttempts.get(player, attempt.id)).attempt).toMatchObject({ state: 'finished', score: 0 });
    expect(await coinsOf(player.userId)).toBe(0);
  });

  it('server time: a step after the deadline (+ grace) is a timeout; another player cannot touch the attempt', async () => {
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    const opened = await dailyChallengeAttempts.open(member(u), start.attempt.id, 0);
    await db.sql`UPDATE daily_challenge_attempts SET item_deadline = now() - interval '5 seconds' WHERE id = ${start.attempt.id}`;
    const late = await dailyChallengeAttempts.act(member(u), start.attempt.id, { index: 0, version: opened.attempt.version, action: { type: 'answer', value: true } });
    expect(late.stale).toBe(true);
    expect(late.attempt.resolved[0]).toBe(true);
    expect(late.attempt.reveals[0]).toMatchObject({ correct: false, picked: null });
    const other = await newUser();
    await expect(dailyChallengeAttempts.get(member(other), start.attempt.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a run nobody played (every item timed out) completes but counts for nothing', async () => {
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    let attempt = start.attempt;
    for (let i = 0; i < 3; i += 1) {
      attempt = (await dailyChallengeAttempts.open(member(u), attempt.id, i)).attempt;
      attempt = (await dailyChallengeAttempts.act(member(u), attempt.id, { index: i, version: attempt.version, action: { type: 'timeout' } })).attempt;
    }
    expect(attempt.result).toMatchObject({ score: 0, played: false });
    expect(await finishesOf(attempt.id)).toEqual([expect.objectContaining({ outcome: 'not_eligible', reason: 'no_answer' })]);
    expect(await coinsOf(u)).toBe(0);
  });

  it("a run finished after its UTC day closed keeps that day's completion and earns no reward", async () => {
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    await db.sql`UPDATE daily_challenge_attempts SET challenge_day = challenge_day - 1 WHERE id = ${start.attempt.id}`;
    let attempt = start.attempt;
    for (const [i, value] of [true, false, true].entries()) {
      attempt = (await dailyChallengeAttempts.open(member(u), attempt.id, i)).attempt;
      if (i === 0) await backdate(attempt.id);
      attempt = (await dailyChallengeAttempts.act(member(u), attempt.id, { index: i, version: attempt.version, action: { type: 'answer', value } })).attempt;
    }
    expect(attempt.result).toMatchObject({ score: 3, rewards: null });
    expect(await finishesOf(attempt.id)).toEqual([]);
    const [row] = await db.sql<Array<{ d: string }>>`SELECT challenge_day::text AS d FROM daily_challenge_completions WHERE user_id = ${u}`;
    expect(row!.d).not.toBe(today());
  });

  it('the idle sweeper settles a left attempt with what it earned', async () => {
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'trueFalse', 'en') as any;
    const opened = await dailyChallengeAttempts.open(member(u), start.attempt.id, 0);
    await backdate(start.attempt.id);
    await dailyChallengeAttempts.act(member(u), start.attempt.id, { index: 0, version: opened.attempt.version, action: { type: 'answer', value: true } });
    await db.sql`UPDATE daily_challenge_attempts SET updated_at = now() - interval '20 minutes' WHERE id = ${start.attempt.id}`;
    expect(await sweepIdleAttempts()).toBeGreaterThanOrEqual(1);
    const { attempt } = await dailyChallengeAttempts.get(member(u), start.attempt.id);
    expect(attempt.state).toBe('finished');
    expect(attempt.result).toMatchObject({ score: 1, perfect: false, played: true });
    expect(await finishesOf(attempt.id)).toEqual([expect.objectContaining({ outcome: 'counted' })]);
  });

  it('a Countdown round nobody came back to still leaves the guesses it refused', async () => {
    const kept = vi.spyOn(contentGaps, 'recordAll');
    const u = await newUser();
    const start = await dailyChallengeAttempts.start(member(u), 'countdown', 'en') as any;
    let { attempt } = await dailyChallengeAttempts.open(member(u), start.attempt.id, 0) as any;
    for (const text of ['Tarvin Quellbrook', 'Oskarvel']) ({ attempt } = await dailyChallengeAttempts.act(member(u), attempt.id, { index: 0, version: attempt.version, action: { type: 'guess', text } }) as any);
    expect(JSON.stringify(attempt)).not.toContain('Oskarvel');
    await db.sql`UPDATE daily_challenge_attempts SET updated_at = now() - interval '20 minutes' WHERE id = ${start.attempt.id}`;
    kept.mockClear();
    expect(await sweepIdleAttempts()).toBeGreaterThanOrEqual(1);
    expect(kept.mock.calls.flatMap(([gaps]) => gaps)).toMatchObject([{ game: 'countdown', verdict: 'miss', text: 'Oskarvel', mode: 'daily', locale: 'en' }]);
  });

  it('a guest plays Stat Sniper as an attempt: the tray gets Matchday 1 + Debut, no coins; a replay is a new attempt', async () => {
    const [{ id: guestId }] = await db.sql<Array<{ id: string }>>`INSERT INTO guest_sessions (token_hash) VALUES (${randomUUID()}) RETURNING id`;
    const guest = { kind: 'guest' as const, guestId };
    const start = await dailyChallengeAttempts.start(guest, 'statSniper', 'en') as any;
    expect(JSON.stringify(start)).not.toContain('"value"');
    let attempt = start.attempt;
    for (const [i, value] of [137, 9].entries()) {
      attempt = (await dailyChallengeAttempts.open(guest, attempt.id, i)).attempt;
      if (i === 0) await backdate(attempt.id);
      attempt = (await dailyChallengeAttempts.act(guest, attempt.id, { index: i, version: attempt.version, action: { type: 'guess', value } })).attempt;
    }
    expect(attempt.result).toMatchObject({ score: 100, perfect: true });
    const [tray] = await db.sql<Array<{ coins: number; debut: boolean }>>`SELECT coins, debut FROM reward_guest_trays WHERE guest_id = ${guestId}`;
    expect(tray).toMatchObject({ debut: true });
    const [fin] = await db.sql<Array<{ outcome: string; coins: number }>>`SELECT outcome, coins FROM reward_guest_finishes WHERE guest_id = ${guestId}`;
    expect(fin).toMatchObject({ outcome: 'tray_only', coins: 0 });
    const replay = await dailyChallengeAttempts.start(guest, 'statSniper', 'en') as any;
    expect(replay.attempt.id).not.toBe(attempt.id);
  });

  it('flag on: the legacy completion is refused; flag off: today\'s session and completion, no attempt', async () => {
    const res = () => { const out: { body?: unknown } = {}; return { out, json: (body: unknown) => { out.body = body; } }; };
    const u = await newUser();
    const req = (body?: unknown) => ({ user: { id: u, role: 'user' }, validated: { params: { challengeType: 'trueFalse' }, query: {}, body }, headers: {} }) as never;
    await expect(dailyChallengesController.complete(req({ score: 3 }), res() as never)).rejects.toMatchObject({ statusCode: 409 });
    rewards.setRewardsEnabledForTests(false);
    const r = res();
    await dailyChallengesController.createSession(req(), r as never);
    expect(r.out.body).toMatchObject({ questions: expect.arrayContaining([expect.objectContaining({ correctAnswer: expect.any(Boolean) })]) });
    expect(r.out.body).not.toHaveProperty('attempt');
    const [{ n }] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM daily_challenge_attempts WHERE user_id = ${u}`;
    expect(n).toBe(0);
    await expect(dailyChallengeAttempts.get(member(u), randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  });
});
