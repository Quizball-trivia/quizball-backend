import '../setup.js';
import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const listStarPacks = vi.hoisted(() => vi.fn());
vi.mock('../../src/modules/store/real-money.service.js', () => ({ assertRealMoneyEnabled: vi.fn(), realMoneyService: { listStarPacks } }));
vi.mock('../../src/modules/store/store.service.js', () => ({ storeService: {} }));
vi.mock('../../src/modules/store/crates.service.js', () => ({ cratesService: {}, crateRequestCountry: vi.fn() }));
vi.mock('../../src/modules/store/game-items.js', async (original) => ({ ...(await original<object>()), isSeason3ItemsEnabled: () => true }));
vi.mock('../../src/modules/store/price-tier.js', async (original) => ({ ...(await original<object>()), pricingCountryForRequest: vi.fn(async () => 'GE') }));

import { storeController } from '../../src/modules/store/store.controller.js';

const offer = (slug: string, coinPrice: number | null, claimed = false) =>
  ({ slug, priceCents: 499, quoteHash: 'h', standardPriceCents: 499, coinPrice, claimed, claimRefunded: false });
const COINS = offer('s3_star_one', 25_000);
const MONEY = offer('s3_star_two', null);
const MINE = offer('s3_star_three', null, true);

async function ask(platform?: string) {
  const json = vi.fn();
  const req = { user: { id: 'u1' }, headers: platform ? { 'x-quizball-platform': platform } : {}, validated: { query: {} } };
  await storeController.listStarPacks(req as unknown as Request, { json, vary: vi.fn(), set: vi.fn() } as unknown as Response);
  return json.mock.calls[0]![0] as { club: string | null; offers: { slug: string }[] };
}

describe('star outfits for the phone app', () => {
  beforeEach(() => {
    listStarPacks.mockReset();
    listStarPacks.mockResolvedValue({ tier: 'standard', club: 'fc-barcelona', country: 'GE', offers: [COINS, MONEY, MINE] });
  });

  it.each(['ios', 'android'])('%s gets the ones for coins and its own, never one for money', async (platform) => {
    const list = await ask(platform);
    expect(list.offers.map((o) => o.slug)).toEqual(['s3_star_one', 's3_star_three']);
    expect(list.club).toBe('fc-barcelona');
  });

  it('the website gets them all, at the prices of its country', async () => {
    expect((await ask()).offers).toHaveLength(3);
    expect(listStarPacks).toHaveBeenCalledWith('u1', { country: 'GE', standard: false });
  });
});
