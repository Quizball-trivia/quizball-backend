/**
 * The advertiser wallet. A balance is never stored: it is the sum of `ads.ledger` rows (cash and credit apart).
 *
 * Every function here runs inside the caller's transaction and expects the advertiser row to be locked first
 * (`lockAdvertiser`), so two movements on one wallet are always serialised and a balance can never go below zero.
 * Lock order across the module: campaign / top-up / proposal row → advertiser row → cell advisory locks.
 */
import { NotFoundError } from '../../core/errors.js';
import { addDays } from './ads.weeks.js';
import type { Db } from './ads.rate-card.js';

type Tx = Db;

export type LedgerKind =
  // `shortfall_credit` is history: flat weekly orders wrote it, nothing does now.
  | 'topup' | 'pilot_credit' | 'match_credit' | 'goodwill_credit' | 'shortfall_credit'
  | 'hold' | 'release' | 'refund' | 'credit_expiry';

export interface Balance { cashCents: number; creditCents: number }

export interface LockedAdvertiser {
  id: string;
  name: string;
  status: 'pending' | 'active' | 'blocked';
  invite_id: string | null;
  credit_expires_on: string | null;
  match_used_cents: number;
}

export async function lockAdvertiser(tx: Tx, advertiserId: string): Promise<LockedAdvertiser> {
  const [row] = await tx<LockedAdvertiser[]>`
    SELECT id, name, status, invite_id, credit_expires_on::text AS credit_expires_on, match_used_cents
      FROM ads.advertisers WHERE id = ${advertiserId} FOR UPDATE`;
  if (!row) throw new NotFoundError('Advertiser not found');
  return row;
}

/**
 * The advertiser lock for giving held money back. `releaseHold` may write a row that points at a card top-up, which
 * takes a lock on that top-up, so the top-ups are locked first: a Stripe event locks its top-up and then the advertiser,
 * and the other order could leave the two waiting for each other.
 */
export async function lockAdvertiserForRelease(tx: Tx, advertiserId: string): Promise<LockedAdvertiser> {
  await tx`SELECT id FROM ads.topups WHERE advertiser_id = ${advertiserId} AND method = 'card' ORDER BY id FOR KEY SHARE`;
  return lockAdvertiser(tx, advertiserId);
}

export async function balanceOf(db: Db, advertiserId: string): Promise<Balance> {
  const [row] = await db<Array<{ cash: number; credit: number }>>`
    SELECT coalesce(sum(cash_cents), 0)::float8 AS cash, coalesce(sum(credit_cents), 0)::float8 AS credit
      FROM ads.ledger WHERE advertiser_id = ${advertiserId}`;
  return { cashCents: row?.cash ?? 0, creditCents: row?.credit ?? 0 };
}

export interface LedgerEntry {
  advertiserId: string;
  kind: LedgerKind;
  cashCents?: number;
  creditCents?: number;
  campaignId?: string | null;
  topupId?: string | null;
  /** A caller's idempotency key: a second row with the same advertiser, kind and ref is skipped. */
  ref?: string | null;
  note: string;
  createdBy?: string | null;
}

/**
 * Write one ledger row. With `onConflictSkip` a row refused by one of the "only once" unique indexes (top-up, match,
 * pilot) is skipped instead of failing, and false is returned: the money was already moved.
 *
 * The time is the moment of writing, under the advertiser lock, not the start of the transaction (`now()`): rows of one
 * wallet are then in the order the money moved, which `takeBackOwedMatch` relies on.
 */
export async function writeLedger(tx: Tx, entry: LedgerEntry, onConflictSkip = false): Promise<boolean> {
  const rows = await tx`
    INSERT INTO ads.ledger (advertiser_id, kind, cash_cents, credit_cents, campaign_id, topup_id, ref, note, created_by, created_at)
    VALUES (${entry.advertiserId}, ${entry.kind}, ${entry.cashCents ?? 0}, ${entry.creditCents ?? 0},
            ${entry.campaignId ?? null}, ${entry.topupId ?? null}, ${entry.ref ?? null}, ${entry.note.slice(0, 500)}, ${entry.createdBy ?? null}, clock_timestamp())
    ${onConflictSkip ? tx`ON CONFLICT DO NOTHING` : tx``}
    RETURNING id`;
  return rows.length > 0;
}

/** Credit that comes back from a cancelled or rejected order after its end date gets this long, not a fresh term. */
export const RETURNED_CREDIT_GRACE_DAYS = 7;

/** Every credit grant restarts the clock: credit is valid for `validDays` from today. */
export async function extendCredit(tx: Tx, advertiserId: string, today: string, validDays: number): Promise<void> {
  await tx`UPDATE ads.advertisers SET credit_expires_on = ${addDays(today, validDays)}::date WHERE id = ${advertiserId}`;
}

/**
 * Take back credit whose end date has passed, with one `credit_expiry` row, and clear the date. Runs before anything
 * reads, spends, grants or returns credit, so expired credit can never be spent, and a new grant or a returned hold can
 * never bring it back to life. The advertiser row must be locked. Returns the credit taken back.
 */
export async function sweepExpiredCredit(tx: Tx, advertiserId: string, today: string): Promise<number> {
  const [row] = await tx<Array<{ expires: string | null }>>`
    SELECT credit_expires_on::text AS expires FROM ads.advertisers WHERE id = ${advertiserId}`;
  if (!row?.expires || row.expires >= today) return 0;
  const { creditCents } = await balanceOf(tx, advertiserId);
  if (creditCents > 0) {
    await writeLedger(tx, { advertiserId, kind: 'credit_expiry', creditCents: -creditCents, note: `Credit expired on ${row.expires}` });
  }
  await tx`UPDATE ads.advertisers SET credit_expires_on = NULL WHERE id = ${advertiserId}`;
  return Math.max(0, creditCents);
}

/**
 * Give promotional credit (pilot, match, goodwill). Returns false when this exact grant was already made
 * (the "only once" kinds, or a repeated `ref`), in which case nothing changes.
 */
export async function grantCredit(
  tx: Tx,
  entry: Omit<LedgerEntry, 'cashCents' | 'creditCents'> & { amountCents: number },
  today: string,
  validDays: number,
): Promise<boolean> {
  if (entry.amountCents <= 0) return false;
  await sweepExpiredCredit(tx, entry.advertiserId, today);
  const once = entry.kind === 'pilot_credit' || entry.kind === 'match_credit' || !!entry.ref;
  const written = await writeLedger(tx, { ...entry, creditCents: entry.amountCents }, once);
  if (written) await extendCredit(tx, entry.advertiserId, today, validDays);
  return written;
}

/**
 * Match credit of a refunded or disputed top-up that could not be taken back at the time, because a campaign held it.
 * Taken now, from the credit campaign `campaignId` gives back, up to `limitCents`, and only when its budget (the latest
 * hold: a rejected campaign can be sent again) was held before the card got money back: credit given to the company
 * later is not this debt. It is an ordinary `refund` row of that top-up, so a
 * later refund or a won dispute still works out the right total. Returns what was taken.
 */
async function takeBackOwedMatch(tx: Tx, advertiserId: string, campaignId: string, limitCents: number): Promise<number> {
  const [match] = await tx<Array<{ topup_id: string; reference: string; amount: number; match: number; cash: number; credit: number }>>`
    SELECT t.id AS topup_id, t.reference, t.amount_cents AS amount, m.credit_cents AS match,
           coalesce(-sum(r.cash_cents), 0)::float8 AS cash, coalesce(-sum(r.credit_cents), 0)::float8 AS credit
      FROM ads.ledger m
      JOIN ads.topups t ON t.id = m.topup_id
      LEFT JOIN ads.ledger r ON r.topup_id = t.id AND r.kind = 'refund'
     WHERE m.advertiser_id = ${advertiserId} AND m.kind = 'match_credit'
     GROUP BY t.id, m.id
    HAVING max(r.created_at) FILTER (WHERE r.cash_cents < 0) >= (SELECT max(h.created_at) FROM ads.ledger h WHERE h.campaign_id = ${campaignId} AND h.kind = 'hold')`;
  if (!match) return 0;
  const owed = Math.round((match.match * match.cash) / match.amount) - match.credit;
  const taken = Math.min(owed, limitCents);
  if (taken <= 0) return 0;
  await writeLedger(tx, {
    advertiserId, kind: 'refund', creditCents: -taken, topupId: match.topup_id,
    note: `Matched credit of a returned card payment (${match.reference})`,
  });
  return taken;
}

/**
 * Give held money back (all of it, or what a closed campaign did not spend). Returned credit keeps the end date it had: a hold is not a way to
 * outlast it. If that date has passed meanwhile (or the credit was the last and its date was cleared), the returned
 * credit gets a short grace of RETURNED_CREDIT_GRACE_DAYS, never a fresh term. Match credit still owed from a refunded
 * top-up is taken out of what comes back. The caller locks the advertiser with `lockAdvertiserForRelease`.
 */
export async function releaseHold(
  tx: Tx,
  advertiser: LockedAdvertiser,
  hold: { campaignId: string; cashCents: number; creditCents: number; note: string; createdBy: string | null },
  today: string,
): Promise<void> {
  if (hold.cashCents <= 0 && hold.creditCents <= 0) return;
  await sweepExpiredCredit(tx, advertiser.id, today);
  await writeLedger(tx, {
    advertiserId: advertiser.id, kind: 'release', cashCents: hold.cashCents, creditCents: hold.creditCents,
    campaignId: hold.campaignId, note: hold.note, createdBy: hold.createdBy,
  });
  const kept = hold.creditCents - (hold.creditCents > 0 ? await takeBackOwedMatch(tx, advertiser.id, hold.campaignId, hold.creditCents) : 0);
  if (kept > 0 && (!advertiser.credit_expires_on || advertiser.credit_expires_on < today)) {
    await extendCredit(tx, advertiser.id, today, RETURNED_CREDIT_GRACE_DAYS);
  }
}

/** The pilot credit the business check releases: the invite's amount, or the default for a company that came without one. */
export async function pilotCreditCents(db: Db, inviteId: string | null, defaultCents: number): Promise<number> {
  if (!inviteId) return defaultCents;
  const [invite] = await db<Array<{ credit_cents: number }>>`SELECT credit_cents FROM ads.invites WHERE id = ${inviteId}`;
  return invite ? invite.credit_cents : defaultCents;
}

export interface Wallet extends Balance {
  creditExpiresOn: string | null;
  matchCapCents: number;
  matchUsedCents: number;
}

export async function walletOf(
  db: Db,
  advertiser: { id: string; credit_expires_on: string | null; match_used_cents: number },
  matchCapCents: number,
): Promise<Wallet> {
  const balance = await balanceOf(db, advertiser.id);
  return { ...balance, creditExpiresOn: advertiser.credit_expires_on, matchCapCents, matchUsedCents: advertiser.match_used_cents };
}
