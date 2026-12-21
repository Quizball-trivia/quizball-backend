import type { Request, Response } from 'express';
import { statsService } from './stats.service.js';
import type { HeadToHeadQuery, RecentMatchesQuery } from './stats.schemas.js';
import { getPartyRewards } from './party-rewards.service.js';
import { NotFoundError } from '../../core/errors.js';
import { isUserAccountInactive, usersRepo } from '../users/users.repo.js';
import { isPartnerOrStaff, isUnreleasedBot } from '../users/account-kind.js';

/** Partner players, partner staff, guests, unreleased bots and deleted accounts have no public history: another caller gets the same 404 as a missing user.
 * `sharedWithCaller`: a record the caller took part in (head-to-head with a guest in a friend lobby), so a guest may be read. */
async function assertStatsTargetVisible(targetUserId: string, callerId: string | undefined, sharedWithCaller = false): Promise<void> {
  if (targetUserId === callerId) return;
  const user = await usersRepo.getById(targetUserId);
  if (!user || (user.is_guest && !sharedWithCaller) || isUserAccountInactive(user) || isPartnerOrStaff(user) || isUnreleasedBot(user)) throw new NotFoundError('User not found');
}

/**
 * Stats controller.
 * Translates HTTP <-> Service calls. NO business logic.
 * Controllers read ONLY req.validated.* (never req.body directly).
 */
export const statsController = {
  async partyRewards(req: Request, res: Response): Promise<void> {
    const { matchId } = req.validated.params as { matchId: string };
    const rewards = await getPartyRewards(matchId, req.user!.id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(rewards);
  },
  /**
   * GET /api/v1/stats/head-to-head
   * Get head-to-head summary for two users.
   */
  async headToHead(req: Request, res: Response): Promise<void> {
    const { userA, userB } = req.validated.query as HeadToHeadQuery;
    const callerId = req.user?.id;
    const own = callerId !== undefined && (callerId === userA || callerId === userB);
    await Promise.all([assertStatsTargetVisible(userA, callerId, own), assertStatsTargetVisible(userB, callerId, own)]);
    const summary = await statsService.getHeadToHead(userA, userB);
    res.json(summary);
  },

  /**
   * GET /api/v1/stats/recent-matches
   * Get recent completed/abandoned matches for the authenticated user.
   */
  async recentMatches(req: Request, res: Response): Promise<void> {
    const { limit, userId } = req.validated.query as RecentMatchesQuery;
    const targetUserId = userId ?? req.user!.id;
    await assertStatsTargetVisible(targetUserId, req.user?.id);
    const items = await statsService.getRecentMatchesForUser(targetUserId, limit);
    res.json({ items });
  },

  /**
   * GET /api/v1/stats/summary
   * Get aggregated stats for authenticated user (overall + ranked + friendly).
   */
  async summary(req: Request, res: Response): Promise<void> {
    const summary = await statsService.getUserStatsSummary(req.user!.id);
    res.json(summary);
  },
};
