import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a local clone with every migration applied):
 *   REWARDS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_rewards_test_coins
 * What the old ranked quiz pays with the Season 3 rewards on: 100 a match inside the ranked modes' shared day of 300.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));
const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const { rankedService } = await import('../../src/modules/ranked/ranked.service.js');
const { setRewardsEnabledForTests } = await import('../../src/modules/rewards/rewards.service.js');
const { config } = await import('../../src/core/config.js');
const { earnRankedCoins } = await import('../../src/modules/rank/rank.payout.js');

const DAY = '2026-12-22T10:00:00Z';
const newUser = async () => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, coins) VALUES (${id}, ${`oq-${id.slice(0, 8)}`}, 0)`;
  return id;
};
const coinsOf = async (id: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins);
const played = async (winner: string, loser: string, how = 'goals', at = DAY) => {
  const id = randomUUID();
  await db.sql`INSERT INTO matches (id, mode, status, current_q_index, total_questions, state_payload, ranked_context, winner_user_id, started_at, ended_at)
    VALUES (${id}, 'ranked', 'completed', 12, 12, ${db.sql.json({ winnerDecisionMethod: how })}, ${db.sql.json({ isPlacement: false })}, ${winner}, ${at}, ${at})`;
  await db.sql`INSERT INTO match_players (match_id, user_id, seat, total_points, correct_answers, goals, penalty_goals) VALUES (${id}, ${winner}, 1, 900, 6, 3, 0), (${id}, ${loser}, 2, 400, 3, 1, 0)`;
  return id;
};
const paidOn = async (matchId: string, userId: string) => (await db.sql<Array<{ c: number }>>`SELECT coins_awarded::int AS c FROM ranked_rp_changes WHERE match_id = ${matchId} AND user_id = ${userId}`)[0]?.c;

describe.skipIf(!url)('old ranked quiz coins on real Postgres', { timeout: 30_000 }, () => {
  afterAll(async () => { setRewardsEnabledForTests(null); await db.sql.end({ timeout: 5 }); });

  // First on purpose: nothing in this process has looked for the rewards tables yet, as right after a restart.
  it('a match settled before anything checked the rewards tables is paid by the new rule too', async () => {
    const flag = config.SEASON3_REWARDS_ENABLED;
    (config as { SEASON3_REWARDS_ENABLED: boolean }).SEASON3_REWARDS_ENABLED = true;
    try {
      const [a, b] = [await newUser(), await newUser()];
      await rankedService.settleCompletedRankedMatch(await played(a, b, 'forfeit'));
      expect([await coinsOf(a), await coinsOf(b)]).toEqual([100, 0]);
    } finally {
      (config as { SEASON3_REWARDS_ENABLED: boolean }).SEASON3_REWARDS_ENABLED = flag;
    }
  });

  it('pays 100 for the day\'s first three, win or lose, then nothing; a new day pays again', async () => {
    setRewardsEnabledForTests(true);
    const [a, b] = [await newUser(), await newUser()];
    for (const [i, want] of [100, 100, 100, 0].entries()) {
      const id = await played(i % 2 ? a : b, i % 2 ? b : a);
      const out = await rankedService.settleCompletedRankedMatch(id);
      expect([out?.byUserId[a]?.coinsAwarded, out?.byUserId[b]?.coinsAwarded]).toEqual([want, want]);
      expect([await paidOn(id, a), await paidOn(id, b)]).toEqual([want, want]);
    }
    expect([await coinsOf(a), await coinsOf(b)]).toEqual([300, 300]);
    await rankedService.settleCompletedRankedMatch(await played(a, b, 'goals', '2026-12-23T10:00:00Z'));
    expect(await coinsOf(a)).toBe(400);
  });

  it('settled twice at once or again later, it is paid once', async () => {
    setRewardsEnabledForTests(true);
    const [a, b] = [await newUser(), await newUser()];
    const id = await played(a, b);
    await Promise.all([rankedService.settleCompletedRankedMatch(id), rankedService.settleCompletedRankedMatch(id)]);
    const again = await rankedService.settleCompletedRankedMatch(id);
    expect(again?.byUserId[a]?.coinsAwarded).toBe(100);
    expect([await coinsOf(a), await coinsOf(b)]).toEqual([100, 100]);
  });

  it('shares its day with the other ranked games, and whoever walks out earns nothing', async () => {
    setRewardsEnabledForTests(true);
    const [a, b] = [await newUser(), await newUser()];
    await db.sql.begin((tx) => earnRankedCoins(tx, { userId: a, amount: 100, at: new Date(DAY), credit: true }));
    await db.sql.begin((tx) => earnRankedCoins(tx, { userId: a, amount: 100, at: new Date(DAY), credit: true }));
    await rankedService.settleCompletedRankedMatch(await played(a, b, 'forfeit'));
    await rankedService.settleCompletedRankedMatch(await played(a, b));
    expect(await coinsOf(a)).toBe(300);
    expect(await coinsOf(b)).toBe(100);
  });

  it('rewards off: the old amounts, as before', async () => {
    setRewardsEnabledForTests(false);
    const [a, b] = [await newUser(), await newUser()];
    await rankedService.settleCompletedRankedMatch(await played(a, b));
    expect([await coinsOf(a), await coinsOf(b)]).toEqual([700, 250]);
  });
});
