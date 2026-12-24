import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   KARMA_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5436/quizball_room_test_karma
 */
const db = await vi.hoisted(async () => {
  process.env.SEASON3_RANKED_GAMES = 'auction,football_grid,zone_match';
  process.env.KARMA_ENABLED = 'true';
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.KARMA_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.KARMA_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { karmaService } = await import('../../src/modules/karma/karma.service.js');
const { admitRatedTable } = await import('../../src/modules/rank/rank.admission.js');
const { rankSettleService } = await import('../../src/modules/rank/rank.settle.js');
const { rankService } = await import('../../src/modules/rank/rank.service.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
setRankLayerKnownForTests(true);

describe.skipIf(!url)('Karma on real Postgres', { timeout: 30_000 }, () => {
  let seasonId = 0;
  const user = async (ai = false) => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, nickname, is_ai, ai_kind) VALUES (${id}, ${`karma-${id.slice(0, 8)}`}, ${ai}, ${ai ? 'auction' : null})`;
    return id;
  };
  const clean = () => db.sql`DELETE FROM users WHERE nickname LIKE 'karma-%'`;
  beforeAll(clean);
  afterAll(async () => { await clean(); await db.sql.end({ timeout: 5 }); });
  beforeEach(async () => {
    await db.sql`TRUNCATE karma_votes, karma_quits, karma_events, player_karma, rating_changes, rated_outcomes, rated_admissions, game_ratings, seasons RESTART IDENTITY CASCADE`;
    [{ id: seasonId }] = await db.sql<Array<{ id: number }>>`INSERT INTO seasons (number, status) VALUES (3, 'open') RETURNING id`;
  });

  const seat = async (source: 'room' | 'auction', gameKey: string, people: string[], bots: string[] = []) => {
    const matchId = randomUUID();
    await db.sql.begin((tx) => admitRatedTable(tx as never, {
      source, matchId, gameKey, seasonId, ruleset: 'test',
      seats: [...people.map((userId) => ({ userId, kind: 'user' as const })), ...bots.map((userId) => ({ userId, kind: 'bot' as const, mmr: 1000, ephemeral: true as const }))],
    }));
    return matchId;
  };
  const end = async (source: 'room' | 'auction', gameKey: string, matchId: string, ids: string[], leavers: string[] = []) => {
    const sides = ids.map((userId, i) => ({ userId, result: i === 0 ? 'win' : 'loss', forfeit: leavers.includes(userId), points: 1, ...(ids.length > 2 ? { place: i + 1 } : {}) }));
    await db.sql`INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at)
      VALUES (${source}, ${matchId}, ${gameKey}, ${ids}::uuid[], ${db.sql.json({ kind: 'result', cause: leavers.length ? 'forfeit' : 'score', sides, playedMs: 90_000 } as never)}, clock_timestamp())`;
    expect(await rankSettleService.settle(source, matchId)).not.toBeNull();
  };
  const score = async (id: string) => (await karmaService.of([id])).get(id)!.score;
  const set = (id: string, value: number) => db.sql`INSERT INTO player_karma (user_id, score) VALUES (${id}, ${value}) ON CONFLICT (user_id) DO UPDATE SET score = ${value}`;

  it('Kick Off: a quit costs 10, a lost connection 5, staying gives 1, once however often it settles', async () => {
    const [a, b] = [await user(), await user()];
    await set(a, 50); await set(b, 84);
    const quit = await seat('room', 'zone_match', [a, b]);
    expect((await karmaService.forMatch(b, 'room', quit)).leave).toEqual({ score: 74, band: 'yellow', waitMinutes: 5 });
    await karmaService.markQuit('room', quit, b);
    await end('room', 'zone_match', quit, [a, b], [b]);
    await rankSettleService.settle('room', quit);
    expect([await score(a), await score(b)]).toEqual([51, 74]);
    expect((await karmaService.blockedUntil(b))?.blockedUntil).toBeTruthy();
    expect(await karmaService.blockedUntil(a)).toBeNull();
    expect((await rankService.resultFor(b, 'room', quit)).karma).toEqual({ delta: -10, score: 74 });
    const lost = await seat('room', 'zone_match', [a, b]);
    await end('room', 'zone_match', lost, [a, b], [b]);
    expect(await score(b)).toBe(69);
  });

  it('Quit pressed as the match ended anyway: it was finished', async () => {
    const [a, b] = [await user(), await user()];
    await set(b, 70);
    const m = await seat('room', 'zone_match', [a, b]);
    await karmaService.markQuit('room', m, b);
    await end('room', 'zone_match', m, [a, b]);
    expect(await score(b)).toBe(71);
  });

  it('Auction: the leaver pays at once and not again when the table settles; computer seats keep no karma', async () => {
    const [a, b, bot1, bot2] = [await user(), await user(), await user(true), await user(true)];
    const m = await seat('auction', 'auction', [a, b], [bot1, bot2]);
    await karmaService.leftAuction(m, b, 'quit');
    expect(await score(b)).toBe(90);
    await end('auction', 'auction', m, [a, bot1, bot2, b], [b]);
    expect(await score(b)).toBe(90);
    expect(await db.sql`SELECT user_id FROM player_karma WHERE user_id IN (${bot1}, ${bot2})`).toHaveLength(0);
  });

  it('a vote everyone agrees to switches karma off for that match only', async () => {
    const [a, b] = [await user(), await user()];
    const m = await seat('room', 'zone_match', [a, b]);
    expect((await karmaService.forMatch(a, 'room', m)).canStartVote).toBe(true);
    await karmaService.answer(a, 'room', m, { start: true });
    expect((await karmaService.forMatch(b, 'room', m)).vote).toMatchObject({ state: 'open', yes: 1, seats: 2, mine: null, startedByMe: false });
    await karmaService.answer(b, 'room', m, { yes: true });
    expect(await karmaService.forMatch(a, 'room', m)).toMatchObject({ off: true, leave: null, canStartVote: false });
    await karmaService.markQuit('room', m, b);
    await end('room', 'zone_match', m, [a, b], [b]);
    expect(await score(b)).toBe(100);
    const next = await seat('room', 'zone_match', [a, b]);
    await end('room', 'zone_match', next, [a, b], [b]);
    expect(await score(b)).toBe(95);
  });

  it('a no ends the vote, its starter cannot ask again, the other player still can; outsiders and ended matches cannot', async () => {
    const [a, b, stranger] = [await user(), await user(), await user()];
    const m = await seat('room', 'zone_match', [a, b]);
    await expect(karmaService.answer(stranger, 'room', m, { start: true })).rejects.toThrow('not_available');
    await karmaService.answer(a, 'room', m, { start: true });
    await expect(karmaService.answer(b, 'room', m, { start: true })).rejects.toThrow('not_available');
    await karmaService.answer(b, 'room', m, { yes: false });
    await expect(karmaService.answer(a, 'room', m, { start: true })).rejects.toThrow('not_available');
    expect((await karmaService.forMatch(b, 'room', m)).canStartVote).toBe(true);
    expect((await karmaService.forMatch(stranger, 'room', m)).me).toBeNull();
    await end('room', 'zone_match', m, [a, b]);
    await expect(karmaService.answer(b, 'room', m, { start: true })).rejects.toThrow('match_over');
  });

  it('a ranked game karma is not kept over changes nothing', async () => {
    const [a, b] = [await user(), await user()];
    const m = await seat('room', 'tenable', [a, b]);
    await end('room', 'tenable', m, [a, b], [b]);
    expect(await score(b)).toBe(100);
    expect((await karmaService.forMatch(a, 'room', m)).me).toBeNull();
  });

  it('leaving before the last answer is given is not made free by it', async () => {
    const [a, bot] = [await user(), await user(true)];
    const m = await seat('room', 'zone_match', [a], [bot]);
    const { later } = await karmaService.answer(a, 'room', m, { start: true });
    // A computer seat that agrees, three seconds from now.
    await db.sql`UPDATE karma_votes SET answers = ${db.sql.json([{ userId: a, yes: true, at: new Date().toISOString() }, { userId: bot, yes: true, at: new Date(Date.now() + 3_000).toISOString() }] as never)} WHERE match_id = ${m}`;
    expect(later.length).toBeLessThanOrEqual(1);
    await end('room', 'zone_match', m, [bot, a], [a]);
    expect(await score(a)).toBe(95);
  });

  it('a written-ahead answer is told only while the vote it belongs to is open', async () => {
    const [a, b] = [await user(), await user()];
    const m = await seat('auction', 'auction', [a, b], [await user(true), await user(true)]);
    const t = Date.now();
    const at = (ms: number) => new Date(t + ms).toISOString();
    await db.sql`INSERT INTO karma_votes (source, match_id, started_by, answers, seats, expires_at) VALUES ('auction', ${m}, ${a},
      ${db.sql.json([{ userId: a, yes: true, at: at(0) }, { userId: 'x', yes: true, at: at(3000) }, { userId: b, yes: false, at: at(4000) }, { userId: 'y', yes: true, at: at(5000) }] as never)}, 4, ${at(20_000)})`;
    expect(await karmaService.movedAt('auction', m, t + 3000)).toBe(true);
    expect(await karmaService.movedAt('auction', m, t + 5000)).toBe(false);
  });

  it('signing up takes the lower karma and the wait along', async () => {
    const [guest, member] = [await user(), await user()];
    const until = new Date(Date.now() + 3_600_000);
    await db.sql`INSERT INTO player_karma (user_id, score, blocked_until) VALUES (${guest}, 55, ${until}), (${member}, 90, NULL)`;
    await db.sql.begin((tx) => karmaService.claimTx(tx as never, guest, member));
    expect(await karmaService.blockedUntil(member)).toMatchObject({ score: 55, blockedUntil: until.toISOString() });
  });

  it('Auction: a vote that passes after a quit does not cover the one who left, even when the quit is counted late', async () => {
    const [a, b] = [await user(), await user()];
    const m = await seat('auction', 'auction', [a, b]);
    await karmaService.answer(a, 'auction', m, { start: true });
    await karmaService.markQuit('auction', m, b);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await karmaService.answer(b, 'auction', m, { yes: true });
    await end('auction', 'auction', m, [a, b], [b]);
    expect([await score(a), await score(b)]).toEqual([100, 90]);
  });
});
