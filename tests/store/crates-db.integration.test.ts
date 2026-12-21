import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL (a schema clone with store_crate_opens + 20261205130000/130010/130030), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 * Every product and crate here is invented; products and users are removed afterwards. The real `toCrateProduct`
 * reads the invented products, so the catalogue checks (inactive, tier mismatch, missing) are the real ones.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
const fx = vi.hoisted(() => ({ tag: '' }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/store/crates.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/store/crates.js')>();
  const slug = (name: string) => `${fx.tag}_${name}`;
  const defs = [
    // One common item: every open draws it, so the second open is a duplicate.
    { id: 'zztest', version: 3, name: { en: 'Test Crate' }, price: 300, odds: { common: 100, rare: 0, epic: 0, legendary: 0 }, duplicateCoins: 100, get items() { return [{ slug: slug('pebble'), rarity: 'common' }]; } },
    { id: 'zzother', version: 1, name: { en: 'Other Test Crate' }, price: 300, odds: { common: 100, rare: 0, epic: 0, legendary: 0 }, duplicateCoins: 100, get items() { return [{ slug: slug('pebble'), rarity: 'common' }]; } },
    // Declared epic, but the product is common.
    { id: 'zzmismatch', version: 1, name: { en: 'Mismatch Crate' }, price: 300, odds: { common: 0, rare: 0, epic: 100, legendary: 0 }, duplicateCoins: 100, get items() { return [{ slug: slug('pebble'), rarity: 'epic' }]; } },
    { id: 'zzmissing', version: 1, name: { en: 'Missing Crate' }, price: 300, odds: { common: 100, rare: 0, epic: 0, legendary: 0 }, duplicateCoins: 100, get items() { return [{ slug: slug('pebble'), rarity: 'common' }, { slug: slug('gone'), rarity: 'common' }]; } },
    { id: 'zzinactive', version: 1, name: { en: 'Inactive Crate' }, price: 300, odds: { common: 100, rare: 0, epic: 0, legendary: 0 }, duplicateCoins: 100, get items() { return [{ slug: slug('retired'), rarity: 'common' }]; } },
  ];
  return {
    ...real,
    CRATES: defs,
    CRATE_BY_ID: new Map(defs.map((d) => [d.id, d])),
    loadCrateProducts: async (q = db.sql) => {
      const slugs = [...new Set(defs.flatMap((d) => d.items.map((i) => i.slug)))];
      const rows = await q<Array<{ id: string; slug: string; type: string; name: Record<string, string> | null; metadata: Record<string, unknown>; is_active: boolean; price_cents: number }>>`
        SELECT id, slug, type, name, metadata, is_active, price_cents FROM store_products WHERE slug = ANY(${slugs})`;
      const out = new Map();
      for (const row of rows) {
        const p = real.toCrateProduct(row);
        if (p) out.set(p.slug, p);
      }
      return out;
    },
  };
});

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://skipped@127.0.0.1:1/skipped', { max: 6, onnotice: () => undefined });

const { config } = await import('../../src/core/config.js');
const { cratesService, resetCrateSwitchCacheForTests } = await import('../../src/modules/store/crates.service.js');
const { crateReceiptSchema, crateHistoryResponseSchema, cratesListResponseSchema, openCrateResponseSchema } = await import('../../src/modules/store/store.schemas.js');

describe.skipIf(!url)('store crates on real Postgres', () => {
  const products: string[] = [];
  const users: string[] = [];
  let pebble = '';

  beforeAll(async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    config.SEASON3_CRATES_ENABLED = true;
    fx.tag = `zzcrate_${randomUUID().slice(0, 8)}`;
    pebble = await product('pebble', { rarity: 'common' }, 1500);
    await product('retired', { rarity: 'common' }, 1500, false);
    await db.sql`INSERT INTO runtime_switches (key, enabled) VALUES ('store_crates', true) ON CONFLICT (key) DO UPDATE SET enabled = true`;
    resetCrateSwitchCacheForTests();
  });
  afterEach(() => resetCrateSwitchCacheForTests());
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    config.SEASON3_CRATES_ENABLED = false;
    await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
    if (users.length) {
      await db.sql`DELETE FROM store_crate_opens WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM store_crate_intents WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM store_coin_debts WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM user_inventory WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (products.length) await db.sql`DELETE FROM store_products WHERE id = ANY(${products}::uuid[])`;
    await db.sql?.end();
  });

  async function product(name: string, meta: Record<string, unknown>, price: number, active = true): Promise<string> {
    const slug = `${fx.tag}_${name}`;
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO store_products (slug, type, name, price_cents, currency, is_active, metadata)
      VALUES (${slug}, 'cosmetic', ${db.sql.json({ en: `Pebble ${name}` })}, ${price}, 'coins', ${active}, ${db.sql.json({ game: 'profile', slot: 'ball', itemId: slug, ...meta } as never)}) RETURNING id`;
    products.push(row.id);
    return row.id;
  }
  const user = async (coins: number, opts: { country?: string | null; debtMinor?: number } = {}) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, coins, coin_debt_minor, country)
      VALUES (${randomUUID()}, ${`zzc-${randomUUID().slice(0, 8)}`}, ${coins}, ${opts.debtMinor ?? 0}, ${opts.country === undefined ? 'GE' : opts.country}) RETURNING id`;
    users.push(row.id);
    return row.id;
  };
  const wallet = async (id: string) => (await db.sql<Array<{ coins: number; coin_debt_minor: string }>>`SELECT coins, coin_debt_minor FROM users WHERE id = ${id}`)[0];
  const opens = async (id: string) => (await db.sql<Array<{ request_id: string }>>`SELECT request_id FROM store_crate_opens WHERE user_id = ${id}`).length;
  const owns = async (id: string, productId: string) =>
    (await db.sql`SELECT 1 FROM user_inventory WHERE user_id = ${id} AND product_id = ${productId}`).length > 0;
  const versionOf = (crateId: string) => (crateId === 'zztest' ? 3 : 1);
  /** Writes a pending intent for this id (none if the id is known), as POST /intent would, then opens it. */
  const open = async (id: string, crateId = 'zztest', over: Partial<{ requestId: string; version: number; requestCountry: string | null; replayOnly: boolean }> = {}) => {
    const requestId = over.requestId ?? randomUUID();
    const version = over.version ?? versionOf(crateId);
    await db.sql`INSERT INTO store_crate_intents (request_id, user_id, crate_id, version) VALUES (${requestId}, ${id}, ${crateId}, ${version}) ON CONFLICT DO NOTHING`;
    return cratesService.openCrate(id, crateId, { requestId, version, replayOnly: over.replayOnly, requestCountry: rc(over.requestCountry ?? null) });
  };
  const intent = (id: string, crateId = 'zztest', over: Partial<{ version: number; requestCountry: string | null }> = {}) =>
    cratesService.createIntent(id, crateId, { version: over.version ?? versionOf(crateId), requestCountry: rc(over.requestCountry ?? null) });
  const intentRow = async (requestId: string) =>
    (await db.sql<Array<{ status: string; refusal_code: string | null; version: number }>>`SELECT status, refusal_code, version FROM store_crate_intents WHERE request_id = ${requestId}`)[0];
  /** A request-country resolver that counts its lookups. */
  const geo = { calls: 0 };
  const rc = (country: string | null) => async () => {
    geo.calls++;
    return country;
  };
  async function withSwitchOff<T>(fn: () => Promise<T>): Promise<T> {
    await db.sql`UPDATE runtime_switches SET enabled = false WHERE key = 'store_crates'`;
    resetCrateSwitchCacheForTests();
    try {
      return await fn();
    } finally {
      await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
      resetCrateSwitchCacheForTests();
    }
  }

  describe('open', () => {
    it('charges once, grants the item, writes one receipt with a snapshot; the response matches the schema', async () => {
      const me = await user(1000);
      const res = await open(me);
      openCrateResponseSchema.parse(res);
      expect(res.receipt).toMatchObject({ crateId: 'zztest', version: 3, duplicate: false, coinsSpent: 300, coinsBack: 0, coinsToDebt: 0, replayed: false });
      expect(res.receipt.prize).toMatchObject({ key: `p:${fx.tag}_pebble`, slot: 'ball', part: 'ball', rarity: 'common', owned: true });
      expect(res.wallet.coins).toBe(700);
      expect((await wallet(me)).coins).toBe(700);
      expect(await owns(me, pebble)).toBe(true);
      const [row] = await db.sql<Array<{ prize_snapshot: unknown; crate_hash: string }>>`SELECT prize_snapshot, crate_hash FROM store_crate_opens WHERE user_id = ${me}`;
      expect(row.prize_snapshot).toEqual(res.receipt.prize);
      expect(row.crate_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('a replay returns the same receipt and charges nothing', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await open(me, 'zztest', { requestId });
      const again = await open(me, 'zztest', { requestId });
      expect(again.receipt).toEqual({ ...first.receipt, replayed: true });
      expect((await wallet(me)).coins).toBe(700);
      expect(await opens(me)).toBe(1);
    });

    it('a replay after a catalogue change returns the snapshot, not today\'s catalogue', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await open(me, 'zztest', { requestId });
      try {
        await db.sql`UPDATE store_products SET name = ${db.sql.json({ en: 'Renamed' })}, metadata = metadata || ${db.sql.json({ rarity: 'epic' } as never)}, price_cents = 6000 WHERE id = ${pebble}`;
        const again = await open(me, 'zztest', { requestId });
        expect(again.receipt.prize).toEqual(first.receipt.prize);
        expect(again.receipt.replayed).toBe(true);
        // The changed tier makes the crate unavailable for a new open.
        await expect(open(me)).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
      } finally {
        await db.sql`UPDATE store_products SET name = ${db.sql.json({ en: `Pebble pebble` })}, metadata = metadata || ${db.sql.json({ rarity: 'common' } as never)}, price_cents = 1500 WHERE id = ${pebble}`;
      }
    });

    it('a receipt written before the snapshot column replays from today\'s catalogue', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      await db.sql`UPDATE store_crate_opens SET prize_snapshot = NULL, crate_hash = NULL WHERE user_id = ${me}`;
      await db.sql`UPDATE store_products SET name = ${db.sql.json({ en: 'Catalogue name now' })} WHERE id = ${pebble}`;
      try {
        const again = await open(me, 'zztest', { requestId });
        expect(again.receipt).toMatchObject({ replayed: true, coinsSpent: 300, duplicate: false });
        expect(again.receipt.prize.name).toEqual({ en: 'Catalogue name now' });
        const history = await cratesService.listHistory(me, 20);
        expect(history.opens[0]!.prize.name).toEqual({ en: 'Catalogue name now' });
      } finally {
        await db.sql`UPDATE store_products SET name = ${db.sql.json({ en: 'Pebble pebble' })} WHERE id = ${pebble}`;
      }
    });

    it('the same request id on another crate is refused (409 request_id_reused)', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      await expect(open(me, 'zzother', { requestId })).rejects.toMatchObject({ statusCode: 409, code: 'request_id_reused' });
      expect((await wallet(me)).coins).toBe(700);
    });

    it('a stale version is refused before any coins move (409 price_changed)', async () => {
      const me = await user(1000);
      await expect(open(me, 'zztest', { version: 2 })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed', details: { version: 3 } });
      expect((await wallet(me)).coins).toBe(1000);
      expect(await opens(me)).toBe(0);
    });

    it('not enough coins: 400 not_enough_coins, nothing charged or recorded', async () => {
      const me = await user(299);
      await expect(open(me)).rejects.toMatchObject({ statusCode: 400, code: 'not_enough_coins', details: { price: 300 } });
      expect((await wallet(me)).coins).toBe(299);
      expect(await opens(me)).toBe(0);
    });

    it('opens with exactly enough coins', async () => {
      const me = await user(300);
      const { wallet: w } = await open(me);
      expect(w).toMatchObject({ coins: 0, coinDebt: 0 });
      expect(await owns(me, pebble)).toBe(true);
    });

    it('unknown crate: no intent (404); an intent for a crate that has since gone is refused (409), nothing charged', async () => {
      const me = await user(1000);
      await expect(intent(me, 'nope')).rejects.toMatchObject({ statusCode: 404 });
      await expect(open(me, 'nope')).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
      expect((await wallet(me)).coins).toBe(1000);
    });
  });

  describe('duplicates', () => {
    it('a duplicate pays the duplicate coins back', async () => {
      const me = await user(1000);
      await open(me);
      const dup = await open(me);
      expect(dup.receipt).toMatchObject({ duplicate: true, coinsSpent: 300, coinsBack: 100, coinsToDebt: 0 });
      expect(dup.wallet.coins).toBe(500);
      expect((await wallet(me)).coins).toBe(500);
    });

    it('with coin debt, the receipt says how much went to the debt (all of it repaid)', async () => {
      const me = await user(300, { debtMinor: 5_000 });
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${me}, ${pebble}, 1)`;
      const requestId = randomUUID();
      const { receipt, wallet: w } = await open(me, 'zztest', { requestId });
      expect(receipt).toMatchObject({ duplicate: true, coinsBack: 50, coinsToDebt: 50 });
      expect(w).toMatchObject({ coins: 50, coinDebt: 0 });
      expect(await wallet(me)).toMatchObject({ coins: 50, coin_debt_minor: '0' });
      const again = await open(me, 'zztest', { requestId });
      expect(again.receipt).toMatchObject({ coinsBack: 50, coinsToDebt: 50, replayed: true });
    });

    it('with more debt than the payout, nothing reaches the wallet', async () => {
      const me = await user(300, { debtMinor: 25_050 });
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${me}, ${pebble}, 1)`;
      const { receipt, wallet: w } = await open(me);
      expect(receipt).toMatchObject({ duplicate: true, coinsBack: 0, coinsToDebt: 100 });
      expect(w).toMatchObject({ coins: 0, coinDebt: 150.5 });
    });
  });

  describe('concurrency', () => {
    it('two opens of different crates at once: both charged, balance exact', async () => {
      const me = await user(600);
      const [a, b] = await Promise.all([open(me), open(me, 'zzother')]);
      expect([a.receipt.duplicate, b.receipt.duplicate].sort()).toEqual([false, true]);
      expect((await wallet(me)).coins).toBe(600 - 300 - 300 + 100);
      expect(await opens(me)).toBe(2);
    });

    it('two opens with the SAME id at once: one charge, the same receipt twice', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const [a, b] = await Promise.all([open(me, 'zztest', { requestId }), open(me, 'zztest', { requestId })]);
      expect([a.receipt.replayed, b.receipt.replayed].sort()).toEqual([false, true]);
      expect({ ...a.receipt, replayed: null }).toEqual({ ...b.receipt, replayed: null });
      expect((await wallet(me)).coins).toBe(700);
      expect(await opens(me)).toBe(1);
    });
  });

  describe('country', () => {
    it('blocked account country: list blocked and empty, open refused (403), nothing charged', async () => {
      const me = await user(1000, { country: 'BE' });
      expect(await cratesService.listCrates(me, { requestCountry: rc('GE') })).toEqual({ blocked: true, crates: [] });
      await expect(open(me, 'zztest', { requestCountry: 'GE' })).rejects.toMatchObject({ statusCode: 403, code: 'item_unavailable', details: { reason: 'country_blocked' } });
      expect((await wallet(me)).coins).toBe(1000);
    });

    it('blocked request country with an unblocked account country: refused', async () => {
      const me = await user(1000, { country: 'GE' });
      expect((await cratesService.listCrates(me, { requestCountry: rc('NL') })).blocked).toBe(true);
      await expect(open(me, 'zztest', { requestCountry: 'NL' })).rejects.toMatchObject({ statusCode: 403, details: { reason: 'country_blocked' } });
    });

    it('neither country known: refused; account country alone or request country alone: allowed', async () => {
      const nobody = await user(1000, { country: null });
      expect((await cratesService.listCrates(nobody, { requestCountry: rc(null) })).blocked).toBe(true);
      await expect(open(nobody)).rejects.toMatchObject({ statusCode: 403, details: { reason: 'country_unknown' } });
      expect((await open(nobody, 'zztest', { requestCountry: 'US' })).receipt.replayed).toBe(false);
      const accountOnly = await user(1000, { country: 'GE' });
      expect((await cratesService.listCrates(accountOnly, { requestCountry: rc(null) })).blocked).toBe(false);
      expect((await open(accountOnly)).receipt.replayed).toBe(false);
    });

    it('a paid open still replays after the account country became blocked', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await open(me, 'zztest', { requestId });
      await db.sql`UPDATE users SET country = 'BE' WHERE id = ${me}`;
      const again = await open(me, 'zztest', { requestId, requestCountry: 'NL' });
      expect(again.receipt).toEqual({ ...first.receipt, replayed: true });
      await expect(open(me)).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('availability', () => {
    it('list: the real crate is available and lists its item; broken crates are unavailable and empty', async () => {
      const me = await user(1000);
      const res = await cratesService.listCrates(me, { requestCountry: rc(null) });
      cratesListResponseSchema.parse(res);
      const byId = new Map(res.crates.map((c) => [c.id, c]));
      expect(byId.get('zztest')).toMatchObject({ available: true, special: null, duplicateChance: 0 });
      expect(byId.get('zztest')!.items.map((i) => i.key)).toEqual([`p:${fx.tag}_pebble`]);
      for (const id of ['zzmismatch', 'zzmissing', 'zzinactive']) expect(byId.get(id)).toMatchObject({ available: false, items: [], special: null });
    });

    it('open refuses a crate with a tier mismatch, a missing item or an inactive item (409), nothing charged', async () => {
      const me = await user(1000);
      for (const id of ['zzmismatch', 'zzmissing', 'zzinactive']) {
        await expect(open(me, id)).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
      }
      expect((await wallet(me)).coins).toBe(1000);
      expect(await opens(me)).toBe(0);
    });
  });

  describe('switches', () => {
    it('flag off: list, open and history are feature_disabled (404), even a replay', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      config.SEASON3_CRATES_ENABLED = false;
      try {
        await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
        await expect(open(me, 'zztest', { requestId })).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
        await expect(cratesService.listHistory(me, 20)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
      } finally {
        config.SEASON3_CRATES_ENABLED = true;
      }
      expect((await wallet(me)).coins).toBe(700);
    });

    it('Season 3 items off: crates are off too', async () => {
      const me = await user(1000);
      config.SEASON3_ITEMS_ENABLED = false;
      try {
        await expect(open(me)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
      } finally {
        config.SEASON3_ITEMS_ENABLED = true;
      }
      expect((await wallet(me)).coins).toBe(1000);
    });

    it('kill switch off: list and new opens refused; a paid open replays; history readable', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await open(me, 'zztest', { requestId });
      await withSwitchOff(async () => {
        await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
        await expect(open(me)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
        expect((await open(me, 'zztest', { requestId })).receipt).toEqual({ ...first.receipt, replayed: true });
        expect((await cratesService.listHistory(me, 20)).opens).toHaveLength(1);
      });
      expect((await wallet(me)).coins).toBe(700);
      expect(await opens(me)).toBe(1);
    });

    it('the kill switch is cached: a flip is seen after the cache expires (here: reset)', async () => {
      const me = await user(1000);
      await cratesService.listCrates(me, { requestCountry: rc(null) });
      await db.sql`UPDATE runtime_switches SET enabled = false WHERE key = 'store_crates'`;
      try {
        expect((await cratesService.listCrates(me, { requestCountry: rc(null) })).blocked).toBe(false);
        resetCrateSwitchCacheForTests();
        await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
      } finally {
        await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
        resetCrateSwitchCacheForTests();
      }
    });
  });

  describe('kill switch fails closed', () => {
    async function withSwitchReadFailing<T>(fn: () => Promise<T>): Promise<T> {
      const real = db.sql;
      db.sql = new Proxy(real, {
        apply(target, thisArg, args) {
          const strings = args[0] as unknown;
          if (Array.isArray(strings) && strings.join('').includes('runtime_switches')) return Promise.reject(new Error('switch read down'));
          return Reflect.apply(target, thisArg, args);
        },
      });
      try {
        return await fn();
      } finally {
        db.sql = real;
      }
    }

    it('a missing row is off: list and new opens refused, a paid open still replays', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      await db.sql`DELETE FROM runtime_switches WHERE key = 'store_crates'`;
      resetCrateSwitchCacheForTests();
      try {
        await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
        await expect(open(me)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
        expect((await open(me, 'zztest', { requestId })).receipt.replayed).toBe(true);
      } finally {
        await db.sql`INSERT INTO runtime_switches (key, enabled) VALUES ('store_crates', true) ON CONFLICT (key) DO UPDATE SET enabled = true`;
        resetCrateSwitchCacheForTests();
      }
      expect((await wallet(me)).coins).toBe(700);
    });

    it('a failed read after a cached "on" refuses new opens at once, the list once the cache expires; never renewed', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      expect((await cratesService.listCrates(me, { requestCountry: rc(null) })).blocked).toBe(false);
      const t0 = Date.now();
      const clock = vi.spyOn(Date, 'now');
      try {
        await withSwitchReadFailing(async () => {
          await expect(open(me)).rejects.toMatchObject({ code: 'feature_disabled' });
          expect((await open(me, 'zztest', { requestId })).receipt.replayed).toBe(true);
          expect((await cratesService.listHistory(me, 20)).opens).toHaveLength(1);
          // The failed fresh read dropped the cached "on": the list reads again and fails closed too.
          await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
          clock.mockReturnValue(t0 + 31_000);
          await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
        });
      } finally {
        clock.mockRestore();
      }
      expect((await wallet(me)).coins).toBe(700);
    });

    it('a list read is cached up to 30 s; a new open always reads fresh', async () => {
      const me = await user(1000);
      const t0 = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
      await cratesService.listCrates(me, { requestCountry: rc(null) });
      await db.sql`UPDATE runtime_switches SET enabled = false WHERE key = 'store_crates'`;
      try {
        await expect(open(me)).rejects.toMatchObject({ code: 'feature_disabled' });
        await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
        resetCrateSwitchCacheForTests();
        await cratesService.listCrates(me, { requestCountry: rc(null) });
        await db.sql`UPDATE runtime_switches SET enabled = false WHERE key = 'store_crates'`;
        clock.mockReturnValue(t0 + 29_000);
        expect((await cratesService.listCrates(me, { requestCountry: rc(null) })).blocked).toBe(false);
        clock.mockReturnValue(t0 + 31_000);
        await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
      } finally {
        clock.mockRestore();
        await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
        resetCrateSwitchCacheForTests();
      }
      expect((await wallet(me)).coins).toBe(1000);
    });
  });

  describe('kill switch against in-flight opens', () => {
    it('switched off while an open waits on the wallet lock: that open is refused, nothing charged', async () => {
      const me = await user(1000);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => { locked = r; });
      const locker = db.sql.begin(async (tx) => {
        await (tx as unknown as typeof db.sql)`SELECT 1 FROM users WHERE id = ${me} FOR UPDATE`;
        locked();
        await held;
      });
      await isLocked;
      const pending = open(me).then(() => 'opened', (e: { code?: string }) => e.code ?? 'error');
      try {
        // Wait until the open is queued behind the wallet lock (its preliminary switch read said "on").
        for (let i = 0; i < 100; i++) {
          const [waiting] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (waiting.n > 0) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await db.sql`UPDATE runtime_switches SET enabled = false WHERE key = 'store_crates'`;
      } finally {
        release();
        await locker;
      }
      try {
        expect(await pending).toBe('feature_disabled');
      } finally {
        await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
        resetCrateSwitchCacheForTests();
      }
      expect((await wallet(me)).coins).toBe(1000);
      expect(await opens(me)).toBe(0);
    });
  });

  describe('request geography only when needed', () => {
    it('flag off: no lookup for list, a new open, a replay or history', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      config.SEASON3_CRATES_ENABLED = false;
      geo.calls = 0;
      try {
        await expect(cratesService.listCrates(me, { requestCountry: rc('GE') })).rejects.toMatchObject({ code: 'feature_disabled' });
        await expect(open(me)).rejects.toMatchObject({ code: 'feature_disabled' });
        await expect(open(me, 'zztest', { requestId })).rejects.toMatchObject({ code: 'feature_disabled' });
        await expect(cratesService.listHistory(me, 20)).rejects.toMatchObject({ code: 'feature_disabled' });
      } finally {
        config.SEASON3_CRATES_ENABLED = true;
      }
      expect(geo.calls).toBe(0);
    });

    it('switch off, a paid replay, history and a blocked account country: no lookup; a new open or list: one', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await open(me, 'zztest', { requestId });
      geo.calls = 0;
      await open(me, 'zztest', { requestId });
      await cratesService.listHistory(me, 20);
      await withSwitchOff(async () => {
        await expect(cratesService.listCrates(me, { requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
        await expect(open(me)).rejects.toMatchObject({ code: 'feature_disabled' });
      });
      const belgian = await user(1000, { country: 'BE' });
      await cratesService.listCrates(belgian, { requestCountry: rc(null) });
      await expect(open(belgian)).rejects.toMatchObject({ statusCode: 403 });
      expect(geo.calls).toBe(0);
      await cratesService.listCrates(me, { requestCountry: rc(null) });
      await open(me);
      expect(geo.calls).toBe(2);
    });
  });

  describe('server-owned intents', () => {
    it('two intent calls at once get the same id; no coins move; it is listed as pending', async () => {
      const me = await user(1000);
      const [a, b] = await Promise.all([intent(me), intent(me)]);
      expect(a.requestId).toBe(b.requestId);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      expect(a.version).toBe(3);
      expect((await wallet(me)).coins).toBe(1000);
      expect((await cratesService.listPending(me)).pending).toEqual([expect.objectContaining({ requestId: a.requestId, crateId: 'zztest', version: 3 })]);
      // Another crate gets its own; another member never sees this one.
      expect((await intent(me, 'zzother')).requestId).not.toBe(a.requestId);
      expect((await cratesService.listPending(await user(0))).pending).toEqual([]);
    });

    it('two opens with the intent id at once: one charge; it settles opened and the next intent is new', async () => {
      const me = await user(1000);
      const { requestId } = await intent(me);
      const [a, b] = await Promise.all([
        cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) }),
        cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) }),
      ]);
      expect([a.receipt.replayed, b.receipt.replayed].sort()).toEqual([false, true]);
      expect((await wallet(me)).coins).toBe(700);
      expect(await opens(me)).toBe(1);
      expect(await intentRow(requestId)).toMatchObject({ status: 'opened', refusal_code: null });
      expect((await cratesService.listPending(me)).pending).toEqual([]);
      expect((await intent(me)).requestId).not.toBe(requestId);
    });

    it('a refusal is kept: a delayed first copy finds it after the balance rose and charges nothing', async () => {
      const me = await user(100);
      const { requestId } = await intent(me);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let reached!: () => void;
      const atGate = new Promise<void>((r) => { reached = r; });
      // Copy #1 saw the intent pending and is held in its pre-lock country lookup.
      const first = cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: async () => { reached(); await gate; return null; } })
        .then(() => 'opened', (e: { code?: string; details?: { intent?: string } }) => `${e.code}/${e.details?.intent}`);
      await atGate;
      await expect(cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) }))
        .rejects.toMatchObject({ statusCode: 400, code: 'not_enough_coins', details: { intent: 'refused', price: 300 } });
      expect(await intentRow(requestId)).toMatchObject({ status: 'refused', refusal_code: 'not_enough_coins' });
      await db.sql`UPDATE users SET coins = 1000 WHERE id = ${me}`;
      release();
      expect(await first).toBe('not_enough_coins/refused');
      // And any later copy.
      await expect(cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ code: 'not_enough_coins' });
      expect((await wallet(me)).coins).toBe(1000);
      expect(await opens(me)).toBe(0);
      // A new confirmation gets a new id, which opens once.
      const next = await intent(me);
      expect(next).toMatchObject({ created: true });
      expect(next.requestId).not.toBe(requestId);
      await cratesService.openCrate(me, 'zztest', { requestId: next.requestId, version: 3, requestCountry: rc(null) });
      expect((await wallet(me)).coins).toBe(700);
    });

    it('refusals by the switch and the country are kept too: back on, the same id still charges nothing', async () => {
      const me = await user(1000);
      const off = await intent(me);
      await withSwitchOff(async () => {
        await expect(cratesService.openCrate(me, 'zztest', { requestId: off.requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled', details: { intent: 'refused' } });
      });
      await expect(cratesService.openCrate(me, 'zztest', { requestId: off.requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ code: 'feature_disabled' });
      const away = await intent(me);
      await db.sql`UPDATE users SET country = 'NL' WHERE id = ${me}`;
      await expect(cratesService.openCrate(me, 'zztest', { requestId: away.requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 403, details: { reason: 'country_blocked', intent: 'refused' } });
      await db.sql`UPDATE users SET country = 'GE' WHERE id = ${me}`;
      await expect(cratesService.openCrate(me, 'zztest', { requestId: away.requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 403 });
      expect((await wallet(me)).coins).toBe(1000);
      expect(await opens(me)).toBe(0);
    });

    it('the intent\'s version is the one opened: a crate changed after the intent is refused and kept refused', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await db.sql`INSERT INTO store_crate_intents (request_id, user_id, crate_id, version) VALUES (${requestId}, ${me}, 'zztest', 2)`;
      await expect(cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed', details: { version: 3 } });
      expect(await intentRow(requestId)).toMatchObject({ status: 'refused', refusal_code: 'price_changed' });
      expect((await wallet(me)).coins).toBe(1000);
    });

    it('an unknown id, another member\'s id or another crate\'s id: 409, nothing charged', async () => {
      const me = await user(1000);
      await expect(cratesService.openCrate(me, 'zztest', { requestId: randomUUID(), version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT', details: { reason: 'intent_required' } });
      const other = await intent(await user(1000));
      await expect(cratesService.openCrate(me, 'zztest', { requestId: other.requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 409, details: { reason: 'intent_required' } });
      const mine = await intent(me, 'zzother');
      await expect(cratesService.openCrate(me, 'zztest', { requestId: mine.requestId, version: 3, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 409, code: 'request_id_reused' });
      expect(await intentRow(mine.requestId)).toMatchObject({ status: 'pending' });
      expect((await wallet(me)).coins).toBe(1000);
      expect(await opens(me)).toBe(0);
    });

    it('a receipt with no intent (opened before intents existed) still replays', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await open(me, 'zztest', { requestId });
      await db.sql`DELETE FROM store_crate_intents WHERE request_id = ${requestId}`;
      expect((await cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) })).receipt).toEqual({ ...first.receipt, replayed: true });
      expect((await wallet(me)).coins).toBe(700);
    });

    it('replayOnly: a pending intent is not run (409 intent_pending, still pending); a paid one replays with the switch off', async () => {
      const me = await user(1000);
      const { requestId } = await intent(me);
      geo.calls = 0;
      await expect(cratesService.openCrate(me, 'zztest', { requestId, version: 3, replayOnly: true, requestCountry: rc(null) })).rejects.toMatchObject({ statusCode: 409, details: { reason: 'intent_pending' } });
      expect(geo.calls).toBe(0);
      expect(await intentRow(requestId)).toMatchObject({ status: 'pending' });
      expect((await wallet(me)).coins).toBe(1000);
      await cratesService.openCrate(me, 'zztest', { requestId, version: 3, requestCountry: rc(null) });
      await withSwitchOff(async () => {
        expect((await cratesService.listPending(me)).pending).toEqual([]);
        expect((await cratesService.openCrate(me, 'zztest', { requestId, version: 3, replayOnly: true, requestCountry: rc(null) })).receipt.replayed).toBe(true);
      });
      expect((await wallet(me)).coins).toBe(700);
    });

    it('pending intents are listed while the switch is off or the country refused; intents are refused there', async () => {
      const me = await user(1000);
      const { requestId } = await intent(me);
      await withSwitchOff(async () => {
        expect((await cratesService.listPending(me)).pending.map((p) => p.requestId)).toEqual([requestId]);
        await expect(intent(me, 'zzother')).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
      });
      await db.sql`UPDATE users SET country = 'BE' WHERE id = ${me}`;
      expect((await cratesService.listPending(me)).pending).toHaveLength(1);
      await expect(intent(me, 'zzother')).rejects.toMatchObject({ statusCode: 403, details: { reason: 'country_blocked' } });
      await db.sql`UPDATE users SET country = 'GE' WHERE id = ${me}`;
      await expect(intent(me, 'zzother', { version: 9 })).rejects.toMatchObject({ statusCode: 409, code: 'price_changed' });
      await expect(intent(me, 'zzmismatch')).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
      expect((await db.sql`SELECT 1 FROM store_crate_intents WHERE user_id = ${me}`).length).toBe(1);
    });

    it('intent calls wait for an open settling under the wallet lock: then both get the same new id', async () => {
      const me = await user(1000);
      const first = await intent(me);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => { locked = r; });
      // An open in its transaction: wallet locked, the intent about to settle.
      const settling = db.sql.begin(async (tx) => {
        const t = tx as unknown as typeof db.sql;
        await t`SELECT 1 FROM users WHERE id = ${me} FOR UPDATE`;
        locked();
        await held;
        await t`UPDATE store_crate_intents SET status = 'opened', settled_at = now() WHERE request_id = ${first.requestId}`;
      });
      await isLocked;
      let done = 0;
      const calls = [intent(me), intent(me)].map((p) => p.finally(() => { done++; }));
      for (let i = 0; i < 100; i++) {
        const [waiting] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (waiting.n >= 2) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(done).toBe(0);
      release();
      await settling;
      const [a, b] = await Promise.all(calls);
      expect(a.requestId).toBe(b.requestId);
      expect(a.requestId).not.toBe(first.requestId);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      expect((await cratesService.listPending(me)).pending.map((p) => p.requestId)).toEqual([a.requestId]);
    });

    it('switched off while an intent call waits on the wallet lock: refused, no row written', async () => {
      const me = await user(1000);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => { locked = r; });
      const locker = db.sql.begin(async (tx) => {
        await (tx as unknown as typeof db.sql)`SELECT 1 FROM users WHERE id = ${me} FOR UPDATE`;
        locked();
        await held;
      });
      await isLocked;
      const pending = intent(me).then(() => 'created', (e: { code?: string }) => e.code ?? 'error');
      try {
        for (let i = 0; i < 100; i++) {
          const [waiting] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (waiting.n > 0) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await db.sql`UPDATE runtime_switches SET enabled = false WHERE key = 'store_crates'`;
      } finally {
        release();
        await locker;
      }
      try {
        expect(await pending).toBe('feature_disabled');
      } finally {
        await db.sql`UPDATE runtime_switches SET enabled = true WHERE key = 'store_crates'`;
        resetCrateSwitchCacheForTests();
      }
      expect((await db.sql`SELECT 1 FROM store_crate_intents WHERE user_id = ${me}`).length).toBe(0);
    });

    it('a pending intent for a retired crate is settled refused on any open (replay-only, switch off), never charged', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await db.sql`INSERT INTO store_crate_intents (request_id, user_id, crate_id, version) VALUES (${requestId}, ${me}, 'zzretired', 1)`;
      expect((await cratesService.listPending(me)).pending.map((p) => p.crateId)).toEqual(['zzretired']);
      await withSwitchOff(async () => {
        await expect(cratesService.openCrate(me, 'zzretired', { requestId, version: 1, replayOnly: true, requestCountry: rc(null) }))
          .rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable', details: { intent: 'refused' } });
      });
      expect(await intentRow(requestId)).toMatchObject({ status: 'refused', refusal_code: 'item_unavailable' });
      expect((await cratesService.listPending(me)).pending).toEqual([]);
      expect((await wallet(me)).coins).toBe(1000);
    });

    it('flag off: intent and pending are feature_disabled', async () => {
      const me = await user(1000);
      config.SEASON3_CRATES_ENABLED = false;
      try {
        await expect(intent(me)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
        await expect(cratesService.listPending(me)).rejects.toMatchObject({ statusCode: 404, code: 'feature_disabled' });
      } finally {
        config.SEASON3_CRATES_ENABLED = true;
      }
    });
  });

  describe('audit log', () => {
    // store_transaction_logs.metadata is written as a JSON string scalar by the shared repo insert (all reasons).
    const meta = (m: unknown) => (typeof m === 'string' ? JSON.parse(m) : m);
    it('records the spendable-wallet movement; gross duplicate coins and the debt share in metadata', async () => {
      const me = await user(300, { debtMinor: 25_050 });
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${me}, ${pebble}, 1)`;
      const before = await wallet(me);
      await open(me);
      const after = await wallet(me);
      const [log] = await db.sql<Array<{ coins_delta: number; coins_delta_minor: string; metadata: Record<string, unknown> }>>`
        SELECT coins_delta, coins_delta_minor, metadata FROM store_transaction_logs WHERE user_id = ${me} AND reason = 'crate_open'`;
      expect(Number(log.coins_delta_minor)).toBe((after.coins - before.coins) * 100);
      expect(Number(log.coins_delta_minor)).toBe(-30_000);
      expect(log.coins_delta).toBe(-300);
      expect(meta(log.metadata)).toMatchObject({ duplicate: true, coinsSpent: 300, duplicateCoins: 100, coinsBack: 0, coinsToDebt: 100 });
    });

    it('a partly absorbed payout: the log moves by exactly what reached the wallet', async () => {
      const me = await user(300, { debtMinor: 5_000 });
      await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${me}, ${pebble}, 1)`;
      await open(me);
      const [log] = await db.sql<Array<{ coins_delta_minor: string; metadata: Record<string, unknown> }>>`
        SELECT coins_delta_minor, metadata FROM store_transaction_logs WHERE user_id = ${me} AND reason = 'crate_open'`;
      expect(Number(log.coins_delta_minor)).toBe(-25_000);
      expect(meta(log.metadata)).toMatchObject({ duplicateCoins: 100, coinsBack: 50, coinsToDebt: 50 });
    });
  });

  describe('history', () => {
    it('newest first, own receipts only, limited, from snapshots', async () => {
      const me = await user(2000, { debtMinor: 5_000 });
      const other = await user(1000);
      await open(other);
      await open(me);
      await open(me);
      await open(me);
      const all = await cratesService.listHistory(me, 20);
      crateHistoryResponseSchema.parse(all);
      expect(all.opens).toHaveLength(3);
      expect(all.opens.map((o) => o.duplicate)).toEqual([true, true, false]);
      expect(all.opens[1]).toMatchObject({ coinsBack: 50, coinsToDebt: 50, coinsSpent: 300, crateId: 'zztest', version: 3 });
      expect(all.opens[0]).toMatchObject({ coinsBack: 100, coinsToDebt: 0 });
      expect(all.opens[2]!.prize).toMatchObject({ rarity: 'common', slot: 'ball' });
      const times = all.opens.map((o) => Date.parse(o.openedAt));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect((await cratesService.listHistory(me, 2)).opens).toHaveLength(2);
      for (const o of all.opens) crateReceiptSchema.omit({ replayed: true }).parse(o);
    });
  });
});
