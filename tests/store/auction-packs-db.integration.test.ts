import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type Stripe from 'stripe';
import '../setup.js';

/**
 * Paid Auction packs (owner 2026-12-16) on real PostgreSQL with the store catalogue and the auction_pack migrations, e.g.
 *   AUCTION_PACKS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_apacks
 * Stripe is the shared fake.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/store/stripe.js', () => ({ stripe: { checkout: { sessions: {} } } }));
// The test database has no Auction 2.0 cards: which packs a room can play is set here.
const playable = vi.hoisted(() => ({ slugs: [] as string[] }));
vi.mock('../../src/modules/auction/v2/auction2-content.service.js', () => ({
  auction2ContentService: { listFriendlyPacks: async () => playable.slugs.map((slug) => ({ pack: { slug } })) },
}));

const url = process.env.AUCTION_PACKS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { realMoneyService, setRealMoneyStripeClientForTests } = await import('../../src/modules/store/real-money.service.js');
const { auctionPackCatalogue, auctionPackEntitlementsRepo, setAuctionPacksChangedListener, usableAuctionPacks } = await import('../../src/modules/auction/v2/auction2.pack-access.js');
const { fakeStripe } = await import('./helpers/fake-stripe.js');
const { realMoneyRepo } = await import('../../src/modules/store/real-money.repo.js');
const { reconcileStalePurchases } = await import('../../src/modules/store/real-money.reconcile.js');

const PAID = ['champions-league', 'premier-league', 'la-liga', 'serie-a', 'bundesliga', 'ligue-1', 'world-cup', 'georgians', 'argentinians', 'brazilians', 'british', 'germans', 'spaniards', 'turks'];

describe.skipIf(!url)('Paid Auction packs on real Postgres', () => {
  let stripe: ReturnType<typeof fakeStripe>;
  const made: string[] = [];
  const changed: string[] = [];

  beforeAll(async () => {
    db.sql = postgres(url!, { max: 8, onnotice: () => undefined });
    config.REAL_MONEY_ENABLED = true;
    config.AUCTION_PACKS_PAID = true;
    config.SEASON3_ITEMS_ENABLED = false;
    config.STRIPE_SUCCESS_URL = 'http://localhost:3000/store?purchase=success';
    config.STRIPE_CANCEL_URL = 'http://localhost:3000/store?purchase=cancelled';
    await db.sql`UPDATE store_products SET is_active = true WHERE type = 'auction_pack'`;
    setAuctionPacksChangedListener((userId) => changed.push(userId));
  });
  beforeEach(async () => {
    config.REAL_MONEY_ENABLED = true;
    config.AUCTION_PACKS_PAID = true;
    config.AUCTION_V2_ENABLED = true;
    config.AUCTION_ENABLED = true;
    playable.slugs = ['all-stars', ...PAID];
    stripe = fakeStripe();
    setRealMoneyStripeClientForTests(stripe.client as never);
  });
  afterAll(async () => {
    config.REAL_MONEY_ENABLED = false;
    config.AUCTION_PACKS_PAID = false;
    setAuctionPacksChangedListener(null);
    await db.sql`UPDATE store_products SET is_active = false WHERE type = 'auction_pack'`;
    if (made.length > 0) {
      await db.sql`DELETE FROM store_webhook_events WHERE object_id IN (SELECT stripe_checkout_id FROM store_purchases WHERE user_id = ANY(${made}::uuid[]))`;
      await db.sql`DELETE FROM store_transaction_logs WHERE user_id = ANY(${made}::uuid[])`;
      await db.sql`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    }
    await db.sql?.end();
  });

  type Buyer = { id: string; email: null; is_guest: boolean };
  const user = async (): Promise<Buyer> => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, email) VALUES (${randomUUID()}, ${`ap-${randomUUID().slice(0, 8)}`}, ${`ap-${randomUUID().slice(0, 8)}@example.test`}) RETURNING id`;
    made.push(row.id);
    return { id: row.id, email: null, is_guest: false };
  };
  const held = async (userId: string) => [...(await auctionPackEntitlementsRepo.heldBy(userId))].sort();
  const purchase = async (sessionId: string) =>
    (await db.sql<Array<{ status: string; grant_result: Record<string, unknown> | null }>>`
      SELECT status, grant_result FROM store_purchases WHERE stripe_checkout_id = ${sessionId}`)[0];
  const checkout = async (u: Buyer, slug: string) => {
    const mine = await realMoneyService.listAuctionPackOffers(u.id);
    const offer = mine.offers.find((o) => o.slug === slug);
    if (!offer) throw new Error(`no offer ${slug}`);
    return realMoneyService.createCheckout(u, slug, offer.quoteHash, { country: null, replaces: mine.openCheckouts });
  };
  const fulfil = async (session: Stripe.Checkout.Session) =>
    storeService.fulfillCheckout(session.id, session.payment_intent as string, {
      id: `evt_${randomUUID()}`,
      type: 'checkout.session.completed',
      session,
      received: await realMoneyService.paymentReceived(session),
    });
  const buy = async (u: Buyer, slug: string) => {
    const { sessionId } = await checkout(u, slug);
    const session = stripe.paid(sessionId);
    await fulfil(session);
    return { sessionId, pi: session.payment_intent as string };
  };
  const reconcile = (pi: string, type = 'charge.refunded') => realMoneyService.reconcileReversals({ id: `evt_${randomUUID()}`, type }, pi);

  it('sells 14 packs at $0.99 and all 14 for $4.99; All-Stars is free and never sold; the store list hides them', async () => {
    const catalogue = await auctionPackCatalogue();
    expect([...catalogue.singles.keys()].sort()).toEqual([...PAID].sort());
    expect([...catalogue.singles.values()].every((price) => price.priceCents === 99)).toBe(true);
    expect(catalogue.bundle).toMatchObject({ productSlug: 'auction_pack_all', priceCents: 499 });
    expect([...catalogue.bundle!.packs].sort()).toEqual([...PAID].sort());

    const me = await user();
    const { held: mine, offers } = await realMoneyService.listAuctionPackOffers(me.id);
    expect(mine).toEqual([]);
    expect(offers).toHaveLength(15);
    expect(offers.every((o) => o.quote.kind === 'auction_pack' && o.quote.tier === 'standard' && o.quote.coins === 0)).toBe(true);
    expect(offers.some((o) => o.quote.packs?.includes('all-stars'))).toBe(false);
    expect((await storeService.listProducts()).items.some((item) => item.type === 'auction_pack')).toBe(false);

    const usable = await usableAuctionPacks(me.id);
    expect(usable('all-stars')).toBe(true);
    expect(usable('georgians')).toBe(false);
  });

  it('one pack: paid → held, the room may use it, the buyer is told; buying it again is refused', async () => {
    const me = await user();
    const { sessionId } = await buy(me, 'auction_pack_georgians');
    const params = stripe.sessions.get(sessionId)!.params;
    expect(params.success_url).toBe('http://localhost:3000/auction-packs/done?purchase=success&session={CHECKOUT_SESSION_ID}');
    expect(params.cancel_url).toBe('http://localhost:3000/auction-packs/done?purchase=cancelled');
    expect(params.line_items?.[0]?.price_data?.product_data?.description).toBe('Auction pack: Georgians');
    expect(await held(me.id)).toEqual(['georgians']);
    expect(await purchase(sessionId)).toMatchObject({ status: 'completed', grant_result: expect.objectContaining({ packs: ['georgians'] }) });
    expect(changed).toContain(me.id);
    expect((await usableAuctionPacks(me.id))('georgians')).toBe(true);
    expect((await usableAuctionPacks(me.id, true))('georgians')).toBe(false);

    const offers = (await realMoneyService.listAuctionPackOffers(me.id)).offers.map((o) => o.slug);
    expect(offers).not.toContain('auction_pack_georgians');
    expect(offers).toContain('auction_pack_all');
    const hash = (await realMoneyService.listAuctionPackOffers((await user()).id)).offers.find((o) => o.slug === 'auction_pack_georgians')!.quoteHash;
    await expect(realMoneyService.createCheckout(me, 'auction_pack_georgians', hash, { country: null })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a second Buy for an overlapping pack expires the first checkout, so only one can be paid', async () => {
    const me = await user();
    const first = await checkout(me, 'auction_pack_turks');
    const bundle = await checkout(me, 'auction_pack_all');
    expect(stripe.sessions.get(first.sessionId)!.status).toBe('expired');
    expect((await purchase(first.sessionId)).status).toBe('failed');
    const again = await checkout(me, 'auction_pack_turks');
    expect(stripe.sessions.get(bundle.sessionId)!.status).toBe('expired');
    await fulfil(stripe.paid(again.sessionId));
    expect(await held(me.id)).toEqual(['turks']);
    // A pack bought on its own does not touch an open checkout for another pack.
    const ligue = await checkout(me, 'auction_pack_ligue-1');
    await checkout(me, 'auction_pack_serie-a');
    expect(stripe.sessions.get(ligue.sessionId)!.status).toBe('open');
  });

  it('the bundle while two single-pack checkouts are open: both are expired, the bundle checkout opens', async () => {
    const me = await user();
    const turks = await checkout(me, 'auction_pack_turks');
    const germans = await checkout(me, 'auction_pack_germans');
    const bundle = await checkout(me, 'auction_pack_all');
    for (const older of [turks, germans]) {
      expect(stripe.sessions.get(older.sessionId)!.status).toBe('expired');
      expect((await purchase(older.sessionId)).status).toBe('failed');
    }
    expect(stripe.sessions.get(bundle.sessionId)!.status).toBe('open');
  });

  it('Auction switched off (either switch): nothing is sold, packs already held stay held', async () => {
    const me = await user();
    await buy(me, 'auction_pack_brazilians');
    for (const off of [() => { config.AUCTION_ENABLED = false; }, () => { config.AUCTION_V2_ENABLED = false; }]) {
      const before = { enabled: config.AUCTION_ENABLED, v2: config.AUCTION_V2_ENABLED };
      off();
      try {
        expect((await realMoneyService.listAuctionPackOffers(me.id)).offers).toEqual([]);
        await expect(storeService.createCheckoutSession(me.id, 'auction_pack_turks', { user: me })).rejects.toMatchObject({ statusCode: 404 });
        expect(await held(me.id)).toEqual(['brazilians']);
      } finally {
        config.AUCTION_ENABLED = before.enabled;
        config.AUCTION_V2_ENABLED = before.v2;
      }
    }
  });

  it('the older checkout already paid: the new Buy is refused, the paid one grants', async () => {
    const me = await user();
    const first = await checkout(me, 'auction_pack_germans');
    const paid = stripe.paid(first.sessionId);
    await expect(checkout(me, 'auction_pack_germans')).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
    await fulfil(paid);
    expect(await held(me.id)).toEqual(['germans']);
  });

  it('two payments for the same pack (webhook order): the second grants nothing and is refunded', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_british');
    expect(first).toBeTruthy();
    const other = await user();
    const second = await checkout(other, 'auction_pack_british');
    await db.sql`UPDATE store_purchases SET user_id = ${me.id} WHERE stripe_checkout_id = ${second.sessionId}`;
    const late = stripe.paid(second.sessionId);
    await fulfil(late);
    expect((await purchase(second.sessionId)).grant_result).toMatchObject({ nothingLeft: true, packs: [] });
    expect(stripe.refunds.get(late.payment_intent as string)?.length ?? 0).toBe(1);
  });

  it('paid, then a switch turned off before the webhook: the packs are still granted', async () => {
    const me = await user();
    const { sessionId } = await checkout(me, 'auction_pack_spaniards');
    const session = stripe.paid(sessionId);
    config.AUCTION_PACKS_PAID = false;
    await fulfil(session);
    config.AUCTION_PACKS_PAID = true;
    expect(await held(me.id)).toEqual(['spaniards']);
    expect((await purchase(sessionId)).grant_result).toMatchObject({ packs: ['spaniards'] });
  });

  it('a pack no room can play is not sold, and neither is the bundle that promises it', async () => {
    playable.slugs = ['all-stars', ...PAID.filter((slug) => slug !== 'world-cup')];
    const me = await user();
    const { offers } = await realMoneyService.listAuctionPackOffers(me.id);
    expect(offers.map((o) => o.slug)).not.toContain('auction_pack_world-cup');
    expect(offers.map((o) => o.slug)).not.toContain('auction_pack_all');
    expect(offers.map((o) => o.slug)).toContain('auction_pack_turks');
    config.AUCTION_V2_ENABLED = false;
    expect((await realMoneyService.listAuctionPackOffers(me.id)).offers).toEqual([]);
  });

  it('the bundle after one pack unlocks all 14; refunding the single keeps the pack (the bundle holds it too)', async () => {
    const me = await user();
    const single = await buy(me, 'auction_pack_brazilians');
    const bundleOffer = (await realMoneyService.listAuctionPackOffers(me.id)).offers.find((o) => o.slug === 'auction_pack_all')!;
    expect(bundleOffer.packs).toHaveLength(14);
    await buy(me, 'auction_pack_all');
    expect(await held(me.id)).toEqual([...PAID].sort());
    expect((await realMoneyService.listAuctionPackOffers(me.id)).offers).toEqual([]);

    stripe.refund(single.pi);
    expect(await reconcile(single.pi)).toBe('applied');
    expect(await held(me.id)).toEqual([...PAID].sort());
  });

  it('a full refund takes the packs; the refund failing gives them back; a dispute won does too', async () => {
    const me = await user();
    const { sessionId, pi } = await buy(me, 'auction_pack_all');
    const refund = stripe.refund(pi);
    changed.length = 0;
    expect(await reconcile(pi)).toBe('applied');
    expect(await held(me.id)).toEqual([]);
    expect((await purchase(sessionId)).status).toBe('refunded');
    expect(changed).toEqual([me.id]);
    refund.status = 'failed';
    expect(await reconcile(pi, 'charge.refund.updated')).toBe('applied');
    expect(await held(me.id)).toEqual([...PAID].sort());

    const other = await user();
    const paid = await buy(other, 'auction_pack_la-liga');
    const dispute = stripe.dispute(paid.pi);
    await reconcile(paid.pi, 'charge.dispute.created');
    expect(await held(other.id)).toEqual([]);
    dispute.status = 'won';
    expect(await reconcile(paid.pi, 'charge.dispute.closed')).toBe('applied');
    expect(await held(other.id)).toEqual(['la-liga']);
  });

  it('a refund still pending or a dispute still open: the pack is not sold again until that settles', async () => {
    const me = await user();
    const { pi } = await buy(me, 'auction_pack_turks');
    const refund = stripe.refund(pi, undefined, 'pending');
    await reconcile(pi);
    expect(await held(me.id)).toEqual([]);
    const offers = async () => (await realMoneyService.listAuctionPackOffers(me.id)).offers.map((o) => o.slug);
    expect(await offers()).not.toContain('auction_pack_turks');
    expect(await offers()).toContain('auction_pack_all');
    refund.status = 'succeeded';
    await reconcile(pi, 'charge.refund.updated');
    expect(await offers()).toContain('auction_pack_turks');

    const other = await user();
    const paid = await buy(other, 'auction_pack_germans');
    const dispute = stripe.dispute(paid.pi);
    await reconcile(paid.pi, 'charge.dispute.created');
    expect((await realMoneyService.listAuctionPackOffers(other.id)).offers.map((o) => o.slug)).not.toContain('auction_pack_germans');
    dispute.status = 'lost';
    await reconcile(paid.pi, 'charge.dispute.closed');
    expect((await realMoneyService.listAuctionPackOffers(other.id)).offers.map((o) => o.slug)).toContain('auction_pack_germans');
  });

  it('a dispute lost, the pack bought again, then the dispute won late: both hold it and the later purchase is flagged', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_british');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi, 'charge.dispute.closed');
    expect(await held(me.id)).toEqual([]);
    const second = await buy(me, 'auction_pack_british');
    dispute.status = 'won';
    expect(await reconcile(first.pi, 'charge.dispute.updated')).toBe('applied');
    expect(await held(me.id)).toEqual(['british']);
    const [row] = await db.sql<Array<{ clawback: { paidTwiceWith?: string[] } }>>`SELECT clawback FROM store_purchases WHERE stripe_checkout_id = ${first.sessionId}`;
    const [later] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_purchases WHERE stripe_checkout_id = ${second.sessionId}`;
    expect(row.clawback.paidTwiceWith).toEqual([later.id]);
  });

  it('a refund that reaches the purchase before it is fulfilled is kept, then applied right after the fulfilment', async () => {
    const me = await user();
    const { sessionId } = await checkout(me, 'auction_pack_spaniards');
    const session = stripe.paid(sessionId);
    const pi = session.payment_intent as string;
    await db.sql`UPDATE store_purchases SET stripe_payment_intent = ${pi} WHERE stripe_checkout_id = ${sessionId}`;
    stripe.refund(pi);
    await expect(reconcile(pi)).rejects.toThrow(/before its purchase was fulfilled/);
    const [marked] = await db.sql<Array<{ reversal_due_at: Date | null }>>`SELECT reversal_due_at FROM store_purchases WHERE stripe_checkout_id = ${sessionId}`;
    expect(marked.reversal_due_at).not.toBeNull();
    await fulfil(session);
    expect(await held(me.id)).toEqual([]);
    const [after] = await db.sql<Array<{ status: string; reversal_due_at: Date | null }>>`SELECT status, reversal_due_at FROM store_purchases WHERE stripe_checkout_id = ${sessionId}`;
    expect(after).toEqual({ status: 'refunded', reversal_due_at: null });
  });

  it('the process stopped between the fulfilment and the reversal: the reconciler applies it', async () => {
    const me = await user();
    const { sessionId } = await checkout(me, 'auction_pack_argentinians');
    const session = stripe.paid(sessionId);
    const pi = session.payment_intent as string;
    await fulfil(session);
    expect(await held(me.id)).toEqual(['argentinians']);
    stripe.refund(pi);
    await db.sql`UPDATE store_purchases SET reversal_due_at = now(), reconcile_checked_at = NULL WHERE stripe_checkout_id = ${sessionId}`;
    await reconcileStalePurchases({ olderThanMs: 60 * 60_000, retryAfterMs: 0 });
    expect(await held(me.id)).toEqual([]);
  });

  it('a dispute won late after the same pack was bought again: the later purchase is refunded and the pack stays', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_ligue-1');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi, 'charge.dispute.closed');
    const second = await buy(me, 'auction_pack_ligue-1');
    dispute.status = 'won';
    await reconcile(first.pi, 'charge.dispute.updated');
    expect(stripe.refunds.get(second.pi)?.length ?? 0).toBe(1);
    expect((await purchase(second.sessionId)).grant_result).toMatchObject({ redundantOf: expect.any(String) });
    await reconcile(second.pi);
    expect(await held(me.id)).toEqual(['ligue-1']);
    expect((await purchase(second.sessionId)).status).toBe('refunded');
  });

  it('a single, then the bundle disputed and won back: the earlier single is not refunded or flagged', async () => {
    const me = await user();
    const single = await buy(me, 'auction_pack_bundesliga');
    const bundle = await buy(me, 'auction_pack_all');
    const dispute = stripe.dispute(bundle.pi, 'lost');
    await reconcile(bundle.pi, 'charge.dispute.closed');
    dispute.status = 'won';
    await reconcile(bundle.pi, 'charge.dispute.updated');
    expect(stripe.refunds.get(single.pi)?.length ?? 0).toBe(0);
    expect((await purchase(single.sessionId)).grant_result).not.toHaveProperty('redundantOf');
    expect(await held(me.id)).toEqual([...PAID].sort());
  });

  it('the flag of a pack paid twice survives the next reversal event', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_serie-a');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi, 'charge.dispute.closed');
    await buy(me, 'auction_pack_serie-a');
    dispute.status = 'won';
    await reconcile(first.pi, 'charge.dispute.updated');
    await reconcile(first.pi, 'charge.dispute.funds_reinstated');
    const [row] = await db.sql<Array<{ clawback: { paidTwiceWith?: string[] } }>>`SELECT clawback FROM store_purchases WHERE stripe_checkout_id = ${first.sessionId}`;
    expect(row.clawback.paidTwiceWith).toHaveLength(1);
  });

  it('a pack taken back by an open refund: Buy says the refund is still open, not that it is owned', async () => {
    const me = await user();
    const offer = (await realMoneyService.listAuctionPackOffers(me.id)).offers.find((o) => o.slug === 'auction_pack_premier-league')!;
    const { pi } = await buy(me, 'auction_pack_premier-league');
    stripe.refund(pi, undefined, 'pending');
    await reconcile(pi);
    expect((await realMoneyService.listAuctionPackOffers(me.id)).onHold).toEqual(['premier-league']);
    await expect(realMoneyService.createCheckout(me, 'auction_pack_premier-league', offer.quoteHash, { country: null }))
      .rejects.toMatchObject({ code: 'reversal_pending' });
  });

  it('a checkout request that stalled never expires the checkout the buyer opened after it', async () => {
    const me = await user();
    // The stalled request's page read the list before the newer checkout existed.
    const seen = await realMoneyService.listAuctionPackOffers(me.id);
    const newer = await checkout(me, 'auction_pack_champions-league');
    await expect(realMoneyService.createCheckout(me, 'auction_pack_champions-league', newer.quoteHash, { country: null, replaces: seen.openCheckouts }))
      .rejects.toMatchObject({ details: expect.objectContaining({ reason: 'checkout_open' }) });
    await expect(realMoneyService.createCheckout(me, 'auction_pack_champions-league', newer.quoteHash, { country: null }))
      .rejects.toMatchObject({ details: expect.objectContaining({ reason: 'checkout_open' }) });
    const [row] = await db.sql<Array<{ status: string }>>`SELECT status FROM store_purchases WHERE stripe_checkout_id = ${newer.sessionId}`;
    expect(row.status).toBe('pending');
    // A page that saw it may replace it.
    await expect(checkout(me, 'auction_pack_champions-league')).resolves.toHaveProperty('url');
  });

  it('an older Stripe read applied after the fulfilment never clears a refund marked after it', async () => {
    const me = await user();
    const { sessionId } = await checkout(me, 'auction_pack_turks');
    const session = stripe.paid(sessionId);
    const pi = session.payment_intent as string;
    await db.sql`UPDATE store_purchases SET stripe_payment_intent = ${pi} WHERE stripe_checkout_id = ${sessionId}`;
    const before = await realMoneyService.readReversals(pi);
    stripe.refund(pi);
    await expect(reconcile(pi)).rejects.toThrow(/before its purchase was fulfilled/);
    // The fulfilment's own fresh read fails (Stripe down): the reversal is left to a later read.
    const spy = vi.spyOn(realMoneyService, 'readReversals').mockRejectedValueOnce(new Error('stripe down'));
    try {
      await fulfil(session);
    } finally {
      spy.mockRestore();
    }
    const [row] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_purchases WHERE stripe_checkout_id = ${sessionId}`;
    await realMoneyService.applyReversalSnapshot({ id: `evt_${randomUUID()}`, type: 'reconcile.reversals' }, pi, row.id, before);
    const [marked] = await db.sql<Array<{ reversal_due_at: Date | null }>>`SELECT reversal_due_at FROM store_purchases WHERE id = ${row.id}`;
    expect(marked.reversal_due_at).not.toBeNull();
    await db.sql`UPDATE store_purchases SET reconcile_checked_at = NULL WHERE id = ${row.id}`;
    await reconcileStalePurchases({ olderThanMs: 60 * 60_000, retryAfterMs: 0 });
    expect(await held(me.id)).toEqual([]);
    const [after] = await db.sql<Array<{ reversal_due_at: Date | null }>>`SELECT reversal_due_at FROM store_purchases WHERE id = ${row.id}`;
    expect(after.reversal_due_at).toBeNull();
  });

  it('both payments reversed, original restored first, rebuy restored last: refund only the rebuy', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_british');
    const originalDispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi);
    const second = await buy(me, 'auction_pack_british');
    const laterDispute = stripe.dispute(second.pi, 'lost');
    await reconcile(second.pi);
    originalDispute.status = 'won';
    await reconcile(first.pi);
    laterDispute.status = 'won';
    await reconcile(second.pi);
    expect(stripe.refunds.get(first.pi)).toBeUndefined();
    expect(stripe.refunds.get(second.pi)).toHaveLength(1);
    expect((await purchase(second.sessionId)).status).toBe('refunded');
    expect(await held(me.id)).toEqual(['british']);
  });

  it('a failed refund retry keeps the only remaining grant when the original is reversed again', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_british');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi);
    const second = await buy(me, 'auction_pack_british');
    stripe.client.refunds.create.mockRejectedValueOnce(new Error('refund unavailable'));
    dispute.status = 'won';
    await reconcile(first.pi);
    expect((await purchase(second.sessionId)).grant_result).toHaveProperty('redundantOf');
    stripe.refund(first.pi);
    await reconcile(first.pi);
    await db.sql`UPDATE store_purchases SET reconcile_checked_at = NULL WHERE stripe_checkout_id = ${second.sessionId}`;
    await reconcileStalePurchases({ retryAfterMs: 0, limit: 500 });
    expect(stripe.refunds.get(second.pi)).toBeUndefined();
    expect((await purchase(second.sessionId)).grant_result).not.toHaveProperty('redundantOf');
    expect(await held(me.id)).toEqual(['british']);
  });

  it('a purchase found redundant long after it was made stays in the owed-refund sweep', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_brazilians');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi, 'charge.dispute.closed');
    const second = await buy(me, 'auction_pack_brazilians');
    const [firstRow] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_purchases WHERE stripe_checkout_id = ${first.sessionId}`;
    const [secondRow] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_purchases WHERE stripe_checkout_id = ${second.sessionId}`;
    await db.sql`UPDATE auction_pack_entitlements SET revoked_at = now() - interval '100 days' WHERE purchase_id = ${firstRow.id}`;
    await db.sql`UPDATE store_purchases SET created_at = now() - interval '90 days' WHERE id = ${secondRow.id}`;
    // The immediate refund fails: only the sweep can still pay it back.
    const failing = vi.spyOn(realMoneyService, 'refundOwed').mockRejectedValueOnce(new Error('stripe down'));
    dispute.status = 'won';
    try {
      await reconcile(first.pi, 'charge.dispute.updated');
    } finally {
      failing.mockRestore();
    }
    expect((await purchase(second.sessionId)).grant_result).toMatchObject({ redundantOf: firstRow.id, redundantAt: expect.any(String) });
    await db.sql`UPDATE store_purchases SET reconcile_checked_at = NULL WHERE id = ${secondRow.id}`;
    const claimed = await db.sql.begin((tx) => realMoneyRepo.claimOwedRefundsInTx(tx as never, 0, 500));
    expect(claimed.map((row) => row.id)).toContain(secondRow.id);
  });

  it('the restore commits but marking the rebuy fails (crash): the reconciler still refunds it', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_georgians');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi, 'charge.dispute.closed');
    const second = await buy(me, 'auction_pack_georgians');
    const failing = vi.spyOn(realMoneyRepo, 'markRedundantPackPurchase').mockRejectedValueOnce(new Error('process stopped'));
    dispute.status = 'won';
    try {
      await reconcile(first.pi, 'charge.dispute.updated');
    } finally {
      failing.mockRestore();
    }
    const [restoring] = await db.sql<Array<{ id: string; clawback: { redundantPending?: string[] } }>>`SELECT id, clawback FROM store_purchases WHERE stripe_checkout_id = ${first.sessionId}`;
    expect(restoring.clawback.redundantPending).toHaveLength(1);
    expect(stripe.refunds.get(second.pi)?.length ?? 0).toBe(0);
    // A replayed event changes nothing; the reconciler settles it.
    expect(await reconcile(first.pi, 'charge.dispute.updated')).not.toBe('applied');
    await db.sql`UPDATE store_purchases SET reconcile_checked_at = NULL WHERE id = ${restoring.id}`;
    await reconcileStalePurchases({ olderThanMs: 60 * 60_000, retryAfterMs: 0 });
    expect(stripe.refunds.get(second.pi)?.length ?? 0).toBe(1);
    expect((await purchase(second.sessionId)).grant_result).toMatchObject({ redundantOf: restoring.id });
    const [after] = await db.sql<Array<{ clawback: Record<string, unknown> }>>`SELECT clawback FROM store_purchases WHERE id = ${restoring.id}`;
    expect(after.clawback).not.toHaveProperty('redundantPending');
  });

  it('an open dispute reads as open on the purchase, not as a finished refund', async () => {
    const me = await user();
    const { sessionId, pi } = await buy(me, 'auction_pack_world-cup');
    stripe.dispute(pi, 'needs_response');
    await reconcile(pi, 'charge.dispute.created');
    const status = await realMoneyService.getPurchaseStatus(me.id, sessionId);
    expect(status.reversalOpen).toBe(true);
  });

  it('the immediate refund and the sweep at once: one refund, one audit record', async () => {
    const me = await user();
    const first = await buy(me, 'auction_pack_turks');
    const dispute = stripe.dispute(first.pi, 'lost');
    await reconcile(first.pi, 'charge.dispute.closed');
    const second = await buy(me, 'auction_pack_turks');
    const holdBack = vi.spyOn(realMoneyService, 'refundOwed').mockResolvedValueOnce(false);
    dispute.status = 'won';
    try {
      await reconcile(first.pi, 'charge.dispute.updated');
    } finally {
      holdBack.mockRestore();
    }
    const [row] = await db.sql<Array<{ id: string }>>`SELECT id FROM store_purchases WHERE stripe_checkout_id = ${second.sessionId}`;
    await Promise.all([realMoneyService.refundOwed(row.id), realMoneyService.refundOwed(row.id)]);
    const logs = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM store_transaction_logs WHERE purchase_id = ${row.id} AND reason = 'duplicate_once_only_refunded'`;
    expect(logs[0].n).toBe(1);
  });

  it('a pack just granted is held, never shown as on hold, while its purchase lands', async () => {
    const me = await user();
    const { sessionId } = await checkout(me, 'auction_pack_la-liga');
    const session = stripe.paid(sessionId);
    const [offers] = await Promise.all([
      (async () => { const out = []; for (let i = 0; i < 20; i += 1) out.push(await realMoneyService.listAuctionPackOffers(me.id)); return out; })(),
      fulfil(session),
    ]);
    for (const list of offers) expect(list.onHold).toEqual([]);
    expect((await realMoneyService.listAuctionPackOffers(me.id)).held).toContain('la-liga');
  });

  it('a partial refund keeps the packs', async () => {
    const me = await user();
    const { pi } = await buy(me, 'auction_pack_all');
    stripe.refund(pi, 100);
    await reconcile(pi);
    expect(await held(me.id)).toEqual([...PAID].sort());
  });

  it('with the switch off nothing is sold and every pack is free', async () => {
    config.AUCTION_PACKS_PAID = false;
    const me = await user();
    expect(await realMoneyService.listAuctionPackOffers(me.id)).toEqual({ held: [], onHold: [], offers: [], openCheckouts: [] });
    expect((await usableAuctionPacks(me.id))('georgians')).toBe(true);
    expect((await auctionPackCatalogue()).singles.size).toBe(0);
    await expect(storeService.createCheckoutSession(me.id, 'auction_pack_georgians', { user: me })).rejects.toMatchObject({ statusCode: 404 });
  });
});
