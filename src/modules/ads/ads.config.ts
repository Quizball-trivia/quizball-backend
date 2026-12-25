/** Environment of the QuizBall Ads module. Read here, like EMAIL_FROM in core/email.ts, so nothing else touches process.env. */
import { createHmac } from 'node:crypto';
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

/**
 * Hash of a viewer id: only this is stored, so the people-reached count cannot be traced back to a browser.
 * ADS_VIEWER_SALT when it is long enough, else a key derived from the JWT secret; null when neither exists
 * (then people reached is not counted, impressions still are).
 */
export function viewerHash(viewer: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = [clean(env.ADS_VIEWER_SALT), config.SUPABASE_JWT_SECRET].find((s) => s != null && s.length >= 16);
  if (!secret) return null;
  return createHmac('sha256', secret).update(`ads-viewer:${viewer}`).digest('hex').slice(0, 40);
}

export const isProduction = (): boolean => config.NODE_ENV === 'prod';
