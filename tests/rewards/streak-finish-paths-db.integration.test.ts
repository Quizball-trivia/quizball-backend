import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (REWARDS_TEST_DATABASE_URL, a local clone with every migration applied): the Auction and the
 * unranked Tic Tac Toe finish paths count an online win for the daily streak exactly once. The real Auction persistence
 * and the real Grid settlement run; only the Auction match-history writes (their own suites) are replaced. Grid match
 * fixtures skip the content foreign keys (boards, players), which this path never reads. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));
const auctionMatch = vi.hoisted(() => ({ created: true }));
vi.mock('../../src/modules/matches/matches.repo.js', () => ({
  matchesRepo: {
    createAuctionMatch: vi.fn(async ({ id }: { id: string }) => (auctionMatch.created ? { id } : null)),
    insertAuctionMatchPlayers: vi.fn(async () => undefined),
    addCoins: vi.fn(async () => undefined),
    addAuctionPoints: vi.fn(async () => undefined),
  },
}));
vi.mock('../../src/modules/matches/matches.service.js', () => ({ matchesService: { completeMatch: vi.fn(async () => undefined) } }));
vi.mock('../../src/modules/synthetic-bots/reservation.service.js', () => ({ reservationService: { releaseIfSettled: vi.fn(async () => undefined) } }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const { config } = await import('../../src/core/config.js');
const rewards = await import('../../src/modules/rewards/rewards.service.js');
const streaks = await import('../../src/modules/rewards/streak.service.js');
const { persistFinishedAuctionMatch } = await import('../../src/realtime/services/auction-persistence.service.js');
const { footballGridSettlementService } = await import('../../src/modules/football-grid/football-grid-settlement.service.js');

const users: string[] = [];
const gridMatches: string[] = [];
const newUser = async (over: { ai?: boolean } = {}) => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, is_ai, ai_kind, country) VALUES (${id}, ${`sf-${id.slice(0, 8)}`}, false, ${over.ai ?? false}, ${over.ai ? 'ephemeral' : null}, null)`;
  if (!over.ai) await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source, zone_set_at) VALUES (${id}, 'UTC', 'browser', '2026-01-01')`;
  users.push(id);
  return id;
};
const streakDays = async (u: string) =>
  (await db.sql<Array<{ d: string; source: string; ref: string }>>`
    SELECT local_day::text AS d, finish_source AS source, finish_ref AS ref FROM streak_days WHERE user_id = ${u} ORDER BY local_day`);
const finishes = async (u: string) =>
  (await db.sql<Array<{ source: string; ref: string; outcome: string; reason: string | null }>>`
    SELECT source, ref, outcome, reason FROM reward_finishes WHERE user_id = ${u} ORDER BY finished_at`);

describe.skipIf(!url)('streak: Auction and unranked Tic Tac Toe finish paths on real Postgres', { timeout: 30_000 }, () => {
  const saved = {
    coins: config.FOOTBALL_GRID_COINS_ENABLED, points: config.FOOTBALL_GRID_POINTS_ENABLED, xp: config.FOOTBALL_GRID_XP_ENABLED, ranked: config.SEASON3_RANKED_GAMES,
  };
  beforeAll(async () => {
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    streaks.setStreakRuleForTests(null);
    Object.assign(config, { FOOTBALL_GRID_COINS_ENABLED: saved.coins, FOOTBALL_GRID_POINTS_ENABLED: saved.points, FOOTBALL_GRID_XP_ENABLED: saved.xp, SEASON3_RANKED_GAMES: saved.ranked });
    await db.sql.begin(async (raw) => {
      const tx = raw as unknown as typeof db.sql;
      await tx`SET LOCAL session_replication_role = replica`;
      for (const id of gridMatches) {
        for (const table of ['football_grid_reward_eligibility', 'football_grid_claims', 'football_grid_settlement_outbox', 'football_grid_participants', 'football_grid_matches']) {
          await tx.unsafe(`DELETE FROM ${table} WHERE match_id = $1`, [id]);
        }
        await tx`DELETE FROM matches WHERE id = ${id}`;
      }
    });
    if (users.length) await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(() => {
    rewards.setRewardsEnabledForTests(true);
    streaks.setStreakRuleForTests('win');
    auctionMatch.created = true;
  });

  describe('Auction (queue match, counted from the persistence path)', () => {
    type Seat = { userId: string | null; rank: number; profit: number; bot?: boolean; forfeited?: boolean };
    const auction = (seats: Seat[], over: { origin?: 'queue' | 'lobby'; at?: string } = {}) => ({
      matchId: randomUUID(), phase: 'finished', origin: over.origin ?? 'queue', updatedAt: over.at ?? '2026-12-01T12:00:00Z',
      seats: seats.map((s, i) => ({ seatId: `s${i}`, userId: s.userId, isBot: Boolean(s.bot), forfeited: Boolean(s.forfeited) })),
      rankings: seats.map((s, i) => ({
        seatId: `s${i}`, userId: s.userId, isBot: Boolean(s.bot), displayName: `Seat ${i + 1}`, rank: s.rank, profit: s.profit, adjustedProfit: s.profit,
        player: { forfeited: Boolean(s.forfeited), avatarUrl: null },
      })),
    }) as never;

    it('a sole first place opens the day once: the persistence retried, and a re-finish past its guard, count nothing more', async () => {
      const winner = await newUser();
      const runnerUp = await newUser();
      const state = auction([{ userId: winner, rank: 1, profit: 900 }, { userId: runnerUp, rank: 2, profit: 400 }, { userId: null, rank: 3, profit: 100, bot: true }]);
      await persistFinishedAuctionMatch(state);
      auctionMatch.created = false;
      await persistFinishedAuctionMatch(state);
      auctionMatch.created = true;
      await persistFinishedAuctionMatch(state);
      const ref = (state as unknown as { matchId: string }).matchId;
      expect(await streakDays(winner)).toEqual([{ d: '2026-12-01', source: 'auction', ref }]);
      expect(await finishes(winner)).toEqual([{ source: 'auction', ref, outcome: expect.any(String), reason: null }]);
      // Second place played but did not win: counted as a finish, no streak day under the win rule.
      expect(await streakDays(runnerUp)).toEqual([]);
      expect((await finishes(runnerUp)).map((f) => f.ref)).toEqual([ref]);
    });

    it('a second Auction win the same day counts as a finish but keeps one streak day; a win the next day extends it', async () => {
      const u = await newUser();
      const bot = { userId: null, rank: 2, profit: 100, bot: true };
      await persistFinishedAuctionMatch(auction([{ userId: u, rank: 1, profit: 500 }, bot], { at: '2026-12-02T09:00:00Z' }));
      await persistFinishedAuctionMatch(auction([{ userId: u, rank: 1, profit: 500 }, bot], { at: '2026-12-02T18:00:00Z' }));
      await persistFinishedAuctionMatch(auction([{ userId: u, rank: 1, profit: 500 }, bot], { at: '2026-12-03T09:00:00Z' }));
      expect((await streakDays(u)).map((r) => r.d)).toEqual(['2026-12-02', '2026-12-03']);
      expect(await finishes(u)).toHaveLength(3);
      expect((await streaks.streakState(u, new Date('2026-12-03T10:00:00Z')))?.days).toBe(2);
    });

    it('no win: a shared first place, a table everyone else walked out of, and a friend lobby open no day', async () => {
      const u = await newUser();
      const other = await newUser();
      await persistFinishedAuctionMatch(auction([{ userId: u, rank: 1, profit: 500 }, { userId: other, rank: 1, profit: 500 }]));
      await persistFinishedAuctionMatch(auction([{ userId: u, rank: 1, profit: 500 }, { userId: null, rank: 2, profit: 0, bot: true, forfeited: true }]));
      await persistFinishedAuctionMatch(auction([{ userId: u, rank: 1, profit: 500 }, { userId: null, rank: 2, profit: 100, bot: true }], { origin: 'lobby' }));
      expect(await streakDays(u)).toEqual([]);
      expect(await streakDays(other)).toEqual([]);
      // The lobby match counts for nothing: it is recorded only as "the rewards paid this nothing" (a replayed result
      // screen reads it), never as a played finish.
      const all = await finishes(u);
      expect(all).toHaveLength(3);
      expect(all.filter((f) => f.outcome === 'not_eligible' && f.reason === 'friend_room')).toHaveLength(1);
    });

    it('play rule: a really-played Auction loss opens the day; a forfeiter is paid nothing and counts nothing', async () => {
      streaks.setStreakRuleForTests('play');
      const loser = await newUser();
      const quitter = await newUser();
      const winner = await newUser();
      await persistFinishedAuctionMatch(auction([{ userId: winner, rank: 1, profit: 800 }, { userId: loser, rank: 2, profit: 300 }, { userId: quitter, rank: 3, profit: 0, forfeited: true }]));
      expect((await streakDays(loser)).map((r) => r.d)).toEqual(['2026-12-01']);
      expect(await streakDays(quitter)).toEqual([]);
      expect(await finishes(quitter)).toEqual([]);
    });
  });

  describe('Tic Tac Toe, unranked queue match (counted from the Grid settlement)', () => {
    beforeEach(() => {
      // The legacy Grid coins/points/XP are not under test; with no ranked games the match is unrated.
      Object.assign(config, { FOOTBALL_GRID_COINS_ENABLED: false, FOOTBALL_GRID_POINTS_ENABLED: false, FOOTBALL_GRID_XP_ENABLED: false, SEASON3_RANKED_GAMES: [] });
    });

    /** A finished Grid match ready to settle: the member (seat 1) against a bot, with `claims` claims made by the member. */
    const gridMatch = async (member: string, bot: string, over: { winner?: string | null; origin?: string; reason?: string; claims?: number; endedAt?: string } = {}) => {
      const matchId = randomUUID();
      gridMatches.push(matchId);
      const winner = over.winner === undefined ? member : over.winner;
      const endedAt = over.endedAt ?? '2026-12-01T15:00:00Z';
      await db.sql.begin(async (raw) => {
        const tx = raw as unknown as typeof db.sql;
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`INSERT INTO matches (id, mode, status, game_variant, winner_user_id) VALUES (${matchId}, 'friendly', 'completed', 'football_grid', ${winner})`;
        await tx`
          INSERT INTO football_grid_matches (match_id, pairing_token, board_id, content_release_id, alias_release_id, resolver_policy_version, board_checksum,
                                             status, phase, origin, opener_user_id, winner_user_id, completion_reason, created_at, ended_at)
          VALUES (${matchId}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, 1, 'synthetic', 'completed', 'terminal',
                  ${over.origin ?? 'random'}, ${member}, ${winner}, ${over.reason ?? 'line'}, ${new Date(Date.parse(endedAt) - 120_000)}, ${endedAt})`;
        await tx`INSERT INTO football_grid_participants (match_id, user_id, seat, is_bot) VALUES (${matchId}, ${member}, 1, false), (${matchId}, ${bot}, 2, true)`;
        for (let i = 0; i < (over.claims ?? 3); i += 1) {
          await tx`
            INSERT INTO football_grid_claims (match_id, cell_index, football_player_id, claimant_user_id, turn_number, submitted_locale)
            VALUES (${matchId}, ${i}, ${randomUUID()}, ${member}, ${i * 2 + 1}, 'en')`;
        }
        await tx`
          INSERT INTO football_grid_settlement_outbox (match_id, terminal_state_version, reward_schedule_version, payload, status)
          VALUES (${matchId}, 1, 1, ${tx.json({})}, 'pending')`;
      });
      return matchId;
    };

    it('a win opens the day once: settling again (worker retry, a second replica) counts nothing more', async () => {
      const member = await newUser();
      const bot = await newUser({ ai: true });
      const matchId = await gridMatch(member, bot);
      const first = await footballGridSettlementService.settleMatch(matchId);
      expect(first.get(member)).toBeDefined();
      await footballGridSettlementService.settleMatch(matchId);
      await Promise.all([footballGridSettlementService.settleMatch(matchId), footballGridSettlementService.settleMatch(matchId)]);
      expect(await streakDays(member)).toEqual([{ d: '2026-12-01', source: 'ttt', ref: matchId }]);
      expect(await finishes(member)).toEqual([{ source: 'ttt', ref: matchId, outcome: expect.any(String), reason: null }]);
      expect(await streakDays(bot)).toEqual([]);
    });

    it('a loss, a draw and a friend match open no day; a walk-out loss is not played', async () => {
      const member = await newUser();
      const bot = await newUser({ ai: true });
      await footballGridSettlementService.settleMatch(await gridMatch(member, bot, { winner: bot }));
      await footballGridSettlementService.settleMatch(await gridMatch(member, bot, { winner: null }));
      const friend = await gridMatch(member, bot, { origin: 'private' });
      await footballGridSettlementService.settleMatch(friend);
      expect(await streakDays(member)).toEqual([]);
      const rows = await finishes(member);
      // The friend match is no finish; the loss and the draw are finishes without a streak day.
      expect(rows.map((r) => r.ref)).not.toContain(friend);
      expect(rows).toHaveLength(2);

      streaks.setStreakRuleForTests('play');
      const walkOut = await gridMatch(member, bot, { winner: bot, reason: 'forfeit', endedAt: '2026-12-02T15:00:00Z' });
      await footballGridSettlementService.settleMatch(walkOut);
      expect(await streakDays(member)).toEqual([]);
      expect((await finishes(member)).find((r) => r.ref === walkOut)).toMatchObject({ outcome: 'not_eligible', reason: 'forfeit' });
    });

    it('play rule: a really-played loss opens the day once', async () => {
      streaks.setStreakRuleForTests('play');
      const member = await newUser();
      const bot = await newUser({ ai: true });
      const matchId = await gridMatch(member, bot, { winner: bot, endedAt: '2026-12-03T15:00:00Z' });
      await footballGridSettlementService.settleMatch(matchId);
      await footballGridSettlementService.settleMatch(matchId);
      expect(await streakDays(member)).toEqual([{ d: '2026-12-03', source: 'ttt', ref: matchId }]);
    });
  });
});
