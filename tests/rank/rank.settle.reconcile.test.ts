import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  begin: vi.fn(),
  endedWithoutOutcome: vi.fn(),
  admission: vi.fn(),
  dueOutcomes: vi.fn(),
  unclaimedSignups: vi.fn(async () => []),
  writeRoomOutcomeTx: vi.fn(),
  acquireLock: vi.fn(),
  releaseLock: vi.fn(async () => undefined),
  heartbeatStop: vi.fn(),
  redisSet: vi.fn(),
  redisOpen: true,
}));
vi.mock('../../src/db/index.js', () => ({ sql: { begin: m.begin } }));
vi.mock('../../src/modules/rank/rank.db.js', () => ({
  db: () => Object.assign(async () => [], { json: (v: unknown) => v }),
  lockRankSubject: vi.fn(),
  rankLayerKnown: () => true,
  rankLayerReady: async () => true,
}));
vi.mock('../../src/modules/rank/rank.repo.js', () => ({
  rankRepo: {
    endedWithoutOutcome: m.endedWithoutOutcome,
    admission: m.admission,
    dueOutcomes: m.dueOutcomes,
    unclaimedSignups: m.unclaimedSignups,
    closeLostAuctions: async () => undefined,
  },
}));
vi.mock('../../src/modules/rank/rank.outcome.js', () => ({ writeRoomOutcomeTx: m.writeRoomOutcomeTx }));
vi.mock('../../src/modules/rank/rank.claim.js', () => ({ claimGuestRankTx: vi.fn(), rankClaimsOn: () => true }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: m.acquireLock,
  releaseLock: m.releaseLock,
  startLockHeartbeat: vi.fn(() => ({ stop: m.heartbeatStop })),
}));
vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => (m.redisOpen ? { isOpen: true, set: m.redisSet } : null),
}));

const { rankSettleService } = await import('../../src/modules/rank/rank.settle.js');

describe('the rank reconciler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.redisOpen = true;
    m.begin.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({}));
    m.admission.mockResolvedValue({ game_key: 'kick_off', seats: [], season_id: 3 });
    m.dueOutcomes.mockResolvedValue([]);
    m.endedWithoutOutcome.mockResolvedValue([]);
    m.unclaimedSignups.mockResolvedValue([]);
    m.acquireLock.mockResolvedValue({ acquired: true, token: 'tok-1' });
    m.redisSet.mockResolvedValue('OK');
  });

  afterEach(() => {
    rankSettleService.stop();
    vi.useRealTimers();
  });

  it('writes the other missing outcomes and still reaches the queued settlements when one cannot be written', async () => {
    m.endedWithoutOutcome.mockResolvedValue([
      { match_id: 'bad', status: 'completed', state: {}, result: null },
      { match_id: 'good', status: 'completed', state: {}, result: null },
    ]);
    m.writeRoomOutcomeTx.mockImplementation(async (_tx: unknown, matchId: string) => {
      if (matchId === 'bad') throw new Error('outcome cannot be built');
      return true;
    });
    await expect(rankSettleService.reconcile()).resolves.toBe(0);
    expect(m.writeRoomOutcomeTx.mock.calls.map((c) => c[1])).toEqual(['bad', 'good']);
    expect(m.dueOutcomes).toHaveBeenCalledTimes(1);

    // The one that failed waits a minute, so failing matches never fill the next passes' batches.
    m.endedWithoutOutcome.mockResolvedValue([]);
    await rankSettleService.reconcile();
    expect(m.endedWithoutOutcome.mock.calls.map((c) => c[1])).toEqual([[], ['bad']]);
  });

  it('looks for missing outcomes among the last minutes on every pass, and through all of them when asked to', async () => {
    m.endedWithoutOutcome.mockResolvedValue([]);
    await rankSettleService.reconcile(25, false);
    await rankSettleService.reconcile(25, true);
    expect(m.endedWithoutOutcome.mock.calls.map((c) => c[2])).toEqual([10, undefined]);
    expect(m.dueOutcomes).toHaveBeenCalledTimes(2);
  });

  it('coordinates scheduled reconcile passes with a Redis execution lock and retained cadence gate for the heavy pass', async () => {
    vi.useFakeTimers();
    rankSettleService.start();

    // Tick 1: lock acquired, cadence gate returns OK -> runs lost=true (heavy) pass once, then releases execution lock.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.acquireLock).toHaveBeenCalledTimes(1);
    expect(m.redisSet).toHaveBeenCalledWith(
      'lock:rank:reconcile:lost',
      expect.any(String),
      expect.objectContaining({ NX: true, PX: 55_000 })
    );
    expect(m.unclaimedSignups).toHaveBeenCalledWith(25, undefined);
    expect(m.releaseLock).toHaveBeenCalledWith('lock:rank:reconcile', 'tok-1');

    // Tick 2: another replica already holds the execution lock -> skips reconcile completely!
    m.acquireLock.mockResolvedValueOnce({ acquired: false });
    m.unclaimedSignups.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.unclaimedSignups).not.toHaveBeenCalled();

    // Tick 3: execution lock acquired, but cadence gate already claimed (returns null) -> runs recent-only pass (lost=false)!
    m.redisSet.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.unclaimedSignups).toHaveBeenCalledWith(25, 10);

    // Tick 4: Redis set() throws on an open client -> falls back gracefully without crashing the interval!
    m.acquireLock.mockRejectedValueOnce(new Error('redis timeout'));
    m.unclaimedSignups.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(m.unclaimedSignups).toHaveBeenCalledTimes(1);
  });
});
