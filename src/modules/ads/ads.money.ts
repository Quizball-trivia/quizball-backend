/**
 * The advertiser wallet. A balance is never stored: it is the sum of `ads.ledger` rows (cash and credit apart).
 *
 * Every function here runs inside the caller's transaction and expects the advertiser row to be locked first
 * (`lockAdvertiser`), so two movements on one wallet are always serialised and a balance can never go below zero.
 * Lock order across the module: campaign / top-up / proposal row → advertiser row → booking advisory locks.
 */
import { NotFoundError } from '../../core/errors.js';
import { addDays } from './ads.weeks.js';
import type { Db } from './ads.rate-card.js';

type Tx = Db;

export type LedgerKind =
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
    SELECT coalesce(sum(cash_cents), 0)::int AS cash, coalesce(sum(credit_cents), 0)::int AS credit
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
  note: string;
  createdBy?: string | null;
}

/**
 * Write one ledger row. With `onConflictSkip` a row refused by one of the "only once" unique indexes (top-up, match,
 * pilot, shortfall) is skipped instead of failing, and false is returned: the money was already moved.
 */
export async function writeLedger(tx: Tx, entry: LedgerEntry, onConflictSkip = false): Promise<boolean> {
  const rows = await tx`
    INSERT INTO ads.ledger (advertiser_id, kind, cash_cents, credit_cents, campaign_id, topup_id, note, created_by)
    VALUES (${entry.advertiserId}, ${entry.kind}, ${entry.cashCents ?? 0}, ${entry.creditCents ?? 0},
            ${entry.campaignId ?? null}, ${entry.topupId ?? null}, ${entry.note.slice(0, 500)}, ${entry.createdBy ?? null})
    ${onConflictSkip ? tx`ON CONFLICT DO NOTHING` : tx``}
    RETURNING id`;
  return rows.length > 0;
}

/** Every credit grant restarts the clock: credit is valid for `validDays` from today. */
export async function extendCredit(tx: Tx, advertiserId: string, today: string, validDays: number): Promise<void> {
  await tx`UPDATE ads.advertisers SET credit_expires_on = ${addDays(today, validDays)}::date WHERE id = ${advertiserId}`;
}

/**
 * Give promotional credit (pilot, match, goodwill, shortfall). Returns false when this exact grant was already made
 * (the "only once" kinds), in which case nothing changes.
 */
export async function grantCredit(
  tx: Tx,
  entry: Omit<LedgerEntry, 'cashCents' | 'creditCents'> & { amountCents: number },
  today: string,
  validDays: number,
): Promise<boolean> {
  if (entry.amountCents <= 0) return false;
  const once = entry.kind === 'pilot_credit' || entry.kind === 'match_credit' || entry.kind === 'shortfall_credit';
  const written = await writeLedger(tx, { ...entry, creditCents: entry.amountCents }, once);
  if (written) await extendCredit(tx, entry.advertiserId, today, validDays);
  return written;
}

/**
 * Give held money back exactly as it was taken. Credit that comes back after its clock ran out (or was cleared by an
 * expiry) gets a fresh `validDays`, so a returned credit can never be left without an end date.
 */
export async function releaseHold(
  tx: Tx,
  advertiser: LockedAdvertiser,
  hold: { campaignId: string; cashCents: number; creditCents: number; note: string; createdBy: string | null },
  today: string,
  validDays: number,
): Promise<void> {
  if (hold.cashCents <= 0 && hold.creditCents <= 0) return;
  await writeLedger(tx, {
    advertiserId: advertiser.id, kind: 'release', cashCents: hold.cashCents, creditCents: hold.creditCents,
    campaignId: hold.campaignId, note: hold.note, createdBy: hold.createdBy,
  });
  if (hold.creditCents > 0 && (!advertiser.credit_expires_on || advertiser.credit_expires_on < today)) {
    await extendCredit(tx, advertiser.id, today, validDays);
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
