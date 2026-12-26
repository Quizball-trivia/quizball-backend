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
 */
export async function writeLedger(tx: Tx, entry: LedgerEntry, onConflictSkip = false): Promise<boolean> {
  const rows = await tx`
    INSERT INTO ads.ledger (advertiser_id, kind, cash_cents, credit_cents, campaign_id, topup_id, ref, note, created_by)
    VALUES (${entry.advertiserId}, ${entry.kind}, ${entry.cashCents ?? 0}, ${entry.creditCents ?? 0},
            ${entry.campaignId ?? null}, ${entry.topupId ?? null}, ${entry.ref ?? null}, ${entry.note.slice(0, 500)}, ${entry.createdBy ?? null})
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
 * Give held money back (all of it, or what a closed campaign did not spend). Returned credit keeps the end date it had: a hold is not a way to
 * outlast it. If that date has passed meanwhile (or the credit was the last and its date was cleared), the returned
 * credit gets a short grace of RETURNED_CREDIT_GRACE_DAYS, never a fresh term.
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
  if (hold.creditCents > 0 && (!advertiser.credit_expires_on || advertiser.credit_expires_on < today)) {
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
