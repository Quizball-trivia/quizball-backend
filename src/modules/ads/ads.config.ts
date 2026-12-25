/** Environment of the QuizBall Ads module. Read here, like EMAIL_FROM in core/email.ts, so nothing else touches process.env. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../../core/config.js';

// Not `ads.`: ad blockers refuse pages on a host that starts with it. Locally the web dev server serves the site under /ads-site.
const SITE_BY_ENV = {
  prod: 'https://adsmanager.quizball.io',
  staging: 'https://staging-adsmanager.quizball.io',
  local: 'http://localhost:3000/ads-site',
} as const;

function clean(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** The public advertiser site, without a trailing slash. ADS_SITE_URL overrides the default for the environment. */
export function adsSiteUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (clean(env.ADS_SITE_URL) ?? SITE_BY_ENV[config.NODE_ENV]).replace(/\/+$/, '');
}

/** Where staff notices (a new order in review, a new lead, a bank transfer to invoice) are sent. */
export function adsNotifyEmail(env: NodeJS.ProcessEnv = process.env): string {
  return clean(env.ADS_NOTIFY_EMAIL) ?? 'partners@quizball.io';
}

/** The hourly settlement job runs unless ADS_SETTLEMENT_ENABLED is 'false'. */
export function adsSettlementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return clean(env.ADS_SETTLEMENT_ENABLED)?.toLowerCase() !== 'false';
}

/** The module's signing key: ADS_VIEWER_SALT when it is long enough, else the JWT secret. Locally, one made up per process. */
let localSecret: string | undefined;
function adsSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = [clean(env.ADS_VIEWER_SALT), config.SUPABASE_JWT_SECRET].find((s) => s != null && s.length >= 16);
  if (secret) return secret;
  if (config.NODE_ENV !== 'local') return null;
  return (localSecret ??= randomBytes(32).toString('hex'));
}

const mac = (secret: string, label: string, value: string): Buffer => createHmac('sha256', secret).update(`${label}:${value}`).digest();

/**
 * Hash of a viewer id: only this is stored, so the people-reached count cannot be traced back to a browser.
 * Null when there is no key (then people reached is not counted, impressions still are).
 */
export function viewerHash(viewer: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = adsSecret(env);
  return secret ? mac(secret, 'ads-viewer', viewer).toString('hex').slice(0, 40) : null;
}

/** Hash of a client address for one day: enough to cap what one address can report, useless for following anyone. */
export function addressHash(address: string, day: string, env: NodeJS.ProcessEnv = process.env): string {
  const secret = adsSecret(env);
  return secret ? mac(secret, 'ads-address', `${day}:${address}`).toString('hex').slice(0, 32) : '';
}

/** How long a serve token is good for: longer than any sitting, short enough that a copied one soon dies. */
export const SERVE_TOKEN_TTL_MS = 6 * 60 * 60_000;
const TOKEN_CLOCK_SKEW_MS = 60_000;

export interface ServeToken { market: string; id: string; issuedAt: number }

/**
 * The token `GET /serve` hands out and `POST /events` must bring back: proof that this report follows a real serve
 * answer for that market, made in the last six hours. Signed, never stored: `v1.<market>.<issued>.<id>.<signature>`.
 */
export function signServeToken(market: string, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): string {
  const secret = adsSecret(env);
  if (!secret) return '';
  const payload = `v1.${market}.${Math.floor(now.getTime() / 1000).toString(36)}.${randomBytes(9).toString('base64url')}`;
  return `${payload}.${mac(secret, 'ads-serve', payload).toString('base64url')}`;
}

export function readServeToken(token: unknown, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): ServeToken | null {
  const secret = adsSecret(env);
  if (!secret || typeof token !== 'string' || token.length > 160) return null;
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1' || !/^[a-z]{2,3}$/.test(parts[1]) || !/^[0-9a-z]{1,9}$/.test(parts[2]) || !/^[\w-]{12}$/.test(parts[3])) return null;
  const expected = mac(secret, 'ads-serve', parts.slice(0, 4).join('.'));
  const given = Buffer.from(parts[4], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const issuedAt = Number.parseInt(parts[2], 36) * 1000;
  const age = now.getTime() - issuedAt;
  if (!Number.isFinite(age) || age > SERVE_TOKEN_TTL_MS || age < -TOKEN_CLOCK_SKEW_MS) return null;
  return { market: parts[1], id: parts[3], issuedAt };
}

export const isProduction = (): boolean => config.NODE_ENV === 'prod';
