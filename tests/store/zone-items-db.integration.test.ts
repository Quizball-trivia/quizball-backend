import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with the full schema and the Quiz Match catalogue (schema-only copy of the local DB plus its
 * store_products rows, Quiz Match items active), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { storeRepo } = await import('../../src/modules/store/store.repo.js');
const { zoneItemsService } = await import('../../src/modules/zone-items/zone-items.service.js');

type Sql = ReturnType<typeof postgres>;

describe.skipIf(!url)('Quiz Match items on real Postgres', () => {
  beforeAll(() => {
    db.sql = postgres(url!, { max: 8, onnotice: () => undefined });
    config.SEASON3_ITEMS_ENABLED = true;
  });
  afterEach(() => { config.SEASON3_ITEMS_ENABLED = true; });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    await db.sql?.end();
  });

  const user = async (coins = 10_000) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, coins) VALUES (${randomUUID()}, ${`zi-${randomUUID().slice(0, 8)}`}, ${coins}) RETURNING id`;
    return row.id;
  };
  const coins = async (userId: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${userId}`)[0].coins;
  const qty = async (userId: string, slug: string) => {
    const [row] = await db.sql<Array<{ quantity: number }>>`
      SELECT ui.quantity FROM user_inventory ui JOIN store_products sp ON sp.id = ui.product_id
      WHERE ui.user_id = ${userId} AND sp.slug = ${slug}`;
    return row?.quantity ?? 0;
  };
  const purchases = async (userId: string) =>
    Number((await db.sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM store_purchases WHERE user_id = ${userId}`)[0].n);
  const productId = async (slug: string) => (await db.sql<Array<{ id: string }>>`SELECT id FROM store_products WHERE slug = ${slug}`)[0].id;
  const grant = async (userId: string, slug: string, quantity = 1) =>
    db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${userId}, ${await productId(slug)}, ${quantity})`;
  const buy = (userId: string, slug: string, requestId: string = randomUUID()) =>
    storeService.purchaseWithCoins(userId, slug, { requestId });
  async function withInactive<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    await db.sql`UPDATE store_products SET is_active = false WHERE slug = ${slug}`;
    try { return await fn(); } finally { await db.sql`UPDATE store_products SET is_active = true WHERE slug = ${slug}`; }
  }
  const match = async (hostId: string) => {
    const [lobby] = await db.sql<Array<{ id: string }>>`
      INSERT INTO lobbies (mode, host_user_id, status, game_mode, room_game) VALUES ('ranked', ${hostId}, 'closed', 'room_game', 'zone_match') RETURNING id`;
    const [m] = await db.sql<Array<{ id: string }>>`
      INSERT INTO room_matches (game, engine_version, lobby_id, status, state, phase_deadline_at)
      VALUES ('zone_match', 4, ${lobby.id}, 'active', ${db.sql.json({})}, ${new Date(Date.now() + 60_000)}) RETURNING id`;
    return m.id;
  };

  describe('purchases', () => {
    it('buys a helpline: debits its price, +1 in the inventory, a receipt with the intent', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const result = await buy(me, 'zm_helpline_fifty', requestId);
      expect(result.receipt).toMatchObject({ requestId, productSlug: 'zm_helpline_fifty', coinsSpent: 250, granted: { zm_helpline_fifty: 1 }, replayed: false });
      expect(result.wallet.coins).toBe(750);
      expect(await coins(me)).toBe(750);
      expect(await qty(me, 'zm_helpline_fifty')).toBe(1);
    });

    it('replays a retried intent: same receipt, charged once, even after the item went off sale', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await buy(me, 'zm_helpline_second', requestId);
      const replay = await withInactive('zm_helpline_second', () => buy(me, 'zm_helpline_second', requestId));
      expect(replay.receipt).toEqual({ ...first.receipt, replayed: true });
      expect(await coins(me)).toBe(700);
      expect(await qty(me, 'zm_helpline_second')).toBe(1);
      expect(await purchases(me)).toBe(1);
    });

    it('concurrent retries of one intent charge once', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const results = await Promise.all([1, 2, 3].map(() => buy(me, 'zm_helpline_swap', requestId)));
      expect(results.filter((r) => !r.receipt!.replayed)).toHaveLength(1);
      expect(new Set(results.map((r) => r.receipt!.purchaseId)).size).toBe(1);
      expect(await coins(me)).toBe(800);
      expect(await qty(me, 'zm_helpline_swap')).toBe(1);
    });

    it('refuses an intent id reused for another item (409), before any other check', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      await buy(me, 'zm_helpline_fans', requestId);
      await expect(buy(me, 'zm_helpline_fog', requestId)).rejects.toMatchObject({ statusCode: 409, code: 'request_id_reused' });
      await expect(buy(me, 'zm_cel_siu', requestId)).rejects.toMatchObject({ statusCode: 409, code: 'request_id_reused' });
      expect(await coins(me)).toBe(800);
    });

    it('requires an intent id for game items', async () => {
      const me = await user(1000);
      await expect(storeService.purchaseWithCoins(me, 'zm_helpline_fifty')).rejects.toMatchObject({ statusCode: 400 });
      expect(await coins(me)).toBe(1000);
    });

    it('refuses when the coins are short: nothing charged or granted', async () => {
      const me = await user(200);
      await expect(buy(me, 'zm_helpline_second')).rejects.toMatchObject({ statusCode: 400 });
      expect(await coins(me)).toBe(200);
      expect(await qty(me, 'zm_helpline_second')).toBe(0);
      expect(await purchases(me)).toBe(0);
    });

    it('a pack grants all of its helplines in one purchase', async () => {
      const me = await user(5000);
      const result = await buy(me, 'zm_pack_mind_games');
      expect(result.receipt!.granted).toEqual({ zm_helpline_noise: 3, zm_helpline_shuffle: 3, zm_helpline_fog: 3 });
      expect(await coins(me)).toBe(3200);
      expect(await qty(me, 'zm_helpline_noise')).toBe(3);
      expect(await qty(me, 'zm_helpline_fog')).toBe(3);
    });

    it('a pack with an off-sale helpline sells nothing (all-or-nothing)', async () => {
      const me = await user(5000);
      await expect(withInactive('zm_helpline_fog', () => buy(me, 'zm_pack_mind_games')))
        .rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
      expect(await coins(me)).toBe(5000);
      expect(await qty(me, 'zm_helpline_noise')).toBe(0);
      expect(await purchases(me)).toBe(0);
    });

    it('a cosmetic is bought once: a second purchase is refused as already owned', async () => {
      const me = await user(10_000);
      await buy(me, 'zm_cel_heart');
      await expect(buy(me, 'zm_cel_heart')).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
      expect(await coins(me)).toBe(8500);
      expect(await qty(me, 'zm_cel_heart')).toBe(1);
    });

    it('concurrent purchases of one cosmetic (different intents): exactly one wins', async () => {
      const me = await user(10_000);
      const results = await Promise.allSettled([1, 2, 3, 4].map(() => buy(me, 'zm_ball_leather')));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results.filter((x): x is PromiseRejectedResult => x.status === 'rejected')) {
        expect(r.reason).toMatchObject({ code: 'already_owned' });
      }
      expect(await coins(me)).toBe(5000);
      expect(await qty(me, 'zm_ball_leather')).toBe(1);
    });

    it('a bundle costs 25 % off the items not owned yet and grants only those; the quote agrees', async () => {
      const me = await user(10_000);
      await grant(me, 'zm_cel_heart');
      const quote = await storeService.quoteGameItem(me, 'zm_bundle_party_moves');
      expect(quote).toMatchObject({ price: 2250, worth: 3000, owned: false });
      const result = await buy(me, 'zm_bundle_party_moves');
      expect(result.receipt).toMatchObject({ coinsSpent: 2250, granted: { zm_cel_aeroplane: 1, zm_cel_shaka: 1 } });
      expect(await coins(me)).toBe(7750);
      expect(await qty(me, 'zm_cel_heart')).toBe(1);
      expect(await storeService.quoteGameItem(me, 'zm_bundle_party_moves')).toMatchObject({ owned: true, price: 0 });
      await expect(buy(me, 'zm_bundle_party_moves')).rejects.toMatchObject({ code: 'already_owned' });
    });

    it('Vintage Classics: the four famous-ball items, 16,500 at 25 % off = 12,375 with nothing owned', async () => {
      const [row] = await db.sql<Array<{ price_cents: number; metadata: { items: string[]; discountPercent: number } }>>`
        SELECT price_cents, metadata FROM store_products WHERE slug = 'zm_bundle_vintage_classics'`;
      expect(row.price_cents).toBe(12_375);
      expect(row.metadata.items).toEqual(['zm_ball_leather', 'zm_ball_zigzag54', 'zm_ball_amber66', 'zm_ball_white74']);
      expect(row.metadata.discountPercent).toBe(25);
      const me = await user(20_000);
      expect(await storeService.quoteGameItem(me, 'zm_bundle_vintage_classics')).toMatchObject({ price: 12_375, worth: 16_500, owned: false });
    });

    it('Vintage Classics: the famous-ball bundle skips the leather ball you own', async () => {
      const me = await user(20_000);
      await grant(me, 'zm_ball_leather');
      expect(await storeService.quoteGameItem(me, 'zm_bundle_vintage_classics')).toMatchObject({ price: 8625, worth: 11_500, owned: false });
      const result = await buy(me, 'zm_bundle_vintage_classics');
      expect(result.receipt).toMatchObject({ coinsSpent: 8625, granted: { zm_ball_zigzag54: 1, zm_ball_amber66: 1, zm_ball_white74: 1 } });
      expect(await qty(me, 'zm_ball_leather')).toBe(1);
      expect(await coins(me)).toBe(11_375);
    });

    it('refuses to charge above maxPrice (409 price_changed), charging nothing', async () => {
      const me = await user(10_000);
      await expect(storeService.purchaseWithCoins(me, 'zm_bundle_party_moves', { requestId: randomUUID(), maxPrice: 3000 }))
        .rejects.toMatchObject({ statusCode: 409, code: 'price_changed', details: { price: 3375 } });
      expect(await coins(me)).toBe(10_000);
      await storeService.purchaseWithCoins(me, 'zm_bundle_party_moves', { requestId: randomUUID(), maxPrice: 3375 });
      expect(await coins(me)).toBe(6625);
    });

    it('a replay returns the purchase-time slug after a rename, and accepts the id in any case', async () => {
      const me = await user(1000);
      const requestId = randomUUID();
      const first = await storeService.purchaseWithCoins(me, 'zm_helpline_freeze', { requestId: requestId.toUpperCase() });
      expect(first.receipt!.requestId).toBe(requestId);
      await db.sql`UPDATE store_products SET slug = 'zm_helpline_freeze_renamed' WHERE slug = 'zm_helpline_freeze'`;
      try {
        const replay = await buy(me, 'zm_helpline_freeze', requestId);
        expect(replay.receipt).toEqual({ ...first.receipt, replayed: true });
      } finally {
        await db.sql`UPDATE store_products SET slug = 'zm_helpline_freeze' WHERE slug = 'zm_helpline_freeze_renamed'`;
      }
      expect(await coins(me)).toBe(800);
    });

    it('legacy types ignore requestId (no receipt, no intent stored): intents are a game-item contract', async () => {
      const me = await user(10_000);
      const requestId = randomUUID();
      const result = await storeService.purchaseWithCoins(me, 'chance_card_5050', { requestId });
      expect(result.receipt).toBeUndefined();
      const [row] = await db.sql`SELECT request_id FROM store_purchases WHERE user_id = ${me}`;
      expect(row.request_id).toBeNull();
    });

    it('a bundle with an off-sale item sells nothing', async () => {
      const me = await user(20_000);
      await expect(withInactive('zm_ball_aztec86', () => buy(me, 'zm_bundle_world_classics')))
        .rejects.toMatchObject({ code: 'item_unavailable' });
      expect(await coins(me)).toBe(20_000);
    });
  });

  describe('switch off (SEASON3_ITEMS_ENABLED=false)', () => {
    it('hides game items from the catalogue and the inventory, refuses purchases, gift and loadout writes', async () => {
      const me = await user(5000);
      await grant(me, 'zm_helpline_fifty', 2);
      config.SEASON3_ITEMS_ENABLED = false;
      const listed = await storeService.listProducts();
      expect(listed.items.some((p) => p.slug.startsWith('zm_'))).toBe(false);
      expect(listed.items.length).toBeGreaterThan(0);
      expect((await storeService.getInventory(me)).items).toEqual([]);
      await expect(buy(me, 'zm_helpline_fifty')).rejects.toMatchObject({ statusCode: 404 });
      await expect(zoneItemsService.setLoadout(me, { ball: 'classic' })).rejects.toMatchObject({ statusCode: 403, code: 'feature_disabled' });
      const locker = await zoneItemsService.getLocker(me);
      expect(locker).toMatchObject({ enabled: false, starterGiftGranted: false });
      expect(locker.helplines.fifty).toBe(2);
      expect(locker.helplines.swap).toBe(0);
      expect(await coins(me)).toBe(5000);
    });

    it('with the switch on, the catalogue lists the active game items next to the legacy ones', async () => {
      // Coin packs are sold for money: listed only under the cash switch (REAL_MONEY_ENABLED, off here; on: the
      // real-money suite).
      config.REAL_MONEY_ENABLED = false;
      const listed = await storeService.listProducts();
      expect(listed.items.find((p) => p.slug === 'zm_pack_starter')).toMatchObject({ type: 'helpline_pack', priceCents: 1500 });
      expect(listed.items.some((p) => p.type === 'coin_pack')).toBe(false);
      expect(listed.items.some((p) => p.type === 'avatar')).toBe(true);
      const off = await withInactive('zm_pack_starter', () => storeService.listProducts());
      expect(off.items.some((p) => p.slug === 'zm_pack_starter')).toBe(false);
    });
  });

  describe('consume + spends', () => {
    it('consumes: decrements, deletes the last unit, false when none', async () => {
      const me = await user();
      await grant(me, 'zm_helpline_freeze', 2);
      const id = await productId('zm_helpline_freeze');
      const consume = () => db.sql.begin((tx) => storeRepo.consumeInventoryItemInTx(tx, me, id));
      expect(await consume()).toBe(true);
      expect(await qty(me, 'zm_helpline_freeze')).toBe(1);
      expect(await consume()).toBe(true);
      expect(await qty(me, 'zm_helpline_freeze')).toBe(0);
      expect(await consume()).toBe(false);
    });

    it('concurrent consumes of the last unit: exactly one wins', async () => {
      const me = await user();
      await grant(me, 'zm_helpline_noise', 1);
      const id = await productId('zm_helpline_noise');
      const results = await Promise.all([1, 2, 3].map(() => db.sql.begin((tx) => storeRepo.consumeInventoryItemInTx(tx, me, id))));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await qty(me, 'zm_helpline_noise')).toBe(0);
    });

    it('a rolled-back command keeps the item and leaves no spend', async () => {
      const me = await user();
      const matchId = await match(me);
      await grant(me, 'zm_helpline_fog', 1);
      await expect(db.sql.begin(async (tx) => {
        expect(await zoneItemsService.spendHelplineInTx(tx as never, { matchId, userId: me, commandId: randomUUID(), helplineId: 'fog' })).toBe(true);
        throw new Error('crash after the delete');
      })).rejects.toThrow('crash after the delete');
      expect(await qty(me, 'zm_helpline_fog')).toBe(1);
      expect((await db.sql`SELECT 1 FROM zone_item_spends WHERE match_id = ${matchId}`).length).toBe(0);
    });

    it('spends are restored exactly once, also under concurrent cancellation', async () => {
      const me = await user();
      const rival = await user();
      const matchId = await match(me);
      await grant(me, 'zm_helpline_fifty', 1);
      await grant(me, 'zm_helpline_swap', 2);
      await grant(rival, 'zm_helpline_swap', 1);
      const spend = (userId: string, helplineId: 'fifty' | 'swap') =>
        db.sql.begin((tx) => zoneItemsService.spendHelplineInTx(tx as never, { matchId, userId, commandId: randomUUID(), helplineId }));
      expect(await spend(me, 'fifty')).toBe(true);
      expect(await spend(me, 'swap')).toBe(true);
      expect(await spend(rival, 'swap')).toBe(true);
      expect(await spend(rival, 'swap')).toBe(false);
      expect(await qty(me, 'zm_helpline_fifty')).toBe(0);

      const restores = await Promise.all([1, 2, 3].map(() => db.sql.begin((tx) => zoneItemsService.restoreSpendsForMatchInTx(tx as never, matchId))));
      expect(restores.map((r) => r.length).sort()).toEqual([0, 0, 3]);
      expect(await qty(me, 'zm_helpline_fifty')).toBe(1);
      expect(await qty(me, 'zm_helpline_swap')).toBe(2);
      expect(await qty(rival, 'zm_helpline_swap')).toBe(1);
      expect(await db.sql.begin((tx) => zoneItemsService.restoreSpendsForMatchInTx(tx as never, matchId))).toEqual([]);
      expect(await qty(me, 'zm_helpline_fifty')).toBe(1);
    });
  });

  describe('lock order', () => {
    it('buying and spending the same helpline at once never deadlocks', async () => {
      const me = await user(100_000);
      const matchId = await match(me);
      await grant(me, 'zm_helpline_shuffle', 20);
      for (let round = 0; round < 10; round++) {
        await Promise.all([
          buy(me, 'zm_pack_mind_games'),
          db.sql.begin((tx) => zoneItemsService.spendHelplineInTx(tx as never, { matchId, userId: me, commandId: randomUUID(), helplineId: 'shuffle' })),
          db.sql.begin((tx) => zoneItemsService.restoreSpendsForMatchInTx(tx as never, matchId)),
        ]);
      }
      expect(await qty(me, 'zm_helpline_shuffle')).toBeGreaterThan(20);
    });
  });

  describe('locker + loadout', () => {
    it('grants the starter helplines once, also when the first reads race', async () => {
      const me = await user();
      const lockers = await Promise.all([1, 2, 3, 4, 5].map(() => zoneItemsService.getLocker(me)));
      expect(lockers.filter((l) => l.starterGiftGranted)).toHaveLength(1);
      const locker = await zoneItemsService.getLocker(me);
      expect(locker.starterGiftGranted).toBe(false);
      expect(locker.helplines).toMatchObject({ fifty: 1, swap: 1, fans: 1, fog: 0, second: 0 });
    });

    it('skips the gift (and retries later) while a starter helpline is off sale', async () => {
      const me = await user();
      const first = await withInactive('zm_helpline_fans', () => zoneItemsService.getLocker(me));
      expect(first.starterGiftGranted).toBe(false);
      expect(first.helplines.fifty).toBe(0);
      const second = await zoneItemsService.getLocker(me);
      expect(second.starterGiftGranted).toBe(true);
      expect(second.helplines).toMatchObject({ fifty: 1, swap: 1, fans: 1 });
    });

    it('only displays a selected ball while that player owns it', async () => {
      const { profileFlairService, portraitBalls } = await import('../../src/modules/badges/badges.flair.js');
      const me = await user();
      const other = await user();
      await grant(me, 'zm_ball_leather');
      expect((await profileFlairService.forUser(me)).ball).toBeUndefined();
      await zoneItemsService.setLoadout(me, { ball: 'leather' });
      const players = await profileFlairService.forUsers([me, other]);
      expect(players.get(me)?.ball).toBe('leather');
      expect(players.get(other)?.ball).toBeUndefined();
      expect(await portraitBalls([me, other, 'guest'])).toEqual(new Map([[me, 'leather']]));
      await db.sql`DELETE FROM user_inventory WHERE user_id = ${me}`;
      expect((await profileFlairService.forUser(me)).ball).toBeUndefined();
      expect(await portraitBalls([me])).toEqual(new Map());
    });

    it('puts the bought ball, celebration and tifo a player equips and owns on a 3D set; bots a fixed set', async () => {
      const { stageItems, botStageItems } = await import('../../src/modules/badges/badges.flair.js');
      const me = await user();
      const free = await user();
      const [bot] = await db.sql<Array<{ id: string }>>`
        INSERT INTO users (id, nickname, is_ai, ai_kind) VALUES (${randomUUID()}, ${`zi-bot-${randomUUID().slice(0, 8)}`}, true, 'persistent') RETURNING id`;
      const [guest] = await db.sql<Array<{ id: string }>>`
        INSERT INTO users (id, nickname, is_guest) VALUES (${randomUUID()}, ${`zi-guest-${randomUUID().slice(0, 8)}`}, true) RETURNING id`;
      await grant(me, 'zm_ball_leather');
      await grant(me, 'zm_cel_zen');
      await grant(me, 'zm_tifo_inferno');
      await zoneItemsService.setLoadout(me, { ball: 'leather', celebration: 'zen', tifo: 'inferno' });
      await zoneItemsService.setLoadout(free, { celebration: 'classic' });
      const bots = botStageItems(bot.id);
      expect(await stageItems([me, free, bot.id, guest.id, 'not-a-uuid'])).toEqual(new Map([
        [me, { ball: 'leather', celebration: 'zen', tifo: 'inferno' }],
        ...(Object.keys(bots).length ? [[bot.id, bots] as const] : []),
      ]));
      await db.sql`DELETE FROM user_inventory WHERE user_id = ${me} AND product_id = ${await productId('zm_cel_zen')}`;
      expect((await stageItems([me])).get(me)).toEqual({ ball: 'leather', tifo: 'inferno' });
      config.SEASON3_ITEMS_ENABLED = false;
      expect(await stageItems([me])).toEqual(new Map());
    });

    it('equips owned items and free defaults only; untouched slots keep their item', async () => {
      const me = await user();
      await grant(me, 'zm_ball_leather');
      await grant(me, 'zm_tifo_scarf_wall');
      await expect(zoneItemsService.setLoadout(me, { celebration: 'siu' })).rejects.toMatchObject({ statusCode: 400, code: 'not_owned' });
      await expect(zoneItemsService.setLoadout(me, { tifo: 'leather' })).rejects.toMatchObject({ code: 'not_owned' });
      let locker = await zoneItemsService.setLoadout(me, { ball: 'leather', tifo: 'scarf-wall' });
      expect(locker.equipped).toEqual({ celebration: 'classic', ball: 'leather', tifo: 'scarf-wall' });
      expect(locker.owned).toEqual({ celebration: [], ball: ['leather'], tifo: ['scarf-wall'] });
      locker = await zoneItemsService.setLoadout(me, { celebration: 'classic', tifo: null });
      expect(locker.equipped).toEqual({ celebration: 'classic', ball: 'leather', tifo: 'matchday-mix' });
      const [row] = await db.sql`SELECT celebration, ball, tifo FROM user_game_loadouts WHERE user_id = ${me}`;
      expect(row).toEqual({ celebration: null, ball: 'leather', tifo: null });
    });

    it('concurrent edits of different slots both stick (with and without a stored loadout)', async () => {
      for (const existing of [false, true]) {
        const me = await user();
        await grant(me, 'zm_ball_leather');
        await grant(me, 'zm_tifo_inferno');
        await grant(me, 'zm_cel_zen');
        if (existing) await zoneItemsService.setLoadout(me, { celebration: 'zen' });
        await Promise.all([zoneItemsService.setLoadout(me, { ball: 'leather' }), zoneItemsService.setLoadout(me, { tifo: 'inferno' })]);
        expect((await zoneItemsService.getLocker(me)).equipped).toEqual({ celebration: existing ? 'zen' : 'classic', ball: 'leather', tifo: 'inferno' });
      }
    });

    it('counts only canonical helplines (slug zm_helpline_<helplineId>)', async () => {
      const me = await user();
      const [bogus] = await db.sql<Array<{ id: string }>>`
        INSERT INTO store_products (slug, type, name, description, price_cents, currency, metadata, is_active, sort_order)
        VALUES (${`zm_helpline_bogus_${randomUUID().slice(0, 6)}`}, 'helpline', '{}', '{}', 100, 'coins', ${db.sql.json({ game: 'zone_match', helplineId: 'fog' })}, true, 9999)
        RETURNING id`;
      try {
        await db.sql`INSERT INTO user_inventory (user_id, product_id, quantity) VALUES (${me}, ${bogus.id}, 5)`;
        expect((await zoneItemsService.getLocker(me)).helplines.fog).toBe(0);
      } finally {
        await db.sql`DELETE FROM user_inventory WHERE product_id = ${bogus.id}`;
        await db.sql`DELETE FROM store_products WHERE id = ${bogus.id}`;
      }
    });

    it('shows the free default when an equipped item is no longer owned', async () => {
      const me = await user();
      await grant(me, 'zm_cel_dab');
      await zoneItemsService.setLoadout(me, { celebration: 'dab' });
      await db.sql`DELETE FROM user_inventory WHERE user_id = ${me}`;
      expect((await zoneItemsService.getLocker(me)).equipped.celebration).toBe('classic');
    });
  });
});
