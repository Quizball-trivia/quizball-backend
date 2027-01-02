import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { roleAllows, assertRole, assertNotBlocked, assertVerified, type Area } from '../../src/modules/ads/ads.access.js';
import { fallbackInventory, isInventory } from '../../src/modules/ads/ads.inventory.js';
import { catalogueOf } from '../../src/modules/ads/ads.catalogue.js';
import { cellChance, drawWeighted, layoutBoards, marketFor } from '../../src/modules/ads/ads.serve.js';
import { parseCreativeDataUrl, reencodeCreative } from '../../src/modules/ads/ads.storage.js';
import { inviteSlug } from '../../src/modules/ads/ads.admin.js';
import { newReference } from '../../src/modules/ads/ads.billing.js';
import { addressHash, readServeToken, SERVE_TOKEN_TTL_MS, signServeToken, viewerHash } from '../../src/modules/ads/ads.config.js';
import { cardGate } from '../../src/modules/ads/ads.billing.js';
import { createCampaignBodySchema, eventsBodySchema, putRateCardBodySchema, quoteBodySchema, topupBodySchema } from '../../src/modules/ads/ads.schemas.js';
import { MEMBER_ROLES } from '../../src/modules/ads/ads.types.js';
import { addDays, adsToday, daysBetween, endOfDay, isDay, overlapDays, upcomingWeeks, weekStartOf } from '../../src/modules/ads/ads.weeks.js';
import { KNOWN_GAMES } from '../../src/modules/ads/ads.serve.js';
import { classifyMigration } from '../../scripts/migration-safety.mjs';
import { MARKETS, rateCard } from './ads.fixtures.js';

describe('ads dates', () => {
  it('lists the eight Mondays after today', () => {
    expect(upcomingWeeks('2026-12-25')).toEqual(['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01', '2027-02-08', '2027-02-15']);
    expect(upcomingWeeks('2026-12-28')[0]).toBe('2027-01-04');
    expect(upcomingWeeks('2026-12-27')[0]).toBe('2026-12-28');
    expect(weekStartOf('2026-12-27')).toBe('2026-12-21');
    expect(adsToday(new Date('2027-03-01T23:59:59Z'))).toBe('2027-03-01');
    expect([isDay('2026-12-28'), isDay('2026-02-30'), isDay('28-12-2026'), isDay('2026-12-28T00:00:00Z')]).toEqual([true, false, false, false]);
  });

  it('counts the days of a flight and the days two flights share', () => {
    expect(daysBetween('2027-01-08', '2027-01-21') + 1).toBe(14);
    expect(addDays('2027-02-27', 2)).toBe('2027-03-01');
    expect(overlapDays('2027-01-08', '2027-01-21', '2027-01-08', '2027-01-21')).toBe(14);
    expect(overlapDays('2027-01-08', '2027-01-21', '2027-01-21', '2027-02-10')).toBe(1);
    expect(overlapDays('2027-01-08', '2027-01-21', '2027-01-22', '2027-02-10')).toBe(0);
    expect(overlapDays('2027-01-08', '2027-01-21', '2026-12-01', '2027-03-01')).toBe(14);
    expect(overlapDays('2027-01-10', '2027-01-12', '2027-01-01', '2027-01-11')).toBe(2);
    // A flight ends when its last day does.
    expect(new Date(endOfDay('2027-01-21')).toISOString()).toBe('2027-01-22T00:00:00.000Z');
  });
});

describe('the serve token', () => {
  const now = new Date('2027-01-05T12:00:00Z');

  it('is accepted for six hours, for the market it was signed for, and not otherwise', () => {
    const token = signServeToken('tr', now);
    expect(token).toMatch(/^v1\.tr\.[0-9a-z]+\.[\w-]{12}\.[\w-]{43}$/);
    expect(token.length).toBeLessThanOrEqual(160);
    expect(readServeToken(token, now)).toEqual({ market: 'tr', id: token.split('.')[3], issuedAt: now.getTime() });
    expect(readServeToken(token, new Date(now.getTime() + SERVE_TOKEN_TTL_MS))).not.toBeNull();
    expect(readServeToken(token, new Date(now.getTime() + SERVE_TOKEN_TTL_MS + 1000))).toBeNull();
    expect(readServeToken(token, new Date(now.getTime() - 5 * 60_000))).toBeNull();   // issued "in the future"
    // Every token is its own: the id is what the per-token cap counts.
    expect(signServeToken('tr', now)).not.toBe(token);
  });

  it('cannot be forged or edited', () => {
    const token = signServeToken('tr', now);
    const [v, market, issued, id, sig] = token.split('.');
    const later = (Math.floor(now.getTime() / 1000) + 3600).toString(36);
    for (const forged of [
      [v, 'ge', issued, id, sig], [v, market, later, id, sig], [v, market, issued, 'BBBBBBBBBBBB', sig], ['v2', market, issued, id, sig],
      [v, market, issued, id, sig.slice(0, -1)], [v, market, issued, id, ''], [v, market, issued, id], [v, market, issued, id, sig, 'x'],
    ]) expect(readServeToken(forged.join('.'), now)).toBeNull();
    for (const junk of [undefined, null, 42, {}, '', 'v1.tr', 'x'.repeat(161), token.toUpperCase()]) expect(readServeToken(junk, now)).toBeNull();
    // Signed with another key (another environment's token).
    expect(readServeToken(signServeToken('tr', now, { ADS_VIEWER_SALT: 'another-environment-secret-0001' }), now)).toBeNull();
  });

  it('hashes an address differently every day, and knows the games it counts', () => {
    const one = addressHash('203.0.113.7', '2027-01-05');
    expect(one).toMatch(/^[0-9a-f]{32}$/);
    expect(addressHash('203.0.113.7', '2027-01-05')).toBe(one);
    expect(addressHash('203.0.113.7', '2027-01-06')).not.toBe(one);
    expect(addressHash('203.0.113.8', '2027-01-05')).not.toBe(one);
    expect([...KNOWN_GAMES].sort()).toEqual(['full-time', 'kickoff', 'play', 'search', 'sky-shot', 'stage', 'tic-tac-toe']);
  });

  it('keeps card top-ups off whenever a payment could not be reported back', () => {
    const ok = { hasClient: true, webhookSecret: 'whsec_abc', nodeEnv: 'prod', checkoutOk: true };
    expect(cardGate(ok)).toBe(true);
    // No webhook secret, or one the app would not mount the webhook with: a card would be charged and never credited.
    expect(cardGate({ ...ok, webhookSecret: undefined })).toBe(false);
    expect(cardGate({ ...ok, webhookSecret: '' })).toBe(false);
    expect(cardGate({ ...ok, webhookSecret: 'placeholder' })).toBe(false);
    expect(cardGate({ ...ok, nodeEnv: 'staging', webhookSecret: 'placeholder' })).toBe(false);
    expect(cardGate({ ...ok, nodeEnv: 'local', webhookSecret: 'placeholder' })).toBe(true);
    // No client, or the store's own checkout check fails (wrong key for the environment, no account id).
    expect(cardGate({ ...ok, hasClient: false })).toBe(false);
    expect(cardGate({ ...ok, checkoutOk: false })).toBe(false);
  });
});

describe('ads roles', () => {
  it('owner: all; manager: campaigns and creatives; creative: creatives; billing: billing; viewer: read only', () => {
    const areas: Area[] = ['read', 'campaigns', 'creatives', 'billing', 'account'];
    const table = Object.fromEntries(MEMBER_ROLES.map((role) => [role, areas.filter((a) => roleAllows(role, a)).join(' ')]));
    expect(table).toEqual({
      owner: 'read campaigns creatives billing account',
      manager: 'read campaigns creatives',
      creative: 'read creatives',
      billing: 'read billing',
      viewer: 'read',
    });
    expect(() => assertRole('viewer', 'campaigns')).toThrow(/role/);
    expect(() => assertRole('manager', 'campaigns')).not.toThrow();
  });

  it('lets only a verified, unblocked advertiser spend', () => {
    expect(() => assertVerified({ status: 'active' })).not.toThrow();
    expect(() => assertVerified({ status: 'pending' })).toThrow(expect.objectContaining({ statusCode: 409, code: 'ADVERTISER_NOT_VERIFIED' }));
    expect(() => assertVerified({ status: 'blocked' })).toThrow(expect.objectContaining({ statusCode: 403, code: 'ADVERTISER_BLOCKED' }));
    expect(() => assertNotBlocked({ status: 'pending' })).not.toThrow();
  });
});

describe('ads serving rules', () => {
  it('maps a country to its market, everything else to "every other country"', () => {
    expect(marketFor('tr', MARKETS)).toBe('tr');
    expect(marketFor('GB', MARKETS)).toBe('gb');
    expect(marketFor('JP', MARKETS)).toBe('row');
    expect(marketFor(null, MARKETS)).toBe('row');
    const off = MARKETS.map((m) => (m.code === 'tr' || m.code === 'row' ? { ...m, enabled: false } : m));
    expect([marketFor('TR', off), marketFor('GE', off)]).toEqual([null, 'ge']);
  });

  const pacing = { headroom: 1.15, sellableShare: 0.85, minChance: 0.02 };
  // Ten days left (to the end of the 15th), 1,000 viewable impressions a day in this market.
  const now = new Date('2027-01-06T00:00:00Z');
  const chance = (bought: number, delivered: number, supply = 1000, when = now) => cellChance({ bought, delivered, endsOn: '2027-01-15' }, supply, pacing, when);

  it('shows a cell as often as it needs to spend its budget evenly up to its last day', () => {
    // 5,000 still to deliver in ten days = 500 a day of the 1,000 there are: half the answers, plus the headroom.
    expect(chance(5000, 0)).toBeCloseTo(0.5 * 1.15, 12);
    expect(chance(8000, 3000)).toBeCloseTo(0.5 * 1.15, 12);
    // Behind (needs more than there is): every answer.
    expect(chance(20000, 0)).toBe(1);
    // Ahead (nearly done with days to go): a low chance, but never below the floor while budget is left.
    expect(chance(5000, 4900)).toBeCloseTo(0.02, 12);
    expect(chance(5000, 4999)).toBe(0.02);
    expect(chance(5000, 4000)).toBeCloseTo((1000 / 10 / 1000) * 1.15, 12);
    // The chance climbs as the last day comes closer with the same amount left.
    expect(chance(5000, 4000, 1000, new Date('2027-01-14T00:00:00Z'))).toBeCloseTo((1000 / 2 / 1000) * 1.15, 12);
    // In the last hour (and after the end, until settlement closes it) "days left" stops at one hour.
    expect(chance(5000, 4990, 1000, new Date('2027-01-15T23:59:00Z'))).toBeCloseTo((10 / (1 / 24) / 1000) * 1.15, 12);
    expect(chance(5000, 4990, 1000, new Date('2027-01-17T00:00:00Z'))).toBeCloseTo((10 / (1 / 24) / 1000) * 1.15, 12);
    // A market with no measured traffic cannot be paced: whoever turns up sees it.
    expect(chance(5000, 0, 0)).toBe(1);
  });

  it('never shows a cell whose budget is spent', () => {
    expect(chance(5000, 5000)).toBe(0);
    expect(chance(5000, 9000)).toBe(0);
    expect(chance(0, 0)).toBe(0);
    expect(chance(5000, 5000, 0)).toBe(0);
    expect(drawWeighted([{ id: 'spent', chance: 0 }, { id: 'live', chance: 0.3 }], (c) => c.chance, 6, () => 0).map((c) => c.id)).toEqual(['live']);
  });

  it('gives sponsors at most their share of the loop, in turn, with the house slots spread out', () => {
    const H = null;
    expect(layoutBoards(0, 8, 6)).toEqual(Array(8).fill(H));
    expect(layoutBoards(1, 8, 6)).toEqual([0, 0, 0, H, 0, 0, 0, H]);
    expect(layoutBoards(2, 8, 6)).toEqual([0, 1, 0, H, 1, 0, 1, H]);
    expect(layoutBoards(4, 8, 6)).toEqual([0, 1, 2, H, 3, 0, 1, H]);
    expect(layoutBoards(6, 8, 6)).toEqual([0, 1, 2, H, 3, 4, 5, H]);
    for (let sponsors = 1; sponsors <= 6; sponsors += 1) {
      for (const [slots, sponsorSlots] of [[8, 6], [8, 4], [8, 1], [10, 6], [12, 9], [8, 8], [8, 0], [6, 9]]) {
        const loop = layoutBoards(sponsors, slots, sponsorSlots);
        const sold = Math.min(slots, sponsorSlots);
        expect(loop).toHaveLength(slots);
        expect(loop.filter((x) => x !== null)).toHaveLength(sold);
        // Sponsors share their slots evenly: no one has more than one slot more than another.
        const counts = Array.from({ length: sponsors }, (_, i) => loop.filter((x) => x === i).length);
        if (sold > 0) expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
        // House slots are never side by side (the loop wraps) while sponsors have at least half of it.
        if (sold * 2 >= slots && sold < slots) {
          expect(loop.some((x, i) => x === null && loop[(i + 1) % slots] === null)).toBe(false);
        }
      }
    }
  });

  it('draws sponsors without replacement, weighted by their chance', () => {
    const cells = [{ id: 'a', chance: 1 }, { id: 'b', chance: 0.5 }, { id: 'c', chance: 0.5 }];
    const draw = (count: number, randoms: number[]) => { let i = 0; return drawWeighted(cells, (c) => c.chance, count, () => randoms[i++ % randoms.length]).map((c) => c.id); };
    expect(draw(1, [0])).toEqual(['a']);
    expect(draw(1, [0.49])).toEqual(['a']);    // a holds the first half of the weight
    expect(draw(1, [0.5])).toEqual(['b']);
    expect(draw(1, [0.99])).toEqual(['c']);
    expect(draw(2, [0.99, 0])).toEqual(['c', 'a']);
    // Never the same one twice, never more than there are.
    expect(draw(9, [0.3]).sort()).toEqual(['a', 'b', 'c']);
    expect(drawWeighted([], () => 1, 3)).toEqual([]);
    // Over many draws a cell is picked in proportion to its weight.
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const first = Array.from({ length: 4000 }, () => drawWeighted(cells, (c) => c.chance, 1, random)[0].id);
    expect(first.filter((id) => id === 'a').length / 4000).toBeCloseTo(0.5, 1);
    expect(first.filter((id) => id === 'b').length / 4000).toBeCloseTo(0.25, 1);
  });
});

describe('ads inputs', () => {
  it('validates a delivery report strictly', () => {
    const ok = { token: signServeToken('tr'), viewer: 'viewer-1', session: 'session-1', game: 'kickoff', device: 'computer', events: [{ lineId: '5f0c8b1e-6f0a-4c1e-9f43-0d0f6f1f2a11', type: 'time', value: 12 }] };
    expect(eventsBodySchema.safeParse(ok).success).toBe(true);
    for (const bad of [{ ...ok, token: undefined }, { ...ok, token: 'short' }, { ...ok, viewer: 'x y z 1 2 3' }, { ...ok, session: '' }, { ...ok, device: 'tv' }, { ...ok, events: [{ ...ok.events[0], value: Infinity }] }, { ...ok, events: [{ ...ok.events[0], lineId: 1 }] }]) {
      expect(eventsBodySchema.safeParse(bad).success).toBe(false);
    }
  });

  it('bounds a top-up, a campaign and a rate-card edit', () => {
    expect(topupBodySchema.safeParse({ amountCents: 5000, method: 'bank' }).success).toBe(true);
    for (const amountCents of [4999, 500001, 5000.5, -5000]) expect(topupBodySchema.safeParse({ amountCents, method: 'card' }).success).toBe(false);
    expect(topupBodySchema.safeParse({ amountCents: 5000, method: 'crypto' }).success).toBe(false);
    expect(createCampaignBodySchema.parse({ name: ' Spring ' })).toMatchObject({ name: 'Spring', goal: 'seen', lines: [], markets: [], startsOn: null, endsOn: null, budgetCents: 0, creativeId: null });
    expect(createCampaignBodySchema.safeParse({ name: 'x', lines: [{ placementId: 'boards' }], markets: ['tr'], startsOn: '2027-01-08', endsOn: '2027-01-21', budgetCents: 20000 }).success).toBe(true);
    expect(createCampaignBodySchema.safeParse({ name: 'x', startsOn: '2027-02-30' }).success).toBe(false); // not a date
    expect(createCampaignBodySchema.safeParse({ name: 'x', budgetCents: 199.5 }).success).toBe(false);
    expect(createCampaignBodySchema.safeParse({ name: 'x', budgetCents: -1 }).success).toBe(false);
    // The weekly model is gone: slots and weeks are refused, not ignored.
    expect(createCampaignBodySchema.safeParse({ name: 'x', lines: [{ placementId: 'boards', slots: 2 }] }).success).toBe(false);
    expect(createCampaignBodySchema.safeParse({ name: 'x', weeks: ['2026-12-28'] }).success).toBe(false);
    // A quote can be asked for with anything missing: the answer lists what is wrong.
    expect(quoteBodySchema.parse({})).toEqual({ lines: [], markets: [], startsOn: null, endsOn: null, budgetCents: 0 });
    expect(createCampaignBodySchema.safeParse({ name: 'x', card: { url: 'javascript:alert(1)' } }).success).toBe(false);
    expect(createCampaignBodySchema.safeParse({ name: 'x', status: 'running', priceCents: 0 }).success).toBe(false);
    expect(putRateCardBodySchema.safeParse({ settings: { inventory: { visitors7: 1 } } }).success).toBe(false);
    expect(putRateCardBodySchema.safeParse({ placements: [{ id: 'boards', rates: [1, 2], enabled: true }] }).success).toBe(false);
    const pricing = { minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 };
    const pacing = { headroom: 1.15, sellableShare: 0.85, minChance: 0.02 };
    expect(putRateCardBodySchema.safeParse({ settings: { pricing, pacing, loop: { slots: 8, seconds: 6, sponsorSlots: 6 } } }).success).toBe(true);
    const badSettings = [
      { pricing: { ...pricing, minBudgetCents: 6000000 } },           // above the largest budget
      { pricing: { ...pricing, minDays: 60 } },                       // longer than the longest campaign
      { pricing: { ...pricing, leadDays: 60, horizonDays: 30 } },     // nothing would fit before the horizon
      { pricing: { ...pricing, maxBudgetCents: 3_000_000_000 } },
      { pricing: { minCents: 4000, roundCents: 500, multiMarketMin: 5, multiMarketDiscount: 0.15 } },   // the weekly shape
      { pacing: { ...pacing, headroom: 0.5 } }, { pacing: { ...pacing, sellableShare: 0 } }, { pacing: { ...pacing, sellableShare: 1.2 } }, { pacing: { ...pacing, minChance: 2 } },
      { loop: { slots: 8, seconds: 6, sponsorSlots: 9 } }, { loop: { slots: 8, seconds: 6 } },
      { shares: [{ slots: 1, mult: 1 }] },
    ];
    for (const settings of badSettings) expect([settings, putRateCardBodySchema.safeParse({ settings }).success]).toEqual([settings, false]);
  });

  it('accepts only real PNG, JPEG or WebP images up to 2 MB, and re-encodes them', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    expect(parseCreativeDataUrl(`data:image/png;base64,${png.toString('base64')}`).equals(png)).toBe(true);
    expect(() => parseCreativeDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toThrow(/PNG, JPEG or WebP/);
    expect(() => parseCreativeDataUrl('https://example.com/logo.png')).toThrow();
    expect(() => parseCreativeDataUrl(`data:image/png;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64')}`)).toThrow(/2 MB/);
    const out = await reencodeCreative(png);
    expect([out.width, out.height, out.data.subarray(8, 12).toString()]).toEqual([1, 1, 'WEBP']);
    // A real picture in a format we do not take (the declared type is only a claim): refused on what it decodes as.
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    await expect(reencodeCreative(gif)).rejects.toThrow(/could not be read/);
    // Says it is a PNG, is not a picture.
    await expect(reencodeCreative(Buffer.from('<script>alert(1)</script>'))).rejects.toThrow(/could not be read/);
  });

  it('makes invite slugs, bank references and viewer hashes that give nothing away', () => {
    expect(inviteSlug('Anadolu Spor Giyim A.Ş.')).toMatch(/^anadolu-spor-giyim-a-s-[0-9a-f]{8}$/);
    expect(inviteSlug('!!!')).toMatch(/^company-[0-9a-f]{8}$/);
    expect(inviteSlug('x'.repeat(200)).length).toBeLessThanOrEqual(57);
    expect(newReference()).toMatch(/^QBA-[2-9A-HJ-NP-Z]{6}$/);
    const hash = viewerHash('viewer-000001');
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
    expect(viewerHash('viewer-000001')).toBe(hash);
    expect(viewerHash('viewer-000002')).not.toBe(hash);
  });
});

describe('ads inventory and catalogue', () => {
  it('falls back to the constants of 25 Dec 2026', () => {
    const inv = fallbackInventory();
    expect(isInventory(inv)).toBe(true);
    expect([isInventory(null), isInventory({}), isInventory({ ...inv, bases: { board: 1 } })]).toEqual([false, false, false]);
    expect(inv.weekVisitors.row).toBe(20068);
    expect(Object.values(inv.share).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect(inv.share.tr).toBeCloseTo(8030 / 53168, 12);
  });

  it('publishes only what is on sale', () => {
    const card = rateCard();
    card.markets.find((m) => m.code === 'de')!.enabled = false;
    card.placements.find((p) => p.id === 'tifo')!.enabled = false;
    const c = catalogueOf(card);
    expect(c.markets.map((m) => m.code)).toEqual(['tr', 'br', 'gb', 'es', 'ar', 'us', 'in', 'ge', 'row']);
    expect(c.placements.map((p) => p.id)).toEqual(['boards', 'queue', 'result', 'daily', 'home']);
    expect(c.placements[0].cpmCents).toEqual({ tr: 2400, br: 1400, gb: 3200, es: 3200, ar: 1400, us: 3200, in: 1400, ge: 2400, row: 1400 });
    expect(c.placements[0]).toMatchObject({ kind: 'board', mode: 'self' });
    expect(Object.keys(c.placements[0]).sort()).toEqual(['cpmCents', 'id', 'kind', 'mode', 'name', 'weeklyImpressions']);
    expect(Object.keys(c).sort()).toEqual(['credits', 'estimate', 'loop', 'markets', 'placements', 'pricing', 'traffic']);
    expect(c.pricing).toEqual({ minBudgetCents: 5000, maxBudgetCents: 5000000, minDays: 3, maxDays: 56, leadDays: 2, horizonDays: 90 });
    expect(c.loop).toEqual({ slots: 8, seconds: 6, sponsorSlots: 6 });
    expect(c.placements[0].weeklyImpressions.tr).toBe(Math.round(66756 * (8030 / 53168)));
    expect(c.traffic.countries.find((x) => x.market === 'tr')).toEqual({ market: 'tr', name: 'Türkiye', visitors30: 21213, visitors7: 8030 });
    expect([c.traffic.perDay, c.traffic.viewsPerDay, c.traffic.daily.length]).toEqual([9634, 115014, 25]);
    expect(c).not.toHaveProperty('blockedIndustries');
  });
});

describe('the ads migration files', () => {
  const directory = join(__dirname, '../../supabase/migrations');
  const FILES = ['20261227100000_ads_manager.sql', '20261228100000_ads_cpm.sql', '20261231150000_ads_topup_reversal_version.sql'];

  it('are accepted by the migration runner as one transaction each, with local timeouts only', () => {
    for (const file of FILES) {
      const body = readFileSync(join(directory, file), 'utf8');
      expect([file, classifyMigration(body).nonTransactional]).toEqual([file, false]);
      expect(body).toMatch(/^SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '60s';/m);
      expect(body).not.toMatch(/^\s*SET (?!LOCAL)/m);
    }
  });

  it('follow each other, in order, and the runner checks the ads schema', () => {
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    const files = readdirSync(directory).filter((f) => f.endsWith('.sql')).sort();
    expect(files.slice(files.indexOf(FILES[0]!), files.indexOf(FILES[0]!) + 2)).toEqual(FILES.slice(0, 2));
    expect(files.filter((f) => FILES.includes(f))).toEqual(FILES);
    expect(readFileSync(join(__dirname, '../../scripts/run-migrations.mjs'), 'utf8')).toContain("'harness','ads')");
  });

  it('keeps the CPM migration server-only and leaves the first one alone', () => {
    const cpm = readFileSync(join(directory, FILES[1]), 'utf8');
    expect(cpm).toMatch(/REVOKE ALL ON ALL TABLES IN SCHEMA ads FROM PUBLIC, anon, authenticated;/);
    expect(cpm).not.toMatch(/CREATE POLICY|GRANT /);
    expect(cpm).not.toMatch(/CREATE TABLE/);
  });
});
