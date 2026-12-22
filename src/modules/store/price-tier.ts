import type { Request } from 'express';
import { config } from '../../core/config.js';
import { detectCountryFromRequest } from '../../core/geo.js';
import { normalizeCountryCode } from '../../core/country.js';
import { getCurrentCountryForUser } from '../../realtime/session-country.js';

/**
 * Two real-money price tiers in USD (owner 2026-12-01, REAL-MONEY-OFFERS-RESEARCH §4): the same price for everyone in
 * a country, never per person. The page shows the tier of the request's country, and any card may pay it. With
 * STORE_CARD_COUNTRY_CHECK_ENABLED a reduced price also needs a card issued in a reduced-tier country (a reduced-tier
 * Checkout only authorizes; the webhook captures it or voids the hold).
 */
export type PriceTier = 'standard' | 'reduced';

/**
 * Reduced tier: the World Bank's low, lower-middle and upper-middle income economies, i.e. every economy that is not
 * high income. Source: World Bank country and lending groups, FY2027 classification (GNI per capita 2025, published
 * July 2026; https://datahelpdesk.worldbank.org/knowledgebase/articles/906519), checked 2026-12-01: 25 low + 47
 * lower-middle + 59 upper-middle = 131 economies, all listed here. High income (standard price) includes e.g. the EU,
 * Chile, Costa Rica, Guyana, Panama, Uruguay and Russia (Stripe takes no Russian cards). Re-check every July when the
 * World Bank reclassifies. Anything not listed (an unknown code, a proxy code like T1) is standard.
 */
export const REDUCED_TIER_COUNTRIES: ReadonlySet<string> = new Set([
  // Europe and Central Asia
  'AL', 'AM', 'AZ', 'BA', 'BY', 'GE', 'KG', 'KZ', 'MD', 'ME', 'MK', 'RS', 'TJ', 'TM', 'TR', 'UA', 'UZ', 'XK',
  // Latin America and the Caribbean
  'AR', 'BO', 'BR', 'BZ', 'CO', 'CU', 'DM', 'DO', 'EC', 'GD', 'GT', 'HN', 'HT', 'JM', 'LC', 'MX', 'NI',
  'PE', 'PY', 'SR', 'SV', 'VC', 'VE',
  // Middle East and North Africa
  'DJ', 'DZ', 'EG', 'IQ', 'IR', 'JO', 'LB', 'LY', 'MA', 'PS', 'SY', 'TN', 'YE',
  // Sub-Saharan Africa
  'AO', 'BF', 'BI', 'BJ', 'BW', 'CD', 'CF', 'CG', 'CI', 'CM', 'CV', 'ER', 'ET', 'GA', 'GH', 'GM', 'GN', 'GQ', 'GW',
  'KE', 'KM', 'LR', 'LS', 'MG', 'ML', 'MR', 'MU', 'MW', 'MZ', 'NA', 'NE', 'NG', 'RW', 'SD', 'SL', 'SN', 'SO', 'SS',
  'ST', 'SZ', 'TD', 'TG', 'TZ', 'UG', 'ZA', 'ZM', 'ZW',
  // South Asia
  'AF', 'BD', 'BT', 'IN', 'LK', 'MV', 'NP', 'PK',
  // East Asia and Pacific
  'CN', 'FJ', 'FM', 'ID', 'KH', 'KI', 'KP', 'LA', 'MH', 'MM', 'MN', 'MY', 'PG', 'PH', 'SB', 'TH', 'TL', 'TO', 'TV',
  'VN', 'VU', 'WS',
]);

export function priceTierForCountry(country: string | null | undefined): PriceTier {
  const code = typeof country === 'string' ? country.trim().toUpperCase() : '';
  return REDUCED_TIER_COUNTRIES.has(code) ? 'reduced' : 'standard';
}

/** Whether a card issued in `country` (null = Stripe did not say) may pay a reduced price. */
export function cardMayPayReduced(country: string | null): boolean {
  return !config.STORE_CARD_COUNTRY_CHECK_ENABLED || priceTierForCountry(country) === 'reduced';
}

/**
 * The country whose prices the page shows: Cloudflare's header, else the country the user's live session was seen in,
 * else an IP lookup. With the card check on, the card decides the price paid, so a wrong or spoofed answer only changes
 * which price is offered.
 */
export async function pricingCountryForRequest(req: Request, userId: string): Promise<string | null> {
  const header = req.headers['cf-ipcountry'];
  const fromHeader = normalizeCountryCode(Array.isArray(header) ? header[0] : header);
  if (fromHeader) return fromHeader;
  const session = await getCurrentCountryForUser(userId).catch(() => null);
  if (session) return session;
  return normalizeCountryCode(await detectCountryFromRequest(req).catch(() => null));
}
