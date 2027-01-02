import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with the full schema and the store catalogue, e.g.
 *   ALL_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 */
const HOLDER = vi.hoisted(() => {
  const id = 'b2222222-2222-4222-8222-222222222222';
  process.env.ALL_ITEMS_USER_IDS = id;
  return id;
});
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ALL_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { config } = await import('../../src/core/config.js');
const { giveAllItems, holdsAllItems } = await import('../../src/modules/store/all-items.js');
const { auctionPackEntitlementsRepo, usableAuctionPacks } = await import('../../src/modules/auction/v2/auction2.pack-access.js');

describe.skipIf(!url)('A test account that holds everything on sale', () => {
  const other = randomUUID();
  const slugs = { off: `ai-off-${other.slice(0, 8)}`, earned: `ai-earn-${other.slice(0, 8)}`, late: `ai-late-${other.slice(0, 8)}` };
  const product = (slug: string, active: boolean, metadata: Record<string, unknown>) => db.sql`
    INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
    VALUES (${slug}, 'cosmetic', '{"en":"x"}', '{"en":"x"}', 100, 'coins', ${db.sql.json(metadata as never)}, ${active}, 9999)`;
  const held = async (userId: string) => new Map((await db.sql<Array<{ slug: string; quantity: number }>>`
    SELECT p.slug, ui.quantity FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id WHERE ui.user_id = ${userId}`).map((row) => [row.slug, row.quantity]));

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 2, onnotice: () => undefined });
    config.REAL_MONEY_ENABLED = true;
    config.AUCTION_PACKS_PAID = true;
    for (const id of [HOLDER, other]) await db.sql`INSERT INTO users (id, nickname) VALUES (${id}, ${`ai-${id.slice(0, 8)}`})`;
    await product(slugs.off, false, { game: 'profile', slot: 'frame', itemId: slugs.off });
    await product(slugs.earned, true, { game: 'profile', slot: 'frame', itemId: slugs.earned, acquire: 'earn' });
  });
  afterAll(async () => {
    config.REAL_MONEY_ENABLED = false;
    config.AUCTION_PACKS_PAID = false;
    await db.sql`DELETE FROM users WHERE id = ANY(${[HOLDER, other]}::uuid[])`;
    await db.sql`DELETE FROM store_products WHERE slug = ANY(${Object.values(slugs)}::text[])`;
    await db.sql.end();
  });

  it('is given each item on sale once, and nothing earned or off sale; a repeat adds only what is new', async () => {
    const sale = await db.sql<Array<{ slug: string }>>`
      SELECT slug FROM store_products WHERE is_active AND type IN ('avatar', 'cosmetic')
        AND COALESCE(metadata->>'acquire', 'buy') <> 'earn' AND NOT metadata @> '{"rewardOnly":true}'`;
    expect(sale.length).toBeGreaterThan(50);
    expect(await giveAllItems()).toBe(sale.length);
    const mine = await held(HOLDER);
    expect([...mine.keys()].sort()).toEqual(sale.map((row) => row.slug).sort());
    expect(new Set(mine.values())).toEqual(new Set([1]));
    expect(await giveAllItems()).toBe(0);
    await product(slugs.late, true, { game: 'profile', slot: 'frame', itemId: slugs.late });
    expect(await giveAllItems()).toBe(1);
    expect((await held(HOLDER)).has(slugs.late)).toBe(true);
  });

  it('writes no purchase and gives nobody else anything', async () => {
    expect(await held(other)).toEqual(new Map());
    const [row] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM store_purchases WHERE user_id = ${HOLDER}`;
    expect(row.n).toBe(0);
    expect(holdsAllItems(other)).toBe(false);
  });

  it('holds every Auction pack, and is not sold one', async () => {
    const packs = (await db.sql<Array<{ slug: string }>>`SELECT slug FROM auction_packs WHERE status = 'active'`).map((row) => row.slug);
    expect(packs.length).toBeGreaterThan(1);
    const paid = packs.find((slug) => !config.AUCTION_FREE_PACKS.includes(slug))!;
    expect((await usableAuctionPacks(HOLDER))(paid)).toBe(true);
    expect((await usableAuctionPacks(other))(paid)).toBe(false);
    const { held: open, notForSale } = await auctionPackEntitlementsRepo.packStatesOf(HOLDER);
    expect([...open].sort()).toEqual([...packs].sort());
    expect(notForSale).toEqual(open);
  });
});
