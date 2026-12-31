import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';
import type { QuizballServer, QuizballSocket } from '../../src/realtime/socket-server.js';

const rank = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/auction/v2/auction2.rank.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/modules/auction/v2/auction2.rank.js')>(),
  auctionRankedOn: () => rank.on,
  withAuctionRank: async <T,>(players: T) => players,
  admitAuctionTable: async () => false,
  withdrawAuctionTable: async () => undefined,
  finishAuctionRank: async () => true,
}));
vi.mock('../../src/realtime/services/auction-lobby-teardown.service.js', () => ({ teardownFinishedLobbyAuction: vi.fn(async () => undefined) }));

/** Lock-tracking in-memory store enforcing lock exclusivity, atomic ensurePresence, and atomic presence fencing. */
const store = vi.hoisted(() => {
  const states = new Map<string, string>();
  const userIndex = new Map<string, string>();
  const presence = new Map<string, number>();
  const lockedMatches = new Set<string>();
  const lockWaiters = new Map<string, Array<() => void>>();
  const replaced = new WeakMap<object, string>();
  let beforeSaveHook: ((matchId: string, opts: any) => Promise<void> | void) | null = null;
  let failNextSaveOnce = false;
  let failPresenceRead = false;

  const acquire = async (matchId: string) => {
    if (!lockedMatches.has(matchId)) {
      lockedMatches.add(matchId);
      return;
    }
    await new Promise<void>((resolve) => {
      const list = lockWaiters.get(matchId) ?? [];
      list.push(resolve);
      lockWaiters.set(matchId, list);
    });
    lockedMatches.add(matchId);
  };
  const release = (matchId: string) => {
    lockedMatches.delete(matchId);
    const next = lockWaiters.get(matchId)?.shift();
    if (next) next();
  };

  const api = {
    states,
    userIndex,
    presence,
    lockedMatches,
    setBeforeSaveHook(fn: typeof beforeSaveHook) { beforeSaveHook = fn; },
    setFailNextSaveOnce(v: boolean) { failNextSaveOnce = v; },
    setFailPresenceRead(v: boolean) { failPresenceRead = v; },
    isLocked(matchId: string) { return lockedMatches.has(matchId); },
    reset() {
      states.clear();
      userIndex.clear();
      presence.clear();
      lockedMatches.clear();
      lockWaiters.clear();
      beforeSaveHook = null;
      failNextSaveOnce = false;
      failPresenceRead = false;
    },
    needsWhole: () => true,
    async addWholeReaders() {},
    async removeWholeReader() {},
    async bumpPresence(matchId: string, userId: string): Promise<number> {
      if (failPresenceRead) throw new Error('redis presence error');
      const key = `${matchId}:${userId}`;
      const next = (presence.get(key) ?? 0) + 1;
      presence.set(key, next);
      return next;
    },
    async ensurePresence(matchId: string, userId: string): Promise<number> {
      if (failPresenceRead) throw new Error('redis presence error');
      const key = `${matchId}:${userId}`;
      const cur = presence.get(key);
      if (cur && cur > 0) return cur;
      presence.set(key, 1);
      return 1;
    },
    async getPresence(matchId: string, userId: string): Promise<number | null> {
      if (failPresenceRead) throw new Error('redis presence error');
      const val = presence.get(`${matchId}:${userId}`);
      return val ?? null;
    },
    async load(matchId: string) {
      const raw = states.get(matchId);
      return raw ? JSON.parse(raw) : null;
    },
    async save(state: any, options: any = {}) {
      if (failNextSaveOnce) {
        failNextSaveOnce = false;
        throw new Error('simulated save failure');
      }
      if (beforeSaveHook) await beforeSaveHook(state.matchId, options);
      if (options.presenceFence) {
        const currentGen = presence.get(`${options.presenceFence.matchId}:${options.presenceFence.userId}`) ?? null;
        if (currentGen !== options.presenceFence.expected) {
          const err = new Error('presence changed');
          err.name = 'AuctionPresenceChangedError';
          throw err;
        }
      }
      const saved = { ...state, updatedAt: (options.now ?? new Date()).toISOString() };
      states.set(saved.matchId, JSON.stringify(saved));
      for (const seat of saved.seats) {
        if (seat.isBot || !seat.userId) continue;
        if (saved.phase === 'finished') { if (userIndex.get(seat.userId) === saved.matchId) userIndex.delete(seat.userId); }
        else if (!seat.forfeited) userIndex.set(seat.userId, saved.matchId);
      }
      return JSON.parse(JSON.stringify(saved));
    },
    async mutate(matchId: string, mutator: (s: any) => any, options: any = {}) {
      await acquire(matchId);
      try {
        const raw = states.get(matchId);
        if (!raw) {
          if (options.onMissingState) return options.onMissingState();
          throw new Error('missing');
        }
        const current = JSON.parse(raw);
        const baseVersion = current.version;
        const mutation = await mutator(current);
        if (mutation.kind === 'skip') return mutation.result;
        let saved: any;
        try {
          saved = await api.save(
            { ...mutation.state, matchId, version: baseVersion + 1 },
            { now: options.now?.(), presenceFence: mutation.presenceFence }
          );
        } catch (err: any) {
          if (err?.name === 'AuctionPresenceChangedError') {
            return mutation.onPresenceChanged ? mutation.onPresenceChanged() : null;
          }
          throw err;
        }
        replaced.set(saved, raw);
        return mutation.map(saved);
      } finally {
        release(matchId);
      }
    },
    before(saved: object) {
      const raw = replaced.get(saved);
      return raw ? JSON.parse(raw) : undefined;
    },
    async delete(matchId: string) { states.delete(matchId); },
    async clearIndexes() {},
    async clearUserMatchIndex(userId: string, expected?: string) {
      if (!expected || userIndex.get(userId) === expected) userIndex.delete(userId);
    },
    async getActiveMatchIdForUser(userId: string) { return userIndex.get(userId) ?? null; },
    async listActiveMatchIds() { return [...states.keys()]; },
    async markSaved() {},
    async listDueUnsaved() { return []; },
    async retryUnsavedAt() {},
  };
  return api;
});

const timers = vi.hoisted(() => ({
  pending: new Map<string, { kind: string; dueAt: number; payload: any }>(),
  beforeScheduleHook: null as ((kind: string, key: string, options?: any) => Promise<void> | void) | null,
}));

const pool = vi.hoisted(() => ({ value: {} as Record<string, unknown[]> }));

vi.mock('../../src/modules/auction/v2/auction2-state.store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/auction/v2/auction2-state.store.js')>();
  return { ...actual, auction2StateStore: store };
});
vi.mock('../../src/realtime/realtime-timer-scheduler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/realtime/realtime-timer-scheduler.js')>();
  return {
    ...actual,
    scheduleRealtimeTimer: vi.fn(async (kind: string, key: string, dueAt: Date, payload: unknown, options?: { onlyIfAbsent?: boolean; onlyIfEarlier?: boolean; fence?: { key: string; expected: string } }) => {
      if (timers.beforeScheduleHook) await timers.beforeScheduleHook(kind, key, options);
      if (options?.fence) {
        // Parse auction2:presence:<matchId>:<userId>
        const rest = options.fence.key.replace(/^auction2:presence:/, '');
        const current = store.presence.get(rest);
        if (current === undefined || String(current) !== options.fence.expected) return false;
      }
      const existing = timers.pending.get(`${kind}:${key}`);
      if (existing && options?.onlyIfAbsent) return false;
      if (existing && options?.onlyIfEarlier && existing.dueAt <= dueAt.getTime()) return false;
      timers.pending.set(`${kind}:${key}`, { kind, dueAt: dueAt.getTime(), payload });
      return true;
    }),
    cancelRealtimeTimer: vi.fn(async (kind: string, key: string) => { timers.pending.delete(`${kind}:${key}`); }),
  };
});
vi.mock('../../src/modules/auction/v2/auction2-content.service.js', () => ({
  auction2ContentService: {
    pickDraftPacks: vi.fn(async () => null),
    pickRankedPool: vi.fn(async () => ({ category: { id: 'cat-1', slug: 's', title: { en: 'S' } }, pool: pool.value, counts: {} })),
    getPoolByCategoryId: vi.fn(async () => pool.value),
    getPlayerPoolByCategoryId: vi.fn(async () => pool.value),
    listManagers: vi.fn(async () => []),
    listAudienceMembers: vi.fn(async (ids: readonly string[]) => ids.map(() => ({ country: null, language: null }))),
  },
}));
vi.mock('../../src/realtime/services/auction2-deal-memory.js', () => ({
  recentAuction2Deals: vi.fn(async () => ({ avoidCardKeys: [], lastPackIds: [] })),
  rememberAuction2Deal: vi.fn(async () => undefined),
}));
vi.mock('../../src/modules/auction/v2/auction2.emotes.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/modules/auction/v2/auction2.emotes.js')>(),
  ownedAuctionEmotes: async () => new Map(),
}));
vi.mock('../../src/realtime/services/auction-realtime.service.js', () => ({
  AuctionPracticeStartAbandonedError: class extends Error {},
  anonymizeAuctionBots: (_matchId: string, bots: unknown[]) => bots,
  attachUserSocketsToAuctionMatch: vi.fn(async (io: any, userId: string, matchId: string) => {
    const sockets = await io.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) socket.rooms?.add(`match:${matchId}`);
    return sockets.map((socket: any) => ({ id: socket.id, rooms: socket.rooms ?? new Set() }));
  }),
  generateAuctionBotProfiles: vi.fn(async (count: number) => Array.from({ length: count }, (_, i) => ({
    userId: null, displayName: `Bot ${i + 1}`, avatarUrl: null, botProfile: null, tier: 'gold', rp: 1500 + i,
  }))),
  resolveHumanAvatars: vi.fn(async (players: unknown[]) => players),
  rejoinAuctionMatch: vi.fn(async () => false),
  startAuctionMatchForHumans: vi.fn(),
}));
vi.mock('../../src/realtime/services/auction-bot-selection.service.js', () => ({
  countRatedAuctionBots: vi.fn(async () => undefined),
  reserveAuctionPersistentBots: vi.fn(async () => []),
}));
vi.mock('../../src/realtime/services/auction-bot-reservation.service.js', () => ({
  releaseAuctionReservations: vi.fn(async () => undefined),
}));
vi.mock('../../src/realtime/services/auction2-persistence.service.js', () => ({
  persistFinishedAuction2Match: vi.fn(async () => ({ persisted: true, coinsByUserId: {} })),
  loadAuction2Payout: vi.fn(async () => ({ persisted: true, coinsByUserId: {} })),
}));
vi.mock('../../src/modules/karma/karma.service.js', () => ({
  karmaService: { leftAuction: vi.fn(async () => undefined) },
}));
vi.mock('../../src/modules/moments/moments.service.js', () => ({
  momentsService: { forSeats: vi.fn(async () => new Map()) },
}));
vi.mock('../../src/realtime/services/auction-card-balls.js', () => ({
  dressAuctionBots: async (bots: unknown[]) => bots,
  withSeatCards: async (_: string, seats: unknown[]) => seats,
}));

import {
  auction2LifecycleService,
  handleAuction2Bid,
  returnToAuction2,
  runAuction2BotTimer,
  runAuction2DisconnectTimer,
  startAuction2MatchForHumans,
} from '../../src/realtime/services/auction2-realtime.service.js';
import { applyAway, openNextLotOrFinish } from '../../src/modules/auction/v2/auction2.engine.js';

interface TestSocket {
  id: string;
  disconnected: boolean;
  data: { user: { id: string; nickname: string }; lobbyId?: string; matchId?: string };
  rooms: Set<string>;
  join: (r: string) => Promise<void>;
  leave: (r: string) => Promise<void>;
  emit: (event: string, payload: unknown) => void;
}

function asQuizballSocket(s: TestSocket): QuizballSocket {
  return s as unknown as QuizballSocket;
}

function makePool(): Auction2CardPool {
  const mk = (pos: PositionGroup, count: number): AuctionFootballer[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `${pos}-${i}`,
      name: `Synthetic ${pos} ${i}`,
      positionGroup: pos,
      trueValue: 20_000_000 + i * 1_000_000,
      rating: 75 + (i % 15),
      startingPrice: 10_000_000,
      currentClub: `Club ${i % 4}`,
      nationality: `Nation ${i % 4}`,
      league: 'League A',
    }));
  return { GK: mk('GK', 8), DEF: mk('DEF', 24), MID: mk('MID', 24), FWD: mk('FWD', 24) };
}

function makeFakeIo(matchIdRef: { id?: string }, opts: { fetchHook?: () => Promise<any> } = {}) {
  const sockets = new Map<string, TestSocket>();
  const emitted: Array<{ target: string; event: string; payload: any }> = [];
  let fetchWhileLocked = false;

  const makeSocket = (id: string, userId: string): TestSocket => {
    const rooms = new Set<string>([`user:${userId}`]);
    const sock: TestSocket = {
      id,
      disconnected: false,
      data: { user: { id: userId, nickname: `User-${userId}` } },
      rooms,
      join: vi.fn(async (r: string) => { rooms.add(r); }),
      leave: vi.fn(async (r: string) => { rooms.delete(r); }),
      emit: vi.fn((event: string, payload: unknown) => { emitted.push({ target: id, event, payload }); }),
    };
    sockets.set(id, sock);
    return sock;
  };

  const io: any = {
    to: (target: string) => ({
      emit: (event: string, payload: any) => { emitted.push({ target, event, payload }); },
      except: () => ({ emit: (event: string, payload: any) => { emitted.push({ target, event, payload }); } }),
    }),
    in: (roomName: string) => ({
      fetchSockets: vi.fn(async () => {
        if (matchIdRef.id && store.isLocked(matchIdRef.id)) fetchWhileLocked = true;
        if (opts.fetchHook) return opts.fetchHook();
        return [...sockets.values()].filter((s) => !s.disconnected && s.rooms.has(roomName));
      }),
      socketsLeave: vi.fn(),
    }),
  };

  return {
    io: io as QuizballServer,
    sockets,
    emitted,
    makeSocket,
    wasFetchCalledUnderLock: () => fetchWhileLocked,
  };
}

async function createBiddingMatch(io: QuizballServer, humans: Array<{ userId: string; displayName: string }>) {
  const created = await startAuction2MatchForHumans(io, {
    humanPlayers: humans,
    origin: 'queue',
    locale: 'en',
  });
  const withLot = openNextLotOrFinish(created, pool.value as Auction2CardPool, { now: () => new Date(Date.now() + 25_000) });
  await store.save({ ...withLot, version: created.version + 1 });
  return (await store.load(created.matchId)) as Auction2MatchState;
}

beforeEach(() => {
  store.reset();
  timers.pending.clear();
  timers.beforeScheduleHook = null;
  pool.value = makePool() as unknown as Record<string, unknown[]>;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Auction 2.0 presence fencing & lock safety', () => {
  it('P0: a stalled fetchSockets() never holds the match lock or blocks another player bid', async () => {
    const matchIdRef: { id?: string } = {};
    let stallFetch = false;
    const releaseFetches: Array<() => void> = [];
    const fake = makeFakeIo(matchIdRef, {
      fetchHook: () => {
        if (!stallFetch) {
          return Promise.resolve([...fake.sockets.values()].filter((s) => !s.disconnected));
        }
        return new Promise((resolve) => {
          releaseFetches.push(() => resolve([]));
        });
      },
    });
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    const u1Seat = state.seats.find((s) => s.userId === 'u1')!;
    const current = (await store.load(state.matchId)) as Auction2MatchState;
    const awayState = applyAway(current, u1Seat.seatId, true, { now: () => new Date(Date.now() - 10_000) });
    await store.save({ ...awayState, version: current.version + 1 });
    const afterAway = (await store.load(state.matchId)) as Auction2MatchState;

    s1.disconnected = true;
    stallFetch = true;
    const disconnectRun = auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));
    const botRun = runAuction2BotTimer(fake.io, {
      kind: 'auction2_bot',
      matchId: state.matchId,
      lotId: afterAway.currentLot!.lotId,
      seatId: u1Seat.seatId,
      stateVersion: afterAway.version,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(store.isLocked(state.matchId)).toBe(false);

    await handleAuction2Bid(fake.io, asQuizballSocket(s2), {
      matchId: state.matchId,
      lotId: afterAway.currentLot!.lotId,
      amount: afterAway.currentLot!.footballer.startingPrice,
    });
    const afterBid = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterBid.currentLot?.highestBidderSeatId).toBe(afterBid.seats.find((s) => s.userId === 'u2')!.seatId);
    expect(fake.wasFetchCalledUnderLock()).toBe(false);

    stallFetch = false;
    for (const release of releaseFetches) release();
    await Promise.allSettled([disconnectRun, botRun]);
    expect(fake.wasFetchCalledUnderLock()).toBe(false);
  });

  it('P0: old pop reading a newly overwritten disconnect payload does NOT forfeit early, and later expiry DOES forfeit', async () => {
    const matchIdRef: { id?: string } = {};
    const fake = makeFakeIo(matchIdRef);
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    // Player disconnects -> fresh 60s grace period armed with expiresAtMs in the future.
    s1.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));
    const freshPayload = timers.pending.get(`auction2_disconnect:${state.matchId}:u1`)!.payload;
    expect(freshPayload.expiresAtMs).toBeGreaterThan(Date.now() + 30_000);

    // Simulate old ZSET pop reading the NEW payload immediately (60s early!): MUST NOT forfeit!
    await runAuction2DisconnectTimer(fake.io, freshPayload);
    const afterEarlyFire = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterEarlyFire.seats.find((s) => s.userId === 'u1')!.forfeited).toBeFalsy();

    // At 59s elapsed (1s still left in the 60s grace window), MUST NOT forfeit early!
    const almostDue = {
      ...afterEarlyFire,
      seats: afterEarlyFire.seats.map((s) => (s.userId === 'u1' ? { ...s, awaySince: new Date(Date.now() - 59_000).toISOString() } : s)),
    };
    await store.save(almostDue);
    await runAuction2DisconnectTimer(fake.io, { ...freshPayload, expiresAtMs: Date.now() - 1_000 });
    const after59s = (await store.load(state.matchId)) as Auction2MatchState;
    expect(after59s.seats.find((s) => s.userId === 'u1')!.forfeited).toBeFalsy();

    // Once the full 60s deadline actually arrives (awaySince > 60s ago), the new timer DOES forfeit the absent player!
    const aged = {
      ...after59s,
      seats: after59s.seats.map((s) => (s.userId === 'u1' ? { ...s, awaySince: new Date(Date.now() - 65_000).toISOString() } : s)),
    };
    await store.save(aged);
    await runAuction2DisconnectTimer(fake.io, { ...freshPayload, expiresAtMs: Date.now() - 1_000 });
    const afterDueFire = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterDueFire.seats.find((s) => s.userId === 'u1')!.forfeited).toBe(true);
    expect(fake.wasFetchCalledUnderLock()).toBe(false);
  });

  it('P0: reconnect between presence read and Redis save atomically cancels forfeit', async () => {
    const matchIdRef: { id?: string } = {};
    const fake = makeFakeIo(matchIdRef);
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    s1.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));
    const timer = timers.pending.get(`auction2_disconnect:${state.matchId}:u1`)!;

    store.setBeforeSaveHook(async (mid, opts) => {
      if (mid === state.matchId && opts?.presenceFence) {
        await store.bumpPresence(state.matchId, 'u1');
      }
    });

    await runAuction2DisconnectTimer(fake.io, { ...timer.payload, expiresAtMs: Date.now() - 1_000 });

    const latest = (await store.load(state.matchId)) as Auction2MatchState;
    expect(latest.seats.find((s) => s.userId === 'u1')!.forfeited).toBeFalsy();
    expect(fake.wasFetchCalledUnderLock()).toBe(false);
  });

  it('P0: missing Redis generation initializes via ensurePresence so reconnect during fetchSockets cancels legacy forfeit & bot fold', async () => {
    const matchIdRef: { id?: string } = {};
    let bumpOnFetch = false;
    const fake = makeFakeIo(matchIdRef, {
      fetchHook: async () => {
        if (bumpOnFetch && matchIdRef.id) {
          bumpOnFetch = false;
          // Simulate reconnect creating/bumping presence generation during fetchSockets!
          await store.bumpPresence(matchIdRef.id, 'u1');
        }
        return [];
      },
    });
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    // Wipe presence key (simulating missing key / legacy match) and mark away > 60s ago.
    store.presence.delete(`${state.matchId}:u1`);
    const u1Seat = state.seats.find((s) => s.userId === 'u1')!;
    const current = (await store.load(state.matchId)) as Auction2MatchState;
    const oldAway = applyAway(current, u1Seat.seatId, true, { now: () => new Date(Date.now() - 90_000) });
    await store.save({ ...oldAway, version: current.version + 1 });

    // Legacy unversioned timer fires while reconnect bumps presence during fetchSockets -> MUST NOT forfeit!
    bumpOnFetch = true;
    await runAuction2DisconnectTimer(fake.io, { kind: 'auction2_disconnect', matchId: state.matchId, userId: 'u1' });
    const afterTimer = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterTimer.seats.find((s) => s.userId === 'u1')!.forfeited).toBeFalsy();

    // Legacy bot timer fires while presence is wiped and reconnect bumps during fetchSockets -> MUST NOT fold!
    store.presence.delete(`${state.matchId}:u1`);
    bumpOnFetch = true;
    await runAuction2BotTimer(fake.io, {
      kind: 'auction2_bot',
      matchId: state.matchId,
      lotId: afterTimer.currentLot!.lotId,
      seatId: u1Seat.seatId,
      stateVersion: afterTimer.version,
    });
    const afterBot = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterBot.currentLot?.outSeatIds).not.toContain(u1Seat.seatId);
    expect(fake.wasFetchCalledUnderLock()).toBe(false);
  });

  it('P0: legacy unversioned timer firing after reconnect + fresh disconnect re-arms full grace instead of forfeiting', async () => {
    const matchIdRef: { id?: string } = {};
    const fake = makeFakeIo(matchIdRef);
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    // Player just disconnected (fresh awaySince, full 60s grace remaining).
    s1.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));
    timers.pending.clear();

    // Old replica's unversioned timer arrives against a 1-second-old legacy away mark (no awayPresenceGen) -> MUST NOT forfeit!
    const curState = (await store.load(state.matchId)) as Auction2MatchState;
    const legacyFreshAway: Auction2MatchState = {
      ...curState,
      seats: curState.seats.map((s) => {
        if (s.userId !== 'u1') return s;
        const { awayPresenceGen: _omit, ...rest } = s;
        return { ...rest, awaySince: new Date(Date.now() - 1_000).toISOString() };
      }),
    };
    await store.save(legacyFreshAway);
    await runAuction2DisconnectTimer(fake.io, { kind: 'auction2_disconnect', matchId: state.matchId, userId: 'u1' });
    const latest = (await store.load(state.matchId)) as Auction2MatchState;
    expect(latest.seats.find((s) => s.userId === 'u1')!.forfeited).toBeFalsy();
    const rearmed = timers.pending.get(`auction2_disconnect:${state.matchId}:u1`);
    expect(rearmed?.payload.expiresAtMs).toBeGreaterThan(Date.now() + 30_000);

    // Even when an old replica cleared awaySince on reconnect WITHOUT bumping presenceGen, a stale timer MUST NOT forfeit!
    const clearedAway: Auction2MatchState = {
      ...latest,
      seats: latest.seats.map((s) => {
        if (s.userId !== 'u1') return s;
        const { awaySince: _a, awayPresenceGen: _g, ...rest } = s;
        return rest;
      }),
    };
    await store.save(clearedAway);
    await runAuction2DisconnectTimer(fake.io, {
      kind: 'auction2_disconnect',
      matchId: state.matchId,
      userId: 'u1',
      presenceGen: (await store.getPresence(state.matchId, 'u1')) ?? undefined,
      expiresAtMs: Date.now() - 1_000,
    });
    const afterCleared = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterCleared.seats.find((s) => s.userId === 'u1')!.forfeited).toBeFalsy();
  });

  it('P0: failed back mutation followed by another disconnect refreshes awayPresenceGen so bot timer folds absent seat', async () => {
    const matchIdRef: { id?: string } = {};
    const fake = makeFakeIo(matchIdRef);
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    s1.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));
    const afterFirstAway = (await store.load(state.matchId)) as Auction2MatchState;
    const gen1 = afterFirstAway.seats.find((s) => s.userId === 'u1')!.awayPresenceGen;
    expect(gen1).toBeGreaterThan(0);

    // Reconnect bumps presence to gen2, but markAway(false) save FAILS so seat stays away with gen1.
    const s1b = fake.makeSocket('s1b', 'u1');
    store.setFailNextSaveOnce(true);
    await returnToAuction2(fake.io, asQuizballSocket(s1b), state.matchId);
    const gen2 = await store.getPresence(state.matchId, 'u1');
    expect(gen2).toBeGreaterThan(gen1!);

    // Second disconnect refreshes awayPresenceGen to gen2.
    s1b.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1b));
    const afterSecondAway = (await store.load(state.matchId)) as Auction2MatchState;
    const refreshedSeat = afterSecondAway.seats.find((s) => s.userId === 'u1')!;
    expect(refreshedSeat.awaySince).toBeTruthy();
    expect(refreshedSeat.awayPresenceGen).toBe(gen2);

    // Advance awaySince past AUCTION2_AWAY_FOLD_MS and run bot timer -> folds absent seat (never restores).
    const aged = {
      ...afterSecondAway,
      seats: afterSecondAway.seats.map((s) => (s.userId === 'u1' ? { ...s, awaySince: new Date(Date.now() - 60_000).toISOString() } : s)),
    };
    await store.save(aged);
    await runAuction2BotTimer(fake.io, {
      kind: 'auction2_bot',
      matchId: state.matchId,
      lotId: aged.currentLot!.lotId,
      seatId: refreshedSeat.seatId,
      stateVersion: aged.version,
    });
    const afterFold = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterFold.currentLot?.outSeatIds).toContain(refreshedSeat.seatId);
    expect(afterFold.seats.find((s) => s.userId === 'u1')!.awaySince).toBeTruthy();
    expect(fake.wasFetchCalledUnderLock()).toBe(false);
  });

  it('P1: atomic timer fence prevents an older disconnect from overwriting a newer timer, and transient Redis errors propagate', async () => {
    const matchIdRef: { id?: string } = {};
    const fake = makeFakeIo(matchIdRef);
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    // Simulate presence bumping RIGHT before scheduleRealtimeTimer runs (newer reconnect/disconnect won).
    timers.beforeScheduleHook = async (kind) => {
      if (kind === 'auction2_disconnect') {
        await store.bumpPresence(state.matchId, 'u1');
      }
    };
    s1.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));
    // Fence rejected the stale timer and skipped marking away!
    expect(timers.pending.get(`auction2_disconnect:${state.matchId}:u1`)).toBeUndefined();
    const latest = (await store.load(state.matchId)) as Auction2MatchState;
    expect(latest.seats.find((s) => s.userId === 'u1')!.awaySince).toBeUndefined();

    // Transient Redis failure in runAuction2DisconnectTimer MUST propagate so scheduler retries.
    store.setFailPresenceRead(true);
    await expect(runAuction2DisconnectTimer(fake.io, {
      kind: 'auction2_disconnect',
      matchId: state.matchId,
      userId: 'u1',
      presenceGen: 2,
      expiresAtMs: Date.now() - 1_000,
    })).rejects.toThrow('redis presence error');
  });

  it('P1: failed initial away write recovers away mark under presence fence, rearms full grace, and forfeits on expiry', async () => {
    const matchIdRef: { id?: string } = {};
    const fake = makeFakeIo(matchIdRef);
    const s1 = fake.makeSocket('s1', 'u1');
    const s2 = fake.makeSocket('s2', 'u2');
    const state = await createBiddingMatch(fake.io, [
      { userId: 'u1', displayName: 'Alice' },
      { userId: 'u2', displayName: 'Bob' },
    ]);
    matchIdRef.id = state.matchId;
    await returnToAuction2(fake.io, asQuizballSocket(s1), state.matchId);
    await returnToAuction2(fake.io, asQuizballSocket(s2), state.matchId);

    // Simulate markAway failing on initial disconnect (e.g., transient lock timeout) while timer still schedules.
    store.setFailNextSaveOnce(true);
    s1.disconnected = true;
    await auction2LifecycleService.handleSocketDisconnect(fake.io, asQuizballSocket(s1));

    const timerKey = `auction2_disconnect:${state.matchId}:u1`;
    const initialTimer = timers.pending.get(timerKey);
    expect(initialTimer).toBeDefined();
    const afterFailedAway = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterFailedAway.seats.find((s) => s.userId === 'u1')!.awaySince).toBeUndefined();

    // First expiry fires after 61s: recovers awaySince + awayPresenceGen and rearms full grace instead of dropping the timer.
    timers.pending.delete(timerKey);
    await runAuction2DisconnectTimer(fake.io, {
      ...initialTimer!.payload,
      expiresAtMs: Date.now() - 1_000,
    });
    const afterRecover = (await store.load(state.matchId)) as Auction2MatchState;
    const recoveredSeat = afterRecover.seats.find((s) => s.userId === 'u1')!;
    expect(recoveredSeat.forfeited).toBeFalsy();
    expect(recoveredSeat.awaySince).toBeTruthy();
    expect(recoveredSeat.awayPresenceGen).toBe(initialTimer!.payload.presenceGen);
    const rearmedTimer = timers.pending.get(timerKey);
    expect(rearmedTimer).toBeDefined();
    expect(rearmedTimer!.dueAt).toBeGreaterThan(Date.now() + 55_000);

    // Once the rearmed grace window elapses, expiry forfeits the absent seat.
    const aged = {
      ...afterRecover,
      seats: afterRecover.seats.map((s) => (s.userId === 'u1' ? { ...s, awaySince: new Date(Date.now() - 61_000).toISOString() } : s)),
    };
    await store.save(aged);
    timers.pending.delete(timerKey);
    await runAuction2DisconnectTimer(fake.io, {
      ...rearmedTimer!.payload,
      expiresAtMs: Date.now() - 1_000,
    });
    const afterForfeit = (await store.load(state.matchId)) as Auction2MatchState;
    expect(afterForfeit.seats.find((s) => s.userId === 'u1')!.forfeited).toBe(true);
    expect(fake.wasFetchCalledUnderLock()).toBe(false);
  });
});
