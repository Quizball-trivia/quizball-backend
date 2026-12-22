import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  activeMatchByUser: new Map<string, string>(),
  experience: { finished: 0, wins: 0, losses: 0 },
  stalePairings: [] as Array<Record<string, unknown>>,
  markPairingFailed: vi.fn(),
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

const flags = vi.hoisted(() => ({ guestBotMatches: true, provisioning: true, rateLimited: false, delayMs: 0, rules: true }));
vi.mock('../../src/core/config.js', () => ({
  config: {
    GUEST_LOBBIES_RECONNECT_ENABLED: true,
    get GUEST_LOBBIES_PROVISIONING_ENABLED() { return flags.provisioning; },
    FOOTBALL_GRID_QUEUE_ENABLED: true,
    FOOTBALL_GRID_CONTENT_ENABLED: true,
    FOOTBALL_GRID_BOTS_ENABLED: true,
    FOOTBALL_GRID_BOT_FALLBACK_MS: 30_000,
    FOOTBALL_GRID_MM_SWEEP_MS: 750,
    FOOTBALL_GRID_BOT_MODEL_VERSION: 2,
    get FOOTBALL_GRID_RULES_ENABLED() { return flags.rules; },
    get GUEST_BOT_MATCHES_ENABLED() { return flags.guestBotMatches; },
    get GUEST_BOT_MATCH_DELAY_MIN_MS() { return flags.delayMs; },
    get GUEST_BOT_MATCH_DELAY_MAX_MS() { return flags.delayMs; },
  },
}));
vi.mock('../../src/modules/guest/guest-rate-limit.js', () => ({
  allowGuestOperation: vi.fn(async () => !flags.rateLimited),
}));
vi.mock('../../src/realtime/socket-auth.js', () => ({ socketIpBucket: () => 'ip-bucket' }));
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
    getActiveMatchIdForUser: vi.fn(async (userId: string) => state.activeMatchByUser.get(userId) ?? null),
    getPlayerExperience: vi.fn(async () => state.experience),
    countRecentPairingsForCandidates: vi.fn(async (_userId: string, opponentIds: string[]) =>
      new Map(opponentIds.map((opponentId) => [opponentId, 0]))),
    createPairing: (...args: unknown[]) => state.createPairing(...args),
    heartbeatPairing: (...args: unknown[]) => state.heartbeatPairing(...args),
    listStaleClaimedPairings: vi.fn(async () => state.stalePairings),
    markPairingFailed: (...args: unknown[]) => state.markPairingFailed(...args),
  },
  footballGridService: {
    createMatch: (...args: unknown[]) => state.createMatch(...args),
    getState: vi.fn(async (matchId: string) => ({ matchId, phase: 'active', players: [] })),
    resolveStaleMatchOnSearchStart: vi.fn(async () => 'resumable'),
  },
}));
vi.mock('../../src/realtime/services/football-grid-realtime.service.js', () => ({
  footballGridRealtimeService: { callOffCancelledSearch: vi.fn(async () => {}),
    emitMatchFound: (...args: unknown[]) => state.emitMatchFound(...args),
  },
}));
vi.mock('../../src/modules/ranked/ranked.service.js', () => ({
  rankedService: { ensureProfile: vi.fn() },
  needsPlacement: () => true,
  selectionTargetRpForHuman: () => 1900,
}));
const reservation = vi.hoisted(() => ({ abortLobby: vi.fn(async () => {}), transferInTx: vi.fn(async () => true) }));
vi.mock('../../src/modules/synthetic-bots/reservation.service.js', () => ({
  reservationService: { isEnabled: () => true, abortLobby: reservation.abortLobby, transferInTx: reservation.transferInTx },
}));
vi.mock('../../src/modules/synthetic-bots/synthetic-bot-selection.service.js', () => ({
  syntheticBotSelectionService: {
    selectAndReserve: vi.fn(async () => ({ bot: { user_id: 'bot-1', rp: 500, tier: 'Youth Prospect' }, reservation: { fence: 'fence-1' } })),
    recordRecentlyFaced: vi.fn(async () => {}),
  },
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

function socket(userId: string, isGuest = true) {
  return {
    id: `socket-${userId}`,
    connected: true,
    data: { user: { id: userId, nickname: userId, is_guest: isGuest } },
    emit: vi.fn(),
    handshake: { address: '127.0.0.1', headers: {} },
  } as never;
}
function emitted(target: never, event: string) {
  return (target as { emit: { mock: { calls: unknown[][] } } }).emit.mock.calls.filter(([name]) => name === event).map(([, payload]) => payload);
}

const io = {
  to: vi.fn(() => ({ emit: vi.fn() })),
  in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })),
} as never;


describe('footballGridMatchmakingService.handlePracticeBotStart (guest "Play now")', () => {
  beforeEach(() => {
    footballGridMatchmakingService.stopSweep();
    vi.clearAllMocks();
    flags.guestBotMatches = true;
    flags.provisioning = true;
    flags.rateLimited = false;
    flags.delayMs = 0;
    flags.rules = true;
    vi.useRealTimers();
    state.redis = new FakeRedis();
    state.lobbyConflictUserId = null;
    state.activeSessionUserId = null;
    state.activeMatchByUser = new Map();
    state.stalePairings = [];
    state.matchmakingLockAvailable = true;
    state.heartbeatPairing.mockResolvedValue(true);
    state.markPairingFailed.mockResolvedValue(true);
    state.createMatch.mockImplementation(async (input: { players: Array<{ userId: string }> }) => ({
      state: { matchId: 'grid-practice', players: input.players, phase: 'handoff', board: { boardId: 'board-1', boardVersion: 1 } },
      created: true,
    }));
    state.withUserSessionLocks.mockImplementation(async (_userIds, work) => work());
    state.emitSessionState.mockResolvedValue(undefined);
  });

  it('pairs a guest with a bot immediately without ever entering the queue', async () => {
    const guest = socket('guest-1');
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(state.createMatch).toHaveBeenCalledTimes(1);
    const input = state.createMatch.mock.calls[0][0] as { origin: string; players: Array<{ userId: string; isBot?: boolean }> };
    expect(input.players).toEqual([{ userId: 'guest-1', seat: 1 }, { userId: 'bot-1', seat: 2, isBot: true }]);
    expect(state.emitMatchFound).toHaveBeenCalledTimes(1);
    // Never queued: no user-map entry, nothing in the sorted set.
    expect(await state.redis!.hGet('football_grid:mm:user', 'guest-1')).toBeNull();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);
    expect(emitted(guest, 'grid:error')).toEqual([]);
  });

  it('refuses members — they play through matchmaking', async () => {
    const member = socket('member-1', false);
    await footballGridMatchmakingService.handlePracticeBotStart(io, member, { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(emitted(member, 'grid:error')).toEqual([expect.objectContaining({ code: 'GRID_PRACTICE_GUEST_ONLY' })]);
  });

  it('is a no-op behind the kill switch and under the rate limit', async () => {
    flags.guestBotMatches = false;
    const guest = socket('guest-2');
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(emitted(guest, 'grid:error')).toEqual([expect.objectContaining({ code: 'GRID_UNAVAILABLE' })]);

    flags.guestBotMatches = true;
    flags.provisioning = true;
    flags.rateLimited = true;
    const limited = socket('guest-3');
    await footballGridMatchmakingService.handlePracticeBotStart(io, limited, { locale: 'en', theme: 'european' });
    expect(emitted(limited, 'grid:error')).toEqual([expect.objectContaining({ code: 'GRID_RATE_LIMITED' })]);
    expect(state.createMatch).not.toHaveBeenCalled();
  });

  it('stands down when the guest already has a live session elsewhere, and says so', async () => {
    state.activeSessionUserId = 'guest-4';
    const guest = socket('guest-4');
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    expect(userSessionGuardService.emitBlocked).toHaveBeenCalledWith(guest, expect.objectContaining({ reason: 'ACTIVE_MATCH', operation: 'grid:practice_bot_start' }));
    expect(emitted(guest, 'grid:error')).toEqual([expect.objectContaining({ code: 'GRID_SEARCH_REFUSED' })]);
    const states = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
      .flatMap((r) => r.value.emit.mock.calls).filter(([event]) => event === 'grid:search_state').map(([, p]) => (p as { state: string }).state);
    expect(states).toEqual(['searching', 'idle']);
  });

  it('says so when another change holds the guest, instead of leaving the search on', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.withUserSessionLock).mockResolvedValueOnce(null);
    const guest = socket('guest-5');
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(emitted(guest, 'grid:error')).toEqual([expect.objectContaining({ code: 'GRID_QUEUE_UNAVAILABLE' })]);
  });

  it('starts no match for a guest who sat down at an Auction while the bot was being picked', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const free = { ok: true, snapshot: { activeMatchId: null, openLobbyIds: [], queueSearchId: null } };
    vi.mocked(userSessionGuardService.prepareForQueueJoin).mockResolvedValueOnce(free as never)
      .mockResolvedValueOnce({ ...free, ok: false, reason: 'ACTIVE_MATCH', message: 'You are already in an auction' } as never);
    await footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-6'), { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
  });

  it('waits a random while before pairing; a matching cancel during the wait leaves the guest idle', async () => {
    vi.useFakeTimers();
    flags.delayMs = 8_000;
    const guest = socket('guest-8');
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(10);
    const searching = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
      .flatMap((r) => r.value.emit.mock.calls).find(([event, p]) => event === 'grid:search_state' && (p as { state: string }).state === 'searching')?.[1] as { searchId: string; fallbackAt: string };
    expect(Date.parse(searching.fallbackAt) - Date.now()).toBeGreaterThanOrEqual(7_900);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(state.createMatch).not.toHaveBeenCalled();
    // A stale id (an older search) must not cancel this one.
    await footballGridMatchmakingService.handleSearchCancel(io, guest, 'older-search');
    await footballGridMatchmakingService.handleSearchCancel(io, guest, searching.searchId);
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(emitted(guest, 'grid:error')).toEqual([]);
  });

  it('pairs once the wait is over, and a newer start supersedes an older pending one', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const guest = socket('guest-9');
    const older = footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    const newer = footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(6_000);
    await Promise.all([older, newer]);
    expect(state.createMatch).toHaveBeenCalledTimes(1);
    expect(state.emitMatchFound).toHaveBeenCalledTimes(1);
  });

  it('a page that missed the cancel of its search does not stop the one started since', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const [stale, guest] = [socket('guest-12'), socket('guest-12')];
    await footballGridMatchmakingService.handleSearchCancel(io, guest, 'old-search');
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    await footballGridMatchmakingService.handlePracticeBotStart(io, stale, { locale: 'en', theme: 'european', resume: true, searchId: 'old-search' });
    expect(emitted(stale, 'grid:search_state')).toEqual([{ state: 'idle', searchId: 'old-search' }]);
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(state.createMatch).toHaveBeenCalledTimes(1);
  });

  it('a guest search cancelled through another server seats nobody', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-14'), { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    const { searchId } = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
      .flatMap((r) => r.value.emit.mock.calls).filter(([event, p]) => event === 'grid:search_state' && (p as { state: string }).state === 'searching').at(-1)![1] as { searchId: string };
    // What the other server leaves behind; this one's pending start knows nothing of it.
    await rememberCancelledSearch(searchId);
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(state.createMatch).not.toHaveBeenCalled();
  });

  it('nor one cancelled there while its opponent is being chosen', async () => {
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    const { footballGridRepo } = await import('../../src/modules/football-grid/index.js');
    const guest = socket('guest-16');
    vi.mocked(footballGridRepo.getPlayerExperience).mockImplementationOnce(async () => {
      const { searchId } = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
        .flatMap((r) => r.value.emit.mock.calls).filter(([event, p]) => event === 'grid:search_state' && (p as { state: string }).state === 'searching').at(-1)![1] as { searchId: string };
      await rememberCancelledSearch(searchId);
      return state.experience as never;
    });
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(emitted(guest, 'grid:error')).toEqual([]);
  });

  it('nor one cancelled there while that opponent is being booked, and its page is told', async () => {
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    const guest = socket('guest-17');
    const states = () => (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
      .flatMap((r) => r.value.emit.mock.calls).filter(([event]) => event === 'grid:search_state').map(([, p]) => p as { state: string; searchId: string });
    const before = states().length;
    state.createPairing.mockImplementationOnce(async () => {
      await rememberCancelledSearch(states().filter((p) => p.state === 'searching').at(-1)!.searchId);
    });
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(state.createMatch).not.toHaveBeenCalled();
    const mine = states().slice(before);
    expect(mine.at(-1)).toMatchObject({ state: 'idle', searchId: mine[0].searchId });
  });

  it('a guest search cancelled in another tab while a reloaded page asks for it is not started again', async () => {
    const { footballGridRepo } = await import('../../src/modules/football-grid/index.js');
    const tab = socket('guest-19');
    vi.mocked(footballGridRepo.getPlayerExperience).mockImplementationOnce(async () => {
      await footballGridMatchmakingService.handleSearchCancel(io, socket('guest-19'), '00000000-0000-4000-8000-0000000000a2');
      return state.experience as never;
    });
    await footballGridMatchmakingService.handlePracticeBotStart(io, tab, { locale: 'en', theme: 'european', resume: true });
    expect(state.createMatch).not.toHaveBeenCalled();
  });

  it('a restored guest search cancelled under its old id lets its page go', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const guest = socket('guest-18');
    const old = '00000000-0000-4000-8000-0000000000a1';
    const states = () => (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
      .flatMap((r) => r.value.emit.mock.calls).filter(([event]) => event === 'grid:search_state').map(([, p]) => p as { state: string; searchId: string });
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european', resume: true, searchId: old });
    await vi.advanceTimersByTimeAsync(1_000);
    const shown = states().at(-1)!;
    expect(shown.state).toBe('searching');
    await footballGridMatchmakingService.handleSearchCancel(io, socket('guest-18'), old);
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(states().at(-1)).toMatchObject({ state: 'idle', searchId: shown.searchId });
    vi.useRealTimers();
  });

  it('a restored guest search that is cancelled ends the one it came from too', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const [back, stale] = [socket('guest-13'), socket('guest-13')];
    const resume = { locale: 'en', theme: 'european', resume: true, searchId: 'lost-search' } as const;
    const restored = footballGridMatchmakingService.handlePracticeBotStart(io, back, resume);
    await vi.advanceTimersByTimeAsync(1_000);
    const { searchId } = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock.results
      .flatMap((r) => r.value.emit.mock.calls).filter(([event, p]) => event === 'grid:search_state' && (p as { state: string }).state === 'searching').at(-1)![1] as { searchId: string };
    await footballGridMatchmakingService.handleSearchCancel(io, back, searchId);
    await restored;
    await footballGridMatchmakingService.handlePracticeBotStart(io, stale, resume);
    expect(emitted(stale, 'grid:search_state')).toEqual([{ state: 'idle', searchId: 'lost-search' }]);
    expect(state.createMatch).not.toHaveBeenCalled();
  });

  it('keeps newcomer bot difficulty without offering four choices', async () => {
    const { syntheticBotSelectionService } = await import('../../src/modules/synthetic-bots/synthetic-bot-selection.service.js');
    state.experience = { finished: 0, wins: 0, losses: 0 };
    await footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-10'), { locale: 'en', theme: 'european' });
    expect(syntheticBotSelectionService.selectAndReserve).toHaveBeenLastCalledWith(expect.objectContaining({ targetRp: 450 }));
    expect(state.createMatch.mock.calls.at(-1)![0].settings).toBeUndefined();
    state.experience = { finished: 6, wins: 5, losses: 1 };
    await footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-11'), { locale: 'en', theme: 'european' });
    expect(syntheticBotSelectionService.selectAndReserve).toHaveBeenLastCalledWith(expect.objectContaining({ targetRp: 1850 }));
    expect(state.createMatch.mock.calls.at(-1)![0].settings).toBeUndefined();
  });

  it('borrows the nearest bot when none is in range; every bot plays at the ladder level', async () => {
    const { syntheticBotSelectionService } = await import('../../src/modules/synthetic-bots/synthetic-bot-selection.service.js');
    state.experience = { finished: 0, wins: 0, losses: 0 };
    vi.mocked(syntheticBotSelectionService.selectAndReserve).mockResolvedValueOnce({
      bot: { user_id: 'bot-strong', rp: 2500, tier: 'Starting11' },
      reservation: { fence: 'fence-2' },
      rpScope: 'out_of_band_fallback',
    } as never);
    await footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-13'), { locale: 'en', theme: 'european' });
    expect(syntheticBotSelectionService.selectAndReserve).toHaveBeenLastCalledWith(expect.objectContaining({ targetRp: 450, nearestOutOfBand: true }));
    expect(state.createMatch.mock.calls.at(-1)![0]).toMatchObject({ botTier: 'Youth Prospect', botRp: 2500 });

    vi.mocked(syntheticBotSelectionService.selectAndReserve).mockResolvedValueOnce({
      bot: { user_id: 'bot-near', rp: 700, tier: 'Reserve' },
      reservation: { fence: 'fence-3' },
      rpScope: 'in_band',
    } as never);
    await footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-14'), { locale: 'en', theme: 'european' });
    // Inside the band too: Grid's ladder, not the bot's ranked tier, sets how well it plays.
    expect(state.createMatch.mock.calls.at(-1)![0]).toMatchObject({ botTier: 'Youth Prospect', botRp: 700 });
  });

  it('re-delivers the match a concurrent start created during the wait instead of failing', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    state.emitMatchFound.mockResolvedValueOnce(true);
    const guest = socket('guest-7');
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    // The other tab (on another replica) seated the guest meanwhile.
    state.activeSessionUserId = 'guest-7';
    state.activeMatchByUser.set('guest-7', 'winner-match');
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(state.createMatch).not.toHaveBeenCalled();
    expect(state.emitMatchFound).toHaveBeenCalledWith(io, expect.objectContaining({ matchId: 'winner-match' }));
    expect(emitted(guest, 'grid:error')).toEqual([]);
  });

  it('re-delivers that match as it is: one still on its opening screens is not called off', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const { footballGridService } = await import('../../src/modules/football-grid/index.js');
    vi.mocked(footballGridService.resolveStaleMatchOnSearchStart).mockClear();
    vi.mocked(footballGridService.getState).mockResolvedValueOnce({ matchId: 'winner-match', phase: 'handoff', players: [] } as never);
    state.emitMatchFound.mockResolvedValueOnce(true);
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, socket('guest-21'), { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    state.activeSessionUserId = 'guest-21';
    state.activeMatchByUser.set('guest-21', 'winner-match');
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(state.emitMatchFound).toHaveBeenCalledWith(io, expect.objectContaining({ matchId: 'winner-match' }));
    expect(footballGridService.resolveStaleMatchOnSearchStart).not.toHaveBeenCalled();
  });

  it('the tab that was searching closed: a tab still showing that search is told it is over', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const guest = socket('guest-22') as never as { connected: boolean };
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest as never, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    guest.connected = false;
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(state.createMatch).not.toHaveBeenCalled();
    const calls = (io as { to: { mock: { calls: unknown[][]; results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock;
    const said = calls.results.flatMap((r, i) => r.value.emit.mock.calls.map(([event, p]) => [calls.calls[i][0], event, (p as { state?: string; code?: string }).state ?? (p as { code?: string }).code]));
    expect(said.slice(-2)).toEqual([['user:guest-22', 'grid:search_state', 'idle'], ['user:guest-22', 'grid:error', 'GRID_QUEUE_UNAVAILABLE']]);
  });

  it('but not when the guest already searches again from a page on another server', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const guest = socket('guest-23') as never as { connected: boolean };
    (io as { to: { mockClear: () => void } }).to.mockClear();
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest as never, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    guest.connected = false;
    // The reloaded page, on another server.
    state.redis!.strings.set('practice:starting:grid:guest-23', 'its-search');
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    const calls = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock;
    expect(calls.results.flatMap((r) => r.value.emit.mock.calls.map(([event]) => event))).not.toContain('grid:error');
    expect(state.redis!.strings.get('practice:starting:grid:guest-23')).toBe('its-search');
  });

  it('nor when that page is on its board already', async () => {
    vi.useFakeTimers();
    flags.delayMs = 5_000;
    const guest = socket('guest-24') as never as { connected: boolean };
    (io as { to: { mockClear: () => void } }).to.mockClear();
    const run = footballGridMatchmakingService.handlePracticeBotStart(io, guest as never, { locale: 'en', theme: 'european' });
    await vi.advanceTimersByTimeAsync(1_000);
    guest.connected = false;
    state.activeMatchByUser.set('guest-24', 'its-board');
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    const calls = (io as { to: { mock: { results: Array<{ value: { emit: { mock: { calls: unknown[][] } } } }> } } }).to.mock;
    expect(calls.results.flatMap((r) => r.value.emit.mock.calls.map(([event]) => event))).not.toContain('grid:error');
  });

  it('leaves the guest idle (never queued) when the bot match cannot be created', async () => {
    state.createMatch.mockRejectedValueOnce(new Error('boom'));
    const guest = socket('guest-5');
    await footballGridMatchmakingService.handlePracticeBotStart(io, guest, { locale: 'en', theme: 'european' });
    expect(reservation.abortLobby).toHaveBeenCalled();
    expect(await state.redis!.hGet('football_grid:mm:user', 'guest-5')).toBeNull();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);
    expect(emitted(guest, 'grid:error')).toEqual([expect.objectContaining({ code: 'GRID_BOT_UNAVAILABLE' })]);
  });

  it('never restores a practice search into the human queue during stale-pairing recovery', async () => {
    state.stalePairings = [{
      pairingToken: 'stale-practice',
      opponentType: 'bot',
      userAId: 'guest-6',
      userBId: 'bot-1',
      searchASnapshot: {
        searchId: 'search-practice', userId: 'guest-6', displayName: 'guest-6', locale: 'en', theme: 'european',
        queuedAt: Date.now(), fallbackAt: Date.now(), practice: true,
      },
      searchBSnapshot: null,
    }];
    await footballGridMatchmakingService.reconcileStalePairings(io);
    expect(state.markPairingFailed).toHaveBeenCalledWith('stale-practice', 'recovered_after_interrupted_pairing');
    expect(await state.redis!.hGet('football_grid:mm:user', 'guest-6')).toBeNull();
    expect(await state.redis!.zRange('football_grid:mm:queue', 0, 10)).toEqual([]);
  });
});
