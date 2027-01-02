import { beforeEach, expect, it, vi } from 'vitest';
import '../setup.js';
vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));
const m = vi.hoisted(() => ({
  load: vi.fn(), create: vi.fn(), join: vi.fn(), get: vi.fn(), set: vi.fn(), room: vi.fn(), lock: vi.fn(), release: vi.fn(),
  options: vi.fn(), usable: vi.fn(), emit: vi.fn(),
}));
vi.mock('../../src/modules/auction/v2/auction2-state.store.js', () => ({ auction2StateStore: { load: m.load } }));
vi.mock('../../src/modules/lobbies/lobbies.repo.js', () => ({ lobbiesRepo: { getById: m.room, setFootballGridOptions: m.options } }));
vi.mock('../../src/realtime/services/lobby-commands.service.js', () => ({ createLobby: m.create, joinByCode: m.join }));
vi.mock('../../src/realtime/lobby-utils.js', () => ({ emitLobbyState: m.emit }));
vi.mock('../../src/modules/auction/v2/auction2.pack-access.js', () => ({ usableAuctionPacks: m.usable }));
vi.mock('../../src/realtime/locks.js', () => ({ acquireLock: m.lock, releaseLock: m.release }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => ({ isOpen: true, get: m.get, set: m.set }) }));
const { auctionRematch } = await import('../../src/realtime/services/auction-rematch.service.js');
const play = (id: string) => auctionRematch({} as never, { data: { user: { id } } } as never, 'match1');
beforeEach(() => {
  vi.resetAllMocks();
  m.lock.mockResolvedValue({ acquired: true, token: 'token' });
  m.load.mockResolvedValue({ phase: 'finished', origin: 'lobby', seats: [{ userId: 'a' }, { userId: 'b' }] });
  m.create.mockResolvedValue({ ok: true, lobbyId: 'one', inviteCode: 'FRIEND' });
  m.join.mockResolvedValue({ ok: true, inviteCode: 'FRIEND' });
  m.room.mockResolvedValue({ status: 'waiting', game_mode: 'auction', invite_code: 'FRIEND' });
});
it('reunites the table through a single private room', async () => {
  expect(await play('a')).toBe('FRIEND');
  expect(m.set).toHaveBeenCalledWith(expect.any(String), 'one', expect.any(Object));
  m.get.mockResolvedValue('one');
  expect(await play('b')).toBe('FRIEND');
  expect(m.create).toHaveBeenCalledTimes(1);
  expect(m.join).toHaveBeenCalledOnce();
});
it('never creates or joins for outsiders or live matches', async () => {
  expect(await play('outsider')).toBeNull();
  m.load.mockResolvedValue({ phase: 'bidding', origin: 'lobby', seats: [{ userId: 'a' }] });
  expect(await play('a')).toBeNull();
  expect(m.create).not.toHaveBeenCalled();
});
it('does not split a table when the shared lock is busy', async () => {
  m.lock.mockResolvedValue({ acquired: false });
  expect(await play('a')).toBeNull();
  expect(m.create).not.toHaveBeenCalled();
});
it.each(['closed', 'active'])('replaces a %s rematch only once under lock', async status => {
  m.get.mockResolvedValue('old');
  m.room.mockResolvedValue({ status, game_mode: 'auction', invite_code: 'OLD' });
  expect(await play('b')).toBe('FRIEND');
  expect(m.lock).toHaveBeenCalledOnce();
  expect(m.create).toHaveBeenCalledOnce();
  expect(m.join).not.toHaveBeenCalled();
});
it('uses a replacement published by a competing creator', async () => {
  m.get.mockResolvedValueOnce('old').mockResolvedValue('one');
  m.room.mockResolvedValueOnce(null);
  expect(await play('b')).toBe('FRIEND');
  expect(m.create).not.toHaveBeenCalled();
  expect(m.join).toHaveBeenCalledOnce();
});
it('waits for the original auction room to close before the first player creates the rematch', async () => {
  m.load.mockResolvedValue({ phase: 'finished', origin: 'lobby', sourceLobbyId: 'original', seats: [{ userId: 'a' }] });
  m.room.mockResolvedValueOnce({ status: 'active' }).mockResolvedValueOnce({ status: 'closed' });
  expect(await play('a')).toBe('FRIEND');
  expect(m.room).toHaveBeenNthCalledWith(2, 'original');
  expect(m.create.mock.invocationCallOrder[0]).toBeGreaterThan(m.room.mock.invocationCallOrder[1]!);
});
it('leaves a still-active original room intact if teardown stalls', async () => {
  m.load.mockResolvedValue({ phase: 'finished', origin: 'lobby', sourceLobbyId: 'original', seats: [{ userId: 'a' }] });
  m.room.mockResolvedValue({ status: 'active' });
  expect(await play('a')).toBeNull();
  expect(m.create).not.toHaveBeenCalled();
});
it('retries a contended join against the same rematch room', async () => {
  m.get.mockResolvedValue('one');
  m.join.mockResolvedValueOnce({ ok: false, code: 'TRANSITION_IN_PROGRESS', retryable: true });
  expect(await play('b')).toBe('FRIEND');
  expect(m.join).toHaveBeenCalledTimes(2);
  expect(m.join.mock.calls[0]?.[3]).toEqual(m.join.mock.calls[1]?.[3]);
  expect(m.create).not.toHaveBeenCalled();
});
const finished = { phase: 'finished', origin: 'lobby', sourceLobbyId: 'original', seats: [{ userId: 'a' }, { userId: 'b' }] };
const settings = { pack: 'la-liga', budget: 500, silent: false, rounds: 1 };
it.each([
  ['the room as it was', true, settings],
  ['its rules without a pack the new host may not play', false, { budget: 500, silent: false, rounds: 1 }],
])('the new room keeps %s', async (_what, holdsPack, expected) => {
  m.load.mockResolvedValue(finished);
  m.room.mockResolvedValue({ status: 'closed', game_mode: 'auction', room_options: settings });
  m.usable.mockResolvedValue(() => holdsPack);
  m.options.mockResolvedValue({ id: 'one' });
  expect(await play('a')).toBe('FRIEND');
  expect(m.options).toHaveBeenCalledWith('one', expected, 'auction', { hostId: 'a', previous: null });
  expect(m.emit).toHaveBeenCalledWith(expect.anything(), 'one');
});
it('a room nobody set stays on the default rules, and settings that cannot be read never cost the rematch', async () => {
  m.load.mockResolvedValue(finished);
  m.room.mockResolvedValue({ status: 'closed', game_mode: 'auction', room_options: null });
  expect(await play('a')).toBe('FRIEND');
  m.room.mockResolvedValue({ status: 'closed', game_mode: 'auction', room_options: settings });
  m.usable.mockRejectedValue(new Error('down'));
  expect(await play('a')).toBe('FRIEND');
  expect(m.options).not.toHaveBeenCalled();
});
