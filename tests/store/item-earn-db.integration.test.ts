import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL: a badges test clone with 20261202100000_item_earn_tables + 20261202100010_item_rarity_catalogue
 * applied, e.g.
 *   ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test_items
 * Earn-only items: never sold or listed with a price, the path + progress, grants once per honour, the owned share.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  const sql = pg(process.env.ITEMS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 8, onnotice: () => undefined });
  return { sql };
});
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
  withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql),
}));

const url = process.env.ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_badges_test[a-z0-9_]*$/.test(url)) throw new Error('Isolated local badges test database required');

const { config } = await import('../../src/core/config.js');
const { setBadgesModeForTests } = await import('../../src/modules/badges/badges.definitions.js');
const { refreshDerived } = await import('../../src/modules/badges/badges.derived.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { listEarnItems } = await import('../../src/modules/items/items.earn.js');
const { grantItemsForRankedWinsInTx, resetEarnCachesForTests, scopeInSeason } = await import('../../src/modules/items/items.grants.js');
const { bucketShare, refreshOwnershipStats, resetOwnedSharesForTests } = await import('../../src/modules/items/items.ownership.js');
const { setRoadEnabledForTests } = await import('../../src/modules/season-road/season-road.flags.js');

/** The Road's items are in the Earn row only while the Road is live (Road, Rewards and Items on). */
const roadLive = (on: boolean) => {
  setRoadEnabledForTests(on ? true : null);
  config.SEASON3_REWARDS_ENABLED = on;
};

const newUser = async (opts: { coins?: number; guest?: boolean } = {}) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, is_guest, coins, avatar_customization)
    VALUES (${id}, ${`ie-${id.slice(0, 8)}`}, ${opts.guest ?? false}, ${opts.coins ?? 0}, ${db.sql.json({ skin: 'skin_male_white' })})`;
  return id;
};
const coins = async (id: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins;
const owns = async (id: string, slug: string) =>
  (await db.sql`SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${id} AND p.slug = ${slug}`).length > 0;
const receipts = async (id: string) =>
  db.sql<Array<{ slug: string; source_ref: string }>>`
    SELECT p.slug, r.source_ref FROM item_grant_receipts r JOIN store_products p ON p.id = r.product_id WHERE r.user_id = ${id} ORDER BY p.slug`;
const finish = (userId: string, game: string, day: string) => db.sql`
  INSERT INTO reward_finishes (source, ref, user_id, game_key, kind, finished_at, outcome, local_day, utc_day)
  VALUES ('t', ${randomUUID()}, ${userId}, ${game}, 'game', ${`${day}T12:00:00Z`}, 'counted', ${day}, ${day})`;
const matchday = (userId: string, day: string, n: number) => db.sql`
  INSERT INTO reward_matchdays (user_id, local_day, time_zone, number, first_finish_at, ends_at, finish_source, finish_ref)
  VALUES (${userId}, ${day}, 'UTC', ${n}, ${`${day}T12:00:00Z`}, ${`${day}T23:59:59Z`}, 't', ${randomUUID()})`;
const buy = (userId: string, slug: string) => storeService.purchaseWithCoins(userId, slug, { requestId: randomUUID() });
const earnItem = async (userId: string | null, slug: string) => (await listEarnItems(userId)).items.find((i) => i.slug === slug);

describe.skipIf(!url)('earn-only items on real Postgres', () => {
  beforeAll(async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    setBadgesModeForTests('on');
    // The Season Set ball is sold through the Set only: active like the Set; a plain sold ball for the bundle check.
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'zm_ball_season3'`;
    await db.sql`
      INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
      VALUES ('zm_ball_ie_sold', 'cosmetic', '{"en":"Sold"}', '{"en":"x"}', 1500, 'coins', '{"game":"zone_match","slot":"ball","itemId":"ie_sold","rarity":"common","acquire":"buy"}', true, 1),
             ('zm_bundle_ie_mixed', 'cosmetic_bundle', '{"en":"Mixed"}', '{"en":"x"}', 3000, 'coins',
              '{"game":"zone_match","bundleId":"ieMixed","slot":"ball","items":["zm_ball_ie_sold","zm_ball_explorer"],"discountPercent":25}', true, 2)
      ON CONFLICT (slug) DO NOTHING`;
  });
  beforeEach(() => {
    config.SEASON3_ITEMS_ENABLED = true;
    roadLive(false);
    resetEarnCachesForTests();
    resetOwnedSharesForTests();
  });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    roadLive(false);
    setBadgesModeForTests(null);
    await db.sql.end();
  });

  it('the catalogue never lists an item that coins cannot buy; kit rows carry their tier', async () => {
    const slugs = (await storeService.listProducts()).items.map((p) => p.slug);
    expect(slugs).toContain('zm_ball_ie_sold');
    for (const hidden of ['zm_ball_explorer', 'zm_ball_perfect', 'zm_ball_season3', 'zm_ball_season3_road', 'card_anim_trophy_polish', 'avatar_socks_matchday']) {
      expect(slugs).not.toContain(hidden);
    }
  });

  it('buying an earn-only item is refused server-side: cosmetic, the Season Set ball, an avatar item and a bundle holding one', async () => {
    const me = await newUser({ coins: 50_000 });
    await expect(buy(me, 'zm_ball_explorer')).rejects.toMatchObject({ statusCode: 404 }); // inactive: never on sale
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'zm_ball_explorer'`;
    try {
      await expect(buy(me, 'zm_ball_explorer')).rejects.toMatchObject({ statusCode: 409, code: 'earn_only' });
      await expect(buy(me, 'zm_bundle_ie_mixed')).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
    } finally {
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = 'zm_ball_explorer'`;
    }
    await expect(buy(me, 'zm_ball_season3')).rejects.toMatchObject({ statusCode: 409, code: 'earn_only' });
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'avatar_socks_matchday'`;
    try {
      await expect(storeService.purchaseWithCoins(me, 'avatar_socks_matchday')).rejects.toMatchObject({ statusCode: 404 });
    } finally {
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = 'avatar_socks_matchday'`;
    }
    expect(await coins(me)).toBe(50_000);
    expect(await owns(me, 'zm_ball_explorer')).toBe(false);
    expect(await owns(me, 'zm_ball_season3')).toBe(false);
  });

  it('lists the path for everyone, and the viewer\'s progress when signed in', async () => {
    const anon = await earnItem(null, 'zm_ball_explorer');
    expect(anon).toMatchObject({ rarity: 'rare', acquire: 'earn', path: { source: 'badge', badge: 'all_rounder', grade: 1, target: 5 }, progress: null, owned: false });
    // The Season 3 Ball is sold (Season Set only) and never earned; the Road L40 has its own earned ball.
    expect(await earnItem(null, 'zm_ball_season3')).toBeUndefined();
    // Road off (owner 12-21: hidden until finished): none of its items is offered, the older L40 ball included.
    expect((await listEarnItems(null)).items.filter((i) => i.path.source === 'road')).toEqual([]);
    roadLive(true);
    const road = await earnItem(null, 'zm_ball_season3_road');
    expect(road).toMatchObject({ slot: 'ball', itemId: 'season3-road', rarity: 'legendary', acquire: 'earn', buyVia: null, season: 3, path: { source: 'road', level: 40, season: 3, target: 40 } });

    const me = await newUser();
    for (const [i, game] of ['tenable', 'pistas', 'minuto'].entries()) await finish(me, game, `2026-07-0${i + 1}`);
    for (let d = 1; d <= 4; d += 1) await matchday(me, `2026-07-0${d}`, d);
    const mine = (await listEarnItems(me)).items;
    expect(mine.find((i) => i.slug === 'zm_ball_explorer')?.progress).toEqual({ current: 3, target: 5 });
    expect(mine.find((i) => i.slug === 'avatar_socks_matchday')?.progress).toEqual({ current: 4, target: 7 });
    expect(mine.find((i) => i.slug === 'zm_ball_perfect')?.progress).toEqual({ current: 0, target: 25 });
    expect(mine.find((i) => i.slug === 'zm_ball_season3_road')).toMatchObject({ owned: false, progress: null }); // Road progress is read on the Road
  });

  it('with the Road off, a Road item a member already holds stays in their Earn row', async () => {
    const me = await newUser();
    await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) SELECT ${me}, id, 1 FROM store_products WHERE slug = 'zm_ball_season3_road'`;
    expect((await listEarnItems(me)).items.filter((i) => i.path.source === 'road').map((i) => [i.slug, i.owned])).toEqual([['zm_ball_season3_road', true]]);
    expect((await listEarnItems(await newUser())).items.filter((i) => i.path.source === 'road')).toEqual([]);
  });

  it('the honour grants the item once, in its transaction, with a receipt naming the grant', async () => {
    const me = await newUser();
    for (const [i, game] of ['tenable', 'pistas', 'minuto', 'auction', 'zone_match'].entries()) await finish(me, game, `2026-07-0${i + 1}`);
    await refreshDerived(me);
    await refreshDerived(me);
    expect(await owns(me, 'zm_ball_explorer')).toBe(true);
    const rows = await receipts(me);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ slug: 'zm_ball_explorer', source_ref: expect.stringMatching(/^grant:[0-9a-f-]{36}$/) });
    expect(await earnItem(me, 'zm_ball_explorer')).toMatchObject({ owned: true, progress: null });
  });

  it('items off: the honour grants nothing; the Earn row hands it over once they are on', async () => {
    const me = await newUser();
    config.SEASON3_ITEMS_ENABLED = false;
    for (let d = 1; d <= 7; d += 1) await matchday(me, `2026-05-0${d}`, d);
    await refreshDerived(me);
    expect(await owns(me, 'avatar_socks_matchday')).toBe(false);
    config.SEASON3_ITEMS_ENABLED = true;
    const read = await listEarnItems(me);
    expect(read.granted).toEqual(['avatar_socks_matchday']);
    expect(read.items.find((i) => i.slug === 'avatar_socks_matchday')).toMatchObject({ owned: true });
    expect((await listEarnItems(me)).granted).toEqual([]);
    expect((await receipts(me)).map((r) => r.slug)).toEqual(['avatar_socks_matchday']);
  });

  it('guests never earn items, even holding the honour', async () => {
    const guest = await newUser({ guest: true });
    const [g] = await db.sql<Array<{ id: string }>>`
      INSERT INTO badge_grants (user_id, badge_key, scope_key, grade, rule_version) VALUES (${guest}, 'on_fire', '', 1, 1) RETURNING id`;
    expect(g).toBeTruthy();
    await listEarnItems(guest);
    expect(await owns(guest, 'avatar_socks_matchday')).toBe(false);
  });

  it('a Season 3 item counts only months wholly inside Season 3', async () => {
    const [s3] = await db.sql<Array<{ starts: string }>>`SELECT starts_at::date::text AS starts FROM seasons WHERE number = 3`;
    const start = new Date(`${s3!.starts}T00:00:00Z`);
    const monthAfter = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
    const monthOf = s3!.starts.slice(0, 7);
    expect(await scopeInSeason(db.sql, `M:${monthAfter}`, 3)).toBe(true);
    expect(await scopeInSeason(db.sql, `M:${monthOf}`, 3)).toBe(s3!.starts.endsWith('-01'));
    expect(await scopeInSeason(db.sql, 'M:2020-01', 3)).toBe(false);
    expect(await scopeInSeason(db.sql, `M:${monthAfter}`, 2)).toBe(false);
  });

  it('owned share: one aggregate for every earned item (season members only), bucketed, shown on earned items only', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const owners: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const id = await newUser();
      await matchday(id, day, 1);
      owners.push(id);
    }
    const [explorer] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'zm_ball_explorer'`;
    await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${owners[0]!}, ${explorer!.id}, 1) ON CONFLICT DO NOTHING`;
    expect(await refreshOwnershipStats(0)).toBeGreaterThan(0);
    expect(await refreshOwnershipStats()).toBe(0); // fresh: skipped
    const [row] = await db.sql<Array<{ owners: number; members: number }>>`SELECT owners, members FROM item_ownership_stats WHERE product_id = ${explorer!.id}`;
    expect(row!.members).toBeGreaterThanOrEqual(4);
    expect(row!.owners).toBeGreaterThanOrEqual(1);
    const share = (await earnItem(null, 'zm_ball_explorer'))!.ownedShare;
    expect(share).toEqual(bucketShare(row!.owners, row!.members));
    roadLive(true);
    expect((await earnItem(null, 'zm_ball_season3_road'))!.ownedShare).toMatchObject({ owners: 0 });
  });

  it('#14 a dated item counts the members of its own season window, a lifetime item the open season\'s', async () => {
    await db.sql`INSERT INTO seasons (number, status, starts_at, ends_at) VALUES (2, 'closed', '2026-01-01T00:00:00Z', '2026-06-30T23:59:59Z') ON CONFLICT (number) DO NOTHING`;
    await db.sql`
      INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
      VALUES ('zm_ball_ie_dated_s2', 'cosmetic', '{"en":"S2"}', '{"en":"x"}', 5000, 'coins',
              '{"game":"zone_match","slot":"ball","itemId":"ie_s2","rarity":"epic","acquire":"earn","season":2,"earn":{"source":"badge","badge":"on_fire","grade":9,"store":false}}', false, 9)
      ON CONFLICT (slug) DO NOTHING`;
    try {
      const s2Member = await newUser();
      await matchday(s2Member, '2026-03-10', 1);
      const [dated] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'zm_ball_ie_dated_s2'`;
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${s2Member}, ${dated!.id}, 1)`;
      const today = await newUser();
      await matchday(today, new Date().toISOString().slice(0, 10), 1);
      await refreshOwnershipStats(0);
      const cohort = (from: string, to: string) => db.sql<Array<{ n: number }>>`
        SELECT COUNT(DISTINCT m.user_id)::int AS n FROM reward_matchdays m JOIN users u ON u.id = m.user_id
        WHERE m.local_day BETWEEN ${from}::date AND ${to}::date
          AND NOT (u.is_guest OR u.is_ai OR u.partner_slug IS NOT NULL OR u.is_deleted OR u.deleted_at IS NOT NULL)`;
      const [s2] = await cohort('2026-01-01', '2026-06-30');
      const [open] = await db.sql<Array<{ starts: string }>>`SELECT starts_at::date::text AS starts FROM seasons WHERE status = 'open'`;
      const [s3] = await cohort(open!.starts, '9999-12-31');
      const stat = async (slug: string) => (await db.sql<Array<{ owners: number; members: number }>>`
        SELECT s.owners, s.members FROM item_ownership_stats s JOIN store_products p ON p.id = s.product_id WHERE p.slug = ${slug}`)[0];
      expect(await stat('zm_ball_ie_dated_s2')).toEqual({ owners: 1, members: s2!.n });
      expect((await stat('zm_ball_explorer'))!.members).toBe(s3!.n);
      expect(s2!.n).not.toBe(s3!.n);
    } finally {
      await db.sql`DELETE FROM item_ownership_stats WHERE product_id IN (SELECT id FROM store_products WHERE slug = 'zm_ball_ie_dated_s2')`;
      await db.sql`DELETE FROM user_inventory WHERE product_id IN (SELECT id FROM store_products WHERE slug = 'zm_ball_ie_dated_s2')`;
      await db.sql`DELETE FROM store_products WHERE slug = 'zm_ball_ie_dated_s2'`;
      await db.sql`DELETE FROM seasons WHERE number = 2 AND ends_at = '2026-06-30T23:59:59Z'`;
    }
  });

  it('#15 a failed catalogue or season lookup never rolls back the badge that earned the item', async () => {
    const me = await newUser();
    resetEarnCachesForTests();
    // Every read of `seasons` fails (as a timeout would); everything else runs on the real transaction.
    const failing = (q: unknown): unknown => new Proxy(q as (...args: unknown[]) => unknown, {
      apply(target, thisArg, args) {
        const strings = args[0];
        if (Array.isArray(strings) && strings.join('?').includes('FROM seasons')) {
          return Reflect.apply(target, thisArg, [Object.assign(['SELECT 1/0'], { raw: ['SELECT 1/0'] })]);
        }
        return Reflect.apply(target, thisArg, args);
      },
      get(target, prop) {
        if (prop === 'savepoint') return (cb: (sp: unknown) => unknown) => (target as unknown as { savepoint: (f: (sp: unknown) => unknown) => unknown }).savepoint((sp) => cb(failing(sp)));
        return Reflect.get(target, prop);
      },
    });
    const { grantItemsForBadgeInTx } = await import('../../src/modules/items/items.grants.js');
    await db.sql.begin(async (tx) => {
      const [g] = await tx<Array<{ id: string }>>`
        INSERT INTO badge_grants (user_id, badge_key, scope_key, grade, rule_version) VALUES (${me}, 'ever_present', 'M:2026-12', 1, 1) RETURNING id`;
      expect(await grantItemsForBadgeInTx(failing(tx) as never, me, { id: g!.id, badgeKey: 'ever_present', scopeKey: 'M:2026-12', grade: 1 })).toEqual([]);
      await tx`SELECT 1`;
    });
    expect((await db.sql`SELECT 1 FROM badge_grants WHERE user_id = ${me} AND badge_key = 'ever_present'`).length).toBe(1);
    expect(await owns(me, 'avatar_socks_ever_present_s3')).toBe(false);
    // The Earn row's read hands it over later.
    resetEarnCachesForTests();
    expect((await listEarnItems(me)).granted).toContain('avatar_socks_ever_present_s3');
  });

  it('#17 Ever Present progress counts today\'s Matchday, in the member\'s own day', async () => {
    const { localDay } = await import('../../src/modules/rewards/rewards.rules.js');
    for (const zone of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const me = await newUser();
      await db.sql`INSERT INTO reward_profiles (user_id, time_zone, zone_source) VALUES (${me}, ${zone}, 'browser')`;
      const today = localDay(new Date(), zone);
      const days = Number(today.slice(8, 10));
      for (let d = 1; d <= days; d += 1) await matchday(me, `${today.slice(0, 8)}${String(d).padStart(2, '0')}`, d);
      const s3Month = await scopeInSeason(db.sql, `M:${today.slice(0, 7)}`, 3);
      const progress = (await listEarnItems(me)).items.find((i) => i.slug === 'avatar_socks_ever_present_s3')?.progress;
      const y = Number(today.slice(0, 4));
      const m0 = Number(today.slice(5, 7)) - 1;
      if (s3Month) expect(progress).toEqual({ current: days, target: new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate() });
      else expect(progress).toMatchObject({ current: 0 });
    }
  });

  it('receipts are per member, item and source: a second honour keeps its own receipt, one inventory row', async () => {
    const me = await newUser();
    const [explorer] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'zm_ball_explorer'`;
    const { grantEarnedItemInTx } = await import('../../src/modules/items/items.grants.js');
    expect(await grantEarnedItemInTx(db.sql, me, explorer!.id, 'grant:a')).toBe(true);
    expect(await grantEarnedItemInTx(db.sql, me, explorer!.id, 'grant:a')).toBe(false);
    expect(await grantEarnedItemInTx(db.sql, me, explorer!.id, 'grant:b')).toBe(false);
    expect((await receipts(me)).map((r) => r.source_ref).sort()).toEqual(['grant:a', 'grant:b']);
    expect((await db.sql`SELECT quantity FROM user_inventory WHERE user_id = ${me} AND product_id = ${explorer!.id}`)[0]).toMatchObject({ quantity: 1 });
  });

  it('round 2: the Earn row catch-up writes the receipt of every honour that earns an item, held or not', async () => {
    const me = await newUser();
    const [socks] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = 'avatar_socks_matchday'`;
    await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${me}, ${socks!.id}, 1)`;
    const grants = await db.sql<Array<{ id: string }>>`
      INSERT INTO badge_grants (user_id, badge_key, scope_key, grade, rule_version) VALUES (${me}, 'on_fire', '', 2, 1) RETURNING id`;
    for (let d = 1; d <= 7; d += 1) await matchday(me, `2026-04-0${d}`, d);
    const read = await listEarnItems(me);
    expect(read.granted).toEqual([]);
    expect(await receipts(me)).toEqual([{ slug: 'avatar_socks_matchday', source_ref: `grant:${grants[0]!.id}` }]);
    await listEarnItems(me);
    expect(await receipts(me)).toHaveLength(1);
  });

  it('round 2: a dated item whose season has no row yet shows no share (never another season\'s cohort)', async () => {
    await db.sql`
      INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
      VALUES ('zm_ball_ie_s7', 'cosmetic', '{"en":"S7"}', '{"en":"x"}', 5000, 'coins',
              '{"game":"zone_match","slot":"ball","itemId":"ie_s7","rarity":"epic","acquire":"earn","season":7,"earn":{"source":"badge","badge":"on_fire","grade":9,"store":false}}', false, 9)
      ON CONFLICT (slug) DO NOTHING`;
    try {
      await refreshOwnershipStats(0);
      const [row] = await db.sql<Array<{ owners: number; members: number }>>`
        SELECT s.owners, s.members FROM item_ownership_stats s JOIN store_products p ON p.id = s.product_id WHERE p.slug = 'zm_ball_ie_s7'`;
      expect(row).toEqual({ owners: 0, members: 0 });
      expect(bucketShare(row!.owners, row!.members)).toBeNull();
    } finally {
      await db.sql`DELETE FROM item_ownership_stats WHERE product_id IN (SELECT id FROM store_products WHERE slug = 'zm_ball_ie_s7')`;
      await db.sql`DELETE FROM store_products WHERE slug = 'zm_ball_ie_s7'`;
    }
  });

  it('round 2: Season 3 off, buying an avatar item already owned behaves exactly as before (no new 409)', async () => {
    const [avatar] = await db.sql<Array<{ slug: string; price_cents: number }>>`
      SELECT slug, price_cents FROM store_products WHERE type = 'avatar' AND is_active AND price_cents > 0
        AND NOT coalesce(metadata @> '{"rewardOnly":true}', false) ORDER BY price_cents LIMIT 1`;
    const me = await newUser({ coins: avatar!.price_cents * 2 });
    config.SEASON3_ITEMS_ENABLED = false;
    try {
      await storeService.purchaseWithCoins(me, avatar!.slug);
      await storeService.purchaseWithCoins(me, avatar!.slug);
      expect(await coins(me)).toBe(0);
    } finally {
      config.SEASON3_ITEMS_ENABLED = true;
    }
  });

  describe('Corner Flag (owner 12-02): earn-only, 100 ranked wins in Season 3', () => {
    const season3 = async () => (await db.sql<Array<{ id: number }>>`SELECT id FROM seasons WHERE number = 3`)[0]!.id;
    const wins = async (userId: string, kind: 'user' | 'bot', rows: Array<[string, number]>) => {
      const season = await season3();
      for (const [game, n] of rows) {
        await db.sql`
          INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, games, wins)
          VALUES (${kind}, ${userId}, ${game}, ${season}, ${n}, ${n})
          ON CONFLICT (subject_id, game_key, season_id) DO UPDATE SET games = EXCLUDED.games, wins = EXCLUDED.wins`;
      }
    };

    it('is never listed or sold for coins, even when switched on', async () => {
      expect((await storeService.listProducts()).items.map((p) => p.slug)).not.toContain('zm_cel_cornerflag');
      const me = await newUser({ coins: 50_000 });
      await db.sql`UPDATE store_products SET is_active = true WHERE slug = 'zm_cel_cornerflag'`;
      try {
        await expect(buy(me, 'zm_cel_cornerflag')).rejects.toMatchObject({ statusCode: 409, code: 'earn_only' });
      } finally {
        await db.sql`UPDATE store_products SET is_active = false WHERE slug = 'zm_cel_cornerflag'`;
      }
      expect(await coins(me)).toBe(50_000);
      expect(await owns(me, 'zm_cel_cornerflag')).toBe(false);
    });

    it('shows the path and the viewer\'s wins across every ranked game: 37 / 100', async () => {
      const anon = await earnItem(null, 'zm_cel_cornerflag');
      expect(anon).toMatchObject({ slot: 'celebration', itemId: 'cornerflag', rarity: 'legendary', acquire: 'earn', season: 3, path: { source: 'ranked_wins', wins: 100, season: 3, target: 100 }, progress: null });
      const me = await newUser();
      await wins(me, 'user', [['tenable', 20], ['zone_match', 17]]);
      expect((await earnItem(me, 'zm_cel_cornerflag'))?.progress).toEqual({ current: 37, target: 100 });
      expect(await owns(me, 'zm_cel_cornerflag')).toBe(false);
    });

    it('is granted at the 100th win, once (receipt per season), never to a computer player', async () => {
      const season = await season3();
      const me = await newUser();
      await wins(me, 'user', [['tenable', 60], ['minuto', 39]]);
      expect(await db.sql.begin((tx) => grantItemsForRankedWinsInTx(tx, me, season))).toEqual([]);
      await wins(me, 'user', [['minuto', 40]]);
      expect(await db.sql.begin((tx) => grantItemsForRankedWinsInTx(tx, me, season))).toEqual(['zm_cel_cornerflag']);
      expect(await db.sql.begin((tx) => grantItemsForRankedWinsInTx(tx, me, season))).toEqual([]);
      expect((await receipts(me)).filter((r) => r.slug === 'zm_cel_cornerflag')).toEqual([{ slug: 'zm_cel_cornerflag', source_ref: 'ranked_wins:s3' }]);
      expect(await owns(me, 'zm_cel_cornerflag')).toBe(true);
      expect((await earnItem(me, 'zm_cel_cornerflag'))?.owned).toBe(true);

      const bot = await newUser();
      await wins(bot, 'bot', [['tenable', 150]]);
      expect(await db.sql.begin((tx) => grantItemsForRankedWinsInTx(tx, bot, season))).toEqual([]);
      expect(await owns(bot, 'zm_cel_cornerflag')).toBe(false);
    });

    it('the Earn row hands it over to a member who reached 100 before the hook ran', async () => {
      const me = await newUser();
      await wins(me, 'user', [['pistas', 100]]);
      const { granted } = await listEarnItems(me);
      expect(granted).toContain('zm_cel_cornerflag');
      expect(await owns(me, 'zm_cel_cornerflag')).toBe(true);
    });
  });

  it('bucketShare: < 0.1 %, one decimal under 1 %, whole numbers above; no members → none', () => {
    expect(bucketShare(1, 5000)).toEqual({ pct: 0.1, below: true, owners: 1, members: 5000 });
    expect(bucketShare(3, 1000)).toMatchObject({ pct: 0.3, below: false });
    expect(bucketShare(123, 1000)).toMatchObject({ pct: 12, below: false });
    expect(bucketShare(0, 1000)).toMatchObject({ pct: 0, below: false });
    expect(bucketShare(0, 0)).toBeNull();
  });
});
