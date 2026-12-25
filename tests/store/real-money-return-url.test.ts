import { describe, expect, it } from 'vitest';
import '../setup.js';
import { realMoneySuccessUrl, returnUrlFor } from '../../src/modules/store/real-money.service.js';

describe('where Stripe sends the buyer back', () => {
  // Staging's STRIPE_SUCCESS_URL is the profile page, which cannot open a bundle.
  const base = 'https://staging.example.com/profile?purchase=success';

  it.each([
    ['chest', '/store'],
    ['coin_pack', '/store'],
    ['freeze_pack', '/store'],
    ['season_pass', '/store/road'],
    ['auction_pack', '/auction-packs/done'],
  ] as const)('%s: the page that opens it, whatever path is configured', (kind, path) => {
    expect(realMoneySuccessUrl(returnUrlFor(kind, base))).toBe(`https://staging.example.com${path}?purchase=success&session={CHECKOUT_SESSION_ID}`);
  });

  it('keeps the cancel marker', () => {
    expect(returnUrlFor('chest', 'https://staging.example.com/profile?purchase=cancelled')).toBe('https://staging.example.com/store?purchase=cancelled');
  });
});
