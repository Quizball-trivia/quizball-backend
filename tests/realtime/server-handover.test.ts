import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeToPlayers, handoverPlan, handOverPlayers, playersBusy, type PlayerBusy } from '../../src/realtime/server-handover.js';
import { userSessionGuardService } from '../../src/realtime/services/user-session-guard.service.js';
import { rankedBotPreparingKey } from '../../src/realtime/ranked-matchmaking-keys.js';
import { beginPracticeStart, finishPracticeStart } from '../../src/realtime/services/practice-start-delay.js';
import { roomRepo } from '../../src/modules/room/room.repo.js';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

vi.mock('../../src/realtime/services/user-session-guard.service.js', () => ({ userSessionGuardService: { resolveStates: vi.fn(), pairingInFlight: vi.fn(async () => false) } }));
const redisKeys = vi.hoisted(() => new Set<string>());
vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => ({ isReady: true, exists: async (key: string) => (redisKeys.has(key) ? 1 : 0) }) }));
vi.mock('../../src/modules/room/room.repo.js', () => ({ roomRepo: { usersInLiveMatches: vi.fn() } }));
vi.mock('../../src/modules/auction/auction-state.store.js', () => ({ auctionStateStore: { getActiveMatchIdForUser: vi.fn(async () => null) } }));
vi.mock('../../src/modules/auction/v2/auction2-state.store.js', () => ({ auction2StateStore: { getActiveMatchIdForUser: vi.fn(async () => null) } }));

const GRACE = 600_000;
const PLAN = handoverPlan(GRACE);

function world() {
  const sockets = new Map<string, any>();
  const clients: Record<string, { close: () => void }> = {};
  const busy = new Map<string, PlayerBusy>();
  const closed: Array<{ id: string; at: number }> = [];
  const start = Date.now();
  const add = (id: string, state: PlayerBusy = 'no', rooms: string[] = []) => {
    busy.set(id, state);
    const socket = {
      id, rooms: new Set([`user:${id}`, ...rooms]),
      data: { user: { id }, connectedAt: Date.now() - 60_000 } as Record<string, unknown>,
      conn: { close: () => { closed.push({ id, at: Date.now() - start }); sockets.delete(id); } },
    };
    sockets.set(id, socket);
    return socket;
  };
  const io = { sockets: { sockets }, engine: { opts: {} as Record<string, any>, clients } } as unknown as QuizballServer;
  const order: string[] = [];
  const hooks = { onSuccessor: vi.fn(async () => { order.push('shared work left'); }), onPlayersGone: vi.fn(async () => { order.push(`loops stopped with ${sockets.size}`); }) };
  const deps = {
    successor: vi.fn(async (): Promise<boolean | null> => true),
    busy: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, busy.get(id)!]))),
    cutShort: vi.fn(async () => false),
  };
  return { io, sockets, clients, busy, closed, add, deps, hooks, order, run: () => handOverPlayers(io, GRACE, hooks, deps) };
}

describe('server hand-over', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('always keeps the time it needs to close', () => {
    for (const grace of [10_000, 30_000, 120_000, GRACE]) {
      const plan = handoverPlan(grace);
      expect(plan.idleMs).toBeLessThanOrEqual(plan.forceAtMs);
      expect(plan.forceAtMs).toBeGreaterThan(0);
      expect(plan.forceAtMs + plan.forceMs + plan.lingerMs + plan.closeMs).toBe(grace);
    }
    expect(PLAN).toMatchObject({ forceAtMs: 527_000, closeMs: 38_000, lingerMs: 25_000 });
  });

  it('moves idle players a few at a time', async () => {
    const w = world();
    for (let i = 0; i < 300; i += 1) w.add(`u${i}`);
    const done = w.run();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(await done).toMatchObject({ successor: true, connected: 300, movedIdle: 300, movedAtTheEnd: 0 });
    const perSecond = new Map<number, number>();
    for (const { at } of w.closed) perSecond.set(Math.floor(at / 1000), (perSecond.get(Math.floor(at / 1000)) ?? 0) + 1);
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(15);
    expect(w.closed.at(-1)!.at).toBeLessThan(90_000);
  });

  it('gets to a player who becomes free behind many running games', async () => {
    const w = world();
    for (let i = 0; i < 400; i += 1) w.add(`g${i}`, 'yes');
    w.add('late', 'yes');
    const done = w.run();
    await vi.advanceTimersByTimeAsync(PLAN.idleMs + 60_000);
    w.busy.set('late', 'no');
    const freeAt = PLAN.idleMs + 60_000;
    await vi.advanceTimersByTimeAsync(GRACE);
    await done;
    expect(w.closed[0]!.id).toBe('late');
    expect(w.closed[0]!.at).toBeLessThan(freeAt + 40_000);
  });

  it('leaves the shared work at once, and starts nothing more before the last wait', async () => {
    const w = world();
    w.add('u', 'yes');
    const done = w.run();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.order).toEqual(['shared work left']);
    await vi.advanceTimersByTimeAsync(GRACE);
    const { ms } = await done;
    expect(w.order).toEqual(['shared work left', 'loops stopped with 0']);
    expect(ms).toBeGreaterThanOrEqual(w.closed[0]!.at + PLAN.lingerMs);
    expect(ms).toBeLessThanOrEqual(GRACE - PLAN.closeMs + 1_000);
  });

  it('lets a game finish, then moves the player, also when the match room was never left', async () => {
    const w = world();
    w.add('online-table', 'yes');
    w.add('quiz', 'yes', ['match:m1']);
    w.add('long-game', 'yes', ['grid:g1']);
    const done = w.run();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(w.closed).toEqual([]);
    w.busy.set('online-table', 'no');
    w.busy.set('quiz', 'no');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(w.closed.map((c) => c.id).sort()).toEqual(['online-table', 'quiz']);
    await vi.advanceTimersByTimeAsync(GRACE);
    expect(await done).toMatchObject({ movedIdle: 2, movedAtTheEnd: 1 });
    expect(w.closed.at(-1)!.at).toBeGreaterThanOrEqual(PLAN.forceAtMs);
  });

  it('never takes anyone out of a live show early', async () => {
    const w = world();
    w.add('viewer', 'no', ['wl:1:spec']);
    void w.run();
    await vi.advanceTimersByTimeAsync(PLAN.forceAtMs - 5_000);
    expect(w.closed).toEqual([]);
  });

  it('a tap on Play between the two looks keeps the player here', async () => {
    const w = world();
    w.add('u');
    let looks = 0;
    w.deps.busy.mockImplementation(async (ids) => new Map(ids.map((id) => [id, (looks += 1) === 1 ? 'no' : 'yes'] as const)));
    void w.run();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(looks).toBeGreaterThan(5);
    expect(w.closed).toEqual([]);
  });

  it('a tap that arrives while the last look is under way keeps the player here', async () => {
    const w = world();
    const socket = w.add('u');
    w.deps.busy.mockImplementation(async (ids) => {
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      socket.data.lastActionAt = Date.now() - 100;
      return new Map(ids.map((id) => [id, 'no'] as const));
    });
    void w.run();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.closed).toEqual([]);
    w.deps.busy.mockImplementation(async (ids) => new Map(ids.map((id) => [id, 'no'] as const)));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.closed).toHaveLength(1);
  });

  it('a player who is just being paired is not free, on whichever side of the lookups it shows', async () => {
    vi.mocked(userSessionGuardService.resolveStates).mockImplementation(async (ids) => new Map(ids.map((id) => [id, { state: 'IDLE' }])) as never);
    vi.mocked(roomRepo.usersInLiveMatches).mockResolvedValue(new Set());
    const paired = vi.mocked(userSessionGuardService.pairingInFlight);
    expect((await playersBusy(['u'])).get('u')).toBe('no');
    paired.mockResolvedValueOnce(true);
    expect((await playersBusy(['u'])).get('u')).toBe('yes');
    paired.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await playersBusy(['u'])).get('u')).toBe('yes');
    redisKeys.add(rankedBotPreparingKey('u'));
    expect((await playersBusy(['u', 'v']))).toEqual(new Map([['u', 'yes'], ['v', 'no']]));
    redisKeys.clear();
    for (const key of ['grid:u', 'auction:u']) {
      const token = beginPracticeStart(key);
      expect((await playersBusy(['u', 'v']))).toEqual(new Map([['u', 'yes'], ['v', 'no']]));
      finishPracticeStart(key, token);
    }
    expect((await playersBusy(['u'])).get('u')).toBe('no');
  });

  it('does not take an unreadable list of servers at the start for nobody', async () => {
    const w = world();
    w.add('playing', 'yes');
    w.deps.successor.mockResolvedValue(null);
    void w.run();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.closed).toEqual([]);
    w.deps.successor.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.closed).toEqual([]);
    expect(w.hooks.onSuccessor).toHaveBeenCalledTimes(1);
  });

  it('moves a waiting lobby after the idle players, but not one that has only just formed', async () => {
    const w = world();
    const host = w.add('host', 'lobby:l1', ['lobby:l1']);
    const done = w.run();
    await vi.advanceTimersByTimeAsync(PLAN.idleMs - 5_000);
    expect(w.closed).toEqual([]);
    w.add('paired', 'lobby:r1');
    await vi.advanceTimersByTimeAsync(15_000);
    w.busy.set('paired', 'yes');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.closed.map((c) => c.id)).toEqual(['host']);
    expect(host.data.serverMove).toBe(true);
    await vi.advanceTimersByTimeAsync(GRACE);
    expect(await done).toMatchObject({ movedFromLobby: 1, movedAtTheEnd: 1 });
  });

  it('with nobody to take over it closes quickly instead of holding a stopped service open', async () => {
    const w = world();
    w.add('playing', 'yes');
    w.deps.successor.mockResolvedValue(false);
    const done = w.run();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await done).toMatchObject({ successor: false, movedAtTheEnd: 1 });
    expect(w.hooks.onSuccessor).not.toHaveBeenCalled();
    expect(w.hooks.onPlayersGone).toHaveBeenCalledTimes(1);
  });

  it('stops waiting when the other server turns out to be stopping too, but not over a short gap or a Redis outage', async () => {
    const w = world();
    w.add('playing', 'yes');
    const done = w.run();
    await vi.advanceTimersByTimeAsync(5_000);
    w.deps.successor.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(20_000);
    w.deps.successor.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(w.closed).toEqual([]);
    w.deps.successor.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await done).toMatchObject({ successor: false, movedAtTheEnd: 1 });
  });

  it('can be cut short, and survives lookups that fail or hang', async () => {
    const w = world();
    w.add('playing', 'yes');
    w.add('idle');
    w.deps.busy.mockRejectedValueOnce(new Error('db')).mockReturnValue(new Promise(() => {}));
    void w.run();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.closed).toEqual([]);
    w.deps.cutShort.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(w.closed).toHaveLength(2);
  });

  it('at the end lets nobody in and closes connections that are still signing in', async () => {
    const w = world();
    w.clients.signingIn = { close: vi.fn() };
    closeToPlayers(w.io, true);
    expect(w.clients.signingIn.close).toHaveBeenCalledWith(true);
    const answer = vi.fn();
    (w.io.engine.opts as any).allowRequest({}, answer);
    expect(answer).toHaveBeenCalledWith('stopping', false);
  });
});
