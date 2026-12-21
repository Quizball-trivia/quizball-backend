import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL: the items test clone with 20261202160000_profile_stadium_products +
 * 20261202160010_profile_loadouts_stadium applied, e.g.
 *   ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_badges_test_items
 * Home stadiums: bought for coins, earn-only ones refused, one equipped per account (loadout + flair), the Earn row.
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
const { profileFlairService } = await import('../../src/modules/badges/badges.flair.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { listEarnItems } = await import('../../src/modules/items/items.earn.js');
const { resetEarnCachesForTests } = await import('../../src/modules/items/items.grants.js');
const { setRoadEnabledForTests } = await import('../../src/modules/season-road/season-road.flags.js');
const { getIdentityLoadout, setIdentityLoadout, identityLoadoutBodySchema } = await import('../../src/modules/profile-items/profile-items.loadout.js');

const EARN_ONLY = ['profile_stadium_rio', 'profile_stadium_floodlit', 'profile_stadium_road'];

const newUser = async (coins = 0) => {
  const id = randomUUID();
  await db.sql`
    INSERT INTO users (id, nickname, coins, avatar_customization)
    VALUES (${id}, ${`st-${id.slice(0, 8)}`}, ${coins}, ${db.sql.json({ skin: 'skin_male_white' })})`;
  return id;
};
const coins = async (id: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins;
const owns = async (id: string, slug: string) =>
  (await db.sql`SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${id} AND p.slug = ${slug}`).length > 0;
const finish = (userId: string, game: string, day: string) => db.sql`
  INSERT INTO reward_finishes (source, ref, user_id, game_key, kind, finished_at, outcome, local_day, utc_day)
  VALUES ('t', ${randomUUID()}, ${userId}, ${game}, 'game', ${`${day}T12:00:00Z`}, 'counted', ${day}, ${day})`;
const buy = (userId: string, slug: string) => storeService.purchaseWithCoins(userId, slug, { requestId: randomUUID() });

describe.skipIf(!url)('home stadiums on real Postgres', () => {
  let wasActive: string[] = [];
  beforeAll(async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    setBadgesModeForTests('on');
    wasActive = (await db.sql<Array<{ slug: string }>>`
      SELECT slug FROM store_products WHERE slug LIKE 'profile\\_stadium\\_%' AND is_active`).map((r) => r.slug);
    await db.sql`UPDATE store_products SET is_active = true WHERE slug LIKE 'profile\\_stadium\\_%' AND metadata->>'acquire' = 'buy'`;
  });
  beforeEach(() => {
    config.SEASON3_ITEMS_ENABLED = true;
    setBadgesModeForTests('on');
    resetEarnCachesForTests();
  });
  afterAll(async () => {
    await db.sql`
      UPDATE store_products SET is_active = false
      WHERE slug LIKE 'profile\\_stadium\\_%' AND NOT (slug = ANY(${wasActive}::text[]))`;
    config.SEASON3_ITEMS_ENABLED = false;
    setBadgesModeForTests(null);
    await db.sql.end();
  });

  it('lists the coin stadiums as profile cosmetics, never the earn-only ones', async () => {
    const stadiums = (await storeService.listProducts()).items.filter((p) => p.slug.startsWith('profile_stadium_'));
    expect(stadiums).toHaveLength(16);
    expect(stadiums.find((p) => p.slug === 'profile_stadium_desert')).toMatchObject({
      type: 'cosmetic',
      priceCents: 25_000,
      metadata: { game: 'profile', slot: 'stadium', itemId: 'desert', rarity: 'legendary' },
    });
    for (const slug of EARN_ONLY) expect(stadiums.map((p) => p.slug)).not.toContain(slug);
  });

  it('buys a stadium with coins once; it is owned, a second buy is refused', async () => {
    const me = await newUser(6000);
    await buy(me, 'profile_stadium_tbilisi');
    expect(await coins(me)).toBe(1000);
    expect((await getIdentityLoadout(me)).stadium).toEqual({ equipped: null, owned: ['tbilisi'] });
    await expect(buy(me, 'profile_stadium_tbilisi')).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
    expect(await coins(me)).toBe(1000);
  });

  it('earn-only stadiums are never sold: off sale (404), and refused as earn-only even if switched on', async () => {
    const me = await newUser(50_000);
    for (const slug of EARN_ONLY) await expect(buy(me, slug)).rejects.toMatchObject({ statusCode: 404 });
    await db.sql`UPDATE store_products SET is_active = true WHERE slug = ANY(${EARN_ONLY}::text[])`;
    try {
      for (const slug of EARN_ONLY) await expect(buy(me, slug)).rejects.toMatchObject({ statusCode: 409, code: 'earn_only' });
    } finally {
      await db.sql`UPDATE store_products SET is_active = false WHERE slug = ANY(${EARN_ONLY}::text[])`;
    }
    expect(await coins(me)).toBe(50_000);
    for (const slug of EARN_ONLY) expect(await owns(me, slug)).toBe(false);
  });

  it('loadout: equips an owned stadium only, null unequips; others see it in the flair while owned', async () => {
    const me = await newUser(10_000);
    await expect(setIdentityLoadout(me, { stadium: 'madrid' })).rejects.toMatchObject({ statusCode: 400, code: 'not_owned' });
    await buy(me, 'profile_stadium_madrid');
    expect((await setIdentityLoadout(me, { stadium: 'madrid' })).stadium).toEqual({ equipped: 'madrid', owned: ['madrid'] });
    expect((await getIdentityLoadout(me)).stadium.equipped).toBe('madrid');
    expect((await profileFlairService.forUser(me)).stadium).toBe('madrid');

    // Other loadout fields keep the stadium.
    await setIdentityLoadout(me, { pins: [] });
    expect((await getIdentityLoadout(me)).stadium.equipped).toBe('madrid');

    expect((await setIdentityLoadout(me, { stadium: null })).stadium).toEqual({ equipped: null, owned: ['madrid'] });
    expect((await profileFlairService.forUser(me)).stadium).toBeUndefined();

    await setIdentityLoadout(me, { stadium: 'madrid' });
    await db.sql`DELETE FROM user_inventory WHERE user_id = ${me}`;
    expect((await getIdentityLoadout(me)).stadium).toEqual({ equipped: null, owned: [] });
    expect((await profileFlairService.forUser(me)).stadium).toBeUndefined();
  });

  it('the body counts stadium as a change', () => {
    expect(identityLoadoutBodySchema.safeParse({ stadium: null }).success).toBe(true);
    expect(identityLoadoutBodySchema.safeParse({ stadium: 'rio' }).success).toBe(true);
    expect(identityLoadoutBodySchema.safeParse({}).success).toBe(false);
    expect(identityLoadoutBodySchema.safeParse({ stadium: 'no spaces' }).success).toBe(false);
  });

  it('items off: stadiums are neither shown nor settable', async () => {
    const me = await newUser(5000);
    await buy(me, 'profile_stadium_local');
    await setIdentityLoadout(me, { stadium: 'local' });
    config.SEASON3_ITEMS_ENABLED = false;
    await expect(setIdentityLoadout(me, { stadium: null })).rejects.toMatchObject({ statusCode: 403 });
    expect((await getIdentityLoadout(me)).stadium).toEqual({ equipped: null, owned: [] });
    expect((await profileFlairService.forUser(me)).stadium).toBeUndefined();
    setBadgesModeForTests('off');
    expect(await getIdentityLoadout(me)).toMatchObject({ enabled: false, stadium: { equipped: null, owned: [] } });
  });

  it('the Earn row lists the three earn-only stadiums with their paths (the Road\'s one only while the Road is live)', async () => {
    // Road off (owner 12-21: hidden until finished): its stadium is not offered.
    const offered = (await listEarnItems(null)).items.filter((i) => i.slot === 'stadium');
    expect(offered.map((i) => i.slug).sort()).toEqual(EARN_ONLY.filter((slug) => slug !== 'profile_stadium_road').sort());
    setRoadEnabledForTests(true);
    config.SEASON3_REWARDS_ENABLED = true;
    const items = await (async () => {
      try {
        return (await listEarnItems(null)).items.filter((i) => i.slot === 'stadium');
      } finally {
        setRoadEnabledForTests(null);
        config.SEASON3_REWARDS_ENABLED = false;
      }
    })();
    expect(items.map((i) => i.slug).sort()).toEqual([...EARN_ONLY].sort());
    const bySlug = new Map(items.map((i) => [i.slug, i]));
    expect(bySlug.get('profile_stadium_rio')).toMatchObject({
      type: 'cosmetic', itemId: 'rio', rarity: 'iconic', acquire: 'earn', season: null,
      path: { source: 'badge', badge: 'top_fan', grade: 1, target: 1 },
    });
    expect(bySlug.get('profile_stadium_floodlit')).toMatchObject({
      itemId: 'floodlit', rarity: 'legendary', acquire: 'earn',
      path: { source: 'badge', badge: 'mastery', grade: 2, target: 20 },
    });
    expect(bySlug.get('profile_stadium_road')).toMatchObject({
      itemId: 'road', rarity: 'legendary', acquire: 'earn', season: 3,
      path: { source: 'road', level: 45, season: 3, target: 45 },
    });
  });

  it('Mastery Silver earns the Floodlit Classic Stadium, which can then be equipped', async () => {
    const me = await newUser();
    for (let d = 1; d <= 19; d += 1) await finish(me, 'tenable', `2026-03-${String(d).padStart(2, '0')}`);
    await refreshDerived(me);
    expect(await owns(me, 'profile_stadium_floodlit')).toBe(false);
    expect((await listEarnItems(me)).items.find((i) => i.slug === 'profile_stadium_floodlit')?.progress).toEqual({ current: 19, target: 20 });
    await finish(me, 'tenable', '2026-03-20');
    await refreshDerived(me);
    expect(await owns(me, 'profile_stadium_floodlit')).toBe(true);
    expect((await setIdentityLoadout(me, { stadium: 'floodlit' })).stadium).toEqual({ equipped: 'floodlit', owned: ['floodlit'] });
  });
});
