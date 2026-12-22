import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with the full schema: RELEASE_TEST_DATABASE_URL (see tests/setup.ts). Invented players only. */
const url = process.env.RELEASE_TEST_DATABASE_URL;
const fault = vi.hoisted(() => ({ at: null as null | 'bot' | 'complete' | 'pay' }));
const madeBots = vi.hoisted(() => [] as string[]);

vi.mock('../../src/modules/auction/v2/auction2.public.js', () => ({
  toPublicAuction2MatchState: () => ({ category: null, seats: [], tournament: { matches: [] }, rankings: [] }),
}));
vi.mock('../../src/core/analytics/game-events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/analytics/game-events.js')>()), trackAuctionMatchCompleted: vi.fn(),
}));
vi.mock('../../src/modules/users/users.repo.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/users/users.repo.js')>();
  return { ...real, usersRepo: { ...real.usersRepo, create: async (...args: Parameters<typeof real.usersRepo.create>) => {
    if (fault.at === 'bot') throw new Error('database away');
    const made = await real.usersRepo.create(...args);
    madeBots.push(made.id);
    return made;
  } } };
});
vi.mock('../../src/modules/matches/matches.service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/matches/matches.service.js')>();
  const complete = real.matchesService.completeMatch.bind(real.matchesService);
  return { ...real, matchesService: { ...real.matchesService, completeMatch: async (...args: Parameters<typeof complete>) => {
    if (fault.at === 'complete') throw new Error('database away');
    await complete(...args);
    if (fault.at === 'pay') throw new Error('connection lost after the match was completed');
  } } };
});

describe.skipIf(!url)('saving a finished Auction 2.0 table', () => {
  let sql: (typeof import('../../src/db/index.js'))['sql'];
  let persist: (typeof import('../../src/realtime/services/auction2-persistence.service.js'))['persistFinishedAuction2Match'];
  let matchesRepo: (typeof import('../../src/modules/matches/matches.repo.js'))['matchesRepo'];
  let rewards: typeof import('../../src/modules/rewards/rewards.service.js');
  const users: string[] = [];
  const matches: string[] = [];

  beforeAll(async () => {
    ({ sql } = await import('../../src/db/index.js'));
    ({ persistFinishedAuction2Match: persist } = await import('../../src/realtime/services/auction2-persistence.service.js'));
    ({ matchesRepo } = await import('../../src/modules/matches/matches.repo.js'));
    rewards = await import('../../src/modules/rewards/rewards.service.js');
  });
  afterEach(async () => {
    fault.at = null;
    rewards.setRewardsEnabledForTests(null);
    if (matches.length > 0) {
      const seated = await sql<Array<{ user_id: string }>>`SELECT user_id FROM match_players WHERE match_id = ANY(${matches}::uuid[])`;
      await sql`DELETE FROM matches WHERE id = ANY(${matches}::uuid[])`;
      users.push(...seated.map((row) => row.user_id));
    }
    // One made by a save that was then cut short never got a player row.
    users.push(...madeBots.splice(0));
    if (users.length > 0) await sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    users.length = 0;
    matches.length = 0;
  });
  afterAll(async () => { await sql?.end(); });

  /** Winner and last place are people; the two between are a bot of this match and a third person. */
  async function table() {
    const stamp = randomUUID().slice(0, 8);
    const rows = await sql<Array<{ id: string }>>`
      INSERT INTO users (nickname, onboarding_complete, coins, auction_points)
      VALUES (${`edge-a-${stamp}`}, true, 100, 7), (${`edge-b-${stamp}`}, true, 100, 7), (${`edge-c-${stamp}`}, true, 100, 7) RETURNING id`;
    const [a, b, c] = rows.map((row) => row.id);
    users.push(a, b, c);
    const matchId = randomUUID();
    matches.push(matchId);
    const seat = (n: number, userId: string | null) => ({ seatId: `s${n}`, userId, isBot: userId === null, forfeited: false, avatarUrl: null, team: { slots: [], formation: { name: '4-3-3', slots: [] } } });
    const state = {
      matchId, phase: 'finished', origin: 'queue', tournament: { matches: [] }, completedLots: [],
      createdAt: new Date(Date.now() - 60_000).toISOString(), updatedAt: new Date().toISOString(),
      seats: [seat(1, a), seat(2, null), seat(3, b), seat(4, c)],
      rankings: [[1, a], [2, null], [3, b], [4, c]].map(([rank, userId]) => ({
        seatId: `s${rank}`, userId, isBot: userId === null, displayName: `Edge seat ${rank} ${stamp}`, rank, points: 9 - (rank as number), forfeited: false, budgetRemaining: 0,
      })),
    };
    return { state: state as never, matchId, a, b, c };
  }
  const wallet = async (id: string) => (await sql<Array<{ coins: number; auction_points: number }>>`SELECT coins, auction_points FROM users WHERE id = ${id}`)[0];
  const seats = (matchId: string) => sql<Array<{ seat: number; placement: number }>>`SELECT seat, placement FROM match_players WHERE match_id = ${matchId} ORDER BY seat`;
  const status = async (matchId: string) => (await sql<Array<{ status: string }>>`SELECT status FROM matches WHERE id = ${matchId}`)[0]?.status;

  it.each(['bot', 'complete', 'pay'] as const)('a save cut short (%s) is finished by the next one, paid once', async (at) => {
    const { state, matchId, a, b } = await table();
    fault.at = at;
    expect(await persist(state)).toMatchObject({ persisted: false });
    // A table that is over never blocks its players from the next game, nor gets swept up as a dead live match.
    expect(await matchesRepo.getActiveMatchForUser(a)).toBeNull();
    expect(await status(matchId)).toBe(at === 'pay' ? 'completed' : undefined);
    fault.at = null;
    expect(await persist(state)).toMatchObject({ persisted: true, apByUserId: { [a]: 50, [b]: 15 } });
    expect(await status(matchId)).toBe('completed');
    expect((await seats(matchId)).map((row) => row.placement)).toEqual([1, 2, 3, 4]);
    const paid = await wallet(a);
    expect(paid.auction_points).toBe(57);
    expect(paid.coins).toBeGreaterThan(100);
    // Asked again (the server died before it could say so): the same amounts, paid no second time.
    expect(await persist(state)).toMatchObject({ persisted: true, apByUserId: { [a]: 50, [b]: 15 }, coinsByUserId: { [a]: paid.coins - 100 } });
    expect(await wallet(a)).toEqual(paid);
    const [{ wins }] = await sql<Array<{ wins: number }>>`SELECT COALESCE(sum(wins), 0)::int AS wins FROM user_mode_match_stats WHERE user_id = ${a}`;
    expect(wins).toBe(1);
  });

  it('a table saved hours later is dated by when it ended', async () => {
    const { state, matchId } = await table();
    const ended = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
    await persist({ ...state, updatedAt: ended });
    const [row] = await sql<Array<{ started_at: Date; ended_at: Date }>>`SELECT started_at, ended_at FROM matches WHERE id = ${matchId}`;
    expect(new Date(row.ended_at).toISOString()).toBe(ended);
    expect(new Date(row.started_at).getTime()).toBeLessThanOrEqual(new Date(row.ended_at).getTime());
  });

  it('a table whose rank is still to be written stays listed, with its state', async () => {
    const { auction2StateStore } = await import('../../src/modules/auction/v2/auction2-state.store.js');
    const saved = vi.spyOn(auction2StateStore, 'markSaved').mockResolvedValue(undefined);
    const { state } = await table();
    expect(await persist(state, false)).toMatchObject({ persisted: true });
    expect(saved).not.toHaveBeenCalled();
    expect(await persist(state, true)).toMatchObject({ persisted: true });
    expect(saved).toHaveBeenCalledTimes(1);
    saved.mockRestore();
  });

  it('what a table paid: not known before it did, nor when an older server paid it without writing it down', async () => {
    const { loadAuction2Payout } = await import('../../src/realtime/services/auction2-persistence.service.js');
    const { state, matchId, a } = await table();
    expect(await loadAuction2Payout(matchId)).toBeNull();
    await persist(state);
    expect(await loadAuction2Payout(matchId)).toMatchObject({ persisted: true, apByUserId: { [a]: expect.any(Number) } });
    await sql`UPDATE matches SET state_payload = state_payload - 'payout' - 'rewardsPaid' WHERE id = ${matchId}`;
    expect(await loadAuction2Payout(matchId)).toEqual({ persisted: true, coinsByUserId: {}, unrecorded: true });
    await sql`UPDATE matches SET state_payload = state_payload || '{"rewardsPaid": false}' WHERE id = ${matchId}`;
    expect(await loadAuction2Payout(matchId)).toBeNull();
  });

  it('two servers saving the same table pay it once', async () => {
    const { state, a, b } = await table();
    // The one that finds the other at it says nothing, rather than "0 coins".
    const said = await Promise.all([persist(state), persist(state)]);
    for (const result of said) if (result) expect(result.persisted).toBe(true);
    expect(said.some(Boolean)).toBe(true);
    await persist(state);
    expect((await wallet(a)).auction_points).toBe(57);
    expect((await wallet(b)).auction_points).toBe(22);
  });

  it('a Season 3 reward that had to wait shows on the podium once it is paid', async () => {
    rewards.setRewardsEnabledForTests(true);
    await sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET heartbeat_at = now()`;
    const { state, matchId, a } = await table();
    await sql.unsafe(`CREATE OR REPLACE FUNCTION edge_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ref = '${matchId}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
    try {
      await sql.unsafe('CREATE TRIGGER edge_refuse BEFORE INSERT ON reward_finishes FOR EACH ROW EXECUTE FUNCTION edge_refuse()');
      const first = await persist(state);
      expect(first).toMatchObject({ persisted: true, coinsByUserId: { [a]: 0 } });
      // Not the last word: the podium says nothing about coins instead of "0".
      expect(first?.waitingUserIds).toContain(a);
      // Nor after a reload that reads the saved table before the queue has paid it.
      const { loadAuction2Payout } = await import('../../src/realtime/services/auction2-persistence.service.js');
      expect((await loadAuction2Payout(matchId))?.waitingUserIds).toContain(a);
    } finally {
      await sql.unsafe('DROP TRIGGER IF EXISTS edge_refuse ON reward_finishes');
      await sql.unsafe('DROP FUNCTION edge_refuse()');
    }
    await sql`UPDATE reward_pending SET next_attempt_at = now() WHERE ref = ${matchId}`;
    await rewards.drainPendingFinishes();
    const paid = (await wallet(a)).coins - 100;
    expect(paid).toBeGreaterThan(0);
    const { loadAuction2Payout } = await import('../../src/realtime/services/auction2-persistence.service.js');
    const later = await loadAuction2Payout(matchId);
    expect(later).toMatchObject({ coinsByUserId: { [a]: paid }, apByUserId: { [a]: 50 } });
    expect(later?.waitingUserIds ?? []).not.toContain(a);
  });

  it('Season 3 rewards that can be neither paid nor queued leave the table unpaid, and the next save pays them', async () => {
    rewards.setRewardsEnabledForTests(true);
    await sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET heartbeat_at = now()`;
    const { state, matchId, a } = await table();
    const tables = ['reward_finishes', 'reward_pending'];
    await sql.unsafe(`CREATE OR REPLACE FUNCTION edge_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ref = '${matchId}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
    try {
      for (const name of tables) await sql.unsafe(`CREATE TRIGGER edge_refuse BEFORE INSERT ON ${name} FOR EACH ROW EXECUTE FUNCTION edge_refuse()`);
      expect(await persist(state)).toMatchObject({ persisted: false });
      expect((await wallet(a)).auction_points).toBe(7);
    } finally {
      for (const name of tables) await sql.unsafe(`DROP TRIGGER IF EXISTS edge_refuse ON ${name}`);
      await sql.unsafe('DROP FUNCTION edge_refuse()');
    }
    const saved = await persist(state);
    expect(saved?.persisted).toBe(true);
    expect((await wallet(a)).auction_points).toBe(57);
    const finishes = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_finishes WHERE ref = ${matchId}`;
    expect(finishes[0].n).toBe(3);
    const coins = (await wallet(a)).coins;
    expect(coins).toBe(100 + (saved?.coinsByUserId[a] ?? 0));
    await persist(state);
    expect((await wallet(a)).coins).toBe(coins);
  });
});
