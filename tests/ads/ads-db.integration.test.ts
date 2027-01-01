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
const { adsCampaigns, reportCsv } = await import('../../src/modules/ads/ads.campaigns.js');
const { adsCatalogue } = await import('../../src/modules/ads/ads.catalogue.js');
const { adsServe, clearServeCache, CAPS, MAX_EVENTS_IN_FLIGHT } = await import('../../src/modules/ads/ads.serve.js');
const { addressHash, readServeToken, signServeToken, SERVE_TOKEN_TTL_MS } = await import('../../src/modules/ads/ads.config.js');
const { runAdsSettlement } = await import('../../src/modules/ads/ads.settlement.js');
const { clearRateCardCache, refreshInventory } = await import('../../src/modules/ads/ads.rate-card.js');
const { balanceOf, RETURNED_CREDIT_GRACE_DAYS } = await import('../../src/modules/ads/ads.money.js');
const { addDays, adsToday, upcomingWeeks } = await import('../../src/modules/ads/ads.weeks.js');
const { cellSpendCents } = await import('../../src/modules/ads/ads.pricing.js');

const MIGRATION = join(__dirname, '../../supabase/migrations/20261227100000_ads_manager.sql');
const CPM_MIGRATION = join(__dirname, '../../supabase/migrations/20261228100000_ads_cpm.sql');
const REVERSAL_MIGRATION = join(__dirname, '../../supabase/migrations/20261231150000_ads_topup_reversal_version.sql');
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
/** A fortnight that starts a week from today: always far enough ahead to be sent. */
const START = addDays(TODAY, 7);
const END = addDays(START, 13);
const at = (day: string, offset = 0, hour = 12) => new Date(`${addDays(day, offset)}T${String(hour).padStart(2, '0')}:00:00Z`);
/** The second day of the flight, at noon. */
const NOW = at(START, 1);
/** Sellable viewable impressions of the boards over the fortnight, from the built-in inventory. */
const openBoards = (visitors: number) => Math.floor(((66756 * (visitors / 53168) * 14) / 7) * 0.93 * 0.85);
const OPEN_TR = openBoards(8030);
const OPEN_GE = openBoards(2328);

let staffId = '';
const legacy = { cells: [] as unknown[], spent: [] as unknown[] };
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

/** A draft: by default $240 on the stadium boards in Türkiye for the fortnight (10,000 impressions at a $24 CPM). */
async function draft(a: { id: string; owner: { id: string } }, over: { lines?: string[]; markets?: string[]; startsOn?: string; endsOn?: string; budgetCents?: number } = {}) {
  const creative = await adsAccounts.createCreative(a.owner.id, a.id, { name: 'Name', spec: { text: 'ACME', line: 'Since 1900', bg: '#000000', fg: '#FFFFFF' } });
  const made = await adsCampaigns.create(a.owner.id, a.id, {
    name: 'Spring', goal: 'seen', lines: (over.lines ?? ['boards']).map((placementId) => ({ placementId })), markets: over.markets ?? ['tr'],
    startsOn: over.startsOn ?? START, endsOn: over.endsOn ?? END, budgetCents: over.budgetCents ?? 24000,
    creativeId: creative.id, card: { headline: 'Hello', line: '', code: '', url: '' },
  });
  return made.campaign;
}

/** Sent, approved and started. */
async function live(a: { id: string; owner: { id: string } }, over: Parameters<typeof draft>[1] = {}) {
  const c = await draft(a, over);
  await adsCampaigns.submit(a.owner.id, c.id);
  await adsCampaigns.approve(staffId, c.id);
  await runAdsSettlement(at(START));
  return c;
}

/** Count viewable impressions for one cell, as the game's reports would. */
async function deliver(campaignId: string, placement: string, market: string, impressions: number, day = START) {
  await db.sql`
    INSERT INTO ads.delivery (campaign_id, line_id, placement_id, market, day, game, device, impressions)
    SELECT ${campaignId}, l.id, ${placement}, ${market}, ${day}::date, 'kickoff', 'phone', ${impressions}
      FROM ads.campaign_lines l WHERE l.campaign_id = ${campaignId} AND l.placement_id = ${placement}
    ON CONFLICT (line_id, market, day, game, device) DO UPDATE SET impressions = ads.delivery.impressions + EXCLUDED.impressions`;
}

const ledgerOf = (advertiserId: string) => db.sql<Array<{ kind: string; cash_cents: number; credit_cents: number; campaign_id: string | null }>>`
  SELECT kind, cash_cents, credit_cents, campaign_id FROM ads.ledger WHERE advertiser_id = ${advertiserId} ORDER BY created_at, id`;
const releasesOf = async (advertiserId: string) => (await ledgerOf(advertiserId)).filter((l) => l.kind === 'release');
/** Stripe with a payment that nothing was returned from. */
const noReversals = {
  paymentIntents: { retrieve: async () => ({ metadata: {} as Record<string, string> }) },
  charges: { list: async () => ({ data: [] as Array<{ status: string; amount_refunded: number }> }) },
  disputes: { list: async () => ({ data: [] as Array<{ status: string; amount: number }> }) },
};
const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (e: { code?: string; statusCode?: number }) => `${e.statusCode}:${e.code}`);

describe.skipIf(!url)('QuizBall Ads on real Postgres', () => {
  beforeAll(async () => {
    db.sql = postgres(url!, { max: 10, onnotice: () => undefined });
    await db.sql.unsafe(FIXTURE);
    await db.sql.begin((tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    // Safe to run again.
    await db.sql.begin((tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    // Orders sent under the weekly model, as the staging database has them when the CPM migration arrives.
    const [old] = await db.sql<Array<{ id: string }>>`INSERT INTO ads.advertisers (name, industry, status) VALUES ('Weekly Co', 'retail', 'active') RETURNING id`;
    const weekly = async (status: string, settled: boolean) => {
      const [c] = await db.sql<Array<{ id: string }>>`
        INSERT INTO ads.campaigns (advertiser_id, name, status, markets, weeks, starts_on, ends_on, price_cents, cash_cents, settled_at)
        VALUES (${old.id}, 'Weekly', ${status}, '{tr,ge}', '{2026-12-28,2027-01-04}', '2026-12-28', '2027-01-10', 62000, 62000, ${settled ? new Date() : null}) RETURNING id`;
      const [l] = await db.sql<Array<{ id: string }>>`INSERT INTO ads.campaign_lines (campaign_id, placement_id, slots) VALUES (${c.id}, 'boards', 2) RETURNING id`;
      await db.sql`
        INSERT INTO ads.bookings (campaign_id, line_id, placement_id, market, week_start, units, price_cents)
        SELECT ${c.id}, ${l.id}, 'boards', m.market, w.week::date, 2, m.price
          FROM (VALUES ('tr', 24000), ('ge', 7000)) m(market, price), (VALUES ('2026-12-28'), ('2027-01-04')) w(week)`;
      return c.id;
    };
    const [finished, scheduled] = [await weekly('done', true), await weekly('scheduled', false)];
    await db.sql.begin((tx) => tx.unsafe(readFileSync(CPM_MIGRATION, 'utf8')));
    await db.sql.begin((tx) => tx.unsafe(readFileSync(CPM_MIGRATION, 'utf8')));
    for (let run = 0; run < 2; run += 1) await db.sql.begin((tx) => tx.unsafe(readFileSync(REVERSAL_MIGRATION, 'utf8')));
    legacy.cells = await db.sql`
      SELECT market, week_start, units::int AS units, price_cents, cpm_cents, planned_impressions FROM ads.bookings WHERE campaign_id = ${scheduled} ORDER BY market`;
    legacy.spent = await db.sql`SELECT status, spent_cents FROM ads.campaigns WHERE id IN (${finished}, ${scheduled}) ORDER BY status`;
    staffId = (await user('staff@example.com')).id;
  });
  afterAll(async () => { await db.sql?.end(); });
  beforeEach(async () => {
    // Cells of earlier cases must not take the impressions of the next one.
    await db.sql`DELETE FROM ads.campaigns`;
    clearRateCardCache();
    clearServeCache();
    for (const fn of Object.values(mail)) fn.mockClear();
  });

  describe('the migrations', () => {
    it('seed the rate card once, however often they run, with the CPM settings', async () => {
      const [n] = await db.sql`SELECT (SELECT count(*) FROM ads.markets)::int AS markets, (SELECT count(*) FROM ads.placements)::int AS placements`;
      expect(n).toEqual({ markets: 10, placements: 6 });
      const tiers = await db.sql<Array<{ tier: number; codes: string }>>`SELECT tier::int AS tier, string_agg(code, ' ' ORDER BY code) AS codes FROM ads.markets GROUP BY tier ORDER BY tier`;
      expect(tiers.map((t) => t.codes)).toEqual(['de es gb us', 'ge tr', 'ar br in row']);
      const [boards] = await db.sql`SELECT rates, coverage::float8 AS coverage, freq::float8 AS freq FROM ads.placements WHERE id = 'boards'`;
      expect(boards).toEqual({ rates: [3200, 2400, 1400], coverage: 1, freq: 2.9 });
      const settings = await db.sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM ads.settings ORDER BY key`;
      expect(Object.fromEntries(settings.map((r) => [r.key, r.value]))).toEqual({
        blockedIndustries: ['betting', 'alcohol', 'crypto'],
        credits: { pilotDefaultCents: 10000, matchCapCents: 25000, validDays: 30 },
        estimate: { low: 0.8, high: 1.15, inViewRate: 0.93 },
        inventory: null,
        loop: { slots: 8, seconds: 6, sponsorSlots: 6 },
        pacing: { headroom: 1.15, sellableShare: 0.85, minChance: 0.02 },
        pricing: { minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 },
      });
    });

    it('keep settings staff have changed when the CPM migration runs again', async () => {
      await db.sql`UPDATE ads.settings SET value = jsonb_set(value, '{minBudgetCents}', '7500') WHERE key = 'pricing'`;
      await db.sql`UPDATE ads.settings SET value = jsonb_set(value, '{sponsorSlots}', '4') WHERE key = 'loop'`;
      await db.sql.begin((tx) => tx.unsafe(readFileSync(CPM_MIGRATION, 'utf8')));
      const rows = await db.sql<Array<{ key: string; value: Record<string, number> }>>`SELECT key, value FROM ads.settings WHERE key IN ('pricing', 'loop', 'shares') ORDER BY key`;
      expect(rows.map((r) => [r.key, r.value.minBudgetCents ?? r.value.sponsorSlots])).toEqual([['loop', 4], ['pricing', 7500]]);
      await db.sql`UPDATE ads.settings SET value = jsonb_set(value, '{minBudgetCents}', '5000') WHERE key = 'pricing'`;
      await db.sql`UPDATE ads.settings SET value = jsonb_set(value, '{sponsorSlots}', '6') WHERE key = 'loop'`;
    });

    it('fold weekly orders into one cell per placement and market, with no CPM, and mark finished ones as charged', () => {
      expect(legacy.cells).toEqual([
        { market: 'ge', week_start: null, units: 1, price_cents: 14000, cpm_cents: 0, planned_impressions: 0 },
        { market: 'tr', week_start: null, units: 1, price_cents: 48000, cpm_cents: 0, planned_impressions: 0 },
      ]);
      expect(legacy.spent).toEqual([{ status: 'done', spent_cents: 62000 }, { status: 'scheduled', spent_cents: 0 }]);
      // Such a cell is never charged, so the whole hold of an old order goes back when it ends.
      expect(cellSpendCents(48000, 0, 1_000_000)).toBe(0);
    });

    it('are server-only: RLS on every table and nothing granted to anon or authenticated', async () => {
      const tables = await db.sql<Array<{ relname: string; relrowsecurity: boolean }>>`
        SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'ads' AND c.relkind = 'r'`;
      expect(tables).toHaveLength(18);
      expect(tables.filter((t) => !t.relrowsecurity)).toEqual([]);
      const [g] = await db.sql`
        SELECT has_schema_privilege('anon', 'ads', 'USAGE') AS a, has_schema_privilege('authenticated', 'ads', 'USAGE') AS b,
               has_table_privilege('anon', 'ads.ledger', 'SELECT') AS c, has_table_privilege('authenticated', 'ads.campaigns', 'INSERT') AS d,
               has_table_privilege('authenticated', 'ads.bookings', 'SELECT') AS e`;
      expect(g).toEqual({ a: false, b: false, c: false, d: false, e: false });
      const indexes = await db.sql<Array<{ indexname: string }>>`SELECT indexname FROM pg_indexes WHERE schemaname = 'ads' AND tablename = 'bookings' ORDER BY 1`;
      expect(indexes.map((i) => i.indexname)).toEqual(expect.arrayContaining(['ads_bookings_cell_idx', 'ads_bookings_cell_uidx', 'ads_bookings_campaign_idx']));
      expect(indexes.map((i) => i.indexname)).not.toEqual(expect.arrayContaining(['ads_bookings_slot_idx']));
    });

    it('publish the seeded prices per 1,000 viewable impressions, straight from the database', async () => {
      const catalogue = await adsCatalogue.get();
      const boards = catalogue.placements.find((p) => p.id === 'boards')!;
      expect(boards.cpmCents).toEqual({ tr: 2400, br: 1400, gb: 3200, es: 3200, ar: 1400, us: 3200, in: 1400, ge: 2400, de: 3200, row: 1400 });
      expect(catalogue.placements.find((p) => p.id === 'queue')!.cpmCents.gb).toBe(1400);
      expect(boards.weeklyImpressions.tr).toBe(Math.round(66756 * (8030 / 53168)));
      expect(catalogue.pricing).toEqual({ minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 });
      expect(catalogue).not.toHaveProperty('shares');
      expect(catalogue.traffic).toMatchObject({ visitors7: 53168, visitors30: 143578, perDay: 9634, viewsPerDay: 115014 });
      expect(catalogue.markets.find((m) => m.code === 'row')!.weekVisitors).toBe(20068);
    });
  });

  describe('orders and money', () => {
    it('holds the whole budget, credit first then cash, writes one cell per placement and market, and gives it all back on a rejection', async () => {
      const a = await advertiser({ cashCents: 100000 });
      // $1,000 cash + $100 pilot credit + $250 matched first top-up.
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      const c = await draft(a, { lines: ['boards', 'queue'], markets: ['tr', 'ge'], budgetCents: 60001 });
      expect(c).toMatchObject({ status: 'draft', budgetCents: 60001, spentCents: 0, startsOn: START, endsOn: END, impressions: 0 });
      expect(c.plannedImpressions).toBeGreaterThan(0);
      const sent = await adsCampaigns.submit(a.owner.id, c.id);
      expect(sent.campaign).toMatchObject({ status: 'review', budgetCents: 60001, creditCents: 35000, cashCents: 25001, spentCents: 0, startsOn: START, endsOn: END });
      expect(sent.campaign).not.toHaveProperty('priceCents');
      expect(sent.campaign).not.toHaveProperty('weeks');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000 - 25001, creditCents: 0 });
      // The cells: every placement in every market, at the CPM of this moment, and budgets that add up to the cent.
      expect(sent.cells.map((x) => [x.placementId, x.market, x.cpmCents])).toEqual([['boards', 'ge', 2400], ['boards', 'tr', 2400], ['queue', 'ge', 1000], ['queue', 'tr', 1000]]);
      expect(sent.cells.reduce((sum, x) => sum + x.budgetCents, 0)).toBe(60001);
      expect(sent.cells.every((x) => x.plannedImpressions > 0 && x.impressions === 0 && x.spentCents === 0)).toBe(true);
      expect(sent.campaign.plannedImpressions).toBe(sent.cells.reduce((sum, x) => sum + x.plannedImpressions, 0));
      const stored = await db.sql`SELECT count(*)::int AS cells, sum(price_cents)::int AS budget, count(week_start)::int AS weeks FROM ads.bookings WHERE campaign_id = ${c.id}`;
      expect(stored).toEqual([{ cells: 4, budget: 60001, weeks: 0 }]);
      expect(mail.staffNewOrder).toHaveBeenCalledTimes(1);
      expect(mail.staffNewOrder).toHaveBeenCalledWith(expect.objectContaining({ budgetCents: 60001 }));

      const rejected = await adsCampaigns.reject(staffId, c.id, 'Logo unreadable');
      expect(rejected.campaign).toMatchObject({ status: 'rejected', reviewNote: 'Logo unreadable' });
      expect(rejected.creative?.status).toBe('rejected');
      expect(rejected.cells).toEqual([]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      const rows = (await ledgerOf(a.id)).filter((l) => l.campaign_id === c.id);
      expect(rows).toEqual([
        { kind: 'hold', cash_cents: -25001, credit_cents: -35000, campaign_id: c.id },
        { kind: 'release', cash_cents: 25001, credit_cents: 35000, campaign_id: c.id },
      ]);
      // A second rejection changes nothing and sends nothing.
      await adsCampaigns.reject(staffId, c.id, 'again');
      expect(await releasesOf(a.id)).toHaveLength(1);
      expect(mail.campaignRejected).toHaveBeenCalledTimes(1);

      // "Changes needed": editing it makes it a draft again, and it can be sent again.
      await adsCampaigns.patch(a.owner.id, c.id, { name: 'Spring, fixed' });
      const again = await adsCampaigns.submit(a.owner.id, c.id, 60001);
      expect(again.campaign.status).toBe('review');
      expect(again.creative?.status).toBe('review');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000 - 25001, creditCents: 0 });
    });

    it('refuses a budget the balance does not cover, and writes nothing', async () => {
      const a = await advertiser(); // $100 credit only
      const c = await draft(a); // $240
      const error = await adsCampaigns.submit(a.owner.id, c.id).catch((e) => e);
      expect([error.statusCode, error.code, error.details]).toEqual([409, 'INSUFFICIENT_FUNDS', { shortCents: 14000 }]);
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign.status).toBe('draft');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      expect((await db.sql`SELECT 1 FROM ads.bookings WHERE campaign_id = ${c.id}`).length).toBe(0);
    });

    it('answers a quote with every problem, and refuses to send the same campaign with 422 and the same codes', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const ask = (over: object) => adsCampaigns.quote(a.owner.id, a.id, { lines: [{ placementId: 'boards' }], markets: ['tr'], startsOn: START, endsOn: END, budgetCents: 24000, ...over });
      const good = await ask({});
      expect(good).toMatchObject({
        budgetCents: 24000, expectedSpendCents: 24000, limited: false, blendedCpmCents: 2400, days: 14, problems: [],
        impressions: { low: 8000, high: 10000 }, dates: { minStart: addDays(TODAY, 2), maxEnd: addDays(TODAY, 90), minDays: 3, maxDays: 56 },
      });
      expect(good.rows).toEqual([{
        placementId: 'boards', market: 'tr', cpmCents: 2400, budgetCents: 24000, boughtImpressions: 10000,
        forecastImpressions: Math.round(((66756 * (8030 / 53168) * 14) / 7) * 0.93), openImpressions: OPEN_TR, plannedImpressions: 10000,
      }]);
      expect(good.maxUsefulBudgetCents).toBe(Math.ceil((OPEN_TR * 2400) / 1000 / 100) * 100);
      expect(Object.keys(good).sort()).toEqual(['blendedCpmCents', 'budgetCents', 'dates', 'days', 'expectedSpendCents', 'impressions', 'limited', 'maxUsefulBudgetCents', 'people', 'problems', 'rows']);

      const cases: Array<[object, string[]]> = [
        [{ budgetCents: 4999 }, ['BUDGET_TOO_LOW']],
        [{ budgetCents: 5000001 }, ['BUDGET_TOO_HIGH']],
        [{ startsOn: addDays(TODAY, 1), endsOn: addDays(TODAY, 5) }, ['START_TOO_SOON']],
        [{ startsOn: addDays(TODAY, 80), endsOn: addDays(TODAY, 91) }, ['END_TOO_FAR']],
        [{ endsOn: addDays(START, 1) }, ['TOO_SHORT']],
        [{ endsOn: addDays(START, 56) }, ['TOO_LONG']],
        [{ budgetCents: 100, startsOn: TODAY, endsOn: TODAY }, ['BUDGET_TOO_LOW', 'START_TOO_SOON', 'TOO_SHORT']],
      ];
      for (const [over, expected] of cases) {
        const q = await ask(over);
        expect([over, q.problems.map((p) => p.code)]).toEqual([over, expected]);
        // The same campaign, sent: refused with the first code, all of them under details, and nothing held.
        const f = { startsOn: START, endsOn: END, budgetCents: 24000, ...over } as { startsOn: string; endsOn: string; budgetCents: number };
        const c = await draft(a, f);
        const error = await adsCampaigns.submit(a.owner.id, c.id).catch((e) => e);
        expect([error.statusCode, error.code, error.details.problems.map((p: { code: string }) => p.code)]).toEqual([422, expected[0], expected]);
        expect(error.message).toBe(q.problems[0].message);
      }
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      expect((await db.sql`SELECT 1 FROM ads.bookings`).length).toBe(0);

      // A placement without a price in a market has nothing to offer there: reported with the cell, and not sent.
      await adsAdmin.putRateCard(staffId, { placements: [{ id: 'boards', rates: [3200, 0, 1400], enabled: true }], markets: [] });
      const none = await ask({ markets: ['tr', 'gb'] });
      expect(none.problems).toEqual([{ code: 'NO_INVENTORY', message: expect.any(String), placementId: 'boards', market: 'tr' }]);
      expect(none.rows.map((r) => [r.market, r.budgetCents])).toEqual([['tr', 0], ['gb', 24000]]);
      expect(await code(adsCampaigns.submit(a.owner.id, (await draft(a)).id))).toBe('422:NO_INVENTORY');
      await adsAdmin.putRateCard(staffId, { placements: [{ id: 'boards', rates: [3200, 2400, 1400], enabled: true }], markets: [] });
      // A campaign that was fine when it was saved and is sent too late is refused too.
      const late = await draft(a);
      expect(await code(adsCampaigns.submit(a.owner.id, late.id, undefined, at(START, -1)))).toBe('422:START_TOO_SOON');
      expect(await code(adsCampaigns.submit(a.owner.id, late.id, undefined, at(START, -2)))).toBe('ok');
    });

    it('refuses an unverified advertiser, a budget that is not the one shown, and an order without a creative', async () => {
      const pending = await advertiser({ verify: false });
      expect(await code(adsCampaigns.submit(pending.owner.id, (await draft(pending)).id))).toBe('409:ADVERTISER_NOT_VERIFIED');
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      const moved = await adsCampaigns.submit(a.owner.id, c.id, 1).catch((e) => e);
      expect([moved.statusCode, moved.code, moved.details]).toEqual([409, 'PRICE_CHANGED', { totalCents: 24000 }]);
      await adsCampaigns.patch(a.owner.id, c.id, { creativeId: null });
      expect(await code(adsCampaigns.submit(a.owner.id, c.id))).toBe('422:VALIDATION_ERROR');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
    });

    it('approves once: scheduled, creative approved, the hold stays; a cancel before the first day returns exactly what was held', async () => {
      const a = await advertiser({ cashCents: 50000 });
      const c = await draft(a, { budgetCents: 40000 });
      await adsCampaigns.submit(a.owner.id, c.id);
      const before = await balanceOf(db.sql, a.id);
      expect(before).toEqual({ cashCents: 45000, creditCents: 0 });
      const [first, second] = await Promise.all([adsCampaigns.approve(staffId, c.id), adsCampaigns.approve(staffId, c.id)]);
      expect([first.campaign.status, second.campaign.status]).toEqual(['scheduled', 'scheduled']);
      expect(first.creative?.status).toBe('approved');
      expect(mail.campaignApproved).toHaveBeenCalledTimes(1);
      expect(await balanceOf(db.sql, a.id)).toEqual(before);
      // The day before it starts: the whole hold, credit as credit and cash as cash.
      const cancelled = await adsCampaigns.cancel(a.owner.id, c.id, at(START, -1));
      expect(cancelled.campaign).toMatchObject({ status: 'cancelled', spentCents: 0, settledAt: null });
      expect(cancelled.cells).toEqual([]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 50000, creditCents: 35000 });
      expect(await releasesOf(a.id)).toEqual([{ kind: 'release', cash_cents: 5000, credit_cents: 35000, campaign_id: c.id }]);
      // Cancelled twice: still one release.
      await adsCampaigns.cancel(a.owner.id, c.id);
      expect(await releasesOf(a.id)).toHaveLength(1);
      expect(await code(adsCampaigns.approve(staffId, c.id))).toBe('409:CONFLICT');
    });

    it('sends the same draft only once when two requests race', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      const results = await Promise.all([code(adsCampaigns.submit(a.owner.id, c.id)), code(adsCampaigns.submit(a.owner.id, c.id))]);
      expect(results.sort()).toEqual(['409:CONFLICT', 'ok']);
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'hold')).toHaveLength(1);
      expect(await db.sql`SELECT price_cents, cpm_cents FROM ads.bookings WHERE campaign_id = ${c.id}`).toEqual([{ price_cents: 24000, cpm_cents: 2400 }]);
    });

    it('never spends one balance twice when two orders race', async () => {
      const a = await advertiser({ cashCents: 5000 }); // $50 cash + $100 pilot + $50 match = $200: covers one $115 budget, not two
      const [one, two] = [await draft(a, { markets: ['es'], budgetCents: 11500 }), await draft(a, { markets: ['gb'], budgetCents: 11500 })];
      const results = await Promise.all([code(adsCampaigns.submit(a.owner.id, one.id)), code(adsCampaigns.submit(a.owner.id, two.id))]);
      expect(results.sort()).toEqual(['409:INSUFFICIENT_FUNDS', 'ok']);
      const balance = await balanceOf(db.sql, a.id);
      expect(balance.cashCents).toBeGreaterThanOrEqual(0);
      expect(balance.creditCents).toBeGreaterThanOrEqual(0);
      expect(balance.cashCents + balance.creditCents).toBe(20000 - 11500);
    });
  });

  describe('campaigns that overlap', () => {
    const boardsIn = (market: string, over: object = {}) => ({ lines: [{ placementId: 'boards' }], markets: [market], startsOn: START, endsOn: END, budgetCents: 20000, ...over });

    it('take each other\'s planned impressions out of what is open, by the days they share, and give them back when they go', async () => {
      const [a, b] = [await advertiser({ cashCents: 100000 }), await advertiser({ cashCents: 100000 })];
      const open = async (over: object = {}) => (await adsCampaigns.quote(b.owner.id, b.id, boardsIn('ge', over))).rows[0].openImpressions;
      expect(await open()).toBe(OPEN_GE);
      // A buys $200 of the boards in Georgia: 8,333 impressions at $24, more than the fortnight has, so it plans all that is open.
      const first = await draft(a, { markets: ['ge'], budgetCents: 20000 });
      const sent = await adsCampaigns.submit(a.owner.id, first.id);
      expect(sent.cells).toEqual([{ placementId: 'boards', market: 'ge', cpmCents: 2400, budgetCents: 20000, plannedImpressions: OPEN_GE, impressions: 0, spentCents: 0 }]);
      expect(sent.campaign).toMatchObject({ plannedImpressions: OPEN_GE, blendedCpmCents: 2400 });
      expect((sent.estimate as { limited: boolean }).limited).toBe(true);

      // The same fortnight is now full for anyone else; the quote says so instead of refusing.
      const full = await adsCampaigns.quote(b.owner.id, b.id, boardsIn('ge'));
      expect(full).toMatchObject({ limited: true, expectedSpendCents: 0, maxUsefulBudgetCents: 0, impressions: { low: 0, high: 0 }, problems: [] });
      expect(full.rows[0]).toMatchObject({ boughtImpressions: 8333, openImpressions: 0, plannedImpressions: 0 });
      // A flight that shares only A's second week: half of A's impressions fall in it.
      expect(await open({ startsOn: addDays(START, 7), endsOn: addDays(END, 7) })).toBe(Math.floor(((66756 * (2328 / 53168) * 14) / 7) * 0.93 * 0.85 - OPEN_GE / 2));
      // Other dates, another market, another placement: untouched.
      expect(await open({ startsOn: addDays(END, 1), endsOn: addDays(END, 14) })).toBe(OPEN_GE);
      expect((await adsCampaigns.quote(b.owner.id, b.id, boardsIn('tr'))).rows[0].openImpressions).toBe(OPEN_TR);
      expect((await adsCampaigns.quote(b.owner.id, b.id, boardsIn('ge', { lines: [{ placementId: 'queue' }] }))).rows[0].openImpressions).toBeGreaterThan(0);
      // A's own quote does not count A against itself once it is a draft again... and staff see what is planned.
      const inventory = await adsAdmin.inventory('boards');
      const ge = inventory.rows.find((r) => r.market === 'ge')!;
      expect(inventory.weeks).toEqual(upcomingWeeks(TODAY));
      expect(Object.keys(inventory).sort()).toEqual(['rows', 'weeks']);
      expect(ge).toMatchObject({ name: 'Georgia', cpmCents: 2400, forecast: Array(8).fill(Math.round(66756 * (2328 / 53168) * 0.93)) });
      expect(Math.abs(ge.planned.reduce((x, y) => x + y, 0) - OPEN_GE)).toBeLessThanOrEqual(4);
      expect(inventory.rows.find((r) => r.market === 'tr')!.planned).toEqual(Array(8).fill(0));

      // Overbooking is allowed: B can still send it, plans nothing, and will get the budget back.
      const second = await draft(b, { markets: ['ge'], budgetCents: 20000 });
      const overbooked = await adsCampaigns.submit(b.owner.id, second.id);
      expect(overbooked.campaign).toMatchObject({ status: 'review', budgetCents: 20000, plannedImpressions: 0, blendedCpmCents: 0 });
      expect((await adsCampaigns.queue()).campaigns.map((q) => [q.campaign.id, q.limited])).toEqual([[first.id, true], [second.id, true]]);
      // A is turned down: its impressions are open again.
      await adsCampaigns.reject(staffId, first.id, 'no');
      expect(await open()).toBe(OPEN_GE);
      const c = await advertiser();
      expect((await adsCampaigns.quote(c.owner.id, c.id, boardsIn('ge'))).rows[0].openImpressions).toBe(OPEN_GE);
    });

    it('lets two orders sent together see each other: never more planned than is open', async () => {
      const buyers = await Promise.all(Array.from({ length: 4 }, () => advertiser({ cashCents: 100000 })));
      const drafts = await Promise.all(buyers.map((a) => draft(a, { markets: ['ge'], budgetCents: 6000 }))); // 2,500 impressions each
      const results = await Promise.all(buyers.map((a, i) => code(adsCampaigns.submit(a.owner.id, drafts[i].id))));
      expect(results).toEqual(['ok', 'ok', 'ok', 'ok']);
      const planned = await db.sql<Array<{ planned: number }>>`SELECT planned_impressions AS planned FROM ads.bookings WHERE placement_id = 'boards' AND market = 'ge' ORDER BY 1 DESC`;
      // 4,621 are open: one order gets its 2,500, the next what is left, the rest nothing.
      expect(planned.map((p) => p.planned)).toEqual([2500, OPEN_GE - 2500, 0, 0]);
    });

    it('stops counting a campaign that is finished or cancelled', async () => {
      const [a, b] = [await advertiser({ cashCents: 100000 }), await advertiser()];
      const open = async () => (await adsCampaigns.quote(b.owner.id, b.id, boardsIn('ge'))).rows[0].openImpressions;
      const c = await live(a, { markets: ['ge'], budgetCents: 6000 });
      expect(await open()).toBe(OPEN_GE - 2500);
      await adsCampaigns.pause(a.owner.id, c.id, NOW);
      expect(await open()).toBe(OPEN_GE - 2500);
      await adsCampaigns.cancel(a.owner.id, c.id, NOW);
      expect(await open()).toBe(OPEN_GE);
    });
  });

  describe('serving and counting', () => {
    /** $1,000 over the boards, the matchmaking screen and the full-time card in Türkiye: every cell needs all the traffic there is. */
    async function running(lines = ['boards', 'queue', 'result']) {
      const a = await advertiser({ cashCents: 500000 });
      const c = await live(a, { lines, markets: ['tr'], budgetCents: 100000 });
      const detail = await adsCampaigns.get(a.owner.id, c.id);
      const lineId = (placement: string) => detail.lines.find((l) => l.placementId === placement)!.id;
      return { a, c, detail, lineId };
    }
    type Kind = 'impression' | 'show' | 'time' | 'click' | 'code';
    const report = (lineId: string, events: Array<{ type: Kind; value?: number }>, over: { session?: string; viewer?: string; token?: string; game?: string } = {}, now = NOW) => ({
      token: over.token ?? signServeToken('tr', now),
      viewer: over.viewer ?? 'viewer-000001', session: over.session ?? 'session-000001', game: over.game ?? 'kickoff', device: 'phone' as const,
      events: events.map((e) => ({ lineId, ...e })),
    });
    const HOME = '203.0.113.7';
    const delivered = (campaignId: string) => db.sql<Array<{ placement_id: string; game: string; impressions: number; shows: number; seconds_in_view: number; clicks: number; code_copies: number }>>`
      SELECT placement_id, game, impressions, shows, seconds_in_view, clicks, code_copies FROM ads.delivery WHERE campaign_id = ${campaignId} ORDER BY placement_id, game`;
    const shown = (served: Awaited<ReturnType<typeof adsServe.serve>>) => served.boards.map((b) => b?.lineId ?? null);

    it('serves a running campaign in its market only, in the same answer shape, with a token to report with', async () => {
      const { detail, lineId } = await running();
      expect(detail.campaign.status).toBe('running');
      const tr = await adsServe.serve('TR', NOW, () => 0.99);
      expect(Object.keys(tr).sort()).toEqual(['boards', 'daily', 'home', 'loop', 'market', 'queue', 'result', 'tifo', 'token']);
      expect([tr.market, tr.loop]).toEqual(['tr', { slots: 8, seconds: 6 }]);
      // One sponsor: six of the eight slots, the game's own panels in the other two, spread out.
      const boards = lineId('boards');
      expect(shown(tr)).toEqual([boards, boards, boards, null, boards, boards, boards, null]);
      expect(Object.keys(tr.boards[0]!).sort()).toEqual(['bg', 'brand', 'campaignId', 'fg', 'imageUrl', 'line', 'lineId', 'text']);
      expect(tr.boards[0]).toMatchObject({ text: 'ACME', line: 'Since 1900', bg: '#000000', fg: '#FFFFFF', imageUrl: null });
      expect(tr.queue).toMatchObject({ lineId: lineId('queue'), headline: 'Hello' });
      expect(Object.keys(tr.queue!).sort()).toEqual(['bg', 'brand', 'campaignId', 'code', 'fg', 'headline', 'imageUrl', 'line', 'lineId', 'text', 'url']);
      expect(tr.result?.lineId).toBe(lineId('result'));
      expect(readServeToken(tr.token, NOW)).toMatchObject({ market: 'tr' });
      expect([tr.home, tr.daily, tr.tifo]).toEqual([null, null, null]);
      const ge = await adsServe.serve('GE', NOW, () => 0);
      expect([ge.market, ge.boards.filter(Boolean).length, ge.queue]).toEqual(['ge', 0, null]);
      expect(readServeToken(ge.token, NOW)?.market).toBe('ge');
      // A country without its own market is "every other country".
      expect((await adsServe.serve('JP', NOW)).market).toBe('row');
      // After its last day nothing is served.
      clearServeCache();
      expect(shown(await adsServe.serve('TR', at(END, 1), () => 0))).toEqual(Array(8).fill(null));
    });

    it('shows nothing paid when the server has no key to sign reports with', async () => {
      await running();
      const { config } = await import('../../src/core/config.js');
      const before = { env: config.NODE_ENV, secret: config.SUPABASE_JWT_SECRET };
      try {
        Object.assign(config, { NODE_ENV: 'prod', SUPABASE_JWT_SECRET: undefined });
        const served = await adsServe.serve('TR', NOW, () => 0);
        expect([shown(served), served.queue, served.result, served.token]).toEqual([Array(8).fill(null), null, null, '']);
      } finally {
        Object.assign(config, { NODE_ENV: before.env, SUPABASE_JWT_SECRET: before.secret });
      }
      expect((await adsServe.serve('TR', NOW, () => 0)).queue).not.toBeNull();
    });

    it('paces: a cell that is ahead is shown rarely, one that has spent its budget never, and what is counted after that is not charged', async () => {
      const { a, c, lineId } = await running();
      const boards = (await adsCampaigns.get(a.owner.id, c.id)).cells.find((x) => x.placementId === 'boards')!;
      const bought = Math.floor((boards.budgetCents * 1000) / boards.cpmCents);
      // Behind (nothing delivered, more bought than the fortnight has): in every answer.
      expect((await adsServe.serve('TR', NOW, () => 0.999)).boards.filter(Boolean)).toHaveLength(6);
      // Nearly done with twelve days to go: only the floor of 2% of the answers.
      await deliver(c.id, 'boards', 'tr', bought - 100);
      clearServeCache();
      expect((await adsServe.serve('TR', NOW, () => 0.5)).boards.filter(Boolean)).toHaveLength(0);
      expect((await adsServe.serve('TR', NOW, () => 0.021)).boards.filter(Boolean)).toHaveLength(0);
      const rare = await adsServe.serve('TR', NOW, () => 0.019);
      expect(rare.boards.filter(Boolean)).toHaveLength(6);
      // The other cells of the same campaign are paced on their own.
      expect((await adsServe.serve('TR', NOW, () => 0.5)).queue?.lineId).toBe(lineId('queue'));
      // The budget is spent: never again, whatever the draw.
      await deliver(c.id, 'boards', 'tr', 100);
      clearServeCache();
      const spent = await adsServe.serve('TR', NOW, () => 0);
      expect(shown(spent)).toEqual(Array(8).fill(null));
      expect(spent.queue?.lineId).toBe(lineId('queue'));
      // A game that still shows it (an answer from a minute ago) is counted, and costs nothing more.
      expect(await adsServe.recordEvents(report(lineId('boards'), [{ type: 'impression' }]), HOME, NOW)).toBe(1);
      const after = (await adsCampaigns.get(a.owner.id, c.id)).cells.find((x) => x.placementId === 'boards')!;
      expect(after).toMatchObject({ impressions: bought + 1, spentCents: boards.budgetCents });
    });

    it('gives sponsors at most six of the eight slots, one each when there are more than six, and keeps the game\'s panels apart', async () => {
      const a = await advertiser({ cashCents: 500000 });
      const lines: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const c = await draft(a, { budgetCents: 5000 });
        await adsCampaigns.submit(a.owner.id, c.id);
        await adsCampaigns.approve(staffId, c.id);
        lines.push((await adsCampaigns.get(a.owner.id, c.id)).lines[0].id);
      }
      await runAdsSettlement(at(START));
      // Each needs about a tenth of the traffic. A draw of 0 puts all seven in the answer; six are drawn, one stays out.
      const all = await adsServe.serve('TR', NOW, () => 0);
      const ids = shown(all);
      expect([ids[3], ids[7]]).toEqual([null, null]);
      const sponsors = ids.filter((id): id is string => id !== null);
      expect(sponsors).toHaveLength(6);
      expect(new Set(sponsors).size).toBe(6);
      expect(sponsors.every((id) => lines.includes(id))).toBe(true);
      // A high draw leaves them all out: every slot is the game's.
      expect(shown(await adsServe.serve('TR', NOW, () => 0.9))).toEqual(Array(8).fill(null));
      // Staff give sponsors only four slots: four sponsors, one slot each, every other slot the game's.
      await adsAdmin.putRateCard(staffId, { placements: [], markets: [], settings: { loop: { slots: 8, seconds: 6, sponsorSlots: 4 } } });
      const four = shown(await adsServe.serve('TR', NOW, () => 0));
      expect(four.map((id) => id !== null)).toEqual([true, false, true, false, true, false, true, false]);
      expect(new Set(four.filter(Boolean)).size).toBe(4);
      await adsAdmin.putRateCard(staffId, { placements: [], markets: [], settings: { loop: { slots: 8, seconds: 6, sponsorSlots: 6 } } });
      // Over many answers the house keeps its two slots and no sponsor is shown twice in a loop of six.
      let seed = 3;
      const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      for (let i = 0; i < 200; i += 1) {
        const loop = shown(await adsServe.serve('TR', NOW, random));
        const live = loop.filter(Boolean);
        expect(live.length === 0 || live.length === 6).toBe(true);
        if (live.length > 0) expect([loop[3], loop[7]]).toEqual([null, null]);
      }
    });

    it('shows the brand name as it was approved, whatever the company is renamed to later', async () => {
      const { a } = await running();
      const before = (await adsServe.serve('TR', NOW, () => 0)).boards[0]!.brand;
      await adsAccounts.patch(a.owner.id, a.id, { name: 'Totally Different Co' });
      clearServeCache();
      expect((await adsServe.serve('TR', NOW, () => 0)).boards[0]!.brand).toBe(before);
    });

    it('counts one viewable impression per line per game session, and one person per campaign', async () => {
      const { a, c, lineId } = await running();
      const now = NOW;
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
      // Three board impressions at a $24 CPM are 7.2 cents: 7 are charged. One full-time card at $9 is under a cent.
      expect(r.byPlacement).toEqual([
        { key: 'boards', impressions: 3, spentCents: 7, cpmCents: 2400 }, { key: 'result', impressions: 1, spentCents: 0, cpmCents: 900 },
        { key: 'queue', impressions: 0, spentCents: 0, cpmCents: 1000 },
      ]);
      expect(r.byGame).toEqual([{ key: 'kickoff', impressions: 3 }, { key: 'full-time', impressions: 1 }]);
      expect(r.byMarket).toEqual([{ key: 'tr', impressions: 4, spentCents: 7, cpmCents: expect.any(Number) }]);
      expect(r.byMarket[0].cpmCents).toBeGreaterThan(900);
      expect(r.byMarket[0].cpmCents).toBeLessThan(2400);
      expect(r.byDevice).toEqual([{ key: 'phone', impressions: 4 }]);
      expect(r.daily).toEqual([{ day: addDays(START, 1), impressions: 4, shows: 7, secondsInView: 42, clicks: 1, spendCents: 8 }]);
      expect([r.daysElapsed, r.daysTotal]).toEqual([2, 14]);
      expect(r).toMatchObject({ budgetCents: 100000, spentCents: 7, remainingCents: 99993, effectiveCpmCents: 1750 });
      // A day and a half into fourteen: far behind what the plan expects by now.
      expect(r.plannedImpressions).toBe((await adsCampaigns.get(a.owner.id, c.id)).campaign.plannedImpressions);
      expect(r.pace).toEqual({ expectedByNow: Math.round(r.plannedImpressions * (1.5 / 14)), delivered: 4, state: 'behind' });
      expect(r).not.toHaveProperty('promiseImpressions');
      expect(reportCsv(r)).toBe(`day,viewable_impressions,shows,seconds_in_view,clicks,spend_usd\n${addDays(START, 1)},4,7,42,1,0.08\ntotal,4,7,42,1,0.07\n`);
      expect((await adsCampaigns.report(a.owner.id, c.id, at(START, -1))).pace).toMatchObject({ expectedByNow: 0, state: 'not_started' });
      // Viewer ids and addresses are stored hashed.
      const viewers = await db.sql<Array<{ viewer_hash: string }>>`SELECT viewer_hash FROM ads.viewers WHERE campaign_id = ${c.id}`;
      expect(viewers.every((v) => /^[0-9a-f]{40}$/.test(v.viewer_hash))).toBe(true);
      const keys = await db.sql<Array<{ ip_hash: string }>>`SELECT DISTINCT ip_hash FROM ads.impression_keys WHERE line_id = ${boards}`;
      expect(keys).toEqual([{ ip_hash: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    });

    it('counts nothing without a token that serve signed, for this market, in the last six hours', async () => {
      const { c, lineId } = await running();
      const now = NOW;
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
      const now = NOW;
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
        SELECT ${boards}, 'filler-' || g, ${addDays(START, 1)}::date, ${addressHash(HOME, addDays(START, 1))}, 'filler-' || g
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
      const now = NOW;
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
      const listed = (await adsCampaigns.list(a.owner.id, a.id)).campaigns[0];
      expect(listed.impressions).toBe(4_000_000_000);
      // Billions of impressions are charged the budgets of their two cells and not a cent more; the third cell comes back.
      const cells = (await adsCampaigns.get(a.owner.id, c.id)).cells;
      const untouched = cells.find((x) => x.placementId === 'queue')!.budgetCents;
      expect(listed.spentCents).toBe(100000 - untouched);
      expect(await runAdsSettlement(at(END, 1))).toMatchObject({ finished: 1, budgetReturns: 1 });
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign).toMatchObject({ status: 'done', spentCents: 100000 - untouched });
      expect((await releasesOf(a.id)).map((l) => l.cash_cents + l.credit_cents)).toEqual([untouched]);
    });

    it('drops reports instead of queueing them when the database is busy', async () => {
      const { c, lineId } = await running();
      const now = NOW;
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
      const now = NOW;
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
      expect((await adsServe.serve('TR', now)).boards.filter(Boolean)).toHaveLength(6);
    });
  });

  describe('settlement', () => {
    it('starts, charges what was delivered with credit first, and returns the unspent budget once, however often and however concurrently it runs', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a, { budgetCents: 60000 }); // held: $350 credit + $250 cash
      await adsCampaigns.submit(a.owner.id, c.id);
      await adsCampaigns.approve(staffId, c.id);
      expect(await runAdsSettlement(at(START, -1))).toMatchObject({ started: 0, finished: 0 });
      expect(await runAdsSettlement(at(START))).toMatchObject({ started: 1, finished: 0 });
      expect(await runAdsSettlement(at(START))).toMatchObject({ started: 0, finished: 0, spendRefreshed: 0 });
      // 5,000 viewable impressions at a $24 CPM = $120.
      await deliver(c.id, 'boards', 'tr', 5000);
      // The last day: still running; the spend so far is on the campaign, and nothing has moved in the wallet.
      expect(await runAdsSettlement(at(END))).toMatchObject({ finished: 0, spendRefreshed: 1 });
      expect(await db.sql`SELECT status, spent_cents FROM ads.campaigns WHERE id = ${c.id}`).toEqual([{ status: 'running', spent_cents: 12000 }]);
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign).toMatchObject({ status: 'running', spentCents: 12000, impressions: 5000, settledAt: null });
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 75000, creditCents: 0 });

      const after = at(END, 1);
      const runs = await Promise.all([runAdsSettlement(after), runAdsSettlement(after), runAdsSettlement(after)]);
      expect(runs.reduce((n, r) => n + r.finished, 0)).toBe(1);
      expect(runs.reduce((n, r) => n + r.budgetReturns, 0)).toBe(1);
      expect(await runAdsSettlement(after)).toMatchObject({ finished: 0, budgetReturns: 0 });
      // The $120 came out of the credit: $230 credit and all $250 cash go back, in one row.
      expect(await releasesOf(a.id)).toEqual([{ kind: 'release', cash_cents: 25000, credit_cents: 23000, campaign_id: c.id }]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 23000 });
      const [note] = await db.sql`SELECT note FROM ads.ledger WHERE campaign_id = ${c.id} AND kind = 'release'`;
      expect(note.note).toBe('Unspent budget returned: Spring');
      expect((await ledgerOf(a.id)).some((l) => l.kind === 'shortfall_credit')).toBe(false);
      const done = await adsCampaigns.get(a.owner.id, c.id);
      expect(done.campaign).toMatchObject({ status: 'done', budgetCents: 60000, spentCents: 12000, creditCents: 35000, cashCents: 25000 });
      expect(done.campaign.settledAt).not.toBeNull();
      expect(done.cells).toEqual([{ placementId: 'boards', market: 'tr', cpmCents: 2400, budgetCents: 60000, plannedImpressions: OPEN_TR, impressions: 5000, spentCents: 12000 }]);
      // A late report after the campaign closed changes nothing that was charged.
      await deliver(c.id, 'boards', 'tr', 9000);
      expect(await runAdsSettlement(at(END, 2))).toMatchObject({ finished: 0, spendRefreshed: 0 });
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign.spentCents).toBe(12000);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 23000 });
    });

    it('goes on into the cash once the credit is used, caps every cell at its budget, and returns nothing when the budget was delivered', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const part = await live(a, { budgetCents: 60000 }); // $350 credit + $250 cash
      const b = await advertiser({ cashCents: 100000 });
      const two = await live(b, { lines: ['boards', 'queue'], markets: ['ge'], budgetCents: 30000 });
      const cells = (await adsCampaigns.get(b.owner.id, two.id)).cells;
      const [boards, queue] = [cells.find((x) => x.placementId === 'boards')!, cells.find((x) => x.placementId === 'queue')!];
      expect(boards.budgetCents + queue.budgetCents).toBe(30000);
      // 20,000 impressions = $480: all the credit and $130 of the cash.
      await deliver(part.id, 'boards', 'tr', 20000);
      // One cell delivers a million impressions (charged its budget, not $24,000), the other 1,000 ($10).
      await deliver(two.id, 'boards', 'ge', 1_000_000);
      await deliver(two.id, 'queue', 'ge', 1000);
      expect((await adsCampaigns.get(b.owner.id, two.id)).campaign.spentCents).toBe(boards.budgetCents + 1000);
      expect(await runAdsSettlement(at(END, 1))).toMatchObject({ finished: 2, budgetReturns: 2 });
      expect(await releasesOf(a.id)).toEqual([{ kind: 'release', cash_cents: 12000, credit_cents: 0, campaign_id: part.id }]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000 - 13000, creditCents: 0 });
      // B: $300 held from credit; spent the boards budget + $10; the rest of the queue cell comes back as credit.
      expect(await releasesOf(b.id)).toEqual([{ kind: 'release', cash_cents: 0, credit_cents: queue.budgetCents - 1000, campaign_id: two.id }]);
      expect((await adsCampaigns.get(b.owner.id, two.id)).campaign).toMatchObject({ status: 'done', spentCents: boards.budgetCents + 1000 });

      // Everything delivered and more: the whole budget is charged, no row is written, nothing comes back.
      const d = await advertiser({ cashCents: 100000 });
      const all = await live(d, { budgetCents: 40000 });
      await deliver(all.id, 'boards', 'tr', 50000);
      expect(await runAdsSettlement(at(END, 1))).toMatchObject({ finished: 1, budgetReturns: 0 });
      expect(await releasesOf(d.id)).toEqual([]);
      expect(await balanceOf(db.sql, d.id)).toEqual({ cashCents: 95000, creditCents: 0 });
      expect((await adsCampaigns.get(d.owner.id, all.id)).campaign).toMatchObject({ status: 'done', spentCents: 40000 });
      // Never more back than was held, for any of them.
      for (const who of [a, b, d]) {
        const rows = await ledgerOf(who.id);
        const held = rows.filter((l) => l.kind === 'hold').reduce((n, l) => n - l.cash_cents - l.credit_cents, 0);
        const back = rows.filter((l) => l.kind === 'release').reduce((n, l) => n + l.cash_cents + l.credit_cents, 0);
        expect(back).toBeLessThanOrEqual(held);
      }
    });

    it('settles at once when a running or paused campaign is cancelled, exactly once', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await live(a, { budgetCents: 60000 });
      await deliver(c.id, 'boards', 'tr', 5000);
      const now = at(START, 3);
      const [one, two] = await Promise.all([adsCampaigns.cancel(a.owner.id, c.id, now), adsCampaigns.cancel(a.owner.id, c.id, now)]);
      expect([one.campaign.status, two.campaign.status]).toEqual(['cancelled', 'cancelled']);
      expect(one.campaign).toMatchObject({ spentCents: 12000, budgetCents: 60000, impressions: 5000 });
      expect(one.campaign.settledAt).not.toBeNull();
      // The cells stay, so the report still shows what was delivered and charged.
      expect(one.cells).toEqual([expect.objectContaining({ placementId: 'boards', impressions: 5000, spentCents: 12000 })]);
      expect(await releasesOf(a.id)).toEqual([{ kind: 'release', cash_cents: 25000, credit_cents: 23000, campaign_id: c.id }]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 23000 });
      // Cancelled again, and the settlement job later: nothing more.
      await adsCampaigns.cancel(a.owner.id, c.id, at(START, 5));
      expect(await runAdsSettlement(at(END, 1))).toMatchObject({ finished: 0, budgetReturns: 0 });
      expect(await releasesOf(a.id)).toHaveLength(1);
      expect((await adsCampaigns.report(a.owner.id, c.id, at(END, 1))).pace.state).toBe('finished');
      // It is no longer served, and it cannot be resumed, paused or approved back to life.
      clearServeCache();
      expect((await adsServe.serve('TR', now, () => 0)).boards.filter(Boolean)).toHaveLength(0);
      expect(await code(adsCampaigns.resume(a.owner.id, c.id))).toBe('409:CONFLICT');
      expect(await code(adsCampaigns.pause(a.owner.id, c.id))).toBe('409:CONFLICT');

      // A paused one, cancelled mid-run, is settled the same way.
      const p = await live(a, { markets: ['ge'], budgetCents: 10000 }); // from the $230 credit
      await deliver(p.id, 'boards', 'ge', 1000);
      await adsCampaigns.pause(a.owner.id, p.id, now);
      expect((await adsCampaigns.cancel(a.owner.id, p.id, now)).campaign).toMatchObject({ status: 'cancelled', spentCents: 2400, pausedAt: null });
      expect((await releasesOf(a.id)).at(-1)).toEqual({ kind: 'release', cash_cents: 0, credit_cents: 7600, campaign_id: p.id });
      // A finished campaign cannot be cancelled.
      const f = await live(a, { markets: ['gb'], budgetCents: 5000 });
      await runAdsSettlement(at(END, 1));
      expect(await code(adsCampaigns.cancel(a.owner.id, f.id, at(END, 2)))).toBe('409:CONFLICT');
    });

    it('does nothing to the money on a pause: the last day stays, and a campaign left paused gets its whole budget back at the end', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await live(a, { budgetCents: 60000 });
      const held = await balanceOf(db.sql, a.id);
      const paused = await adsCampaigns.pause(a.owner.id, c.id, NOW);
      expect(paused.campaign).toMatchObject({ status: 'paused', endsOn: END, spentCents: 0 });
      expect(paused.campaign.pausedAt).not.toBeNull();
      expect(paused.campaign).not.toHaveProperty('pausedSeconds');
      expect((await adsCampaigns.resume(a.owner.id, c.id, at(START, 4))).campaign).toMatchObject({ status: 'running', endsOn: END, pausedAt: null });
      await adsCampaigns.pause(a.owner.id, c.id, at(START, 5));
      expect(await balanceOf(db.sql, a.id)).toEqual(held);
      expect(await releasesOf(a.id)).toEqual([]);
      expect(await runAdsSettlement(at(END, 1))).toMatchObject({ finished: 1, budgetReturns: 1 });
      expect(await releasesOf(a.id)).toEqual([{ kind: 'release', cash_cents: 25000, credit_cents: 35000, campaign_id: c.id }]);
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign).toMatchObject({ status: 'done', spentCents: 0, pausedAt: null });
    });

    it('takes expired credit back once and never touches cash', async () => {
      const later = new Date(`${addDays(TODAY, 31)}T12:00:00Z`);
      // The companies of earlier cases have credit that is as old: take theirs back first.
      await runAdsSettlement(later);
      const a = await advertiser({ cashCents: 20000 }); // $200 cash, $100 pilot + $200 match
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
      await adsBilling.handleStripeEvent(completed, session({ payment_status: 'unpaid' }), noReversals);
      await adsBilling.handleStripeEvent(completed, session({ amount_total: 100 }), noReversals);
      await adsBilling.handleStripeEvent(completed, session({ currency: 'eur' }), noReversals);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      // Paid, but not what we asked for: not credited, and staff are told (not only a log line).
      expect(mail.staffTopupMismatch).toHaveBeenCalledTimes(2);
      expect(mail.staffTopupMismatch).toHaveBeenCalledWith(expect.objectContaining({ topupId: topup.id, expectedCents: 7500, paidAmount: 100 }));
      await Promise.all([1, 2, 3, 4].map(() => adsBilling.handleStripeEvent(completed, session(), noReversals)));
      await adsBilling.handleStripeEvent({ id: 'evt_2', type: 'checkout.session.async_payment_succeeded' }, session(), noReversals);
      // A late "expired" never un-pays it.
      await adsBilling.handleStripeEvent({ id: 'evt_3', type: 'checkout.session.expired' }, session(), noReversals);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 7500, creditCents: 17500 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'topup' || l.kind === 'match_credit')).toHaveLength(2);
      expect((await adsBilling.view(a.owner.id, a.id)).topups[0]).toMatchObject({ status: 'paid' });
      // Staff cannot mark a card top-up paid by hand; an expired session closes a pending one.
      const second = await adsBilling.createTopup(a.owner, a.id, { amountCents: 5000, method: 'card' }, stripe);
      expect(await code(adsAdmin.markTopupPaid(staffId, second.topup.id))).toBe('409:CONFLICT');
      await adsBilling.handleStripeEvent({ id: 'evt_4', type: 'checkout.session.expired' }, session({ metadata: { ...params.metadata, topupId: second.topup.id } }), noReversals);
      expect((await adsAdmin.topups('cancelled')).topups.map((t) => t.id)).toEqual([second.topup.id]);
      // Events without a usable id are ignored, not retried.
      await adsBilling.handleStripeEvent(completed, session({ metadata: { kind: 'ads_topup', topupId: 'nope' } }), noReversals);
      await adsBilling.handleStripeEvent(completed, session({ metadata: { kind: 'ads_topup', topupId: randomUUID() } }), noReversals);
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
      expect(await code(adsCampaigns.quote(a.owner.id, a.id, { lines: [{ placementId: 'daily' }], markets: ['tr'], startsOn: START, endsOn: END, budgetCents: 24000 }))).toBe('422:VALIDATION_ERROR');
      expect(await code(draft(a, { lines: ['daily'] }))).toBe('422:VALIDATION_ERROR');
      // A draft made while it was on sale cannot be sent once it is off.
      const c = await draft(a);
      await db.sql`UPDATE ads.campaign_lines SET placement_id = 'daily' WHERE campaign_id = ${c.id}`;
      expect(await code(adsCampaigns.submit(a.owner.id, c.id))).toBe('422:VALIDATION_ERROR');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
    });

    it('lets the advertiser cancel an order still in review at any date, and releases one nobody reviewed by its first day', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const [one, two] = [await draft(a), await draft(a, { markets: ['ge'], budgetCents: 7000 })];
      await adsCampaigns.submit(a.owner.id, one.id);
      await adsCampaigns.submit(a.owner.id, two.id);
      const held = await balanceOf(db.sql, a.id);
      expect(held.cashCents + held.creditCents).toBe(135000 - 24000 - 7000);
      // By hand, after the first day has come and gone.
      expect((await adsCampaigns.cancel(a.owner.id, one.id, at(START, 3))).campaign.status).toBe('cancelled');
      // By settlement, on the first day.
      expect(await runAdsSettlement(at(START, -1))).toMatchObject({ unreviewed: 0 });
      const runs = await Promise.all([runAdsSettlement(at(START)), runAdsSettlement(at(START))]);
      expect(runs.reduce((n, r) => n + r.unreviewed, 0)).toBe(1);
      expect(await runAdsSettlement(at(START))).toMatchObject({ unreviewed: 0, started: 0 });
      const [row] = await db.sql`SELECT status, review_note FROM ads.campaigns WHERE id = ${two.id}`;
      expect(row).toEqual({ status: 'cancelled', review_note: 'Not reviewed in time' });
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 });
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'release')).toHaveLength(2);
      expect((await db.sql`SELECT 1 FROM ads.bookings WHERE campaign_id IN (${one.id}, ${two.id})`).length).toBe(0);
      expect(mail.campaignNotReviewed).toHaveBeenCalledTimes(1);
      expect(mail.campaignNotReviewed).toHaveBeenCalledWith(expect.objectContaining({ id: two.id, budgetCents: 7000 }));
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
      const order = await draft(c, { markets: ['ge'], budgetCents: 7000 }); // $70, all from credit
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
      expect(await adsBilling.topupOfPayment(pi, noReversals)).toBeNull();
      await adsBilling.handleStripeEvent({ id: 'evt_paid', type: 'checkout.session.completed' }, {
        id: 'cs_x', metadata: { kind: 'ads_topup', topupId: topup.id }, payment_status: 'paid', amount_total: 20000, currency: 'usd', payment_intent: pi,
      } as never, noReversals);
      expect(await adsBilling.topupOfPayment(pi, noReversals)).toBe(topup.id);
      expect(await adsBilling.topupOfPayment('pi_some_player_purchase', noReversals)).toBeNull();
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 30000 }); // $200 cash, $100 pilot + $200 match
      const state = { refunded: 0, disputes: [] as Array<{ status: string; amount: number }> };
      const client = {
        paymentIntents: noReversals.paymentIntents,
        charges: { list: vi.fn(async () => ({ data: [{ status: 'succeeded', amount_refunded: state.refunded }, { status: 'failed', amount_refunded: 99999 }] })) },
        disputes: { list: vi.fn(async () => ({ data: state.disputes })) },
      };
      const event = (type: string) => ({ id: `evt_${randomUUID()}`, type }) as never;
      const refunds = async () => (await ledgerOf(a.id)).filter((l) => l.kind === 'refund').map((l) => [l.cash_cents, l.credit_cents]);

      // Nothing returned yet: nothing written.
      await adsBilling.handleStripeReversal(event('refund.created'), topup.id, pi, client);
      expect(await refunds()).toEqual([]);
      // A quarter refunded: a quarter of the cash and of the match credit it earned, however often Stripe says so.
      state.refunded = 5000;
      await Promise.all([1, 2, 3].map(() => adsBilling.handleStripeReversal(event('charge.refunded'), topup.id, pi, client)));
      await adsBilling.handleStripeReversal(event('refund.updated'), topup.id, pi, client);
      expect(await refunds()).toEqual([[-5000, -5000]]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 15000, creditCents: 25000 });
      expect(mail.staffTopupReversed).toHaveBeenCalledTimes(1);
      expect(mail.staffTopupReversed).toHaveBeenCalledWith(expect.objectContaining({ topupId: topup.id, cashCents: -5000, creditCents: -5000, totalReversedCents: 5000, cashBalanceCents: 15000 }));
      // The rest is disputed: an inquiry takes nothing, an open dispute takes the money.
      state.disputes = [{ status: 'warning_needs_response', amount: 15000 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.created'), topup.id, pi, client);
      expect(await refunds()).toEqual([[-5000, -5000]]);
      state.disputes = [{ status: 'needs_response', amount: 15000 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.funds_withdrawn'), topup.id, pi, client);
      await adsBilling.handleStripeReversal(event('charge.dispute.updated'), topup.id, pi, client);
      expect(await refunds()).toEqual([[-5000, -5000], [-15000, -15000]]);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      // Never more than the top-up, whatever Stripe adds up to.
      state.disputes = [{ status: 'lost', amount: 999999 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.closed'), topup.id, pi, client);
      expect(await refunds()).toHaveLength(2);
      // The dispute is won: the money, and the match credit, come back.
      state.disputes = [{ status: 'won', amount: 15000 }];
      await adsBilling.handleStripeReversal(event('charge.dispute.funds_reinstated'), topup.id, pi, client);
      await adsBilling.handleStripeReversal(event('charge.dispute.closed'), topup.id, pi, client);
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
      } as never, noReversals);
      // Spend all of it: $300 credit and $155 of the $200 cash on a takeover.
      const c = await draft(a, { budgetCents: 45500 });
      await adsCampaigns.submit(a.owner.id, c.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000 - 15500, creditCents: 0 });
      const client = { ...noReversals, charges: { list: async () => ({ data: [{ status: 'succeeded', amount_refunded: 20000 }] }) }, disputes: { list: async () => ({ data: [] }) } };
      await adsBilling.handleStripeReversal({ id: 'evt_r', type: 'charge.refunded' }, topup.id, pi, client);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: -15500, creditCents: 0 });
      expect(mail.staffTopupReversed).toHaveBeenCalledWith(expect.objectContaining({ cashCents: -20000, creditCents: -0, cashBalanceCents: -15500 }));
      // In debt, nothing more can be ordered, with or without credit.
      await adsAdmin.credit(staffId, a.id, 1000, 'test');
      const next = await draft(a, { markets: ['ge'], budgetCents: 7000 });
      expect(await code(adsCampaigns.submit(a.owner.id, next.id))).toBe('409:INSUFFICIENT_FUNDS');
      // A payment that is not an ads top-up changes nothing.
      await adsBilling.handleStripeReversal({ id: 'evt_o', type: 'charge.refunded' }, randomUUID(), 'pi_unknown', client);
      expect((await ledgerOf(a.id)).filter((l) => l.kind === 'refund')).toHaveLength(1);
    });

    // ── what the second review found (30 Dec 2026) ──
    /** A pending card top-up, with the Checkout event that pays it. */
    async function cardTopup(a: { id: string; owner: { id: string; email: string } }, amountCents = 20000) {
      const stripe = { checkout: { sessions: { create: vi.fn(async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.stripe.test/pay' })) } } } as never;
      const { topup } = await adsBilling.createTopup(a.owner, a.id, { amountCents, method: 'card' }, stripe);
      const pi = `pi_${randomUUID()}`;
      const metadata = { kind: 'ads_topup', topupId: topup.id };
      const paid = (client: typeof noReversals) => adsBilling.handleStripeEvent({ id: `evt_${randomUUID()}`, type: 'checkout.session.completed' }, {
        id: `cs_${topup.id}`, metadata, payment_status: 'paid', amount_total: amountCents, currency: 'usd', payment_intent: pi,
      } as never, client);
      const refund = (client: typeof noReversals, now?: Date) => adsBilling.handleStripeReversal({ id: `evt_${randomUUID()}`, type: 'charge.refunded' }, topup.id, pi, client, now);
      return { topup, pi, metadata, paid, refund };
    }
    const refunded = (cents: number) => ({ ...noReversals, charges: { list: async () => ({ data: [{ status: 'succeeded', amount_refunded: cents }] }) } });
    const refundRows = async (advertiserId: string) => (await ledgerOf(advertiserId)).filter((l) => l.kind === 'refund').map((l) => [l.cash_cents, l.credit_cents]);

    it('recognises a refund that arrives before the payment, and never leaves the refunded money in the balance', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      const client = { ...refunded(20000), paymentIntents: { retrieve: vi.fn(async () => ({ metadata: t.metadata })) } };
      expect(await adsBilling.topupOfPayment(t.pi, client)).toBe(t.topup.id);
      await t.refund(client);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      await t.paid(client);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      expect(await refundRows(a.id)).toEqual([[-20000, -20000]]);
      // Repeats change nothing.
      await t.paid(client);
      await t.refund(client);
      expect(await refundRows(a.id)).toHaveLength(1);
      // Once linked, Stripe is not asked whose payment it is.
      client.paymentIntents.retrieve.mockClear();
      expect(await adsBilling.topupOfPayment(t.pi, client)).toBe(t.topup.id);
      expect(client.paymentIntents.retrieve).not.toHaveBeenCalled();
      // When Stripe cannot say whose payment it is, the event must be retried, not taken for a player's.
      const down = { ...noReversals, paymentIntents: { retrieve: async () => { throw new Error('stripe down'); } } };
      await expect(adsBilling.topupOfPayment('pi_not_seen', down)).rejects.toThrow('stripe down');
    });

    it('sees a refund made while the payment is being credited', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      let reads = 0;
      const client = { ...noReversals, charges: { list: async () => {
        reads += 1;
        if (reads > 1) return { data: [{ status: 'succeeded', amount_refunded: 20000 }] };
        // The refund is made, and its event handled, after this answer left Stripe and before the credit is written.
        await t.refund(refunded(20000));
        return { data: [{ status: 'succeeded', amount_refunded: 0 }] };
      } } };
      await t.paid(client);
      expect(reads).toBe(2);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
    });

    it('throws an old read away: a slow answer from before a refund never restores the refunded money', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      let reads = 0;
      let release = () => {};
      let asked = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const waiting = new Promise<void>((resolve) => { asked = resolve; });
      // Answers "nothing refunded", but only after the refund below was applied; asked again, it knows better.
      const slow = { ...noReversals, charges: { list: async () => {
        reads += 1;
        if (reads > 1) return { data: [{ status: 'succeeded', amount_refunded: 5000 }] };
        asked();
        await held;
        return { data: [{ status: 'succeeded', amount_refunded: 0 }] };
      } } };
      const old = t.refund(slow);
      await waiting;
      await t.refund(refunded(5000));
      release();
      await old;
      expect(reads).toBe(2);
      expect(await refundRows(a.id)).toEqual([[-5000, -5000]]);
      expect((await balanceOf(db.sql, a.id)).cashCents).toBe(15000);
    });

    it('does not let ad credit buy anything while a refunded top-up is still owed', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      const c = await draft(a, { budgetCents: 45500 });
      await adsCampaigns.submit(a.owner.id, c.id);
      await t.refund(refunded(20000));
      await adsAdmin.credit(staffId, a.id, 20000, 'test');
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: -15500, creditCents: 20000 });
      const next = await draft(a, { markets: ['ge'], budgetCents: 7000 });
      await expect(adsCampaigns.submit(a.owner.id, next.id)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', details: { shortCents: 15500 } });
      // The debt paid off, the credit works again.
      await addCash(a.owner, a.id, 15500);
      await adsCampaigns.submit(a.owner.id, next.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 13000 });
    });

    it('takes the matched credit of a refunded top-up back when the campaign that held it gives it back, once', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      // $100 pilot and $200 match, all held, with $155 of the cash; then the card payment is disputed.
      const c = await draft(a, { budgetCents: 45500 });
      await adsCampaigns.submit(a.owner.id, c.id);
      const disputed = (status: string) => ({ ...noReversals, disputes: { list: async () => ({ data: [{ status, amount: 20000 }] }) } });
      await t.refund(disputed('needs_response'));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: -15500, creditCents: 0 });
      await adsCampaigns.cancel(a.owner.id, c.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      expect(await refundRows(a.id)).toEqual([[-20000, 0], [0, -20000]]);
      // Stripe's events again, and another campaign sent and cancelled: nothing more is taken.
      await t.refund(disputed('lost'));
      const next = await draft(a, { markets: ['ge'], budgetCents: 7000 });
      await adsCampaigns.submit(a.owner.id, next.id);
      await adsCampaigns.cancel(a.owner.id, next.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      // The dispute won after all: cash and match come back in full.
      await t.refund(disputed('won'));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 30000 });
    });

    it('never takes credit given after a refund when Stripe repeats the event or the payment', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      const c = await live(a, { budgetCents: 30000 }); // the $100 pilot and the $200 match, all held
      await t.refund(refunded(10000)); // $100 of the match is owed, none of it can be taken now
      await adsAdmin.credit(staffId, a.id, 7000, 'test');
      await t.refund(refunded(10000));
      await t.paid(refunded(10000));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 10000, creditCents: 7000 });
      expect(await refundRows(a.id)).toEqual([[-10000, 0]]);
      // What was held is still collected, from the campaign that held it.
      await adsCampaigns.cancel(a.owner.id, c.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 10000, creditCents: 7000 + 20000 });
    });

    it('takes back only the matched part of what a settled campaign did not spend, and leaves credit given later alone', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      const c = await live(a, { budgetCents: 30000 }); // the $100 pilot and the $200 match
      await t.refund(refunded(10000)); // half of the payment: half of the match is owed
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 10000, creditCents: 0 });
      await deliver(c.id, 'boards', 'tr', 10000); // $240
      await runAdsSettlement(at(END, 1));
      // $60 of credit came back, all of it owed; $40 of the match was already used on impressions.
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 10000, creditCents: 0 });
      await adsAdmin.credit(staffId, a.id, 7000, 'test');
      const next = await draft(a, { markets: ['ge'], budgetCents: 7000 });
      await adsCampaigns.submit(a.owner.id, next.id);
      await adsCampaigns.cancel(a.owner.id, next.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 10000, creditCents: 7000 });
    });

    it('never takes the owed match from credit given after the refund, whatever comes back first', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      // Rejected once before the refund, so its first hold is old; its next one is not.
      const again = await draft(a, { markets: ['ge'], budgetCents: 7000 });
      await adsCampaigns.submit(a.owner.id, again.id);
      await adsCampaigns.reject(staffId, again.id, 'logo');
      const first = await draft(a, { budgetCents: 20000 }); // of the $300 credit
      const second = await draft(a, { markets: ['gb'], budgetCents: 10000 }); // the rest of it
      await adsCampaigns.submit(a.owner.id, first.id);
      await adsCampaigns.submit(a.owner.id, second.id);
      await t.refund(refunded(20000)); // $200 of match owed, all credit held
      await adsAdmin.credit(staffId, a.id, 12000, 'test');
      const later = await draft(a, { markets: ['ge'], budgetCents: 5000 });
      await adsCampaigns.submit(a.owner.id, later.id);
      await adsCampaigns.patch(a.owner.id, again.id, { name: 'Without the logo' });
      await adsCampaigns.submit(a.owner.id, again.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 0 });
      // $100 of the debt is collected; the campaigns paid with the new credit still come back whole.
      await adsCampaigns.cancel(a.owner.id, second.id);
      await adsCampaigns.cancel(a.owner.id, later.id);
      await adsCampaigns.cancel(a.owner.id, again.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 12000 });
      await adsCampaigns.cancel(a.owner.id, first.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 12000 + 10000 });
    });

    it('collects the owed match also when the campaign was sent while the refund was waiting its turn', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      const c = await draft(a, { budgetCents: 30000 });
      let refund: Promise<void> | undefined;
      await db.sql.begin(async (tx) => {
        await tx`SELECT id FROM ads.topups WHERE id = ${t.topup.id} FOR UPDATE`;
        refund = t.refund(refunded(20000)); // its transaction starts now, and waits
        await new Promise((resolve) => setTimeout(resolve, 200));
        await adsCampaigns.submit(a.owner.id, c.id);
      });
      await refund;
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 0 });
      await adsCampaigns.cancel(a.owner.id, c.id);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
    });

    it('lets a cancellation and a Stripe event about the same company run at once', async () => {
      for (let i = 0; i < 12; i += 1) {
        const a = await advertiser();
        const t = await cardTopup(a);
        await t.paid(noReversals);
        const c = await draft(a, { budgetCents: 30000 });
        await adsCampaigns.submit(a.owner.id, c.id);
        await t.refund(refunded(10000));
        await Promise.all([t.refund(refunded(20000)), adsCampaigns.cancel(a.owner.id, c.id), t.refund(refunded(20000))]);
        expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      }
    });

    it('gives match credit restored by a won dispute an end date when its own has passed', async () => {
      const a = await advertiser();
      const t = await cardTopup(a);
      await t.paid(noReversals);
      const disputed = (status: string) => ({ ...noReversals, disputes: { list: async () => ({ data: [{ status, amount: 20000 }] }) } });
      await t.refund(disputed('needs_response'));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 10000 });
      const [{ expires }] = await db.sql<Array<{ expires: string }>>`SELECT credit_expires_on::text AS expires FROM ads.advertisers WHERE id = ${a.id}`;
      const later = at(expires, 5);
      await runAdsSettlement(later);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 0, creditCents: 0 });
      await t.refund(disputed('won'), later);
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 20000 });
      const [row] = await db.sql<Array<{ expires: string | null }>>`SELECT credit_expires_on::text AS expires FROM ads.advertisers WHERE id = ${a.id}`;
      expect(row.expires).toBe(addDays(adsToday(later), RETURNED_CREDIT_GRACE_DAYS));
      await runAdsSettlement(at(row.expires!, 1));
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 20000, creditCents: 0 });
    });

    it('counts nothing for a campaign that is closed or being closed, even while the game still thinks it runs', async () => {
      const a = await advertiser({ cashCents: 50000 });
      const c = await live(a);
      const [line] = await db.sql<Array<{ id: string }>>`SELECT id FROM ads.campaign_lines WHERE campaign_id = ${c.id}`;
      clearServeCache();
      const send = () => adsServe.recordEvents({
        token: signServeToken('tr', NOW), session: randomUUID(), viewer: randomUUID(), game: 'kickoff', device: 'phone',
        events: [{ type: 'impression', lineId: line.id }],
      } as never, '10.0.0.1', NOW);
      const delivered = async () => (await db.sql<Array<{ n: number }>>`SELECT coalesce(sum(impressions), 0)::int AS n FROM ads.delivery WHERE campaign_id = ${c.id}`)[0].n;
      expect(await send()).toBe(1);
      // A report that arrives while the campaign is being closed waits for it, then finds it closed.
      let report: Promise<number> | undefined;
      await db.sql.begin(async (tx) => {
        await tx`SELECT 1 FROM ads.campaigns WHERE id = ${c.id} FOR UPDATE`;
        report = send();
        const first = await Promise.race([report, new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))]);
        expect(first).toBe('waiting');
        await tx`UPDATE ads.campaigns SET status = 'cancelled', settled_at = now() WHERE id = ${c.id}`;
      });
      expect(await report).toBe(0);
      // And with the minute-old list of running campaigns still in memory.
      expect(await send()).toBe(0);
      expect(await delivered()).toBe(1);
    });

    it('adds up the whole flight in a report, also when it is longer than the days it lists', async () => {
      const a = await advertiser({ cashCents: 50000 });
      const c = await live(a);
      for (let i = 0; i < 130; i += 1) await deliver(c.id, 'boards', 'tr', 10, addDays(START, i));
      const report = await adsCampaigns.report(a.owner.id, c.id, at(START, 129));
      expect(report.daily).toHaveLength(120);
      expect(report.totals.impressions).toBe(1300);
      expect(report.spentCents).toBe(3120);
      expect(report.effectiveCpmCents).toBe(2400);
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
        adsCampaigns.quote(intruder, b.id, { lines: [], markets: [], startsOn: null, endsOn: null, budgetCents: 0 }), adsCampaigns.list(intruder, b.id),
        adsCampaigns.create(intruder, b.id, { name: 'x', goal: 'seen', lines: [], markets: [], startsOn: null, endsOn: null, budgetCents: 0, creativeId: null, card: { headline: '', line: '', code: '', url: '' } }),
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
    it('sums up the overview and the queue, and a change of the rate card never moves the CPM of a campaign already sent', async () => {
      const a = await advertiser({ cashCents: 100000 });
      const c = await draft(a);
      await adsCampaigns.submit(a.owner.id, c.id);
      expect(await adsAdmin.overview()).toEqual({ bookedCents: 24000, spentCents30: 0, boardSellThrough: 0, queueCount: 1, newLeads: expect.any(Number), advertisers: expect.any(Number) });
      const [queued] = (await adsCampaigns.queue()).campaigns;
      expect(queued).toMatchObject({
        budgetCents: 24000, startsOn: START, endsOn: END, plannedImpressions: 10000, blendedCpmCents: 2400, limited: false,
        advertiser: { id: a.id }, creative: { status: 'review' }, lines: [{ placementId: 'boards' }],
        cells: [{ placementId: 'boards', market: 'tr', cpmCents: 2400, budgetCents: 24000, plannedImpressions: 10000, impressions: 0, spentCents: 0 }],
      });
      expect(queued).not.toHaveProperty('priceCents');
      const listed = (await adsAdmin.advertisers()).advertisers.find((x) => x.id === a.id)!;
      expect(listed).toMatchObject({ status: 'active', market: 'tr', bookedCents: 24000, spentCents: 0, ownerEmail: a.owner.email });

      // Staff double the boards CPM, switch Germany off and raise the smallest budget.
      const card = await adsAdmin.putRateCard(staffId, {
        placements: [{ id: 'boards', rates: [6400, 4800, 2800], enabled: true }],
        markets: [{ code: 'de', tier: 0, enabled: false }],
        settings: {
          pricing: { minBudgetCents: 10000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 },
          pacing: { headroom: 1.3, sellableShare: 0.8, minChance: 0.05 },
        },
      });
      expect(card.settings).toMatchObject({ pricing: { minBudgetCents: 10000 }, pacing: { headroom: 1.3, sellableShare: 0.8, minChance: 0.05 }, loop: { sponsorSlots: 6 } });
      expect(card.settings).not.toHaveProperty('shares');
      const catalogue = await adsCatalogue.get();
      expect(catalogue.placements.find((p) => p.id === 'boards')!.cpmCents.tr).toBe(4800);
      expect(catalogue.pricing).toMatchObject({ minBudgetCents: 10000 });
      expect(catalogue.markets.map((m) => m.code)).not.toContain('de');
      expect(await code(adsAdmin.putRateCard(staffId, { placements: [{ id: 'nope', rates: [1, 1, 1], enabled: true }], markets: [] }))).toBe('422:VALIDATION_ERROR');
      // A new quote is at the new price, with the new rules...
      const fresh = await adsCampaigns.quote(a.owner.id, a.id, { lines: [{ placementId: 'boards' }], markets: ['gb'], startsOn: START, endsOn: END, budgetCents: 9000 });
      expect([fresh.rows[0].cpmCents, fresh.problems.map((p) => p.code)]).toEqual([6400, ['BUDGET_TOO_LOW']]);
      // ...the campaign already sent keeps the CPM it was sent with, in review, when it runs and when it is charged.
      expect((await adsCampaigns.queue()).campaigns[0].cells[0]).toMatchObject({ cpmCents: 2400, budgetCents: 24000, plannedImpressions: 10000 });
      await adsCampaigns.approve(staffId, c.id);
      await runAdsSettlement(at(START));
      await deliver(c.id, 'boards', 'tr', 1000, addDays(START, 1));
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign).toMatchObject({ status: 'running', spentCents: 2400, blendedCpmCents: 2400 });
      // Mid-flight: the last 30 days of spend, and how much of the coming week's boards is planned.
      const mid = await adsAdmin.overview(at(START, 1));
      expect(mid).toMatchObject({ bookedCents: 24000, spentCents30: 2400, queueCount: 0 });
      expect(mid.boardSellThrough).toBeGreaterThan(0);
      expect(mid.boardSellThrough).toBeLessThan(1);
      expect((await adsAdmin.overview(at(START, 40))).spentCents30).toBe(0);
      expect(await runAdsSettlement(at(END, 1))).toMatchObject({ finished: 1, budgetReturns: 1 });
      expect((await adsCampaigns.get(a.owner.id, c.id)).campaign).toMatchObject({ status: 'done', spentCents: 2400 });
      // $240 held from the credit, $24 spent: $216 back. A finished campaign no longer counts as booked.
      expect(await balanceOf(db.sql, a.id)).toEqual({ cashCents: 100000, creditCents: 35000 - 2400 });
      expect((await adsAdmin.advertisers()).advertisers.find((x) => x.id === a.id)).toMatchObject({ bookedCents: 0, spentCents: 2400 });
      await adsAdmin.putRateCard(staffId, {
        placements: [{ id: 'boards', rates: [3200, 2400, 1400], enabled: true }], markets: [{ code: 'de', tier: 0, enabled: true }],
        settings: {
          pricing: { minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 },
          pacing: { headroom: 1.15, sellableShare: 0.85, minChance: 0.02 },
        },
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
      // Many servers at once, in any order: the newest snapshot is the one that stays.
      await Promise.all(Array.from({ length: 12 }, (_, i) => refreshInventory(async () => overview(`2027-01-10T${String(20 - i)}:00:00.000Z`, i === 0 ? 80000 : 99999))));
      clearRateCardCache();
      expect((await adsCatalogue.get()).traffic).toMatchObject({ asOf: '2027-01-10T20:00:00.000Z' });
      expect((await adsCatalogue.get()).traffic.visitors7).toBe(80000);
      await db.sql`UPDATE ads.settings SET value = 'null' WHERE key = 'inventory'`;
    });
  });
});
