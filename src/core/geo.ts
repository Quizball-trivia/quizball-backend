import { localCountry } from './local-country.js';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { logger } from './logger.js';

interface IpApiResponse {
  status: string;
  country: string;
  countryCode: string;
}

type HeaderBag = Record<string, string | string[] | undefined>;

function getHeader(headers: HeaderBag, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

function firstForwardedIp(value: string | undefined): string | undefined {
  return value?.split(',')[0]?.trim() || undefined;
}

function normalizeIp(ip: string | undefined): string | null {
  const trimmed = ip?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
}

function resolveClientIp(headers: HeaderBag, fallbackIp: string | null | undefined): string | null {
  return normalizeIp(
    getHeader(headers, 'cf-connecting-ip') ??
    getHeader(headers, 'x-real-ip') ??
    firstForwardedIp(getHeader(headers, 'x-forwarded-for')) ??
    fallbackIp ??
    undefined
  );
}

function isLocalIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

// Country backfill is optional on ordinary authenticated traffic. The separate
// phone-availability check retains its longer timeout and its own lookup.
const pendingBackfills = new Map<string, Promise<string | null>>();

export async function detectCountryFromHeaders(
  headers: HeaderBag,
  ip: string | null | undefined,
  purpose: 'availability' | 'backfill' = 'availability',
): Promise<string | null> {
  // 1. Cloudflare header (instant, no network call)
  const cfCountry = getHeader(headers, 'cf-ipcountry');
  const normalizedCfCountry = typeof cfCountry === 'string' ? cfCountry.toUpperCase() : null;
  if (normalizedCfCountry && normalizedCfCountry.length === 2 && normalizedCfCountry !== 'XX') {
    return normalizedCfCountry;
  }

  // Railway supplies the same edge address used for guest play. Avoid a
  // third-party round trip for both sign-in visibility and profile backfill.
  const edgeIp = normalizeIp(getHeader(headers, 'x-real-ip'));
  const country = edgeIp && isIP(edgeIp) ? localCountry(edgeIp) : null;
  if (country) return country;

  // Unknown or uncovered addresses retain the existing fallback.
  const clientIp = resolveClientIp(headers, ip);
  if (!clientIp || isLocalIp(clientIp)) {
    // On localhost, try Accept-Language header as last resort (e.g. "en-US,en" → "US")
    const acceptLang = getHeader(headers, 'accept-language');
    if (typeof acceptLang === 'string') {
      const match = acceptLang.match(/[a-z]{2}-([a-z]{2})/i);
      if (match) return match[1]?.toUpperCase() ?? null;
    }
    return null;
  }

  if (!isIP(clientIp)) return null;
  if (purpose === 'availability') return lookupCountry(clientIp, 3000);
  const pending = pendingBackfills.get(clientIp);
  if (pending) return pending;
  if (pendingBackfills.size >= 128) return null;
  const lookup = lookupCountry(clientIp, 250).finally(() => pendingBackfills.delete(clientIp));
  pendingBackfills.set(clientIp, lookup);
  return lookup;
}

async function lookupCountry(clientIp: string, budgetMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), budgetMs);
  try {
    // ip-api.com free tier only supports HTTP; HTTPS requires a paid plan
    const res = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,country,countryCode`, {
      signal: controller.signal,
    });

    if (!res.ok) return null;

    const data = (await res.json()) as IpApiResponse;
    if (data.status === 'success' && data.countryCode) {
      return data.countryCode.toUpperCase();
    }
  } catch (err) {
    logger.debug({ err }, 'Geo detection failed — skipping');
  } finally {
    clearTimeout(timeout);
  }

  return null;
}

/**
 * Detect country code from request IP.
 *
 * Priority:
 * 1. CF-IPCountry header (Cloudflare)
 * 2. Bundled country database for the edge address
 * 3. External lookup on a miss
 *
 * Returns ISO 3166-1 alpha-2 code (e.g. "GE", "US") or null on failure.
 */
export async function detectCountryFromRequest(req: Request, purpose?: 'availability' | 'backfill'): Promise<string | null> {
  return detectCountryFromHeaders(req.headers, req.ip, purpose);
}
