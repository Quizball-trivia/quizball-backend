import { AuthenticationError, AuthorizationError, NotFoundError } from '../../core/errors.js';
import { hqRepo, type MemberRow } from './hq.repo.js';

export function requireFounder(me: MemberRow, what: string): void {
  if (!me.is_founder) throw new AuthorizationError(`Only the founder can ${what}.`);
}

export const hqService = {
  /** The hq.members row for the signed-in CMS user (created on first use). */
  async actingMember(userId: string | null | undefined): Promise<MemberRow> {
    if (!userId) throw new AuthenticationError('Authentication required');
    const existing = await hqRepo.getMemberByUserId(userId);
    if (existing) return existing;
    const created = await hqRepo.ensureHumanForUser(userId);
    if (!created) throw new NotFoundError('User not found');
    return created;
  },
};
