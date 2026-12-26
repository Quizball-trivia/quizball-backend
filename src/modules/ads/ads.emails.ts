/**
 * Emails of QuizBall Ads. Sent after the transaction they report has committed, never inside it, and never awaited
 * by the request: a mail that fails is logged and the action stands.
 * Wording for advertisers is plain English: "visitors", "people reached", "viewable impressions".
 */
import { sendEmail } from '../../core/email.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { adsNotifyEmail, adsSiteUrl } from './ads.config.js';

const esc = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export const usd = (cents: number): string =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;

function layout(title: string, paragraphs: string[], button?: { label: string; url: string }): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5;color:#1c2530">${p}</p>`).join('');
  const cta = button
    ? `<p style="margin:22px 0"><a href="${esc(button.url)}" style="background:#0b1f3a;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600;font-size:15px">${esc(button.label)}</a></p>`
    : '';
  return `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px">
<h1 style="margin:0 0 16px;font-size:20px;color:#0b1f3a">${esc(title)}</h1>${body}${cta}
<p style="margin:26px 0 0;font-size:12px;color:#6b7785">QuizBall Ads · ${esc(adsSiteUrl().replace(/^https?:\/\//, ''))}</p></div>`;
}

function send(to: string, subject: string, html: string, idempotencyKey: string): void {
  void sendEmail({ to, subject, html, idempotencyKey })
    .then((accepted) => { if (!accepted) logger.warn({ subject }, 'Ads email was not accepted'); })
    .catch((error: unknown) => logger.warn({ err: error, subject }, 'Ads email failed'));
}

/** Addresses of the people who run an advertiser's account. */
export async function ownerEmails(advertiserId: string): Promise<string[]> {
  const rows = await sql<Array<{ email: string }>>`
    SELECT u.email FROM ads.members m JOIN public.users u ON u.id = m.user_id
     WHERE m.advertiser_id = ${advertiserId} AND m.role IN ('owner', 'manager') AND u.email IS NOT NULL
     ORDER BY m.created_at LIMIT 10`;
  return rows.map((r) => r.email);
}

async function toOwners(advertiserId: string, subject: string, html: string, key: string): Promise<void> {
  try {
    for (const [i, to] of (await ownerEmails(advertiserId)).entries()) send(to, subject, html, `${key}:${i}`);
  } catch (error) {
    logger.warn({ err: error, subject }, 'Ads email recipients could not be read');
  }
}

export const adsEmails = {
  campaignApproved(c: { id: string; advertiserId: string; name: string; startsOn: string | null; endsOn: string | null }): void {
    void toOwners(c.advertiserId, `Approved: ${c.name}`, layout('Your campaign is approved', [
      `<strong>${esc(c.name)}</strong> passed our review${c.startsOn ? ` and runs from ${esc(c.startsOn)} to ${esc(c.endsOn ?? c.startsOn)}` : ''}.`,
      'You can follow people reached and viewable impressions in your report from the first day. You pay only for impressions that were counted; unspent budget goes back to your balance.',
    ], { label: 'Open the campaign', url: `${adsSiteUrl()}/app/campaigns/${c.id}` }), `ads-approved:${c.id}`);
  },

  campaignRejected(c: { id: string; advertiserId: string; name: string; reason: string; reviewedAt: Date }): void {
    void toOwners(c.advertiserId, `Changes needed: ${c.name}`, layout('Your campaign needs a change', [
      `We could not approve <strong>${esc(c.name)}</strong> as it is.`,
      `Our note: ${esc(c.reason)}`,
      'Nothing was charged: the full amount is back in your balance. Edit the campaign and send it again.',
    ], { label: 'Edit the campaign', url: `${adsSiteUrl()}/app/campaigns/${c.id}` }), `ads-rejected:${c.id}:${c.reviewedAt.getTime()}`);
  },

  advertiserVerified(a: { id: string; name: string; creditCents: number; validDays: number }): void {
    void toOwners(a.id, 'Your QuizBall Ads account is ready', layout('Your account is ready', [
      `${esc(a.name)} passed our business check. You can plan a campaign now.`,
      ...(a.creditCents > 0 ? [`We added a welcome credit of ${usd(a.creditCents)}. It is valid for ${a.validDays} days.`] : []),
    ], { label: 'Plan a campaign', url: `${adsSiteUrl()}/app` }), `ads-verified:${a.id}`);
  },

  memberInvite(i: { id: string; email: string; advertiserName: string; role: string; token: string }): void {
    send(i.email, `Join ${i.advertiserName} on QuizBall Ads`, layout(`Join ${i.advertiserName} on QuizBall Ads`, [
      `You were invited to ${esc(i.advertiserName)}'s QuizBall Ads account as <strong>${esc(i.role)}</strong>.`,
      'The link works for 7 days.',
    ], { label: 'Accept the invitation', url: `${adsSiteUrl()}/join?token=${encodeURIComponent(i.token)}` }), `ads-member-invite:${i.id}`);
  },

  staffNewOrder(c: { id: string; name: string; advertiserName: string; budgetCents: number; submittedAt: Date }): void {
    send(adsNotifyEmail(), `Ads order in review: ${c.advertiserName}`, layout('A new order is waiting for review', [
      `<strong>${esc(c.advertiserName)}</strong> sent <strong>${esc(c.name)}</strong> for review.`,
      `Budget: ${usd(c.budgetCents)}. It is held from their balance until you approve or reject the order in the CMS.`,
    ]), `ads-order:${c.id}:${c.submittedAt.getTime()}`);
  },

  /** A bank transfer was asked for: someone has to send the invoice with the bank details. */
  staffBankTopup(t: { id: string; advertiserName: string; amountCents: number; reference: string; requestedBy: string | null }): void {
    send(adsNotifyEmail(), `Ads bank transfer to invoice: ${t.advertiserName} · ${usd(t.amountCents)}`, layout('Send an invoice for a bank transfer', [
      `<strong>${esc(t.advertiserName)}</strong> asked to add <strong>${usd(t.amountCents)}</strong> by bank transfer.`,
      `Reference to put on the invoice: <strong>${esc(t.reference)}</strong>`,
      `Send the invoice with our bank details to ${esc(t.requestedBy ?? 'the account owner')} within one working day.`,
      'When the money arrives, mark the top-up paid in the CMS (Partners, Ads, Top-ups): that adds the balance.',
    ]), `ads-bank-topup:${t.id}`);
  },

  staffNewLead(l: { id: string; company: string; email: string; wants: string[]; budget: string; notes: string }): void {
    send(adsNotifyEmail(), `Ads lead: ${l.company}`, layout('A new lead', [
      `<strong>${esc(l.company)}</strong> (${esc(l.email)})`,
      `Wants: ${esc(l.wants.join(', ') || 'not said')}`,
      `Budget: ${esc(l.budget || 'not said')}`,
      ...(l.notes ? [`Notes: ${esc(l.notes)}`] : []),
    ]), `ads-lead:${l.id}`);
  },

  /** Nobody reviewed an order before its first day: it was cancelled and the money returned. Both sides hear about it. */
  campaignNotReviewed(c: { id: string; advertiserId: string; name: string; advertiserName: string; budgetCents: number }): void {
    void toOwners(c.advertiserId, `Cancelled and refunded: ${c.name}`, layout('We did not review your campaign in time', [
      `We are sorry: <strong>${esc(c.name)}</strong> reached its first day before we had reviewed it, so it could not run as planned.`,
      `Nothing was charged: the full ${usd(c.budgetCents)} is back in your balance. Please set it up again with new dates and we will review it first.`,
    ], { label: 'Open the campaign', url: `${adsSiteUrl()}/app/campaigns/${c.id}` }), `ads-not-reviewed:${c.id}`);
    send(adsNotifyEmail(), `Ads order NOT reviewed in time: ${c.advertiserName}`, layout('An order was cancelled because nobody reviewed it', [
      `<strong>${esc(c.name)}</strong> from <strong>${esc(c.advertiserName)}</strong> (${usd(c.budgetCents)}) reached its first day still in review.`,
      'It was cancelled and the money returned to their balance. They were told. Get in touch with them.',
    ]), `ads-not-reviewed-staff:${c.id}`);
  },

  /** A card payment for a top-up was refunded or disputed: the balance was corrected. */
  staffTopupReversed(t: { topupId: string; advertiserName: string; reference: string; cashCents: number; creditCents: number; totalReversedCents: number; cashBalanceCents: number }): void {
    send(adsNotifyEmail(), `Ads top-up refunded or disputed: ${t.advertiserName}`, layout('A card top-up was refunded or disputed', [
      `Top-up <strong>${esc(t.reference)}</strong> of <strong>${esc(t.advertiserName)}</strong>: the payment provider now reports ${usd(t.totalReversedCents)} returned to the card.`,
      `Balance correction just made: cash ${t.cashCents <= 0 ? '−' : '+'}${usd(Math.abs(t.cashCents))}, credit ${t.creditCents <= 0 ? '−' : '+'}${usd(Math.abs(t.creditCents))}.`,
      t.cashBalanceCents < 0
        ? `<strong>Their cash balance is now ${usd(Math.abs(t.cashBalanceCents))} below zero</strong>: the money was already spent on orders. Decide what happens to those campaigns.`
        : 'Their cash balance is still at or above zero.',
    ]), `ads-topup-reversed:${t.topupId}:${t.totalReversedCents}`);
  },

  /** Stripe says a top-up session was paid, but not the amount or currency we asked for: nothing was credited. */
  staffTopupMismatch(t: { topupId: string; sessionId: string; expectedCents: number; paidAmount: number | null; currency: string | null }): void {
    send(adsNotifyEmail(), 'Ads top-up paid but NOT credited: amount does not match', layout('A paid top-up was not credited', [
      `Checkout session <strong>${esc(t.sessionId)}</strong> for top-up ${esc(t.topupId)} was paid, but with ${esc(String(t.paidAmount))} ${esc(String(t.currency))} instead of ${usd(t.expectedCents)} USD.`,
      'Nothing was added to the balance. Look at the payment in Stripe, then either refund it or credit the advertiser by hand.',
    ]), `ads-topup-mismatch:${t.topupId}`);
  },
};
