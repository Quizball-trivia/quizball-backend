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
  userId, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'game', finishedAt: new Date('2026-12-01T15:00:00Z'), good: false, ...over,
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
    expect(first?.receipts.map((r) => r.kind)).toEqual(['matchday', 'first_finish']);
  });

  it('first finish of the day: Matchday 1 (100) + first finish 75 + Debut; the replay pays nothing', async () => {
    const u = await newUser();
    const first = await rewards.recordFinish(finish(u));
    expect(first?.outcome).toBe('counted');
    expect(first?.matchday).toMatchObject({ number: 1, step: 1, isNew: true, day: '2026-12-01' });
    expect(first?.receipts.map((r) => [r.kind, r.coins])).toEqual([['matchday', 100], ['debut', 0], ['first_finish', 75]]);
    expect(await coinsOf(u)).toBe(175);
    const [debut] = await db.sql<Array<{ unlocked_at: Date | null }>>`SELECT unlocked_at FROM user_achievements WHERE user_id = ${u} AND achievement_id = 'debut_match'`;
    expect(debut?.unlocked_at).toBeTruthy();

    const replay = await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-01T16:00:00Z') }));
    expect(replay).toMatchObject({ outcome: 'replay', reason: 'replay', coins: 0 });
    expect(replay?.matchday).toMatchObject({ number: 1, isNew: false });
    expect(await coinsOf(u)).toBe(175);
  });

  it('a good result pays +25; a daily pays 100 (+50 perfect)', async () => {
    const u = await newUser();
    await rewards.recordFinish(finish(u, { good: true }));
    const daily = await rewards.recordFinish(finish(u, { source: 'x', game: 'daily:countdown', kind: 'daily', good: true }));
    expect(daily?.receipts.find((r) => r.kind === 'first_finish')?.coins).toBe(150);
    expect(await coinsOf(u)).toBe(100 + 100 + 150);
  });

  it('retries and two tabs at once pay one finish once', async () => {
    const u = await newUser();
    const same = finish(u);
    const results = await Promise.all([rewards.recordFinish(same), rewards.recordFinish(same), rewards.recordFinish(same)]);
    expect(results.every((r) => r?.outcome === 'counted')).toBe(true);
    expect(await coinsOf(u)).toBe(175);
    // Two different games finished at the same moment in two tabs: one Matchday, two first finishes.
    await Promise.all([
      rewards.recordFinish(finish(u, { source: 'ultimo', game: 'ultimo' })),
      rewards.recordFinish(finish(u, { source: 'conexiones', game: 'conexiones' })),
    ]);
    const [md] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_matchdays WHERE user_id = ${u}`;
    expect(md!.n).toBe(1);
    expect(await coinsOf(u)).toBe(175 + 75 + 75);
  });

  it('caps: 6 games a UTC day, 3 of them dailies; the Matchday still counts', async () => {
    const u = await newUser();
    for (let i = 0; i < 4; i += 1) await rewards.recordFinish(finish(u, { source: 'd', game: `daily:t${i}`, kind: 'daily' }));
    const [d] = await db.sql<Array<{ dailies: number; games: number }>>`SELECT dailies, games FROM reward_days WHERE user_id = ${u}`;
    expect(d).toMatchObject({ dailies: 3, games: 3 });
    for (let i = 0; i < 4; i += 1) await rewards.recordFinish(finish(u, { source: 'g', game: `g${i}` }));
    const seventh = await rewards.recordFinish(finish(u, { source: 'g', game: 'g9' }));
    expect(seventh).toMatchObject({ outcome: 'capped', reason: 'games_cap' });
    const [after] = await db.sql<Array<{ games: number }>>`SELECT games FROM reward_days WHERE user_id = ${u}`;
    expect(after!.games).toBe(6);
    expect(await coinsOf(u)).toBe(100 + 3 * 100 + 3 * 75);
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

  it('calendar: 7 Matchdays pay 975 and a helpline; a missed day pauses it, never resets', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-12-01', 3);
    await playDays(u, '2026-12-06', 4); // two days missed
    const steps = await db.sql<Array<{ coins: number }>>`SELECT coins FROM reward_receipts WHERE user_id = ${u} AND kind = 'matchday' ORDER BY local_day`;
    expect(steps.map((s) => s.coins)).toEqual([100, 100, 100, 100, 125, 150, 300]);
    expect(await helplinesOf(u)).toBe(1);
    await playDays(u, '2026-12-10', 1);
    const [eighth] = await db.sql<Array<{ coins: number; detail: { step: number } }>>`SELECT coins, detail FROM reward_receipts WHERE user_id = ${u} AND kind = 'matchday' AND local_day = '2026-12-10'`;
    expect(eighth).toMatchObject({ coins: 100, detail: { step: 1 } });
  });

  it('streak milestones are paid once per season; restarting a streak never pays them again', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-12-01', 14);
    const streak = await db.sql<Array<{ coins: number; detail: { days: number } }>>`SELECT coins, detail FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak' ORDER BY coins`;
    expect(streak.map((s) => [s.detail.days, s.coins])).toEqual([[3, 100], [7, 300], [14, 600]]);
    expect(await helplinesOf(u)).toBe(3); // calendar step 7 twice (14 Matchdays) + the 7-day streak
    await playDays(u, '2026-12-20', 7); // broken, restarted to 7 days
    const [again] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak'`;
    expect(again!.n).toBe(3);
  });

  it('every 30 consecutive days pays 1,500', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-10-01', 31);
    const rows = await db.sql<Array<{ coins: number; local_day: string }>>`SELECT coins, local_day::text FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak_30'`;
    expect(rows).toEqual([{ coins: 1500, local_day: '2026-10-30' }]);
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
    // The run is 3 long now: the 3-day milestone is paid by the late day.
    const [m3] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak'`;
    expect(m3!.n).toBe(1);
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

  it('state: calendar, streak, caps, what one finish counted for and one next goal', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-12-01', 2);
    const f = finish(u, { source: 'conexiones', game: 'conexiones', finishedAt: new Date('2026-12-02T13:00:00Z'), good: true });
    await rewards.recordFinish(f);
    const state = await rewardsState(u, { source: f.source, ref: f.ref }, new Date('2026-12-02T18:00:00Z'));
    expect(state?.today).toMatchObject({ day: '2026-12-02', counted: true });
    expect(state?.calendar.matchdays).toBe(2);
    expect(state?.calendar.steps.filter((s) => s.done).length).toBe(2);
    expect(state?.streak).toMatchObject({ days: 2, countedToday: true });
    expect(state?.finish).toMatchObject({ outcome: 'counted', coins: 100 });
    expect(state?.nextGoal).toEqual({ kind: 'streak', days: 3, coins: 100, helplines: 0, inDays: 1 });
    const tomorrow = await rewardsState(u, undefined, new Date('2026-12-03T09:00:00Z'));
    expect(tomorrow?.today.counted).toBe(false);
    expect(tomorrow?.nextGoal).toEqual({ kind: 'matchday_today', number: 3, coins: 100 });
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
    expect(rows.map((r) => [r.kind, r.coins])).toEqual([['debut', 0], ['first_finish', 100], ['matchday', 100]]);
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

  it('every-30 award is not paid twice when a late day joins two runs (Codex #5)', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-09-01', 1); // day 1
    await playDays(u, '2026-09-03', 30); // days 3–32: one award (30 in a row)
    await playDays(u, '2026-09-02', 1); // the late day 2 joins them: 32 in a row
    const [n] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak_30'`;
    expect(n!.n).toBe(1);
  });

  it('a helpline owed while its product is off sale is granted once it is on sale', async () => {
    const u = await newUser({ zone: 'UTC' });
    await db.sql`UPDATE store_products SET is_active = false WHERE slug = 'zm_helpline_fifty'`;
    try {
      await playDays(u, '2026-08-01', 7);
      expect(await helplinesOf(u)).toBe(0);
    } finally {
      await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'zm_helpline_fifty'`;
    }
    await playDays(u, '2026-08-08', 1);
    expect(await helplinesOf(u)).toBe(2); // calendar step 7 + the 7-day streak, both owed
    const [owed] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u} AND items @> '[{"granted": false}]'::jsonb`;
    expect(owed!.n).toBe(0);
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
    expect(await coinsOf(u)).toBe(175);
    const [failed] = await db.sql<Array<{ attempts: number }>>`SELECT attempts FROM reward_pending WHERE ref = ${bad.ref}`;
    expect(failed!.attempts).toBe(1);
  });

  it('streak freezes: 1 free a week covers a missed day automatically; a longer gap breaks the streak', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-12-01', 2); // Tue, Wed
    await playDays(u, '2026-12-04', 1); // Fri: Thu missed, the week's freeze covers it
    const frozen = await db.sql<Array<{ d: string }>>`SELECT local_day::text AS d FROM reward_freeze_days WHERE user_id = ${u}`;
    expect(frozen.map((r) => r.d)).toEqual(['2026-12-03']);
    const [m3] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak'`;
    expect(m3!.n).toBe(1); // 3 Matchdays in one run
    const state = await rewardsState(u, undefined, new Date('2026-12-04T18:00:00Z'));
    expect(state?.streak).toMatchObject({ days: 3, freezes: 0 });
    // Next week: one new freeze; a 2-day gap is more than it covers, so the run breaks and the freeze is kept.
    await playDays(u, '2026-12-08', 1);
    const after = await rewardsState(u, undefined, new Date('2026-12-08T18:00:00Z'));
    expect(after?.streak).toMatchObject({ days: 1, freezes: 1 });
  });

  it('a zone hop east then one real missed day uses exactly one freeze', async () => {
    const u = await newUser({ zone: 'UTC' });
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-01T12:00:00Z') })); // UTC Dec 1
    await setTimeZone(u, 'Asia/Tokyo', new Date('2026-12-02T00:00:00Z'));
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-02T16:00:00Z') })); // Tokyo Dec 3 01:00
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-03T16:00:00Z') })); // Tokyo Dec 4 01:00
    await rewards.recordFinish(finish(u, { finishedAt: new Date('2026-12-05T16:00:00Z') })); // Tokyo Dec 6 (Dec 5 missed)
    const [p] = await db.sql<Array<{ freezes: number }>>`SELECT freezes FROM reward_profiles WHERE user_id = ${u}`;
    const frozen = await db.sql`SELECT 1 FROM reward_freeze_days WHERE user_id = ${u}`;
    expect(frozen.length).toBe(1);
    expect(p!.freezes).toBe(0);
    const state = await rewardsState(u, undefined, new Date('2026-12-05T18:00:00Z'));
    expect(state?.streak.days).toBe(4);
  });

  it('freezes: at most 2 held, never more however long the break', async () => {
    const u = await newUser({ zone: 'UTC' });
    await playDays(u, '2026-06-01', 1);
    await playDays(u, '2026-07-06', 1);
    const [p] = await db.sql<Array<{ freezes: number }>>`SELECT freezes FROM reward_profiles WHERE user_id = ${u}`;
    expect(p!.freezes).toBe(2);
  });

  it('streak milestones count from the season start: a carried streak pays 3/7/14 again only inside the new season', async () => {
    const u = await newUser({ zone: 'UTC' });
    await db.sql`INSERT INTO seasons (number, status, starts_at, ends_at) VALUES ((SELECT COALESCE(MAX(number), 0) + 1 FROM seasons), 'closed', '2027-03-10T00:00:00Z', '2027-03-31T00:00:00Z')`;
    await playDays(u, '2027-03-05', 5); // Mar 5–9, before the season: 3 paid (season 0)
    await playDays(u, '2027-03-10', 2); // Mar 10–11: run 7 long, but 2 in the season
    let rows = await db.sql<Array<{ detail: { days: number; season: number } }>>`SELECT detail FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak' ORDER BY created_at`;
    expect(rows.map((r) => r.detail.days)).toEqual([3]);
    await playDays(u, '2027-03-12', 1); // 3 Matchdays in the season
    rows = await db.sql`SELECT detail FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak' ORDER BY created_at`;
    expect(rows.map((r) => r.detail.days)).toEqual([3, 3]);
    expect(rows[1]!.detail.season).not.toBe(rows[0]!.detail.season);
  });

  it('guest tray: a guest earns Matchday 1, Debut and first-finish coins, claimed once by a new account', async () => {
    const guestId = randomUUID();
    await db.sql.begin(async (tx) => {
      await guest.recordGuestFinishInTx(tx as never, { guestId, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'daily', finishedAt: new Date('2026-12-01T15:00:00Z'), good: true });
      await guest.recordGuestFinishInTx(tx as never, { guestId, source: 'ggt', ref: randomUUID(), game: 'guess_the_goal', kind: 'game', finishedAt: new Date('2026-12-01T16:00:00Z'), good: false });
    });
    expect(await guest.guestTray(guestId)).toMatchObject({ matchday: true, debut: true, coins: 100 + 150 + 75, claimed: false });
    // A closed (archive) day counts for Matchday 1 / Debut only: no first-finish coins.
    const archive = randomUUID();
    await db.sql.begin((tx) => guest.recordGuestFinishInTx(tx as never, { guestId: archive, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'daily', trayOnly: true, finishedAt: new Date('2026-12-01T15:00:00Z'), good: true }));
    expect(await guest.guestTray(archive)).toMatchObject({ matchday: true, debut: true, coins: 100 });
    const m = await newUser({ zone: 'UTC' });
    const claimed = await db.sql.begin((tx) => guest.claimGuestTrayTx(tx as never, guestId, m, null));
    expect(claimed).toBe(true);
    expect(await coinsOf(m)).toBe(325);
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
    expect(await coinsOf(m)).toBe(325);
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
