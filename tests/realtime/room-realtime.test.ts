import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const roomService = vi.hoisted(() => {
  const service = {
    liveMatchFor: vi.fn(), sittingOutFor: vi.fn(), present: vi.fn(), snapshot: vi.fn().mockResolvedValue(null), snapshots: vi.fn().mockResolvedValue(new Map()), setLocale: vi.fn(), anyLive: vi.fn(), expire: vi.fn(),
    // The pointer read: the live seat these tests script through liveMatchFor, stamped with a database time.
    livePointerFor: async (userId: string) => ({ asOf: 1_000, live: await service.liveMatchFor(userId) }),
  };
  return service;
});
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/modules/room/room.service.js', () => ({ roomService }));
vi.mock('../../src/modules/room/room.config.js', () => ({ anyRoomGameEnabled: () => true }));
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => null }));
vi.mock('../../src/realtime/realtime-timer-scheduler.js', () => ({ scheduleRealtimeTimer: vi.fn() }));
vi.mock('../../src/realtime/lobby-utils.js', () => ({ emitLobbyState: vi.fn() }));

const { roomRealtimeService, sweepsPresence } = await import('../../src/realtime/services/room-realtime.service.js');

const socketFor = () => {
  const emitted: Array<[string, unknown]> = [];
  return { emitted, connected: true, data: { user: { id: 'u1' } } as Record<string, unknown> & { roomMatchId?: string }, emit: (e: string, p: unknown) => { emitted.push([e, p]); } };
};
const io = { to: () => ({ emit: vi.fn() }), in: () => ({ fetchSockets: async () => [] }) };
const live = (id: string) => ({ id, game: 'aproximado', lobby_id: 'L' });
/** A change about u1's match delivered while the lookup runs (a leave, a start, the end). */
const deliveredMeanwhile = (matchId: string) => roomRealtimeService.deliver(io as never, { matchId, lobbyId: 'L', userIds: ['u1'], status: 'active', timer: null, finished: false });

describe('room connect pointer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roomService.present.mockResolvedValue(null);
    roomService.sittingOutFor.mockResolvedValue(null);
  });

  it('points the player at their live seat and marks them present', async () => {
    roomService.liveMatchFor.mockResolvedValue(live('B'));
    const socket = socketFor();
    expect(await roomRealtimeService.onConnect(io as never, socket as never)).toBe(true);
    expect(socket.emitted).toEqual(expect.arrayContaining([['room:active', { matchId: 'B', game: 'aproximado', lobbyId: 'L' }], ['room:sitting_out', null]]));
    // PR review (B3/W1): no unfenced room:found on reconnect; the timestamped room:active carries the pointer.
    expect(socket.emitted.some(([event]) => event === 'room:found')).toBe(false);
    expect(roomService.present).toHaveBeenCalledWith('u1', undefined);
    expect(socket.data.roomMatchId).toBe('B');
  });

  it('a room event that commits during the lookup makes it read again: a leave just done is never pointed back to', async () => {
    const socket = socketFor();
    roomService.liveMatchFor
      .mockImplementationOnce(async () => { await deliveredMeanwhile('A'); return live('A'); }) // the leave of A committed meanwhile
      .mockResolvedValueOnce(null);
    roomService.sittingOutFor.mockResolvedValue({ id: 'A', lobby_id: 'L', left: true });
    expect(await roomRealtimeService.onConnect(io as never, socket as never)).toBe(false);
    expect(roomService.liveMatchFor).toHaveBeenCalledTimes(2);
    expect(socket.emitted).toEqual([['room:active', null], ['room:sitting_out', { matchId: 'A', lobbyId: 'L', reason: 'left' }]]);
  });

  it('...and a match announced during the lookup (a real start) is pointed to, not a stale "none"', async () => {
    const socket = socketFor();
    roomService.liveMatchFor
      .mockImplementationOnce(async () => { await roomRealtimeService.announce(io as never, { matchId: 'B', lobbyId: 'L', userIds: ['u1'], status: 'ready', timer: null, finished: false }, 'aproximado'); return null; })
      .mockResolvedValueOnce(live('B'));
    expect(await roomRealtimeService.onConnect(io as never, socket as never)).toBe(true);
    expect(socket.emitted[0]).toEqual(['room:active', { matchId: 'B', game: 'aproximado', lobbyId: 'L' }]);
  });

  it('a resync for an old match never binds the socket to it', async () => {
    const socket = socketFor();
    roomService.snapshot.mockResolvedValue({ matchId: 'A', status: 'completed', me: { active: false } });
    await roomRealtimeService.handleResync(io as never, socket as never, { matchId: 'A' });
    expect(socket.data.roomMatchId).toBeUndefined();
    roomService.snapshot.mockResolvedValue({ matchId: 'B', status: 'active', me: { active: true } });
    await roomRealtimeService.handleResync(io as never, socket as never, { matchId: 'B' });
    expect(socket.data.roomMatchId).toBe('B');
  });

  it.each(['liveMatchFor'] as const)('presence still runs when the %s lookup fails', async (query) => {
    const socket = socketFor();
    roomService.liveMatchFor.mockResolvedValue(null);
    roomService[query].mockRejectedValueOnce(new Error('db down'));
    await roomRealtimeService.onConnect(io as never, socket as never);
    expect(roomService.present).toHaveBeenCalledWith('u1', undefined);
    roomService.liveMatchFor.mockReset();
  });


});

describe('room phase timer (review 2026-10-06 B2)', () => {
  it('a hold only sets the timer again: it never takes the place of a state still on its way to the players', async () => {
    vi.clearAllMocks();
    const { scheduleRealtimeTimer } = await import('../../src/realtime/realtime-timer-scheduler.js');
    const change = (matchId: string, userIds = ['u1', 'u2']) => ({ matchId, lobbyId: null, userIds, status: 'active' as const, timer: { token: 1, dueAt: new Date() }, finished: false });
    let free!: () => void;
    const busy = new Promise<void>((resolve) => { free = resolve; });
    roomService.snapshots.mockImplementation(async () => { await busy; return new Map(); });
    const all = [change('busy-1'), change('busy-2'), change('H'), change('H', [])].map((c) => roomRealtimeService.deliver(io as never, c));
    await vi.waitFor(() => expect(scheduleRealtimeTimer).toHaveBeenCalledTimes(4));
    free();
    await Promise.all(all);
    expect(roomService.snapshots).toHaveBeenCalledWith('H', ['u1', 'u2']);
    roomService.snapshots.mockResolvedValue(new Map());
  });

  it('finishes once the deadline is written and the next timer armed, without waiting for the state broadcast', async () => {
    const { scheduleRealtimeTimer } = await import('../../src/realtime/realtime-timer-scheduler.js');
    roomService.expire.mockResolvedValue({ matchId: 'M', lobbyId: 'L', userIds: ['u1', 'u2'], status: 'active', timer: { token: 3, dueAt: new Date() }, finished: false });
    roomService.snapshots.mockReturnValue(new Promise(() => {})); // a stuck snapshot read
    const outcome = await Promise.race([
      roomRealtimeService.handlePhaseTimer({} as never, { kind: 'room_phase', matchId: 'M', phaseToken: 2 } as never).then(() => 'done'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 500)),
    ]);
    expect(outcome).toBe('done');
    expect(scheduleRealtimeTimer).toHaveBeenCalledWith('room_phase', 'M', expect.any(Date), expect.objectContaining({ phaseToken: 3 }));
    roomService.snapshots.mockResolvedValue(new Map());
  });
});

describe('room pointer answers carry their read time (review 2026-10-06 W6)', () => {
  it('room:active and room:sitting_out both say as of when (database time) they were read', async () => {
    roomService.liveMatchFor.mockResolvedValue(null);
    roomService.sittingOutFor.mockResolvedValue(null);
    roomService.present.mockResolvedValue(null);
    const emit = vi.fn();
    const socket = { data: { user: { id: 'u-meta' } }, connected: true, emit };
    await roomRealtimeService.handlePointer(socket as never);
    expect(emit).toHaveBeenCalledWith('room:active', null, { asOf: 1_000 });
    expect(emit).toHaveBeenCalledWith('room:sitting_out', null, { asOf: 1_000 });
    roomService.liveMatchFor.mockReset();
  });
});

describe('pointer reads across a memory prune (review round 4 #8)', () => {
  it('a read that started before a prune reads again instead of trusting a revision the prune reset', async () => {
    roomService.sittingOutFor.mockResolvedValue(null);
    roomService.present.mockResolvedValue(null);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // First read: no seat yet, held open; meanwhile a start for this user lands and is later pruned.
    roomService.liveMatchFor
      .mockImplementationOnce(async () => { await gate; return null; })
      .mockResolvedValue({ id: 'M-live', game: 'aproximado', lobby_id: 'L' });
    const emit = vi.fn();
    const socket = { data: { user: { id: 'u-prune' } }, connected: true, emit };
    const answering = roomRealtimeService.handlePointer(socket as never);
    await Promise.resolve();
    roomRealtimeService.markChanged(['u-prune']);
    roomRealtimeService.pruneMemory(Date.now() + 11 * 60_000);
    release();
    await answering;
    expect(emit).not.toHaveBeenCalledWith('room:active', null, expect.anything());
    expect(emit).toHaveBeenCalledWith('room:active', expect.objectContaining({ matchId: 'M-live' }), expect.anything());
    roomService.liveMatchFor.mockReset();
  });
});


describe('room presence: declared games and the sweep guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roomService.present.mockResolvedValue(null);
    roomService.sittingOutFor.mockResolvedValue(null);
  });

  it('a reconnecting tab brings its seat back with the games its handshake declared', async () => {
    roomService.liveMatchFor.mockResolvedValue(live('B'));
    const socket = socketFor();
    socket.data.games = ['zone_match', 'zone_match@7'];
    await roomRealtimeService.onConnect(io as never, socket as never);
    expect(roomService.present).toHaveBeenCalledWith('u1', ['zone_match', 'zone_match@7']);
  });

  it('a resync without its own list falls back to the handshake declaration; a list it sends wins', async () => {
    roomService.liveMatchFor.mockResolvedValue(null);
    const socket = socketFor();
    socket.data.games = ['tenable'];
    await roomRealtimeService.handleResync(io as never, socket as never, { matchId: 'A' }).catch(() => {});
    expect(roomService.present).toHaveBeenLastCalledWith('u1', ['tenable']);
    await roomRealtimeService.handleResync(io as never, socket as never, { matchId: 'A', games: ['zone_match'] }).catch(() => {});
    expect(roomService.present).toHaveBeenLastCalledWith('u1', ['zone_match']);
  });

  it('only a deployed replica or a local backend on a local database sweeps presence', () => {
    expect(sweepsPresence('staging', 'postgresql://u:p@aws-1-eu-central-1.pooler.supabase.com:6543/postgres')).toBe(true);
    expect(sweepsPresence('prod', undefined)).toBe(true);
    expect(sweepsPresence('local', 'postgresql://postgres:postgres@localhost:54322/postgres')).toBe(true);
    expect(sweepsPresence('local', 'postgresql://postgres:postgres@127.0.0.1:55439/postgres')).toBe(true);
    // A local backend on staging's (or production's) database: its Redis sees none of the players' sockets.
    expect(sweepsPresence('local', 'postgresql://u:p@aws-1-eu-central-1.pooler.supabase.com:6543/postgres')).toBe(false);
    expect(sweepsPresence('local', undefined)).toBe(false);
  });
});
