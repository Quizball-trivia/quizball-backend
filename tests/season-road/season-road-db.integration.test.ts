import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (REWARDS_TEST_DATABASE_URL, a local clone with every migration applied, the Road's
 * included): Season XP from reward finishes, the level-up and its receipts, owed grants, back-credit, the Road read
 * and equipping Road items. Test seasons sit in a random far-future window. Invented data only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  return { sql: pg(process.env.REWARDS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql) }));

const url = process.env.REWARDS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_rewards_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local rewards test database required');

const { config } = await import('../../src/core/config.js');
const rewards = await import('../../src/modules/rewards/rewards.service.js');
const streaks = await import('../../src/modules/rewards/streak.service.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const road = await import('../../src/modules/season-road/season-road.service.js');
const { setRoadSeasonForTests, xpForLevel, levelForXp } = await import('../../src/modules/season-road/road.definitions.js');
const { backcreditCandidates, backcreditUserInTx } = await import('../../src/modules/season-road/season-road.backcredit.js');
const { zoneItemsService } = await import('../../src/modules/zone-items/zone-items.service.js');
const { listEarnItems } = await import('../../src/modules/items/items.earn.js');
const { resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
const { ROAD_LAUNCH_SLUGS } = await import('../../src/modules/season-road/road.definitions.js');
const { profileItemsService } = await import('../../src/modules/profile-items/profile-items.service.js');
const { setIdentityLoadout } = await import('../../src/modules/profile-items/profile-items.loadout.js');

type Finish = Parameters<typeof rewards.recordFinish>[0];
type Season = { id: number; number: number; start: number };
const DAY = 86_400_000;
const items = config as unknown as { SEASON3_ITEMS_ENABLED: boolean; SEASON3_REWARDS_ENABLED: boolean };
const itemsWas = items.SEASON3_ITEMS_ENABLED;
const rewardsConfigWas = items.SEASON3_REWARDS_ENABLED;
const seasons: number[] = [];

/** A closed season of `days` days starting at a random far-future day (none of the other suites' windows). */
const newSeason = async (days = 60, after?: Season): Promise<Season> => {
  const start = after ? after.start + 60 * DAY : Date.UTC(2100, 0, 1) + Math.floor(Math.random() * 250_000) * DAY;
  const [row] = await db.sql<Array<{ id: number; number: number }>>`
    INSERT INTO seasons (number, status, starts_at, ends_at)
    VALUES ((SELECT COALESCE(MAX(number), 0) + 1 FROM seasons), 'closed', ${new Date(start)}, ${new Date(start + days * DAY)})
    RETURNING id, number`;
  seasons.push(row!.id);
  return { ...row!, start };
};
const at = (s: Season, day: number, hour = 12) => new Date(s.start + day * DAY + hour * 3_600_000);
const newUser = async () => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, is_guest, country, coins) VALUES (${id}, ${`sr-${id.slice(0, 8)}`}, false, null, 0)`;
  await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source, zone_set_at) VALUES (${id}, 'UTC', 'browser', '2026-01-01')`;
  return id;
};
const finishOf = (userId: string, when: Date, over: Partial<Finish> = {}): Finish => ({
  userId, source: 'pistas', ref: randomUUID(), game: 'pistas', kind: 'daily', finishedAt: when, good: true, ...over,
});
const play = (userId: string, when: Date, over: Partial<Finish> = {}) => rewards.recordFinish(finishOf(userId, when, over));
const progress = async (u: string, s: Season) =>
  (await db.sql<Array<{ xp: number; level: number }>>`SELECT xp, level FROM season_road_progress WHERE user_id = ${u} AND season_id = ${s.id}`)[0] ?? null;
const ledger = (u: string) => db.sql<Array<{ season_id: number; source: string; ref: string; kind: string; xp: number; backfilled: boolean; detail: Record<string, number> }>>`
  SELECT season_id, source, ref, kind, xp, backfilled, detail FROM season_xp_ledger WHERE user_id = ${u} ORDER BY occurred_at, kind`;
const receipts = (u: string) => db.sql<Array<{ season_id: number; level: number; reward_key: string; kind: string; granted: boolean; coins: number }>>`
  SELECT season_id, level, reward_key, kind, granted_at IS NOT NULL AS granted, coins FROM road_reward_receipts WHERE user_id = ${u} ORDER BY season_id, level, reward_key`;
const heldRoadItems = async (u: string) => (await db.sql<Array<{ slug: string; quantity: number }>>`
  SELECT sp.slug, ui.quantity FROM user_inventory ui JOIN store_products sp ON sp.id = ui.product_id
  WHERE ui.user_id = ${u} AND sp.metadata->'earn'->>'source' = 'road' ORDER BY sp.slug`);
const coinsOf = async (u: string) => Number((await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${u}`)[0]!.coins);
const roadCoins = async (u: string) => Number((await db.sql<Array<{ n: number }>>`
  SELECT COALESCE(SUM(coins_delta), 0)::int AS n FROM store_transaction_logs WHERE user_id = ${u} AND reason = 'season_road_reward'`)[0]!.n);
/** A 30-day milestone as the streak service writes it: the receipt keyed by the day, and that day's first win. */
const reach30 = async (u: string, wonAt: Date, localDay = wonAt.toISOString().slice(0, 10)) => {
  await db.sql`
    INSERT INTO streak_days (user_id, local_day, time_zone, first_at, ends_at, rule, finish_source, finish_ref)
    VALUES (${u}, ${localDay}, 'UTC', ${wonAt}, ${new Date(wonAt.getTime() + DAY)}, 'win', 'test', ${randomUUID()})
    ON CONFLICT (user_id, local_day) DO NOTHING`;
  await db.sql`
    INSERT INTO reward_receipts (key, user_id, kind, coins, items, utc_day, local_day, detail, finish_source, finish_ref)
    VALUES (${`wstreak30:${u}:${localDay}`}, ${u}, 'streak_30', 0, '[]'::jsonb, ${localDay}, ${localDay}, ${db.sql.json({ days: 30, every: 30 })}, 'test', ${randomUUID()})`;
};
/** Starts the member at `xp` in the season (level 1: the next finish writes every crossed level's receipts). */
const startAt = (u: string, s: Season, xp: number) =>
  db.sql`INSERT INTO season_road_progress (user_id, season_id, xp, level) VALUES (${u}, ${s.id}, ${xp}, 1)`;

describe.skipIf(!url)('Season Road on real Postgres', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await db.sql`
      INSERT INTO store_products (slug, type, price_cents, is_active, metadata)
      VALUES ('zm_helpline_fifty', 'helpline', 250, true, ${db.sql.json({ game: 'zone_match', helplineId: 'fifty' })})
      ON CONFLICT (slug) DO NOTHING`;
    await db.sql`INSERT INTO reward_activation (activated_at, heartbeat_at) VALUES ('2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO UPDATE SET activated_at = EXCLUDED.activated_at, heartbeat_at = now()`;
    setRoadSeasonForTests(3);
  });
  afterAll(async () => {
    rewards.setRewardsEnabledForTests(null);
    streaks.setStreakRuleForTests(null);
    road.setRoadEnabledForTests(null);
    road.failRoadGrantForTests(null);
    setRoadSeasonForTests(null);
    setBadgesModeForTests(null);
    items.SEASON3_ITEMS_ENABLED = itemsWas;
    items.SEASON3_REWARDS_ENABLED = rewardsConfigWas;
    if (seasons.length > 0) {
      await db.sql`DELETE FROM rating_changes WHERE season_id IN ${db.sql(seasons)}`;
      await db.sql`DELETE FROM seasons WHERE id IN ${db.sql(seasons)}`;
    }
    await db.sql.end({ timeout: 5 });
  });
  beforeEach(() => {
    rewards.setRewardsEnabledForTests(true);
    streaks.setStreakRuleForTests('win');
    road.setRoadEnabledForTests(true);
    road.failRoadGrantForTests(null);
    setBadgesModeForTests('on');
    items.SEASON3_ITEMS_ENABLED = true;
    items.SEASON3_REWARDS_ENABLED = true;
  });

  it('credits every recorded finish once: counted, replay-outcome and capped; a true replay earns nothing', async () => {
    const s = await newSeason();
    const u = await newUser();
    const first = finishOf(u, at(s, 1, 10));
    expect((await rewards.recordFinish(first))!.outcome).toBe('counted');
    expect((await play(u, at(s, 1, 11)))!.outcome).toBe('replay');
    await play(u, at(s, 1, 12), { source: 'ultimo', game: 'ultimo' });
    await play(u, at(s, 1, 13), { source: 'minuto', game: 'minuto' });
    expect((await play(u, at(s, 1, 14), { source: 'conexiones', game: 'conexiones' }))!.outcome).toBe('capped');
    await rewards.recordFinish(first);

    const rows = await ledger(u);
    // Debut 100 + Matchday 50 + 20 + good 10 + first game 20; then 20 + 10; then three new games at 50.
    expect(rows.map((r) => r.xp)).toEqual([200, 30, 50, 50, 50]);
    expect(rows.every((r) => r.season_id === s.id && r.kind === 'finish' && !r.backfilled)).toBe(true);
    expect(await progress(u, s)).toEqual({ xp: 380, level: 3 });
    expect((await receipts(u)).map((r) => [r.level, r.reward_key, r.granted])).toEqual([[2, 'road-ball', true], [3, 'coins', true]]);
    expect(await heldRoadItems(u)).toEqual([{ slug: 'zm_ball_road', quantity: 1 }]);
    expect(await roadCoins(u)).toBe(50);
  });

  it('diminishes the day count, halves a short game, and pays streak milestones once a season', async () => {
    const s = await newSeason();
    const u = await newUser();
    for (let i = 0; i < 12; i += 1) await play(u, new Date(at(s, 1, 0).getTime() + i * 60_000), { good: false });
    const day1 = (await ledger(u)).filter((r) => r.kind === 'finish').map((r) => r.detail.finish);
    expect(day1).toEqual([20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 10, 10]);
    await play(u, at(s, 2), { source: 'ggt', game: 'guess_the_goal', kind: 'game', good: false });
    const win = { source: 'rank:room', game: 'ranked:tenable', kind: 'ranked' as const, online: { win: true } };
    for (const day of [3, 4, 5]) await play(u, at(s, day), win);
    const all = await ledger(u);
    expect(all.find((r) => r.source === 'ggt')!.detail.finish).toBe(10);
    const milestones = all.filter((r) => r.kind === 'streak');
    expect(milestones.map((r) => r.xp)).toEqual([100]);
    expect(milestones[0]!.ref).toMatch(new RegExp(`^wstreak:${u}:\\d+:3$`));
    expect(all.find((r) => r.kind === 'streak')!.season_id).toBe(s.id);
  });

  it('crosses several levels in one finish and grants every reward of each, in the same transaction', async () => {
    const s = await newSeason();
    const u = await newUser();
    await startAt(u, s, xpForLevel(10) - 200 + 50);
    await play(u, at(s, 1));
    expect(await progress(u, s)).toEqual({ xp: xpForLevel(10) + 50, level: 10 });
    const r = await receipts(u);
    expect(r.map((x) => `${x.level}:${x.reward_key}`)).toEqual([
      '2:road-ball', '3:coins', '4:road-tifo', '5:coins', '6:road-badge', '6:season-regular', '7:coins', '8:road-card-move', '9:coins', '10:road-celebration',
    ]);
    expect(r.every((x) => x.granted)).toBe(true);
    expect((await heldRoadItems(u)).map((i) => i.slug)).toEqual(['card_anim_road', 'zm_ball_road', 'zm_cel_road', 'zm_tifo_road']);
    expect(await roadCoins(u)).toBe(200);
    const grants = await db.sql<Array<{ badge_key: string; grade: number; scope_key: string }>>`
      SELECT badge_key, grade, scope_key FROM badge_grants WHERE user_id = ${u} AND badge_key IN ('road_title', 'season_road') ORDER BY badge_key`;
    expect(grants).toEqual([{ badge_key: 'road_title', grade: 1, scope_key: `S${s.number}` }, { badge_key: 'season_road', grade: 1, scope_key: `S${s.number}` }]);
    const earned = await db.sql<Array<{ source_ref: string }>>`
      SELECT DISTINCT r.source_ref FROM item_grant_receipts r JOIN store_products p ON p.id = r.product_id WHERE r.user_id = ${u} AND p.metadata->'earn'->>'source' = 'road'`;
    expect(earned.map((e) => e.source_ref)).toEqual(['road:s3']);
  });

  it('two finishes at once: XP is their sum, exact wallet and inventory deltas, no reward twice', async () => {
    const s = await newSeason();
    const u = await newUser();
    // 200 (Debut, Matchday, first game, good) + 50 (2nd game) in either order: from L5 - 100 to exactly L6.
    await startAt(u, s, xpForLevel(5) - 100);
    const results = await Promise.all([play(u, at(s, 1, 10)), play(u, at(s, 1, 10), { source: 'ultimo', game: 'ultimo' })]);
    expect((await ledger(u)).map((r) => r.xp).sort((a, b) => a - b)).toEqual([50, 200]);
    expect(await progress(u, s)).toEqual({ xp: xpForLevel(6), level: 6 });
    expect((await receipts(u)).map((x) => `${x.level}:${x.reward_key}:${x.granted}`)).toEqual([
      '2:road-ball:true', '3:coins:true', '4:road-tifo:true', '5:coins:true', '6:road-badge:true', '6:season-regular:true',
    ]);
    expect(await roadCoins(u)).toBe(100);
    const finishCoins = results.reduce((n, r) => n + r!.coins, 0);
    expect(await coinsOf(u)).toBe(finishCoins + 100);
    expect(await heldRoadItems(u)).toEqual([{ slug: 'zm_ball_road', quantity: 1 }, { slug: 'zm_tifo_road', quantity: 1 }]);
  });

  it('a finish racing a Road read: the read is one snapshot (level, receipts and held items agree)', async () => {
    const s = await newSeason();
    const u = await newUser();
    for (let i = 0; i < 6; i += 1) {
      const [, view] = await Promise.all([
        play(u, at(s, 1 + i, 10), { source: i % 2 ? 'ultimo' : 'pistas', game: i % 2 ? 'ultimo' : 'pistas' }),
        road.roadFor(u, { now: at(s, 1 + i, 11) }),
      ]);
      if (!view.enabled) throw new Error('Road off');
      expect(view.level).toBe(levelForXp(view.xp));
      for (const r of view.levels.flatMap((l) => l.rewards.map((x) => ({ ...x, level: l.level })))) {
        expect(r.state, `${r.level}:${r.key}`).toBe(r.level <= view.level ? 'earned' : 'locked');
        if (r.kind === 'skin') expect(Boolean(r.equip), `${r.level}:${r.key}`).toBe(r.level <= view.level);
        if (r.level <= view.level) expect(r.owed, `${r.level}:${r.key}`).toBe(false);
      }
    }
  });

  it('season from the finish time: a late result lands in its own season; each season has its own Road', async () => {
    const a = await newSeason(60);
    const b = await newSeason(60, a);
    const u = await newUser();
    await play(u, at(b, 1));
    await play(u, at(a, 59));
    const rows = await ledger(u);
    expect(rows.map((r) => r.season_id).sort()).toEqual([a.id, b.id].sort());
    // Debut went to the first finish recorded (in b); the late one in a: Matchday 50 + 20 + 10 + 20.
    expect(await progress(u, b)).toEqual({ xp: 200, level: 2 });
    expect(await progress(u, a)).toEqual({ xp: 100, level: 1 });
    await play(u, at(a, 59, 13), { source: 'ultimo', game: 'ultimo' });
    expect(await progress(u, a)).toEqual({ xp: 150, level: 2 });
    const r = await receipts(u);
    expect(r.map((x) => [x.season_id, x.reward_key])).toEqual([[a.id, 'road-ball'], [b.id, 'road-ball']]);
    expect(await heldRoadItems(u)).toEqual([{ slug: 'zm_ball_road', quantity: 1 }]);
    const outside = await newUser();
    await play(outside, new Date(Date.UTC(2099, 0, 1)));
    expect(await ledger(outside)).toEqual([]);
  });

  it('switches off: rewards stay owed, then the next finish or the Road read hands them over once', async () => {
    const s = await newSeason();
    const u = await newUser();
    items.SEASON3_ITEMS_ENABLED = false;
    setBadgesModeForTests('off');
    await startAt(u, s, xpForLevel(6) - 200);
    await play(u, at(s, 1));
    let r = await receipts(u);
    expect(r.filter((x) => !x.granted).map((x) => x.reward_key).sort()).toEqual(['road-badge', 'road-ball', 'road-tifo', 'season-regular']);
    expect(r.filter((x) => x.kind === 'coins').every((x) => x.granted)).toBe(true);
    expect(await heldRoadItems(u)).toEqual([]);

    items.SEASON3_ITEMS_ENABLED = true;
    const view = await road.roadFor(u, { now: at(s, 2) });
    expect(view.enabled).toBe(true);
    if (!view.enabled) return;
    expect(view.levels.flatMap((l) => l.rewards).filter((x) => x.owed).map((x) => x.key).sort()).toEqual(['road-badge', 'season-regular']);
    expect((await heldRoadItems(u)).map((i) => i.slug)).toEqual(['zm_ball_road', 'zm_tifo_road']);

    setBadgesModeForTests('shadow');
    await play(u, at(s, 2));
    r = await receipts(u);
    expect(r.every((x) => x.granted)).toBe(true);
    expect(await roadCoins(u)).toBe(100);
    await road.catchUpRoad(u);
    expect(await roadCoins(u)).toBe(100);
  });

  it('a crash between a receipt and its grant: the finish commits, the reward stays owed, a retry grants it once', async () => {
    const s = await newSeason();
    const u = await newUser();
    road.failRoadGrantForTests('road-tifo');
    await startAt(u, s, xpForLevel(4) - 200);
    await play(u, at(s, 1));
    expect((await receipts(u)).map((x) => [x.reward_key, x.granted])).toEqual([['road-ball', true], ['coins', true], ['road-tifo', false]]);
    road.failRoadGrantForTests(null);
    expect(await road.catchUpRoad(u)).toBe(1);
    expect(await road.catchUpRoad(u)).toBe(0);
    expect(await heldRoadItems(u)).toEqual([{ slug: 'zm_ball_road', quantity: 1 }, { slug: 'zm_tifo_road', quantity: 1 }]);
    expect(await roadCoins(u)).toBe(50);
  });

  it('a Road helpline: 100 coins without a Quiz Match finish this season, the helpline with one', async () => {
    const s = await newSeason();
    const without = await newUser();
    await startAt(without, s, xpForLevel(12) - 200);
    await play(without, at(s, 1));
    const swapped = (await receipts(without)).find((x) => x.reward_key === 'helpline-fifty')!;
    expect(swapped).toMatchObject({ granted: true, coins: 100 });

    const withQm = await newUser();
    await startAt(withQm, s, xpForLevel(12) - 100);
    await play(withQm, at(s, 1), { source: 'rank:zone', game: 'ranked:zone_match', kind: 'ranked', online: { win: true } });
    expect((await receipts(withQm)).find((x) => x.reward_key === 'helpline-fifty')).toMatchObject({ granted: true, coins: 0 });
    const [helpline] = await db.sql<Array<{ quantity: number }>>`
      SELECT ui.quantity FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${withQm} AND p.slug = 'zm_helpline_fifty'`;
    expect(helpline!.quantity).toBeGreaterThanOrEqual(1);
  });

  it('a Road helpline: a Quiz Match admitted in the season that ends after it closed counts for the swap rule there', async () => {
    const a = await newSeason();
    const b = await newSeason(60, a);
    const u = await newUser();
    await startAt(u, a, xpForLevel(12) - 100);
    const late = at(b, 0, 1);
    const match = randomUUID();
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, placement_game_no, repeat_factor, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('zone', ${match}, ${u}, ${u}, 'user', 'zone_match', ${a.id}, 'win', false, 1000, 1010, 0, 30, 30, 1, 1, 'bot', 1000, 0, 'paid', 1, ${late})`;
    await play(u, late, { source: 'rank:zone', ref: match, game: 'ranked:zone_match', kind: 'ranked', online: { win: true } });
    expect((await receipts(u)).find((x) => x.season_id === a.id && x.reward_key === 'helpline-fifty')).toMatchObject({ granted: true, coins: 0 });
  });

  it('a Road helpline stays owed while Season 3 items are off, then is handed over once', async () => {
    const s = await newSeason();
    const u = await newUser();
    items.SEASON3_ITEMS_ENABLED = false;
    await startAt(u, s, xpForLevel(12) - 100);
    await play(u, at(s, 1), { source: 'rank:zone', game: 'ranked:zone_match', kind: 'ranked', online: { win: true } });
    const helplineQty = async () => Number((await db.sql<Array<{ q: number }>>`
      SELECT COALESCE(SUM(ui.quantity), 0)::int AS q FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
      WHERE ui.user_id = ${u} AND p.slug = 'zm_helpline_fifty'`)[0]!.q);
    const before = await helplineQty();
    expect((await receipts(u)).find((x) => x.reward_key === 'helpline-fifty')).toMatchObject({ granted: false, coins: 0 });
    items.SEASON3_ITEMS_ENABLED = true;
    await road.catchUpRoad(u);
    await road.catchUpRoad(u);
    expect((await receipts(u)).find((x) => x.reward_key === 'helpline-fifty')).toMatchObject({ granted: true, coins: 0 });
    expect(await helplineQty()).toBe(before + 1);
  });

  it('streak milestones from the streak service: a late day completing a run, and two 30-day runs in one season', async () => {
    const s = await newSeason();
    const u = await newUser();
    const win = { source: 'rank:room', game: 'ranked:tenable', kind: 'ranked' as const, online: { win: true } };
    await play(u, at(s, 1), win);
    await play(u, at(s, 3), win);
    expect((await ledger(u)).filter((r) => r.kind === 'streak')).toEqual([]);
    await play(u, at(s, 2), win); // settles late and joins day 1 and day 3: the run reaches 3 now
    expect((await ledger(u)).filter((r) => r.kind === 'streak').map((r) => r.xp)).toEqual([100]);
    // Every 30 is keyed by the day it was reached: two runs in a season pay twice (receipts as the streak service writes them).
    for (const day of [5, 40]) await reach30(u, at(s, day));
    await road.catchUpRoad(u);
    await play(u, at(s, 4));
    const thirty = (await ledger(u)).filter((r) => r.kind === 'streak' && r.ref.startsWith('wstreak30:'));
    expect(thirty.map((r) => r.xp)).toEqual([1000, 1000]);
  });

  it('ranked: repeat pair at half match XP, placement +200 once, each peak tier once (no pay for a re-climb)', async () => {
    const s = await newSeason();
    const u = await newUser();
    const ranked = async (when: Date, facts: { placement: number | null; rp: number; repeat?: number }) => {
      const match = randomUUID();
      await db.sql`
        INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
          old_mmr, new_mmr, old_rp, new_rp, delta_rp, placement_game_no, repeat_factor, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
        VALUES ('room', ${match}, ${u}, ${u}, 'user', 'tenable', ${s.id}, 'win', false, 1000, 1010, 0, ${facts.rp}, ${facts.rp}, ${facts.placement},
          ${facts.repeat ?? 1}, 'user', 1000, 0, 'paid', 1, ${when})`;
      await play(u, when, { source: 'rank:room', ref: match, game: 'ranked:tenable', kind: 'ranked', online: { win: true } });
      return match;
    };
    await ranked(at(s, 1, 10), { placement: 1, rp: 1050 });
    await ranked(at(s, 1, 11), { placement: 2, rp: 1050 });
    expect((await ledger(u)).filter((r) => r.kind !== 'finish')).toEqual([]);
    await ranked(at(s, 1, 12), { placement: 3, rp: 1010 }); // placed in tier 4 (Bench, 1000+)
    await ranked(at(s, 1, 13), { placement: null, rp: 1120 }); // tier 5
    await ranked(at(s, 1, 14), { placement: null, rp: 910 }); // drop to tier 3
    await ranked(at(s, 1, 15), { placement: null, rp: 1130 }); // re-climb: nothing new
    const repeatMatch = await ranked(at(s, 1, 16), { placement: null, rp: 1140, repeat: 0.5 });
    const rows = await ledger(u);
    expect(rows.filter((r) => r.kind === 'placement').map((r) => [r.ref, r.xp])).toEqual([[`tenable:S${s.id}`, 200]]);
    expect(rows.filter((r) => r.kind === 'peak').map((r) => [r.ref, r.xp]).sort()).toEqual([
      [`tenable:S${s.id}:t2`, 150], [`tenable:S${s.id}:t3`, 200], [`tenable:S${s.id}:t4`, 250], [`tenable:S${s.id}:t5`, 300],
    ]);
    const repeat = rows.find((r) => r.ref === repeatMatch)!;
    expect(repeat.detail).toMatchObject({ n: 7, finish: 10, good: 5 });
  });

  it('ranked: a match admitted in a season that ends after the season closed counts in the season it was admitted to', async () => {
    const a = await newSeason();
    const b = await newSeason(60, a);
    const u = await newUser();
    const late = at(b, 0, 2); // ended 2 h after a closed
    const match = randomUUID();
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, placement_game_no, repeat_factor, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${match}, ${u}, ${u}, 'user', 'tenable', ${a.id}, 'win', false, 1000, 1010, 900, 950, 50, null, 1, 'user', 1000, 0, 'paid', 1, ${late})`;
    await play(u, late, { source: 'rank:room', ref: match, game: 'ranked:tenable', kind: 'ranked', online: { win: true } });
    await play(u, at(b, 0, 3)); // an unrated finish at the same time: the season running then, as before
    const rows = await ledger(u);
    expect(rows.filter((r) => r.ref === match || r.source === 'peak').map((r) => [r.kind, r.season_id])).toEqual([
      ['finish', a.id], ['peak', a.id], ['peak', a.id],
    ]);
    expect(rows.find((r) => r.source === 'pistas')!.season_id).toBe(b.id);
    expect((await progress(u, a))!.xp).toBeGreaterThan(0);

    // With no season after it (the close ran before the next one opened), the late ranked finish is not skipped.
    const lone = await newSeason(60, b);
    const v = await newUser();
    const lateLone = new Date(lone.start + 61 * DAY);
    const m2 = randomUUID();
    await db.sql`
      INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, forfeit,
        old_mmr, new_mmr, old_rp, new_rp, delta_rp, placement_game_no, repeat_factor, opponent_kind, opponent_mmr, coins, coin_rule, formula_version, event_at)
      VALUES ('room', ${m2}, ${v}, ${v}, 'user', 'tenable', ${lone.id}, 'loss', false, 1000, 990, 100, 90, -10, null, 1, 'user', 1000, 0, 'paid', 1, ${lateLone})`;
    await play(v, lateLone, { source: 'rank:room', ref: m2, game: 'ranked:tenable', kind: 'ranked', online: { win: false } });
    expect((await ledger(v)).map((r) => [r.kind, r.season_id])).toEqual([['finish', lone.id]]);
  });

  it('a live finish first credits the earlier finishes of its Matchday the Road missed, in order: the same XP as if it had been on', async () => {
    const s = await newSeason();
    const sequence = async (u: string) => {
      await play(u, at(s, 1, 7), { source: 'ggt', game: 'guess_the_goal', kind: 'game', good: false });
      for (let i = 0; i < 10; i += 1) await play(u, new Date(at(s, 1, 8).getTime() + i * 60_000), { good: true });
    };
    const control = await newUser();
    await sequence(control);
    await play(control, at(s, 1, 20), { good: true });

    const u = await newUser();
    road.setRoadEnabledForTests(false);
    await sequence(u);
    road.setRoadEnabledForTests(true);
    await play(u, at(s, 1, 20), { good: true });
    const rows = await ledger(u);
    expect(rows.map((r) => r.xp)).toEqual((await ledger(control)).map((x) => x.xp));
    expect(rows.map((r) => r.detail.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(rows.map((r) => r.backfilled)).toEqual([...Array(11).fill(true), false]);
    expect(await progress(u, s)).toEqual(await progress(control, s));
    expect(await db.sql.begin((tx) => backcreditUserInTx(tx, u))).toEqual({ finishes: 0, xp: 0, skipped: 0 });
  });

  it('credited XP is final: back-credit adds missed finishes after the credited ones and never lowers a row', async () => {
    const s = await newSeason();
    const u = await newUser();
    await play(u, at(s, 1, 12));
    const live = (await ledger(u))[0]!;
    expect(live.detail.n).toBe(1);
    road.setRoadEnabledForTests(false);
    await play(u, at(s, 1, 13), { source: 'ultimo', game: 'ultimo' });
    road.setRoadEnabledForTests(true);
    // A finish whose transaction started before the credited one's (recorded second under the lock).
    await db.sql`UPDATE reward_finishes SET created_at = created_at - interval '1 hour' WHERE user_id = ${u} AND source = 'ultimo'`;
    const before = (await progress(u, s))!.xp;
    expect(await db.sql.begin((tx) => backcreditUserInTx(tx, u))).toEqual({ finishes: 1, xp: 50, skipped: 0 });
    const rows = await ledger(u);
    expect(rows.find((r) => r.ref === live.ref)).toEqual(live);
    expect(rows.find((r) => r.source === 'ultimo')!.detail.n).toBe(2);
    expect((await progress(u, s))!.xp).toBe(before + 50);
  });

  it('back-credit: finishes recorded while the Road was off earn the same XP once', async () => {
    const s = await newSeason();
    const u = await newUser();
    road.setRoadEnabledForTests(false);
    await play(u, at(s, 1, 10));
    await play(u, at(s, 1, 11), { source: 'ultimo', game: 'ultimo' });
    await play(u, at(s, 2, 10));
    expect(await ledger(u)).toEqual([]);
    road.setRoadEnabledForTests(true);
    const once = await db.sql.begin((tx) => backcreditUserInTx(tx, u));
    expect(once).toEqual({ finishes: 3, xp: 200 + 50 + 100, skipped: 0 });
    expect((await ledger(u)).every((r) => r.backfilled)).toBe(true);
    expect(await progress(u, s)).toEqual({ xp: 350, level: 3 });
    expect(await db.sql.begin((tx) => backcreditUserInTx(tx, u))).toEqual({ finishes: 0, xp: 0, skipped: 0 });
    expect(await progress(u, s)).toEqual({ xp: 350, level: 3 });
    expect(await roadCoins(u)).toBe(50);
  });

  it('back-credit refuses while the Road or Rewards is off: no XP, receipts or coins', async () => {
    const s = await newSeason();
    const u = await newUser();
    road.setRoadEnabledForTests(false);
    await play(u, at(s, 1, 10));
    await reach30(u, at(s, 1, 10));
    await startAt(u, s, xpForLevel(3) - 100);
    const coins = await coinsOf(u);
    await expect(db.sql.begin((tx) => backcreditUserInTx(tx, u))).rejects.toThrow(/Season Road is off/);
    road.setRoadEnabledForTests(true);
    rewards.setRewardsEnabledForTests(false);
    await expect(db.sql.begin((tx) => backcreditUserInTx(tx, u))).rejects.toThrow(/Season Road is off/);
    expect(await ledger(u)).toEqual([]);
    expect(await receipts(u)).toEqual([]);
    expect(await coinsOf(u)).toBe(coins);
    expect(await progress(u, s)).toEqual({ xp: xpForLevel(3) - 100, level: 1 });
    rewards.setRewardsEnabledForTests(true);
    expect(await db.sql.begin((tx) => backcreditUserInTx(tx, u))).toMatchObject({ finishes: 1, xp: 200 + 1000 });
  });

  it('a streak repair pays its milestone XP in the repair itself, with no later finish', async () => {
    const s = await newSeason();
    const u = await newUser();
    await db.sql`UPDATE users SET coins = 5000 WHERE id = ${u}`;
    const win = { source: 'rank:room', game: 'ranked:tenable', kind: 'ranked' as const, online: { win: true } };
    for (let day = 1; day <= 6; day += 1) await play(u, at(s, day), win);
    await db.sql`UPDATE streak_profiles SET freezes = 0 WHERE user_id = ${u}`;
    await play(u, at(s, 8, 10), win); // day 7 missed: lost; day 8 starts a new run
    const streakXp = async () => (await ledger(u)).filter((r) => r.kind === 'streak').map((r) => r.xp);
    expect(await streakXp()).toEqual([100]);
    await streaks.repairStreak(u, randomUUID(), at(s, 7).toISOString().slice(0, 10), at(s, 8, 12));
    expect(await streakXp()).toEqual([100, 250]);
    expect((await ledger(u)).find((r) => r.ref.endsWith(':7'))!.season_id).toBe(s.id);
  });

  it('a streak milestone without XP (written while the Road was off) is paid by the Road read and picked by back-credit', async () => {
    const s = await newSeason();
    const u = await newUser();
    await play(u, at(s, 1));
    await reach30(u, at(s, 20));
    const view = await road.roadFor(u, { now: at(s, 21) });
    expect(view.enabled && view.xp).toBe(200 + 1000);
    const other = await newUser();
    await play(other, at(s, 1));
    await reach30(other, at(s, 30));
    expect((await backcreditCandidates('00000000-0000-0000-0000-000000000000', 100_000)).includes(other)).toBe(true);
    expect(await db.sql.begin((tx) => backcreditUserInTx(tx, other))).toEqual({ finishes: 0, xp: 1000, skipped: 0 });
    expect((await backcreditCandidates('00000000-0000-0000-0000-000000000000', 100_000)).includes(other)).toBe(false);
  });

  it('a 30-day milestone goes to the season of the win that reached it, not the day label', async () => {
    const a = await newSeason(60);
    const b = await newSeason(60, a);
    const u = await newUser();
    // Won an hour before the rollover, on a day labelled with b's first date (a zone ahead of UTC).
    await reach30(u, new Date(b.start - 3_600_000), new Date(b.start).toISOString().slice(0, 10));
    await road.catchUpRoad(u);
    const [row] = (await ledger(u)).filter((r) => r.kind === 'streak');
    expect(row).toMatchObject({ season_id: a.id, xp: 1000 });
  });

  it('the Road read catches up the member\'s Season Passes of every season, also when the current season has no Road', async () => {
    const s = await newSeason();
    const u = await newUser();
    const calls: unknown[][] = [];
    setRoadSeasonForTests(99);
    try {
      const view = await road.roadFor(u, { now: at(s, 1), passCatchUp: async (...args) => { calls.push(args); } });
      expect(view).toMatchObject({ enabled: true, roadSeason: null });
    } finally {
      setRoadSeasonForTests(3);
    }
    expect(calls).toEqual([[u]]);
  });

  it('Earn listing: the Road launch items are listed only while the Road is live, except one already held', async () => {
    const u = await newUser();
    const listed = async () => {
      resetEarnCachesForTests();
      return new Set((await listEarnItems(u)).items.map((i) => i.slug));
    };
    const launch = [...ROAD_LAUNCH_SLUGS];
    const on = await listed();
    expect(launch.filter((slug) => !on.has(slug))).toEqual([]);
    road.setRoadEnabledForTests(false);
    let off = await listed();
    expect(launch.filter((slug) => off.has(slug))).toEqual([]);
    expect([...on].filter((slug) => !ROAD_LAUNCH_SLUGS.has(slug)).every((slug) => off.has(slug))).toBe(true);
    const [ball] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'zm_ball_road'`;
    await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${u}, ${ball!.id}, 1)`;
    off = await listed();
    expect(launch.filter((slug) => off.has(slug))).toEqual(['zm_ball_road']);
  });

  it('flag off: no Road writes and recordFinish returns exactly what it returns with the Road on', async () => {
    const s = await newSeason();
    road.setRoadEnabledForTests(false);
    const off = await newUser();
    const offResult = await play(off, at(s, 1), { ref: 'same-ref-off' });
    road.setRoadEnabledForTests(true);
    const on = await newUser();
    const onResult = await play(on, at(s, 1), { ref: 'same-ref-on' });
    const strip = (r: unknown) => JSON.parse(JSON.stringify(r).replaceAll(off, 'U').replaceAll(on, 'U').replace(/same-ref-(on|off)/g, 'R'));
    expect(strip(offResult)).toEqual(strip(onResult));
    for (const table of ['season_xp_ledger', 'season_road_progress', 'road_reward_receipts']) {
      const [row] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM ${db.sql(table)} WHERE user_id = ${off}`;
      expect(row!.n, table).toBe(0);
    }
    const coins = await db.sql<Array<{ id: string; coins: number }>>`SELECT id, coins FROM users WHERE id IN (${off}, ${on})`;
    expect(coins[0]!.coins).toBe(coins[1]!.coins);
    expect(await road.roadFor(off, { now: at(s, 2) }).then((v) => v.enabled)).toBe(true);
    road.setRoadEnabledForTests(false);
    expect(await road.roadFor(off, { now: at(s, 2) })).toEqual({ enabled: false });
  });

  it('the Road read at level 50, and every Road item equips through its write', async () => {
    const s = await newSeason();
    const u = await newUser();
    await startAt(u, s, xpForLevel(50) - 100);
    await play(u, at(s, 1));
    const view = await road.roadFor(u, { now: at(s, 2) });
    if (!view.enabled) throw new Error('Road off');
    expect(view).toMatchObject({ seasonId: s.id, roadSeason: 3, level: 50, maxLevel: 50, nextLevelXp: null, complete: true, passOwned: false });
    expect(view.levels).toHaveLength(49);
    const all = view.levels.flatMap((l) => l.rewards);
    expect(all.every((x) => x.state === 'earned' && !x.owed)).toBe(true);
    const skins = all.filter((x) => x.kind === 'skin');
    expect(skins).toHaveLength(13);
    for (const skin of skins) {
      const equip = skin.equip!;
      if (equip.path === '/api/v1/zone-match/loadout') await zoneItemsService.setLoadout(u, equip.body as never);
      else if (equip.path === '/api/v1/profile-items/card-animations') await profileItemsService.setCardAnimation(u, equip.body as never);
      else await setIdentityLoadout(u, equip.body as never);
    }
    const titles = all.filter((x) => x.kind === 'title');
    expect(titles.map((t) => t.titleId)).toEqual(['season_regular', 'halfway_hero', 'road_finisher']);
    for (const title of titles) {
      expect(title.ref).toMatch(/^grant:/);
      await setIdentityLoadout(u, title.equip!.body as never);
    }
    const [loadout] = await db.sql<Array<{ title_id: string; frame_item: string; stadium: string | null }>>`
      SELECT title_id, frame_item, to_jsonb(l)->>'stadium_item' AS stadium FROM user_profile_loadouts l WHERE user_id = ${u}`;
    expect(loadout).toMatchObject({ title_id: 'road_finisher', frame_item: 'frame_road_finisher' });
    expect(all.find((x) => x.kind === 'badge' && x.grade === 3)!.ref).toMatch(/^grant:/);
  });
});
