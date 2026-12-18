import { createRequire } from 'node:module';
import { normalizeSupportedCountryCode } from './country.js';
import { logger } from './logger.js';

// Load the packaged GeoLite2 country data once, outside any handshake. Only
// pass an edge-verified address. Missing data must never prevent guest play.
type CountryDb = { lookup(ip: string): { country?: string } | null };
let db: CountryDb | undefined;
try {
  db = createRequire(import.meta.url)('geoip-country') as CountryDb;
} catch {
  logger.warn('IP country database unavailable');
}

export function localCountry(ip: string | undefined): string | null {
  if (!db || !ip) return null;
  try {
    return normalizeSupportedCountryCode(db.lookup(ip)?.country);
  } catch {
    return null;
  }
}
