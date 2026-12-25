import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { roleAllows, assertRole, assertNotBlocked, assertVerified, type Area } from '../../src/modules/ads/ads.access.js';
import { fallbackInventory, isInventory } from '../../src/modules/ads/ads.inventory.js';
import { catalogueOf } from '../../src/modules/ads/ads.catalogue.js';
import { fillBoards, marketFor, pickShare } from '../../src/modules/ads/ads.serve.js';
import { parseCreativeDataUrl, reencodeCreative } from '../../src/modules/ads/ads.storage.js';
import { inviteSlug } from '../../src/modules/ads/ads.admin.js';
import { newReference } from '../../src/modules/ads/ads.billing.js';
import { addressHash, readServeToken, SERVE_TOKEN_TTL_MS, signServeToken, viewerHash } from '../../src/modules/ads/ads.config.js';
import { cardGate } from '../../src/modules/ads/ads.billing.js';
import { shortfallCreditCents } from '../../src/modules/ads/ads.pricing.js';
import { createCampaignBodySchema, eventsBodySchema, putRateCardBodySchema, topupBodySchema } from '../../src/modules/ads/ads.schemas.js';
import { MEMBER_ROLES } from '../../src/modules/ads/ads.types.js';
import { activeShare, addDays, adsToday, availability, isMonday, secondsInsideWeeks, slotKey, upcomingWeeks, weekOpen, weekStartOf } from '../../src/modules/ads/ads.weeks.js';
import { KNOWN_GAMES } from '../../src/modules/ads/ads.serve.js';
import { classifyMigration } from '../../scripts/migration-safety.mjs';
import { MARKETS, rateCard } from './ads.fixtures.js';

describe('ads weeks and availability', () => {
  it('lists the eight Mondays after today', () => {
    // Friday 25 Dec 2026: the prototype's calendar.
    expect(upcomingWeeks('2026-12-25')).toEqual(['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01', '2027-02-08', '2027-02-15']);
    expect(upcomingWeeks('2026-12-28')[0]).toBe('2027-01-04');
    expect(upcomingWeeks('2026-12-27')[0]).toBe('2026-12-28');
    expect(weekStartOf('2026-12-27')).toBe('2026-12-21');
    expect(adsToday(new Date('2027-03-01T23:59:59Z'))).toBe('2027-03-01');
    expect([isMonday('2026-12-28'), isMonday('2026-12-29'), isMonday('2026-02-30'), isMonday('28-12-2026')]).toEqual([true, false, false, false]);
  });

  it('opens a week only when it starts at least three days from today and is one of the eight', () => {
    expect(weekOpen('2026-12-28', '2026-12-25')).toBe(true);   // Friday → Monday: exactly three days
    expect(weekOpen('2026-12-28', '2026-12-26')).toBe(false);  // Saturday: too soon
    expect(weekOpen('2026-12-28', '2026-12-28')).toBe(false);  // already started
    expect(weekOpen('2027-02-15', '2026-12-25')).toBe(true);   // the eighth week
    expect(weekOpen('2027-02-22', '2026-12-25')).toBe(false);  // the ninth
    expect(weekOpen('2026-12-21', '2026-12-25')).toBe(false);  // the past
  });

  it('marks a week sold out when any line × market lacks room, and reports free board slots', () => {
    const today = '2026-12-26';
    const [w1, w2, w3] = upcomingWeeks(today);
    const capacity = new Map([['boards', 8], ['queue', 1]]);
    const sold = new Map([[slotKey('boards', 'tr', w2), 7], [slotKey('boards', 'ge', w2), 3], [slotKey('queue', 'ge', w3), 1], [slotKey('boards', 'tr', w3), 6]]);
    const needs = [{ placementId: 'boards', market: 'tr', units: 2 }, { placementId: 'boards', market: 'ge', units: 2 }, { placementId: 'queue', market: 'ge', units: 1 }];
    const weeks = availability({ today, needs, markets: ['tr', 'ge'], sold, capacity });
    expect(weeks).toHaveLength(8);
    expect(weeks[0]).toEqual({ weekStart: w1, bookable: false, reason: 'TOO_SOON', boardSlotsOpen: 8 });
    expect(weeks[1]).toEqual({ weekStart: w2, bookable: false, reason: 'SOLD_OUT', boardSlotsOpen: 1 });
    expect(weeks[2]).toEqual({ weekStart: w3, bookable: false, reason: 'SOLD_OUT', boardSlotsOpen: 2 });
    expect(weeks[3]).toEqual({ weekStart: addDays(w3, 7), bookable: true, boardSlotsOpen: 8 });
    // Exactly enough room is enough.
    const exact = availability({ today, needs: [{ placementId: 'boards', market: 'tr', units: 1 }], markets: ['tr'], sold, capacity });
    expect([exact[1].bookable, exact[1].boardSlotsOpen]).toEqual([true, 1]);
    // Nothing chosen yet: every open week is bookable and no board figure is invented.
    expect(availability({ today, needs: [], markets: [], sold, capacity })[1]).toEqual({ weekStart: w2, bookable: true });
    // An unknown placement has no capacity at all.
    expect(availability({ today, needs: [{ placementId: 'nope', market: 'tr', units: 1 }], markets: ['tr'], sold, capacity })[3].reason).toBe('SOLD_OUT');
  });
});

describe('ads paused time and the shortfall credit', () => {
  const at = (iso: string) => new Date(iso);

  it('counts only the paused time that falls inside the booked weeks', () => {
    const weeks = ['2027-01-04', '2027-01-18']; // two weeks with a gap between them
    expect(secondsInsideWeeks(weeks, at('2027-01-05T00:00:00Z'), at('2027-01-06T00:00:00Z'))).toBe(86400);
    expect(secondsInsideWeeks(weeks, at('2026-12-20T00:00:00Z'), at('2027-01-04T00:00:00Z'))).toBe(0);           // before the flight
    expect(secondsInsideWeeks(weeks, at('2027-01-10T12:00:00Z'), at('2027-01-18T12:00:00Z'))).toBe(86400);      // half a day at each end of the gap
    expect(secondsInsideWeeks(weeks, at('2026-01-01T00:00:00Z'), at('2028-01-01T00:00:00Z'))).toBe(14 * 86400); // never more than was booked
    expect(secondsInsideWeeks(weeks, at('2027-01-06T00:00:00Z'), at('2027-01-05T00:00:00Z'))).toBe(0);
    expect(secondsInsideWeeks(['2027-01-04', '2027-01-04'], at('2027-01-04T00:00:00Z'), at('2027-01-11T00:00:00Z'))).toBe(7 * 86400);
  });

  it('turns paused time into the share of the flight that was live', () => {
    expect(activeShare(['2027-01-04'], 0)).toBe(1);
    expect(activeShare(['2027-01-04'], 5 * 86400)).toBeCloseTo(2 / 7, 12);
    expect(activeShare(['2027-01-04', '2027-01-11'], 7 * 86400)).toBe(0.5);
    expect(activeShare(['2027-01-04'], 99 * 86400)).toBe(0);
    expect(activeShare([], 0)).toBe(0);
  });

  it('cannot be gamed by pausing: the promise and the price at stake shrink together', () => {
    // Never paused: the contract's formula.
    expect(shortfallCreditCents(24000, 1000, 250)).toBe(18000);
    // Paused day 1, resumed on the last day, nothing delivered: the old rule gave the whole price back.
    expect(shortfallCreditCents(24000, 1000, 0, 2 / 7)).toBe(Math.round(24000 * (2 / 7)));
    expect(shortfallCreditCents(24000, 1000, 0, 1 / 7 / 24)).toBe(143);   // live for one hour: $1.43
    expect(shortfallCreditCents(24000, 1000, 0, 0)).toBe(0);              // paused throughout
    // Delivered what the live time promised: nothing owed. Half of it: half of the live share of the price.
    expect(shortfallCreditCents(24000, 1000, 500, 0.5)).toBe(0);
    expect(shortfallCreditCents(24000, 1000, 250, 0.5)).toBe(6000);
    // The credit is never more than the price and never negative, whatever the share claims.
    for (const share of [-1, 0, 0.3, 1, 7]) {
      const credit = shortfallCreditCents(24000, 1000, 0, share);
      expect(credit).toBeGreaterThanOrEqual(0);
      expect(credit).toBeLessThanOrEqual(24000);
    }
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

  it('fills the loop in booking order and leaves unsold slots empty', () => {
    expect(fillBoards([{ units: 2 }, { units: 1 }, { units: 4 }], 8)).toEqual([0, 0, 1, 2, 2, 2, 2, null]);
    expect(fillBoards([{ units: 8 }], 8)).toEqual(Array(8).fill(0));
    expect(fillBoards([], 8)).toEqual(Array(8).fill(null));
    // Never more than the loop holds, whatever the rows say.
    expect(fillBoards([{ units: 8 }, { units: 4 }], 8)).toEqual(Array(8).fill(0));
  });

  it('shows a shared card in proportion to the shares sold', () => {
    const draws = (lines: string[], capacity: number) => Array.from({ length: 1000 }, (_, i) => pickShare(lines, capacity, () => i / 1000));
    const count = (xs: Array<string | null>, x: string | null) => xs.filter((y) => y === x).length;
    const half = draws(['a'], 2);
    expect([count(half, 'a'), count(half, null)]).toEqual([500, 500]);
    const quarters = draws(['a', 'b', 'c'], 4);
    expect([count(quarters, 'a'), count(quarters, 'b'), count(quarters, 'c'), count(quarters, null)]).toEqual([250, 250, 250, 250]);
    expect(count(draws(['a'], 1), 'a')).toBe(1000);
    expect(pickShare([], 4)).toBeNull();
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
    expect(createCampaignBodySchema.parse({ name: ' Spring ' })).toMatchObject({ name: 'Spring', goal: 'seen', lines: [], markets: [], weeks: [], creativeId: null });
    expect(createCampaignBodySchema.safeParse({ name: 'x', weeks: ['2026-12-29'] }).success).toBe(false); // a Tuesday
    expect(createCampaignBodySchema.safeParse({ name: 'x', card: { url: 'javascript:alert(1)' } }).success).toBe(false);
    expect(createCampaignBodySchema.safeParse({ name: 'x', status: 'running', priceCents: 0 }).success).toBe(false);
    expect(putRateCardBodySchema.safeParse({ settings: { inventory: { visitors7: 1 } } }).success).toBe(false);
    expect(putRateCardBodySchema.safeParse({ placements: [{ id: 'boards', rates: [1, 2], enabled: true }] }).success).toBe(false);
    expect(putRateCardBodySchema.safeParse({ settings: { pricing: { minCents: 4000, roundCents: 0, multiMarketMin: 5, multiMarketDiscount: 0.15 } } }).success).toBe(false);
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
    expect(Object.keys(c.placements[0].unitPrices)).not.toContain('de');
    expect(c.placements[0]).toMatchObject({ kind: 'board', mode: 'self', capacity: 8 });
    expect(c.placements[0].weeklyImpressions.tr).toBe(Math.round(66756 * (8030 / 53168)));
    expect(c.traffic.countries.find((x) => x.market === 'tr')).toEqual({ market: 'tr', name: 'Türkiye', visitors30: 21213, visitors7: 8030 });
    expect([c.traffic.perDay, c.traffic.viewsPerDay, c.traffic.daily.length]).toEqual([9634, 115014, 25]);
    expect(c).not.toHaveProperty('blockedIndustries');
  });
});

describe('the ads migration file', () => {
  const body = readFileSync(join(__dirname, '../../supabase/migrations/20261227100000_ads_manager.sql'), 'utf8');

  it('is accepted by the migration runner as one transaction with local timeouts', () => {
    expect(classifyMigration(body).nonTransactional).toBe(false);
    expect(body).toMatch(/^SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '60s';/m);
    expect(body).not.toMatch(/^\s*SET (?!LOCAL)/m);
  });

  it('is later than every other migration, and the runner checks the ads schema', () => {
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    const files = readdirSync(join(__dirname, '../../supabase/migrations')).filter((f) => f.endsWith('.sql')).sort();
    expect(files.at(-1)).toBe('20261227100000_ads_manager.sql');
    expect(readFileSync(join(__dirname, '../../scripts/run-migrations.mjs'), 'utf8')).toContain("'harness','ads')");
  });
});
