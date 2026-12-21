import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL (a schema clone with users.coin_debt_minor and store_crate_opens), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 * Every product here is invented and removed afterwards; the crate is a test crate over one invented item.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
const crate = vi.hoisted(() => ({ productId: '', slug: '' }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/store/crates.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/store/crates.js')>();
  const def = { id: 'w0test', version: 1, name: { en: 'Test Crate' }, price: 300, odds: { common: 100, rare: 0, epic: 0, legendary: 0 }, duplicateCoins: 100, get items() { return [{ slug: crate.slug, rarity: 'common' as const }]; } };
  return {
    ...real,
    CRATES: [def],
    CRATE_BY_ID: new Map([[def.id, def]]),
    loadCrateProducts: async () => new Map([[crate.slug, { id: crate.productId, slug: crate.slug, type: 'cosmetic', name: { en: 'Test ball' }, price: 1500, rarity: 'common', slot: 'ball', part: 'ball', itemId: crate.slug }]]),
  };
});

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
// Some modules build SQL fragments at import time; postgres() connects lazily, so a skipped run never connects.
db.sql = postgres(url ?? 'postgresql://skipped@127.0.0.1:1/skipped', { max: 4, onnotice: () => undefined });

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { cratesService } = await import('../../src/modules/store/crates.service.js');

describe.skipIf(!url)('W0 store fixes on real Postgres', () => {
  const products: string[] = [];
  const users: string[] = [];

  beforeAll(async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    config.SEASON3_CRATES_ENABLED = true;
    crate.slug = `w0test_ball_${randomUUID().slice(0, 8)}`;
    crate.productId = await product(crate.slug, 'cosmetic', 1500);
  });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    config.SEASON3_CRATES_ENABLED = false;
    if (users.length) {
      await db.sql`DELETE FROM store_crate_opens WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM store_purchases WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM user_inventory WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (products.length) await db.sql`DELETE FROM store_products WHERE id = ANY(${products}::uuid[])`;
    await db.sql?.end();
  });

  async function product(slug: string, type: string, price: number): Promise<string> {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO store_products (slug, type, name, price_cents, currency, metadata)
      VALUES (${slug}, ${type}, ${db.sql.json({ en: slug })}, ${price}, 'coins', ${db.sql.json({ slot: 'hair', avatarPartId: slug })}) RETURNING id`;
    products.push(row.id);
    return row.id;
  }
  const user = async (coins: number, debtMinor = 0) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, coins, coin_debt_minor, country) VALUES (${randomUUID()}, ${`w0-${randomUUID().slice(0, 8)}`}, ${coins}, ${debtMinor}, 'GE') RETURNING id`;
    users.push(row.id);
    return row.id;
  };
  const coins = async (id: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0].coins;
  const owns = async (id: string, productId: string) =>
    (await db.sql`SELECT 1 FROM user_inventory WHERE user_id = ${id} AND product_id = ${productId}`).length > 0;
  const avatar = async (price: number) => {
    const slug = `w0test_avatar_${randomUUID().slice(0, 8)}`;
    return { slug, id: await product(slug, 'avatar', price) };
  };

  describe('avatar coin purchase price protection', () => {
    it('refuses with price_changed when the price rose above maxPrice: nothing charged or granted', async () => {
      const part = await avatar(400);
      const me = await user(1000);
      await db.sql`UPDATE store_products SET price_cents = 600 WHERE id = ${part.id}`;
      await expect(storeService.purchaseWithCoins(me, part.slug, { maxPrice: 400 }))
        .rejects.toMatchObject({ statusCode: 409, code: 'price_changed', details: { price: 600, maxPrice: 400 } });
      expect(await coins(me)).toBe(1000);
      expect(await owns(me, part.id)).toBe(false);
    });

    it('buys at or below maxPrice', async () => {
      const part = await avatar(400);
      const me = await user(1000);
      const { wallet } = await storeService.purchaseWithCoins(me, part.slug, { maxPrice: 400 });
      expect(wallet.coins).toBe(600);
      expect(await owns(me, part.id)).toBe(true);
    });

    it('without maxPrice buys at the current price, as before', async () => {
      const part = await avatar(400);
      const me = await user(1000);
      await db.sql`UPDATE store_products SET price_cents = 600 WHERE id = ${part.id}`;
      await storeService.purchaseWithCoins(me, part.slug);
      expect(await coins(me)).toBe(400);
    });

    it('already owned stays already_owned (409), before the price check', async () => {
      const part = await avatar(400);
      const me = await user(1000);
      await storeService.purchaseWithCoins(me, part.slug, { maxPrice: 400 });
      await db.sql`UPDATE store_products SET price_cents = 600 WHERE id = ${part.id}`;
      await expect(storeService.purchaseWithCoins(me, part.slug, { maxPrice: 400 })).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
      expect(await coins(me)).toBe(600);
    });

    it('Season 3 items off: the legacy avatar purchase ignores maxPrice, unchanged', async () => {
      const part = await avatar(400);
      const me = await user(1000);
      await db.sql`UPDATE store_products SET price_cents = 600 WHERE id = ${part.id}`;
      config.SEASON3_ITEMS_ENABLED = false;
      try {
        await storeService.purchaseWithCoins(me, part.slug, { maxPrice: 400 });
      } finally {
        config.SEASON3_ITEMS_ENABLED = true;
      }
      expect(await coins(me)).toBe(400);
    });
  });

  describe('wallet coinDebt', () => {
    it('is 0 with no debt, on the wallet read and on a purchase response', async () => {
      const me = await user(1000);
      expect((await storeService.getWallet(me)).coinDebt).toBe(0);
      const part = await avatar(400);
      expect((await storeService.purchaseWithCoins(me, part.slug)).wallet.coinDebt).toBe(0);
    });

    it('shows the debt in display coins (minor units / 100)', async () => {
      const me = await user(0, 12_550);
      expect(await storeService.getWallet(me)).toMatchObject({ coins: 0, coinDebt: 125.5 });
    });

    it('Season 3 items off: the wallet read and a coin purchase keep the exact legacy shape (no coinDebt)', async () => {
      const part = await avatar(400);
      const me = await user(1000, 12_550);
      config.SEASON3_ITEMS_ENABLED = false;
      try {
        const legacyWallet = ['coins', 'tickets', 'ticketPurchaseCooldown', 'ticketsEnabled'];
        const read = await storeService.getWallet(me);
        expect(Object.keys(read)).toEqual(legacyWallet);
        expect(Object.keys(read.ticketPurchaseCooldown)).toEqual(['canBuy', 'nextAvailableAt', 'remainingSeconds', 'ticketsRemainingInWindow']);
        const bought = await storeService.purchaseWithCoins(me, part.slug);
        expect(Object.keys(bought)).toEqual(['wallet']);
        expect(Object.keys(bought.wallet)).toEqual(legacyWallet);
        expect(JSON.stringify(bought.wallet)).not.toContain('coinDebt');
      } finally {
        config.SEASON3_ITEMS_ENABLED = true;
      }
    });

    it('falls as later coins repay it (the response is read after the trigger)', async () => {
      const me = await user(0, 50_000);
      const { wallet } = await storeService.applyManualAdjustment(me, { userId: me, coinsDelta: 200, reason: 'w0 debt test' });
      expect(wallet).toMatchObject({ coins: 0, coinDebt: 300 });
    });
  });

  describe('crate not enough coins', () => {
    it('refuses with a crate-scoped not_enough_coins (400): nothing charged, granted or recorded', async () => {
      const me = await user(299);
      const { requestId } = await cratesService.createIntent(me, 'w0test', { version: 1, requestCountry: async () => null });
      await expect(cratesService.openCrate(me, 'w0test', { requestId, version: 1, requestCountry: async () => null }))
        .rejects.toMatchObject({ statusCode: 400, code: 'not_enough_coins', details: { crateId: 'w0test', price: 300 } });
      expect(await coins(me)).toBe(299);
      expect(await owns(me, crate.productId)).toBe(false);
      expect((await db.sql`SELECT 1 FROM store_crate_opens WHERE user_id = ${me}`).length).toBe(0);
    });

    it('opens with exactly enough coins', async () => {
      const me = await user(300);
      const { requestId } = await cratesService.createIntent(me, 'w0test', { version: 1, requestCountry: async () => null });
      const { wallet, receipt } = await cratesService.openCrate(me, 'w0test', { requestId, version: 1, requestCountry: async () => null });
      expect(receipt).toMatchObject({ crateId: 'w0test', coinsSpent: 300, duplicate: false, replayed: false });
      expect(wallet).toMatchObject({ coins: 0, coinDebt: 0 });
      expect(await owns(me, crate.productId)).toBe(true);
    });
  });
});
