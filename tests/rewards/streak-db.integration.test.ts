import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (REWARDS_TEST_DATABASE_URL, a local clone with every migration applied): the Season 3 daily
 * streak (STREAKS.md): one online win a day, the play rule, freezes (starter, use, refund, buy, cap, milestone),
 * repair, idempotency and concurrency, midnight, zones and DST. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const rewards = await import('../../src/modules/rewards/rewards.service.js');
const streaks = await import('../../src/modules/rewards/streak.service.js');
const { rewardsState } = await import('../../src/modules/rewards/rewards.read.js');
const { countRankedMatch, catchUpRankedFinishes } = await import('../../src/modules/rewards/rewards.ranked.js');

type Finish = Parameters<typeof rewards.recordFinish>[0];

const newUser = async (zone = 'UTC', coins = 0) => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, country, coins) VALUES (${id}, ${`st-${id.slice(0, 8)}`}, false, null, ${coins})`;
  await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source, zone_set_at) VALUES (${id}, ${zone}, 'browser', '2026-01-01')`;
  return id;
};
const online = (userId: string, at: string, over: Partial<Finish> = {}): Finish => ({
  userId, source: 'rank:room', ref: randomUUID(), game: 'ranked:tenable', kind: 'ranked', finishedAt: new Date(at), good: true,
  online: { win: true }, ...over,
});
const win = (userId: string, at: string, over: Partial<Finish> = {}) => rewards.recordFinish(online(userId, at, over));
/** One online win a day at noon UTC from `from`, `n` days. */
const winDays = async (userId: string, from: string, n: number) => {
  for (let i = 0; i < n; i += 1) await win(userId, new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000).toISOString());
};
const streakDays = async (u: string) => (await db.sql<Array<{ d: string }>>`SELECT local_day::text AS d FROM streak_days WHERE user_id = ${u} ORDER BY local_day`).map((r) => r.d);
const covers = async (u: string) => (await db.sql<Array<{ d: string; kind: string }>>`SELECT local_day::text AS d, kind FROM streak_cover_days WHERE user_id = ${u} ORDER BY local_day`).map((r) => `${r.d}:${r.kind}`);
const freezes = async (u: string) => Number((await db.sql<Array<{ f: number }>>`SELECT freezes AS f FROM streak_profiles WHERE user_id = ${u}`)[0]?.f);
const coinsOf = async (u: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${u}`)[0]!.coins);
const state = (u: string, at: string) => rewardsState(u, undefined, new Date(at)).then((s) => s!.streak);

describe.skipIf(!url)('Season 3 daily streak on real Postgres', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.sql`
      INSERT INTO store_products (slug, type, price_cents, is_active, metadata)
      VALUES ('zm_helpline_fifty', 'helpline', 250, true, ${db.sql.json({ game: 'zone_match', helplineId: 'fifty' })})
      ON CONFLICT (slug) DO NOTHING`;
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    streaks.setStreakRuleForTests(null);
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(() => {
    rewards.setRewardsEnabledForTests(true);
    streaks.setStreakRuleForTests('win');
  });

  it('Sky Shot uses the release day for daily completion, freezes and milestone rewards', async () => {
    streaks.setStreakRuleForTests(null);
    const u = await newUser('Asia/Tbilisi');
    const finish = (at: string) => win(u, at, { source: 'sky_shot', game: 'sky_shot', kind: 'daily', online: undefined, good: false });
    expect((await win(u, '2026-12-02T01:00:00Z'))?.streak).toBeNull();
    expect((await finish('2026-12-02T02:50:00Z'))?.streak).toMatchObject({ day: '2026-12-01', days: 1 });
    expect((await finish('2026-12-02T03:10:00Z'))?.streak).toMatchObject({ day: '2026-12-02', days: 2 });
    expect((await finish('2026-12-02T12:00:00Z'))?.streak?.extended).toBe(false);
    expect((await finish('2026-12-04T12:00:00Z'))?.streak).toMatchObject({ days: 3, milestone: 3 });
    expect(await state(u, '2026-12-04T21:00:00Z')).toMatchObject({ days: 3, countedToday: true, freezes: 2 });
  });

  it('win rule: an online win opens the day; a loss, a draw, a solo finish and a repeat-pair win do not', async () => {
    const u = await newUser();
    expect((await win(u, '2026-12-01T10:00:00Z', { online: { win: false }, good: false }))?.streak).toBeNull();
    expect((await rewards.recordFinish({ ...online(u, '2026-12-01T11:00:00Z'), online: undefined, source: 'pistas', game: 'pistas', kind: 'daily' }))?.streak).toBeNull();
    expect(await streakDays(u)).toEqual([]);
    const first = await win(u, '2026-12-01T12:00:00Z');
    expect(first?.streak).toMatchObject({ day: '2026-12-01', days: 1, extended: true });
    const again = await win(u, '2026-12-01T13:00:00Z');
    expect(again?.streak).toMatchObject({ days: 1, extended: false });
    expect(await streakDays(u)).toEqual(['2026-12-01']);
  });

  it('ranked receipts: a participation verdict never counts, a held one counts once released, repeat pairs count', async () => {
    const u = await newUser();
    const [season] = await db.sql<Array<{ id: number }>>`
      INSERT INTO seasons (number, status, ends_at) VALUES ((SELECT COALESCE(MAX(number), 0) + 1 FROM seasons), 'closed', now()) RETURNING id`;
    const at = new Date(Date.now() - 3_600_000);
    const insert = (match: string, repeat: number, rule: string) => db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, repeat_factor, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${match}, ${u}, ${u}, 'user', 'tenable', ${season!.id}, 'win', false, 1000, 1005, 0, 5, 5, ${repeat}, 'user', 1000, 150, ${rule}, 1, ${at})`;
    const short = randomUUID();
    await insert(short, 1, 'participation');
    await countRankedMatch('room', short);
    const held = randomUUID();
    await insert(held, 1, 'held');
    await countRankedMatch('room', held);
    expect(await streakDays(u)).toEqual([]);
    const [f] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM reward_finishes WHERE ref = ${held}`;
    expect(f!.n).toBe(0); // not recorded while held: the release is counted by the catch-up
    await db.sql`UPDATE rating_changes SET coin_rule = 'paid' WHERE match_id = ${held}`;
    await catchUpRankedFinishes(u);
    expect((await streakDays(u)).length).toBe(1);
    const repeat = randomUUID();
    await insert(repeat, 0.5, 'paid');
    await countRankedMatch('room', repeat);
    const [r] = await db.sql<Array<{ outcome: string }>>`SELECT outcome FROM reward_finishes WHERE ref = ${repeat}`;
    expect(r?.outcome).toBeTruthy();
  });

  it('results out of order: a later day settled first, then the late day it skipped over, keep the streak', async () => {
    const u = await newUser();
    await win(u, '2026-11-30T12:00:00Z'); // Mon
    await db.sql`UPDATE streak_profiles SET freezes = 1 WHERE user_id = ${u}`;
    await win(u, '2026-12-03T12:00:00Z'); // Thu arrives first: Tue + Wed missed > 1 freeze: lost
    expect((await state(u, '2026-12-03T13:00:00Z')).lost).toMatchObject({ lostDay: '2026-12-02' });
    await win(u, '2026-12-02T12:00:00Z'); // Wed, late
    const s = await state(u, '2026-12-03T14:00:00Z');
    expect(s).toMatchObject({ days: 3, lost: null, freezes: 0 });
    expect(await covers(u)).toEqual(['2026-12-01:freeze']);
  });

  it('results out of order, the other way: Monday, Thursday, then late Tuesday ends as in order (Wednesday frozen)', async () => {
    const u = await newUser();
    await win(u, '2026-11-30T12:00:00Z'); // Mon
    await db.sql`UPDATE streak_profiles SET freezes = 1 WHERE user_id = ${u}`;
    await win(u, '2026-12-03T12:00:00Z'); // Thu first: lost
    await win(u, '2026-12-01T12:00:00Z'); // Tue, late
    expect(await covers(u)).toEqual(['2026-12-02:freeze']);
    expect(await state(u, '2026-12-03T14:00:00Z')).toMatchObject({ days: 3, freezes: 0, lost: null });
  });

  it('the day pays by the streak length it reaches: 300 · 300 · 400, a retry pays once, and a broken streak starts again at 300', async () => {
    const u = await newUser();
    const first = online(u, '2026-12-01T12:00:00Z');
    expect((await rewards.recordFinish(first))?.streak).toMatchObject({ days: 1, extended: true, coins: 300 });
    // The same finish again, and a second win the same day: nothing more.
    expect((await rewards.recordFinish(first))?.streak).toMatchObject({ days: 1, coins: 300 });
    expect((await win(u, '2026-12-01T15:00:00Z'))?.streak).toMatchObject({ extended: false, coins: 0 });
    expect(await coinsOf(u)).toBe(300);
    expect((await win(u, '2026-12-02T12:00:00Z'))?.streak).toMatchObject({ days: 2, coins: 300 });
    expect((await win(u, '2026-12-03T12:00:00Z'))?.streak).toMatchObject({ days: 3, coins: 400 });
    expect(await coinsOf(u)).toBe(1_000);
    const paid = await db.sql<Array<{ key: string; coins: number; d: string; days: number; daily: boolean }>>`
      SELECT key, coins, local_day::text AS d, (detail->>'days')::int AS days, (detail->>'daily')::boolean AS daily
      FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak' AND detail->>'daily' = 'true' ORDER BY local_day`;
    expect(paid.map((r) => [r.d, r.days, r.coins, r.daily])).toEqual([['2026-12-01', 1, 300, true], ['2026-12-02', 2, 300, true], ['2026-12-03', 3, 400, true]]);
    expect(paid[0]!.key).toBe(`streakday:${u}:2026-12-01`);
    // What the streak tells the player: today done at 400, 4 more days to 500.
    expect((await state(u, '2026-12-03T13:00:00Z')).pay).toMatchObject({ today: 400, todayDays: 3, next: { days: 7, coins: 500, inDays: 4 } });
    // Tomorrow, before playing: today would pay 400 again (day 4).
    expect((await state(u, '2026-12-04T09:00:00Z')).pay).toMatchObject({ today: 400, todayDays: 4 });
    // Lost (no freezes): the next day played starts again at 300.
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    expect((await win(u, '2026-12-08T12:00:00Z'))?.streak).toMatchObject({ days: 1, coins: 300 });
  });

  it('the ladder: days 7, 14, 30 and 60 pay 500, 650, 800 and 1,000; the top has no next tier', async () => {
    const u = await newUser();
    await winDays(u, '2026-09-01', 60);
    const paid = await db.sql<Array<{ days: number; coins: number }>>`
      SELECT (detail->>'days')::int AS days, coins FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak' AND detail->>'daily' = 'true' ORDER BY local_day`;
    expect(paid.length).toBe(60);
    const at = (days: number) => paid.find((r) => r.days === days)!.coins;
    expect([1, 2, 3, 6, 7, 13, 14, 29, 30, 59, 60].map(at)).toEqual([300, 300, 400, 400, 500, 500, 650, 650, 800, 800, 1_000]);
    // 2·300 + 4·400 + 7·500 + 16·650 + 30·800 + 1,000
    expect(await coinsOf(u)).toBe(41_100);
    expect((await state(u, '2026-10-30T13:00:00Z')).pay).toMatchObject({ today: 1_000, todayDays: 60, next: null });
    // The milestones (3, 7, 14) and the two 30s are still marked, for season XP, but pay no coins.
    const marks = await db.sql<Array<{ kind: string; days: number; coins: number }>>`
      SELECT kind, (detail->>'days')::int AS days, coins FROM reward_receipts WHERE user_id = ${u} AND key LIKE 'wstreak%' ORDER BY 2`;
    expect(marks.map((m) => [m.kind, m.days, m.coins])).toEqual([['streak', 3, 0], ['streak', 7, 0], ['streak', 14, 0], ['streak_30', 30, 0], ['streak_30', 60, 0]]);
  });

  it('a late day that joins two runs is paid by the length it reaches; the days after it keep what they were paid', async () => {
    const u = await newUser();
    await winDays(u, '2026-09-01', 1);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    await winDays(u, '2026-09-03', 3); // Sep 3–5: a new run of 3 (300, 300, 400)
    const late = await win(u, '2026-09-02T12:00:00Z'); // joins them: 5 in a row, this day is its 2nd
    expect(late?.streak).toMatchObject({ day: '2026-09-02', days: 2, coins: 300 });
    expect(await coinsOf(u)).toBe(300 + 300 + 300 + 400 + 300);
  });

  it('a settled ranked result not yet told to the rewards keeps the repair waiting', async () => {
    const u = await newUser('UTC', 5_000);
    await winDays(u, '2026-12-01', 4);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    const [season] = await db.sql<Array<{ id: number }>>`
      INSERT INTO seasons (number, status, ends_at) VALUES ((SELECT COALESCE(MAX(number), 0) + 1 FROM seasons), 'closed', now()) RETURNING id`;
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${randomUUID()}, ${u}, ${u}, 'user', 'tenable', ${season!.id}, 'win', false, 1000, 1005, 0, 5, 5, 'user', 1000, 150, 'paid', 1, now())`;
    await expect(streaks.repairStreak(u, randomUUID(), '2026-12-05', new Date('2026-12-06T09:00:00Z'))).rejects.toMatchObject({ code: 'not_repairable' });
  });

  it('repair waits while a result is still settling, and is bound to the loss it was offered for', async () => {
    const u = await newUser('UTC', 5_000);
    await winDays(u, '2026-12-01', 4);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    const now = new Date('2026-12-06T09:00:00Z');
    await db.sql`INSERT INTO reward_pending (source, ref, user_id, input) VALUES ('rank:room', ${randomUUID()}, ${u}, '{}'::jsonb)`;
    expect((await state(u, now.toISOString())).lost).toMatchObject({ canRepair: false, pending: true });
    await expect(streaks.repairStreak(u, randomUUID(), '2026-12-05', now)).rejects.toMatchObject({ code: 'not_repairable' });
    await db.sql`DELETE FROM reward_pending WHERE user_id = ${u}`;
    await expect(streaks.repairStreak(u, randomUUID(), '2026-12-01', now)).rejects.toMatchObject({ code: 'not_repairable' });
    expect((await streaks.repairStreak(u, randomUUID(), '2026-12-05', now)).state.days).toBe(4);
  });

  it('repair then win, and win then repair, end the same: the repaired day pays nothing, the freeze at 7 is earned once', async () => {
    const a = await newUser('UTC', 5_000);
    const b = await newUser('UTC', 5_000);
    for (const u of [a, b]) {
      await winDays(u, '2026-12-01', 6); // Dec 1–6
      await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    }
    const now = new Date('2026-12-08T09:00:00Z'); // Dec 7 missed: lost
    await state(a, now.toISOString());
    await streaks.repairStreak(a, randomUUID(), '2026-12-07', now);
    await win(a, '2026-12-08T12:00:00Z');
    await win(b, '2026-12-08T10:00:00Z');
    await streaks.repairStreak(b, randomUUID(), '2026-12-07', new Date('2026-12-08T12:00:00Z'));
    for (const u of [a, b]) {
      const days = await db.sql<Array<{ d: string }>>`SELECT DISTINCT local_day::text AS d FROM reward_receipts WHERE user_id = ${u} AND kind = 'streak' ORDER BY 1`;
      // Seven played days are paid; Dec 7 (covered by the repair, not played) is not.
      expect(days.map((k) => k.d)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-08']);
      expect(await freezes(u)).toBe(1); // the 7-day freeze
      expect((await state(u, '2026-12-08T13:00:00Z')).days).toBe(7);
    }
    // Either order ends with the same coins: the day played before the repair was paid as a new day 1 (300) and the
    // repair tops it up to what day 7 pays (500). Both spent the same 1,000.
    expect(await coinsOf(a)).toBe(5_000 + 2 * 300 + 4 * 400 - 1_000 + 500);
    expect(await coinsOf(b)).toBe(await coinsOf(a));
    const [topUp] = await db.sql<Array<{ coins: number; detail: { days: number; topUp: boolean } }>>`SELECT coins, detail FROM reward_receipts WHERE key = ${`streakday-topup:${b}:2026-12-08`}`;
    expect(topUp).toMatchObject({ coins: 200, detail: { days: 7, topUp: true } });
    // The top-up is counted in the day's total it was paid on (the repair's day), like every other reward.
    const [day] = await db.sql<Array<{ coins: number }>>`SELECT coins FROM reward_days WHERE user_id = ${b} AND utc_day = '2026-12-08'`;
    expect(day!.coins).toBe(300 + 200);
  });

  it('play rule: a really-played loss counts; the day keeps the rule it was opened under', async () => {
    streaks.setStreakRuleForTests('play');
    const u = await newUser();
    const loss = await win(u, '2026-12-01T12:00:00Z', { online: { win: false }, good: false });
    expect(loss?.streak).toMatchObject({ extended: true, days: 1 });
    const [row] = await db.sql<Array<{ rule: string }>>`SELECT rule FROM streak_days WHERE user_id = ${u}`;
    expect(row!.rule).toBe('play');
    const walked = await win(u, '2026-12-02T12:00:00Z', { online: { win: false }, played: false, reason: 'forfeit' });
    expect(walked?.streak).toBeNull();
  });

  it('the same win twice, and five wins at once, open the day once', async () => {
    const u = await newUser();
    const f = online(u, '2026-12-01T12:00:00Z');
    const [a, b] = await Promise.all([rewards.recordFinish(f), rewards.recordFinish(f)]);
    expect([a?.streak?.extended, b?.streak?.extended]).toEqual([true, true]); // the replay reports what it counted for
    const many = await Promise.all(Array.from({ length: 5 }, (_, i) => win(u, `2026-12-02T1${i}:00:00Z`)));
    expect(many.filter((r) => r?.streak?.extended).length).toBe(1);
    expect(await streakDays(u)).toEqual(['2026-12-01', '2026-12-02']);
    const [ledger] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM streak_ledger WHERE user_id = ${u} AND kind = 'starter'`;
    expect(ledger!.n).toBe(1);
    expect(await freezes(u)).toBe(3);
  });

  it('midnight: 23:59:59 and 00:00:01 local are two days in a row', async () => {
    const u = await newUser('Europe/Madrid');
    await win(u, '2026-12-01T22:59:59Z'); // Dec 1 23:59:59 Madrid
    await win(u, '2026-12-01T23:00:01Z'); // Dec 2 00:00:01 Madrid
    expect(await streakDays(u)).toEqual(['2026-12-01', '2026-12-02']);
    expect((await state(u, '2026-12-02T10:00:00Z'))).toMatchObject({ days: 2, countedToday: true });
  });

  it('the day is the player zone: a win at 11:30 UTC is the next day in Auckland', async () => {
    const u = await newUser('Pacific/Auckland');
    const r = await win(u, '2026-12-01T11:30:00Z');
    expect(r?.streak?.day).toBe('2026-12-02');
  });

  it('DST: spring forward and fall back keep one day per local date', async () => {
    const spring = await newUser('Europe/Berlin');
    await win(spring, '2027-03-27T22:30:00Z'); // Mar 27 23:30 CET
    await win(spring, '2027-03-28T21:30:00Z'); // Mar 28 23:30 CEST (a 23-hour day)
    await win(spring, '2027-03-28T22:30:00Z'); // Mar 29 00:30 CEST
    expect(await streakDays(spring)).toEqual(['2027-03-27', '2027-03-28', '2027-03-29']);
    const fall = await newUser('America/New_York');
    await win(fall, '2026-11-01T03:30:00Z'); // Oct 31 23:30 EDT
    await win(fall, '2026-11-02T04:30:00Z'); // Nov 1 23:30 EST (a 25-hour day)
    await win(fall, '2026-11-02T05:30:00Z'); // Nov 2 00:30 EST
    expect(await streakDays(fall)).toEqual(['2026-10-31', '2026-11-01', '2026-11-02']);
    expect(await covers(fall)).toEqual([]);
  });

  it('a hop east cannot open two days in one sitting; one real missed day uses exactly one freeze', async () => {
    const u = await newUser('UTC');
    await win(u, '2026-12-01T12:00:00Z');
    await db.sql`UPDATE reward_profiles SET previous_zone = time_zone, time_zone = 'Asia/Tokyo', zone_set_at = '2026-12-02T00:00:00Z' WHERE user_id = ${u}`;
    await win(u, '2026-12-02T16:00:00Z'); // Tokyo Dec 3 01:00
    await win(u, '2026-12-03T16:00:00Z'); // Tokyo Dec 4 01:00
    await win(u, '2026-12-05T16:00:00Z'); // Tokyo Dec 6 (Dec 5 missed)
    expect((await covers(u)).length).toBe(1);
    expect(await freezes(u)).toBe(2);
    expect((await state(u, '2026-12-05T18:00:00Z')).days).toBe(4);
  });

  it('freezes: 3 on first use, one per missed day, "saved" shown on the way back', async () => {
    const u = await newUser();
    await win(u, '2026-12-01T12:00:00Z'); // Tue
    const thu = await state(u, '2026-12-03T09:00:00Z'); // Wed missed
    expect(thu).toMatchObject({ days: 1, countedToday: false, freezes: 2, saved: { days: ['2026-12-02'], freezesLeft: 2 }, lost: null });
    expect(thu.week.map((d) => d.state)).toEqual(['before', 'win', 'freeze', 'today', 'future', 'future', 'future']);
    await win(u, '2026-12-03T12:00:00Z');
    expect(await covers(u)).toEqual(['2026-12-02:freeze']);
    expect((await state(u, '2026-12-03T13:00:00Z')).days).toBe(2);
  });

  it('a gap longer than the freezes held loses the streak and gives back the freezes spent in it', async () => {
    const u = await newUser();
    await winDays(u, '2026-12-01', 4); // Dec 1–4
    expect((await state(u, '2026-12-06T09:00:00Z')).freezes).toBe(2); // Dec 5 frozen
    const lost = await state(u, '2026-12-10T09:00:00Z'); // Dec 5–9 missed: 5 > 3
    expect(lost).toMatchObject({ days: 0, freezes: 3, lost: { days: 4, lostDay: '2026-12-08', canRepair: true } });
    expect(await covers(u)).toEqual([]);
    // Buying a freeze after the loss can't bring it back.
    const rich = await newUser('UTC', 5_000);
    await winDays(rich, '2026-12-01', 3);
    await state(rich, '2026-12-08T09:00:00Z'); // Dec 4–7 missed: lost
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${rich}`;
    await streaks.buyStreakFreeze(rich, randomUUID(), new Date('2026-12-08T10:00:00Z'));
    expect((await state(rich, '2026-12-08T11:00:00Z')).days).toBe(0);
  });

  it('repair: inside the window, charged once (request replay), covers the gap, the streak continues', async () => {
    const u = await newUser('UTC', 2_500);
    await winDays(u, '2026-12-01', 5); // Dec 1–5
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    const now = new Date('2026-12-07T09:00:00Z'); // Dec 6 missed, no freeze: lost on Dec 6
    expect((await state(u, now.toISOString())).lost).toMatchObject({ days: 5, lostDay: '2026-12-06', canRepair: true });
    const before = await coinsOf(u);
    const requestId = randomUUID();
    const done = await streaks.repairStreak(u, requestId, '2026-12-06', now);
    expect(done).toMatchObject({ coins: before - 1_000, replay: false, state: { days: 5, lost: null } });
    const again = await streaks.repairStreak(u, requestId, '2026-12-06', now);
    expect(again).toMatchObject({ coins: before - 1_000, replay: true });
    expect(await coinsOf(u)).toBe(before - 1_000);
    expect(await covers(u)).toEqual(['2026-12-06:repair']);
    await win(u, '2026-12-07T12:00:00Z');
    expect((await state(u, '2026-12-07T13:00:00Z')).days).toBe(6);
    await expect(streaks.repairStreak(u, randomUUID(), '2026-12-06', now)).rejects.toMatchObject({ code: 'not_repairable' });
  });

  it('repair spends the freezes held first: waiting for a loss is never cheaper than the freezes', async () => {
    const u = await newUser('UTC', 5_000);
    await winDays(u, '2026-11-30', 5); // Mon–Fri
    const now = new Date('2026-12-09T09:00:00Z'); // Sat–Tue missed (4 > 3 held): lost on Tue Dec 8
    expect((await state(u, now.toISOString())).lost).toMatchObject({ lostDay: '2026-12-08', canRepair: true });
    const done = await streaks.repairStreak(u, randomUUID(), '2026-12-08', now);
    expect(done.state).toMatchObject({ days: 5, freezes: 0, lost: null });
    expect(await covers(u)).toEqual(['2026-12-05:freeze', '2026-12-06:freeze', '2026-12-07:freeze', '2026-12-08:repair']);
  });

  it('repair window closes two days after the loss, and short streaks or poor accounts cannot repair', async () => {
    const u = await newUser('UTC', 5_000);
    await winDays(u, '2026-12-01', 3);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    expect((await state(u, '2026-12-06T23:00:00Z')).lost).toMatchObject({ lostDay: '2026-12-04', canRepair: true });
    expect((await state(u, '2026-12-07T00:30:00Z')).lost?.canRepair).toBe(false);
    await expect(streaks.repairStreak(u, randomUUID(), '2026-12-04', new Date('2026-12-07T00:30:00Z'))).rejects.toMatchObject({ code: 'not_repairable' });
    const short = await newUser('UTC', 5_000);
    await winDays(short, '2026-12-01', 2);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${short}`;
    expect((await state(short, '2026-12-04T09:00:00Z')).lost?.canRepair).toBe(false);
    const poor = await newUser('UTC', 0);
    await winDays(poor, '2026-12-01', 3);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${poor}`;
    await db.sql`UPDATE users SET coins = 300 WHERE id = ${poor}`;
    const purse = await coinsOf(poor);
    expect(purse).toBeLessThan(1_000);
    await expect(streaks.repairStreak(poor, randomUUID(), '2026-12-04', new Date('2026-12-05T09:00:00Z'))).rejects.toMatchObject({ code: 'not_enough_coins' });
    expect(await coinsOf(poor)).toBe(purse);
  });

  it('buying freezes: coins debited, capped at 3, a retried request charged once, two at once never pass the cap', async () => {
    const u = await newUser('UTC', 3_000);
    await state(u, '2026-12-01T09:00:00Z'); // first use: 3 free
    await expect(streaks.buyStreakFreeze(u, randomUUID(), new Date('2026-12-01T10:00:00Z'))).rejects.toMatchObject({ code: 'freezes_full' });
    await db.sql`UPDATE streak_profiles SET freezes = 1 WHERE user_id = ${u}`;
    const requestId = randomUUID();
    const first = await streaks.buyStreakFreeze(u, requestId, new Date('2026-12-01T10:00:00Z'));
    expect(first).toMatchObject({ coins: 2_500, state: { freezes: 2 } });
    expect((await streaks.buyStreakFreeze(u, requestId, new Date('2026-12-01T10:00:00Z'))).replay).toBe(true);
    const racing = await Promise.allSettled([1, 2, 3].map(() => streaks.buyStreakFreeze(u, randomUUID(), new Date('2026-12-01T10:00:00Z'))));
    expect(racing.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(await freezes(u)).toBe(3);
    expect(await coinsOf(u)).toBe(2_000);
  });

  it('a late win on a frozen day gives the freeze back; a late win that fills a lost gap heals the streak', async () => {
    const u = await newUser();
    await win(u, '2026-12-01T12:00:00Z');
    const early = await state(u, '2026-12-03T00:10:00Z'); // inside the grace: Dec 2 still pending, nothing spent
    expect(early).toMatchObject({ days: 1, freezes: 3 });
    expect(early.week.find((d) => d.day === '2026-12-02')?.state).toBe('pending');
    await state(u, '2026-12-03T00:45:00Z'); // after it: Dec 2 frozen
    expect(await freezes(u)).toBe(2);
    await win(u, '2026-12-02T23:59:00Z'); // the match that ended before midnight, settled after
    expect(await covers(u)).toEqual([]);
    expect(await freezes(u)).toBe(3);

    const v = await newUser();
    await winDays(v, '2026-12-01', 3);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${v}`;
    expect((await state(v, '2026-12-05T00:45:00Z')).lost).toMatchObject({ lostDay: '2026-12-04' });
    await win(v, '2026-12-04T23:59:30Z');
    const healed = await state(v, '2026-12-05T09:00:00Z');
    expect(healed).toMatchObject({ days: 4, lost: null });
  });

  it('day 7: 500 coins and a freeze (even at the cap: the cap limits buying), and the reward sheet sees the tick', async () => {
    const u = await newUser();
    await winDays(u, '2026-12-01', 6);
    await db.sql`UPDATE streak_profiles SET freezes = 1 WHERE user_id = ${u}`;
    const seventh = online(u, '2026-12-07T12:00:00Z');
    const r = await rewards.recordFinish(seventh);
    expect(r?.streak).toMatchObject({ days: 7, extended: true, milestone: 7, freezeEarned: true, coins: 500 });
    // The 7-day mark (no coins, read for season XP) and the day's 500.
    expect(r?.receipts.filter((x) => x.kind === 'streak').map((x) => [x.coins, x.detail])).toEqual([[0, expect.objectContaining({ days: 7 })], [500, { days: 7, daily: true }]]);
    expect(await freezes(u)).toBe(2);
    const sheet = await rewardsState(u, { source: seventh.source, ref: seventh.ref }, new Date('2026-12-07T13:00:00Z'));
    expect(sheet?.finish?.streak).toMatchObject({ days: 7, extended: true, milestone: 7, freezeEarned: true, coins: 500 });
    const full = await newUser();
    await winDays(full, '2026-12-01', 7);
    expect(await freezes(full)).toBe(4);
    const [earned] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM streak_ledger WHERE user_id = ${full} AND kind = 'earn'`;
    expect(earned!.n).toBe(1);
    await expect(streaks.buyStreakFreeze(full, randomUUID(), new Date('2026-12-07T13:00:00Z'))).rejects.toMatchObject({ code: 'freezes_full' });
  });

  it('a repair costs by the length lost: 1,000 under 14 days, 2,500 from 14, 4,000 from 30', async () => {
    for (const [length, price] of [[13, 1_000], [14, 2_500], [30, 4_000]] as const) {
      const u = await newUser('UTC', 0);
      await winDays(u, '2026-08-01', length);
      await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
      await db.sql`UPDATE users SET coins = 10_000 WHERE id = ${u}`;
      const lostDay = new Date(Date.parse('2026-08-01T00:00:00Z') + length * 86_400_000).toISOString().slice(0, 10);
      const now = new Date(Date.parse(`${lostDay}T09:00:00Z`) + 86_400_000);
      expect((await state(u, now.toISOString())).lost).toMatchObject({ days: length, lostDay, canRepair: true, repairCoins: price });
      const done = await streaks.repairStreak(u, randomUUID(), lostDay, now);
      expect(done).toMatchObject({ coins: 10_000 - price, state: { days: length, lost: null } });
    }
  });

  it('nothing reveals the opponent: the streak state carries no opponent or source data', async () => {
    const u = await newUser();
    await win(u, '2026-12-01T12:00:00Z');
    const s = await rewardsState(u, undefined, new Date('2026-12-01T13:00:00Z'));
    expect(JSON.stringify(s?.streak)).not.toMatch(/bot|opponent|rank:|tenable/i);
  });

  it('flag off: no streak state, nothing written', async () => {
    rewards.setRewardsEnabledForTests(false);
    const u = await newUser();
    expect(await win(u, '2026-12-01T12:00:00Z')).toBeNull();
    expect(await streaks.streakState(u, new Date('2026-12-01T13:00:00Z'))).toBeNull();
    await expect(streaks.buyStreakFreeze(u, randomUUID())).rejects.toMatchObject({ code: 'feature_disabled' });
    const [row] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM streak_profiles WHERE user_id = ${u}`;
    expect(row!.n).toBe(0);
  });
});
