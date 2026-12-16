import { PROD_REF } from './staging-target.js';

/** Italian release jobs must opt in to production and supply a pinned pooler connection. */
export function italianProductionUrl(raw: string, flags: {
  write: boolean; dryRun: boolean; readOnly: boolean; overwrite: boolean;
}): URL {
  if (flags.write && (flags.dryRun || flags.readOnly || flags.overwrite)) {
    throw new Error('Production Italian writes cannot combine with read-only, dry-run or overwrite');
  }
  const url = new URL(raw);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.pathname !== '/postgres'
    || decodeURIComponent(url.username) !== `postgres.${PROD_REF}`
    || !url.hostname.endsWith('.pooler.supabase.com')
    || [...url.searchParams.keys()].some((key) => key !== 'sslmode')) {
    throw new Error('Expected the production pooler with no connection overrides');
  }
  url.port = '6543';
  return url;
}
