/**
 * Settlement: the periodic job that moves campaigns along and closes the money.
 *
 *   review → cancelled     when its first day arrives unreviewed: the held money goes back, both sides are told
 *   scheduled → running    on the first day
 *   running/paused → done  the day after the last day: what was delivered is charged (impressions × the locked CPM,
 *                          never more than a cell's budget) and the unspent budget goes back in one `release` row
 *   running/paused         `spent_cents` is brought up to date on every pass
 *   credit past its end date is taken back with one `credit_expiry` row
 *   top-ups nobody paid are closed: bank after 30 days, card after 2
 *   impression keys older than two months are dropped (they only matter within a game session)
 *
 * Runs on every replica, like the partner janitor, with no leader: each step is its own short transaction that locks
 * the row (campaign, then advertiser), re-reads it and acts only on what it finds, so a second run, or another
 * replica's run at the same moment, finds nothing left to do.
 */
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { adsSettlementEnabled } from './ads.config.js';
import { lockAdvertiser, lockAdvertiserForRelease, sweepExpiredCredit } from './ads.money.js';
import { releaseUnreviewed, settleInTx } from './ads.campaigns.js';
import { inTx, refreshInventorySoon } from './ads.rate-card.js';
import { addDays, adsToday } from './ads.weeks.js';

const INTERVAL_MS = 15 * 60_000;
const FIRST_RUN_MS = 45_000;
const BATCH = 200;
const KEY_RETENTION_DAYS = 62;

/** Unpaid top-ups are closed after this long, so they cannot pile up and block new ones. */
export const STALE_BANK_TOPUP_DAYS = 30;
export const STALE_CARD_TOPUP_DAYS = 2;

export interface SettlementResult {
  unreviewed: number; started: number; finished: number;
  /** Finished campaigns that had unspent budget to give back. */
  budgetReturns: number;
  /** Open campaigns whose `spent_cents` moved. */
  spendRefreshed: number;
  creditExpiries: number; topupsClosed: number; keysDropped: number;
}

async function startDue(today: string): Promise<number> {
  const rows = await sql`
    UPDATE ads.campaigns SET status = 'running', updated_at = now()
     WHERE status = 'scheduled' AND starts_on <= ${today}::date RETURNING id`;
  return rows.length;
}

/** Close one campaign. Returns null when another run already did, else whether unspent budget went back. */
async function finishOne(campaignId: string, today: string, now: Date): Promise<{ returned: boolean } | null> {
  return inTx(async (tx) => {
    const [campaign] = await tx<Array<{ id: string; advertiser_id: string; name: string; credit_cents: number; cash_cents: number }>>`
      SELECT id, advertiser_id, name, credit_cents, cash_cents
        FROM ads.campaigns
       WHERE id = ${campaignId} AND status IN ('running', 'paused') AND ends_on < ${today}::date
         FOR UPDATE`;
    if (!campaign) return null;
    const advertiser = await lockAdvertiserForRelease(tx, campaign.advertiser_id);
    const closed = await settleInTx(tx, campaign, advertiser, 'done', now, null);
    return { returned: closed.returnedCents > 0 };
  });
}

/**
 * Bring `spent_cents` of the campaigns that are open up to date: delivered impressions at each cell's locked CPM,
 * capped by the cell's budget. One statement; a campaign closed meanwhile is left alone (its row no longer matches).
 */
async function refreshSpend(): Promise<number> {
  const rows = await sql`
    UPDATE ads.campaigns c SET spent_cents = s.spent
      FROM (
        SELECT b.campaign_id,
               sum(CASE WHEN b.cpm_cents > 0
                        THEN least(b.price_cents::numeric, floor(coalesce(d.impressions, 0) * b.cpm_cents / 1000))
                        ELSE 0 END)::int AS spent
          FROM ads.bookings b
          JOIN ads.campaigns o ON o.id = b.campaign_id AND o.status IN ('running', 'paused')
          LEFT JOIN LATERAL (
            SELECT sum(x.impressions)::numeric AS impressions FROM ads.delivery x WHERE x.line_id = b.line_id AND x.market = b.market
          ) d ON true
         GROUP BY b.campaign_id
      ) s
     WHERE c.id = s.campaign_id AND c.status IN ('running', 'paused') AND c.settled_at IS NULL AND c.spent_cents <> s.spent
    RETURNING c.id`;
  return rows.length;
}

async function expireOne(advertiserId: string, today: string): Promise<boolean> {
  return inTx(async (tx) => {
    await lockAdvertiser(tx, advertiserId);
    return (await sweepExpiredCredit(tx, advertiserId, today)) > 0;
  });
}

/** One pass. Safe to run at any time, any number of times, from any number of replicas. */
export async function runAdsSettlement(now: Date = new Date()): Promise<SettlementResult> {
  const today = adsToday(now);
  const result: SettlementResult = { unreviewed: 0, started: 0, finished: 0, budgetReturns: 0, spendRefreshed: 0, creditExpiries: 0, topupsClosed: 0, keysDropped: 0 };

  // An order nobody reviewed by its first day is cancelled and its money returned, not left locked.
  const unreviewed = await sql<Array<{ id: string }>>`
    SELECT id FROM ads.campaigns WHERE status = 'review' AND starts_on <= ${today}::date ORDER BY starts_on, id LIMIT ${BATCH}`;
  for (const { id } of unreviewed) {
    try {
      if (await releaseUnreviewed(id, now)) result.unreviewed += 1;
    } catch (error) {
      logger.error({ err: error, campaignId: id }, 'Ads settlement: unreviewed order could not be released');
    }
  }

  // First, so a campaign approved late (already past its last day) is started and closed in the same pass.
  result.started = await startDue(today);
  const campaigns = await sql<Array<{ id: string }>>`
    SELECT id FROM ads.campaigns WHERE status IN ('running', 'paused') AND ends_on < ${today}::date ORDER BY ends_on, id LIMIT ${BATCH}`;
  const advertisers = await sql<Array<{ id: string }>>`
    SELECT id FROM ads.advertisers WHERE credit_expires_on < ${today}::date ORDER BY credit_expires_on, id LIMIT ${BATCH}`;
  const work = { campaigns: campaigns.map((c) => c.id), advertisers: advertisers.map((a) => a.id) };

  for (const id of work.campaigns) {
    try {
      const done = await finishOne(id, today, now);
      if (done) {
        result.finished += 1;
        if (done.returned) result.budgetReturns += 1;
      }
    } catch (error) {
      logger.error({ err: error, campaignId: id }, 'Ads settlement: campaign could not be closed');
    }
  }
  try {
    result.spendRefreshed = await refreshSpend();
  } catch (error) {
    logger.error({ err: error }, 'Ads settlement: spend could not be refreshed');
  }
  for (const id of work.advertisers) {
    try {
      if (await expireOne(id, today)) result.creditExpiries += 1;
    } catch (error) {
      logger.error({ err: error, advertiserId: id }, 'Ads settlement: credit could not be expired');
    }
  }
  // A late payment of a closed card top-up is still credited (Stripe's word outranks our status); a bank one is not.
  const closed = await sql`
    UPDATE ads.topups SET status = 'cancelled'
     WHERE status = 'pending'
       AND ((method = 'bank' AND created_at < ${new Date(now.getTime() - STALE_BANK_TOPUP_DAYS * 86_400_000)})
         OR (method = 'card' AND created_at < ${new Date(now.getTime() - STALE_CARD_TOPUP_DAYS * 86_400_000)}))
    RETURNING id`;
  result.topupsClosed = closed.length;
  const dropped = await sql`
    DELETE FROM ads.impression_keys
     WHERE (line_id, session_key) IN (
       SELECT line_id, session_key FROM ads.impression_keys WHERE day < ${addDays(today, -KEY_RETENTION_DAYS)}::date LIMIT 5000)`;
  result.keysDropped = dropped.count;
  return result;
}

let timer: NodeJS.Timeout | null = null;
let first: NodeJS.Timeout | null = null;
let inFlight: Promise<void> | null = null;

export function startAdsSettlementWorker(): void {
  if (timer || !adsSettlementEnabled()) return;
  const run = () => {
    if (inFlight) return;
    refreshInventorySoon();
    inFlight = runAdsSettlement()
      .then((r) => {
        if (r.unreviewed + r.started + r.finished + r.creditExpiries + r.topupsClosed > 0) logger.info({ ...r }, 'Ads settlement pass');
      })
      .catch((error: unknown) => {
        // Deployed before its migration ran: nothing to settle yet, and nothing to shout about.
        const code = (error as { code?: unknown } | null)?.code;
        if (code === '42P01' || code === '3F000' || code === '42703') logger.warn('Ads settlement skipped: the ads schema is not there yet');
        else logger.error({ err: error }, 'Ads settlement failed');
      })
      .finally(() => { inFlight = null; });
  };
  first = setTimeout(run, FIRST_RUN_MS);
  first.unref();
  timer = setInterval(run, INTERVAL_MS);
  timer.unref();
}

export async function stopAdsSettlementWorker(): Promise<void> {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
  await inFlight;
}
