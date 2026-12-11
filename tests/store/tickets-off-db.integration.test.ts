import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL (a schema clone with the store tables), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 * The ticket pack and the users are invented and removed afterwards.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
// The cancellation runs through the real no-contest service; only its match-state, cache, Redis and bot-reservation
// side effects are stubbed. Roster lookup, the refund and the wallet are real.
vi.mock('../../src/modules/matches/matches.repo.js', () => ({ matchesRepo: { setMatchStatePayload: vi.fn(), getMatch: vi.fn() } }));
vi.mock('../../src/modules/matches/matches.service.js', () => ({ matchesService: { abandonMatch: vi.fn() } }));
vi.mock('../../src/realtime/match-cache.js', () => ({ deleteMatchCache: vi.fn() }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => null }));
vi.mock('../../src/modules/synthetic-bots/reservation.service.js', () => ({ reservationService: { releaseIfSettled: vi.fn() } }));

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://skipped@127.0.0.1:1/skipped', { max: 4, onnotice: () => undefined });

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { finalizeRankedNoContest } = await import('../../src/realtime/services/ranked-no-contest.service.js');

describe.skipIf(!url)('Season 3 tickets off on real Postgres', () => {
  const users: string[] = [];
  const matches: string[] = [];
  const pack = { id: '', slug: `t9test_ticket_pack_${randomUUID().slice(0, 8)}` };
  const previous = { ticketsOff: config.SEASON3_TICKETS_OFF, items: config.SEASON3_ITEMS_ENABLED };

  beforeAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO store_products (slug, type, name, price_cents, currency, metadata, is_active)
      VALUES (${pack.slug}, 'ticket_pack', ${db.sql.json({ en: 'Test ticket' })}, 1000, 'coins', ${db.sql.json({ tickets: 1 })}, true)
      RETURNING id`;
    pack.id = row.id;
  });
  afterEach(() => {
    config.SEASON3_TICKETS_OFF = previous.ticketsOff;
  });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = previous.items;
    if (matches.length) await db.sql`DELETE FROM matches WHERE id = ANY(${matches}::uuid[])`;
    if (users.length) {
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM store_purchases WHERE user_id = ANY(${users}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (pack.id) await db.sql`DELETE FROM store_products WHERE id = ${pack.id}`;
    await db.sql?.end();
  });

  const user = async (tickets: number, coins = 5000) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, coins, tickets, updated_at)
      VALUES (${randomUUID()}, ${`t9-${randomUUID().slice(0, 8)}`}, ${coins}, ${tickets}, '2026-01-01T00:00:00Z')
      RETURNING id`;
    users.push(row.id);
    return row.id;
  };
  // xmin changes with any UPDATE of the row: equal xmin = no write at all.
  const row = async (id: string) =>
    (await db.sql<Array<{ coins: number; tickets: number; updated_at: Date; xmin: string }>>`
      SELECT coins, tickets, updated_at, xmin::text AS xmin FROM users WHERE id = ${id}`)[0];
  const purchases = async (id: string) =>
    Number((await db.sql<Array<{ n: string }>>`SELECT count(*) AS n FROM store_purchases WHERE user_id = ${id} AND status = 'completed'`)[0].n);

  describe('switch on', () => {
    it('consume and refund without a match leave every wallet row untouched', async () => {
      config.SEASON3_TICKETS_OFF = true;
      const empty = await user(0);
      const two = await user(2);
      const before = [await row(empty), await row(two)];
      await expect(storeService.consumeRankedTickets([empty, two])).resolves.toEqual({ wallets: {} });
      await expect(storeService.refundRankedTickets([empty, two])).resolves.toEqual({ wallets: {} });
      expect([await row(empty), await row(two)]).toEqual(before);
    });

    it('the wallet carries ticketsEnabled false and reads without writing', async () => {
      config.SEASON3_TICKETS_OFF = true;
      const me = await user(3, 1200);
      const before = await row(me);
      const wallet = await storeService.getWallet(me);
      expect(wallet).toMatchObject({ coins: 1200, tickets: 3, ticketsEnabled: false, ticketPurchaseCooldown: { canBuy: false } });
      expect(await row(me)).toEqual(before);
    });

    it('ticket packs are not listed and a coin purchase is refused: no charge, no tickets, no purchase', async () => {
      config.SEASON3_TICKETS_OFF = true;
      const { items } = await storeService.listProducts();
      expect(items.some((item) => item.type === 'ticket_pack')).toBe(false);

      const me = await user(1, 5000);
      await expect(storeService.purchaseWithCoins(me, pack.slug)).rejects.toMatchObject({ statusCode: 409, code: 'item_unavailable' });
      expect(await row(me)).toMatchObject({ coins: 5000, tickets: 1 });
      expect(await purchases(me)).toBe(0);
    });
  });

  describe('switch off (today)', () => {
    it('consume takes one ticket, refund gives it back, and the wallet keys are exactly today\'s', async () => {
      config.SEASON3_TICKETS_OFF = false;
      const me = await user(2);
      const consumed = await storeService.consumeRankedTickets([me]);
      expect(consumed?.wallets[me]?.tickets).toBe(1);
      expect((await row(me)).tickets).toBe(1);
      await storeService.refundRankedTickets([me]);
      expect((await row(me)).tickets).toBe(2);

      const wallet = await storeService.getWallet(me);
      expect(Object.keys(wallet).sort()).toEqual(['coins', 'ticketPurchaseCooldown', 'tickets']);
      expect(Object.keys(consumed!.wallets[me]!).sort()).toEqual(['coins', 'ticketPurchaseCooldown', 'tickets']);
    });

    it('a player with no ticket cannot start ranked', async () => {
      config.SEASON3_TICKETS_OFF = false;
      const empty = await user(0);
      await expect(storeService.consumeRankedTickets([empty])).resolves.toBeNull();
    });

    it('ticket packs are listed and sold for coins', async () => {
      config.SEASON3_TICKETS_OFF = false;
      const { items } = await storeService.listProducts();
      expect(items.some((item) => item.slug === pack.slug)).toBe(true);
      const me = await user(1, 5000);
      const { wallet } = await storeService.purchaseWithCoins(me, pack.slug);
      expect(wallet).toMatchObject({ coins: 4000, tickets: 2 });
      expect(Object.keys(wallet).sort()).toEqual(['coins', 'ticketPurchaseCooldown', 'tickets']);
      expect(await purchases(me)).toBe(1);
    });
  });

  describe('a ranked match taken through the real no-contest cancellation', () => {
    /** What draft-realtime does at match creation: consume the players' tickets, then create the match row. */
    async function createMatch(players: string[]): Promise<string> {
      expect(await storeService.consumeRankedTickets(players)).not.toBeNull();
      const [match] = await db.sql<Array<{ id: string }>>`
        INSERT INTO matches (mode, status, game_variant) VALUES ('ranked', 'active', 'ranked_sim') RETURNING id`;
      matches.push(match.id);
      return match.id;
    }
    const cancel = (matchId: string, players: string[]) =>
      finalizeRankedNoContest({ matchId, roster: players.map((user_id) => ({ user_id })), statePayload: {}, roundsPlayed: 1 });

    it('switch off: the ticket is taken and given back (today)', async () => {
      config.SEASON3_TICKETS_OFF = false;
      const a = await user(3);
      const b = await user(1);
      const matchId = await createMatch([a, b]);
      expect([(await row(a)).tickets, (await row(b)).tickets]).toEqual([2, 0]);
      await cancel(matchId, [a, b]);
      expect([(await row(a)).tickets, (await row(b)).tickets]).toEqual([3, 1]);
    });

    it('switch on: creation and cancellation write nothing to any player row', async () => {
      config.SEASON3_TICKETS_OFF = true;
      const a = await user(0);
      const b = await user(4);
      const before = [await row(a), await row(b)];
      const matchId = await createMatch([a, b]);
      await cancel(matchId, [a, b]);
      expect([await row(a), await row(b)]).toEqual(before);
    });

    it('charged before the switch went on, cancelled after: not refunded (documented launch rule)', async () => {
      config.SEASON3_TICKETS_OFF = false;
      const a = await user(3);
      const matchId = await createMatch([a]);
      config.SEASON3_TICKETS_OFF = true;
      const charged = await row(a);
      await cancel(matchId, [a]);
      expect(await row(a)).toEqual(charged);
      expect(charged.tickets).toBe(2);
    });

    it("rollback: created while on, cancelled after the switch is off again: today's refund, capped at 5", async () => {
      config.SEASON3_TICKETS_OFF = true;
      const a = await user(0);
      const full = await user(5);
      const matchId = await createMatch([a, full]);
      config.SEASON3_TICKETS_OFF = false;
      await cancel(matchId, [a, full]);
      expect([(await row(a)).tickets, (await row(full)).tickets]).toEqual([1, 5]);
    });
  });
});
