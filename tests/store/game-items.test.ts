import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({
  sql: { begin: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})) },
}));

vi.mock('../../src/modules/store/store.repo.js', () => ({
  storeRepo: {
    listActiveProducts: vi.fn(),
    listInventoryWithProducts: vi.fn(),
    getProductBySlugInTx: vi.fn(),
    getWalletForUpdateInTx: vi.fn(),
    findPurchaseReceiptInTx: vi.fn(),
    insertTransactionLog: vi.fn(),
  },
}));

const { config } = await import('../../src/core/config.js');
const { storeRepo } = await import('../../src/modules/store/store.repo.js');
const { storeService } = await import('../../src/modules/store/store.service.js');

const product = (slug: string, type: string, metadata: unknown) => ({
  id: `00000000-0000-4000-8000-${slug.length.toString().padStart(12, '0')}`,
  slug,
  type,
  name: { en: slug },
  description: {},
  price_cents: 250,
  currency: 'coins',
  metadata,
  is_active: true,
  sort_order: 1,
  created_at: '2026-11-27T00:00:00.000Z',
});

const ROWS = [
  product('coin_pack_100', 'coin_pack', { coins: 100 }),
  product('mystery_box', 'mystery', { anything: true }),
  product('zm_celebration_samba', 'cosmetic', { game: 'zone_match', slot: 'celebration', itemId: 'samba', rarity: 'rare' }),
  product('zm_celebration_broken', 'cosmetic', { game: 'zone_match', slot: 'celebration', itemId: '<b>', rarity: 'rare' }),
  product('zm_helpline_fifty', 'helpline', { game: 'zone_match', helplineId: 'fifty' }),
  product('zm_pack_starter', 'helpline_pack', { game: 'zone_match', packId: 'starter', contents: { fifty: 2 } }),
];

const inventoryRow = (row: ReturnType<typeof product>) => ({
  inventory_id: row.id,
  user_id: 'u',
  product_id: row.id,
  quantity: 2,
  acquired_at: '2026-11-27T00:00:00.000Z',
  product_slug: row.slug,
  product_type: row.type,
  product_name: row.name,
  product_description: row.description,
  product_metadata: row.metadata,
});

describe('store readers with game items and unknown types', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (storeRepo.listActiveProducts as Mock).mockResolvedValue(ROWS);
    (storeRepo.listInventoryWithProducts as Mock).mockResolvedValue(ROWS.map(inventoryRow));
  });
  afterEach(() => { config.SEASON3_ITEMS_ENABLED = false; });

  it('switch off: lists the legacy products only, skipping unknown types instead of failing', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    expect((await storeService.listProducts()).items.map((p) => p.slug)).toEqual(['coin_pack_100']);
    expect((await storeService.getInventory('u')).items.map((p) => p.slug)).toEqual(['coin_pack_100']);
  });

  it('switch on: adds valid game items, still skipping unknown types and malformed game items', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    // Season 3 sells its own coin packs: the legacy ones leave the catalogue (an owned row still reads).
    expect((await storeService.listProducts()).items.map((p) => p.slug)).toEqual(['zm_celebration_samba']);
    expect((await storeService.getInventory('u')).items.map((p) => p.slug)).toEqual(['coin_pack_100', 'zm_celebration_samba']);
  });

  it('keeps the legacy types strict: a malformed legacy row still fails loudly', async () => {
    (storeRepo.listActiveProducts as Mock).mockResolvedValue([product('coin_pack_bad', 'coin_pack', { coins: -1 })]);
    await expect(storeService.listProducts()).rejects.toMatchObject({ statusCode: 500 });
  });
});

describe('coin purchases of game items', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (storeRepo.getProductBySlugInTx as Mock).mockResolvedValue(ROWS[2]);
    (storeRepo.getWalletForUpdateInTx as Mock).mockResolvedValue({ coins: 1000, coin_fraction_minor: 0, tickets: 0, tickets_refill_started_at: null });
    (storeRepo.findPurchaseReceiptInTx as Mock).mockResolvedValue(null);
  });
  afterEach(() => { config.SEASON3_ITEMS_ENABLED = false; });

  it('switch off: a game item is not for sale (404)', async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    await expect(storeService.purchaseWithCoins('u', 'zm_celebration_samba', { requestId: '6f1c4f9e-6a0e-4b8b-9a51-0d6c8f1d2e3a' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('switch on: a game item needs a purchase intent id (400)', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    await expect(storeService.purchaseWithCoins('u', 'zm_celebration_samba')).rejects.toMatchObject({ statusCode: 400 });
  });

  it.each(ROWS.filter((row) => row.type.startsWith('helpline')))('refuses retired $slug even when still active', async (row) => {
    config.SEASON3_ITEMS_ENABLED = true;
    (storeRepo.getProductBySlugInTx as Mock).mockResolvedValue(row);
    await expect(storeService.purchaseWithCoins('u', row.slug, { requestId: '6f1c4f9e-6a0e-4b8b-9a51-0d6c8f1d2e3a' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('the product list for many visitors', () => {
  afterEach(() => { config.SEASON3_ITEMS_ENABLED = false; });

  it('shows a changed product at once, and one visitor cannot change what the next one gets', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    const row = ROWS[2]!;
    (storeRepo.listActiveProducts as Mock).mockResolvedValue([row]);
    const first = (await storeService.listProducts()).items[0]!;
    first.priceCents = -1;
    expect(() => { first.name.en = 'Broken'; }).toThrow();
    expect((await storeService.listProducts()).items[0]!.priceCents).toBe(row.price_cents);
    (storeRepo.listActiveProducts as Mock).mockResolvedValue([{ ...row, price_cents: 777, name: { en: 'Renamed' } }]);
    expect((await storeService.listProducts()).items[0]).toMatchObject({ priceCents: 777, name: { en: 'Renamed' } });
  });

  it('nothing inside a listed product can be changed, however deep', async () => {
    config.SEASON3_ITEMS_ENABLED = true;
    (storeRepo.listActiveProducts as Mock).mockResolvedValue([product('s3_chest_zorblax', 'chest', { season: 3, chestId: 'starter', coins: 500, reducedPriceCents: 199, contents: [{ slug: 'zorblax_ball', quantity: 1 }] })]);
    const item = (await storeService.listProducts(new Set(['s3_chest_zorblax']))).items[0]!;
    expect(item.metadata).toMatchObject({ contents: [{ slug: 'zorblax_ball' }] });
    const open: string[] = [];
    const look = (value: unknown, path: string): void => {
      if (typeof value !== 'object' || value === null) return;
      if (!Object.isFrozen(value)) open.push(path);
      for (const [key, inside] of Object.entries(value)) look(inside, `${path}.${key}`);
    };
    look(item.metadata, 'metadata');
    expect(open).toEqual([]);
  });
});
