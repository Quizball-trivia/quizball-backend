import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (an isolated clone with every migration applied):
 *   ONLINE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_elo
 * One Elo logic for the main ranked games: what a match is worth is fixed when the table forms and applied as shown;
 * Auction's table of four, also when everybody leaves; Tic Tac Toe's series; who the matchmaking seats. Invented data.
 */
const db = await vi.hoisted(async () => {
  process.env.SEASON3_RANKED_GAMES = 'auction,football_grid,zone_match';
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.ONLINE_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.ONLINE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { admitAuctionTable, auctionSides, finishAuctionRank, recoverAuctionRanks } = await import('../../src/modules/auction/v2/auction2.rank.js');
const { closestTable, drawWish, elosOf, opponentAgain, opponentCandidates, botStrengthElo, standingOf } = await import('../../src/modules/matchmaking/opponent-pick.js');
const { pinStakes } = await import('../../src/modules/rank/rank.admission.js');
const { rankService } = await import('../../src/modules/rank/rank.service.js');
const { rankSettleService } = await import('../../src/modules/rank/rank.settle.js');
const { rankRepo } = await import('../../src/modules/rank/rank.repo.js');
const { placementLeftFor } = await import('../../src/modules/rewards/rewards.ranked.js');
const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
setRankLayerKnownForTests(true);

const COUNTRIES = ['GE', 'ES', 'IT', 'TR', 'BR', 'FR', 'DE', 'GR', 'PT', 'AR'];

describe.skipIf(!url)('Elo of the main ranked games on real Postgres', { timeout: 30_000 }, () => {
  let seasonId = 0;
  const bots: string[] = [];

  const user = async (guest = false) => {
    const id = randomUUID();
    await db.sql`INSERT INTO users (id, nickname, is_guest, country) VALUES (${id}, ${`elo-${id.slice(0, 8)}`}, ${guest}, 'GE')`;
    return id;
  };
  const rated = (id: string, game: string, elo: number, played = 3) => db.sql`
    INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, peak_rp, placement_played, games) VALUES ('user', ${id}, ${game}, ${seasonId}, ${elo}, ${elo}, ${elo}, ${played}, 5)`;
  const eloOf = async (id: string, game: string) => (await db.sql<Array<{ rp: number }>>`SELECT rp FROM game_ratings WHERE subject_id = ${id} AND game_key = ${game}`)[0]?.rp ?? null;

  const clean = () => db.sql`DELETE FROM users WHERE nickname LIKE 'Elob%' OR nickname LIKE 'elo-%'`;
  beforeAll(async () => {
    await clean();
    // 400 players in ten countries, their strength spread like the real roster's. Georgia has five times as many.
    for (let i = 0; i < 400; i += 1) bots.push(randomUUID());
    const rows = bots.map((id, i) => ({
      id, nickname: `Elob ${[...String(i)].map((d) => 'abcdefghij'[Number(d)]).join('')}`, is_ai: true, ai_kind: 'persistent', onboarding_complete: true,
      country: i % 3 === 0 ? 'GE' : COUNTRIES[i % COUNTRIES.length],
    }));
    await db.sql`INSERT INTO users ${db.sql(rows)}`;
    await db.sql`INSERT INTO synthetic_player_profiles ${db.sql(bots.map((id, i) => ({ user_id: id, base_skill: 0.12 + (i / 400) * 0.78, personality_seed: i + 1, daily_cap: 12 })))}`;
  }, 60_000);
  afterAll(async () => { await clean(); await db.sql.end({ timeout: 5 }); });
  beforeEach(async () => {
    await db.sql`TRUNCATE rating_changes, rated_outcomes, rated_admissions, game_ratings, rank_claims, rank_gate_leaves, ranked_coin_days, rank_head_starts, seasons RESTART IDENTITY CASCADE`;
    [{ id: seasonId }] = await db.sql<Array<{ id: number }>>`INSERT INTO seasons (number, status) VALUES (3, 'open') RETURNING id`;
  });

  /** An Auction table as the runtime keeps it (what the rank layer reads of it). */
  const table = (humans: string[], computers: string[], over: Record<string, unknown> = {}) => ({
    matchId: randomUUID(), origin: 'queue', phase: 'bidding', rankings: null,
    seats: [...humans.map((userId, i) => ({ seatId: `h${i}`, userId, isBot: false })), ...computers.map((userId, i) => ({ seatId: `b${i}`, userId, isBot: true }))],
    ...over,
  }) as never;
  type Table = { matchId: string; seats: Array<{ seatId: string; userId: string; isBot: boolean; forfeited?: boolean }> };
  const roster = (entries: Array<[string, number]>) => new Map(entries.map(([id, elo]) => [id, { elo, skill: 0.5 }]));

  it('Auction: four places, each worth what it was when the table formed; its coins stay Auction\'s own', async () => {
    const me = await user();
    await rated(me, 'auction', 1000);
    const computers = bots.slice(0, 3);
    // Computer players who have played their placement games this season show their tier like anybody.
    for (const [id, elo] of [[computers[0], 1000], [computers[1], 1200], [computers[2], 1300]] as const) {
      await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, peak_rp, placement_played, games) VALUES ('bot', ${id}, 'auction', ${seasonId}, ${elo}, ${elo}, ${elo}, 3, 3)`;
    }
    const t = table([me], computers) as Table;
    expect(await admitAuctionTable(t as never, roster([[computers[0], 1000], [computers[1], 1200], [computers[2], 1300]]))).toBe(true);

    const shown = await rankService.stakesFor(me, 'auction', t.matchId);
    expect(shown).toMatchObject({ state: 'rated', game: 'auction', elo: 1000, tier: 'Bench' });
    expect(shown.stakes).toHaveLength(4);
    expect(shown.stakes![0]).toBeGreaterThan(20);
    expect(shown.stakes![3]).toBeGreaterThan(-20);
    expect(shown.rivals.map((r) => [r.elo, r.tier])).toEqual([[1000, 'Bench'], [1200, 'Starting11'], [1300, 'Key Player']]);
    // Only what is the asker's own: nothing here says a seat is a computer, nor what it plays for.
    expect(JSON.stringify(shown)).not.toMatch(/bot|skill|kind/i);
    expect(await rankService.stakesFor(computers[0], 'auction', t.matchId)).toMatchObject({ state: 'unrated', rivals: [] });

    const [{ coins }] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${me}`;
    await finishAuctionRank({
      ...t, phase: 'finished',
      rankings: [['b1', 1], ['h0', 2], ['b0', 3], ['b2', 4]].map(([seatId, rank]) => ({ seatId, rank, userId: t.seats.find((s) => s.seatId === seatId)!.userId, isBot: seatId !== 'h0', points: 10 - Number(rank), forfeited: false })),
    } as never);
    expect(await eloOf(me, 'auction')).toBe(1000 + shown.stakes![1]);
    expect(await rankService.resultFor(me, 'auction', t.matchId)).toMatchObject({ state: 'settled', place: 2, deltaRp: shown.stakes![1], coins: 0, placed: true });
    expect((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${me}`)[0].coins).toBe(coins);
    // The computers' Elo moved too, and the verdict counts the match for streaks and the Road.
    expect((await db.sql`SELECT place, coin_rule FROM rating_changes WHERE match_id = ${t.matchId} ORDER BY place`).map((r) => r.place)).toEqual([1, 2, 3, 4]);
    expect((await db.sql`SELECT coin_rule FROM rating_changes WHERE match_id = ${t.matchId} AND seat_user_id = ${me}`)[0].coin_rule).toBe('paid');
    // Ended twice (a retry): once.
    await finishAuctionRank({ ...t, phase: 'finished', rankings: [] } as never);
    expect(await db.sql`SELECT 1 FROM rating_changes WHERE match_id = ${t.matchId}`).toHaveLength(4);
  });

  it('Auction: whoever walks out finishes last, also when nobody is left to play the league', async () => {
    const [a, b] = [await user(), await user()];
    for (const id of [a, b]) await rated(id, 'auction', 1000);
    const computers = bots.slice(3, 5);
    const t = table([a, b], computers) as Table;
    await admitAuctionTable(t as never, roster(computers.map((id) => [id, 1000])));
    const { stakes } = await rankService.stakesFor(a, 'auction', t.matchId);
    const left = { ...t, seats: t.seats.map((s) => (s.isBot ? s : { ...s, forfeited: true })) };
    expect(auctionSides(left as never).map((s) => s.place)).toEqual([3, 3, 1, 1]);
    await finishAuctionRank(left as never);
    // Two left: they share third and fourth.
    expect(await eloOf(a, 'auction')).toBe(1000 + Math.round((stakes![2] + stakes![3]) / 2));
    expect(await rankService.resultFor(a, 'auction', t.matchId)).toMatchObject({ result: 'loss', forfeit: true, place: 3 });
  });

  it('Auction: a rated table everybody left plays on, but its league never makes a leaver a winner: all pay last place', async () => {
    const people = [await user(), await user(), await user(), await user()];
    for (const id of people) await rated(id, 'auction', 1000);
    const t = table(people, []) as Table;
    await admitAuctionTable(t as never, roster([]));
    const { stakes } = await rankService.stakesFor(people[0], 'auction', t.matchId);
    const seats = t.seats.map((s) => ({ ...s, forfeited: true }));
    const done = { ...t, seats, phase: 'finished', rankings: seats.map((s, i) => ({ seatId: s.seatId, rank: i + 1, userId: s.userId, isBot: false, points: 9 - i, forfeited: true })) };
    expect(auctionSides(done as never).map((s) => [s.place, s.result])).toEqual(people.map(() => [4, 'loss']));
    await finishAuctionRank(done as never);
    for (const id of people) expect(await eloOf(id, 'auction')).toBe(1000 + stakes![3]);
  });

  it('a loss is never deeper than the floor let the seat see when the table formed, even if a result settled since', async () => {
    const people = [await user(), await user(), await user(), await user()];
    for (const id of people) await rated(id, 'auction', 105);
    const t = table(people, []) as Table;
    await admitAuctionTable(t as never, roster([]));
    // An earlier table settles in between: +20.
    await db.sql`UPDATE game_ratings SET mmr = 125, rp = 125 WHERE subject_id = ${people[0]} AND game_key = 'auction'`;
    await finishAuctionRank({ ...t, seats: t.seats.map((s, i) => (i === 0 ? { ...s, forfeited: true } : s)) } as never);
    expect(await eloOf(people[0], 'auction')).toBe(120);
  });

  it('Auction: walking out never gains, even from a table far stronger than you', async () => {
    const [weak, ...strong] = [await user(), await user(), await user(), await user()];
    await rated(weak, 'auction', 1000);
    for (const id of strong) await rated(id, 'auction', 1400);
    const t = table([weak, ...strong], []) as Table;
    await admitAuctionTable(t as never, roster([]));
    const left = { ...t, seats: t.seats.map((s, i) => (i === 3 ? s : { ...s, forfeited: true })) };
    await finishAuctionRank(left as never);
    expect(await eloOf(weak, 'auction')).toBeLessThan(1000);
  });

  it('placement games still being played count: the next table is priced as the game after them', async () => {
    const me = await user();
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played) VALUES ('user', ${me}, 'auction', ${seasonId}, 1000, 1000, 2)`;
    const first = table([me], bots.slice(20, 23)) as Table;
    await admitAuctionTable(first as never, roster(bots.slice(20, 23).map((id) => [id, 1000])));
    const second = table([me], bots.slice(23, 26)) as Table;
    await admitAuctionTable(second as never, roster(bots.slice(23, 26).map((id) => [id, 1000])));
    const a = await rankService.stakesFor(me, 'auction', first.matchId);
    const b = await rankService.stakesFor(me, 'auction', second.matchId);
    expect(a.placement).toBeDefined();
    // Priced as the game after placement; its Elo still hidden until the third result is in.
    expect(b.placement).toEqual({ played: 3, needed: 3 });
    expect(b.elo).toBeUndefined();
    expect(b.stakes![0]).toBeLessThan(a.stakes![0]);
    // Finished but not settled yet still counts.
    const other = await user();
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, placement_played) VALUES ('user', ${other}, 'auction', ${seasonId}, 1000, 1000, 2)`;
    const done = table([other], bots.slice(26, 29)) as Table;
    await admitAuctionTable(done as never, roster(bots.slice(26, 29).map((id) => [id, 1000])));
    await db.sql`INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at) SELECT source, match_id, game_key, seat_user_ids, ${db.sql.json({ kind: 'result', cause: 'score', sides: [other, ...bots.slice(26, 29)].map((id, i) => ({ userId: id, result: i === 0 ? 'win' : 'loss', forfeit: false, points: 9 - i, place: i + 1 })) } as never)}, now() FROM rated_admissions WHERE source = 'auction' AND match_id = ${done.matchId}`;
    const next = table([other], bots.slice(29, 32)) as Table;
    await admitAuctionTable(next as never, roster(bots.slice(29, 32).map((id) => [id, 1000])));
    const priced = await rankService.stakesFor(other, 'auction', next.matchId);
    expect(priced.placement).toEqual({ played: 3, needed: 3 });
    expect(priced.stakes![0]).toBeLessThan(30);
    await rankSettleService.settle('auction', done.matchId);
    expect(await rankService.resultFor(other, 'auction', done.matchId)).toMatchObject({ state: 'settled', place: 1 });
  });

  it('placement receipts say how far placement is, whatever order the tables finish in', async () => {
    const me = await user();
    const first = table([me], bots.slice(40, 43)) as Table;
    await admitAuctionTable(first as never, roster(bots.slice(40, 43).map((id) => [id, 1000])));
    const second = table([me], bots.slice(43, 46)) as Table;
    await admitAuctionTable(second as never, roster(bots.slice(43, 46).map((id) => [id, 1000])));
    const finish = (t: Table, mine: number) => finishAuctionRank({
      ...t, phase: 'finished',
      rankings: t.seats.map((s, i) => ({ seatId: s.seatId, rank: s.userId === me ? mine : i + (i < mine ? 0 : 1), userId: s.userId, isBot: s.isBot, points: 9 - i, forfeited: false })),
    } as never);
    // Left the first table, which plays on; the second ends before it: two played, one left (the first is still on).
    await finish(second, 1);
    const hidden = (r: object) => { expect(r).not.toHaveProperty('rp'); expect(r).not.toHaveProperty('tier'); };
    const afterSecond = await rankService.resultFor(me, 'auction', second.matchId);
    expect(afterSecond).toMatchObject({ placement: { played: 2, needed: 3, waiting: 1 }, placed: false });
    hidden(afterSecond);
    // The next-goal line: one more to play (the first still counts as played).
    expect(await placementLeftFor(me, 'rank:auction', second.matchId)).toBe(1);
    // A third while the first still plays on: all three played, the rank waits for the first; its Elo stays hidden meanwhile.
    const third = table([me], bots.slice(46, 49)) as Table;
    await admitAuctionTable(third as never, roster(bots.slice(46, 49).map((id) => [id, 1000])));
    await finish(third, 1);
    const afterThird = await rankService.resultFor(me, 'auction', third.matchId);
    expect(afterThird).toMatchObject({ placement: { played: 3, needed: 3, waiting: 1 }, placed: false });
    hidden(afterThird);
    // Nothing left to play, only a result to wait for: no "N more" goal.
    expect(await placementLeftFor(me, 'rank:auction', third.matchId)).toBeNull();
    const fourth = table([me], bots.slice(49, 52)) as Table;
    await admitAuctionTable(fourth as never, roster(bots.slice(49, 52).map((id) => [id, 1000])));
    const before = await rankService.stakesFor(me, 'auction', fourth.matchId);
    expect(before.elo).toBeUndefined();
    expect(before.placement).toBeDefined();
    // The first ends: placed; reading the second again now says so too.
    await finish(first, 2);
    expect(await rankService.resultFor(me, 'auction', first.matchId)).toMatchObject({ placed: true });
    const now = await eloOf(me, 'auction');
    for (const t of [second, third]) {
      expect(await rankService.resultFor(me, 'auction', t.matchId)).toMatchObject({ placed: true, rp: now, placement: { played: 3, needed: 3 } });
    }
  });

  it('a result written but not settled yet counts as a meeting', async () => {
    const [a, b] = [await user(), await user()];
    const t = table([a, b], bots.slice(32, 34)) as Table;
    await admitAuctionTable(t as never, roster(bots.slice(32, 34).map((id) => [id, 1000])));
    const sides = [a, b, ...bots.slice(32, 34)].map((id, i) => ({ userId: id, result: i === 0 ? 'win' : 'loss', forfeit: false, points: 9 - i, place: i + 1 }));
    await db.sql`INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at) SELECT source, match_id, game_key, seat_user_ids, ${db.sql.json({ kind: 'result', cause: 'score', sides } as never)}, now() - interval '1 second' FROM rated_admissions WHERE source = 'auction' AND match_id = ${t.matchId}`;
    const metNow = () => db.sql.begin((tx) => rankRepo.meetings(tx as never, [a, b], new Date()));
    expect((await metNow())(a, b)).toBe(1);
    await rankSettleService.settle('auction', t.matchId);
    expect((await metNow())(a, b)).toBe(1);
  });

  it('Auction: a table whose live state was lost ends as no contest, so nothing (a season close) waits for it', async () => {
    const me = await user();
    const t = table([me], bots.slice(5, 8)) as Table;
    await admitAuctionTable(t as never, roster(bots.slice(5, 8).map((id) => [id, 1000])));
    await recoverAuctionRanks(async () => null);
    expect(await rankRepo.outcomeState('auction', t.matchId)).toBeNull(); // it may still be running
    await db.sql`UPDATE rated_admissions SET created_at = now() - interval '4 hours' WHERE match_id = ${t.matchId}`;
    // The read failed: nothing is known about it, so nothing is closed.
    await recoverAuctionRanks(async () => { throw new Error('redis away'); }).catch(() => undefined);
    expect(await rankRepo.outcomeState('auction', t.matchId)).toBeNull();
    await recoverAuctionRanks(async () => null);
    await rankSettleService.reconcile();
    expect(await rankService.resultFor(me, 'auction', t.matchId)).toMatchObject({ state: 'no_contest' });
    expect(await eloOf(me, 'auction')).toBeNull();
  });

  it('Auction: a table that ended while the database was away is rated later from its kept state; one its people left still plays on and is left alone', async () => {
    const [done, playing] = [await user(), await user()];
    const over = table([done], bots.slice(8, 11)) as Table;
    const live = table([playing], bots.slice(11, 14)) as Table;
    for (const t of [over, live]) await admitAuctionTable(t as never, roster(t.seats.slice(1).map((s) => [s.userId, 1000])));
    await db.sql`UPDATE rated_admissions SET created_at = now() - interval '20 minutes'`;
    const states = new Map<string, unknown>([[live.matchId, { ...live, rated: true, seats: live.seats.map((s) => (s.isBot ? s : { ...s, forfeited: true })) }], [over.matchId, { ...over, phase: 'finished', rankings: over.seats.map((s, i) => ({ seatId: s.seatId, rank: i + 1, userId: s.userId, isBot: s.isBot, points: 9 - i, forfeited: false })) }]]);
    await recoverAuctionRanks(async (id) => (states.get(id) ?? null) as never);
    expect(await rankService.resultFor(done, 'auction', over.matchId)).toMatchObject({ state: 'settled', place: 1 });
    expect(await rankRepo.outcomeState('auction', live.matchId)).toBeNull();
  });

  it('Auction: a table whose end waited out a five hour outage is still rated', async () => {
    const me = await user();
    const over = table([me], bots.slice(8, 11)) as Table;
    await admitAuctionTable(over as never, roster(over.seats.slice(1).map((s) => [s.userId, 1000])));
    await db.sql`UPDATE rated_admissions SET created_at = now() - interval '5 hours' WHERE match_id = ${over.matchId}`;
    const kept = { ...over, phase: 'finished', rankings: over.seats.map((s, i) => ({ seatId: s.seatId, rank: i + 1, userId: s.userId, isBot: s.isBot, points: 9 - i, forfeited: false })) };
    await rankSettleService.reconcile();
    await recoverAuctionRanks(async (id) => (id === over.matchId ? kept : null) as never);
    expect(await rankService.resultFor(me, 'auction', over.matchId)).toMatchObject({ state: 'settled', place: 1 });
  });

  it('Auction: a rating written hours late counts from when the table ended', async () => {
    const [a, b] = [await user(), await user()];
    const over = table([a, b], bots.slice(8, 10)) as Table;
    await admitAuctionTable(over as never, roster(over.seats.slice(2).map((s) => [s.userId, 1000])));
    const ended = new Date(Date.now() - 25 * 60 * 60_000);
    await db.sql`UPDATE rated_admissions SET created_at = ${ended}::timestamptz - interval '10 minutes' WHERE match_id = ${over.matchId}`;
    await finishAuctionRank({ ...over, phase: 'finished', updatedAt: ended.toISOString(), rankings: over.seats.map((s, i) => ({ seatId: s.seatId, rank: i + 1, userId: s.userId, isBot: s.isBot, points: 9 - i, forfeited: false })) } as never);
    expect(await rankService.resultFor(a, 'auction', over.matchId)).toMatchObject({ state: 'settled', place: 1 });
    // More than a day ago: no longer one of today's meetings.
    expect((await db.sql.begin((tx) => rankRepo.meetings(tx as never, [a, b], new Date())))(a, b)).toBe(0);
  });

  it('meeting the same people again counts at tables of four too, and the third time is worth half', async () => {
    const [a, b] = [await user(), await user()];
    for (const id of [a, b]) await rated(id, 'auction', 1000);
    const stakes: number[][] = [];
    for (let game = 0; game < 3; game += 1) {
      const t = table([a, b], bots.slice(20 + 2 * game, 22 + 2 * game)) as Table;
      await admitAuctionTable(t as never, roster(t.seats.slice(2).map((s) => [s.userId, 1000])));
      const shown = await rankService.stakesFor(a, 'auction', t.matchId);
      stakes.push(shown.stakes!);
      expect(shown.half ?? false).toBe(game === 2);
      await finishAuctionRank({ ...t, phase: 'finished', rankings: t.seats.map((s, i) => ({ seatId: s.seatId, rank: i + 1, userId: s.userId, isBot: s.isBot, points: 9 - i, forfeited: false })) } as never);
    }
    expect(Math.abs(stakes[2][3])).toBeLessThan(Math.abs(stakes[1][3]) * 0.65);
  });

  it('people waiting for a table: whoever waited longest and the closest in Elo, a head start included', async () => {
    const ids = [await user(), await user(), await user(), await user(), await user()];
    for (const [i, elo] of [[0, 1180], [1, 1900], [2, 1010], [3, 1200]] as const) await rated(ids[i], 'zone_match', elo);
    await db.sql`INSERT INTO rank_head_starts (season_number, user_id, game_key, elo) VALUES (3, ${ids[4]}, 'zone_match', 1190)`;
    expect((await elosOf(ids, 'zone_match')).get(ids[4])).toBe(1190);
    expect((await standingOf(undefined, ids[4], 'zone_match', seasonId)).elo).toBe(1190);
    const waiting = ids.map((userId) => ({ userId }));
    expect((await closestTable(waiting, 4, 'zone_match')).map((w) => w.userId)).toEqual([ids[0], ids[4], ids[3], ids[2]]);
    expect(await closestTable(waiting.slice(0, 3), 4, 'zone_match')).toHaveLength(3);
  });

  it('two people at a table: neither meets someone from their own last matches, however busy the other is', async () => {
    const [busy, calm] = [await user(), await user()];
    const admit = (who: string, bot: string, at: number) => db.sql`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids, created_at)
      VALUES ('room', ${randomUUID()}, 'auction', ${seasonId}, 'x', 2, '[]', ${[who, bot]}::uuid[], now() - make_interval(secs => ${at}))`;
    const all = await opponentCandidates(undefined, { gameKey: 'auction', seasonId, humans: [await user()], wish: { lo: 925, hi: 1075 }, limit: 20 });
    for (let i = 0; i < 12; i += 1) await admit(busy, all[i].userId, i);
    await admit(calm, all[15].userId, 500);
    const next = await opponentCandidates(undefined, { gameKey: 'auction', seasonId, humans: [busy, calm], wish: { lo: all[15].elo, hi: all[15].elo }, limit: 30 });
    expect(next.map((n) => n.userId)).not.toContain(all[15].userId);
    expect(next.map((n) => n.userId)).not.toContain(all[0].userId);
  });

  it('friends\' tables and practice are not rated; a guest plays a rated table with a provisional rank', async () => {
    const [me, guest] = [await user(), await user(true)];
    expect(await admitAuctionTable(table([me], bots.slice(0, 3), { origin: 'friendly' }), new Map())).toBe(false);
    // A computer seat with no roster Elo behind it: the table is not rated at all (never a one-off rated seat).
    expect(await admitAuctionTable(table([me], bots.slice(0, 3)) as never, roster(bots.slice(0, 2).map((id) => [id, 1000])))).toBe(false);
    const t = table([], bots.slice(0, 3)) as Table;
    t.seats.unshift({ seatId: 'g', userId: guest, isBot: false, isGuest: true } as never);
    expect(await admitAuctionTable(t as never, roster(bots.slice(0, 3).map((id) => [id, 1000])))).toBe(true);
    expect(await rankService.stakesFor(guest, 'auction', t.matchId)).toMatchObject({ state: 'rated', placement: { played: 0, needed: 3 } });
  });

  it('placement: the number is hidden for the player and for whoever meets them, what the match moves it by is shown; last season\'s best start a little higher', async () => {
    const [me, rival] = [await user(), await user()];
    await rated(rival, 'zone_match', 1180);
    await db.sql`INSERT INTO rank_head_starts (season_number, user_id, game_key, elo) VALUES (3, ${me}, 'zone_match', 1150)`;
    const seats = await db.sql.begin((tx) => pinStakes(tx as never, 'zone_match', seasonId, [{ userId: me, kind: 'user' }, { userId: rival, kind: 'user' }])) as Array<{ mmr: number; stakes: number[] }>;
    expect(seats[0].mmr).toBe(1150);
    expect(seats[0].stakes[0]).toBeGreaterThan(30); // placement moves more
    const matchId = randomUUID();
    await db.sql`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
      VALUES ('room', ${matchId}, 'zone_match', ${seasonId}, 'x', 2, ${db.sql.json(seats as never)}, ${[me, rival]}::uuid[])`;
    const mine = await rankService.stakesFor(me, 'room', matchId);
    expect(mine).toEqual({
      source: 'room', matchId, game: 'zone_match', state: 'rated', placement: { played: 0, needed: 3 },
      stakes: seats[0].stakes, rivals: [{ userId: rival, elo: 1180, tier: 'Rotation' }],
    }); // no draw: a level Quiz Match goes to penalties
    const gridId = randomUUID(); // a game with draws (only its key matters here)
    await db.sql`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
      VALUES ('room', ${gridId}, 'football_grid', ${seasonId}, 'x', 2, ${db.sql.json(seats as never)}, ${[me, rival]}::uuid[])`;
    expect(await rankService.stakesFor(me, 'room', gridId)).toMatchObject({ stakes: seats[0].stakes, draw: expect.any(Number) });
    expect(mine.elo).toBeUndefined();
    expect(mine.tier).toBeUndefined();
    const theirs = await rankService.stakesFor(rival, 'room', matchId);
    expect(theirs).toMatchObject({ elo: 1180, stakes: expect.any(Array), rivals: [{ userId: me }] });
    expect(theirs.rivals[0].elo).toBeUndefined();
  });

  it('a seat that sat unrated hears "unrated" about its result, not "no contest"', async () => {
    const [me, rival] = [await user(), await user()];
    const matchId = randomUUID();
    const seats = [{ userId: me, kind: 'guest', mmr: 1000, unrated: true }, { userId: rival, kind: 'user', mmr: 1000, stakes: [20, -20] }];
    await db.sql`
      INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids)
      VALUES ('room', ${matchId}, 'football_grid', ${seasonId}, 'x', 2, ${db.sql.json(seats as never)}, ${[me, rival]}::uuid[])`;
    await db.sql`
      INSERT INTO rated_outcomes (source, match_id, game_key, seat_user_ids, outcome, finished_at)
      VALUES ('room', ${matchId}, 'football_grid', ${[me, rival]}::uuid[], ${db.sql.json({ kind: 'result', cause: 'score', sides: [{ userId: me, result: 'win', forfeit: false, points: 1 }, { userId: rival, result: 'loss', forfeit: false, points: 0 }] } as never)}, now())`;
    await rankSettleService.settle('room', matchId);
    expect(await rankService.resultFor(me, 'room', matchId)).toMatchObject({ state: 'unrated' });
    expect(await rankService.resultFor(rival, 'room', matchId)).toMatchObject({ state: 'settled', result: 'loss' });
  });

  it('who the matchmaking seats: about 7 of 10 near, 3 stronger, rarely the very best; never the last opponents, always another country', async () => {
    const me = await user();
    const met: Array<{ userId: string; country: string | null; elo: number }> = [];
    for (let i = 0; i < 60; i += 1) {
      const [bot] = await opponentCandidates(undefined, { gameKey: 'zone_match', seasonId, humans: [me], wish: drawWish(1000, true) });
      expect(met.slice(-10).map((m) => m.userId)).not.toContain(bot.userId);
      met.push(bot);
      await db.sql`
        INSERT INTO rated_admissions (source, match_id, game_key, season_id, ruleset, formula_version, seats, seat_user_ids, created_at)
        VALUES ('room', ${randomUUID()}, 'zone_match', ${seasonId}, 'x', 2, '[]', ${[me, bot.userId]}::uuid[], now() - make_interval(secs => ${1000 - i}))`;
    }
    const share = (from: number, to: number) => met.filter((m) => m.elo >= from && m.elo < to).length / met.length;
    expect(share(850, 1090)).toBeGreaterThan(0.5);
    expect(share(1090, 1400)).toBeGreaterThan(0.1);
    expect(share(1600, 9999)).toBeLessThan(0.15);
    // Georgia is four in ten of this roster, and still about one opponent in ten.
    expect(met.filter((m) => m.country === 'GE').length / met.length).toBeLessThan(0.25);
    const repeats = met.filter((m, i) => i > 0 && met.slice(Math.max(0, i - 5), i).some((x) => x.country === m.country)).length;
    expect(repeats / met.length).toBeLessThan(0.1);
  });

  it('a rematch seats the same computer player at its Elo now, unless it may not play', async () => {
    const [bot] = await opponentCandidates(undefined, { gameKey: 'zone_match', seasonId, humans: [await user()], wish: { lo: 0, hi: 9999 }, limit: 1 });
    expect(await opponentAgain(undefined, { gameKey: 'zone_match', seasonId, userId: bot.userId })).toEqual(bot);
    await db.sql`INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, mmr, rp, peak_rp, placement_played, games) VALUES ('bot', ${bot.userId}, 'zone_match', ${seasonId}, 1234, 1234, 1234, 3, 3)`;
    expect(await opponentAgain(undefined, { gameKey: 'zone_match', seasonId, userId: bot.userId })).toMatchObject({ elo: 1234, strength: bot.strength });
    // The operator's daily cap holds for a rematch too, once the roster is throttled.
    await db.sql`UPDATE synthetic_player_profiles SET matches_today = 5, matches_day = (now() AT TIME ZONE synthetic_bot_zone(schedule) - interval '7 hours')::date WHERE user_id = ${bot.userId}`;
    const again = (tuning: { activityScale: number; maxDailyCap: number }) => opponentAgain(undefined, { gameKey: 'zone_match', seasonId, userId: bot.userId, tuning });
    expect(await again({ activityScale: 1, maxDailyCap: 5 })).toBeNull();
    expect(await again({ activityScale: 1, maxDailyCap: 6 })).toMatchObject({ userId: bot.userId });
    expect(await again({ activityScale: 0, maxDailyCap: 1000 })).toBeNull();
    await db.sql`UPDATE synthetic_player_profiles SET selection_frozen = true WHERE user_id = ${bot.userId}`;
    expect(await opponentAgain(undefined, { gameKey: 'zone_match', seasonId, userId: bot.userId })).toBeNull();
    expect(await opponentAgain(undefined, { gameKey: 'zone_match', seasonId, userId: await user() })).toBeNull();
  });

  it('the roster: a strength is worth the same Elo in SQL and in code; a season starts it like a person, Elo hidden until placed', async () => {
    const all = await opponentCandidates(undefined, { gameKey: 'auction', seasonId, humans: [await user()], wish: { lo: 0, hi: 9999 }, limit: 50 });
    for (const bot of all) expect(Math.abs(bot.strength - botStrengthElo(bot.baseSkill))).toBeLessThanOrEqual(61);
    const me = await user();
    await db.sql.begin((tx) => pinStakes(tx as never, 'auction', seasonId, [{ userId: me, kind: 'user' }, { userId: all[0].userId, kind: 'bot', mmr: all[0].elo }]));
    const [row] = await db.sql<Array<{ rp: number; games: number; placement_played: number }>>`SELECT rp, games, placement_played FROM game_ratings WHERE subject_id = ${all[0].userId}`;
    expect(row).toMatchObject({ rp: all[0].elo, games: 0, placement_played: 0 });
    // No tier for it yet, like a person in placement; three real results and it shows.
    const bot = all[0].userId;
    const t = table([me], [bot, ...bots.slice(60, 62)]) as Table;
    await admitAuctionTable(t as never, roster([[bot, all[0].elo], [bots[60], 1000], [bots[61], 1000]]));
    expect((await rankService.stakesFor(me, 'auction', t.matchId)).rivals.find((r) => r.userId === bot)).toEqual({ userId: bot });
    expect((await rankService.badges('auction', [bot]))?.get(bot)).toEqual({});
    await db.sql`UPDATE game_ratings SET placement_played = 3 WHERE subject_id = ${bot}`;
    expect((await rankService.badges('auction', [bot]))?.get(bot)).toMatchObject({ rp: all[0].elo });
  });
});
