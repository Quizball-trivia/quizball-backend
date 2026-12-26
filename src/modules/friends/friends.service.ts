import { portraitBalls } from '../badges/badges.flair.js';
import { assertCapability } from '../users/capabilities.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../core/errors.js';
import { isUserAccountInactive, usersRepo } from '../users/users.repo.js';
import { isPartnerOrStaff, isUnreleasedBot } from '../users/account-kind.js';
import { progressionService } from '../progression/progression.service.js';
import { notificationsService } from '../notifications/notifications.service.js';
import { mobilePushSocial } from '../notifications/mobile-push.social.js';
import { logger } from '../../core/logger.js';
import { friendsRepo } from './friends.repo.js';
import type { RankedProfileResponse } from '../ranked/ranked.schemas.js';
import { parseStoredAvatarCustomization } from '../users/avatar-customization.js';

function toPlayerSummary(row: {
  id: string;
  nickname: string | null;
  avatar_url: string | null;
  avatar_customization?: unknown;
  total_xp: number;
  pending_deletion_at?: string | null;
  ranked_rp: number | null;
  ranked_tier: string | null;
  ranked_placement_status: 'unplaced' | 'in_progress' | 'placed' | null;
  ranked_placement_played: number | null;
  ranked_placement_required: number | null;
  ranked_placement_wins: number | null;
  ranked_current_win_streak: number | null;
  ranked_last_ranked_match_at: string | null;
}, friendStatus: 'friends' | 'pending_sent' | 'pending_received') {
  const ranked: RankedProfileResponse | null = row.ranked_tier && row.ranked_placement_status
    ? {
        rp: row.ranked_rp ?? 0,
        tier: row.ranked_tier as RankedProfileResponse['tier'],
        placementStatus: row.ranked_placement_status,
        placementPlayed: row.ranked_placement_played ?? 0,
        placementRequired: row.ranked_placement_required ?? 0,
        placementWins: row.ranked_placement_wins ?? 0,
        currentWinStreak: row.ranked_current_win_streak ?? 0,
        lastRankedMatchAt: row.ranked_last_ranked_match_at,
      }
    : null;

  return {
    id: row.id,
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    avatarCustomization: parseStoredAvatarCustomization(row.avatar_customization),
    level: progressionService.getProgression(row.total_xp).level,
    pendingDeletion: row.pending_deletion_at != null,
    ranked,
    friendStatus,
  };
}

export const friendsService = {
  async listFriends(userId: string) {
    const rows = await friendsRepo.listFriends(userId);
    const balls = await portraitBalls(rows.map((row) => row.id));
    return {
      friends: rows.map((row) => ({ ...toPlayerSummary(row, 'friends'), ballId: balls.get(row.id) })),
    };
  },

  async listRequests(userId: string) {
    const [incomingRows, outgoingRows] = await Promise.all([
      friendsRepo.listIncomingRequests(userId),
      friendsRepo.listOutgoingRequests(userId),
    ]);

    const balls = await portraitBalls([...incomingRows, ...outgoingRows].map((row) => row.id));
    return {
      incoming: incomingRows.map((row) => ({
        requestId: row.request_id,
        createdAt: row.created_at,
        user: { ...toPlayerSummary(row, 'pending_received'), ballId: balls.get(row.id) },
      })),
      outgoing: outgoingRows.map((row) => ({
        requestId: row.request_id,
        createdAt: row.created_at,
        user: { ...toPlayerSummary(row, 'pending_sent'), ballId: balls.get(row.id) },
      })),
      incomingCount: incomingRows.length,
    };
  },

  async createRequest(senderUserId: string, targetUserId: string) {
    if (senderUserId === targetUserId) {
      throw new BadRequestError('You cannot send a friend request to yourself');
    }

    const [senderUser, targetUser] = await Promise.all([
      usersRepo.getById(senderUserId),
      usersRepo.getById(targetUserId),
    ]);
    if (senderUser) assertCapability(senderUser, 'social');
    if (senderUser && isPartnerOrStaff(senderUser)) throw new NotFoundError('Target user not found');
    // Guests, partner players and partner staff are never friend targets: they are not discoverable accounts.
    if (!targetUser || isUserAccountInactive(targetUser) || targetUser.is_guest || isPartnerOrStaff(targetUser) || isUnreleasedBot(targetUser)) {
      throw new NotFoundError('Target user not found');
    }

    const [alreadyFriends, existingPendingRequest] = await Promise.all([
      friendsRepo.friendshipExists(senderUserId, targetUserId),
      friendsRepo.getPendingRequestBetween(senderUserId, targetUserId),
    ]);
    if (alreadyFriends) {
      throw new ConflictError('Users are already friends');
    }

    if (existingPendingRequest) {
      if (existingPendingRequest.sender_user_id === senderUserId) {
        throw new ConflictError('Friend request already sent');
      }
      throw new ConflictError('This user has already sent you a friend request');
    }

    const request = await friendsRepo.createFriendRequest(senderUserId, targetUserId);
    if (!request) throw new NotFoundError('Target user not found');

    // Persist a feed notification for the recipient (additive to the interactive
    // friend-request row; this gives the bell badge + toast + 3-day retention).
    // Skipped for bot targets (capability matrix: notifications stay AI) — the
    // request row itself still lands so the live 30/70 responder worker can act.
    if (!targetUser.is_ai) {
      try {
        const senderName = senderUser?.nickname?.trim() || 'Someone';
        await notificationsService.notify(targetUserId, {
          type: 'friend_request',
          title: { en: 'New friend request', es: 'Nueva solicitud de amistad', tr: 'Yeni arkadaşlık isteği', ka: 'ახალი მეგობრობის მოთხოვნა', ru: 'Новая заявка в друзья', pt: 'Novo pedido de amizade', de: 'Neue Freundschaftsanfrage', id: "Permintaan pertemanan baru", ar: "طلب صداقة جديد", it: 'Nuova richiesta di amicizia', fr: "Nouvelle demande d’ami", el: 'Νέο αίτημα φιλίας' },
          body: {
            en: `${senderName} sent you a friend request.`,
            es: `${senderName} te envió una solicitud de amistad.`,
            tr: `${senderName} sana arkadaşlık isteği gönderdi.`,
            ka: `${senderName}-მ გამოგიგზავნა მეგობრობის მოთხოვნა.`,
            ru: `${senderName} отправил(а) тебе заявку в друзья.`,
            pt: `${senderName} enviou uma solicitação de amizade para você.`,
            de: `${senderName} hat dir eine Freundschaftsanfrage geschickt.`,
            id: `${senderName} mengirimimu permintaan pertemanan.`,
            ar: `أرسل إليك ${senderName} طلب صداقة.`,
            it: `${senderName} ti ha inviato una richiesta di amicizia.`,
            fr: `${senderName} t’a envoyé une demande d’ami.`,
            el: `${senderName} σου έστειλε αίτημα φιλίας.`,
          },
          data: { requestId: request.id, senderUserId, senderName },
        });
      } catch (err) {
        logger.warn({ err, targetUserId }, 'Failed to send friend-request notification');
      }
      void mobilePushSocial.friendRequest({ toUserId: targetUserId, fromUserId: senderUserId, fromName: senderUser?.nickname });
    }

    return {
      requestId: request.id,
      status: 'pending' as const,
    };
  },

  async acceptRequest(userId: string, requestId: string) {
    const result = await friendsRepo.acceptRequest(requestId, userId);
    switch (result) {
      case 'accepted':
        void mobilePushSocial.friendAccepted(requestId);
        return { success: true as const };
      case 'not_found':
        throw new NotFoundError('Friend request not found');
      case 'inactive_user':
        throw new BadRequestError('One of the accounts is no longer available');
    }
  },

  async declineRequest(userId: string, requestId: string) {
    const success = await friendsRepo.declineRequest(requestId, userId);
    if (!success) {
      throw new NotFoundError('Friend request not found');
    }
    return { success: true as const };
  },

  async cancelRequest(userId: string, requestId: string) {
    const success = await friendsRepo.cancelRequest(requestId, userId);
    if (!success) {
      throw new NotFoundError('Friend request not found');
    }
    return { success: true as const };
  },

  async removeFriend(userId: string, friendUserId: string) {
    if (userId === friendUserId) {
      throw new BadRequestError('You cannot remove yourself');
    }

    const success = await friendsRepo.removeFriend(userId, friendUserId);
    if (!success) {
      throw new NotFoundError('Friendship not found');
    }
    return { success: true as const };
  },
};
