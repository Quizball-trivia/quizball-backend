import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import type { Settled } from '../rank/rank.settle.js';
import { friendAcceptedCopy, friendPassedCopy, friendRequestCopy, gameInviteCopy } from './mobile-push.copy.js';
import { PUSH_GAME_NAMES } from './mobile-push.games.js';
import { inviteSourceKey, mobilePushRepo } from './mobile-push.repo.js';
import { nudgeMobilePush, pushTickErrorCode, pushUserAllowed } from './mobile-push.worker.js';

const DAY_MS = 86_400_000;
const FRIENDS_ROUTE = '/(tabs)/social';
/** Fits a title on a small phone. */
const shortName = (name: string | null | undefined) => {
  const chars = [...(name?.replace(/\s+/g, ' ').trim() || 'Player')];
  return chars.length > 24 ? `${chars.slice(0, 23).join('')}…` : chars.join('');
};

/** Never fails its caller: the friend request, the accept and the invite all stand without a phone message. */
async function queue(userId: string, message: () => Promise<Parameters<typeof mobilePushRepo.queueSocial>[0] | null>) {
  if (!config.PUSH_DELIVERY_ENABLED || !pushUserAllowed(userId)) return;
  try {
    const input = await message();
    if (input && await mobilePushRepo.queueSocial(input)) nudgeMobilePush();
  } catch (err) {
    logger.warn({ code: pushTickErrorCode(err) }, 'Phone message to a friend was not queued');
  }
}

export const mobilePushSocial = {
  friendRequest: (input: { toUserId: string; fromUserId: string; fromName: string | null | undefined }) =>
    queue(input.toUserId, async () => ({
      userId: input.toUserId, fromUserId: input.fromUserId, category: 'friend', sourceKey: `request:${input.fromUserId}`,
      copy: friendRequestCopy(shortName(input.fromName)), route: FRIENDS_ROUTE, expiresAt: new Date(Date.now() + DAY_MS),
    })),

  async friendAccepted(requestId: string) {
    if (!config.PUSH_DELIVERY_ENABLED) return;
    const accepted = await mobilePushRepo.acceptedRequest(requestId).catch((err: unknown) => {
      logger.warn({ code: pushTickErrorCode(err) }, 'Phone message to a friend was not queued');
      return null;
    });
    if (!accepted) return;
    await queue(accepted.sender, async () => ({
      userId: accepted.sender, fromUserId: accepted.friend, category: 'friend', sourceKey: `accepted:${accepted.friend}`,
      copy: friendAcceptedCopy(shortName(accepted.name)), route: FRIENDS_ROUTE, expiresAt: new Date(Date.now() + DAY_MS),
    }));
  },

  /** A rated match settled: tells the friends its players have just gone past. */
  async matchSettled(settled: Settled) {
    if (!config.PUSH_DELIVERY_ENABLED || settled.noContest || !PUSH_GAME_NAMES[settled.gameKey]) return;
    const passed = await mobilePushRepo.friendsPassed(settled.source, settled.matchId).catch((err: unknown) => {
      logger.warn({ code: pushTickErrorCode(err) }, 'Phone message to a friend was not queued');
      return [];
    });
    for (const { userId, passerId, name, game } of passed) {
      await queue(userId, async () => ({
        userId, fromUserId: passerId, category: 'passed', sourceKey: `${passerId}:${game}`,
        copy: friendPassedCopy(shortName(name), PUSH_GAME_NAMES[game]!), route: '/(tabs)/leaderboard', expiresAt: new Date(Date.now() + DAY_MS),
      }));
    }
  },

  gameInvite: (input: { invitationId: string; toUserId: string; fromUserId: string; fromName: string | null | undefined; expiresAt: string | Date }) =>
    queue(input.toUserId, async () => ({
      userId: input.toUserId, fromUserId: input.fromUserId, category: 'invite', sourceKey: inviteSourceKey(input.fromUserId, input.invitationId),
      copy: gameInviteCopy(shortName(input.fromName)), route: '/(tabs)', expiresAt: new Date(input.expiresAt),
    })),
};
