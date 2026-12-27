import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ queue: vi.fn(), accepted: vi.fn(), nudge: vi.fn(), allowed: vi.fn(), passed: vi.fn() }));
vi.mock('../../src/modules/notifications/mobile-push.repo.js', () => ({ inviteSourceKey: (from: string, id: string) => `${from}:${id}`, mobilePushRepo: { queueSocial: mocks.queue, acceptedRequest: mocks.accepted, friendsPassed: mocks.passed } }));
vi.mock('../../src/modules/notifications/mobile-push.worker.js', () => ({ nudgeMobilePush: mocks.nudge, pushUserAllowed: mocks.allowed, pushTickErrorCode: () => 'SQLSTATE_00000' }));
import { mobilePushSocial } from '../../src/modules/notifications/mobile-push.social.js';
import { config } from '../../src/core/config.js';
import { logger } from '../../src/core/logger.js';

beforeEach(() => { vi.clearAllMocks(); mocks.queue.mockResolvedValue(true); mocks.allowed.mockReturnValue(true); config.PUSH_DELIVERY_ENABLED = true; });
afterEach(() => { config.PUSH_DELIVERY_ENABLED = true; });
const request = { toUserId: 'alice', fromUserId: 'bob', fromName: 'Bruno' };

it('names the sender, keeps one message per sender and sends it at once', async () => {
  await mobilePushSocial.friendRequest(request);
  expect(mocks.queue).toHaveBeenCalledWith(expect.objectContaining({ userId: 'alice', category: 'friend', sourceKey: 'request:bob', route: '/(tabs)/social' }));
  expect(mocks.queue.mock.calls[0][0].copy.body.en).toBe('Bruno wants to be your friend.');
  expect(mocks.nudge).toHaveBeenCalledTimes(1);
});
it('tells the one who asked when the request is accepted', async () => {
  mocks.accepted.mockResolvedValue({ sender: 'alice', friend: 'bob', name: 'Bruno' });
  await mobilePushSocial.friendAccepted('request-id');
  expect(mocks.queue).toHaveBeenCalledWith(expect.objectContaining({ userId: 'alice', sourceKey: 'accepted:bob' }));
  mocks.accepted.mockResolvedValue(null);
  await mobilePushSocial.friendAccepted('gone');
  expect(mocks.queue).toHaveBeenCalledTimes(1);
});
it('lets a game invite expire with the invitation', async () => {
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  await mobilePushSocial.gameInvite({ ...request, invitationId: 'invite-id', expiresAt });
  expect(mocks.queue).toHaveBeenCalledWith(expect.objectContaining({ category: 'invite', sourceKey: 'bob:invite-id', expiresAt: new Date(expiresAt) }));
});
it('shortens a long name and has a word for a missing one', async () => {
  await mobilePushSocial.friendRequest({ ...request, fromName: 'A name that is far too long for a phone' });
  await mobilePushSocial.friendRequest({ ...request, fromName: null });
  expect(mocks.queue.mock.calls.map(([input]) => input.copy.body.en)).toEqual(['A name that is far too … wants to be your friend.', 'Player wants to be your friend.']);
});
it('does nothing while phone messages are off or for an account outside the test list, and never fails its caller', async () => {
  config.PUSH_DELIVERY_ENABLED = false;
  await mobilePushSocial.friendRequest(request);
  await mobilePushSocial.friendAccepted('request-id');
  expect(mocks.accepted).not.toHaveBeenCalled();
  config.PUSH_DELIVERY_ENABLED = true;
  mocks.allowed.mockReturnValue(false);
  await mobilePushSocial.friendRequest(request);
  expect(mocks.queue).not.toHaveBeenCalled();
  mocks.allowed.mockReturnValue(true);
  const warn = vi.spyOn(logger, 'warn');
  mocks.queue.mockRejectedValue(new Error('database down: Bruno'));
  await expect(mobilePushSocial.friendRequest(request)).resolves.toBeUndefined();
  mocks.accepted.mockRejectedValue(new Error('database down'));
  await expect(mobilePushSocial.friendAccepted('request-id')).resolves.toBeUndefined();
  expect(mocks.nudge).not.toHaveBeenCalled();
  expect(warn.mock.calls.map(([data]) => data)).toEqual([{ code: 'SQLSTATE_00000' }, { code: 'SQLSTATE_00000' }]);
});
it('tells friends a rated match took its player past them, naming the game', async () => {
  const settled = { source: 'grid' as const, matchId: 'match', gameKey: 'football_grid', userIds: ['bob'], noContest: false };
  mocks.passed.mockResolvedValue([{ userId: 'alice', passerId: 'bob', name: 'Bruno', game: 'football_grid' }]);
  await mobilePushSocial.matchSettled(settled);
  expect(mocks.queue).toHaveBeenCalledWith(expect.objectContaining({ userId: 'alice', category: 'passed', sourceKey: 'bob:football_grid', route: '/(tabs)/leaderboard' }));
  expect(mocks.queue.mock.calls[0][0].copy.title.en).toBe('Bruno passed you');
  expect(mocks.queue.mock.calls[0][0].copy.body.en).toBe('Tic Tac Toe: play ranked to get back in front.');
  mocks.passed.mockClear();
  await mobilePushSocial.matchSettled({ ...settled, noContest: true });
  await mobilePushSocial.matchSettled({ ...settled, gameKey: 'unknown' });
  config.PUSH_DELIVERY_ENABLED = false;
  await mobilePushSocial.matchSettled(settled);
  expect(mocks.passed).not.toHaveBeenCalled();
  config.PUSH_DELIVERY_ENABLED = true;
  mocks.passed.mockRejectedValue(new Error('database down'));
  await expect(mobilePushSocial.matchSettled(settled)).resolves.toBeUndefined();
});
