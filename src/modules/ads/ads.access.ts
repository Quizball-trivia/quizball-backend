/**
 * Who may do what inside an advertiser. Access is an `ads.members` row, never a `users.role`:
 * owner: everything; manager: campaigns and creatives; creative: creatives; billing: billing; viewer: read only.
 * A caller who is not a member gets "not found", so one advertiser can never learn that another exists.
 */
import { AppError, AuthorizationError, ErrorCode, NotFoundError } from '../../core/errors.js';
import type { Db } from './ads.rate-card.js';
import type { MemberRole } from './ads.types.js';

export type Area = 'read' | 'campaigns' | 'creatives' | 'billing' | 'account';

const ALLOWED: Record<Area, ReadonlySet<MemberRole>> = {
  read: new Set(['owner', 'manager', 'creative', 'billing', 'viewer']),
  campaigns: new Set(['owner', 'manager']),
  creatives: new Set(['owner', 'manager', 'creative']),
  billing: new Set(['owner', 'billing']),
  account: new Set(['owner']),
};

export function roleAllows(role: MemberRole, area: Area): boolean {
  return ALLOWED[area].has(role);
}

export function assertRole(role: MemberRole, area: Area): void {
  if (!roleAllows(role, area)) throw new AuthorizationError('Your role in this company does not allow this');
}

export interface AdvertiserRow {
  id: string;
  name: string;
  country: string | null;
  industry: string;
  website: string | null;
  tax_id: string | null;
  status: 'pending' | 'active' | 'blocked';
  invite_id: string | null;
  credit_expires_on: string | null;
  match_used_cents: number;
  created_by: string | null;
  created_at: Date;
  verified_at: Date | null;
}

/** The advertiser columns every reader selects (alias `a`), dates as text. */
export const advertiserColumns = (db: Db) => db`
  a.id, a.name, a.country::text AS country, a.industry, a.website, a.tax_id, a.status, a.invite_id,
  a.credit_expires_on::text AS credit_expires_on, a.match_used_cents, a.created_by, a.created_at, a.verified_at`;

export interface Membership { advertiser: AdvertiserRow; role: MemberRole }

/** The caller's membership of an advertiser, or 404. `area` adds the role check. */
export async function requireMember(db: Db, userId: string, advertiserId: string, area: Area = 'read'): Promise<Membership> {
  const [row] = await db<Array<AdvertiserRow & { role: MemberRole }>>`
    SELECT ${advertiserColumns(db)}, m.role
      FROM ads.members m JOIN ads.advertisers a ON a.id = m.advertiser_id
     WHERE m.advertiser_id = ${advertiserId} AND m.user_id = ${userId}`;
  if (!row) throw new NotFoundError('Advertiser not found');
  const { role, ...advertiser } = row;
  assertRole(role, area);
  return { advertiser, role };
}

/** Membership through a campaign: the campaign must belong to an advertiser the caller is a member of. */
export async function requireCampaignMember(db: Db, userId: string, campaignId: string, area: Area = 'read'): Promise<Membership> {
  const [row] = await db<Array<{ advertiser_id: string }>>`
    SELECT c.advertiser_id FROM ads.campaigns c JOIN ads.members m ON m.advertiser_id = c.advertiser_id
     WHERE c.id = ${campaignId} AND m.user_id = ${userId}`;
  if (!row) throw new NotFoundError('Campaign not found');
  return requireMember(db, userId, row.advertiser_id, area);
}

/** Writes need an advertiser that is not blocked. */
export function assertNotBlocked(advertiser: Pick<AdvertiserRow, 'status'>): void {
  if (advertiser.status === 'blocked') {
    throw new AppError('This account is blocked. Write to partners@quizball.io.', 403, ErrorCode.ADS_ADVERTISER_BLOCKED);
  }
}

/** Spending needs an advertiser that passed the business check. */
export function assertVerified(advertiser: Pick<AdvertiserRow, 'status'>): void {
  assertNotBlocked(advertiser);
  if (advertiser.status !== 'active') {
    throw new AppError('We are still checking your company. You can order as soon as the check is done.', 409, ErrorCode.ADS_ADVERTISER_NOT_VERIFIED);
  }
}
