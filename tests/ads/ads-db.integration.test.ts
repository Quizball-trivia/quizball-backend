import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL: the ads migration and every money path of the module. Needs a throwaway LOCAL database:
 *   docker run -d --name quizball-ads-test -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55440:5432 postgres:17
 *   docker exec quizball-ads-test psql -U postgres -c 'CREATE DATABASE quizball_ads_test_1'
 *   ADS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55440/quizball_ads_test_1 npx vitest run tests/ads
 * The suite drops and rebuilds the `ads` schema and a stand-in `users` table, so it refuses anything but that.
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
const mail = vi.hoisted(() => ({
  campaignApproved: vi.fn(), campaignRejected: vi.fn(), advertiserVerified: vi.fn(), memberInvite: vi.fn(), staffNewOrder: vi.fn(), staffNewLead: vi.fn(), staffBankTopup: vi.fn(),
  campaignNotReviewed: vi.fn(), staffTopupReversed: vi.fn(), staffTopupMismatch: vi.fn(),
}));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
vi.mock('../../src/modules/ads/ads.emails.js', () => ({ adsEmails: mail, usd: (c: number) => `$${c / 100}` }));

const url = process.env.ADS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:\d+\/quizball_ads_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local ads test database required');

const { adsAccounts } = await import('../../src/modules/ads/ads.accounts.js');
const { adsAdmin } = await import('../../src/modules/ads/ads.admin.js');
const { adsBilling } = await import('../../src/modules/ads/ads.billing.js');
const { adsCampaigns } = await import('../../src/modules/ads/ads.campaigns.js');
const { adsCatalogue } = await import('../../src/modules/ads/ads.catalogue.js');
const { adsServe, clearServeCache, CAPS, MAX_EVENTS_IN_FLIGHT } = await import('../../src/modules/ads/ads.serve.js');
const { addressHash, readServeToken, signServeToken, SERVE_TOKEN_TTL_MS } = await import('../../src/modules/ads/ads.config.js');
const { runAdsSettlement } = await import('../../src/modules/ads/ads.settlement.js');
const { clearRateCardCache, refreshInventory } = await import('../../src/modules/ads/ads.rate-card.js');
const { balanceOf, RETURNED_CREDIT_GRACE_DAYS } = await import('../../src/modules/ads/ads.money.js');
const { addDays, adsToday, upcomingWeeks } = await import('../../src/modules/ads/ads.weeks.js');

const MIGRATION = join(__dirname, '../../supabase/migrations/20261227100000_ads_manager.sql');
const FIXTURE = `
  DROP SCHEMA IF EXISTS ads CASCADE;
  DROP TABLE IF EXISTS public.users CASCADE;
  CREATE TABLE public.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, nickname text, is_guest boolean NOT NULL DEFAULT false, role text NOT NULL DEFAULT 'user');
  DO $$ DECLARE r text; BEGIN
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
    END LOOP;
  END $$;
`;

const TODAY = adsToday();
const WEEKS = upcomingWeeks(TODAY);
/** A week that is always open for orders (at least a week away). */
const W1 = WEEKS[2];
const W2 = WEEKS[3];
const during = (week: string, offset = 1) => new Date(`${addDays(week, offset)}T12:00:00Z`);

let staffId = '';
async function user(email = `${randomUUID()}@example.com`): Promise<{ id: string; email: string }> {
  const [row] = await db.sql<Array<{ id: string }>>`INSERT INTO public.users (email, nickname) VALUES (${email}, 'n') RETURNING id`;
  return { id: row.id, email };
}

/** A verified advertiser with the default $100 pilot credit and, optionally, cash from a confirmed bank transfer. */
async function advertiser(opts: { cashCents?: number; verify?: boolean } = {}) {
  const owner = await user();
  const a = await adsAccounts.create(owner.id, { name: `Co ${randomUUID().slice(0, 8)}`, country: 'TR', industry: 'retail' });
  if (opts.verify !== false) await adsAdmin.verify(staffId, a.id);
  if (opts.cashCents) await addCash(owner, a.id, opts.cashCents);
  return { id: a.id, owner };
}

async function addCash(owner: { id: string; email: string }, advertiserId: string, amountCents: number) {
  let left = amountCents;
  while (left > 0) {
    const part = Math.min(left, 500000);
    const { topup } = await adsBilling.createTopup(owner, advertiserId, { amountCents: part, method: 'bank' }, null);
    await adsAdmin.markTopupPaid(staffId, topup.id);
    left -= part;
  }
}

async function draft(a: { id: string; owner: { id: string } }, over: { lines?: Array<{ placementId: string; slots: number }>; markets?: string[]; weeks?: string[] } = {}) {
  const creative = await adsAccounts.createCreative(a.owner.id, a.id, { name: 'Name', spec: { text: 'ACME', line: 'Since 1900', bg: '#000000', fg: '#FFFFFF' } });
  const made = await adsCampaigns.create(a.owner.id, a.id, {
    name: 'Spring', goal: 'seen', lines: over.lines ?? [{ placementId: 'boards', slots: 1 }], markets: over.markets ?? ['tr'],
    weeks: over.weeks ?? [W1], creativeId: creative.id, card: { headline: 'Hello', line: '', code: '', url: '' },
  });
  return made.campaign;
}

const ledgerOf = (advertiserId: string) => db.sql<Array<{ kind: string; cash_cents: number; credit_cents: number; campaign_id: string | null }>>`
  SELECT kind, cash_cents, credit_cents, campaign_id FROM ads.ledger WHERE advertiser_id = ${advertiserId} ORDER BY created_at, id`;
const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (e: { code?: string; statusCode?: number }) => `${e.statusCode}:${e.code}`);

describe.skipIf(!url)('QuizBall Ads on real Postgres', () => {
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 10, onnotice: () => undefined });
    await db.sql.unsafe(FIXTURE);
    await db.sql.begin((tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    // Safe to run again.
    await db.sql.begin((tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    staffId = (await user('staff@example.com')).id;
  });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    // Bookings of earlier cases must not fill the weeks of the next one.
    await db.sql`DELETE FROM ads.campaigns`;
    clearRateCardCache();
    clearServeCache();
    for (const fn of Object.values(mail)) fn.mockClear();
  });

  describe('the migration', () => {
    it('seeds the rate card once, however often it runs', async () => {
      const [n] = await db.sql`SELECT (SELECT count(*) FROM ads.markets)::int AS markets, (SELECT count(*) FROM ads.placements)::int AS placements, (SELECT count(*) FROM ads.settings)::int AS settings`;
      expect(n).toEqual({ markets: 10, placements: 6, settings: 7 });
      const tiers = await db.sql<Array<{ tier: number; codes: string }>>`SELECT tier::int AS tier, string_agg(code, ' ' ORDER BY code) AS codes FROM ads.markets GROUP BY tier ORDER BY tier`;
      expect(tiers.map((t) => t.codes)).toEqual(['de es gb us', 'ge tr', 'ar br in row']);
      const [boards] = await db.sql`SELECT capacity::int AS capacity, rates, coverage::float8 AS coverage, freq::float8 AS freq FROM ads.placements WHERE id = 'boards'`;
      expect(boards).toEqual({ capacity: 8, rates: [3200, 2400, 1400], coverage: 1, freq: 2.9 });
    });

    it('is server-only: RLS on every table and nothing granted to anon or authenticated', async () => {
      const tables = await db.sql<Array<{ relname: string; relrowsecurity: boolean }>>`
        SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'ads' AND c.relkind = 'r'`;
      expect(tables).toHaveLength(18);
      expect(tables.filter((t) => !t.relrowsecurity)).toEqual([]);
      const [g] = await db.sql`
        SELECT has_schema_privilege('anon', 'ads', 'USAGE') AS a, has_schema_privilege('authenticated', 'ads', 'USAGE') AS b,
               has_table_privilege('anon', 'ads.ledger', 'SELECT') AS c, has_table_privilege('authenticated', 'ads.campaigns', 'INSERT') AS d`;
      expect(g).toEqual({ a: false, b: false, c: false, d: false });
    });

    it('prices the seeded card like the prototype, straight from the database', async () => {
      const catalogue = await adsCatalogue.get();
      const boards = catalogue.placements.find((p) => p.id === 'boards')!;
      expect(boards.unitPrices).toEqual({ tr: 24000, br: 10000, gb: 16000, es: 11500, ar: 5000, us: 11000, in: 5500, ge: 7000, de: 6000, row: 35500 });
      expect(catalogue.placements.find((p) => p.id === 'queue')!.unitPrices.gb).toBe(5500);
      expect(catalogue.traffic).toMatchObject({ visitors7: 53168, visitors30: 143578, perDay: 9634, viewsPerDay: 115014 });
      expect(catalogue.markets.find((m) => m.code === 'row')!.weekVisitors).toBe(20068);
    });
  });

  describe('orders and money', () => {
    it('holds credit first, then cash, books the weeks, and gives it all back on a rejection', async () => {
      const a = await advertiser({ cashCents: 100000 });
      // $1,000 cash + $100 pilot credit + $250 matched first top-up.
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      const c = await draft(a, { lines: [{ placementId: 'boards', slots: 2 }], markets: ['tr'], weeks: [W1, W2] });
      const sent = await adsCampaigns.submit(a.owner.id, c.id);
      const price = 45500 * 2; // two board slots in Türkiye = round5(240 × 1.9) = $455 a week
      expect(sent.campaign).toMatchObject({ status: 'review', priceCents: price, creditCents: 35000, cashCents: price - 35000, startsOn: W1, endsOn: addDays(W2, 6) });
      expect(sent.campaign.promiseImpressions).toBeGreaterThan(0);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000 - (price - 35000), creditCents: 0 });
      const bookings = await db.sql`SELECT market, week_start::text AS w, units::int AS units, price_cents FROM ads.bookings WHERE campaign_id = ${c.id} ORDER BY week_start`;
      expect(bookings).toEqual([{ market: 'tr', w: W1, units: 2, price_cents: 45500 }, { market: 'tr', w: W2, units: 2, price_cents: 45500 }]);
      expect(mail.staffNewOrder).toHaveBeenCalledTimes(1);

      const rejected = await adsCampaigns.reject(staffId, c.id, 'Logo unreadable');
      expect(rejected.campaign).toMatchObject({ status: 'rejected', reviewNote: 'Logo unreadable' });
      expect(rejected.creative?.status).toBe('rejected');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      expect((await db.sql`SELECT 1 FROM ads.bookings WHERE campaign_id = ${c.id}`).length).toBe(0);
      const rows = (await ledgerOf(a.id)).filter((l) => l.campaign_id === c.id);
      expect(rows).toEqual([
        { kind: 'hold', cash_cents: -(price - 35000), credit_cents: -35000, campaign_id: c.id },
        { kind: 'release', cash_cents: price - 35000, credit_cents: 35000, campaign_id: c.id },
      ]);
      // A second rejection changes nothing and sends nothing.
      await adsCampaigns.reject(staffId, c.id, 'again');
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'release')).toHaveLength(1);
      expect(mail.campaignRejected).toHaveBeenCalledTimes(1);

      // "Changes needed": editing it makes it a draft again, and it can be sent again.
      await adsCampaigns.patch(a.owner.id, c.id, { name: 'Spring, fixed' });
      const again = await adsCampaigns.submit(a.owner.id, c.id, price);
      expect(again.campaign.status).toBe('review');
      expect(again.creative?.status).toBe('review');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000 - (price - 35000), creditCents: 0 });
    });

    it('refuses an order the balance does not cover, and writes nothing', async () => {
      const a = await advertiser(); // $100 credit only
      const c = await draft(a); // $240
      const error = await adsCampaigns.submit(a.owner.id, c.id).catch((e) => e);
      expect([error.statusCode, error.code, error.details]).toEqual([409, 'INSUFFICIENT_FUNDS', { shortCents: 14000 }]);
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign.status).toBe('draft');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      expect((await db.sql`SELECT 1 FROM ads.bookings WHERE campaign_id = ${c.id}`).length).toBe(0);
    });

    it('refuses an unverified advertiser, a closed week, a moved price and an order without a creative', async () => {
      const pending = await advertiser({ verify: false });
      expect(await code(adsCampaigns.submit(pending.owner.id, (await draft(pending)).id))).toBe('409:ADVERTISER_NOT_VERIFIED');
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      expect(await code(adsCampaigns.submit(a.owner.id, c.id, 1))).toBe('409:PRICE_CHANGED');
      // Sent the day before the week starts: too late.
      expect(await code(adsCampaigns.submit(a.owner.id, c.id, undefined, during(W1, -1)))).toBe('409:WEEK_UNAVAILABLE');
      await adsCampaigns.patch(a.owner.id, c.id, { creativeId: null });
      expect(await code(adsCampaigns.submit(a.owner.id, c.id))).toBe('422:VALIDATION_ERROR');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
    });

    it('approves once: scheduled, creative approved, the hold stays; a cancel before the first day returns the money', async () => {
      const a = await advertiser({ cashCents: 50000 });
      const c = await draft(a);
      await adsCampaigns.submit(a.owner.id, c.id);
      const before = await balanceOf(db.sql, a.id);
      const [first, second] = await Promise.all([adsCampaigns.approve(staffId, c.id), adsCampaigns.approve(staffId, c.id)]);
      expect([first.campaign.status, second.campaign.status]).toEqual(['scheduled', 'scheduled']);
      expect(first.creative?.status).toBe('approved');
      expect(mail.campaignApproved).toHaveBeenCalledTimes(1);
      expect(await balanceOf(db.sql, a.id)).toEqual(before);
      expect(await code(adsCampaigns.cancel(a.owner.id, c.id, during(W1, 0)))).toBe('409:CONFLICT');
      const cancelled = await adsCampaigns.cancel(a.owner.id, c.id);
      expect(cancelled.campaign.status).toBe('cancelled');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 50000, creditCents: 35000 });
      // Cancelled twice: still one release.
      await adsCampaigns.cancel(a.owner.id, c.id);
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'release')).toHaveLength(1);
      expect(await code(adsCampaigns.approve(staffId, c.id))).toBe('409:CONFLICT');
    });

    it('sends the same draft only once when two requests race', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      const results = await Promise.all([code(adsCampaigns.submit(a.owner.id, c.id)), code(adsCampaigns.submit(a.owner.id, c.id))]);
      expect(results.sort()).toEqual(['409:CONFLICT', 'ok']);
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'hold')).toHaveLength(1);
      expect(await db.sql`SELECT units::int AS units FROM ads.bookings WHERE campaign_id = ${c.id}`).toEqual([{ units: 1 }]);
    });

    it('never spends one balance twice when two orders race', async () => {
      const a = await advertiser({ cashCents: 5000 }); // $50 cash + $100 pilot + $50 match = $200: covers one $115 order, not two
      const [one, two] = [await draft(a, { markets: ['es'], weeks: [W1] }), await draft(a, { markets: ['es'], weeks: [W2] })];
      const results = await Promise.all([code(adsCampaigns.submit(a.owner.id, one.id)), code(adsCampaigns.submit(a.owner.id, two.id))]);
      expect(results.sort()).toEqual(['409:INSUFFICIENT_FUNDS', 'ok']);
      const balance = await balanceOf(db.sql, a.id);
      expect(balance.cashCents).toBeGreaterThanOrEqual(0);
      expect(balance.creditCents).toBeGreaterThanOrEqual(0);
      expect(balance.cashCents + balance.creditCents).toBe(20000 - 11500);
    });
  });

  describe('overbooking', () => {
    it('lets exactly one of two concurrent takeovers of the same week through', async () => {
      const [a, b] = [await advertiser({ cashCents: 500000 }), await advertiser({ cashCents: 500000 })];
      const takeover = { lines: [{ placementId: 'boards', slots: 8 }], markets: ['ge'], weeks: [W1] };
      const [ca, cb] = [await draft(a, takeover), await draft(b, takeover)];
      const results = await Promise.all([code(adsCampaigns.submit(a.owner.id, ca.id)), code(adsCampaigns.submit(b.owner.id, cb.id))]);
      expect([...results].sort()).toEqual(['409:WEEK_UNAVAILABLE', 'ok']);
      const [{ sold }] = await db.sql`SELECT coalesce(sum(units), 0)::int AS sold FROM ads.bookings WHERE placement_id = 'boards' AND market = 'ge' AND week_start = ${W1}::date`;
      expect(sold).toBe(8);
      // The loser paid nothing.
      const loser = results[0] === 'ok' ? b : a;
      expect((await ledgerOf(loser.id)).filter((l) => l.kind === 'hold')).toHaveLength(0);
    });

    it('sells eight board slots and not a ninth when six two-slot orders arrive together', async () => {
      const buyers = await Promise.all(Array.from({ length: 6 }, () => advertiser({ cashCents: 200000 })));
      const drafts = await Promise.all(buyers.map((a) => draft(a, { lines: [{ placementId: 'boards', slots: 2 }], markets: ['ge', 'tr'], weeks: [W1, W2] })));
      const results = await Promise.all(buyers.map((a, i) => code(adsCampaigns.submit(a.owner.id, drafts[i].id))));
      expect(results.filter((r) => r === 'ok')).toHaveLength(4);
      expect(results.filter((r) => r === '409:WEEK_UNAVAILABLE')).toHaveLength(2);
      const sold = await db.sql<Array<{ sold: number }>>`SELECT sum(units)::int AS sold FROM ads.bookings WHERE placement_id = 'boards' GROUP BY market, week_start`;
      expect(sold.map((s) => s.sold)).toEqual([8, 8, 8, 8]);
      const calendar = await adsCampaigns.quote(buyers[0].owner.id, buyers[0].id, { lines: [{ placementId: 'boards', slots: 1 }], markets: ['ge'], weeks: [W1] });
      expect(calendar.weeks).toHaveLength(8);
      expect(calendar.weeks.find((w) => w.weekStart === W1)).toEqual({ weekStart: W1, bookable: false, reason: 'SOLD_OUT', boardSlotsOpen: 0 });
      expect(calendar.weeks.find((w) => w.weekStart === WEEKS[5])).toEqual({ weekStart: WEEKS[5], bookable: true, boardSlotsOpen: 8 });
      expect((await adsAdmin.inventory('boards')).rows.find((r) => r.market === 'ge')!.sold.slice(2, 4)).toEqual([8, 8]);
    });

    it('frees the week again when the holder is rejected, and counts a one-brand placement as full', async () => {
      const [a, b] = [await advertiser({ cashCents: 100000 }), await advertiser({ cashCents: 100000 })];
      const queue = { lines: [{ placementId: 'queue', slots: 1 }], markets: ['tr'], weeks: [W1] };
      const [ca, cb] = [await draft(a, queue), await draft(b, queue)];
      await adsCampaigns.submit(a.owner.id, ca.id);
      expect(await code(adsCampaigns.submit(b.owner.id, cb.id))).toBe('409:WEEK_UNAVAILABLE');
      await adsCampaigns.reject(staffId, ca.id, 'no');
      expect(await code(adsCampaigns.submit(b.owner.id, cb.id))).toBe('ok');
    });
  });

  describe('serving and counting', () => {
    async function running(lines = [{ placementId: 'boards', slots: 2 }, { placementId: 'queue', slots: 1 }, { placementId: 'result', slots: 1 }]) {
      const a = await advertiser({ cashCents: 500000 });
      const c = await draft(a, { lines, markets: ['tr'], weeks: [W1] });
      await adsCampaigns.submit(a.owner.id, c.id);
      await adsCampaigns.approve(staffId, c.id);
      await runAdsSettlement(during(W1));
      const detail = await adsCampaigns.get(a.owner.id, c.id);
      const lineId = (placement: string) => detail.lines.find((l) => l.placementId === placement)!.id;
      return { a, c, detail, lineId };
    }
    type Kind = 'impression' | 'show' | 'time' | 'click' | 'code';
    const report = (lineId: string, events: Array<{ type: Kind; value?: number }>, over: { session?: string; viewer?: string; token?: string; game?: string } = {}, now = during(W1)) => ({
      token: over.token ?? signServeToken('tr', now),
      viewer: over.viewer ?? 'viewer-000001', session: over.session ?? 'session-000001', game: over.game ?? 'kickoff', device: 'phone' as const,
      events: events.map((e) => ({ lineId, ...e })),
    });
    const HOME = '203.0.113.7';
    const delivered = (campaignId: string) => db.sql<Array<{ placement_id: string; game: string; impressions: number; shows: number; seconds_in_view: number; clicks: number; code_copies: number }>>`
      SELECT placement_id, game, impressions, shows, seconds_in_view, clicks, code_copies FROM ads.delivery WHERE campaign_id = ${campaignId} ORDER BY placement_id, game`;

    it('serves a running campaign in its market only: board slots in order, cards by share, and a token to report with', async () => {
      const { detail, lineId } = await running();
      expect(detail.campaign.status).toBe('running');
      const now = during(W1);
      const tr = await adsServe.serve('TR', now, () => 0);
      expect(tr.market).toBe('tr');
      expect(tr.boards.map((b) => b?.lineId ?? null)).toEqual([lineId('boards'), lineId('boards'), null, null, null, null, null, null]);
      expect(tr.boards[0]).toMatchObject({ text: 'ACME', line: 'Since 1900', bg: '#000000', fg: '#FFFFFF', imageUrl: null });
      expect(tr.queue).toMatchObject({ lineId: lineId('queue'), headline: 'Hello' });
      expect(tr.result?.lineId).toBe(lineId('result'));
      expect(readServeToken(tr.token, now)).toMatchObject({ market: 'tr' });
      // One of the two full-time card shares is unsold: the other half of the requests get nothing.
      expect((await adsServe.serve('TR', now, () => 0.99)).result).toBeNull();
      expect([tr.home, tr.daily, tr.tifo]).toEqual([null, null, null]);
      const ge = await adsServe.serve('GE', now, () => 0);
      expect([ge.market, ge.boards.filter(Boolean).length, ge.queue]).toEqual(['ge', 0, null]);
      expect(readServeToken(ge.token, now)?.market).toBe('ge');
      // A country without its own market is "every other country".
      expect((await adsServe.serve('JP', now)).market).toBe('row');
      // Outside its weeks nothing is served.
      clearServeCache();
      expect((await adsServe.serve('TR', during(W2), () => 0)).boards.filter(Boolean)).toHaveLength(0);
    });

    it('shows the brand name as it was approved, whatever the company is renamed to later', async () => {
      const { a } = await running();
      const before = (await adsServe.serve('TR', during(W1), () => 0)).boards[0]!.brand;
      await adsAccounts.patch(a.owner.id, a.id, { name: 'Totally Different Co' });
      clearServeCache();
      expect((await adsServe.serve('TR', during(W1), () => 0)).boards[0]!.brand).toBe(before);
    });

    it('counts one viewable impression per line per game session, and one person per campaign', async () => {
      const { a, c, lineId } = await running();
      const now = during(W1);
      const boards = lineId('boards');
      expect(await adsServe.recordEvents(report(boards, [{ type: 'impression' }, { type: 'impression' }, { type: 'show' }, { type: 'show' }, { type: 'time', value: 42.4 }]), HOME, now)).toBe(1);
      // The same session again (a retry, a second tab, a replay): no second impression; its shows still count, once each.
      // (Three at once, the most that run together; then two more.)
      await Promise.all(Array.from({ length: 3 }, () => adsServe.recordEvents(report(boards, [{ type: 'impression' }, { type: 'show' }]), HOME, now)));
      for (let i = 0; i < 2; i += 1) await adsServe.recordEvents(report(boards, [{ type: 'impression' }, { type: 'show' }]), HOME, now);
      // Another session of the same person, then another person.
      await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { session: 'session-000002' }), HOME, now);
      await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { session: 'session-000003', viewer: 'viewer-000002' }), HOME, now);
      await adsServe.recordEvents(report(lineId('result'), [{ type: 'impression' }, { type: 'click' }, { type: 'code' }], { session: 'session-000003', viewer: 'viewer-000002', game: 'full-time' }), HOME, now);
      const r = await adsCampaigns.report(a.owner.id, c.id, now);
      expect(r.totals).toEqual({ people: 2, impressions: 4, shows: 7, secondsInView: 42, clicks: 1, codeCopies: 1 });
      expect(r.byPlacement).toEqual([{ key: 'boards', impressions: 3 }, { key: 'result', impressions: 1 }]);
      expect(r.byGame).toEqual([{ key: 'kickoff', impressions: 3 }, { key: 'full-time', impressions: 1 }]);
      expect(r.byMarket).toEqual([{ key: 'tr', impressions: 4 }]);
      expect(r.byDevice).toEqual([{ key: 'phone', impressions: 4 }]);
      expect(r.daily).toEqual([{ day: addDays(W1, 1), impressions: 4, shows: 7, secondsInView: 42, clicks: 1 }]);
      expect([r.daysElapsed, r.daysTotal]).toEqual([2, 7]);
      // Viewer ids and addresses are stored hashed.
      const viewers = await db.sql<Array<{ viewer_hash: string }>>`SELECT viewer_hash FROM ads.viewers WHERE campaign_id = ${c.id}`;
      expect(viewers.every((v) => /^[0-9a-f]{40}$/.test(v.viewer_hash))).toBe(true);
      const keys = await db.sql<Array<{ ip_hash: string }>>`SELECT DISTINCT ip_hash FROM ads.impression_keys WHERE line_id = ${boards}`;
      expect(keys).toEqual([{ ip_hash: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    });

    it('counts nothing without a token that serve signed, for this market, in the last six hours', async () => {
      const { c, lineId } = await running();
      const now = during(W1);
      const boards = lineId('boards');
      const good = signServeToken('tr', now);
      const tampered = `${good.slice(0, -2)}${good.endsWith('AA') ? 'BB' : 'AA'}`;
      const refused = [
        '', 'not-a-token-at-all-not-a-token', tampered,
        good.replace('.tr.', '.ge.'),                                   // the market rewritten: the signature no longer fits
        signServeToken('ge', now),                                      // a real token, for another market
        signServeToken('tr', new Date(now.getTime() - SERVE_TOKEN_TTL_MS - 60_000)),   // older than six hours
        signServeToken('tr', new Date(now.getTime() + 3_600_000)),      // from the future
      ];
      for (const token of refused) {
        expect([token, await adsServe.recordEvents(report(boards, [{ type: 'impression' }, { type: 'show' }], { token }), HOME, now)]).toEqual([token, 0]);
      }
      expect(await delivered(c.id)).toEqual([]);
      expect((await db.sql`SELECT 1 FROM ads.impression_keys`).length).toBe(0);
      // Still good one minute before it runs out.
      const old = signServeToken('tr', new Date(now.getTime() - SERVE_TOKEN_TTL_MS + 60_000));
      expect(await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { token: old }), HOME, now)).toBe(1);
    });

    it('does not let one client mint impressions: caps per address and per token, and one bucket for unknown games', async () => {
      const { c, lineId } = await running();
      const now = during(W1);
      const boards = lineId('boards');
      // A script behind one token: a fresh session id every request.
      const token = signServeToken('tr', now);
      for (let i = 0; i < CAPS.sessionsPerTokenPerLine + 15; i += 1) {
        await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { token, session: `scripted-${String(i).padStart(4, '0')}`, game: `game-${i}` }), HOME, now);
      }
      expect(await delivered(c.id)).toEqual([expect.objectContaining({ game: 'other', impressions: CAPS.sessionsPerTokenPerLine })]);
      // The same script fetching a fresh token for every request: stopped by the cap per address per line per day.
      await db.sql`
        INSERT INTO ads.impression_keys (line_id, session_key, day, ip_hash, token_id)
        SELECT ${boards}, 'filler-' || g, ${addDays(W1, 1)}::date, ${addressHash(HOME, addDays(W1, 1))}, 'filler-' || g
          FROM generate_series(1, ${CAPS.impressionsPerAddressPerLinePerDay - CAPS.sessionsPerTokenPerLine - 3}) g`;
      const counted: number[] = [];
      for (let i = 0; i < 8; i += 1) {
        counted.push(await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { token: signServeToken('tr', now), session: `fresh-token-${i}` }), HOME, now));
      }
      expect(counted).toEqual([1, 1, 1, 0, 0, 0, 0, 0]);
      const [{ keys }] = await db.sql`SELECT count(*)::int AS keys FROM ads.impression_keys WHERE line_id = ${boards}`;
      expect(keys).toBe(CAPS.impressionsPerAddressPerLinePerDay);
      // Another address is not affected, and neither is another line from the capped address.
      expect(await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { session: 'someone-else-1' }), '198.51.100.9', now)).toBe(1);
      expect(await adsServe.recordEvents(report(lineId('queue'), [{ type: 'impression' }], { session: 'fresh-token-99', game: 'search' }), HOME, now)).toBe(1);
      // However many names were sent, the table has one row per real game plus "other".
      expect((await delivered(c.id)).map((d) => d.game).sort()).toEqual(['kickoff', 'other', 'search']);
    });

    it('counts shows, seconds and taps only for a session that has its impression, up to what one session can hold', async () => {
      const { a, c, lineId } = await running();
      const now = during(W1);
      const boards = lineId('boards');
      const result = lineId('result');
      // No impression yet: nothing counts, however much is sent.
      expect(await adsServe.recordEvents(report(boards, [{ type: 'show' }, { type: 'time', value: 500 }, { type: 'click' }]), HOME, now)).toBe(0);
      expect(await delivered(c.id)).toEqual([]);
      // With its impression, a session is hammered with "an hour in view" and a thousand taps.
      await adsServe.recordEvents(report(boards, [{ type: 'impression' }]), HOME, now);
      await adsServe.recordEvents(report(result, [{ type: 'impression' }], { game: 'full-time' }), HOME, now);
      for (let i = 0; i < 30; i += 1) {
        await adsServe.recordEvents(report(boards, Array.from({ length: 40 }, (_, n) => (n % 2 ? { type: 'time' as const, value: 3600 } : { type: 'show' as const }))), HOME, now);
      }
      await Promise.all(Array.from({ length: 25 }, () => adsServe.recordEvents(report(result, Array.from({ length: 40 }, (_, n) => ({ type: n % 2 ? 'click' as const : 'code' as const })), { game: 'full-time' }), HOME, now)));
      // Odd values count for nothing.
      await adsServe.recordEvents(report(boards, [{ type: 'time', value: -50 }, { type: 'time', value: Number.NaN }], { session: 'session-000002' }), HOME, now);
      expect(await delivered(c.id)).toEqual([
        { placement_id: 'boards', game: 'kickoff', impressions: 1, shows: CAPS.showsPerSession, seconds_in_view: CAPS.secondsPerSession, clicks: 0, code_copies: 0 },
        { placement_id: 'result', game: 'full-time', impressions: 1, shows: 0, seconds_in_view: 0, clicks: CAPS.clicksPerSession, code_copies: CAPS.codesPerSession },
      ]);
      // A delivery row is never pushed past a billion, whatever arrives...
      await db.sql`UPDATE ads.delivery SET impressions = 1000000000, seconds_in_view = 1000000000 WHERE campaign_id = ${c.id}`;
      await adsServe.recordEvents(report(boards, [{ type: 'impression' }, { type: 'time', value: 600 }], { session: 'session-000003' }), HOME, now);
      expect((await delivered(c.id))[0]).toMatchObject({ impressions: 1_000_000_000, seconds_in_view: 1_000_000_000 });
      // ...and rows that add up to more than an integer holds break neither the report nor settlement.
      await db.sql`UPDATE ads.delivery SET impressions = 2000000000, seconds_in_view = 2000000000 WHERE campaign_id = ${c.id}`;
      const r = await adsCampaigns.report(a.owner.id, c.id, now);
      expect(r.totals.impressions).toBe(4_000_000_000);
      expect(r.totals.secondsInView).toBe(4_000_000_000);
      expect((await adsCampaigns.list(a.owner.id, a.id)).campaigns[0].deliveredImpressions).toBe(4_000_000_000);
      expect(await runAdsSettlement(during(W1, 7))).toMatchObject({ finished: 1, shortfallCredits: 0 });
    });

    it('drops reports instead of queueing them when the database is busy', async () => {
      const { c, lineId } = await running();
      const now = during(W1);
      const boards = lineId('boards');
      // Many reports at once, each for a session of its own: only a few may be in flight, the rest are dropped.
      const results = await Promise.all(Array.from({ length: 40 }, (_, i) => adsServe.recordEvents(report(boards, [{ type: 'impression' }], { session: `burst-${String(i).padStart(4, '0')}` }), `198.51.100.${i}`, now)));
      const counted = results.filter((n) => n === 1).length;
      expect(counted).toBeGreaterThanOrEqual(1);
      expect(counted).toBeLessThanOrEqual(MAX_EVENTS_IN_FLIGHT);
      expect((await delivered(c.id))[0].impressions).toBe(counted);
      // Once they are through, reporting works again.
      expect(await adsServe.recordEvents(report(boards, [{ type: 'impression' }], { session: 'after-the-burst' }), HOME, now)).toBe(1);
    });

    it('ignores unknown lines, campaigns that are not running, and blocked advertisers', async () => {
      const { a, c, lineId } = await running();
      const now = during(W1);
      const boards = lineId('boards');
      expect(await adsServe.recordEvents(report(randomUUID(), [{ type: 'impression' }]), HOME, now)).toBe(0);
      await adsCampaigns.pause(a.owner.id, c.id, now);
      clearServeCache();
      expect(await adsServe.recordEvents(report(boards, [{ type: 'impression' }]), HOME, now)).toBe(0);
      expect((await adsServe.serve('TR', now)).boards.filter(Boolean)).toHaveLength(0);
      await adsCampaigns.resume(a.owner.id, c.id, now);
      clearServeCache();
      expect(await adsServe.recordEvents(report(boards, [{ type: 'impression' }]), HOME, now)).toBe(1);
      // A blocked advertiser is not served; unblocked, it is again.
      await adsAdmin.block(a.id);
      expect((await adsServe.serve('TR', now)).boards.filter(Boolean)).toHaveLength(0);
      expect((await adsAdmin.unblock(a.id)).status).toBe('active');
      expect((await adsServe.serve('TR', now)).boards.filter(Boolean)).toHaveLength(2);
    });
  });

  describe('settlement', () => {
    it('starts, finishes and credits the shortfall exactly once, however often and however concurrently it runs', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a); // $240, one board slot in Türkiye for a week
      await adsCampaigns.submit(a.owner.id, c.id);
      await adsCampaigns.approve(staffId, c.id);
      expect(await runAdsSettlement(during(W1, -1))).toMatchObject({ started: 0, finished: 0 });
      expect(await runAdsSettlement(during(W1, 0))).toMatchObject({ started: 1, finished: 0 });
      expect(await runAdsSettlement(during(W1, 0))).toMatchObject({ started: 0, finished: 0 });
      const detail = await adsCampaigns.get(a.owner.id, c.id);
      const promise = detail.campaign.promiseImpressions;
      // Deliver exactly a quarter of the promise.
      await db.sql`
        INSERT INTO ads.delivery (campaign_id, line_id, placement_id, market, day, game, device, impressions)
        VALUES (${c.id}, ${detail.lines[0].id}, 'boards', 'tr', ${W1}::date, 'kickoff', 'phone', ${Math.floor(promise / 4)})`;
      // The last day: still running.
      expect(await runAdsSettlement(during(W1, 6))).toMatchObject({ finished: 0 });
      const after = during(W1, 7);
      const runs = await Promise.all([runAdsSettlement(after), runAdsSettlement(after), runAdsSettlement(after)]);
      expect(runs.reduce((n, r) => n + r.finished, 0)).toBe(1);
      expect(runs.reduce((n, r) => n + r.shortfallCredits, 0)).toBe(1);
      expect(await runAdsSettlement(after)).toMatchObject({ finished: 0, shortfallCredits: 0 });
      const credits = (await ledgerOf(a.id)).filter((l) => l.kind === 'shortfall_credit');
      expect(credits).toEqual([{ kind: 'shortfall_credit', cash_cents: 0, credit_cents: Math.round(24000 * (1 - Math.floor(promise / 4) / promise)), campaign_id: c.id }]);
      const [row] = await db.sql`SELECT status, settled_at IS NOT NULL AS settled FROM ads.campaigns WHERE id = ${c.id}`;
      expect(row).toEqual({ status: 'done', settled: true });
      // The credit is valid for 30 days from the day it was given.
      const [adv] = await db.sql`SELECT credit_expires_on::text AS d FROM ads.advertisers WHERE id = ${a.id}`;
      expect(adv.d).toBe(addDays(adsToday(after), 30));
      // A finished campaign still holds its week.
      expect((await db.sql`SELECT 1 FROM ads.bookings WHERE campaign_id = ${c.id}`).length).toBe(1);
    });

    it('gives no credit when the promise was met, or when the advertiser left the campaign paused', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const met = await draft(a, { weeks: [W1] });
      const paused = await draft(a, { weeks: [W2] });
      for (const c of [met, paused]) {
        await adsCampaigns.submit(a.owner.id, c.id);
        await adsCampaigns.approve(staffId, c.id);
      }
      const detail = await adsCampaigns.get(a.owner.id, met.id);
      await db.sql`
        INSERT INTO ads.delivery (campaign_id, line_id, placement_id, market, day, game, device, impressions)
        VALUES (${met.id}, ${detail.lines[0].id}, 'boards', 'tr', ${W1}::date, 'kickoff', 'phone', ${detail.campaign.promiseImpressions})`;
      await adsCampaigns.pause(a.owner.id, paused.id);
      expect(await runAdsSettlement(during(W2, 8))).toMatchObject({ finished: 2, shortfallCredits: 0 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'shortfall_credit')).toEqual([]);
      expect(await db.sql`SELECT status FROM ads.campaigns WHERE id IN (${met.id}, ${paused.id})`).toEqual([{ status: 'done' }, { status: 'done' }]);
    });

    it('takes expired credit back once and never touches cash', async () => {
      const a = await advertiser({ cashCents: 20000 }); // $200 cash, $100 pilot + $200 match
      const later = new Date(`${addDays(TODAY, 31)}T12:00:00Z`);
      expect(await runAdsSettlement(new Date(`${addDays(TODAY, 30)}T12:00:00Z`))).toMatchObject({ creditExpiries: 0 });
      const runs = await Promise.all([runAdsSettlement(later), runAdsSettlement(later)]);
      expect(runs.reduce((n, r) => n + r.creditExpiries, 0)).toBe(1);
      expect(await runAdsSettlement(later)).toMatchObject({ creditExpiries: 0 });
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 0 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'credit_expiry')).toEqual([{ kind: 'credit_expiry', cash_cents: 0, credit_cents: -30000, campaign_id: null }]);
      // A new grant starts a new clock.
      await adsAdmin.credit(staffId, a.id, 5000, 'Sorry for the wait', later);
      const [adv] = await db.sql`SELECT credit_expires_on::text AS d FROM ads.advertisers WHERE id = ${a.id}`;
      expect(adv.d).toBe(addDays(adsToday(later), 30));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 5000 });
    });
  });

  describe('top-ups and credits', () => {
    it('credits a bank transfer once and matches only the first top-up, up to the cap', async () => {
      const a = await advertiser();
      const { topup } = await adsBilling.createTopup(a.owner, a.id, { amountCents: 40000, method: 'bank' }, null);
      expect(topup).toMatchObject({ status: 'pending', method: 'bank', amountCents: 40000 });
      expect(topup.reference).toMatch(/^QBA-[2-9A-HJ-NP-Z]{6}$/);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      const marks = await Promise.all([adsAdmin.markTopupPaid(staffId, topup.id), adsAdmin.markTopupPaid(staffId, topup.id), adsAdmin.markTopupPaid(staffId, topup.id)]);
      expect(marks.filter((m) => m.credited)).toHaveLength(1);
      expect(marks.every((m) => m.topup.status === 'paid')).toBe(true);
      // $400 in, matched up to the $250 cap.
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 40000, creditCents: 35000 });
      await addCash(a.owner, a.id, 10000);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 50000, creditCents: 35000 });
      const kinds = (await ledgerOf(a.id)).map((l) => l.kind).sort();
      expect(kinds).toEqual(['match_credit', 'pilot_credit', 'topup', 'topup']);
      const view = await adsBilling.view(a.owner.id, a.id);
      expect(view.wallet).toMatchObject({ cashCents: 50000, creditCents: 35000, matchCapCents: 25000, matchUsedCents: 25000 });
      expect(view.topups).toHaveLength(2);
      expect(view.ledger).toHaveLength(4);
    });

    it('tells staff about a bank transfer to invoice, and shows a waiting company the pilot credit it will get', async () => {
      const owner = await user();
      const { slug } = await adsAdmin.createInvite(staffId, { company: 'Invited Co', market: 'tr', creditCents: 25000 });
      const invited = await adsAccounts.create(owner.id, { name: 'Invited Co', country: 'TR', industry: 'retail', inviteSlug: slug });
      const plain = await advertiser({ verify: false });
      // Before the business check: the amount that is coming, nothing in the wallet yet.
      expect(await adsAccounts.get(owner.id, invited.id)).toMatchObject({ pendingPilotCreditCents: 25000, wallet: { creditCents: 0 } });
      expect((await adsAccounts.get(plain.owner.id, plain.id)).pendingPilotCreditCents).toBe(10000);
      // Staff see the same amount before they pass the check.
      const waiting = (await adsAdmin.advertisers()).advertisers;
      expect(waiting.find((x) => x.id === invited.id)).toMatchObject({ status: 'pending', pendingPilotCreditCents: 25000, market: 'tr' });
      expect(waiting.find((x) => x.id === plain.id)?.pendingPilotCreditCents).toBe(10000);
      await adsAdmin.verify(staffId, invited.id);
      expect(await adsAccounts.get(owner.id, invited.id)).toMatchObject({ pendingPilotCreditCents: 0, wallet: { creditCents: 25000 } });
      expect((await adsAdmin.advertisers()).advertisers.find((x) => x.id === invited.id)).toMatchObject({ status: 'active', pendingPilotCreditCents: 0, balance: { cashCents: 0, creditCents: 25000 } });

      const { topup } = await adsBilling.createTopup(owner, invited.id, { amountCents: 40000, method: 'bank' }, null);
      expect(mail.staffBankTopup).toHaveBeenCalledTimes(1);
      expect(mail.staffBankTopup).toHaveBeenCalledWith({ id: topup.id, advertiserName: 'Invited Co', amountCents: 40000, reference: topup.reference, requestedBy: owner.email });
      // A card top-up that cannot start asks nobody to send an invoice.
      expect(await code(adsBilling.createTopup(owner, invited.id, { amountCents: 40000, method: 'card' }, null))).toBe('503:CARD_UNAVAILABLE');
      expect(mail.staffBankTopup).toHaveBeenCalledTimes(1);
    });

    it('answers CARD_UNAVAILABLE without Stripe, and credits a Stripe session once however often its event arrives', async () => {
      const a = await advertiser();
      expect(await code(adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'card' }, null))).toBe('503:CARD_UNAVAILABLE');
      const create = vi.fn(async (params: { metadata: Record<string, string> }) => ({ id: `cs_test_${randomUUID()}`, url: 'https://checkout.stripe.test/pay', metadata: params.metadata }));
      const stripe = { checkout: { sessions: { create } } } as never;
      const { topup, checkoutUrl } = await adsBilling.createTopup(a.owner, a.id, { amountCents: 7500, method: 'card' }, stripe);
      expect(checkoutUrl).toBe('https://checkout.stripe.test/pay');
      const params = create.mock.calls[0][0] as { metadata: Record<string, string>; line_items: Array<{ price_data: { unit_amount: number; currency: string } }> };
      expect(params.metadata).toEqual({ kind: 'ads_topup', topupId: topup.id, advertiserId: a.id });
      expect(params.line_items[0].price_data).toMatchObject({ unit_amount: 7500, currency: 'usd' });
      expect((create.mock.calls[0][0] as { adaptive_pricing?: unknown }).adaptive_pricing).toEqual({ enabled: false });
      const session = (over: object = {}) => ({ id: 'cs_test_1', metadata: params.metadata, payment_status: 'paid', amount_total: 7500, currency: 'usd', payment_intent: `pi_${topup.id}`, ...over }) as never;
      const completed = { id: 'evt_1', type: 'checkout.session.completed' } as const;
      // Unpaid, or not the amount we asked for: nothing.
      await adsBilling.handleStripeEvent(completed, session({ payment_status: 'unpaid' }));
      await adsBilling.handleStripeEvent(completed, session({ amount_total: 100 }));
      await adsBilling.handleStripeEvent(completed, session({ currency: 'eur' }));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      // Paid, but not what we asked for: not credited, and staff are told (not only a log line).
      expect(mail.staffTopupMismatch).toHaveBeenCalledTimes(2);
      expect(mail.staffTopupMismatch).toHaveBeenCalledWith(expect.objectContaining({ topupId: topup.id, expectedCents: 7500, paidAmount: 100 }));
      await Promise.all([1, 2, 3, 4].map(() => adsBilling.handleStripeEvent(completed, session())));
      await adsBilling.handleStripeEvent({ id: 'evt_2', type: 'checkout.session.async_payment_succeeded' }, session());
      // A late "expired" never un-pays it.
      await adsBilling.handleStripeEvent({ id: 'evt_3', type: 'checkout.session.expired' }, session());
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 7500, creditCents: 17500 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'topup' || l.kind === 'match_credit')).toHaveLength(2);
      expect((await adsBilling.view(a.owner.id, a.id)).topups[0]).toMatchObject({ status: 'paid' });
      // Staff cannot mark a card top-up paid by hand; an expired session closes a pending one.
      const second = await adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'card' }, stripe);
      expect(await code(adsAdmin.markTopupPaid(staffId, second.topup.id))).toBe('409:CONFLICT');
      await adsBilling.handleStripeEvent({ id: 'evt_4', type: 'checkout.session.expired' }, session({ metadata: { ...params.metadata, topupId: second.topup.id } }));
      expect((await adsAdmin.topups('cancelled')).topups.map((t) => t.id)).toEqual([second.topup.id]);
      // Events without a usable id are ignored, not retried.
      await adsBilling.handleStripeEvent(completed, session({ metadata: { kind: 'ads_topup', topupId: 'nope' } }));
      await adsBilling.handleStripeEvent(completed, session({ metadata: { kind: 'ads_topup', topupId: randomUUID() } }));
    });

    it('releases the pilot credit once: the invite amount, or the default, never twice', async () => {
      const { slug } = await adsAdmin.createInvite(staffId, { company: 'Anadolu Sportswear', market: 'tr', creditCents: 30000 });
      expect(slug).toMatch(/^anadolu-sportswear-[0-9a-f]{8}$/);
      expect(await adsAccounts.openInvite(slug)).toEqual({ company: 'Anadolu Sportswear', market: 'tr', creditCents: 30000, brand: {} });
      const owner = await user();
      const invited = await adsAccounts.create(owner.id, { name: 'Anadolu', country: 'TR', industry: 'sport', inviteSlug: slug });
      expect(invited.status).toBe('pending');
      expect(await balanceOf(db.sql, invited.id)).toEqual({ cashCents: 0, creditCents: 0 });
      // One link, one account.
      expect(await code(adsAccounts.create((await user()).id, { name: 'Copycat', country: 'TR', industry: 'sport', inviteSlug: slug }))).toBe('409:CONFLICT');
      await Promise.all([adsAdmin.verify(staffId, invited.id), adsAdmin.verify(staffId, invited.id)]);
      await adsAdmin.block(invited.id);
      await adsAdmin.verify(staffId, invited.id);
      expect(await balanceOf(db.sql, invited.id)).toEqual({ cashCents: 0, creditCents: 30000 });
      expect(mail.advertiserVerified).toHaveBeenCalledWith(expect.objectContaining({ creditCents: 30000, validDays: 30 }));
      const plain = await advertiser();
      expect(await balanceOf(db.sql, plain.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      expect(await code(adsAccounts.create(owner.id, { name: 'Bet', country: 'TR', industry: 'betting' }))).toBe('422:INDUSTRY_BLOCKED');
    });

    it('pays an accepted proposal from the balance once', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const lead = await adsAccounts.createLead({ company: 'Co', email: 'x@example.com', wants: ['cup'], budget: '$2k', notes: '' });
      const p = await adsAdmin.createProposal(staffId, { leadId: lead.id, advertiserId: a.id, title: 'Weekend cup', items: ['Cup', 'Boards'], priceCents: 90000 });
      const results = await Promise.all([adsBilling.acceptProposal(a.owner.id, p.id), adsBilling.acceptProposal(a.owner.id, p.id)]);
      expect(results.map((r) => r.state)).toEqual(['accepted', 'accepted']);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000 - (90000 - 35000), creditCents: 0 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'hold')).toHaveLength(1);
      expect((await adsAdmin.leads()).leads.find((l) => l.id === lead.id)!.stage).toBe('won');
      const big = await adsAdmin.createProposal(staffId, { advertiserId: a.id, title: 'Too big', items: ['Everything'], priceCents: 9000000 });
      expect(await code(adsBilling.acceptProposal(a.owner.id, big.id))).toBe('409:INSUFFICIENT_FUNDS');
    });
  });

  describe('what the review found', () => {
    it('does not sell the daily game placement until it is switched on', async () => {
      const [daily] = await db.sql`SELECT enabled FROM ads.placements WHERE id = 'daily'`;
      expect(daily.enabled).toBe(false);
      expect((await adsCatalogue.get()).placements.map((p) => p.id)).toEqual(['boards', 'queue', 'result', 'home', 'tifo']);
      const a = await advertiser({ cashCents: 100000 });
      expect(await code(adsCampaigns.quote(a.owner.id, a.id, { lines: [{ placementId: 'daily', slots: 1 }], markets: ['tr'], weeks: [W1] }))).toBe('422:VALIDATION_ERROR');
      expect(await code(draft(a, { lines: [{ placementId: 'daily', slots: 1 }] }))).toBe('422:VALIDATION_ERROR');
      // A draft made while it was on sale cannot be sent once it is off.
      const c = await draft(a);
      await db.sql`UPDATE ads.campaign_lines SET placement_id = 'daily' WHERE campaign_id = ${c.id}`;
      expect(await code(adsCampaigns.submit(a.owner.id, c.id))).toBe('422:VALIDATION_ERROR');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
    });

    it('shrinks the promise and the price at stake by the time the advertiser kept the campaign paused', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a); // $240, one week
      await adsCampaigns.submit(a.owner.id, c.id);
      await adsCampaigns.approve(staffId, c.id);
      await runAdsSettlement(during(W1, 0));
      // Paused at noon on day 2, resumed at noon on the last day: five of the seven days.
      await adsCampaigns.pause(a.owner.id, c.id, during(W1, 1));
      const resumed = await adsCampaigns.resume(a.owner.id, c.id, during(W1, 6));
      expect(resumed.campaign).toMatchObject({ status: 'running', pausedAt: null, pausedSeconds: 5 * 86400 });
      // The report holds the campaign to the same, smaller promise as settlement will.
      const promised = resumed.campaign.promiseImpressions;
      expect(await adsCampaigns.report(a.owner.id, c.id, during(W1, 6))).toMatchObject({
        promiseImpressions: promised, pausedSeconds: 5 * 86400, promiseDueImpressions: Math.round(promised * (2 / 7)),
      });
      expect(await runAdsSettlement(during(W1, 7))).toMatchObject({ finished: 1, shortfallCredits: 1 });
      // Nothing was delivered. Without the pause that would be the whole $240 back; it is two sevenths of it.
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'shortfall_credit')).toEqual([
        { kind: 'shortfall_credit', cash_cents: 0, credit_cents: Math.round(24000 * (2 / 7)), campaign_id: c.id },
      ]);
    });

    it('owes nothing when the two unpaused days delivered their share, and counts a pause before the first day as nothing', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      await adsCampaigns.submit(a.owner.id, c.id);
      await adsCampaigns.approve(staffId, c.id);
      // Paused and resumed before the flight: no paused time inside the booked week.
      await adsCampaigns.pause(a.owner.id, c.id, during(W1, -5));
      expect((await adsCampaigns.resume(a.owner.id, c.id, during(W1, -4))).campaign).toMatchObject({ status: 'scheduled', pausedSeconds: 0 });
      await runAdsSettlement(during(W1, 0));
      await adsCampaigns.pause(a.owner.id, c.id, during(W1, 1));
      await adsCampaigns.resume(a.owner.id, c.id, during(W1, 6));
      const detail = await adsCampaigns.get(a.owner.id, c.id);
      await db.sql`
        INSERT INTO ads.delivery (campaign_id, line_id, placement_id, market, day, game, device, impressions)
        VALUES (${c.id}, ${detail.lines[0].id}, 'boards', 'tr', ${W1}::date, 'kickoff', 'phone', ${Math.ceil(detail.campaign.promiseImpressions * (2 / 7))})`;
      expect(await runAdsSettlement(during(W1, 7))).toMatchObject({ finished: 1, shortfallCredits: 0 });
    });

    it('lets the advertiser cancel an order still in review at any date, and releases one nobody reviewed by its first day', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const [one, two] = [await draft(a, { weeks: [W1] }), await draft(a, { weeks: [W1], markets: ['ge'] })];
      await adsCampaigns.submit(a.owner.id, one.id);
      await adsCampaigns.submit(a.owner.id, two.id);
      const held = await balanceOf(db.sql, a.id);
      expect(held.cashCents + held.creditCents).toBe(135000 - 24000 - 7000);
      // By hand, after the first day has come and gone.
      expect((await adsCampaigns.cancel(a.owner.id, one.id, during(W1, 3))).campaign.status).toBe('cancelled');
      // By settlement, on the first day.
      expect(await runAdsSettlement(during(W1, -1))).toMatchObject({ unreviewed: 0 });
      const runs = await Promise.all([runAdsSettlement(during(W1, 0)), runAdsSettlement(during(W1, 0))]);
      expect(runs.reduce((n, r) => n + r.unreviewed, 0)).toBe(1);
      expect(await runAdsSettlement(during(W1, 0))).toMatchObject({ unreviewed: 0, started: 0 });
      const [row] = await db.sql`SELECT status, review_note FROM ads.campaigns WHERE id = ${two.id}`;
      expect(row).toEqual({ status: 'cancelled', review_note: 'Not reviewed in time' });
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'release')).toHaveLength(2);
      expect((await db.sql`SELECT 1 FROM ads.bookings WHERE campaign_id IN (${one.id}, ${two.id})`).length).toBe(0);
      expect(mail.campaignNotReviewed).toHaveBeenCalledTimes(1);
      expect(mail.campaignNotReviewed).toHaveBeenCalledWith(expect.objectContaining({ id: two.id, priceCents: 7000 }));
      // It can no longer be approved.
      expect(await code(adsCampaigns.approve(staffId, two.id))).toBe('409:CONFLICT');
    });

    it('never spends credit past its end date, and returned credit keeps its date or gets a week, not a new term', async () => {
      const expire = (id: string, day: string) => db.sql`UPDATE ads.advertisers SET credit_expires_on = ${day}::date WHERE id = ${id}`;
      const expiry = async (id: string) => (await db.sql`SELECT credit_expires_on::text AS d FROM ads.advertisers WHERE id = ${id}`)[0].d as string | null;
      // 1. Expired, not yet swept by settlement: the order is paid in cash and the credit is taken back.
      const a = await advertiser({ cashCents: 50000 }); // + $350 credit
      await expire(a.id, addDays(TODAY, -1));
      const first = await adsCampaigns.submit(a.owner.id, (await draft(a)).id);
      expect(first.campaign).toMatchObject({ creditCents: 0, cashCents: 24000 });
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 26000, creditCents: 0 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'credit_expiry')).toEqual([{ kind: 'credit_expiry', cash_cents: 0, credit_cents: -35000, campaign_id: null }]);
      // The same for a proposal.
      const b = await advertiser({ cashCents: 50000 });
      await expire(b.id, addDays(TODAY, -1));
      const p = await adsAdmin.createProposal(staffId, { advertiserId: b.id, title: 'Cup', items: ['Cup'], priceCents: 40000 });
      await adsBilling.acceptProposal(b.owner.id, p.id);
      expect(await balanceOf(db.sql, b.id)).toEqual({ cashCents: 10000, creditCents: 0 });

      // 2. Credit held by an order comes back with the date it had.
      const c = await advertiser(); // $100 credit, 30 days
      const date = await expiry(c.id);
      const order = await draft(c, { markets: ['ge'] }); // $70, all from credit
      await adsCampaigns.submit(c.owner.id, order.id);
      await adsCampaigns.reject(staffId, order.id, 'no');
      expect([await expiry(c.id), await balanceOf(db.sql, c.id)]).toEqual([date, { cashCents: 0, creditCents: 10000 }]);

      // 3. ...and if that date passed while it was held, it gets a week: the credit left outside the hold is gone.
      await adsCampaigns.patch(c.owner.id, order.id, { name: 'Again' });
      await adsCampaigns.submit(c.owner.id, order.id);
      await expire(c.id, addDays(TODAY, -1));
      await adsCampaigns.reject(staffId, order.id, 'no again');
      expect(await expiry(c.id)).toBe(addDays(TODAY, RETURNED_CREDIT_GRACE_DAYS));
      expect(await balanceOf(db.sql, c.id)).toEqual({ cashCents: 0, creditCents: 7000 });
      // A new grant cannot bring expired credit back to life either.
      await expire(c.id, addDays(TODAY, -1));
      await adsAdmin.credit(staffId, c.id, 500, 'small thing');
      expect(await balanceOf(db.sql, c.id)).toEqual({ cashCents: 0, creditCents: 500 });
    });

    it('cancels a top-up nobody paid, by hand and when it has waited too long', async () => {
      const [a, b] = [await advertiser(), await advertiser()];
      const { topup } = await adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'bank' }, null);
      expect(await code(adsBilling.cancelTopup(b.owner.id, b.id, topup.id, null))).toBe('404:NOT_FOUND');
      expect(await code(adsBilling.cancelTopup(b.owner.id, a.id, topup.id, null))).toBe('404:NOT_FOUND');
      expect((await adsBilling.cancelTopup(a.owner.id, a.id, topup.id, null)).topup.status).toBe('cancelled');
      expect((await adsBilling.cancelTopup(a.owner.id, a.id, topup.id, null)).topup.status).toBe('cancelled');
      expect(await code(adsAdmin.markTopupPaid(staffId, topup.id))).toBe('409:CONFLICT');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      // A paid one cannot be cancelled.
      const paid = await adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'bank' }, null);
      await adsAdmin.markTopupPaid(staffId, paid.topup.id);
      expect(await code(adsBilling.cancelTopup(a.owner.id, a.id, paid.topup.id, null))).toBe('409:CONFLICT');
      // A card one closes its payment page too.
      const expireSession = vi.fn(async () => ({}));
      const stripe = { checkout: { sessions: { create: vi.fn(async () => ({ id: 'cs_cancel_me', url: 'https://checkout.stripe.test/pay' })), expire: expireSession } } } as never;
      const card = await adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'card' }, stripe);
      await adsBilling.cancelTopup(a.owner.id, a.id, card.topup.id, stripe);
      expect(expireSession).toHaveBeenCalledWith('cs_cancel_me');
      // Ten open ones no longer lock a company out for good: old ones are closed by settlement.
      const open = [];
      for (let i = 0; i < 10; i += 1) open.push((await adsBilling.createTopup(b.owner, b.id, { amountCents: 5000, method: 'bank' }, null)).topup.id);
      expect(await code(adsBilling.createTopup(b.owner, b.id, { amountCents: 5000, method: 'bank' }, null))).toBe('409:CONFLICT');
      await adsBilling.cancelTopup(b.owner.id, b.id, open[0], null);
      expect(await code(adsBilling.createTopup(b.owner, b.id, { amountCents: 5000, method: 'bank' }, null))).toBe('ok');
      await db.sql`UPDATE ads.topups SET created_at = now() - interval '31 days' WHERE id = ${open[1]}`;
      await db.sql`UPDATE ads.topups SET created_at = now() - interval '29 days' WHERE id = ${open[2]}`;
      await db.sql`UPDATE ads.topups SET method = 'card', created_at = now() - interval '3 days' WHERE id = ${open[3]}`;
      await db.sql`UPDATE ads.topups SET method = 'card', created_at = now() - interval '1 day' WHERE id = ${open[4]}`;
      expect((await runAdsSettlement()).topupsClosed).toBe(2);
      const states = await db.sql<Array<{ id: string; status: string }>>`SELECT id, status FROM ads.topups WHERE id IN ${db.sql(open.slice(1, 5))}`;
      expect(open.slice(1, 5).map((id) => states.find((t) => t.id === id)!.status)).toEqual(['cancelled', 'pending', 'cancelled', 'pending']);
    });

    it('takes a refunded or disputed card payment back out of the balance, once, and puts a won dispute back', async () => {
      const a = await advertiser(); // $100 pilot credit
      const stripe = { checkout: { sessions: { create: vi.fn(async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.stripe.test/pay' })) } } } as never;
      const { topup } = await adsBilling.createTopup(a.owner, a.id, { amountCents: 20000, method: 'card' }, stripe);
      const pi = `pi_${randomUUID()}`;
      expect(await adsBilling.ownsPayment(pi)).toBe(false);
      await adsBilling.handleStripeEvent({ id: 'evt_paid', type: 'checkout.session.completed' }, {
        id: 'cs_x', metadata: { kind: 'ads_topup', topupId: topup.id }, payment_status: 'paid', amount_total: 20000, currency: 'usd', payment_intent: pi,
      } as never);
      expect(await adsBilling.ownsPayment(pi)).toBe(true);
      expect(await adsBilling.ownsPayment('pi_some_player_purchase')).toBe(false);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 30000 }); // $200 cash, $100 pilot + $200 match
      const state = { refunded: 0, disputes: [] as Array<{ status: string; amount: number }> };
      const client = {
        charges: { list: vi.fn(async () => ({ data: [{ status: 'succeeded', amount_refunded: state.refunded }, { status: 'failed', amount_refunded: 99999 }] })) },
        disputes: { list: vi.fn(async () => ({ data: state.disputes })) },
      };
      const event = (type: string) => ({ id: `evt_${randomUUID()}`, type }) as never;
      const refunds = async () => (await ledgerOf(a.id)).filter((l) => l.kind === 'refund').map((l) => [l.cash_cents, l.credit_cents]);

      // Nothing returned yet: nothing written.
      await adsBilling.handleStripeReversal(event('refund.created'), pi, client);
      expect(await refunds()).toEqual([]);
      // A quarter refunded: a quarter of the cash and of the match credit it earned, however often Stripe says so.
      state.refunded = 5000;
      await Promise.all([1, 2, 3].map(() => adsBilling.handleStripeReversal(event('charge.refunded'), pi, client)));
      await adsBilling.handleStripeReversal(event('refund.updated'), pi, client);
      expect(await refunds()).toEqual([[-5000, -5000]]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 15000, creditCents: 25000 });
      expect(mail.staffTopupReversed).toHaveBeenCalledTimes(1);
      expect(mail.staffTopupReversed).toHaveBeenCalledWith(expect.objectContaining({ topupId: topup.id, cashCents: -5000, creditCents: -5000, totalReversedCents: 5000, cashBalanceCents: 15000 }));
      // The rest is disputed: an inquiry takes nothing, an open dispute takes the money.
      state.disputes = [{ status: 'warning_needs_response', amount: 15000 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.created'), pi, client);
      expect(await refunds()).toEqual([[-5000, -5000]]);
      state.disputes = [{ status: 'needs_response', amount: 15000 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.funds_withdrawn'), pi, client);
      await adsBilling.handleStripeReversal(event('charge.dispute.updated'), pi, client);
      expect(await refunds()).toEqual([[-5000, -5000], [-15000, -15000]]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      // Never more than the top-up, whatever Stripe adds up to.
      state.disputes = [{ status: 'lost', amount: 999999 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.closed'), pi, client);
      expect(await refunds()).toHaveLength(2);
      // The dispute is won: the money, and the match credit, come back.
      state.disputes = [{ status: 'won', amount: 15000 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.funds_reinstated'), pi, client);
      await adsBilling.handleStripeReversal(event('charge.dispute.closed'), pi, client);
      expect(await refunds()).toEqual([[-5000, -5000], [-15000, -15000], [15000, 15000]]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 15000, creditCents: 25000 });
    });

    it('takes cash below zero when a refunded top-up was already spent, but never credit', async () => {
      const a = await advertiser();
      const stripe = { checkout: { sessions: { create: vi.fn(async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.stripe.test/pay' })) } } } as never;
      const { topup } = await adsBilling.createTopup(a.owner, a.id, { amountCents: 20000, method: 'card' }, stripe);
      const pi = `pi_${randomUUID()}`;
      await adsBilling.handleStripeEvent({ id: 'evt_paid', type: 'checkout.session.completed' }, {
        id: 'cs_y', metadata: { kind: 'ads_topup', topupId: topup.id }, payment_status: 'paid', amount_total: 20000, currency: 'usd', payment_intent: pi,
      } as never);
      // Spend all of it: $300 credit and $155 of the $200 cash on a takeover.
      const c = await draft(a, { lines: [{ placementId: 'boards', slots: 2 }], markets: ['tr'], weeks: [W1] });
      await adsCampaigns.submit(a.owner.id, c.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000 - 15500, creditCents: 0 });
      const client = { charges: { list: async () => ({ data: [{ status: 'succeeded', amount_refunded: 20000 }] }) }, disputes: { list: async () => ({ data: [] }) } };
      await adsBilling.handleStripeReversal({ id: 'evt_r', type: 'charge.refunded' }, pi, client);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: -15500, creditCents: 0 });
      expect(mail.staffTopupReversed).toHaveBeenCalledWith(expect.objectContaining({ cashCents: -20000, creditCents: -0, cashBalanceCents: -15500 }));
      // In debt, nothing more can be ordered, with or without credit.
      await adsAdmin.credit(staffId, a.id, 1000, 'test');
      const next = await draft(a, { markets: ['ge'], weeks: [W2] });
      expect(await code(adsCampaigns.submit(a.owner.id, next.id))).toBe('409:INSUFFICIENT_FUNDS');
      // A payment that is not an ads top-up changes nothing.
      await adsBilling.handleStripeReversal({ id: 'evt_o', type: 'charge.refunded' }, 'pi_unknown', client);
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'refund')).toHaveLength(1);
    });

    it('grants goodwill credit once per key, and keeps money records when an advertiser row is deleted', async () => {
      const a = await advertiser();
      const key = `ticket-${randomUUID()}`;
      const results = await Promise.all([adsAdmin.credit(staffId, a.id, 2500, 'Late approval', new Date(), key), adsAdmin.credit(staffId, a.id, 2500, 'Late approval', new Date(), key)]);
      expect(results.map((r) => r.credited).sort()).toEqual([false, true]);
      expect((await adsAdmin.credit(staffId, a.id, 2500, 'Late approval', new Date(), key)).credited).toBe(false);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 12500 });
      // Another key, or none, is a new grant; the same key for another company is its own.
      expect((await adsAdmin.credit(staffId, a.id, 100, 'again', new Date(), `${key}-2`)).credited).toBe(true);
      expect((await adsAdmin.credit(staffId, a.id, 100, 'no key')).credited).toBe(true);
      expect((await adsAdmin.credit(staffId, (await advertiser()).id, 100, 'other company', new Date(), key)).credited).toBe(true);
      await expect(db.sql`DELETE FROM ads.advertisers WHERE id = ${a.id}`).rejects.toThrow(/foreign key/);
      // A company that has not passed the business check cannot send invitation emails.
      const pending = await advertiser({ verify: false });
      expect(await code(adsAccounts.inviteMember(pending.owner.id, pending.id, { email: 'someone@example.com', role: 'viewer' }))).toBe('409:ADVERTISER_NOT_VERIFIED');
      expect(mail.memberInvite).not.toHaveBeenCalled();
      // Unblocking a company that was never verified puts it back to pending, not active.
      await adsAdmin.block(pending.id);
      expect((await adsAdmin.unblock(pending.id)).status).toBe('pending');
    });
  });

  describe('who may see and do what', () => {
    it('never lets a member of one company read or change another company', async () => {
      const [a, b] = [await advertiser({ cashCents: 100000 }), await advertiser({ cashCents: 100000 })];
      const cb = await draft(b);
      const pb = await adsAdmin.createProposal(staffId, { advertiserId: b.id, title: 'T', items: ['x'], priceCents: 100 });
      const intruder = a.owner.id;
      const attempts = [
        adsAccounts.get(intruder, b.id), adsAccounts.patch(intruder, b.id, { name: 'Mine now' }), adsAccounts.listCreatives(intruder, b.id),
        adsAccounts.createCreative(intruder, b.id, { name: 'x', spec: { text: 'X', line: '', bg: '#000000', fg: '#FFFFFF' } }),
        adsAccounts.listMembers(intruder, b.id), adsAccounts.inviteMember(intruder, b.id, { email: 'me@example.com', role: 'owner' }),
        adsAccounts.removeMember(intruder, b.id, b.owner.id),
        adsCampaigns.quote(intruder, b.id, { lines: [], markets: [], weeks: [] }), adsCampaigns.list(intruder, b.id),
        adsCampaigns.create(intruder, b.id, { name: 'x', goal: 'seen', lines: [], markets: [], weeks: [], creativeId: null, card: { headline: '', line: '', code: '', url: '' } }),
        adsCampaigns.get(intruder, cb.id), adsCampaigns.patch(intruder, cb.id, { name: 'x' }), adsCampaigns.submit(intruder, cb.id),
        adsCampaigns.pause(intruder, cb.id), adsCampaigns.resume(intruder, cb.id), adsCampaigns.cancel(intruder, cb.id), adsCampaigns.report(intruder, cb.id),
        adsBilling.view(intruder, b.id), adsBilling.createTopup(a.owner, b.id, { amountCents: 5000, method: 'bank' }, null),
        adsBilling.listProposals(intruder, b.id), adsBilling.acceptProposal(intruder, pb.id),
        adsAccounts.listOwnLeads(intruder, b.id), adsAccounts.createOwnLead(intruder, b.id, { company: 'x', email: 'x@example.com', wants: [], budget: '', notes: '' }),
      ];
      expect(await Promise.all(attempts.map(code))).toEqual(attempts.map(() => '404:NOT_FOUND'));
      // Nor can A attach B's creative to its own campaign.
      const bCreative = (await adsAccounts.listCreatives(b.owner.id, b.id)).creatives[0];
      expect(await code(adsCampaigns.patch(a.owner.id, (await draft(a)).id, { creativeId: bCreative.id }))).toBe('422:VALIDATION_ERROR');
      expect((await adsAccounts.me({ id: intruder, email: null })).advertisers.map((x) => x.id)).toEqual([a.id]);
      expect((await adsCampaigns.get(b.owner.id, cb.id)).campaign.name).toBe('Spring');
    });

    it('limits each role to its area, through the real invitation flow', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      const join = async (role: 'manager' | 'creative' | 'billing' | 'viewer') => {
        const member = await user();
        await adsAccounts.inviteMember(a.owner.id, a.id, { email: member.email, role });
        const token = mail.memberInvite.mock.calls.at(-1)![0].token as string;
        // Someone else's account cannot use the link, and it works once.
        expect(await code(adsAccounts.acceptInvite(await user(), token))).toBe('403:AUTHORIZATION_ERROR');
        expect((await adsAccounts.acceptInvite(member, token)).advertiser).toMatchObject({ id: a.id, role });
        expect(await code(adsAccounts.acceptInvite(member, token))).toBe('404:NOT_FOUND');
        return member;
      };
      const [manager, creative, billing, viewer] = [await join('manager'), await join('creative'), await join('billing'), await join('viewer')];
      const spec = { text: 'X', line: '', bg: '#000000', fg: '#FFFFFF' };
      const can = async (who: { id: string; email: string }) => ({
        read: await code(adsCampaigns.get(who.id, c.id)),
        campaign: await code(adsCampaigns.patch(who.id, c.id, { name: 'Renamed' })),
        creative: await code(adsAccounts.createCreative(who.id, a.id, { name: 'c', spec })),
        topup: await code(adsBilling.createTopup(who, a.id, { amountCents: 5000, method: 'bank' }, null)),
        account: await code(adsAccounts.patch(who.id, a.id, { taxId: 'TR1' })),
        invite: await code(adsAccounts.inviteMember(who.id, a.id, { email: `${randomUUID()}@example.com`, role: 'viewer' })),
      });
      const no = '403:AUTHORIZATION_ERROR';
      expect(await can(manager)).toEqual({ read: 'ok', campaign: 'ok', creative: 'ok', topup: no, account: no, invite: no });
      expect(await can(creative)).toEqual({ read: 'ok', campaign: no, creative: 'ok', topup: no, account: no, invite: no });
      expect(await can(billing)).toEqual({ read: 'ok', campaign: no, creative: no, topup: 'ok', account: no, invite: no });
      expect(await can(viewer)).toEqual({ read: 'ok', campaign: no, creative: no, topup: no, account: no, invite: no });
      expect(await code(adsCampaigns.submit(viewer.id, c.id))).toBe(no);
      expect(await code(adsCampaigns.submit(billing.id, c.id))).toBe(no);
      // Only an owner removes others; anyone may leave; the last owner stays.
      expect(await code(adsAccounts.removeMember(manager.id, a.id, viewer.id))).toBe(no);
      expect(await code(adsAccounts.removeMember(viewer.id, a.id, viewer.id))).toBe('ok');
      expect(await code(adsCampaigns.get(viewer.id, c.id))).toBe('404:NOT_FOUND');
      expect(await code(adsAccounts.removeMember(a.owner.id, a.id, a.owner.id))).toBe('409:CONFLICT');
      expect(await code(adsAccounts.removeMember(a.owner.id, a.id, manager.id))).toBe('ok');
      // Owners see open invitations; others do not.
      await adsAccounts.inviteMember(a.owner.id, a.id, { email: 'late@example.com', role: 'viewer' });
      expect((await adsAccounts.listMembers(a.owner.id, a.id)).invites.map((i) => i.email)).toEqual(['late@example.com']);
      expect((await adsAccounts.listMembers(billing.id, a.id)).invites).toEqual([]);
    });

    it('stops a blocked advertiser from writing, but not from reading', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      await adsAdmin.block(a.id);
      expect(await code(adsCampaigns.submit(a.owner.id, c.id))).toBe('403:ADVERTISER_BLOCKED');
      expect(await code(adsCampaigns.patch(a.owner.id, c.id, { name: 'x' }))).toBe('403:ADVERTISER_BLOCKED');
      expect(await code(adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'bank' }, null))).toBe('403:ADVERTISER_BLOCKED');
      expect(await code(adsBilling.view(a.owner.id, a.id))).toBe('ok');
    });

    it('refuses to approve an order of a blocked advertiser, says why, and approves it once the block is lifted', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      await adsCampaigns.submit(a.owner.id, c.id);
      await adsAdmin.block(a.id);
      const refusal = await adsCampaigns.approve(staffId, c.id).then(() => null, (e: { statusCode?: number; message?: string }) => e);
      expect(refusal).toMatchObject({ statusCode: 409, message: expect.stringMatching(/blocked\. Unblock it/) });
      // Nothing moved: still in review, the money still held, no email.
      const [row] = await db.sql`SELECT status FROM ads.campaigns WHERE id = ${c.id}`;
      expect(row.status).toBe('review');
      expect(mail.campaignApproved).not.toHaveBeenCalled();
      await adsAdmin.unblock(a.id);
      expect((await adsCampaigns.approve(staffId, c.id)).campaign.status).toBe('scheduled');
    });
  });

  describe('custom deals', () => {
    it('keeps a signed-in company\'s requests with its account, and a proposal moves the request along', async () => {
      const [a, b] = [await advertiser({ cashCents: 100000 }), await advertiser()];
      const lead = await adsAccounts.createOwnLead(a.owner.id, a.id, { company: 'Co', email: a.owner.email, wants: ['cup'], budget: '$1,000 to $5,000', notes: 'A weekend cup' });
      await adsAccounts.createLead({ company: 'Stranger', email: 'stranger@example.com', wants: [], budget: '', notes: '' });
      expect(mail.staffNewLead).toHaveBeenCalledTimes(2);
      expect((await adsAccounts.listOwnLeads(a.owner.id, a.id)).leads).toMatchObject([{ id: lead.id, wants: ['cup'], stage: 'new', notes: 'A weekend cup' }]);
      expect((await adsAccounts.listOwnLeads(b.owner.id, b.id)).leads).toEqual([]);
      expect((await adsAdmin.leads()).leads.find((l) => l.id === lead.id)).toMatchObject({ advertiserId: a.id, stage: 'new' });

      // Sending the proposal is what moves the lead: no second call is needed.
      const proposal = await adsAdmin.createProposal(staffId, { leadId: lead.id, advertiserId: a.id, title: 'Co Cup', items: ['A weekend knockout'], priceCents: 30000 });
      expect((await adsAccounts.listOwnLeads(a.owner.id, a.id)).leads[0].stage).toBe('proposal');
      await adsBilling.acceptProposal(a.owner.id, proposal.id);
      expect((await adsAccounts.listOwnLeads(a.owner.id, a.id)).leads[0].stage).toBe('won');
      // Credit first ($100 pilot + $250 match), cash untouched.
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 5000 });
    });
  });

  describe('staff', () => {
    it('edits the rate card, and prices follow; sums up the overview', async () => {
      const a = await advertiser({ cashCents: 100000 });
      await adsCampaigns.submit(a.owner.id, (await draft(a)).id);
      const overview = await adsAdmin.overview();
      expect(overview).toMatchObject({ bookedCents: 24000, queueCount: 1 });
      expect(overview.boardSellThrough).toBeCloseTo(1 / (8 * 10 * 8), 4);
      expect((await adsCampaigns.queue()).campaigns[0]).toMatchObject({ priceCents: 24000, advertiser: { id: a.id }, creative: { status: 'review' } });
      const listed = (await adsAdmin.advertisers()).advertisers.find((x) => x.id === a.id)!;
      expect(listed).toMatchObject({ status: 'active', market: 'tr', bookedCents: 24000, ownerEmail: a.owner.email });
      const card = await adsAdmin.putRateCard(staffId, {
        placements: [{ id: 'boards', rates: [6400, 4800, 2800], enabled: true }],
        markets: [{ code: 'de', tier: 0, enabled: false }],
        settings: { pricing: { minCents: 4000, roundCents: 500, multiMarketMin: 3, multiMarketDiscount: 0.1 } },
      });
      expect(card.settings.pricing.multiMarketMin).toBe(3);
      const catalogue = await adsCatalogue.get();
      expect(catalogue.placements.find((p) => p.id === 'boards')!.unitPrices.tr).toBe(48500); // twice the rate on the unrounded figure, then rounded to $5
      expect(catalogue.markets.map((m) => m.code)).not.toContain('de');
      expect(await code(adsAdmin.putRateCard(staffId, { placements: [{ id: 'nope', rates: [1, 1, 1], enabled: true }], markets: [] }))).toBe('422:VALIDATION_ERROR');
      // The order already sent keeps its price.
      expect((await adsCampaigns.queue()).campaigns[0].priceCents).toBe(24000);
      await adsAdmin.putRateCard(staffId, {
        placements: [{ id: 'boards', rates: [3200, 2400, 1400], enabled: true }], markets: [{ code: 'de', tier: 0, enabled: true }],
        settings: { pricing: { minCents: 4000, roundCents: 500, multiMarketMin: 5, multiMarketDiscount: 0.15 } },
      });
    });

    it('stores a fresh inventory from the snapshot and keeps the last good one when the snapshot is unusable', async () => {
      const visitorsByDay = (n: number) => Array.from({ length: n }, (_, i) => ({ date: addDays('2027-01-10', i - n + 1), visitors: 1000, pageviews: 10000 }));
      const site = (n: number, visitors: number) => ({
        connected: true, source: 'own', visitorsByDay: visitorsByDay(n),
        topCountries: [{ country: 'TR', visitors: visitors / 4 }, { country: 'GE', visitors: visitors / 8 }, { country: 'JP', visitors: visitors / 16 }],
        topReferrers: [], topPages: [{ path: '/play', views: 50000 }], funnel: { visitors, signups: 0, firstMatch: 0 },
      });
      const overview = (computedAt: string, visitors7: number) => ({
        computedAt, website: { 7: site(7, visitors7), 30: site(30, visitors7 * 3), 90: site(90, visitors7 * 6) },
        core: { games: ['ranked', 'grid', 'auction', 'daily', 'room_zone_match', 'room_draft', 'room_tenable'].flatMap((mode) => Array.from({ length: 9 }, (_, i) => ({ day: addDays('2027-01-10', -i), mode, games: 100 }))) },
      }) as never;
      const next = await refreshInventory(async () => overview('2027-01-10T08:00:00.000Z', 80000));
      // ranked + room_zone_match = 1,400 a week; boards add grid and the one stage room; today's games are not counted.
      expect(next?.bases).toEqual({ kickoff: 1400, board: 2800, queue: 2100, result: 4200, daily: 700, home: 50000 });
      expect(next?.share).toMatchObject({ tr: 0.25, ge: 0.125 });
      // Markets missing from the snapshot's top countries keep their last figure, capped by the smallest listed country (5,000).
      expect(next?.weekVisitors).toMatchObject({ tr: 20000, ge: 10000, br: 5000, gb: 4004, de: 1527 });
      expect(next?.weekVisitors.row).toBe(80000 - 20000 - 10000 - (5000 + 4004 + 2887 + 2895 + 2763 + 3086 + 1527));
      clearRateCardCache();
      expect((await adsCatalogue.get()).traffic).toMatchObject({ asOf: '2027-01-10T08:00:00.000Z', visitors7: 80000, views7: 70000 });
      // The same snapshot, an older one, an empty one, an unreadable one: the stored inventory stays.
      expect(await refreshInventory(async () => overview('2027-01-10T08:00:00.000Z', 99999))).toBeNull();
      expect(await refreshInventory(async () => overview('2027-01-09T08:00:00.000Z', 99999))).toBeNull();
      expect(await refreshInventory(async () => overview('2027-01-11T08:00:00.000Z', 0))).toBeNull();
      expect(await refreshInventory(async () => { throw new Error('Snapshot unavailable'); })).toBeNull();
      clearRateCardCache();
      expect((await adsCatalogue.get()).traffic.visitors7).toBe(80000);
      await db.sql`UPDATE ads.settings SET value = 'null' WHERE key = 'inventory'`;
    });
  });
});
