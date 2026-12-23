import { afterEach, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/modules/online/online-queue.repo.js', () => ({
  lockBucket: vi.fn(),
  onlineQueueRepo: { openSearch: vi.fn(async () => null), liveSeated: vi.fn(async () => null), cancel: vi.fn() },
}));
vi.mock('../../src/modules/rank/rank.db.js', async (importOriginal) => ({ ...(await importOriginal<object>()), rankLayerReady: async () => true }));

const { roomService } = await import('../../src/modules/room/room.service.js');
const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
const { onlineQueueRepo } = await import('../../src/modules/online/online-queue.repo.js');
const { onlineQueueService } = await import('../../src/realtime/services/online-queue.service.js');

afterEach(() => vi.restoreAllMocks());

it("a reloaded page searching again keeps the friend's room; a press leaves it", async () => {
  vi.spyOn(userSessionGuardService, 'withUserSessionLock').mockImplementation(async (_user, work) => work());
  vi.spyOn(roomService, 'liveMatchFor').mockResolvedValue(null as never);
  const prepare = vi.spyOn(userSessionGuardService, 'prepareForQueueJoin').mockResolvedValue({ ok: false, reason: 'ACTIVE_MATCH', snapshot: { waitingLobbyId: 'room-1' } } as never);
  const socket = { data: { user: { id: 'u1' } }, emit: vi.fn() };
  await onlineQueueService.handleStart({} as never, socket as never, { game: 'football_treble', searchId: 's1', resume: true });
  expect(prepare).toHaveBeenLastCalledWith({}, 'u1', 'room', { explicitJoin: false, preserveWaitingLobbies: true });
  expect(socket.emit).toHaveBeenCalledWith('session:blocked', expect.objectContaining({ operation: 'room:search_start', stateSnapshot: { waitingLobbyId: 'room-1' } }));
  await onlineQueueService.handleStart({} as never, socket as never, { game: 'football_treble', searchId: 's2' });
  expect(prepare).toHaveBeenLastCalledWith({}, 'u1', 'room', { explicitJoin: true, preserveWaitingLobbies: false });
});

it('a reloaded page never replaces a search of another game; a press does', async () => {
  vi.spyOn(userSessionGuardService, 'withUserSessionLock').mockImplementation(async (_user, work) => work());
  vi.spyOn(roomService, 'liveMatchFor').mockResolvedValue(null as never);
  vi.spyOn(userSessionGuardService, 'prepareForQueueJoin').mockResolvedValue({ ok: true, snapshot: { queueSearchId: 'darts-1' } } as never);
  vi.mocked(onlineQueueRepo.openSearch).mockResolvedValue({ id: 'darts-1', game: 'darts501', options_key: 'x', engine_version: 1, queue: 'ranked' } as never);
  const socket = { data: { user: { id: 'u1' } }, emit: vi.fn() };
  await onlineQueueService.handleStart({} as never, socket as never, { game: 'football_treble', searchId: 's1', resume: true });
  expect(onlineQueueRepo.cancel).not.toHaveBeenCalled();
  expect(socket.emit).toHaveBeenCalledWith('session:blocked', expect.objectContaining({ operation: 'room:search_start', reason: 'QUEUE_UNAVAILABLE' }));
  await onlineQueueService.handleStart({} as never, socket as never, { game: 'football_treble', searchId: 's2' }).catch(() => undefined);
  expect(onlineQueueRepo.cancel).toHaveBeenCalledWith('u1', 'darts-1', 'cancelled');
});
