/**
 * The Monday show's reminder email (ორშაბათობა, "today at 22:00, register now"): HQ previews it and sends it to
 * Georgian players with one button.
 *
 * At most once per inbox, never twice: every recipient is CLAIMED in wl_email_log (sent_at null) before the provider
 * is called. A claimed recipient is never picked again, unless the provider clearly refused that batch (then the
 * claims are released for a later retry); a timeout or unclear answer keeps them claimed, so a retry cannot double up.
 * One sender at a time: a Redis lease with an owner token, renewed every batch; a sender that loses it stops. The send
 * is bound to tonight's open show: it refuses (and stops mid-way) once the show has started, been cancelled, or the
 * Monday is over. Recipients are read once with one light query (a heavy per-batch lookup slowed prod sign-in on
 * 2026-11-30); each batch only rechecks its own players' opt-outs.
 */

import { createHash, randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../core/errors.js';
import { emailEnabled, marketingEmailHeaders, sendEmailBatch, sendEmailDetailed, unsubscribeUrl } from '../../core/email.js';
import { getRedisClient } from '../../realtime/redis.js';
import { wlHostRunWeek } from '../weekend-league/wl-week.js';

const GE_OFFSET_MS = 4 * 60 * 60 * 1000;
const BATCH = 100;
const BATCH_GAP_MS = 600;
const LEASE_MS = 60_000;
const SHOW_SLUG = 'orshabatoba';
const IMAGE = 'https://quizball.io/assets/orshabatoba/events/studio-wide-tripo.webp';

export const SHOW_EMAIL_SUBJECT = '🔴 დღეს 22:00-ზე ორშაბათობა — დარეგისტრირდი';

export function showEmailHtml(unsubUrl: string): string {
  return `<div style="font-family: -apple-system, 'Segoe UI', sans-serif; max-width: 560px; margin: 0 auto; padding: 28px 20px; background:#ffffff;">
  <img src="${IMAGE}" alt="ორშაბათობის სტუდია" width="520" style="display:block; width:100%; max-width:520px; border-radius:14px; margin:0 0 18px;">
  <div style="display:inline-block; background:#e02424; color:#fff; font-weight:800; font-size:12px; letter-spacing:.04em; padding:4px 10px; border-radius:999px; margin:0 0 10px;">● დღეს 22:00</div>
  <h2 style="margin: 0 0 10px; color: #111; font-size: 22px; line-height:1.3;">დღეს 22:00-ზე ორშაბათობა იუთუბზე ლაივშია!</h2>
  <p style="margin: 0 0 6px; color: #333; line-height: 1.6; font-size:16px;">ითამაშე Quizball-ზე ლაივ რეჟიმში ტატოსთან, კალასთან და ორშაბათობის მაყურებელთან ერთად.</p>
  <p style="margin: 0 0 22px; color: #333; line-height: 1.6; font-size:16px;">დარეგისტრირდი ახლავე ივენთების ტაბიდან — თამაში იწყება, როცა წამყვანები Start-ს დააჭერენ.</p>
  <a href="https://quizball.io/events" style="display: inline-block; background: #38B60E; color: #fff; padding: 14px 28px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size:16px;">დარეგისტრირდი ახლავე</a>
  <p style="margin: 28px 0 0; color: #bbb; font-size: 12px; line-height: 1.5;">
    ამ მეილს იღებ, რადგან Quizball-ზე ანგარიში გაქვს.<br>
    <a href="${unsubUrl}" style="color: #bbb;">გამოწერის გაუქმება · Unsubscribe</a>
  </p>
</div>`;
}

/** Reachable address only: fake/test domains make the provider refuse a whole batch. */
export function sendableEmail(email: string): boolean {
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) return false;
  return !/(^|\.)(example\.(com|org|net)|test|invalid|localhost)$/i.test(email.split('@')[1] ?? '');
}

const norm = (email: string) => email.trim().toLowerCase();

/**
 * Who still gets it: one per inbox (first account wins), reachable addresses only, never an account or an inbox that
 * this send already claimed or reached.
 */
export function pickRecipients<T extends { user_id: string; email: string }>(
  rows: readonly T[],
  taken: { ids: ReadonlySet<string>; addresses: ReadonlySet<string> }
): T[] {
  const seen = new Set<string>();
  const todo: T[] = [];
  for (const r of rows) {
    const address = norm(r.email);
    if (seen.has(address)) continue;
    seen.add(address);
    if (!sendableEmail(r.email) || taken.ids.has(r.user_id) || taken.addresses.has(address)) continue;
    todo.push(r);
  }
  return todo;
}

export function isShowDay(now: number = Date.now()): boolean {
  return new Date(now + GE_OFFSET_MS).getUTCDay() === 1;
}

const blastKey = (eventDate: string) => `blast:orshabatoba-reminder-${eventDate}`;
const leaseKey = (eventDate: string) => `hq:show-email:lease:${eventDate}`;
const progressKey = (eventDate: string) => `hq:show-email:progress:${eventDate}`;
/** Every inbox this send claimed, as it was at claim time: a later address change can't reopen it for another account. */
const addressesKey = (eventDate: string) => `hq:show-email:addresses:${eventDate}`;

type Recipient = { user_id: string; email: string };
export type ShowEmailProgress = {
  by: string; startedAt: string; finishedAt: string | null;
  total: number; sent: number; failed: number; unclear: number; error: string | null;
};

let audienceCache: { at: number; rows: Recipient[] } | null = null;

const ELIGIBLE = sql`
  u.is_ai = false AND u.is_seed = false AND u.is_deleted = false AND u.deleted_at IS NULL
  AND u.pending_deletion_at IS NULL AND u.is_banned = false AND u.email IS NOT NULL
  AND u.partner_slug IS NULL AND COALESCE(u.role, '') <> 'partner_staff'
  AND (u.country = 'GE' OR u.preferred_language = 'ka')
  AND NOT EXISTS (SELECT 1 FROM email_unsubscribes x WHERE x.user_id = u.id)`;

/** The preview's count only; a send re-reads every batch's players fresh (see run). */
async function eligible(now: number): Promise<Recipient[]> {
  if (audienceCache && now - audienceCache.at < 10 * 60_000) return audienceCache.rows;
  const rows = await sql<Recipient[]>`SELECT u.id AS user_id, u.email FROM users u WHERE ${ELIGIBLE} ORDER BY u.created_at`;
  audienceCache = { at: now, rows };
  return rows;
}

/** Inboxes an opted-out account uses: another account on the same inbox must not get it either (a small table). */
async function optedOutAddresses(): Promise<Set<string>> {
  const rows = await sql<Array<{ email: string }>>`
    SELECT u.email FROM email_unsubscribes x JOIN users u ON u.id = x.user_id WHERE u.email IS NOT NULL`;
  return new Set(rows.map((r) => norm(r.email)));
}

/** Accounts and inboxes this send already claimed or reached. */
async function taken(eventDate: string): Promise<{ ids: Set<string>; addresses: Set<string>; sent: number }> {
  const rows = await sql<Array<{ user_id: string; email: string | null; sent: boolean }>>`
    SELECT l.user_id, u.email, l.sent_at IS NOT NULL AS sent
    FROM wl_email_log l LEFT JOIN users u ON u.id = l.user_id
    WHERE l.source_event_key = ${blastKey(eventDate)}`;
  const claimedAddresses = await getRedisClient()?.sMembers(addressesKey(eventDate)).catch(() => [] as string[]) ?? [];
  return {
    ids: new Set(rows.map((r) => r.user_id)),
    addresses: new Set([...rows.filter((r) => r.email).map((r) => norm(r.email!)), ...claimedAddresses]),
    sent: rows.filter((r) => r.sent).length,
  };
}

/** Tonight's show, still taking registrations (not started, not cancelled). */
async function showOpen(eventDate: string): Promise<boolean> {
  const [t] = await sql<Array<{ ok: boolean }>>`
    SELECT (status = 'entry_open' AND qualifier_starts_at IS NULL) AS ok
    FROM wl_tournaments
    WHERE is_test = true AND config->>'event_slug' = ${SHOW_SLUG} AND config->>'event_date' = ${eventDate}
    LIMIT 1`;
  return t?.ok === true;
}

const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

async function saveProgress(eventDate: string, p: ShowEmailProgress): Promise<void> {
  await getRedisClient()?.set(progressKey(eventDate), JSON.stringify(p), { EX: 7 * 86_400 }).catch(() => {});
}

async function run(eventDate: string, by: string, token: string): Promise<void> {
  const redis = getRedisClient()!;
  const p: ShowEmailProgress = { by, startedAt: new Date().toISOString(), finishedAt: null, total: 0, sent: 0, failed: 0, unclear: 0, error: null };
  try {
    const already = await taken(eventDate);
    audienceCache = null; // a send starts from a fresh read, never the preview's cached list
    const optedOutAtStart = await optedOutAddresses();
    const todo = pickRecipients(await eligible(Date.now()), { ids: already.ids, addresses: new Set([...already.addresses, ...optedOutAtStart]) });
    const claimedAddresses = new Set(already.addresses);
    p.total = todo.length;
    await saveProgress(eventDate, p);
    for (let i = 0; i < todo.length; i += BATCH) {
      const renewed = await redis.eval(RENEW, { keys: [leaseKey(eventDate)], arguments: [token, String(LEASE_MS)] }).catch(() => 0);
      if (Number(renewed) !== 1) { p.error = 'Another sender took over; this one stopped.'; break; }
      if (!isShowDay() || !(await showOpen(eventDate))) { p.error = 'Stopped: the show has started, was cancelled, or Monday is over.'; break; }

      // Fresh per batch: each player's current address and eligibility, and every opted-out inbox.
      const fresh = await sql<Recipient[]>`
        SELECT u.id AS user_id, u.email FROM users u WHERE u.id = ANY(${todo.slice(i, i + BATCH).map((b) => b.user_id)}::uuid[]) AND ${ELIGIBLE}`;
      const optedOut = await optedOutAddresses();
      let batch: Recipient[] = [];
      for (const r of fresh) {
        const address = norm(r.email);
        if (!sendableEmail(r.email) || optedOut.has(address) || claimedAddresses.has(address)) continue;
        claimedAddresses.add(address);
        batch.push(r);
      }
      if (batch.length === 0) continue;
      // The inboxes are claimed before the accounts and before sending: from here on nobody else can get them.
      await redis.sAdd(addressesKey(eventDate), batch.map((b) => norm(b.email)));
      await redis.expire(addressesKey(eventDate), 14 * 86_400);
      // Claim before sending: whoever is claimed here is never picked again by another attempt.
      const claimed = new Set((await sql<Array<{ user_id: string }>>`
        INSERT INTO wl_email_log (user_id, source_event_key, sent_at, attempts)
        SELECT x, ${blastKey(eventDate)}, NULL, 1 FROM unnest(${batch.map((b) => b.user_id)}::uuid[]) AS x
        ON CONFLICT (user_id, source_event_key) DO NOTHING
        RETURNING user_id`).map((r) => r.user_id));
      batch = batch.filter((b) => claimed.has(b.user_id));
      if (batch.length === 0) continue;

      const ids = batch.map((b) => b.user_id);
      const idem = `${blastKey(eventDate)}:${createHash('sha256').update([...ids].sort().join(',')).digest('hex').slice(0, 32)}`;
      const result = await sendEmailBatch(batch.map((r) => ({
        to: r.email, subject: SHOW_EMAIL_SUBJECT, html: showEmailHtml(unsubscribeUrl(r.user_id)!), headers: marketingEmailHeaders(r.user_id),
      })), idem);
      if (result === 'sent') {
        await sql`UPDATE wl_email_log SET sent_at = now() WHERE source_event_key = ${blastKey(eventDate)} AND user_id = ANY(${ids}::uuid[])`;
        p.sent += batch.length;
      } else if (result === 'refused') {
        // Clearly not delivered: release the claims so a later send can reach them.
        await sql`DELETE FROM wl_email_log WHERE source_event_key = ${blastKey(eventDate)} AND sent_at IS NULL AND user_id = ANY(${ids}::uuid[])`;
        await redis.sRem(addressesKey(eventDate), batch.map((b) => norm(b.email))).catch(() => {});
        for (const b of batch) claimedAddresses.delete(norm(b.email));
        p.failed += batch.length;
      } else {
        p.unclear += batch.length; // kept claimed: maybe delivered, so never sent again
      }
      await saveProgress(eventDate, p);
      await new Promise((r) => setTimeout(r, BATCH_GAP_MS));
    }
  } catch (err) {
    p.error = 'The send stopped on an error; sending again continues with whoever has not been reached.';
    logger.error({ err, eventDate }, 'HQ show email send failed');
  } finally {
    p.finishedAt = new Date().toISOString();
    if (!p.error && (p.failed > 0 || p.unclear > 0)) {
      p.error = `${p.failed} could not be sent${p.unclear ? ` and ${p.unclear} are unclear (not retried, to avoid doubles)` : ''}. Sending again retries the ones that could not be sent.`;
    }
    await saveProgress(eventDate, p);
    await redis.eval(RELEASE, { keys: [leaseKey(eventDate)], arguments: [token] }).catch(() => {});
    logger.warn({ eventDate, ...p }, 'HQ show email send finished');
  }
}

/** Why the reminder can't go out right now, or null when it can. */
async function blocker(eventDate: string, now: number): Promise<string | null> {
  if (config.EMAIL_PROVIDER !== 'resend') return 'This reminder only sends through Resend.';
  if (!emailEnabled()) return 'Email is off on this server: only production sends email.';
  if (!unsubscribeUrl('00000000-0000-0000-0000-000000000000')) return 'Unsubscribe links are not configured, so marketing email cannot go out.';
  if (!getRedisClient()) return 'Redis is unavailable, so a send cannot be guarded against doubles.';
  if (!isShowDay(now)) return 'The email says "today at 22:00", so it can only be sent on a show Monday.';
  if (!(await showOpen(eventDate))) return "Tonight's show is not open for registration (started, cancelled or missing).";
  return null;
}

export const showEmail = {
  async state(now: number = Date.now()) {
    const eventDate = wlHostRunWeek(now).eventDate;
    const redis = getRedisClient();
    const running = redis ? (await redis.exists(leaseKey(eventDate)).catch(() => 0)) === 1 : false;
    const raw = redis ? await redis.get(progressKey(eventDate)).catch(() => null) : null;
    const progress = raw ? (JSON.parse(raw) as ShowEmailProgress) : null;
    // While a send runs, its own counters answer; the full read happens only when idle (the CMS polls once a minute).
    let sent = progress?.sent ?? 0;
    let remaining = progress ? Math.max(0, progress.total - progress.sent - progress.failed - progress.unclear) : 0;
    if (!running) {
      const t = await taken(eventDate);
      sent = t.sent;
      remaining = pickRecipients(await eligible(now), { ids: t.ids, addresses: new Set([...t.addresses, ...(await optedOutAddresses())]) }).length;
    }
    return {
      eventDate,
      blocked: await blocker(eventDate, now),
      subject: SHOW_EMAIL_SUBJECT,
      html: showEmailHtml('#'),
      sent,
      remaining,
      running: running ? progress : null,
      last: !running && progress?.finishedAt ? progress : null,
    };
  },

  /** One copy to the person clicking, to see it in a real inbox. */
  async test(userId: string) {
    const [u] = await sql<Array<{ email: string | null }>>`SELECT email FROM users WHERE id = ${userId}`;
    if (!u?.email) throw new NotFoundError('Your account has no email address.');
    if (!emailEnabled()) throw new BadRequestError('Email is off on this server: only production sends email.');
    const unsub = unsubscribeUrl(userId);
    if (!unsub) throw new BadRequestError('Unsubscribe links are not configured.');
    const r = await sendEmailDetailed({ to: u.email, subject: SHOW_EMAIL_SUBJECT, html: showEmailHtml(unsub), headers: marketingEmailHeaders(userId) });
    if (!r.accepted) throw new BadRequestError('The email provider refused the test email.');
    return { sent: true };
  },

  /** Starts the send in the background; the CMS follows it through state(). */
  async send(eventDate: string, by: string, now: number = Date.now()) {
    const current = wlHostRunWeek(now).eventDate;
    if (eventDate !== current) throw new BadRequestError('This page is out of date: reload it before sending.');
    const why = await blocker(current, now);
    if (why) throw new BadRequestError(why);
    const token = randomUUID();
    const claimed = await getRedisClient()!.set(leaseKey(current), token, { NX: true, PX: LEASE_MS });
    if (claimed !== 'OK') throw new ConflictError('The reminder is already being sent.');
    void run(current, by, token);
    return { started: true };
  },
};
