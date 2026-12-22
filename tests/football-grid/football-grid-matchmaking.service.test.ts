import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

class FakeRedis {
  isOpen = true;
  hashes = new Map<string, Record<string, string>>();
  strings = new Map<string, string>();
  zsets = new Map<string, Map<string, number>>();

  async get(key: string) { return this.strings.get(key) ?? null; }
  async incr(key: string) { const next = Number(this.strings.get(key) ?? 0) + 1; this.strings.set(key, String(next)); return next; }
  async set(key: string, value: string) { this.strings.set(key, value); return 'OK'; }
  async mGet(keys: string[]) { return keys.map((key) => this.strings.get(key) ?? null); }
  async del(key: string) { return this.strings.delete(key) ? 1 : 0; }
  async hGet(key: string, field: string) { return this.hashes.get(key)?.[field] ?? null; }
  async hSet(key: string, field: string, value: string) {
    const hash = this.hashes.get(key) ?? {};
    hash[field] = value;
    this.hashes.set(key, hash);
    return 1;
  }
  async hDel(key: string, field: string) {
    const hash = this.hashes.get(key) ?? {};
    const found = field in hash;
    delete hash[field];
    this.hashes.set(key, hash);
    return found ? 1 : 0;
  }
  async zAdd(key: string, entries: Array<{ score: number; value: string }>) {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    for (const entry of entries) zset.set(entry.value, entry.score);
    this.zsets.set(key, zset);
    return entries.length;
  }
  async zRange(key: string, start: number, stop: number) {
    return [...(this.zsets.get(key) ?? new Map()).entries()]
      .sort((left, right) => left[1] - right[1])
      .slice(start, stop + 1)
      .map(([value]) => value);
  }
  async zRem(key: string, values: string | string[]) {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    let removed = 0;
    for (const value of Array.isArray(values) ? values : [values]) if (zset.delete(value)) removed += 1;
    return removed;
  }
  async expire() { return true; }
  async eval(_script: string, input: { keys: string[]; arguments: string[] }) {
    if (input.arguments.length === 2) {
      if (input.keys.some((key) => this.strings.has(key))) return 0;
      for (const key of input.keys) this.strings.set(key, input.arguments[0]);
      return 1;
    }
    for (const key of input.keys) {
      if (this.strings.get(key) === input.arguments[0]) this.strings.delete(key);
    }
    return 1;
  }
  multi() {
    const operations: Array<() => Promise<unknown>> = [];
    const chain = {
      set: (key: string, value: string) => { operations.push(() => this.set(key, value)); return chain; },
      del: (key: string) => { operations.push(() => this.del(key)); return chain; },
      hSet: (key: string, field: string, value: string) => { operations.push(() => this.hSet(key, field, value)); return chain; },
      hDel: (key: string, field: string) => { operations.push(() => this.hDel(key, field)); return chain; },
      zAdd: (key: string, entries: Array<{ score: number; value: string }>) => { operations.push(() => this.zAdd(key, entries)); return chain; },
      zRem: (key: string, value: string) => { operations.push(() => this.zRem(key, value)); return chain; },
      expire: () => chain,
      exec: async () => { for (const operation of operations) await operation(); return []; },
    };
    return chain;
  }
}

const state = vi.hoisted(() => ({
  redis: null as FakeRedis | null,
  lobbyConflictUserId: null as string | null,
  activeSessionUserId: null as string | null,
  stalePairings: [] as Array<Record<string, unknown>>,
  markPairingFailed: vi.fn(),
  callOffCancelledSearch: vi.fn(async () => undefined),
  createPairing: vi.fn(),
  heartbeatPairing: vi.fn(async () => true),
  createMatch: vi.fn(async (input: { players: Array<{ userId: string }> }) => ({
    state: {
      matchId: 'grid-match',
      players: input.players,
      phase: 'handoff',
      board: { boardId: 'board-1', boardVersion: 1 },
    },
    created: true,
  })),
  emitMatchFound: vi.fn(),
  emitSessionState: vi.fn(),
  withUserSessionLocks: vi.fn(),
  matchmakingLockAvailable: true,
  matchmakingLockHeld: false,
}));

vi.mock('../../src/core/config.js', () => ({
  config: {
    FOOTBALL_GRID_QUEUE_ENABLED: true,
    FOOTBALL_GRID_CONTENT_ENABLED: true,
    FOOTBALL_GRID_BOTS_ENABLED: false,
    FOOTBALL_GRID_BOT_FALLBACK_MS: 30_000,
    FOOTBALL_GRID_MM_SWEEP_MS: 750,
  },
}));
vi.mock('../../src/core/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/realtime/redis.js', () => ({ getRedisClient: () => state.redis }));
vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: vi.fn(async () => {
    if (!state.matchmakingLockAvailable) return { acquired: false, token: null };
    state.matchmakingLockHeld = true;
    return { acquired: true, token: 'mm-lock' };
  }),
  releaseLock: vi.fn(async () => {
    state.matchmakingLockHeld = false;
    return true;
  }),
  startLockHeartbeat: vi.fn(() => ({ stop: vi.fn() })),
}));
vi.mock('../../src/realtime/realtime-timer-scheduler.js', () => ({
  scheduleRealtimeTimer: vi.fn(),
  cancelRealtimeTimer: vi.fn(),
}));
vi.mock('../../src/modules/football-grid/index.js', () => ({
  FOOTBALL_GRID_HANDOFF_MS: 30_000,
  footballGridRepo: {
    getActiveMatchIdForUser: vi.fn(async () => null),
    getPlayerExperience: vi.fn(async () => ({ finished: 0, wins: 0, losses: 0 })),
    countRecentPairingsForCandidates: vi.fn(async (_userId: string, opponentIds: string[]) =>
      new Map(opponentIds.map((opponentId) => [opponentId, 0]))),
    createPairing: (...args: unknown[]) => state.createPairing(...args),
    heartbeatPairing: (...args: unknown[]) => state.heartbeatPairing(...args),
    listStaleClaimedPairings: vi.fn(async () => state.stalePairings),
    markPairingFailed: (...args: unknown[]) => state.markPairingFailed(...args),
  },
  footballGridService: {
    createMatch: (...args: unknown[]) => state.createMatch(...args),
    getState: vi.fn(async (matchId: string) => ({ matchId, phase: 'handoff' })),
    resolveStaleMatchOnSearchStart: vi.fn(async () => 'resumable'),
  },
}));
vi.mock('../../src/realtime/services/football-grid-realtime.service.js', () => ({
  footballGridRealtimeService: {
    emitMatchFound: (...args: unknown[]) => state.emitMatchFound(...args),
    callOffCancelledSearch: (...args: unknown[]) => state.callOffCancelledSearch(...args),
  },
}));
vi.mock('../../src/modules/ranked/ranked.service.js', () => ({
  rankedService: { ensureProfile: vi.fn() },
  needsPlacement: () => true,
  selectionTargetRpForHuman: () => 1900,
}));
vi.mock('../../src/modules/synthetic-bots/reservation.service.js', () => ({
  reservationService: { isEnabled: () => false, abortLobby: vi.fn(), transferInTx: vi.fn() },
}));
vi.mock('../../src/modules/synthetic-bots/synthetic-bot-selection.service.js', () => ({
  syntheticBotSelectionService: { selectAndReserve: vi.fn(), recordRecentlyFaced: vi.fn() },
}));
vi.mock('../../src/modules/synthetic-bots/synthetic-bots.repo.js', () => ({
  syntheticBotsRepo: { bumpMatchesTodayAndSelectedAtTx: vi.fn() },
}));
vi.mock('../../src/realtime/services/user-session-guard.service.js', () => ({
  userSessionGuardService: {
    withUserSessionLock: vi.fn(async (_userId: string, work: () => Promise<unknown>) => work()),
    withUserSessionLocks: (...args: unknown[]) => state.withUserSessionLocks(...args),
    mayBeInAuction: vi.fn(async () => false),
    prepareForQueueJoin: vi.fn(async () => ({
      ok: true,
      snapshot: { state: 'IDLE', activeMatchId: null, queueSearchId: null, openLobbyIds: [] },
    })),
    resolveStates: vi.fn(async (userIds: string[]) => new Map(await Promise.all(userIds.map(async (userId) => {
      const searchId = await state.redis?.hGet('football_grid:mm:user', userId) ?? null;
      const conflicted = state.lobbyConflictUserId === userId;
      return [userId, {
        state: conflicted ? 'CORRUPT_MULTI_STATE' : 'IN_QUEUE',
        activeMatchId: null,
        waitingLobbyId: conflicted ? 'other-lobby' : null,
        primaryLobbyStatus: conflicted ? 'waiting' as const : null,
        queueSearchId: searchId,
        openLobbyIds: conflicted ? ['other-lobby'] : [],
        resolvedAt: new Date().toISOString(),
      }];
    })))),
    resolveState: vi.fn(async (userId: string) => ({
      state: state.activeSessionUserId === userId ? 'IN_ACTIVE_MATCH' : 'IDLE',
      activeMatchId: state.activeSessionUserId === userId ? 'other-match' : null,
      waitingLobbyId: null,
      primaryLobbyStatus: null,
      queueSearchId: await state.redis?.hGet('football_grid:mm:user', userId) ?? null,
      openLobbyIds: [],
      resolvedAt: new Date().toISOString(),
    })),
    emitBlocked: vi.fn(),
    emitState: (...args: unknown[]) => state.emitSessionState(...args),
  },
}));

import { footballGridMatchmakingService } from '../../src/realtime/services/football-grid-matchmaking.service.js';

function socket(userId: string) {
  return {
    id: `socket-${userId}`,
    data: { user: { id: userId, nickname: userId } },
    emit: vi.fn(),
  } as never;
}

const io = {
  to: vi.fn(() => ({ emit: vi.fn() })),
  in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
} as never;

describe('footballGridMatchmakingService session fencing', () => {
  beforeEach(() => {
    footballGridMatchmakingService.stopSweep();
    vi.clearAllMocks();
    state.redis = new FakeRedis();
    state.lobbyConflictUserId = null;
    state.activeSessionUserId = null;
    state.stalePairings = [];
    state.matchmakingLockAvailable = true;
    state.matchmakingLockHeld = false;
    state.heartbeatPairing.mockResolvedValue(true);
    state.markPairingFailed.mockResolvedValue(true);
    state.createMatch.mockImplementation(async (input: { players: Array<{ userId: string }> }) => ({
      state: {
        matchId: 'grid-1',
        players: input.players,
        phase: 'handoff',
        board: { boardId: 'board-1', boardVersion: 1 },
      },
      created: true,
    }));
    state.withUserSessionLocks.mockImplementation(async (_userIds, work) => work());
    state.emitSessionState.mockResolvedValue(undefined);
  });

  it.each(['ka'] as const)('recovers a %s search and pairs across interface languages', async (locale) => {
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale, theme: 'european' });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });

    expect(state.withUserSessionLocks).toHaveBeenCalledWith(
      expect.arrayContaining(['user-a', 'user-b']),
      expect.any(Function),
      { waitMs: 1_200 },
    );
    expect(state.createMatch).toHaveBeenCalledOnce();
    expect(state.heartbeatPairing).toHaveBeenCalledOnce();
    expect(state.emitMatchFound).toHaveBeenCalledOnce();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);
  });

  describe('two people matched together', () => {
    const experienceOf = async (finished: Record<string, number>) => {
      const { footballGridRepo } = await import('../../src/modules/football-grid/index.js');
      vi.mocked(footballGridRepo.getPlayerExperience).mockImplementation(async (userId: string) => (
        { finished: finished[userId] ?? 0, wins: 0, losses: 0 }
      ));
    };
    const setRules = async (enabled: boolean) => {
      const { config } = await import('../../src/core/config.js');
      (config as { FOOTBALL_GRID_RULES_ENABLED?: boolean }).FOOTBALL_GRID_RULES_ENABLED = enabled;
    };
    const pair = async () => {
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });
      expect(state.createMatch).toHaveBeenCalledOnce();
      return (state.createMatch.mock.calls[0] as unknown as [{ settings?: { answerMode: string } }])[0].settings;
    };

    afterEach(async () => {
      await setRules(false);
      await experienceOf({});
    });

    it('keeps typed answers for two newcomers', async () => {
      await setRules(true);
      await experienceOf({ 'user-a': 0, 'user-b': 2 });
      expect(await pair()).toBeUndefined();
    });

    it('keeps the standard rules when one of them is experienced', async () => {
      await setRules(true);
      await experienceOf({ 'user-a': 0, 'user-b': 3 });
      expect(await pair()).toBeUndefined();
    });

    it('still pairs them, with the standard rules, when the newcomer check fails', async () => {
      await setRules(true);
      const { footballGridRepo } = await import('../../src/modules/football-grid/index.js');
      vi.mocked(footballGridRepo.getPlayerExperience).mockRejectedValue(new Error('read failed'));
      expect(await pair()).toBeUndefined();
      expect(state.emitMatchFound).toHaveBeenCalledOnce();
    });
  });

  it('a refused search ends on the grid events too, which is all an older client listens to', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.prepareForQueueJoin).mockResolvedValueOnce({ ok: false, reason: 'ACTIVE_MATCH', message: 'You are in a match', snapshot: {} } as never);
    const userSocket = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, userSocket, { locale: 'en', theme: 'european' });
    expect(userSessionGuardService.emitBlocked).toHaveBeenCalledWith(userSocket, expect.objectContaining({ operation: 'grid:search_start', reason: 'ACTIVE_MATCH' }));
    expect(vi.mocked((userSocket as unknown as { emit: ReturnType<typeof vi.fn> }).emit).mock.calls).toEqual([
      ['grid:search_state', { state: 'idle', searchId: null }],
      ['grid:error', { code: 'GRID_SEARCH_REFUSED', message: 'You are in a match' }],
    ]);
  });

  it('a start that waited while the player was being paired leads into that match', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const { footballGridRepo } = await import('../../src/modules/football-grid/index.js');
    // Not there yet when this start looked first; there once the lock was free.
    vi.mocked(footballGridRepo.getActiveMatchIdForUser).mockResolvedValueOnce(null as never).mockResolvedValueOnce('grid-1' as never);
    vi.mocked(userSessionGuardService.prepareForQueueJoin).mockResolvedValueOnce({ ok: false, reason: 'ACTIVE_MATCH', message: 'x', snapshot: { activeMatchId: 'grid-1' } } as never);
    vi.mocked(userSessionGuardService.emitBlocked).mockClear();
    state.emitMatchFound.mockResolvedValueOnce(true as never);
    const userSocket = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, userSocket, { locale: 'en', theme: 'european' });
    expect(state.emitMatchFound).toHaveBeenCalledOnce();
    expect(userSessionGuardService.emitBlocked).not.toHaveBeenCalled();
  });

  it('a page that only resumes its search never takes the player out of a room joined meanwhile', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const prepare = vi.mocked(userSessionGuardService.prepareForQueueJoin);
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });
    expect(prepare).toHaveBeenLastCalledWith(io, 'user-b', 'grid', { preserveWaitingLobbies: false });
    prepare.mockResolvedValueOnce({ ok: false, reason: 'ACTIVE_MATCH', message: 'You are already in a lobby', snapshot: { waitingLobbyId: 'room', activeMatchId: null } } as never);
    const userSocket = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, userSocket, { locale: 'en', theme: 'european', resume: true });
    expect(prepare).toHaveBeenLastCalledWith(io, 'user-a', 'grid', { preserveWaitingLobbies: true });
    // Told as an ended search, as the other tabs were: there is no match to lead into.
    expect((userSocket as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenCalledWith('grid:error', expect.objectContaining({ code: 'GRID_QUEUE_UNAVAILABLE' }));
  });

  it('a page that only resumes goes to the match being opened, and never calls it off', async () => {
    const { footballGridRepo, footballGridService } = await import('../../src/modules/football-grid/index.js');
    vi.mocked(footballGridRepo.getActiveMatchIdForUser).mockResolvedValue('grid-1' as never);
    const resolve = vi.mocked(footballGridService.resolveStaleMatchOnSearchStart);
    resolve.mockClear();
    state.emitMatchFound.mockResolvedValue(true as never);
    try {
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european', resume: true });
      expect(resolve).not.toHaveBeenCalled();
      expect(state.emitMatchFound).toHaveBeenCalledOnce();
      // Made between two looks: still never called off.
      vi.mocked(footballGridRepo.getActiveMatchIdForUser).mockResolvedValueOnce(null as never);
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european', resume: true });
      expect(resolve).not.toHaveBeenCalled();
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
      expect(resolve).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(footballGridRepo.getActiveMatchIdForUser).mockReset().mockResolvedValue(null as never);
      state.emitMatchFound.mockReset();
    }
  });

  it('a search that could not be checked is unavailable, not refused over a match', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.prepareForQueueJoin).mockResolvedValueOnce({ ok: false, reason: 'QUEUE_UNAVAILABLE', message: 'Try again', snapshot: {} } as never);
    const userSocket = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, userSocket, { locale: 'en', theme: 'european' });
    expect((userSocket as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenCalledWith('grid:error', { code: 'GRID_QUEUE_UNAVAILABLE', message: 'Try again' });
  });

  it('a match being set up is no refusal: the screen keeps searching and only learns that', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.prepareForQueueJoin).mockResolvedValueOnce({ ok: false, reason: 'ACTIVE_MATCH', matchStarting: true, snapshot: {} } as never);
    const userSocket = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, userSocket, { locale: 'en', theme: 'european' });
    expect(userSessionGuardService.emitBlocked).toHaveBeenCalledWith(userSocket, expect.objectContaining({ operation: 'grid:search_start', matchStarting: true }));
    expect((userSocket as unknown as { emit: ReturnType<typeof vi.fn> }).emit).not.toHaveBeenCalled();
  });

  it('keeps a search queued when another replica is draining matchmaking', async () => {
    state.matchmakingLockAvailable = false;
    const userSocket = socket('queued-user');

    await footballGridMatchmakingService.handleSearchStart(io, userSocket, { locale: 'en' });

    expect(await state.redis!.hGet('football_grid:mm:user', 'queued-user')).not.toBeNull();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toHaveLength(1);
    expect(userSocket.emit).not.toHaveBeenCalledWith(
      'grid:error',
      expect.objectContaining({ code: 'GRID_SEARCH_BUSY' }),
    );
  });

  it('keeps a committed pair and continues draining after post-commit handoff failure', async () => {
    state.emitMatchFound.mockRejectedValueOnce(new Error('socket adapter unavailable'));

    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en' });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en' });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-c'), { locale: 'en' });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-d'), { locale: 'en' });

    expect(state.createMatch).toHaveBeenCalledTimes(2);
    expect(state.markPairingFailed).not.toHaveBeenCalled();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);
  });

  it('runs socket delivery only after releasing the global matchmaking lock', async () => {
    state.emitMatchFound.mockImplementation(async () => {
      expect(state.matchmakingLockHeld).toBe(false);
    });

    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en' });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en' });

    expect(state.emitMatchFound).toHaveBeenCalledOnce();
  });

  it('delivers the first committed batch before creating the next batch', async () => {
    state.matchmakingLockAvailable = false;
    for (let index = 0; index < 24; index += 1) {
      await footballGridMatchmakingService.handleSearchStart(io, socket(`queued-${index}`), { locale: 'en' });
    }
    let createsAtFirstDelivery: number | null = null;
    state.emitMatchFound.mockImplementation(async () => {
      createsAtFirstDelivery ??= state.createMatch.mock.calls.length;
    });
    state.matchmakingLockAvailable = true;

    await footballGridMatchmakingService.handleSearchStart(io, socket('queued-24'), { locale: 'en' });

    expect(createsAtFirstDelivery).toBe(12);
    expect(state.createMatch).toHaveBeenCalledTimes(12);
    await footballGridMatchmakingService.handleSearchStart(io, socket('queued-25'), { locale: 'en' });
    expect(state.createMatch).toHaveBeenCalledTimes(13);
    expect(state.emitMatchFound).toHaveBeenCalledTimes(13);
  });

  it('continues draining unrelated pairs when one pair creation fails', async () => {
    state.matchmakingLockAvailable = false;
    for (const userId of ['user-a', 'user-b', 'user-c', 'user-d', 'user-e', 'user-f']) {
      await footballGridMatchmakingService.handleSearchStart(io, socket(userId), { locale: 'en' });
    }
    state.createMatch.mockRejectedValueOnce(new Error('transient create failure'));
    state.matchmakingLockAvailable = true;

    await footballGridMatchmakingService.handleSearchStart(io, socket('user-g'), { locale: 'en' });

    expect(state.createMatch).toHaveBeenCalledTimes(3);
    expect(state.emitMatchFound).toHaveBeenCalledTimes(2);
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 20)).toHaveLength(3);
  });

  it('periodically drains users who queued while another replica held the lock', async () => {
    vi.useFakeTimers();
    try {
      state.matchmakingLockAvailable = false;
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en' });
      await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en' });
      footballGridMatchmakingService.startSweep(io);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.createMatch).not.toHaveBeenCalled();

      state.matchmakingLockAvailable = true;
      await vi.advanceTimersByTimeAsync(750);

      expect(state.createMatch).toHaveBeenCalledOnce();
      expect(state.emitMatchFound).toHaveBeenCalledOnce();
    } finally {
      footballGridMatchmakingService.stopSweep();
      vi.useRealTimers();
    }
  });

  it('a reloaded page never swaps the pack of a running search; a press does', async () => {
    const start = (input: object) => footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', ...input } as never);
    const tab = socket('user-a');
    await start({ theme: 'england' });
    const searchId = await state.redis!.hGet('football_grid:mm:user', 'user-a');
    await start({ theme: 'european', resume: true });
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBe(searchId);
    await start({ theme: 'european' });
    const swapped = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    expect(swapped).not.toBe(searchId);
    // The search it replaced is over too: a tab that missed the swap cannot bring it back.
    await footballGridMatchmakingService.handleSearchCancel(io, tab, swapped);
    await start({ theme: 'england', resume: true, searchId });
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
  });

  it('a page that missed the cancel of its search cannot bring it back; one whose search was only lost can', async () => {
    const start = (userId: string, input: object) => footballGridMatchmakingService.handleSearchStart(io, userId === 'tab' ? tab : socket(userId), { locale: 'en', theme: 'european', ...input } as never);
    const tab = socket('user-a');
    await start('tab', {});
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), searchId);
    await start('tab', { resume: true, searchId });
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect((tab as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenLastCalledWith('grid:search_state', { state: 'idle', searchId });
    await start('tab', { resume: true, searchId: '00000000-0000-4000-8000-000000000009' });
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).not.toBeNull();
  });

  it('a cancel that found the queue busy is carried out when its page comes back', async () => {
    const { acquireLock } = await import('../../src/realtime/locks.js');
    const tab = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    vi.mocked(acquireLock).mockResolvedValueOnce({ acquired: false } as never);
    await footballGridMatchmakingService.handleSearchCancel(io, tab, searchId);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBe(searchId);
    await footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', theme: 'european', resume: true, searchId } as never);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);
  });

  const busyCancel = async (userId: string, searchId: string) => {
    const { acquireLock } = await import('../../src/realtime/locks.js');
    vi.mocked(acquireLock).mockResolvedValueOnce({ acquired: false } as never);
    await footballGridMatchmakingService.handleSearchCancel(io, socket(userId), searchId);
  };

  it('a cancelled search the queue still holds is never paired, and its opponent keeps waiting', async () => {
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    await busyCancel('user-a', searchId);
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([await state.redis!.hGet('football_grid:mm:user', 'user-b')]);
  });

  it('one cancelled while its match is being made: the match is called off as soon as it exists', async () => {
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    const make = state.createMatch.getMockImplementation()!;
    state.createMatch.mockImplementationOnce(async (...args: never[]) => {
      await rememberCancelledSearch(searchId);
      return make(...args);
    });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });
    expect(state.createMatch).toHaveBeenCalledOnce();
    expect(state.callOffCancelledSearch.mock.calls).toEqual([[io, 'user-a', searchId]]);
    // Told first, another tab of theirs would open it by itself, and an opened match is not called off.
    expect(state.callOffCancelledSearch.mock.invocationCallOrder[0]).toBeLessThan(state.emitMatchFound.mock.invocationCallOrder[0]);
  });

  it('one cancelled while its match is being announced is called off too, once', async () => {
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    state.emitMatchFound.mockImplementationOnce(async () => { await rememberCancelledSearch(searchId); return true; });
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });
    expect(state.callOffCancelledSearch.mock.calls).toEqual([[io, 'user-a', searchId]]);
  });

  it('a cancel that cannot get the queue still calls off a match its search has just made', async () => {
    await busyCancel('user-a', '00000000-0000-4000-8000-000000000003');
    expect(state.callOffCancelledSearch.mock.calls).toEqual([[io, 'user-a', '00000000-0000-4000-8000-000000000003']]);
  });

  it('a new press after such a cancel is a search of its own', async () => {
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    await busyCancel('user-a', searchId);
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const fresh = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    expect(fresh).not.toBe(searchId);
    // The tab that missed the cancel ends its own search, not this one.
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european', resume: true, searchId } as never);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBe(fresh);
  });

  it('a reloaded page, which knows no id, does not bring such a search back', async () => {
    const tab = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', theme: 'european' });
    await busyCancel('user-a', (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!);
    await footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', theme: 'european', resume: true } as never);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect((tab as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenLastCalledWith('grid:search_state', { state: 'idle', searchId: null });
  });

  it('cancelled in another tab while a reloaded page asks for its search: nothing is queued', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const tab = socket('user-a');
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    vi.mocked(userSessionGuardService.withUserSessionLock).mockImplementationOnce(async (_user, work) => {
      await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), searchId);
      return work();
    });
    await footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', theme: 'european', resume: true } as never);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect((tab as unknown as { emit: ReturnType<typeof vi.fn> }).emit).toHaveBeenLastCalledWith('grid:search_state', { state: 'idle', searchId: null });
  });

  it('a cancel that names the id a restored search came from ends it, and both ids are told', async () => {
    const lost = '00000000-0000-4000-8000-000000000001';
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european', resume: true, searchId: lost } as never);
    const restored = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    const emit = vi.fn();
    vi.mocked((io as unknown as { to: ReturnType<typeof vi.fn> }).to).mockReturnValue({ emit });
    await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), lost);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect(emit.mock.calls.filter(([event]) => event === 'grid:search_state')).toEqual([
      ['grid:search_state', { state: 'idle', searchId: restored }], ['grid:search_state', { state: 'idle', searchId: lost }],
    ]);
  });

  it('a resumed search that is cancelled ends the one it came from too', async () => {
    const lost = '00000000-0000-4000-8000-000000000001';
    const start = () => footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european', resume: true, searchId: lost } as never);
    await start();
    const restored = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    expect(restored).not.toBeNull();
    await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), restored);
    await start();
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
  });

  it('cancelled while the resume waited for the player\'s lock: nothing is queued', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const tab = socket('user-a');
    vi.mocked(userSessionGuardService.withUserSessionLock).mockImplementationOnce(async (_user, work) => {
      await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), 'search-1');
      return work();
    });
    await footballGridMatchmakingService.handleSearchStart(io, tab, { locale: 'en', theme: 'european', resume: true, searchId: 'search-1' });
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect((tab as unknown as { emit: ReturnType<typeof vi.fn> }).emit.mock.calls).toEqual([['grid:search_state', { state: 'idle', searchId: 'search-1' }]]);
  });

  it('a cancel that arrives after the pairing calls its match off; one still in the queue only leaves it', async () => {
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const searchId = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), searchId);
    expect(state.callOffCancelledSearch).not.toHaveBeenCalled();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);

    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en', theme: 'european' });
    const paired = (await state.redis!.hGet('football_grid:mm:user', 'user-a'))!;
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en', theme: 'european' });
    expect(state.createMatch).toHaveBeenCalledOnce();
    await footballGridMatchmakingService.handleSearchCancel(io, socket('user-a'), paired);
    expect(state.callOffCancelledSearch.mock.calls).toEqual([[io, 'user-a', paired]]);
  });

  it('revalidates both users and refuses pairing when one joined a lobby', async () => {
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-a'), { locale: 'en' });
    state.lobbyConflictUserId = 'user-b';
    await footballGridMatchmakingService.handleSearchStart(io, socket('user-b'), { locale: 'en' });

    expect(state.createMatch).not.toHaveBeenCalled();
    expect((await state.redis!.zRange('football_grid:mm:queue', 0, 10))).toHaveLength(2);
  });

  it('expires a search at its original queue deadline instead of refreshing it forever', async () => {
    const expired = {
      searchId: '00000000-0000-4000-8000-000000000199',
      userId: 'expired-user',
      displayName: 'Expired',
      locale: 'en',
      queuedAt: Date.now() - 181_000,
      fallbackAt: Date.now() - 1_000,
    };
    await state.redis!.set(`football_grid:mm:search:${expired.searchId}`, JSON.stringify(expired));
    await state.redis!.hSet('football_grid:mm:user', expired.userId, expired.searchId);
    await state.redis!.zAdd('football_grid:mm:queue', [{ score: expired.queuedAt, value: expired.searchId }]);

    await footballGridMatchmakingService.handleFallbackTimer(io, expired.searchId, expired.userId);

    expect(await state.redis!.hGet('football_grid:mm:user', expired.userId)).toBeNull();
    expect(await state.redis!.get(`football_grid:mm:search:${expired.searchId}`)).toBeNull();
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(state.emitSessionState).toHaveBeenCalledWith(io, expired.userId);
  });

  it('recovers stale pairings under both user locks and restores only still-eligible humans', async () => {
    const now = Date.now() - 30_000;
    const searchA = {
      searchId: '00000000-0000-4000-8000-000000000101',
      userId: 'user-a',
      displayName: 'A',
      locale: 'en',
      queuedAt: now,
      fallbackAt: now,
    };
    const searchB = {
      searchId: '00000000-0000-4000-8000-000000000102',
      userId: 'user-b',
      displayName: 'B',
      locale: 'en',
      queuedAt: now,
      fallbackAt: now,
    };
    state.activeSessionUserId = 'user-b';
    state.stalePairings = [{
      pairingToken: 'pairing-token',
      userAId: 'user-a',
      userBId: 'user-b',
      opponentType: 'human',
      searchASnapshot: searchA,
      searchBSnapshot: searchB,
    }];

    await footballGridMatchmakingService.reconcileStalePairings(io);

    expect(state.withUserSessionLocks).toHaveBeenCalledWith(
      ['user-a', 'user-b'],
      expect.any(Function),
      { waitMs: 1_200 },
    );
    expect(state.markPairingFailed).toHaveBeenCalledWith(
      'pairing-token',
      'recovered_after_interrupted_pairing',
    );
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBe(searchA.searchId);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-b')).toBeNull();
  });

  it('does not put someone who sat down at an Auction meanwhile back in the queue', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.mayBeInAuction).mockImplementation(async (userId: string) => userId === 'user-a');
    const now = Date.now() - 30_000;
    const search = (userId: string) => ({ searchId: `00000000-0000-4000-8000-00000000020${userId === 'user-a' ? 1 : 2}`, userId, displayName: 'P', locale: 'en', queuedAt: now, fallbackAt: now });
    state.stalePairings = [{ pairingToken: 'pairing-token', userAId: 'user-a', userBId: 'user-b', opponentType: 'human', searchASnapshot: search('user-a'), searchBSnapshot: search('user-b') }];
    await footballGridMatchmakingService.reconcileStalePairings(io);
    vi.mocked(userSessionGuardService.mayBeInAuction).mockImplementation(async () => false);
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-a')).toBeNull();
    expect(await state.redis!.hGet('football_grid:mm:user', 'user-b')).toBe(search('user-b').searchId);
  });

  it('keeps pairing fences when recovery cannot acquire the user locks', async () => {
    const searchA = {
      searchId: '00000000-0000-4000-8000-000000000201',
      userId: 'user-a',
      displayName: 'A',
      locale: 'en',
      queuedAt: Date.now() - 95_000,
      fallbackAt: Date.now() - 90_000,
    };
    const searchB = {
      ...searchA,
      searchId: '00000000-0000-4000-8000-000000000202',
      userId: 'user-b',
      displayName: 'B',
    };
    state.stalePairings = [{
      pairingToken: 'pairing-token',
      userAId: 'user-a',
      userBId: 'user-b',
      opponentType: 'human',
      searchASnapshot: searchA,
      searchBSnapshot: searchB,
    }];
    await state.redis!.set('session:pairing:user:user-a', 'pairing-token');
    await state.redis!.set('session:pairing:user:user-b', 'pairing-token');
    state.withUserSessionLocks.mockResolvedValueOnce(null);

    await footballGridMatchmakingService.reconcileStalePairings(io);

    expect(state.markPairingFailed).not.toHaveBeenCalled();
    expect(await state.redis!.get('session:pairing:user:user-a')).toBe('pairing-token');
    expect(await state.redis!.get('session:pairing:user:user-b')).toBe('pairing-token');
  });
});
