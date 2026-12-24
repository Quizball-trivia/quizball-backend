import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  begin: vi.fn(),
  endedWithoutOutcome: vi.fn(),
  admission: vi.fn(),
  dueOutcomes: vi.fn(),
  writeRoomOutcomeTx: vi.fn(),
}));
vi.mock('../../src/db/index.js', () => ({ sql: { begin: m.begin } }));
vi.mock('../../src/modules/rank/rank.db.js', () => ({
  db: () => Object.assign(async () => [], { json: (v: unknown) => v }),
  lockRankSubject: vi.fn(),
  rankLayerKnown: () => true,
  rankLayerReady: async () => true,
}));
vi.mock('../../src/modules/rank/rank.repo.js', () => ({
  rankRepo: { endedWithoutOutcome: m.endedWithoutOutcome, admission: m.admission, dueOutcomes: m.dueOutcomes, unclaimedSignups: async () => [], closeLostAuctions: async () => undefined },
}));
vi.mock('../../src/modules/rank/rank.outcome.js', () => ({ writeRoomOutcomeTx: m.writeRoomOutcomeTx }));
vi.mock('../../src/modules/rank/rank.claim.js', () => ({ claimGuestRankTx: vi.fn(), rankClaimsOn: () => false }));

const { rankSettleService } = await import('../../src/modules/rank/rank.settle.js');

describe('the rank reconciler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.begin.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn({}));
    m.admission.mockResolvedValue({ game_key: 'kick_off', seats: [], season_id: 3 });
    m.dueOutcomes.mockResolvedValue([]);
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

  it('settles queued outcomes on every pass, and looks for missing ones only on the passes that ask for it', async () => {
    m.endedWithoutOutcome.mockResolvedValue([]);
    await rankSettleService.reconcile(25, false);
    expect(m.dueOutcomes).toHaveBeenCalledTimes(1);
    expect(m.endedWithoutOutcome).not.toHaveBeenCalled();
    await rankSettleService.reconcile(25, true);
    expect(m.dueOutcomes).toHaveBeenCalledTimes(2);
    expect(m.endedWithoutOutcome).toHaveBeenCalledTimes(1);
  });
});
