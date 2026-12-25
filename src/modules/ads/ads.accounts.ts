/** Advertiser accounts: the company, its members and their invitations, its creatives, and the public invite and lead forms. */
import { createHash, randomBytes } from 'node:crypto';
import { AppError, AuthorizationError, ConflictError, ErrorCode, NotFoundError, ValidationError } from '../../core/errors.js';
import type { Json } from '../../db/types.js';
import { sql } from '../../db/index.js';
import { advertiserColumns, requireMember, assertNotBlocked, assertVerified, type AdvertiserRow } from './ads.access.js';
import { creativeView, type CreativeRow } from './ads.campaigns.js';
import { adsEmails } from './ads.emails.js';
import { pilotCreditCents, walletOf } from './ads.money.js';
import { getRateCard, inTx } from './ads.rate-card.js';
import type { CreateAdvertiserBody, CreateCreativeBody, LeadBody, PatchAdvertiserBody } from './ads.schemas.js';
import { uploadCreativeImage } from './ads.storage.js';
import type { MemberRole } from './ads.types.js';

const MAX_ADVERTISERS_PER_USER = 5;
const MAX_CREATIVES = 300;
const MAX_MEMBERS = 50;
const MAX_OPEN_INVITES = 20;
const INVITE_DAYS = 7;
const MAX_OPEN_LEADS = 10;

export function advertiserView(a: AdvertiserRow) {
  return {
    id: a.id,
    name: a.name,
    country: a.country,
    industry: a.industry,
    website: a.website,
    taxId: a.tax_id,
    status: a.status,
    creditExpiresOn: a.credit_expires_on,
    createdAt: a.created_at,
    verifiedAt: a.verified_at,
  };
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export const adsAccounts = {
  async me(user: { id: string; email: string | null }) {
    const rows = await sql<Array<{ id: string; name: string; status: string; role: MemberRole }>>`
      SELECT a.id, a.name, a.status, m.role
        FROM ads.members m JOIN ads.advertisers a ON a.id = m.advertiser_id
       WHERE m.user_id = ${user.id} ORDER BY m.created_at, a.name`;
    return { user: { id: user.id, email: user.email }, advertisers: rows.map((r) => ({ id: r.id, name: r.name, status: r.status, role: r.role })) };
  },

  /** A new advertiser, `pending` until staff verify it. The caller becomes its owner. */
  async create(userId: string, body: CreateAdvertiserBody) {
    const card = await getRateCard();
    if (card.settings.blockedIndustries.includes(body.industry)) {
      throw new AppError('We cannot run advertising for this industry in the self-serve tool. Write to partners@quizball.io and we will tell you what is possible.', 422, ErrorCode.ADS_INDUSTRY_BLOCKED);
    }
    return inTx(async (tx) => {
      const [{ n }] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM ads.advertisers WHERE created_by = ${userId}`;
      if (n >= MAX_ADVERTISERS_PER_USER) throw new ConflictError('You have reached the number of companies one person can create');
      let inviteId: string | null = null;
      if (body.inviteSlug) {
        // The invite row is locked so one link opens exactly one account.
        const [invite] = await tx<Array<{ id: string; advertiser_id: string | null }>>`
          SELECT id, advertiser_id FROM ads.invites WHERE slug = ${body.inviteSlug} FOR UPDATE`;
        if (!invite) throw new ValidationError('This invite link is not valid');
        if (invite.advertiser_id) throw new ConflictError('This invite link was already used');
        inviteId = invite.id;
      }
      const [row] = await tx<AdvertiserRow[]>`
        INSERT INTO ads.advertisers AS a (name, country, industry, website, invite_id, created_by)
        VALUES (${body.name}, ${body.country}, ${body.industry}, ${body.website ?? null}, ${inviteId}, ${userId})
        RETURNING ${advertiserColumns(tx)}`;
      await tx`INSERT INTO ads.members (advertiser_id, user_id, role) VALUES (${row.id}, ${userId}, 'owner')`;
      if (inviteId) await tx`UPDATE ads.invites SET advertiser_id = ${row.id} WHERE id = ${inviteId}`;
      return advertiserView(row);
    });
  },

  async get(userId: string, advertiserId: string) {
    const { advertiser, role } = await requireMember(sql, userId, advertiserId);
    const card = await getRateCard();
    return {
      advertiser: advertiserView(advertiser),
      role,
      wallet: await walletOf(sql, advertiser, card.settings.credits.matchCapCents),
      // What the business check will add. Zero once it has been done: the credit is then in the wallet (or was spent).
      pendingPilotCreditCents: advertiser.status === 'pending'
        ? await pilotCreditCents(sql, advertiser.invite_id, card.settings.credits.pilotDefaultCents)
        : 0,
    };
  },

  async patch(userId: string, advertiserId: string, body: PatchAdvertiserBody) {
    const { advertiser } = await requireMember(sql, userId, advertiserId, 'account');
    assertNotBlocked(advertiser);
    const [row] = await sql<AdvertiserRow[]>`
      UPDATE ads.advertisers AS a SET
        name = ${body.name ?? advertiser.name},
        website = ${body.website !== undefined ? body.website : advertiser.website},
        tax_id = ${body.taxId !== undefined ? (body.taxId || null) : advertiser.tax_id}
      WHERE a.id = ${advertiserId} RETURNING ${advertiserColumns(sql)}`;
    return advertiserView(row);
  },

  // ── creatives ──
  async listCreatives(userId: string, advertiserId: string) {
    await requireMember(sql, userId, advertiserId);
    const rows = await sql<CreativeRow[]>`
      SELECT id, advertiser_id, name, spec, image_path, status, review_note, created_at
        FROM ads.creatives WHERE advertiser_id = ${advertiserId} ORDER BY created_at DESC LIMIT ${MAX_CREATIVES}`;
    return { creatives: rows.map(creativeView) };
  },

  async createCreative(userId: string, advertiserId: string, body: CreateCreativeBody) {
    const { advertiser } = await requireMember(sql, userId, advertiserId, 'creatives');
    assertNotBlocked(advertiser);
    const [{ n }] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM ads.creatives WHERE advertiser_id = ${advertiserId}`;
    if (n >= MAX_CREATIVES) throw new ConflictError('Too many creatives. Write to us if you need more.');
    if (!body.imageDataUrl && !body.spec.text) throw new ValidationError('Type your brand name or upload an image');
    const imagePath = body.imageDataUrl ? await uploadCreativeImage(advertiserId, body.imageDataUrl) : null;
    const [row] = await sql<CreativeRow[]>`
      INSERT INTO ads.creatives (advertiser_id, name, spec, image_path, created_by)
      VALUES (${advertiserId}, ${body.name}, ${sql.json(body.spec as unknown as Json)}, ${imagePath}, ${userId})
      RETURNING id, advertiser_id, name, spec, image_path, status, review_note, created_at`;
    return creativeView(row);
  },

  // ── members ──
  async listMembers(userId: string, advertiserId: string) {
    const { role } = await requireMember(sql, userId, advertiserId);
    const members = await sql<Array<{ user_id: string; email: string | null; nickname: string | null; role: MemberRole; created_at: Date }>>`
      SELECT m.user_id, u.email, u.nickname, m.role, m.created_at
        FROM ads.members m JOIN public.users u ON u.id = m.user_id
       WHERE m.advertiser_id = ${advertiserId} ORDER BY m.created_at`;
    // Pending invitations are the owner's business only.
    const invites = role !== 'owner' ? [] : await sql<Array<{ id: string; email: string; role: MemberRole; expires_at: Date }>>`
      SELECT id, email, role, expires_at FROM ads.member_invites
       WHERE advertiser_id = ${advertiserId} AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at DESC`;
    return {
      members: members.map((m) => ({ userId: m.user_id, email: m.email, name: m.nickname, role: m.role, createdAt: m.created_at })),
      invites: invites.map((i) => ({ id: i.id, email: i.email, role: i.role, expiresAt: i.expires_at })),
    };
  },

  async inviteMember(userId: string, advertiserId: string, body: { email: string; role: MemberRole }) {
    const { advertiser } = await requireMember(sql, userId, advertiserId, 'account');
    // Invitations are emails we send in the company's name: only for a company that passed the business check.
    assertVerified(advertiser);
    const token = randomBytes(32).toString('base64url');
    const invite = await inTx(async (tx) => {
      const [{ open }] = await tx<Array<{ open: number }>>`
        SELECT count(*)::int AS open FROM ads.member_invites
         WHERE advertiser_id = ${advertiserId} AND accepted_at IS NULL AND expires_at > now()`;
      if (open >= MAX_OPEN_INVITES) throw new ConflictError('Too many open invitations. Wait for some to be accepted or to run out.');
      const [already] = await tx`
        SELECT 1 FROM ads.members m JOIN public.users u ON u.id = m.user_id
         WHERE m.advertiser_id = ${advertiserId} AND lower(u.email) = ${body.email}`;
      if (already) throw new ConflictError('This person is already a member');
      // A new invitation to the same address replaces the open one.
      await tx`DELETE FROM ads.member_invites WHERE advertiser_id = ${advertiserId} AND email = ${body.email} AND accepted_at IS NULL`;
      const [row] = await tx<Array<{ id: string; expires_at: Date }>>`
        INSERT INTO ads.member_invites (advertiser_id, email, role, token_hash, expires_at, created_by)
        VALUES (${advertiserId}, ${body.email}, ${body.role}, ${hashToken(token)}, now() + make_interval(days => ${INVITE_DAYS}), ${userId})
        RETURNING id, expires_at`;
      return row;
    });
    adsEmails.memberInvite({ id: invite.id, email: body.email, advertiserName: advertiser.name, role: body.role, token });
    return { id: invite.id, email: body.email, role: body.role, expiresAt: invite.expires_at };
  },

  /** Join the company an invitation was sent for. The signed-in account must own the invited address. */
  async acceptInvite(user: { id: string; email: string | null }, token: string) {
    return inTx(async (tx) => {
      const [invite] = await tx<Array<{ id: string; advertiser_id: string; email: string; role: MemberRole; accepted_at: Date | null; expired: boolean }>>`
        SELECT id, advertiser_id, email, role, accepted_at, expires_at <= now() AS expired
          FROM ads.member_invites WHERE token_hash = ${hashToken(token)} FOR UPDATE`;
      if (!invite || invite.accepted_at || invite.expired) throw new NotFoundError('This invitation is no longer valid. Ask for a new one.');
      if (!user.email || user.email.trim().toLowerCase() !== invite.email) {
        throw new AuthorizationError('This invitation was sent to another email address. Sign in with that address.');
      }
      const [{ n }] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM ads.members WHERE advertiser_id = ${invite.advertiser_id}`;
      if (n >= MAX_MEMBERS) throw new ConflictError('This company has reached its number of members');
      // Someone who is already a member keeps their role: an invitation never changes it.
      await tx`
        INSERT INTO ads.members (advertiser_id, user_id, role) VALUES (${invite.advertiser_id}, ${user.id}, ${invite.role})
        ON CONFLICT (advertiser_id, user_id) DO NOTHING`;
      await tx`UPDATE ads.member_invites SET accepted_at = now() WHERE id = ${invite.id}`;
      const [member] = await tx<Array<{ role: MemberRole; name: string; status: string }>>`
        SELECT m.role, a.name, a.status FROM ads.members m JOIN ads.advertisers a ON a.id = m.advertiser_id
         WHERE m.advertiser_id = ${invite.advertiser_id} AND m.user_id = ${user.id}`;
      return { advertiser: { id: invite.advertiser_id, name: member.name, status: member.status, role: member.role } };
    });
  },

  /** An owner removes a member; anyone may leave. The last owner cannot go. */
  async removeMember(userId: string, advertiserId: string, targetUserId: string) {
    const { role } = await requireMember(sql, userId, advertiserId);
    if (targetUserId !== userId && role !== 'owner') throw new AuthorizationError('Only an owner can remove a member');
    await inTx(async (tx) => {
      // Lock the company's member rows so two owners cannot remove each other at once.
      const members = await tx<Array<{ user_id: string; role: MemberRole }>>`
        SELECT user_id, role FROM ads.members WHERE advertiser_id = ${advertiserId} ORDER BY user_id FOR UPDATE`;
      const target = members.find((m) => m.user_id === targetUserId);
      if (!target) throw new NotFoundError('Member not found');
      if (target.role === 'owner' && members.filter((m) => m.role === 'owner').length <= 1) {
        throw new ConflictError('A company needs at least one owner');
      }
      await tx`DELETE FROM ads.members WHERE advertiser_id = ${advertiserId} AND user_id = ${targetUserId}`;
    });
  },

  // ── public ──
  /** What an invite page shows. Marks the first opening. */
  async openInvite(slug: string) {
    const [row] = await sql<Array<{ company: string; market: string; credit_cents: number; brand: unknown }>>`
      UPDATE ads.invites SET opened_at = coalesce(opened_at, now()) WHERE slug = ${slug}
      RETURNING company, market, credit_cents, brand`;
    if (!row) throw new NotFoundError('Invite not found');
    return { company: row.company, market: row.market, creditCents: row.credit_cents, brand: row.brand ?? {} };
  },

  /** A custom-deal request from a signed-in company: the same lead as the public form, tied to the advertiser. */
  async createOwnLead(userId: string, advertiserId: string, body: LeadBody) {
    const { advertiser } = await requireMember(sql, userId, advertiserId);
    assertNotBlocked(advertiser);
    const [{ open }] = await sql<Array<{ open: number }>>`
      SELECT count(*)::int AS open FROM ads.leads WHERE advertiser_id = ${advertiserId} AND stage = 'new'`;
    if (open >= MAX_OPEN_LEADS) throw new ConflictError('You have several requests waiting for an answer. We will come back to those first.');
    return adsAccounts.createLead(body, advertiserId);
  },

  /** The company's own custom-deal requests, newest first, with where each one stands. */
  async listOwnLeads(userId: string, advertiserId: string) {
    await requireMember(sql, userId, advertiserId);
    const rows = await sql<Array<{ id: string; company: string; email: string; wants: string[]; budget: string; notes: string; stage: string; created_at: Date }>>`
      SELECT id, company, email, wants, budget, notes, stage, created_at
        FROM ads.leads WHERE advertiser_id = ${advertiserId} ORDER BY created_at DESC LIMIT 100`;
    return { leads: rows.map((r) => ({ id: r.id, company: r.company, email: r.email, wants: r.wants, budget: r.budget, notes: r.notes, stage: r.stage, createdAt: r.created_at })) };
  },

  async createLead(body: LeadBody, advertiserId: string | null = null) {
    const [row] = await sql<Array<{ id: string }>>`
      INSERT INTO ads.leads (advertiser_id, company, email, wants, budget, notes)
      VALUES (${advertiserId}, ${body.company}, ${body.email}, ${body.wants}::text[], ${body.budget}, ${body.notes})
      RETURNING id`;
    adsEmails.staffNewLead({ id: row.id, ...body });
    return { id: row.id };
  },
};
