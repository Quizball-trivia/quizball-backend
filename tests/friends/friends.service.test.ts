import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';

const getByIdMock = vi.fn();
const listFriendsMock = vi.fn();
const listIncomingRequestsMock = vi.fn();
const listOutgoingRequestsMock = vi.fn();
const friendshipExistsMock = vi.fn();
const getPendingRequestBetweenMock = vi.fn();
const createFriendRequestMock = vi.fn();
const acceptRequestMock = vi.fn();

vi.mock('../../src/modules/users/users.repo.js', () => ({
  usersRepo: {
    getById: (...args: unknown[]) => getByIdMock(...args),
  },
  isUserAccountInactive: (user: { is_deleted?: boolean; deleted_at?: string | null; pending_deletion_at?: string | null }) =>
    Boolean(user.is_deleted || user.deleted_at || user.pending_deletion_at),
}));

const notifyMock = vi.fn();
vi.mock('../../src/modules/notifications/notifications.service.js', () => ({
  notificationsService: {
    notify: (...args: unknown[]) => notifyMock(...args),
  },
}));

vi.mock('../../src/modules/friends/friends.repo.js', () => ({
  friendsRepo: {
    listFriends: (...args: unknown[]) => listFriendsMock(...args),
    listIncomingRequests: (...args: unknown[]) => listIncomingRequestsMock(...args),
    listOutgoingRequests: (...args: unknown[]) => listOutgoingRequestsMock(...args),
    friendshipExists: (...args: unknown[]) => friendshipExistsMock(...args),
    getPendingRequestBetween: (...args: unknown[]) => getPendingRequestBetweenMock(...args),
    createFriendRequest: (...args: unknown[]) => createFriendRequestMock(...args),
    acceptRequest: (...args: unknown[]) => acceptRequestMock(...args),
  },
}));

describe('friendsService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a pending request for an existing non-friend user and notifies them', async () => {
    getByIdMock.mockResolvedValue({ id: 'target-user-id', is_ai: false });
    friendshipExistsMock.mockResolvedValue(false);
    getPendingRequestBetweenMock.mockResolvedValue(null);
    createFriendRequestMock.mockResolvedValue({ id: 'request-id' });

    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('sender-id', 'target-user-id')).resolves.toEqual({
      requestId: 'request-id',
      status: 'pending',
    });
    expect(getByIdMock).toHaveBeenCalledTimes(2);
    expect(createFriendRequestMock).toHaveBeenCalledWith('sender-id', 'target-user-id');
    expect(notifyMock).toHaveBeenCalledWith('target-user-id', expect.objectContaining({ type: 'friend_request' }));
  });

  it('creates the request for a bot target but SKIPS the notification insert', async () => {
    // The friend request itself must land (the live 30/70 responder worker acts
    // on it); only the feed notification is suppressed (notifications stay AI).
    getByIdMock.mockResolvedValue({ id: 'bot-target-id', is_ai: true, ai_kind: 'persistent' });
    friendshipExistsMock.mockResolvedValue(false);
    getPendingRequestBetweenMock.mockResolvedValue(null);
    createFriendRequestMock.mockResolvedValue({ id: 'bot-request-id' });

    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('sender-id', 'bot-target-id')).resolves.toEqual({
      requestId: 'bot-request-id',
      status: 'pending',
    });
    expect(createFriendRequestMock).toHaveBeenCalledWith('sender-id', 'bot-target-id');
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('reports a bot that was hidden before the request landed as not found, without notifying', async () => {
    getByIdMock.mockResolvedValue({ id: 'bot-target-id', is_ai: true, ai_kind: 'persistent' });
    friendshipExistsMock.mockResolvedValue(false);
    getPendingRequestBetweenMock.mockResolvedValue(null);
    createFriendRequestMock.mockResolvedValue(null);

    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('sender-id', 'bot-target-id')).rejects.toThrow('Target user not found');
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('rejects self-requests', async () => {
    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('same-id', 'same-id')).rejects.toThrow(
      'You cannot send a friend request to yourself'
    );
    expect(createFriendRequestMock).not.toHaveBeenCalled();
  });

  it('rejects requests to users pending deletion', async () => {
    getByIdMock.mockResolvedValue({
      id: 'target-user-id',
      pending_deletion_at: '2026-06-06T12:00:00.000Z',
    });
    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('sender-id', 'target-user-id')).rejects.toThrow(
      'Target user not found'
    );
    expect(friendshipExistsMock).not.toHaveBeenCalled();
    expect(createFriendRequestMock).not.toHaveBeenCalled();
  });

  it('rejects duplicate pending requests from the same sender', async () => {
    getByIdMock.mockResolvedValue({ id: 'target-user-id' });
    friendshipExistsMock.mockResolvedValue(false);
    getPendingRequestBetweenMock.mockResolvedValue({
      id: 'request-id',
      sender_user_id: 'sender-id',
      receiver_user_id: 'target-user-id',
      status: 'pending',
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    });

    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('sender-id', 'target-user-id')).rejects.toThrow(
      'Friend request already sent'
    );
    expect(createFriendRequestMock).not.toHaveBeenCalled();
  });

  it('rejects when a reverse pending request already exists', async () => {
    getByIdMock.mockResolvedValue({ id: 'target-user-id' });
    friendshipExistsMock.mockResolvedValue(false);
    getPendingRequestBetweenMock.mockResolvedValue({
      id: 'request-id',
      sender_user_id: 'target-user-id',
      receiver_user_id: 'sender-id',
      status: 'pending',
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    });

    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.createRequest('sender-id', 'target-user-id')).rejects.toThrow(
      'This user has already sent you a friend request'
    );
    expect(createFriendRequestMock).not.toHaveBeenCalled();
  });

  it('rejects accept when either party is pending deletion (race-safe)', async () => {
    acceptRequestMock.mockResolvedValue('inactive_user');
    const { friendsService } = await import('../../src/modules/friends/friends.service.js');

    await expect(friendsService.acceptRequest('receiver-id', 'request-id')).rejects.toThrow(
      'One of the accounts is no longer available'
    );
    expect(acceptRequestMock).toHaveBeenCalledWith('request-id', 'receiver-id');
  });
});
