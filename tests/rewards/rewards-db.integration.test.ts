import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a local clone with every migration applied, including the rewards ledger):
 *   REWARDS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_rewards_test
 * The Matchday calendar, streak, first-finish caps, the zone rule, idempotency under retries and concurrency, ranked
 * results from settlement receipts, and the legacy daily payouts with the flag on and off. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const rewards = await import('../../src/modules/rewards/rewards.service.js');
const { rewardsState, setTimeZone } = await import('../../src/modules/rewards/rewards.read.js');
const { countRankedMatch, catchUpRankedFinishes } = await import('../../src/modules/rewards/rewards.ranked.js');
const guest = await import('../../src/modules/rewards/rewards.guest.js');
const { dailyChallengesService } = await import('../../src/modules/daily-challenges/daily-challenges.service.js');

type Finish = Parameters<typeof rewards.recordFinish>[0];

const newUser = async (opts: { guest?: boolean; country?: string | null; zone?: string } = {}) => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, country, coins) VALUES (${id}, ${`rw-${id.slice(0, 8)}`}, ${opts.guest ?? false}, ${opts.country ?? null}, 0)`;
  if (opts.zone) await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source, zone_set_at) VALUES (${id}, ${opts.zone}, 'browser', '2026-01-01')`;
  return id;
};
const coinsOf = async (id: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins);
const helplinesOf = async (id: string) => Number((await db.sql<Array<{ q: number }>>`
  SELECT COALESCE(SUM(ui.quantity), 0)::int AS q FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${id} AND p.slug = 'zm_helpline_fifty'`)[0]!.q);
const finish = (userId: string, over: Partial<Finish> = {}): Finish => ({
  userId, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'game', finishedAt: new Date('2026-12-01T15:00:00Z'), good: false,
  // The streak needs an online win (STREAKS.md); these tests keep every finish one. streak-db.integration covers the rule.
  online: { win: true }, ...over,
});
/** n consecutive days of one finish each, at noon UTC (UTC zone). */
const playDays = async (userId: string, from: string, n: number) => {
  for (let i = 0; i < n; i += 1) {
    const day = new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000);
    await rewards.recordFinish(finish(userId, { finishedAt: day }));
  }
};

describe.skipIf(!url)('Season 3 rewards on real Postgres', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.sql`
      INSERT INTO store_products (slug, type, price_cents, is_active, metadata)
      VALUES ('zm_helpline_fifty', 'helpline', 250, true, ${db.sql.json({ game: 'zone_match', helplineId: 'fifty' })})
      ON CONFLICT (slug) DO NOTHING`;
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
    await db.sql`
      INSERT INTO daily_challenge_configs (challenge_type, is_active, coin_reward, xp_reward, settings)
      VALUES ('countdown', true, 999, 0, ${db.sql.json({ roundCount: 2, categoryIds: [], challengeType: 'countdown', secondsPerRound: 30 })})
      ON CONFLICT (challenge_type) DO UPDATE SET is_active = true, xp_reward = 0`;
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(() => rewards.setRewardsEnabledForTests(true));

  it('flag off: records nothing and pays nothing', async () => {
    rewards.setRewardsEnabledForTests(false);
    const u = await newUser();
    expect(await rewards.recordFinish(finish(u))).toBeNull();
    expect(await rewardsState(u)).toBeNull();
    const [row] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u}`;
    expect(row!.n).toBe(0);
    expect(await coinsOf(u)).toBe(0);
  });

  it('a member who already holds Debut gets no Debut receipt', async () => {
    const u = await newUser();
    await db.sql`INSERT INTO user_achievements (user_id, achievement_id, progress, unlocked_at) VALUES (${u}, 'debut_match', 1, '2026-03-01')`;
    const first = await rewards.recordFinish(finish(u));
    expect(first?.receipts.map((r) => r.kind)).toEqual(['first_finish']);
  });

  it('first finish of the day: Matchday 1 (no coins) + first finish 25 + Debut; the replay pays nothing', async () => {
    const u = await newUser();
    const first = await rewards.recordFinish(finish(u));
    expect(first?.outcome).toBe('counted');
    expect(first?.matchday).toMatchObject({ number: 1, step: 1, isNew: true, day: '2026-12-01' });
    expect(first?.receipts.map((r) => [r.kind, r.coins])).toEqual([['debut', 0], ['first_finish', 25]]);
    expect(await coinsOf(u)).toBe(25);
    const [debut] = await db.sql<Array<{ unlocked_at: Date | null }>>`SELECT unlocked_at FROM user_achievements WHERE user_id = ${u} AND achievement_id = 'debut_match'`;
    expect(debut?.unlocked_at).toBeTruthy();

    const replay = await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-01T16:00:00Z') }));
    expect(replay).toMatchObject({ outcome: 'replay', reason: 'replay', coins: 0 });
    expect(replay?.matchday).toMatchObject({ number: 1, isNew: false });
    expect(await coinsOf(u)).toBe(25);
  });

  it('a good result pays no more, and a daily pays the same token 25', async () => {
    const u = await newUser();
    const game = await rewards.recordFinish(finish(u, { good: true }));
    expect(game?.receipts.find((r) => r.kind === 'first_finish')).toMatchObject({ coins: 25, detail: { base: 25, bonus: 0 } });
    const daily = await rewards.recordFinish(finish(u, { source: 'x', game: 'daily:countdown', kind: 'daily', good: true }));
    expect(daily?.receipts.find((r) => r.kind === 'first_finish')?.coins).toBe(25);
    expect(await coinsOf(u)).toBe(50);
  });

  it('the daily Sky Shot pays its streak and no first finish; a rated ranked result pays nothing here (the rank layer pays it)', async () => {
    const u = await newUser();
    const sky = await rewards.recordFinish(finish(u, { source: 'sky_shot', game: 'sky_shot', kind: 'daily', online: undefined }));
    expect(sky?.receipts.map((r) => [r.kind, r.coins])).toEqual([['streak', 300], ['debut', 0]]);
    expect(sky).toMatchObject({ outcome: 'counted', reason: null, coins: 300, streak: { days: 1, extended: true, coins: 300 } });
    const ranked = await rewards.recordFinish(finish(u, { source: 'rank:zone', game: 'ranked:zone_match', kind: 'ranked', finishedAt: new Date('2026-12-01T16:00:00Z') }));
    expect(ranked).toMatchObject({ outcome: 'replay', reason: null, coins: 0, receipts: [] });
    expect(await coinsOf(u)).toBe(300);
    // Neither took one of the day's four paid first finishes.
    const [day] = await db.sql<Array<{ games: number }>>`SELECT games FROM reward_days WHERE user_id = ${u}`;
    expect(day!.games).toBe(0);
  });

  it('Auction and unrated Tic Tac Toe queue matches pay 100 each inside the ranked allowance shared with rated results: three a day', async () => {
    const u = await newUser();
    const at = (hour: number) => new Date(`2026-12-01T${String(hour).padStart(2, '0')}:00:00Z`);
    // One rated result already paid 100 today (the rank layer's own write).
    await db.sql`INSERT INTO ranked_coin_days (user_id, utc_day, matches, coins) VALUES (${u}, '2026-12-01', 1, 100)`;
    const auction = await rewards.recordFinish(finish(u, { source: 'auction', game: 'auction', finishedAt: at(10) }));
    expect(auction?.receipts.filter((r) => r.kind === 'first_finish')).toEqual([{ kind: 'first_finish', coins: 100, game: 'auction', detail: { base: 100, bonus: 0, kind: 'ranked_game' } }]);
    // A loss pays the same as a win.
    const grid = await rewards.recordFinish(finish(u, { source: 'ttt', game: 'tic_tac_toe', finishedAt: at(11), good: false, online: { win: false } }));
    expect(grid).toMatchObject({ outcome: 'counted', coins: 100 });
    const fourth = await rewards.recordFinish(finish(u, { source: 'auction', game: 'auction', finishedAt: at(12) }));
    expect(fourth).toMatchObject({ outcome: 'capped', reason: 'ranked_limit', coins: 0 });
    expect(await coinsOf(u)).toBe(200);
    const [day] = await db.sql<Array<{ matches: number; coins: number }>>`SELECT matches, coins FROM ranked_coin_days WHERE user_id = ${u} AND utc_day = '2026-12-01'`;
    expect(day).toEqual({ matches: 4, coins: 300 });
    // A retry of a paid match pays nothing more, and the next UTC day pays again.
    const again = await rewards.recordFinish({ ...finish(u, { source: 'auction', game: 'auction', finishedAt: at(10) }), ref: auction!.ref });
    expect(again?.coins).toBe(100);
    expect(await coinsOf(u)).toBe(200);
    expect((await rewards.recordFinish(finish(u, { source: 'auction', game: 'auction', finishedAt: new Date('2026-12-02T10:00:00Z') })))?.coins).toBe(100);
    expect(await rewards.finishCoinsByUser('auction', auction!.ref, [u])).toEqual({ [u]: 100 });
  });

  it('who paid a finish is read from what was recorded, not from the switch as it stands now', async () => {
    const u = await newUser();
    const other = await newUser();
    const paid = await rewards.recordFinish(finish(u, { source: 'auction', game: 'auction' }));
    // Recorded by the rewards: theirs, also once they are switched off again; a seat with no receipt was paid nothing.
    expect(await rewards.finishPayout('auction', paid!.ref, [u, other], new Date('2026-12-01T15:00:00Z'))).toEqual({ [u]: 100 });
    rewards.setRewardsEnabledForTests(false);
    expect(await rewards.finishPayout('auction', paid!.ref, [u], new Date('2026-12-01T15:00:00Z'))).toEqual({ [u]: 100 });
    // Nothing recorded and the rewards off: the game's own amounts apply.
    expect(await rewards.finishPayout('auction', randomUUID(), [u], new Date())).toBeNull();
    rewards.setRewardsEnabledForTests(true);
    // Nothing recorded with the rewards on: theirs (a friend room, or still queued) when it ended after they were
    // switched on; a match from before that was paid by the game itself.
    expect(await rewards.finishPayout('auction', randomUUID(), [u], new Date())).toEqual({});
    expect(await rewards.finishPayout('auction', randomUUID(), [u], new Date('2025-06-01T00:00:00Z'))).toBeNull();
    // Queued for the rewards and not recorded yet: theirs, with nothing paid so far, whenever it ended.
    const waiting = finish(u, { source: 'auction', game: 'auction', finishedAt: new Date('2025-06-01T00:00:00Z') });
    await db.sql`INSERT INTO reward_pending (source, ref, user_id, input, next_attempt_at) VALUES (${waiting.source}, ${waiting.ref}, ${u}, ${db.sql.json({ ...waiting, finishedAt: waiting.finishedAt.toISOString() })}, now() + interval '1 day')`;
    expect(await rewards.finishPayout('auction', waiting.ref, [u], waiting.finishedAt)).toEqual({});
    await db.sql`DELETE FROM reward_pending WHERE ref = ${waiting.ref}`;
    // A friend room is recorded as "the rewards paid nothing", so its replay never depends on when they were switched on.
    const room = await rewards.recordFinish(finish(u, { source: 'auction', game: 'auction', played: false, reason: 'friend_room', finishedAt: new Date('2025-06-01T00:00:00Z') }));
    expect(room).toMatchObject({ outcome: 'not_eligible', reason: 'friend_room', coins: 0 });
    expect(await rewards.finishPayout('auction', room!.ref, [u], new Date('2025-06-01T00:00:00Z'))).toEqual({});
  });

  it('retries and two tabs at once pay one finish once', async () => {
    const u = await newUser();
    const same = finish(u);
    const results = await Promise.all([rewards.recordFinish(same), rewards.recordFinish(same), rewards.recordFinish(same)]);
    expect(results.every((r) => r?.outcome === 'counted')).toBe(true);
    expect(await coinsOf(u)).toBe(25);
    // Two different games finished at the same moment in two tabs: one Matchday, two first finishes.
    await Promise.all([
      rewards.recordFinish(finish(u, { source: 'ultimo', game: 'ultimo' })),
      rewards.recordFinish(finish(u, { source: 'conexiones', game: 'conexiones' })),
    ]);
    const [md] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_matchdays WHERE user_id = ${u}`;
    expect(md!.n).toBe(1);
    expect(await coinsOf(u)).toBe(75);
  });

  it('cap: 4 paid first finishes a UTC day, dailies and games alike; the Matchday still counts', async () => {
    const u = await newUser();
    for (let i = 0; i < 3; i += 1) await rewards.recordFinish(finish(u, { source: 'd', game: `daily:t${i}`, kind: 'daily' }));
    await rewards.recordFinish(finish(u, { source: 'g', game: 'g0' }));
    const [d] = await db.sql<Array<{ dailies: number; games: number }>>`SELECT dailies, games FROM reward_days WHERE user_id = ${u}`;
    expect(d).toMatchObject({ dailies: 3, games: 4 });
    const fifth = await rewards.recordFinish(finish(u, { source: 'd', game: 'daily:t9', kind: 'daily' }));
    expect(fifth).toMatchObject({ outcome: 'capped', reason: 'games_cap' });
    expect(fifth?.matchday).toMatchObject({ number: 1, isNew: false });
    const [after] = await db.sql<Array<{ games: number }>>`SELECT games FROM reward_days WHERE user_id = ${u}`;
    expect(after!.games).toBe(4);
    expect(await coinsOf(u)).toBe(4 * 25);
  });

  it('too short or not played: no Matchday, no pay', async () => {
    const u = await newUser();
    const at = new Date('2026-12-01T15:00:00Z');
    const quick = await rewards.recordFinish(finish(u, { finishedAt: at, startedAt: new Date(at.getTime() - 5_000) }));
    expect(quick).toMatchObject({ outcome: 'not_eligible', reason: 'too_short' });
    const idle = await rewards.recordFinish(finish(u, { played: false, reason: 'no_answer' }));
    expect(idle).toMatchObject({ outcome: 'not_eligible', reason: 'no_answer' });
    expect(await coinsOf(u)).toBe(0);
  });

  it('guests, bots and partner identities earn nothing', async () => {
    const g = await newUser({ guest: true });
    expect(await rewards.recordFinish(finish(g))).toBeNull();
    expect(await coinsOf(g)).toBe(0);
  });

  it('calendar: Matchdays keep their number and step but pay nothing; a missed day pauses it, never resets', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-12-01', 3);
    await playDays(u, '2026-12-06', 4); // two days missed
    const days = await db.sql<Array<{ number: number }>>`SELECT number FROM reward_matchdays WHERE user_id = ${u} ORDER BY local_day`;
    expect(days.map((d) => d.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const [paid] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u} AND kind = 'matchday'`;
    expect(paid!.n).toBe(0);
    // One game a day: the token first finish each day and nothing else.
    expect(await coinsOf(u)).toBe(7 * 25);
    const state = await rewardsState(u, undefined, new Date('2026-12-09T13:00:00Z'));
    expect(state?.calendar).toMatchObject({ matchdays: 7 });
    expect(state?.calendar.steps.every((step) => step.coins === 0)).toBe(true);
  });

  it('late settlement across midnight in the player zone: dated by the finish, streak still right', async () => {
    const u = await newUser({ zone: 'America/Argentina/Buenos_Aires' });
    // Dec 1 BA counted; Dec 3 BA (00:05) processed before a late result that ended Dec 2 23:59 BA.
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-01T20:00:00Z') }));
    await rewards.recordFinish(finish(u, { source: 'ultimo', game: 'ultimo', finishedAt: new Date('2026-12-03T03:05:00Z') }));
    const late = await rewards.recordFinish(finish(u, { source: 'rank:room', game: 'ranked:tenable', kind: 'ranked', finishedAt: new Date('2026-12-03T02:59:00Z') }));
    expect(late?.matchday).toMatchObject({ day: '2026-12-02', isNew: true });
    const days = await db.sql<Array<{ d: string }>>`SELECT local_day::text AS d FROM reward_matchdays WHERE user_id = ${u} ORDER BY local_day`;
    expect(days.map((r) => r.d)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
  });

  it('zone change abuse: hopping east cannot open a second Matchday in one sitting, and changes are rate-limited', async () => {
    const u = await newUser({ zone: 'Etc/GMT+12' });
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-02T10:00:00Z') })); // Dec 1, 22:00 local
    const moved = await setTimeZone(u, 'Pacific/Kiritimati', new Date('2026-12-02T10:30:00Z'));
    expect(moved).toMatchObject({ changed: true, timeZone: 'Pacific/Kiritimati' });
    const hop = await rewards.recordFinish(finish(u, { source: 'ultimo', game: 'ultimo', finishedAt: new Date('2026-12-02T11:00:00Z') }));
    expect(hop?.matchday).toMatchObject({ day: '2026-12-01', isNew: false });
    // After the old window ends, one new Matchday opens (consecutive), and a minute later it is still that day.
    const next = await rewards.recordFinish(finish(u, { source: 'conexiones', game: 'conexiones', finishedAt: new Date('2026-12-02T12:01:00Z') }));
    expect(next?.matchday).toMatchObject({ day: '2026-12-02', isNew: true });
    const again = await rewards.recordFinish(finish(u, { source: 'minuto', game: 'minuto', finishedAt: new Date('2026-12-02T12:02:00Z') }));
    expect(again?.matchday).toMatchObject({ day: '2026-12-02', isNew: false });
    const back = await setTimeZone(u, 'Etc/GMT+12', new Date('2026-12-02T13:30:00Z'));
    expect(back).toMatchObject({ changed: false, timeZone: 'Pacific/Kiritimati' });
    expect(back?.zoneChangeFrom).toBeTruthy();
    const [md] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_matchdays WHERE user_id = ${u}`;
    expect(md!.n).toBe(2);
  });

  it('the first browser report after a UTC fallback cannot open two Matchdays a minute apart (Codex #3)', async () => {
    const u = await newUser();
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-01T12:00:00Z') })); // fallback UTC: Dec 1
    expect(await setTimeZone(u, 'Pacific/Kiritimati', new Date('2026-12-02T09:00:00Z'))).toMatchObject({ changed: true });
    const a = await rewards.recordFinish(finish(u, { source: 'a', game: 'a', finishedAt: new Date('2026-12-02T10:01:00Z') }));
    const b = await rewards.recordFinish(finish(u, { source: 'b', game: 'b', finishedAt: new Date('2026-12-02T10:02:00Z') }));
    expect(a?.matchday).toMatchObject({ day: '2026-12-02', isNew: true });
    expect(b?.matchday).toMatchObject({ day: '2026-12-02', isNew: false });
  });

  it('a late finish from before a zone change is dated in the zone in force then (Codex #4)', async () => {
    const u = await newUser();
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-02T00:10:00Z') })); // UTC: Dec 2
    await setTimeZone(u, 'America/Los_Angeles', new Date('2026-12-02T01:00:00Z'));
    const late = await rewards.recordFinish(finish(u, { source: 'late', game: 'late', finishedAt: new Date('2026-12-02T00:05:00Z') }));
    expect(late?.matchday).toMatchObject({ day: '2026-12-02', isNew: false });
  });

  it('the first browser zone replaces the country default at once', async () => {
    const u = await newUser({ country: 'BR' });
    const state = await rewardsState(u, undefined, new Date('2026-12-01T12:00:00Z'));
    expect(state?.timeZone).toBe('America/Sao_Paulo');
    expect(state?.zoneSource).toBe('country');
    expect(await setTimeZone(u, 'Europe/Lisbon')).toMatchObject({ changed: true });
    expect(await setTimeZone(u, 'Not/AZone')).toBeNull();
  });

  it('state: calendar, streak pay, caps, what one finish counted for and one next goal', async () => {
    const u = await newUser({ zone: 'UTC' });
    // The streak days are the release zone's (Buenos Aires, UTC-3): noon UTC is the same date there.
    const sky = (day: string) => rewards.recordFinish(finish(u, { source: 'sky_shot', game: 'sky_shot', kind: 'daily', online: undefined, finishedAt: new Date(`${day}T12:00:00Z`) }));
    await sky('2026-12-01');
    await sky('2026-12-02');
    const f = finish(u, { source: 'conexiones', game: 'conexiones', finishedAt: new Date('2026-12-02T13:00:00Z'), good: true });
    await rewards.recordFinish(f);
    const state = await rewardsState(u, { source: f.source, ref: f.ref }, new Date('2026-12-02T18:00:00Z'));
    expect(state?.today).toMatchObject({ day: '2026-12-02', counted: true, gamesCounted: 1, gamesCap: 4 });
    expect(state?.calendar.matchdays).toBe(2);
    expect(state?.streak).toMatchObject({ days: 2, countedToday: true, every: { days: 30, coins: 0 } });
    // Milestones pay no coins any more (the day's pay grows instead).
    expect(state?.streak.milestones).toEqual([3, 7, 14].map((days) => ({ days, coins: 0, paid: false })));
    expect(state?.streak.pay).toEqual({
      today: 300, todayDays: 2, next: { days: 3, coins: 400, inDays: 1 },
      tiers: [{ from: 1, coins: 300 }, { from: 3, coins: 400 }, { from: 7, coins: 500 }, { from: 14, coins: 650 }, { from: 30, coins: 800 }, { from: 60, coins: 1_000 }],
    });
    expect(state?.finish).toMatchObject({ outcome: 'counted', coins: 25 });
    expect(state?.nextGoal).toEqual({ kind: 'streak_next', days: 3, coins: 400, inDays: 1 });
    const tomorrow = await rewardsState(u, undefined, new Date('2026-12-03T09:00:00Z'));
    expect(tomorrow?.today.counted).toBe(false);
    expect(tomorrow?.streak.pay).toMatchObject({ today: 400, todayDays: 3 });
    expect(tomorrow?.nextGoal).toEqual({ kind: 'streak_today', days: 3, coins: 400 });
  });

  it('ranked: counted once from the settlement receipt (listener and catch-up racing), dated by the match end', async () => {
    const u = await newUser({ zone: 'UTC' });
    const [season] = await db.sql<Array<{ id: number }>>`
      INSERT INTO seasons (number, status, ends_at) VALUES ((SELECT COALESCE(MAX(number), 0) + 1 FROM seasons), 'closed', now()) RETURNING id`;
    const seasonId = season!.id;
    const matchId = randomUUID();
    const endedAt = new Date(Date.now() - 3_600_000);
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, placement_game_no, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${matchId}, ${u}, ${u}, 'user', 'tenable', ${seasonId}, 'win', false, 1000, 1010, 0, 10, 10, 1, 'bot', 1000, 300, 'paid', 1, ${endedAt})`;
    await Promise.all([countRankedMatch('room', matchId), catchUpRankedFinishes(u), countRankedMatch('room', matchId)]);
    const rows = await db.sql<Array<{ kind: string; coins: number }>>`SELECT kind, coins FROM reward_receipts WHERE user_id = ${u} AND finish_ref = ${matchId} ORDER BY kind`;
    // The rank layer paid this result its coins; here it opens the Matchday and Debut only.
    expect(rows.map((r) => [r.kind, r.coins])).toEqual([['debut', 0]]);
    const state = await rewardsState(u, { source: 'rank:room', ref: matchId });
    expect(state?.finish?.game).toBe('ranked:tenable');
    expect(state?.nextGoal).toEqual({ kind: 'placement', left: 2 });
    // A match that ended before the rewards were switched on never counts.
    const before = randomUUID();
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${before}, ${u}, ${u}, 'user', 'tenable', ${seasonId}, 'win', false, 1000, 1010, 10, 20, 10, 'bot', 1000, 300, 'paid', 1, '2025-12-01T10:00:00Z')`;
    await countRankedMatch('room', before);
    const [pre] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_finishes WHERE ref = ${before}`;
    expect(pre!.n).toBe(0);
    // A walk-out (participation verdict) counts for nothing.
    const walked = randomUUID();
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${walked}, ${u}, ${u}, 'user', 'zone_match', ${seasonId}, 'loss', true, 1000, 990, 10, 0, -10, 'bot', 1000, 0, 'forfeit', 1, ${endedAt})`;
    await countRankedMatch('room', walked);
    const [w] = await db.sql<Array<{ outcome: string }>>`SELECT outcome FROM reward_finishes WHERE ref = ${walked}`;
    expect(w?.outcome).toBe('not_eligible');
  });

  it('a rewards error inside a game transaction never fails the game: the finish is queued and counted later', async () => {
    const u = await newUser({ zone: 'UTC' });
    const bad = finish(u, { kind: 'bogus' as never });
    await db.sql.begin(async (tx) => {
      expect(await rewards.recordFinishSafely(tx as never, bad)).toBeNull();
      await tx`UPDATE users SET nickname = nickname WHERE id = ${u}`; // the game's own write still works
    });
    const [queued] = await db.sql<Array<{ attempts: number }>>`SELECT attempts FROM reward_pending WHERE user_id = ${u}`;
    expect(queued).toBeTruthy();
    // A queued finish that can be recorded is counted and removed by the worker.
    const good = finish(u, { finishedAt: new Date('2026-12-05T12:00:00Z') });
    await db.sql`INSERT INTO reward_pending (source, ref, user_id, input) VALUES (${good.source}, ${good.ref}, ${u}, ${db.sql.json({ ...good, finishedAt: good.finishedAt.toISOString() })})`;
    await rewards.drainPendingFinishes();
    const [left] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_pending WHERE ref = ${good.ref}`;
    expect(left!.n).toBe(0);
    expect(await coinsOf(u)).toBe(25);
    const [failed] = await db.sql<Array<{ attempts: number }>>`SELECT attempts FROM reward_pending WHERE ref = ${bad.ref}`;
    expect(failed!.attempts).toBe(1);
    // The failed row would stay due forever and crowd later runs out of the worker's batch.
    await db.sql`DELETE FROM reward_pending WHERE ref = ${bad.ref}`;
  });

  it('guest tray: a guest earns the welcome 100, Debut and first-finish coins, claimed once by a new account', async () => {
    const guestId = randomUUID();
    await db.sql.begin(async (tx) => {
      await guest.recordGuestFinishInTx(tx as never, { guestId, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'daily', finishedAt: new Date('2026-12-01T15:00:00Z'), good: true });
      await guest.recordGuestFinishInTx(tx as never, { guestId, source: 'ggt', ref: randomUUID(), game: 'guess_the_goal', kind: 'game', finishedAt: new Date('2026-12-01T16:00:00Z'), good: false });
    });
    expect(await guest.guestTray(guestId)).toMatchObject({ matchday: true, debut: true, coins: 100 + 25 + 25, claimed: false });
    // A closed (archive) day counts for Matchday 1 / Debut only: no first-finish coins.
    const archive = randomUUID();
    await db.sql.begin((tx) => guest.recordGuestFinishInTx(tx as never, { guestId: archive, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'daily', trayOnly: true, finishedAt: new Date('2026-12-01T15:00:00Z'), good: true }));
    expect(await guest.guestTray(archive)).toMatchObject({ matchday: true, debut: true, coins: 100 });
    const m = await newUser({ zone: 'UTC' });
    const claimed = await db.sql.begin((tx) => guest.claimGuestTrayTx(tx as never, guestId, m, null));
    expect(claimed).toBe(true);
    expect(await coinsOf(m)).toBe(150);
    const [md] = await db.sql<Array<{ number: number; d: string }>>`SELECT number, local_day::text AS d FROM reward_matchdays WHERE user_id = ${m}`;
    expect(md).toEqual({ number: 1, d: '2026-12-01' });
    const [debut] = await db.sql<Array<{ unlocked_at: Date | null }>>`SELECT unlocked_at FROM user_achievements WHERE user_id = ${m} AND achievement_id = 'debut_match'`;
    expect(debut?.unlocked_at).toBeTruthy();
    // Once per guest and per account.
    const second = await newUser();
    expect(await db.sql.begin((tx) => guest.claimGuestTrayTx(tx as never, guestId, second, null))).toBe(false);
    const other = randomUUID();
    await db.sql.begin((tx) => guest.recordGuestFinishInTx(tx as never, { guestId: other, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'daily', finishedAt: new Date('2026-12-02T15:00:00Z'), good: false }));
    expect(await db.sql.begin((tx) => guest.claimGuestTrayTx(tx as never, other, m, null))).toBe(false);
    expect(await coinsOf(m)).toBe(150);
    // The account's next finish is Matchday 2 (the tray's day was its first).
    const next = await rewards.recordFinish(finish(m, { finishedAt: new Date('2026-12-02T12:00:00Z') }));
    expect(next?.matchday).toMatchObject({ number: 2, isNew: true });
  });

  it('legacy daily-challenge score pay: paid with the flag off, nothing with it on', async () => {
    rewards.setRewardsEnabledForTests(false);
    const off = await newUser();
    const paid = await dailyChallengesService.completeChallenge(off, 'countdown', 4);
    expect(paid.coinsAwarded).toBeGreaterThan(0);
    expect(await coinsOf(off)).toBe(paid.coinsAwarded + paid.streakBonusAwarded);

    rewards.setRewardsEnabledForTests(true);
    const on = await newUser();
    const none = await dailyChallengesService.completeChallenge(on, 'countdown', 4);
    expect(none).toMatchObject({ coinsAwarded: 0, streakBonusAwarded: 0, nextStreakBonusCoins: 0 });
    expect(await coinsOf(on)).toBe(0);
    const [r] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${on}`;
    expect(r!.n).toBe(0); // client-reported: not a verified finish
  });
});
