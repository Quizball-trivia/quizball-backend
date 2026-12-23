import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import '../setup.js';

type FakeSocket = {
  id: string;
  data: {
    user: {
      id: string;
      nickname: string | null;
    };
    matchId?: string;
    lobbyId?: string;
    legacyClient?: boolean;
  };
  emit: Mock;
};

class FakeRedis {
  isOpen = true;
  hashes = new Map<string, Record<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  strings = new Map<string, string>();
  sets = new Map<string, Set<string>>();

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.strings.get(key) ?? null);
  }

  set(key: string, value: string, _options?: { NX?: boolean; PX?: number }): Promise<string | null> {
    if (_options?.NX && this.strings.has(key)) return Promise.resolve(null);
    this.strings.set(key, value);
    return Promise.resolve('OK');
  }

  incr(key: string): Promise<number> {
    const next = Number(this.strings.get(key) ?? 0) + 1;
    this.strings.set(key, String(next));
    return Promise.resolve(next);
  }

  sAdd(key: string, value: string): Promise<number> {
    const set = this.sets.get(key) ?? new Set<string>();
    const had = set.has(value);
    set.add(value);
    this.sets.set(key, set);
    return Promise.resolve(had ? 0 : 1);
  }

  hGet(key: string, field: string): Promise<string | null> {
    return Promise.resolve(this.hashes.get(key)?.[field] ?? null);
  }

  hSet(key: string, fieldOrValues: string | Record<string, string>, value?: string): Promise<number> {
    const hash = this.hashes.get(key) ?? {};
    if (typeof fieldOrValues === 'string') {
      hash[fieldOrValues] = value ?? '';
    } else {
      Object.assign(hash, fieldOrValues);
    }
    this.hashes.set(key, hash);
    return Promise.resolve(1);
  }

  hGetAll(key: string): Promise<Record<string, string>> {
    return Promise.resolve({ ...(this.hashes.get(key) ?? {}) });
  }

  hDel(key: string, fields: string | string[]): Promise<number> {
    const hash = this.hashes.get(key) ?? {};
    const list = Array.isArray(fields) ? fields : [fields];
    let count = 0;
    for (const field of list) {
      if (field in hash) count += 1;
      delete hash[field];
    }
    this.hashes.set(key, hash);
    return Promise.resolve(count);
  }

  zAdd(key: string, entry: { score: number; value: string }): Promise<number> {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    zset.set(entry.value, entry.score);
    this.zsets.set(key, zset);
    return Promise.resolve(1);
  }

  zRange(key: string, _start: number, _stop: number): Promise<string[]> {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    return Promise.resolve(
      [...zset.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([value]) => value)
    );
  }

  zRem(key: string, values: string | string[]): Promise<number> {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    const list = Array.isArray(values) ? values : [values];
    let count = 0;
    for (const value of list) {
      if (zset.delete(value)) count += 1;
    }
    this.zsets.set(key, zset);
    return Promise.resolve(count);
  }

  zCard(key: string): Promise<number> {
    return Promise.resolve(this.zsets.get(key)?.size ?? 0);
  }

  zRangeByScore(
    key: string,
    min: number,
    max: number,
    options?: { LIMIT?: { offset: number; count: number } },
  ): Promise<string[]> {
    const values = [...(this.zsets.get(key) ?? new Map<string, number>()).entries()]
      .filter(([, score]) => score >= min && score <= max)
      .sort((a, b) => a[1] - b[1])
      .map(([value]) => value);
    const offset = options?.LIMIT?.offset ?? 0;
    const count = options?.LIMIT?.count ?? values.length;
    return Promise.resolve(values.slice(offset, offset + count));
  }

  expire(_key: string, _seconds: number): Promise<boolean> {
    return Promise.resolve(true);
  }

  del(keys: string | string[]): Promise<number> {
    const list = Array.isArray(keys) ? keys : [keys];
    let count = 0;
    for (const key of list) {
      if (this.strings.delete(key)) count += 1;
      if (this.hashes.delete(key)) count += 1;
      if (this.zsets.delete(key)) count += 1;
      if (this.sets.delete(key)) count += 1;
    }
    return Promise.resolve(count);
  }

  multi() {
    const ops: Array<() => Promise<unknown>> = [];
    const chain = {
      hSet: (key: string, fieldOrValues: string | Record<string, string>, value?: string) => {
        ops.push(() => this.hSet(key, fieldOrValues, value));
        return chain;
      },
      hDel: (key: string, fields: string | string[]) => {
        ops.push(() => this.hDel(key, fields));
        return chain;
      },
      expire: (key: string, seconds: number) => {
        ops.push(() => this.expire(key, seconds));
        return chain;
      },
      zAdd: (key: string, entry: { score: number; value: string }) => {
        ops.push(() => this.zAdd(key, entry));
        return chain;
      },
      zRem: (key: string, values: string | string[]) => {
        ops.push(() => this.zRem(key, values));
        return chain;
      },
      exec: async () => {
        for (const op of ops) await op();
        return [];
      },
    };
    return chain;
  }
}

const redisMock = vi.hoisted(() => ({
  client: null as FakeRedis | null,
}));

const lockMock = vi.hoisted(() => ({
  acquireLock: vi.fn(async () => ({ acquired: true, token: 'lock-token' })),
  releaseLock: vi.fn(async () => undefined),
}));

const timerMock = vi.hoisted(() => ({
  scheduleRealtimeTimer: vi.fn(),
  cancelRealtimeTimer: vi.fn(),
}));

const startMatchMock = vi.hoisted(() => ({
  startAuctionMatchForHumans: vi.fn(async (
    io: { to: (room: string) => { emit: (event: string, payload?: unknown) => void } },
    input: { formation?: string; humanPlayers: Array<{ userId: string; displayName: string }> },
    options?: {
      beforeStartEvents?: (match: {
        matchId: string;
        formation: string;
        seats: Array<{ seatId: string; displayName: string; isBot: boolean }>;
      }) => void;
    },
  ) => {
    const botCount = 3 - input.humanPlayers.length;
    const match = {
      matchId: 'match-found',
      formation: input.formation ?? '2-2-2',
      seats: [
        ...input.humanPlayers.map((player, index) => ({
          seatId: `seat-human-${index + 1}`,
          displayName: player.displayName,
          isBot: false,
        })),
        ...Array.from({ length: botCount }, (_, index) => ({
          seatId: `seat-bot-${index + 1}`,
          displayName: `Smart Bot ${index + 1}`,
          isBot: true,
        })),
      ],
    };
    options?.beforeStartEvents?.(match);
    io.to(`match:${match.matchId}`).emit('auction:match_started', { matchId: match.matchId });
    return match;
  }),
  rejoinAuctionMatch: vi.fn(async () => true),
}));

const sessionGuardMock = vi.hoisted(() => ({
  userSessionGuardService: {
    runWithUserTransitionLock: vi.fn(async (_io: unknown, _socket: unknown, work: () => Promise<void>) => {
      await work();
      return true;
    }),
    resolveState: vi.fn(async () => ({
      state: 'IDLE',
      activeMatchId: null,
      waitingLobbyId: null,
      primaryLobbyStatus: null,
      queueSearchId: null,
      openLobbyIds: [],
      resolvedAt: '2026-06-20T10:00:00.000Z',
    })),
    resolveStates: vi.fn(async (userIds: string[]) => new Map(userIds.map((userId) => [userId, {
      state: 'IDLE',
      activeMatchId: null,
      waitingLobbyId: null,
      queueSearchId: null,
      openLobbyIds: [],
      resolvedAt: '2026-06-20T10:00:00.000Z',
    }]))),
    prepareForQueueJoin: vi.fn(async () => ({
      ok: true,
      snapshot: {
        state: 'IDLE',
        activeMatchId: null,
        waitingLobbyId: null,
        primaryLobbyStatus: null,
        queueSearchId: null,
        openLobbyIds: [],
        resolvedAt: '2026-06-20T10:00:00.000Z',
      },
    })),
    emitAuctionSearchEnded: vi.fn(),
    renewActivityFences: vi.fn(async () => true),
    releaseActivityFences: vi.fn(async (userIds: string[], fenceToken: string) => {
      for (const userId of userIds) {
        const key = `session:pairing:user:${userId}`;
        if (redisMock.client?.strings.get(key) === fenceToken) {
          redisMock.client.strings.delete(key);
        }
      }
    }),
    emitBlocked: vi.fn(),
  },
}));

const contentServiceMock = vi.hoisted(() => ({
  assertPublishedAuctionContentAvailable: vi.fn(),
  resolveContentLocale: vi.fn(async (locale: string) => locale),
  playableContentLocale: vi.fn(async (locale: string) => locale),
  isOptionalContentLocale: vi.fn((locale: string) => locale === 'ru' || locale === 'pt'),
  forgetContentLocale: vi.fn(),
}));

const rankMock = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/auction/v2/auction2.rank.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/auction/v2/auction2.rank.js')>()),
  auctionRankedOn: () => rankMock.on,
}));
const pickMock = vi.hoisted(() => ({ elo: new Map<string, number>() }));
vi.mock('../../src/modules/matchmaking/opponent-pick.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/matchmaking/opponent-pick.js')>()),
  closestTable: async (waiting: Array<{ userId: string }>, seats: number, _game: string, anchor = waiting[0]) => {
    const gap = (w: { userId: string }) => Math.abs(pickMock.elo.get(w.userId)! - pickMock.elo.get(anchor.userId)!);
    return [anchor, ...waiting.filter((w) => w !== anchor).sort((a, b) => gap(a) - gap(b)).slice(0, seats - 1)];
  },
}));
vi.mock('../../src/modules/auction/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/auction/index.js')>();
  return {
    ...actual,
    auctionContentService: contentServiceMock,
  };
});

// The release kill switch defaults OFF; these tests exercise the enabled
// matchmaking path. The disabled path has its own test below.
// This fixture supplies the three-seat content pool and a queue-only fake Redis.
vi.mock('../../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/config.js')>();
  return { ...actual, config: { ...actual.config, AUCTION_ENABLED: true, AUCTION_V2_ENABLED: false } };
});

vi.mock('../../src/realtime/redis.js', () => ({
  getRedisClient: () => redisMock.client,
}));

vi.mock('../../src/realtime/locks.js', () => ({
  acquireLock: lockMock.acquireLock,
  releaseLock: lockMock.releaseLock,
}));

vi.mock('../../src/realtime/realtime-timer-scheduler.js', () => ({
  scheduleRealtimeTimer: timerMock.scheduleRealtimeTimer,
  cancelRealtimeTimer: timerMock.cancelRealtimeTimer,
}));

vi.mock('../../src/realtime/services/auction-realtime.service.js', () => ({
  startAuctionMatchForHumans: startMatchMock.startAuctionMatchForHumans,
  rejoinAuctionMatch: startMatchMock.rejoinAuctionMatch,
}));

const roomSeatMock = vi.hoisted(() => ({ liveMatchForUser: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('../../src/modules/room/room.repo.js', () => ({ roomRepo: roomSeatMock }));

const start2Mock = vi.hoisted(() => vi.fn(async (_io: unknown, input: { humanPlayers: Array<{ userId: string; displayName: string }> }) => ({
  matchId: 'match-v2', formation: '2-2-2', seats: input.humanPlayers.map((player, index) => ({ seatId: `seat-${index}`, displayName: player.displayName, isBot: false })),
})));
vi.mock('../../src/realtime/services/auction2-realtime.service.js', () => ({ startAuction2MatchForHumans: start2Mock, syncAuction2Socket: vi.fn(async () => false) }));

vi.mock('../../src/realtime/services/user-session-guard.service.js', () => ({
  userSessionGuardService: sessionGuardMock.userSessionGuardService,
}));

import { auctionMatchmakingService } from '../../src/realtime/services/auction-matchmaking.service.js';
import { config } from '../../src/core/config.js';
import { auction2ContentService } from '../../src/modules/auction/v2/auction2-content.service.js';
import { anyLegacyAuctionClient } from '../../src/realtime/services/auction-mode.js';
import { AuctionContentUnavailableError } from '../../src/modules/auction/index.js';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

function socket(userId: string, nickname = userId): FakeSocket {
  return {
    id: `socket-${userId}`,
    data: {
      user: {
        id: userId,
        nickname,
      },
    },
    emit: vi.fn(),
  };
}

function createIo() {
  const roomEmit = vi.fn();
  const roomSockets = new Map<string, FakeSocket[]>();
  const to = vi.fn((room: string) => ({
    emit: (event: string, payload?: unknown) => roomEmit(room, event, payload),
  }));
  const inFn = vi.fn((room: string) => ({
    socketsJoin: vi.fn(async (_targetRoom: string) => undefined),
    fetchSockets: vi.fn(async () => roomSockets.get(room) ?? []),
  }));
  return {
    io: { to, in: inFn } as unknown as QuizballServer,
    roomEmit,
    roomSockets,
  };
}

function scheduledSearchIds(): string[] {
  return timerMock.scheduleRealtimeTimer.mock.calls
    .filter(([kind]) => kind === 'auction_matchmaking_fill')
    .map(([, , , payload]) => (payload as { searchId: string }).searchId);
}

describe('auctionMatchmakingService', () => {
  beforeEach(() => {
    auctionMatchmakingService.stop();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:00:00.000Z'));
    redisMock.client = new FakeRedis();
    vi.clearAllMocks();
    lockMock.acquireLock.mockResolvedValue({ acquired: true, token: 'lock-token' });
    lockMock.releaseLock.mockResolvedValue(undefined);
    contentServiceMock.assertPublishedAuctionContentAvailable.mockResolvedValue(undefined);
    contentServiceMock.resolveContentLocale.mockReset().mockImplementation(async (locale: string) => locale);
    contentServiceMock.playableContentLocale.mockReset().mockImplementation(async (locale: string) => locale);
  });

  afterEach(() => {
    auctionMatchmakingService.stop();
    vi.useRealTimers();
  });

  it('rejects a disconnected Redis queue without starting an unclaimed bot match', async () => {
    const { io } = createIo();
    const player = socket('u1', 'One');
    redisMock.client = null;
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'auction_queue_unavailable' }));
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('starts a 3-human auction match immediately without ranked side effects', async () => {
    const { io, roomEmit } = createIo();

    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u3', 'Three'), { locale: 'en' });
    await vi.advanceTimersByTimeAsync(0);

    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(1);
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledWith(
      io,
      expect.objectContaining({
        locale: 'en',
        humanPlayers: [
          { userId: 'u1', displayName: 'One' },
          { userId: 'u2', displayName: 'Two' },
          { userId: 'u3', displayName: 'Three' },
        ],
      }),
      expect.objectContaining({ claimKey: expect.stringMatching(/^auction:mm:claim:/), beforeStartEvents: expect.any(Function) }),
    );
    expect(roomEmit).toHaveBeenCalledWith(
      'user:u1',
      'auction:match_found',
      expect.objectContaining({
        humanUserIds: ['u1', 'u2', 'u3'],
        botCount: 0,
        serverNow: '2026-06-20T10:00:00.000Z',
        lineupEndsAt: '2026-06-20T10:00:02.500Z',
        showdownEndsAt: '2026-06-20T10:00:05.500Z',
        countdownEndsAt: '2026-06-20T10:00:08.500Z',
      })
    );
    const foundCall = roomEmit.mock.calls.findIndex(
      ([room, event]) => room === 'user:u1' && event === 'auction:match_found',
    );
    const startedCall = roomEmit.mock.calls.findIndex(
      ([room, event]) => room === 'match:match-found' && event === 'auction:match_started',
    );
    expect(foundCall).toBeGreaterThanOrEqual(0);
    expect(startedCall).toBeGreaterThan(foundCall);
    expect(lockMock.releaseLock.mock.invocationCallOrder[0]).toBeLessThan(
      startMatchMock.startAuctionMatchForHumans.mock.invocationCallOrder[0],
    );
  });

  it('uses the durable claim token as the idempotent match id', async () => {
    const { io } = createIo();

    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u3'), { locale: 'en' });
    await vi.advanceTimersByTimeAsync(0);

    const options = startMatchMock.startAuctionMatchForHumans.mock.calls[0]?.[2] as {
      context?: { createId?: (kind: 'match' | 'round' | 'bot-seat') => string };
    };
    const matchId = options.context?.createId?.('match');
    expect(matchId).toMatch(/^[0-9a-f-]{36}$/);
    expect([...redisMock.client!.hashes.values()]).toContainEqual(expect.objectContaining({
      status: 'completed',
      matchId,
    }));
  });

  it('retries claim ownership validation after matchmaking lock contention', async () => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });

    let contendedAttempts = 0;
    lockMock.releaseLock.mockImplementationOnce(async () => {
      contendedAttempts = 12;
    });
    lockMock.acquireLock.mockImplementation(async () => {
      if (contendedAttempts > 0) {
        contendedAttempts -= 1;
        return { acquired: false, token: null };
      }
      return { acquired: true, token: 'lock-token' };
    });

    await auctionMatchmakingService.handleSearchStart(io, socket('u3'), { locale: 'en' });
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_100);
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(1);
  });

  it('does not create a search when a pairing fence appears before the queue lock', async () => {
    const { io } = createIo();
    sessionGuardMock.userSessionGuardService.prepareForQueueJoin.mockImplementationOnce(async () => {
      redisMock.client!.strings.set('session:pairing:user:u1', 'claim-in-flight');
      return {
        ok: true,
        snapshot: {
          state: 'IDLE',
          activeMatchId: null,
          waitingLobbyId: null,
          queueSearchId: null,
          openLobbyIds: [],
          resolvedAt: '2026-06-20T10:00:00.000Z',
        },
      };
    });

    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });

    expect(redisMock.client!.hashes.get('auction:mm:user')?.u1).toBeUndefined();
    expect(timerMock.scheduleRealtimeTimer).not.toHaveBeenCalled();
    expect(sessionGuardMock.userSessionGuardService.emitBlocked).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        reason: 'ACTIVE_MATCH',
        message: 'Your match is starting',
        operation: 'auction:search_start',
        matchStarting: true,
      }),
    );
  });

  it('a search that another change held up says so on auction:error too', async () => {
    const { io } = createIo();
    sessionGuardMock.userSessionGuardService.runWithUserTransitionLock.mockResolvedValueOnce(false);
    const player = socket('u1');
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'auction_queue_unavailable' }));
  });

  it.each([[undefined, false], [true, true]])('a start with resume=%s keeps a waiting room: %s', async (resume, kept) => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en', ...(resume ? { resume } : {}) });
    expect(sessionGuardMock.userSessionGuardService.prepareForQueueJoin).toHaveBeenLastCalledWith(io, 'u1', 'auction', { preserveWaitingLobbies: kept });
  });

  it('a search refused while its own match is being set up does not send the screen away', async () => {
    const { io } = createIo();
    sessionGuardMock.userSessionGuardService.prepareForQueueJoin.mockResolvedValueOnce({ ok: false, reason: 'ACTIVE_MATCH', matchStarting: true, message: 'no', snapshot: { waitingLobbyId: null, activeMatchId: null } } as never);
    const player = socket('u1');
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', { code: 'auction_search_blocked', message: 'no' });
    expect(sessionGuardMock.userSessionGuardService.emitBlocked).toHaveBeenCalledWith(player, expect.objectContaining({ matchStarting: true }));
  });

  it.each([
    ['a waiting room', { reason: 'ACTIVE_MATCH', snapshot: { waitingLobbyId: 'r', primaryLobbyStatus: 'waiting', activeMatchId: null } }, { code: 'auction_search_blocked', meta: { reason: 'lobby' } }],
    ['a room whose game is running', { reason: 'ACTIVE_MATCH', snapshot: { waitingLobbyId: 'r', primaryLobbyStatus: 'active', activeMatchId: null } }, { code: 'auction_search_blocked', meta: { reason: 'match' } }],
    ['a check that failed', { reason: 'QUEUE_UNAVAILABLE', snapshot: { waitingLobbyId: null, activeMatchId: null } }, { code: 'auction_queue_unavailable' }],
  ])('a search refused over %s says so on auction:error too, which is all older clients read', async (_name, refusal, said) => {
    const { io } = createIo();
    sessionGuardMock.userSessionGuardService.prepareForQueueJoin.mockResolvedValueOnce({ ok: false, message: 'no', ...refusal } as never);
    const player = socket('u1');
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining(said));
    expect(sessionGuardMock.userSessionGuardService.emitBlocked).toHaveBeenCalledWith(player, expect.objectContaining({ operation: 'auction:search_start', reason: refusal.reason }));
  });

  it('clears a stale active index when the locked rejoin race loses the match', async () => {
    const { io } = createIo();
    sessionGuardMock.userSessionGuardService.prepareForQueueJoin.mockImplementationOnce(async () => {
      redisMock.client!.strings.set('auction:user:u1:match', 'vanished-match');
      redisMock.client!.strings.set('auction:match:vanished-match', JSON.stringify({
        matchId: 'vanished-match',
        version: 1,
        phase: 'bidding',
        seats: [{ seatId: 'seat-u1', userId: 'u1', displayName: 'One', isBot: false }],
      }));
      return {
        ok: true,
        snapshot: {
          state: 'IDLE', activeMatchId: null, waitingLobbyId: null, queueSearchId: null,
          openLobbyIds: [], resolvedAt: '2026-06-20T10:00:00.000Z',
        },
      };
    });
    startMatchMock.rejoinAuctionMatch.mockResolvedValueOnce(false);

    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });

    expect(startMatchMock.rejoinAuctionMatch).toHaveBeenCalledWith(
      io,
      expect.anything(),
      'vanished-match',
    );
    expect(redisMock.client!.strings.has('auction:user:u1:match')).toBe(false);
    expect(timerMock.scheduleRealtimeTimer).toHaveBeenCalledTimes(1);
  });

  it('matches two humans across locales, then immediately seats a named bot on the fill tick', async () => {
    const { io, roomEmit } = createIo();

    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'ka' });
    const searchId = scheduledSearchIds()[0];

    expect(roomEmit).toHaveBeenCalledWith(
      'user:u2',
      'auction:search_status',
      expect.objectContaining({
        locale: 'ka',
        queuedUserCount: 2,
        seatsNeeded: 1,
        queuedPlayers: [
          { userId: 'u1', displayName: 'One' },
          { userId: 'u2', displayName: 'Two' },
        ],
        botCount: 0,
      })
    );
    // The first browser receives the same roster update even when the second
    // join lands on another application replica.
    expect(roomEmit).toHaveBeenCalledWith(
      'user:u1',
      'auction:search_status',
      expect.objectContaining({
        locale: 'en',
        queuedUserCount: 2,
        queuedPlayers: [
          { userId: 'u1', displayName: 'One' },
          { userId: 'u2', displayName: 'Two' },
        ],
      }),
    );

    // One bot completes the table, so start immediately. This avoids exposing
    // an anonymous staged-bot label while the real smart bot is being selected.
    // (The bot fallback delay is randomized 5-18s now — jump past the max.)
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
    await auctionMatchmakingService.runFillTimer(io, {
      kind: 'auction_matchmaking_fill',
      searchId,
    });

    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledWith(
      io,
      expect.objectContaining({
        locale: 'en',
        humanPlayers: [
          { userId: 'u1', displayName: 'One' },
          { userId: 'u2', displayName: 'Two' },
        ],
      }),
      expect.objectContaining({ beforeStartEvents: expect.any(Function) }),
    );
    expect(roomEmit).toHaveBeenCalledWith(
      'user:u2',
      'auction:match_found',
      expect.objectContaining({
        humanUserIds: ['u1', 'u2'],
        botCount: 1,
        // Bots now carry a randomized lineup join delay (staggered arrivals).
        botPlayers: [{ seatId: 'seat-bot-1', displayName: 'Smart Bot 1', joinDelayMs: expect.any(Number) }],
        locale: 'en',
      })
    );
  });

  it('a table is never made with someone whose Tic Tac Toe series went on to its next board meanwhile', async () => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    const free = sessionGuardMock.userSessionGuardService.resolveStates.getMockImplementation()!;
    sessionGuardMock.userSessionGuardService.resolveStates.mockImplementation(async (ids: string[]) => {
      const states = await free(ids) as Map<string, { state: string; activeMatchId: string | null }>;
      if (states.has('u2')) Object.assign(states.get('u2')!, { state: 'IN_ACTIVE_MATCH', activeMatchId: 'board-2' });
      return states as never;
    });
    try {
      vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
      await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId });
      const seated = startMatchMock.startAuctionMatchForHumans.mock.calls.flatMap((call) => (call[1] as { humanPlayers: Array<{ userId: string }> }).humanPlayers.map((p) => p.userId));
      expect(seated).toEqual(['u1']);
      expect(redisMock.client!.hashes.get('auction:mm:user')?.u2).toBeUndefined();
      expect(sessionGuardMock.userSessionGuardService.emitAuctionSearchEnded).toHaveBeenCalledWith(io, 'u2', expect.any(String), expect.objectContaining({ activeMatchId: 'board-2' }));
    } finally {
      sessionGuardMock.userSessionGuardService.resolveStates.mockImplementation(free);
    }
  });

  it('no table is made while nobody can say who is already playing; the search waits and is tried again', async () => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
    const before = scheduledSearchIds().length;
    sessionGuardMock.userSessionGuardService.resolveStates.mockRejectedValueOnce(new Error('db blip'));
    const renewed = vi.spyOn(redisMock.client!, 'expire');
    await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId });
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
    expect(redisMock.client!.hashes.get('auction:mm:user')?.u1).toBe(searchId);
    expect(scheduledSearchIds().length).toBe(before + 1);
    // However long that lasts, the search does not expire under the player.
    expect(renewed).toHaveBeenCalledWith(`auction:mm:search:${searchId}`, 120);
    renewed.mockRestore();
    vi.setSystemTime(new Date('2026-06-20T10:00:23.000Z'));
    await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId });
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(1);
  });

  it.each([['long ago', 0], ['a moment ago', 17]])('someone who leaves the queue (joined %s) while the table is checked neither comes back nor strands the other', async (_when, joinedAt) => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    vi.setSystemTime(new Date(Date.parse('2026-06-20T10:00:00.000Z') + joinedAt * 1000));
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });
    const other = redisMock.client!.hashes.get('auction:mm:user')!.u2;
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
    const free = sessionGuardMock.userSessionGuardService.resolveStates.getMockImplementation()!;
    // As the session guard cancels it: without the Auction lock.
    sessionGuardMock.userSessionGuardService.resolveStates.mockImplementationOnce(async (ids: string[]) => {
      await redisMock.client!.zRem('auction:mm:queue', other);
      await redisMock.client!.hDel('auction:mm:user', 'u2');
      await redisMock.client!.del(`auction:mm:search:${other}`);
      return free(ids);
    });
    await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId });
    expect(redisMock.client!.hashes.get('auction:mm:user')?.u2).toBeUndefined();
    const seated = startMatchMock.startAuctionMatchForHumans.mock.calls.flatMap((call) => (call[1] as { humanPlayers: Array<{ userId: string }> }).humanPlayers.map((p) => p.userId));
    expect(seated).toEqual(['u1']);
  });

  it('a player who leaves the queue while the claim takes its locks is not seated', async () => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });
    const other = redisMock.client!.hashes.get('auction:mm:user')!.u2;
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
    const set = redisMock.client!.set.bind(redisMock.client);
    const locking = vi.spyOn(redisMock.client!, 'set').mockImplementation(async (...args: Parameters<typeof set>) => {
      if (String(args[0]).includes('u2')) {
        await redisMock.client!.zRem('auction:mm:queue', other);
        await redisMock.client!.hDel('auction:mm:user', 'u2');
        await redisMock.client!.del(`auction:mm:search:${other}`);
      }
      return set(...args);
    });
    await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId });
    locking.mockRestore();
    const seated = startMatchMock.startAuctionMatchForHumans.mock.calls.flatMap((call) => (call[1] as { humanPlayers: Array<{ userId: string }> }).humanPlayers.map((p) => p.userId));
    expect(seated).toEqual([]);
    expect(redisMock.client!.hashes.get('auction:mm:user')?.u1).toBe(searchId);
  });

  it('a claim that fails is tried again: nobody waits without a timer', async () => {
    const { io } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
    const before = scheduledSearchIds().length;
    const set = redisMock.client!.set.bind(redisMock.client);
    const fenced = vi.spyOn(redisMock.client!, 'set').mockImplementation(async (...args: Parameters<typeof set>) => (String(args[0]).includes('u1') ? null as never : set(...args)));
    await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId });
    fenced.mockRestore();
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
    expect(scheduledSearchIds().length).toBe(before + 1);
  });

  it.each(['auction:user:u1:match', 'auction2:user:u1:match', 'auction:match:live-1'])('a failed read of %s costs nobody the way back to their table', async (key) => {
    const { io } = createIo();
    redisMock.client!.strings.set('auction:user:u1:match', 'live-1');
    redisMock.client!.strings.set('auction:match:live-1', JSON.stringify({ matchId: 'live-1', version: 1, phase: 'bidding', seats: [{ seatId: 's1', userId: 'u1', displayName: 'One', isBot: false }] }));
    const get = redisMock.client!.get.bind(redisMock.client);
    const failing = vi.spyOn(redisMock.client!, 'get').mockImplementation(async (asked: string) => { if (asked === key) throw new Error('redis blip'); return get(asked); });
    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' }).catch(() => undefined);
    failing.mockRestore();
    expect(redisMock.client!.strings.get('auction:user:u1:match')).toBe('live-1');
    expect(redisMock.client!.hashes.get('auction:mm:user')?.u1).toBeUndefined();
  });

  it('extends a near-deadline two-human group once before bot backfill', async () => {
    const { io } = createIo();

    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });
    const firstSearchId = scheduledSearchIds()[0];
    vi.setSystemTime(new Date('2026-06-20T10:00:17.000Z'));
    await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'en' });
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));

    await auctionMatchmakingService.runFillTimer(io, {
      kind: 'auction_matchmaking_fill',
      searchId: firstSearchId,
    });

    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
    const firstRow = redisMock.client!.hashes.get(`auction:mm:search:${firstSearchId}`);
    expect(firstRow).toEqual(expect.objectContaining({
      humanWaitExtended: '1',
      fallbackAt: String(Date.parse('2026-06-20T10:00:24.000Z')),
    }));

    vi.setSystemTime(new Date('2026-06-20T10:00:25.000Z'));
    await auctionMatchmakingService.runFillTimer(io, {
      kind: 'auction_matchmaking_fill',
      searchId: firstSearchId,
    });
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(1);
  });

  it('requeues a failed claim exactly once while preserving original queue order', async () => {
    const { io } = createIo();
    startMatchMock.startAuctionMatchForHumans.mockRejectedValueOnce(new Error('temporary start failure'));

    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    vi.setSystemTime(new Date('2026-06-20T10:00:01.000Z'));
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });
    vi.setSystemTime(new Date('2026-06-20T10:00:02.000Z'));
    await auctionMatchmakingService.handleSearchStart(io, socket('u3'), { locale: 'en' });
    await vi.advanceTimersByTimeAsync(0);

    const queue = redisMock.client!.zsets.get('auction:mm:queue');
    expect(queue?.size).toBe(3);
    expect([...queue!.values()].sort((a, b) => a - b)).toEqual([
      Date.parse('2026-06-20T10:00:00.000Z'),
      Date.parse('2026-06-20T10:00:01.000Z'),
      Date.parse('2026-06-20T10:00:02.000Z'),
    ]);
    const searchRows = [...redisMock.client!.hashes.entries()]
      .filter(([key]) => key.startsWith('auction:mm:search:'))
      .map(([, row]) => row);
    expect(searchRows).toHaveLength(3);
    expect(searchRows.every((row) => row.status === 'queued' && row.startFailures === '1')).toBe(true);
    expect(sessionGuardMock.userSessionGuardService.releaseActivityFences).toHaveBeenCalledTimes(1);
  });

  it('emits one terminal event when a start failure exhausts retries', async () => {
    const { io, roomEmit } = createIo();
    startMatchMock.startAuctionMatchForHumans
      .mockRejectedValueOnce(new Error('permanent start failure 1'))
      .mockRejectedValueOnce(new Error('permanent start failure 2'))
      .mockRejectedValueOnce(new Error('permanent start failure 3'));

    await auctionMatchmakingService.handleSearchStart(io, socket('u1'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u3'), { locale: 'en' });
    await vi.advanceTimersByTimeAsync(0);
    auctionMatchmakingService.start(io);
    await vi.advanceTimersByTimeAsync(600);

    for (const userId of ['u1', 'u2', 'u3']) {
      expect(roomEmit).toHaveBeenCalledWith(
        `user:${userId}`,
        'auction:error',
        expect.anything(),
      );
      expect(roomEmit).not.toHaveBeenCalledWith(
        `user:${userId}`,
        'auction:search_cancelled',
        expect.anything(),
      );
    }
  });

  it('leaves the original worker in control if its lease renews before recovery takes the lock', async () => {
    const { io } = createIo();
    const redis = redisMock.client!;
    const key = 'auction:mm:claim:renewed';
    const expired = Date.now() - 1;
    const row = {
      claimToken: 'renewed', matchId: 'renewed', status: 'claimed',
      claimedAt: String(expired - 60_000), leaseUntil: String(expired),
      snapshot: JSON.stringify([{ searchId: 's1', userId: 'u1', queuedAt: expired }]),
    };
    redis.hashes.set(key, row);
    redis.zsets.set('auction:mm:claims', new Map([['renewed', expired]]));
    lockMock.acquireLock.mockImplementationOnce(async () => {
      row.leaseUntil = String(Date.now() + 60_000);
      return { acquired: true, token: 'lock-token' };
    });
    auctionMatchmakingService.start(io);
    await vi.advanceTimersByTimeAsync(100);
    expect(lockMock.acquireLock).toHaveBeenCalled();
    expect(redis.hashes.get(key)).not.toHaveProperty('recoveryToken');
    expect(redis.hashes.get(key)?.status).toBe('claimed');
    expect(redis.zsets.get('auction:mm:queue')).toBeUndefined();
  });

  it('recovers an expired abandoned claim and preserves its queuedAt', async () => {
    const { io } = createIo();
    const search = {
      searchId: 'abandoned-search',
      userId: 'u1',
      displayName: 'One',
      locale: 'en',
      queuedAt: Date.parse('2026-06-20T09:59:50.000Z'),
      fallbackAt: Date.parse('2026-06-20T09:59:55.000Z'),
    };
    redisMock.client!.hashes.set('auction:mm:claim:abandoned-claim', {
      claimToken: 'abandoned-claim',
      matchId: 'abandoned-claim',
      status: 'claimed',
      claimedAt: String(Date.parse('2026-06-20T09:59:00.000Z')),
      leaseUntil: String(Date.parse('2026-06-20T09:59:59.000Z')),
      snapshot: JSON.stringify([search]),
    });
    redisMock.client!.zsets.set('auction:mm:claims', new Map([
      ['abandoned-claim', Date.parse('2026-06-20T09:59:59.000Z')],
    ]));
    redisMock.client!.hashes.set('auction:mm:claim:user', { u1: 'abandoned-claim' });
    redisMock.client!.strings.set('session:pairing:user:u1', 'abandoned-claim');

    auctionMatchmakingService.start(io);
    await vi.advanceTimersByTimeAsync(5_100);

    expect(redisMock.client!.zsets.get('auction:mm:queue')?.get('abandoned-search')).toBe(search.queuedAt);
    expect(redisMock.client!.hashes.get('auction:mm:search:abandoned-search')).toEqual(
      expect.objectContaining({ status: 'queued', startFailures: '1' }),
    );
    expect(redisMock.client!.hashes.get('auction:mm:claim:abandoned-claim')).toEqual(
      expect.objectContaining({ status: 'requeued', recoveryToken: expect.any(String) }),
    );
  });

  it('does not create a duplicate search for the same user (re-attaches and re-arms the fill timer)', async () => {
    const { io } = createIo();
    const firstSocket = socket('u1', 'One');

    await auctionMatchmakingService.handleSearchStart(io, firstSocket, { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, firstSocket, { locale: 'en' });

    // Only one search row exists for the user (no duplicate).
    expect(scheduledSearchIds()).toEqual([scheduledSearchIds()[0], scheduledSearchIds()[0]]);
    // The second start re-attaches to the existing search and re-arms the fill
    // timer (so a reload doesn't leave the search hanging) — two schedules total.
    expect(timerMock.scheduleRealtimeTimer).toHaveBeenCalledTimes(2);
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('re-joins an existing live match (by userId) on reload instead of starting a new one', async () => {
    const { io } = createIo();
    // Seed Redis as if the user is already seated in a live match — the state
    // (auction:match:*) and the user→match index (auction:user:*:match).
    const matchId = 'live-match-1';
    const liveState = {
      matchId,
      version: 12,
      phase: 'bidding',
      seats: [
        { seatId: 'seat-human', userId: 'u1', displayName: 'One', isBot: false },
        { seatId: 'seat-bot-1', userId: null, displayName: 'lukaberidze', isBot: true },
        { seatId: 'seat-bot-2', userId: null, displayName: 'zaqoo', isBot: true },
      ],
    };
    redisMock.client!.strings.set(`auction:match:${matchId}`, JSON.stringify(liveState));
    redisMock.client!.strings.set('auction:user:u1:match', matchId);

    // A fresh socket (post-reload) has no socket.data.matchId.
    const reloadedSocket = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, reloadedSocket, { locale: 'en' });

    // Re-joined the live match; did NOT start a second match or a new search.
    expect(startMatchMock.rejoinAuctionMatch).toHaveBeenCalledWith(io, reloadedSocket, matchId);
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
    expect(timerMock.scheduleRealtimeTimer).not.toHaveBeenCalled();
  });

  it('a socket still holding a live match is put back in it; only a failed return is an error', async () => {
    const { io } = createIo();
    const matchId = 'live-match-2';
    redisMock.client!.strings.set(`auction:match:${matchId}`, JSON.stringify({
      matchId, version: 3, phase: 'bidding', seats: [{ seatId: 'seat-1', userId: 'u1', displayName: 'One', isBot: false }],
    }));
    const player = socket('u1', 'One');
    player.data.matchId = matchId;
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(startMatchMock.rejoinAuctionMatch).toHaveBeenCalledWith(io, player, matchId);
    expect(player.emit).not.toHaveBeenCalledWith('auction:error', expect.anything());

    startMatchMock.rejoinAuctionMatch.mockResolvedValueOnce(false);
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'auction_search_blocked' }));
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('says when it is a friend room that blocks the search', async () => {
    const { io } = createIo();
    const player = socket('u1', 'One');
    player.data.lobbyId = 'room-1';
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'auction_search_blocked', meta: { reason: 'lobby' } }));
  });

  it('says it is a live match, not the room, when that room is already playing', async () => {
    const { io } = createIo();
    const player = socket('u1', 'One');
    player.data.lobbyId = 'room-1';
    roomSeatMock.liveMatchForUser.mockResolvedValueOnce({ id: 'room-match', game: 'zone_match', lobby_id: 'room-1' });
    await auctionMatchmakingService.handleSearchStart(io, player, { locale: 'en' });
    expect(player.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'auction_search_blocked', meta: { reason: 'match' } }));
  });

  it('a page that missed the cancel of its search cannot bring it back; one whose search was only lost can', async () => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSearchCancel(io, socket('u1', 'One'));
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true, searchId });
    expect(scheduledSearchIds()).toHaveLength(1);
    expect(tab.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId, reason: 'cancelled' });
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true, searchId: '00000000-0000-4000-8000-000000000009' });
    expect(scheduledSearchIds()).toHaveLength(2);
  });

  it('a resumed search that is cancelled ends the one it came from too', async () => {
    const { io } = createIo();
    const [tabOne, tabTwo] = [socket('u1', 'One'), socket('u1', 'One')];
    await auctionMatchmakingService.handleSearchStart(io, tabOne, { locale: 'en' });
    const first = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSocketDisconnect(io, tabOne);
    await auctionMatchmakingService.handleSearchStart(io, tabTwo, { locale: 'en', resume: true, searchId: first });
    await auctionMatchmakingService.handleSocketDisconnect(io, tabTwo);
    await auctionMatchmakingService.handleSearchStart(io, tabTwo, { locale: 'en', resume: true, searchId: scheduledSearchIds()[1] });
    expect(scheduledSearchIds()).toHaveLength(3);
    await auctionMatchmakingService.handleSearchCancel(io, tabTwo);
    await auctionMatchmakingService.handleSearchStart(io, tabOne, { locale: 'en', resume: true, searchId: first });
    expect(scheduledSearchIds()).toHaveLength(3);
    expect(tabOne.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: first, reason: 'cancelled' });
  });

  it('two devices that each resumed one search: the cancel on either ends it for both', async () => {
    const { io } = createIo();
    const [one, two] = [socket('u1', 'One'), socket('u1', 'One')];
    const resume = async (tab: typeof one, searchId: string) => {
      await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true, searchId });
      return scheduledSearchIds().at(-1)!;
    };
    await auctionMatchmakingService.handleSearchStart(io, one, { locale: 'en' });
    const first = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSocketDisconnect(io, one);
    const branch = await resume(one, first);
    await auctionMatchmakingService.handleSocketDisconnect(io, one);
    await resume(two, first);
    await auctionMatchmakingService.handleSearchCancel(io, two, scheduledSearchIds().at(-1));
    const before = scheduledSearchIds().length;
    await resume(one, branch);
    expect(scheduledSearchIds()).toHaveLength(before);
    expect(one.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: branch, reason: 'cancelled' });
  });

  it('a cancel pressed while the start is still being prepared stops it; a press after it searches', async () => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    let known!: (locale: string) => void;
    contentServiceMock.resolveContentLocale.mockReturnValueOnce(new Promise((resolve) => { known = resolve; }) as never);
    const run = auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    for (let i = 0; i < 50 && !known; i += 1) await Promise.resolve();
    await auctionMatchmakingService.handleSearchCancel(io, tab);
    known('en');
    await run;
    expect(scheduledSearchIds()).toEqual([]);
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBeNull();
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    expect(scheduledSearchIds()).toHaveLength(1);
  });

  it.each([
    ['before the page knew its id', undefined],
    ['of a search being resumed', '00000000-0000-4000-8000-000000000004'],
  ])('a cancel %s, pressed while the start waits for the queue, stops it', async (_name, searchId) => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    const { acquireLock } = await import('../../src/realtime/locks.js');
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const real = vi.mocked(acquireLock).getMockImplementation()!;
    vi.mocked(acquireLock).mockImplementationOnce(async (...args) => {
      // The start holds the player's session, so the cancel itself gives up waiting for it.
      vi.mocked(userSessionGuardService.runWithUserTransitionLock).mockResolvedValueOnce(false as never);
      await auctionMatchmakingService.handleSearchCancel(io, tab, searchId);
      return real(...args);
    });
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', ...(searchId ? { resume: true, searchId } : {}) });
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBeNull();
    expect(scheduledSearchIds()).toEqual([]);
    expect(tab.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: searchId ?? null, reason: 'cancelled' });
  });

  it.each([['by its id', true], ['by a page that knew no id', false]])('a search still queued, cancelled (%s) while its page takes it back, is not taken back', async (_name, named) => {
    const { io, roomEmit } = createIo();
    const tab = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const queued = (await redisMock.client!.hGet('auction:mm:user', 'u1'))!;
    const { acquireLock } = await import('../../src/realtime/locks.js');
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const real = vi.mocked(acquireLock).getMockImplementation()!;
    vi.mocked(acquireLock).mockImplementationOnce(async (...args) => {
      vi.mocked(userSessionGuardService.runWithUserTransitionLock).mockResolvedValueOnce(false as never);
      await auctionMatchmakingService.handleSearchCancel(io, tab, named ? queued : undefined);
      return real(...args);
    });
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true, searchId: queued });
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBeNull();
    expect(roomEmit).toHaveBeenCalledWith('user:u1', 'auction:search_cancelled', { searchId: queued, reason: 'cancelled' });
  });

  describe('a cancel that gave up waiting for the player\'s lock', () => {
    const queueThenCancel = async (named: boolean) => {
      const { io, roomEmit } = createIo();
      const tab = socket('u1', 'One');
      await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
      const queued = (await redisMock.client!.hGet('auction:mm:user', 'u1'))!;
      const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
      vi.mocked(userSessionGuardService.runWithUserTransitionLock).mockResolvedValueOnce(false as never);
      await auctionMatchmakingService.handleSearchCancel(io, tab, named ? queued : undefined);
      return { io, roomEmit, tab, queued };
    };
    const inQueue = () => redisMock.client!.hGet('auction:mm:user', 'u1');

    it.each([true, false])('is carried out by whoever resumes it, also a tab that was offline (named: %s)', async (named) => {
      const { io, queued } = await queueThenCancel(named);
      await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en', resume: true, searchId: queued });
      expect(await inQueue()).toBeNull();
      await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en', resume: true, searchId: queued });
      expect(await inQueue()).toBeNull();
    });

    it('and by a reloaded page, which knows no id', async () => {
      const { io } = await queueThenCancel(true);
      const tab = socket('u1', 'One');
      await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true });
      expect(await inQueue()).toBeNull();
      expect(tab.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: null, reason: 'cancelled' });
    });

    it.each([true, false])('still keeps the player out of a table with computer players (named: %s)', async (named) => {
      const { io, roomEmit, queued } = await queueThenCancel(named);
      vi.setSystemTime(new Date('2026-06-20T10:01:00.000Z'));
      await auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId: queued });
      expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
      expect(await inQueue()).toBeNull();
      expect(roomEmit).toHaveBeenCalledWith('user:u1', 'auction:search_cancelled', { searchId: queued, reason: 'cancelled' });
    });

    it.each([true, false])('and out of one with other people, who wait on (named: %s)', async (named) => {
      const { io } = await queueThenCancel(named);
      await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'en' });
      await auctionMatchmakingService.handleSearchStart(io, socket('u3', 'Three'), { locale: 'en' });
      await vi.advanceTimersByTimeAsync(0);
      expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
      expect(await inQueue()).toBeNull();
      expect(await redisMock.client!.hGet('auction:mm:user', 'u2')).not.toBeNull();
    });
  });

  it.each([true, false])('cancelled in another tab while a reloaded page asks for its search: nothing is queued (named: %s)', async (named) => {
    const { io } = createIo();
    const [tab, reloaded] = [socket('u1', 'One'), socket('u1', 'One')];
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const queued = (await redisMock.client!.hGet('auction:mm:user', 'u1'))!;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const lock = vi.mocked(userSessionGuardService.runWithUserTransitionLock);
    const real = lock.getMockImplementation()!;
    lock.mockImplementationOnce(async (...args) => {
      await auctionMatchmakingService.handleSearchCancel(io, tab, named ? queued : undefined);
      return real(...args);
    });
    await auctionMatchmakingService.handleSearchStart(io, reloaded, { locale: 'en', resume: true });
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBeNull();
    expect(reloaded.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: null, reason: 'cancelled' });
  });

  it('a cancel without an id that waited for the lock leaves the search pressed meanwhile', async () => {
    const { io } = createIo();
    const [tab, other] = [socket('u1', 'One'), socket('u1', 'One')];
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const lock = vi.mocked(userSessionGuardService.runWithUserTransitionLock);
    const real = lock.getMockImplementation()!;
    let fresh: string | null = null;
    lock.mockImplementationOnce(async (...args) => {
      await auctionMatchmakingService.handleSearchStart(io, other, { locale: 'en' });
      fresh = await redisMock.client!.hGet('auction:mm:user', 'u1') as string | null;
      return real(...args);
    });
    await auctionMatchmakingService.handleSearchCancel(io, tab);
    expect(fresh).toBeTruthy();
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBe(fresh);
  });

  it('a search cancelled while it is being queued leaves the queue at once', async () => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    const zAdd = vi.spyOn(redisMock.client!, 'zAdd' as never);
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const cancelled = await import('../../src/realtime/services/cancelled-search.js');
    const remember = vi.spyOn(cancelled, 'rememberResumedSearch').mockImplementationOnce(async () => {
      // Too late for the look before the search is written, too early for the cancel to find it.
      vi.mocked(userSessionGuardService.runWithUserTransitionLock).mockResolvedValueOnce(false as never);
      await auctionMatchmakingService.handleSearchCancel(io, tab);
    });
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    remember.mockRestore(); zAdd.mockRestore();
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBeNull();
    expect(tab.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: null, reason: 'cancelled' });
  });

  it('the people still waiting are never shown at a table with someone who cancelled', async () => {
    const { io, roomEmit } = createIo();
    const tab = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const queued = (await redisMock.client!.hGet('auction:mm:user', 'u1'))!;
    await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'en' });
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.runWithUserTransitionLock).mockResolvedValueOnce(false as never);
    await auctionMatchmakingService.handleSearchCancel(io, tab, queued);
    roomEmit.mockClear();
    await auctionMatchmakingService.handleSearchStart(io, socket('u3', 'Three'), { locale: 'en' });
    const shown = roomEmit.mock.calls.filter(([room, event]) => room !== 'user:u1' && (event === 'auction:search_start' || event === 'auction:search_status'))
      .map(([, , payload]) => (payload as { queuedUserCount: number }).queuedUserCount);
    expect(shown.length).toBeGreaterThan(0);
    expect(Math.max(...shown)).toBe(2);
  });

  it('someone who cancels while their table is being made is not shown at it', async () => {
    const { io, roomEmit } = createIo();
    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });
    const queued = (await redisMock.client!.hGet('auction:mm:user', 'u1'))!;
    await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'en' });
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    const free = sessionGuardMock.userSessionGuardService.resolveStates.getMockImplementation()!;
    sessionGuardMock.userSessionGuardService.resolveStates.mockImplementationOnce(async (ids: string[]) => {
      await rememberCancelledSearch(queued);
      return free(ids);
    });
    roomEmit.mockClear();
    await auctionMatchmakingService.handleSearchStart(io, socket('u3', 'Three'), { locale: 'en' });
    for (const room of ['user:u2', 'user:u3']) {
      const shown = roomEmit.mock.calls.filter(([to, event]) => to === room && /search_(start|status)$/.test(event as string));
      expect(shown.at(-1)![2]).toMatchObject({ queuedUserCount: 2, queuedPlayers: [{ userId: 'u2' }, { userId: 'u3' }] });
    }
  });

  it('nor when another table is made in the same moment', async () => {
    const { io, roomEmit } = createIo();
    const free = sessionGuardMock.userSessionGuardService.resolveStates.getMockImplementation()!;
    // Two tables' worth of people wait: nobody could be checked while they joined.
    sessionGuardMock.userSessionGuardService.resolveStates.mockImplementation(async () => { throw new Error('db blip'); });
    for (const id of ['u1', 'u2', 'u3', 'u4', 'u5']) await auctionMatchmakingService.handleSearchStart(io, socket(id, id), { locale: 'en' });
    const leaving = (await redisMock.client!.hGet('auction:mm:user', 'u4'))!;
    const { rememberCancelledSearch } = await import('../../src/realtime/services/cancelled-search.js');
    sessionGuardMock.userSessionGuardService.resolveStates.mockImplementation(async (ids: string[]) => {
      if (ids.includes('u1')) await rememberCancelledSearch(leaving);
      return free(ids);
    });
    roomEmit.mockClear();
    try {
      await auctionMatchmakingService.handleSearchStart(io, socket('u6', 'u6'), { locale: 'en' });
    } finally {
      sessionGuardMock.userSessionGuardService.resolveStates.mockImplementation(free);
    }
    const shown = roomEmit.mock.calls.filter(([to, event]) => to === 'user:u6' && /search_(start|status)$/.test(event as string));
    expect(shown.at(-1)![2]).toMatchObject({ queuedUserCount: 2, queuedPlayers: [{ userId: 'u5' }, { userId: 'u6' }] });
  });

  it('a new press after such a cancel gets a search of its own', async () => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const queued = (await redisMock.client!.hGet('auction:mm:user', 'u1'))!;
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    vi.mocked(userSessionGuardService.runWithUserTransitionLock).mockResolvedValueOnce(false as never);
    await auctionMatchmakingService.handleSearchCancel(io, tab, queued);
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const now = await redisMock.client!.hGet('auction:mm:user', 'u1');
    expect(now).toBeTruthy();
    expect(now).not.toBe(queued);
    expect(tab.emit).not.toHaveBeenCalledWith('auction:search_cancelled', expect.anything());
  });

  it('a late cancel of an old search leaves the one started since', async () => {
    const { io, roomEmit } = createIo();
    const [stale, tab] = [socket('u1', 'One'), socket('u1', 'One')];
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const old = '00000000-0000-4000-8000-000000000003';
    roomEmit.mockClear();
    await auctionMatchmakingService.handleSearchCancel(io, stale, old);
    expect(await redisMock.client!.hGet('auction:mm:user', 'u1')).toBe(scheduledSearchIds()[0]);
    expect(roomEmit).not.toHaveBeenCalledWith('user:u1', 'auction:search_cancelled', expect.anything());
    expect(stale.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: old, reason: 'cancelled' });
  });

  it('a cancel pressed before the resumed search is back in the queue still counts', async () => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSocketDisconnect(io, tab);
    await auctionMatchmakingService.handleSearchCancel(io, tab, searchId);
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true, searchId });
    expect(scheduledSearchIds()).toHaveLength(1);
    expect(tab.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId, reason: 'cancelled' });
  });

  it('cancelled while the resume waited for the player\'s lock: nothing is queued', async () => {
    const { io } = createIo();
    const tab = socket('u1', 'One');
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    sessionGuardMock.userSessionGuardService.runWithUserTransitionLock.mockImplementationOnce(async (_io, _socket, work) => {
      await auctionMatchmakingService.handleSearchCancel(io, socket('u1', 'One'));
      await work();
      return true;
    });
    await auctionMatchmakingService.handleSearchStart(io, tab, { locale: 'en', resume: true, searchId });
    expect(scheduledSearchIds()).toHaveLength(1);
    expect(tab.emit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId, reason: 'cancelled' });
  });

  it('cancels a queued search and prevents its fallback from starting a match', async () => {
    const { io, roomEmit } = createIo();
    const firstSocket = socket('u1', 'One');

    await auctionMatchmakingService.handleSearchStart(io, firstSocket, { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSearchCancel(io, firstSocket);
    await auctionMatchmakingService.runFillTimer(io, {
      kind: 'auction_matchmaking_fill',
      searchId,
    });

    // Every tab that shows the search hears it.
    expect(roomEmit).toHaveBeenCalledWith('user:u1', 'auction:search_cancelled', { searchId, reason: 'cancelled' });
    expect(timerMock.cancelRealtimeTimer).toHaveBeenCalledWith(
      'auction_matchmaking_fill',
      `auction:mm:fill:${searchId}`
    );
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('rejects cancellation after matchmaking has already seated the user', async () => {
    const { io } = createIo();
    const firstSocket = socket('u1', 'One');
    const matchId = 'claimed-match';
    redisMock.client!.strings.set(`auction:match:${matchId}`, JSON.stringify({
      matchId,
      version: 1,
      phase: 'bidding',
      seats: [
        { seatId: 'seat-human', userId: 'u1', displayName: 'One', isBot: false },
      ],
    }));
    redisMock.client!.strings.set('auction:user:u1:match', matchId);

    await auctionMatchmakingService.handleSearchCancel(io, firstSocket);

    expect(firstSocket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'auction_search_cancel_rejected',
      })
    );
    expect(firstSocket.emit).not.toHaveBeenCalledWith(
      'auction:search_cancelled',
      expect.anything()
    );
  });

  it('removes a queued search on disconnect when no other user sockets remain', async () => {
    const { io, roomEmit, roomSockets } = createIo();
    const firstSocket = socket('u1', 'One');
    roomSockets.set('user:u1', []);

    await auctionMatchmakingService.handleSearchStart(io, firstSocket, { locale: 'en' });
    const searchId = scheduledSearchIds()[0];
    await auctionMatchmakingService.handleSocketDisconnect(io, firstSocket);
    await auctionMatchmakingService.runFillTimer(io, {
      kind: 'auction_matchmaking_fill',
      searchId,
    });

    expect(roomEmit).toHaveBeenCalledWith(
      'user:u1',
      'auction:search_cancelled',
      expect.objectContaining({ searchId, reason: 'disconnect' })
    );
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('returns auction_content_unavailable before queueing when no published content exists', async () => {
    const { io } = createIo();
    const firstSocket = socket('u1', 'One');
    contentServiceMock.assertPublishedAuctionContentAvailable.mockRejectedValue(
      new AuctionContentUnavailableError({ locale: 'en' })
    );

    await auctionMatchmakingService.handleSearchStart(io, firstSocket, { locale: 'en' });

    expect(firstSocket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'auction_content_unavailable',
        message: 'Published auction content unavailable',
      })
    );
    expect(timerMock.scheduleRealtimeTimer).not.toHaveBeenCalled();
    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('a new Russian search whose cached availability is stale reads it again and plays English cards', async () => {
    const { io } = createIo();
    const firstSocket = socket('u1', 'One');
    contentServiceMock.resolveContentLocale.mockResolvedValueOnce('ru').mockResolvedValueOnce('en');
    contentServiceMock.assertPublishedAuctionContentAvailable.mockImplementation(async (locale: string) => {
      if (locale === 'ru') throw new AuctionContentUnavailableError({ locale: 'ru' });
    });

    await auctionMatchmakingService.handleSearchStart(io, firstSocket, { locale: 'ru' });

    expect(contentServiceMock.forgetContentLocale).toHaveBeenCalled();
    expect(contentServiceMock.assertPublishedAuctionContentAvailable).toHaveBeenLastCalledWith('en');
    expect(firstSocket.emit).not.toHaveBeenCalledWith('auction:error', expect.anything());
  });

  it('kill switch: a queued search never fills into a match while AUCTION_ENABLED is off', async () => {
    const { config } = await import('../../src/core/config.js');
    const { io, roomEmit } = createIo();

    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });
    const searchId = scheduledSearchIds()[0];

    (config as { AUCTION_ENABLED: boolean }).AUCTION_ENABLED = false;
    try {
      await auctionMatchmakingService.runFillTimer(io, {
        kind: 'auction_matchmaking_fill',
        searchId,
      });
    } finally {
      (config as { AUCTION_ENABLED: boolean }).AUCTION_ENABLED = true;
    }

    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
    expect(roomEmit).toHaveBeenCalledWith(
      'user:u1',
      'auction:search_cancelled',
      expect.objectContaining({ reason: 'cancelled' })
    );
  });

  it('kill switch: immediate human claims cannot bypass AUCTION_ENABLED', async () => {
    const { config } = await import('../../src/core/config.js');
    const { io } = createIo();

    await auctionMatchmakingService.handleSearchStart(io, socket('u1', 'One'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u2', 'Two'), { locale: 'en' });

    (config as { AUCTION_ENABLED: boolean }).AUCTION_ENABLED = false;
    try {
      await auctionMatchmakingService.handleSearchStart(io, socket('u3', 'Three'), { locale: 'en' });
      auctionMatchmakingService.start(io);
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      (config as { AUCTION_ENABLED: boolean }).AUCTION_ENABLED = true;
    }

    expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
  });

  it('preserves the four-start limit across restart and rejects stale pending claims', async () => {
    const { io } = createIo();
    const releases: Array<() => void> = [];
    let active = 0;
    let peakActive = 0;
    let matchIndex = 0;
    startMatchMock.startAuctionMatchForHumans.mockImplementation(async (_io, input) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      matchIndex += 1;
      return {
        matchId: `bounded-${matchIndex}`,
        formation: '2-2-2',
        seats: input.humanPlayers.map((player, index) => ({
          seatId: `seat-${index}`,
          displayName: player.displayName,
          isBot: false,
        })),
      };
    });

    const thirdJoinPromises: Promise<void>[] = [];
    for (let group = 0; group < 4; group += 1) {
      await auctionMatchmakingService.handleSearchStart(io, socket(`u${group * 3 + 1}`), { locale: 'en' });
      await auctionMatchmakingService.handleSearchStart(io, socket(`u${group * 3 + 2}`), { locale: 'en' });
      thirdJoinPromises.push(auctionMatchmakingService.handleSearchStart(
        io,
        socket(`u${group * 3 + 3}`),
        { locale: 'en' },
      ));
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(4);
    expect(peakActive).toBe(4);

    auctionMatchmakingService.stop();
    auctionMatchmakingService.start(io);

    await auctionMatchmakingService.handleSearchStart(io, socket('u13'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u14'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u15'), { locale: 'en' });
    await vi.advanceTimersByTimeAsync(0);
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(4);

    const pendingSearchId = redisMock.client!.hashes.get('auction:mm:user')?.u13;
    expect(pendingSearchId).toBeDefined();
    vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
    const pendingFill = auctionMatchmakingService.runFillTimer(io, {
      kind: 'auction_matchmaking_fill',
      searchId: pendingSearchId!,
    });
    await vi.advanceTimersByTimeAsync(0);

    const pendingClaimEntry = [...redisMock.client!.hashes.entries()].find(([, row]) => (
      row.status === 'claimed' && row.snapshot?.includes('u13')
    ));
    expect(pendingClaimEntry).toBeDefined();
    const [pendingClaimKey, pendingClaim] = pendingClaimEntry!;
    const initialLeaseUntil = Number(pendingClaim.leaseUntil);
    await vi.advanceTimersByTimeAsync(15_100);
    expect(Number(redisMock.client!.hashes.get(pendingClaimKey)?.leaseUntil)).toBeGreaterThan(
      initialLeaseUntil,
    );

    // Simulate recovery on another replica winning before this queued worker
    // gets a slot. The stale local job must not create a duplicate match.
    redisMock.client!.hashes.get(pendingClaimKey)!.status = 'requeued';
    releases.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    await pendingFill;
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(4);

    await auctionMatchmakingService.handleSearchStart(io, socket('u16'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u17'), { locale: 'en' });
    await auctionMatchmakingService.handleSearchStart(io, socket('u18'), { locale: 'en' });
    await vi.advanceTimersByTimeAsync(0);
    expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(5);
    expect(peakActive).toBe(4);

    for (const release of releases.splice(0)) release();
    await Promise.all(thirdJoinPromises);
    await vi.advanceTimersByTimeAsync(0);
  });

  it('with more people waiting than seats, a rated table is whoever waited longest and the closest in Elo', async () => {
    rankMock.on = true;
    const { io } = createIo();
    const releases: Array<() => void> = [];
    startMatchMock.startAuctionMatchForHumans.mockImplementation(async (_io, input) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return { matchId: randomUUID(), formation: '2-2-2', seats: input.humanPlayers.map((player, index) => ({ seatId: `seat-${index}`, displayName: player.displayName, isBot: false })) };
    });
    try {
      for (let i = 1; i <= 17; i += 1) {
        pickMock.elo.set(`u${i}`, [1000, 1900, 1800, 1010, 1020][i - 13] ?? 1000);
        void auctionMatchmakingService.handleSearchStart(io, socket(`u${i}`), { locale: 'en' });
        await vi.advanceTimersByTimeAsync(0);
      }
      // Four tables start at once; the five after them wait, and the first of them is claimed on its fill tick.
      expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(4);
      vi.setSystemTime(new Date('2026-06-20T10:00:20.000Z'));
      void auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId: redisMock.client!.hashes.get('auction:mm:user')!.u13 });
      await vi.advanceTimersByTimeAsync(0);
      const claimed = [...redisMock.client!.hashes.values()].map((row) => row.snapshot ?? '').find((snapshot) => snapshot.includes('"u13"'))!;
      expect(['u13', 'u14', 'u15', 'u16', 'u17'].filter((id) => claimed.includes(`"${id}"`))).toEqual(['u13', 'u16', 'u17']);
    } finally {
      rankMock.on = false;
      releases.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  describe('Auction 2.0 on, with the store app still on the legacy auction', () => {
    const app = (userId: string): FakeSocket => { const s = socket(userId); s.data.legacyClient = true; return s; };
    const seated = (mock: Mock) => mock.mock.calls.map(([, input]) => (input as { humanPlayers: Array<{ userId: string }> }).humanPlayers.map((player) => player.userId));
    beforeEach(() => {
      (config as { AUCTION_V2_ENABLED: boolean }).AUCTION_V2_ENABLED = true;
      vi.spyOn(auction2ContentService, 'pickRankedPool').mockResolvedValue({} as never);
    });
    afterEach(() => { (config as { AUCTION_V2_ENABLED: boolean }).AUCTION_V2_ENABLED = false; vi.restoreAllMocks(); });

    it('never seats an app player with web players: two queues, each with its own table size and auction', async () => {
      const { io, roomEmit } = createIo();
      startMatchMock.startAuctionMatchForHumans.mockImplementation(async (_io, input) => ({
        matchId: 'match-legacy', formation: '2-2-2', seats: input.humanPlayers.map((player, index) => ({ seatId: `seat-${index}`, displayName: player.displayName, isBot: false })),
      }));
      const join = async (s: FakeSocket) => { await auctionMatchmakingService.handleSearchStart(io, s, { locale: 'en' }); await vi.advanceTimersByTimeAsync(200); };
      const joining = async (s: FakeSocket) => { const done = join(s); await vi.advanceTimersByTimeAsync(400); await done; };
      await joining(app('a1'));
      await joining(socket('w1'));
      await joining(socket('w2'));
      await joining(app('a2'));
      await joining(socket('w3'));
      expect(startMatchMock.startAuctionMatchForHumans).not.toHaveBeenCalled();
      expect(start2Mock).not.toHaveBeenCalled();
      const status = (user: string) => roomEmit.mock.calls.filter(([room, event]) => room === `user:${user}` && event === 'auction:search_status').at(-1)![2] as { queuedPlayers: Array<{ userId: string }>; seatsNeeded: number };
      expect(status('a1').queuedPlayers.map((player) => player.userId)).toEqual(['a1', 'a2']);
      expect(status('a1').seatsNeeded).toBe(1);
      expect(status('w1').queuedPlayers.map((player) => player.userId)).toEqual(['w1', 'w2', 'w3']);

      await joining(app('a3'));
      expect(seated(startMatchMock.startAuctionMatchForHumans as unknown as Mock)).toEqual([['a1', 'a2', 'a3']]);
      expect(start2Mock).not.toHaveBeenCalled();
      await joining(socket('w4'));
      expect(seated(start2Mock as unknown as Mock)).toEqual([['w1', 'w2', 'w3', 'w4']]);
      expect(startMatchMock.startAuctionMatchForHumans).toHaveBeenCalledTimes(1);
    });

    it('an app player alone gets the legacy auction with bots when the wait ends, beside a waiting web player', async () => {
      const { io } = createIo();
      const first = auctionMatchmakingService.handleSearchStart(io, app('a1'), { locale: 'en' });
      await vi.advanceTimersByTimeAsync(400);
      await first;
      const second = auctionMatchmakingService.handleSearchStart(io, socket('w1'), { locale: 'en' });
      await vi.advanceTimersByTimeAsync(400);
      await second;
      vi.setSystemTime(new Date('2026-06-20T10:01:00.000Z'));
      void auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId: redisMock.client!.hashes.get('auction:mm:user')!.a1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seated(startMatchMock.startAuctionMatchForHumans as unknown as Mock)).toEqual([['a1']]);
      expect(start2Mock).not.toHaveBeenCalled();
      expect(contentServiceMock.assertPublishedAuctionContentAvailable).toHaveBeenCalledTimes(1);
    });

    it('a room is legacy as soon as one device in it is the app', async () => {
      const { io, roomSockets } = createIo();
      roomSockets.set('user:web', [socket('web')]);
      expect(await anyLegacyAuctionClient(io, ['web', 'offline'])).toBe(false);
      roomSockets.set('user:both', [socket('both'), app('both')]);
      expect(await anyLegacyAuctionClient(io, ['web', 'both'])).toBe(true);
      expect(await anyLegacyAuctionClient({ in: () => ({ fetchSockets: async () => { throw new Error('timeout'); } }) } as never, ['web'])).toBe(true);
    });

    it('a room too big for the legacy auction: the app open beside a website tab does not stop it, a member with only the app does', async () => {
      const web = { legacyClient: false, games: ['zone_match'] };
      const released = { legacyClient: true, games: ['tenable'] };
      const older = { legacyClient: true, games: [] };
      const devices: Record<string, object[]> = { web: [web], web2: [web], web3: [web], both: [released, web], app: [released], olderBoth: [older, web] };
      const io = { in: (room: string) => ({ fetchSockets: async () => (devices[room.slice('user:'.length)] ?? []).map((data) => ({ data })) }) } as never;
      expect(await anyLegacyAuctionClient(io, ['web', 'web2', 'both'])).toBe(true);
      expect(await anyLegacyAuctionClient(io, ['web', 'web2', 'web3', 'both'])).toBe(false);
      expect(await anyLegacyAuctionClient(io, ['web', 'web2', 'offline', 'both'])).toBe(false);
      expect(await anyLegacyAuctionClient(io, ['web', 'web2', 'web3', 'app'])).toBe(true);
      // An app that declares nothing was never let into a room it cannot draw, whatever else its player has open.
      expect(await anyLegacyAuctionClient(io, ['web', 'web2', 'web3', 'olderBoth'])).toBe(true);
    });

    it('searching on the app and the web at once keeps the auction both can draw', async () => {
      const { io } = createIo();
      for (const s of [app('a1'), socket('a1')]) {
        const done = auctionMatchmakingService.handleSearchStart(io, s, { locale: 'en' });
        await vi.advanceTimersByTimeAsync(400);
        await done;
      }
      vi.setSystemTime(new Date('2026-06-20T10:01:00.000Z'));
      void auctionMatchmakingService.runFillTimer(io, { kind: 'auction_matchmaking_fill', searchId: redisMock.client!.hashes.get('auction:mm:user')!.a1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seated(startMatchMock.startAuctionMatchForHumans as unknown as Mock)).toEqual([['a1']]);
      expect(start2Mock).not.toHaveBeenCalled();
    });
  });
});
