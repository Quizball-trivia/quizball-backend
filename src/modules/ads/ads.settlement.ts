/**
 * Settlement: the periodic job that moves campaigns along and closes the money.
 *
 *   scheduled → running   on the first day
 *   running/paused → done the day after the last day; a campaign that ran to the end under its promise gets a
 *                         shortfall credit of round(price × (1 − delivered / promised))
 *   credit past its end date is taken back with one `credit_expiry` row
 *   impression keys older than two months are dropped (they only matter within a game session)
 *
 * Runs on every replica, like the partner janitor, with no leader: each step is its own short transaction that locks
 * the row (campaign, then advertiser), re-reads it and acts only on what it finds, so a second run, or another
 * replica's run at the same moment, finds nothing left to do. The ledger's "one shortfall per campaign" index is the
 * last line of defence.
 */
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { adsSettlementEnabled } from './ads.config.js';
import { balanceOf, grantCredit, lockAdvertiser, writeLedger } from './ads.money.js';
import { shortfallCreditCents } from './ads.pricing.js';
import { inTx, loadRateCard, refreshInventorySoon } from './ads.rate-card.js';
import { addDays, adsToday } from './ads.weeks.js';

const INTERVAL_MS = 15 * 60_000;
const FIRST_RUN_MS = 45_000;
const BATCH = 200;
const KEY_RETENTION_DAYS = 62;

export interface SettlementResult { started: number; finished: number; shortfallCredits: number; creditExpiries: number; keysDropped: number }

async function startDue(today: string): Promise<number> {
  const rows = await sql`
    UPDATE ads.campaigns SET status = 'running', updated_at = now()
     WHERE status = 'scheduled' AND starts_on <= ${today}::date RETURNING id`;
  return rows.length;
}

/** Close one campaign. Returns null when another run already did, else whether a shortfall credit was written. */
async function finishOne(campaignId: string, today: string, now: Date): Promise<{ credited: boolean } | null> {
  return inTx(async (tx) => {
    const [campaign] = await tx<Array<{ id: string; advertiser_id: string; name: string; status: string; price_cents: number; promise_impressions: number }>>`
      SELECT id, advertiser_id, name, status, price_cents, promise_impressions
        FROM ads.campaigns
       WHERE id = ${campaignId} AND status IN ('running', 'paused') AND ends_on < ${today}::date
         FOR UPDATE`;
    if (!campaign) return null;
    await lockAdvertiser(tx, campaign.advertiser_id);
    const [{ delivered }] = await tx<Array<{ delivered: number }>>`
      SELECT coalesce(sum(impressions), 0)::int AS delivered FROM ads.delivery WHERE campaign_id = ${campaignId}`;
    // A campaign its advertiser left paused was held back by them, not by us: no shortfall credit.
    const owed = campaign.status === 'running' ? shortfallCreditCents(campaign.price_cents, campaign.promise_impressions, delivered) : 0;
    let credited = false;
    if (owed > 0) {
      const card = await loadRateCard(tx);
      credited = await grantCredit(tx, {
        advertiserId: campaign.advertiser_id, kind: 'shortfall_credit', amountCents: owed, campaignId,
        note: `Shortfall: ${campaign.name} (${delivered.toLocaleString('en-US')} of ${campaign.promise_impressions.toLocaleString('en-US')} viewable impressions)`,
      }, today, card.settings.credits.validDays);
    }
    await tx`UPDATE ads.campaigns SET status = 'done', settled_at = ${now}, updated_at = now() WHERE id = ${campaignId}`;
    return { credited };
  });
}

async function expireOne(advertiserId: string, today: string): Promise<boolean> {
  return inTx(async (tx) => {
    const advertiser = await lockAdvertiser(tx, advertiserId);
    if (!advertiser.credit_expires_on || advertiser.credit_expires_on >= today) return false;
    const { creditCents } = await balanceOf(tx, advertiserId);
    if (creditCents > 0) {
      await writeLedger(tx, { advertiserId, kind: 'credit_expiry', creditCents: -creditCents, note: `Credit expired on ${advertiser.credit_expires_on}` });
    }
    await tx`UPDATE ads.advertisers SET credit_expires_on = NULL WHERE id = ${advertiserId}`;
    return creditCents > 0;
  });
}

/** One pass. Safe to run at any time, any number of times, from any number of replicas. */
export async function runAdsSettlement(now: Date = new Date()): Promise<SettlementResult> {
  const today = adsToday(now);
  const result: SettlementResult = { started: 0, finished: 0, shortfallCredits: 0, creditExpiries: 0, keysDropped: 0 };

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
        if (done.credited) result.shortfallCredits += 1;
      }
    } catch (error) {
      logger.error({ err: error, campaignId: id }, 'Ads settlement: campaign could not be closed');
    }
  }
  for (const id of work.advertisers) {
    try {
      if (await expireOne(id, today)) result.creditExpiries += 1;
    } catch (error) {
      logger.error({ err: error, advertiserId: id }, 'Ads settlement: credit could not be expired');
    }
  }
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
        if (r.started + r.finished + r.creditExpiries > 0) logger.info({ ...r }, 'Ads settlement pass');
      })
      .catch((error: unknown) => {
        // Deployed before its migration ran: nothing to settle yet, and nothing to shout about.
        const code = (error as { code?: unknown } | null)?.code;
        if (code === '42P01' || code === '3F000') logger.warn('Ads settlement skipped: the ads schema is not there yet');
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
