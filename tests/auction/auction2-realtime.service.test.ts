import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

import type { AuctionFootballer, PositionGroup } from '../../src/modules/auction/auction.types.js';
import type { Auction2CardPool, Auction2MatchState } from '../../src/modules/auction/v2/auction2.types.js';
import type { QuizballServer, QuizballSocket } from '../../src/realtime/socket-server.js';

// The rank layer is the database's: here only whether Auction is ranked, and what the table did at its end.
const rank = vi.hoisted(() => ({ on: false, admit: undefined as boolean | undefined, rosterShort: false, writes: true, withdrawn: [] as string[], finished: [] as Array<{ matchId: string; phase: string }> }));
vi.mock('../../src/modules/auction/v2/auction2.rank.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/modules/auction/v2/auction2.rank.js')>(),
  auctionRankedOn: () => rank.on,
  withAuctionRank: async <T,>(players: T) => players,
  admitAuctionTable: async () => rank.admit ?? rank.on,
  withdrawAuctionTable: async (matchId: string) => { rank.withdrawn.push(matchId); },
  finishAuctionRank: async (state: { matchId: string; phase: string }) => { rank.finished.push({ matchId: state.matchId, phase: state.phase }); return rank.writes; },
}));
const closeTable = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../src/realtime/services/auction-lobby-teardown.service.js', () => ({ teardownFinishedLobbyAuction: closeTable }));

// The accounts shown an open lot's rating (AUCTION_RATING_VIEWERS): one no other test seats.
const VIEWER = 'a1111111-1111-4111-8111-111111111111';
vi.hoisted(() => { process.env.AUCTION_RATING_VIEWERS = ' A1111111-1111-4111-8111-111111111111 '; });

const store = vi.hoisted(() => {
  const states = new Map<string, unknown>();
  const userIndex = new Map<string, string>();
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const replaced = new WeakMap<object, object>();
  const api = {
    states,
    userIndex,
    async load(matchId: string) { const s = states.get(matchId); return s ? clone(s) : null; },
    failSave: false,
    failAfterSave: false,
    async save(state: any, options: { now?: Date } = {}) {
      if (api.failSave) throw new Error('claim lost');
      if (api.failAfterSave) {
        api.failAfterSave = false;
        states.set(state.matchId, clone(state));
        throw new Error('index write failed');
      }
      const saved = { ...state, updatedAt: (options.now ?? new Date()).toISOString() };
      states.set(saved.matchId, clone(saved));
      if (saved.phase === 'finished') api.unsaved.set(saved.matchId, Date.now() + 20_000);
      for (const seat of saved.seats) {
        if (seat.isBot || !seat.userId) continue;
        if (saved.phase === 'finished') { if (userIndex.get(seat.userId) === saved.matchId) userIndex.delete(seat.userId); }
        else if (!seat.forfeited) userIndex.set(seat.userId, saved.matchId);
      }
      return clone(saved);
    },
    async mutate(matchId: string, mutator: (s: any) => any, options: any = {}) {
      const current = await api.load(matchId);
      if (!current) { if (options.onMissingState) return options.onMissingState(); throw new Error('missing'); }
      const mutation = await mutator(clone(current));
      if (mutation.kind === 'skip') return mutation.result;
      const saved = await api.save({ ...mutation.state, version: (current as any).version + 1 }, { now: options.now?.() });
      replaced.set(saved, current as object);
      return mutation.map(saved);
    },
    before: (saved: object): any => replaced.get(saved),
    async delete(matchId: string) { states.delete(matchId); },
    async clearIndexes() {},
    async clearUserMatchIndex(userId: string, expected?: string) {
      if (!expected || userIndex.get(userId) === expected) userIndex.delete(userId);
    },
    async getActiveMatchIdForUser(userId: string) { return userIndex.get(userId) ?? null; },
    async listActiveMatchIds() { return [...states.keys()]; },
    unsaved: new Map<string, number>(),
    async markSaved(matchId: string) { api.unsaved.delete(matchId); },
    async listDueUnsaved(nowMs: number) { return [...api.unsaved].filter(([, at]) => at <= nowMs).map(([id]) => id); },
    async retryUnsavedAt(matchId: string, atMs: number) { if (api.unsaved.has(matchId)) api.unsaved.set(matchId, atMs); },
  };
  return api;
});

const timers = vi.hoisted(() => ({
  pending: new Map<string, { kind: string; dueAt: number; payload: any }>(),
}));

const pool = vi.hoisted(() => ({ value: {} as Record<string, unknown[]> }));
const persist = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock('../../src/modules/auction/v2/auction2-state.store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/auction/v2/auction2-state.store.js')>();
  return { ...actual, auction2StateStore: store };
});
vi.mock('../../src/realtime/realtime-timer-scheduler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/realtime/realtime-timer-scheduler.js')>();
  return {
    ...actual,
    scheduleRealtimeTimer: vi.fn(async (kind: string, key: string, dueAt: Date, payload: unknown, options?: { onlyIfAbsent?: boolean; onlyIfEarlier?: boolean }) => {
      const existing = timers.pending.get(`${kind}:${key}`);
      if (existing && options?.onlyIfAbsent) return;
      if (existing && options?.onlyIfEarlier && existing.dueAt <= dueAt.getTime()) return;
      timers.pending.set(`${kind}:${key}`, { kind, dueAt: dueAt.getTime(), payload });
    }),
    cancelRealtimeTimer: vi.fn(async (kind: string, key: string) => { timers.pending.delete(`${kind}:${key}`); }),
  };
});
vi.mock('../../src/modules/auction/v2/auction2-content.service.js', () => ({
  auction2ContentService: {
    // Too few packs for a draft, unless a test puts five on the table.
    pickDraftPacks: vi.fn(async (): Promise<unknown[] | null> => null),
    pickFriendlyPool: vi.fn(async (slug: string | null) => ({ category: { id: `id-${slug ?? 'first'}`, slug: slug ?? 'first', title: { en: 'Pack' } }, pool: pool.value, counts: {} })),
    pickRankedPool: vi.fn(async () => ({
      category: { id: 'cat-1', slug: 'current-stars', title: { en: 'Today\'s stars' } },
      pool: pool.value,
      counts: {},
    })),
    getPoolByCategoryId: vi.fn(async () => pool.value),
    getPlayerPoolByCategoryId: vi.fn(async () => pool.value),
    listManagers: vi.fn(async () => pool.value.managers ?? []),
    listAudienceMembers: vi.fn(async (ids: readonly string[]) => ids.map(() => ({ country: null, language: null }))),
  },
}));
const dealMemory = vi.hoisted(() => ({
  recentAuction2Deals: vi.fn(async (): Promise<{ avoidCardKeys: string[]; lastPackIds: string[] }> => ({ avoidCardKeys: [], lastPackIds: [] })),
  rememberAuction2Deal: vi.fn(async () => undefined),
}));
const emotes = vi.hoisted(() => ({ owned: new Map<string, string[]>() }));
vi.mock('../../src/modules/auction/v2/auction2.emotes.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/modules/auction/v2/auction2.emotes.js')>(),
  ownedAuctionEmotes: async () => emotes.owned,
}));
vi.mock('../../src/realtime/services/auction2-deal-memory.js', () => dealMemory);
vi.mock('../../src/realtime/services/auction-realtime.service.js', () => ({
  AuctionPracticeStartAbandonedError: class extends Error {},
  anonymizeAuctionBots: (_matchId: string, bots: unknown[]) => bots,
  attachUserSocketsToAuctionMatch: vi.fn(async (io: any, userId: string, matchId: string) => {
    for (const socket of await io.in(`user:${userId}`).fetchSockets()) socket.rooms?.add(`match:${matchId}`);
  }),
  generateAuctionBotProfiles: vi.fn(async (count: number) => Array.from({ length: count }, (_, i) => ({
    userId: null, displayName: `Rival ${i + 1}`, avatarUrl: null, botProfile: null, tier: 'gold', rp: 1500 + i,
  }))),
  resolveHumanAvatars: vi.fn(async (players: unknown[]) => players),
  rejoinAuctionMatch: vi.fn(async () => false),
  startAuctionMatchForHumans: vi.fn(),
}));
const countRated = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../src/realtime/services/auction-bot-selection.service.js', () => ({
  countRatedAuctionBots: countRated,
  // A rated table seats roster players (all of them, unless the test says the roster runs short); others: one-off seats.
  reserveAuctionPersistentBots: vi.fn(async ({ count }: { count: number }) => (rank.on
    ? Array.from({ length: rank.rosterShort ? count - 1 : count }, (_, i) => ({
      userId: `roster-${i}`, displayName: `Roster${i}`, avatarUrl: null, elo: 1000,
      botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: i },
    }))
    : [])),
}));
vi.mock('../../src/realtime/services/auction-bot-reservation.service.js', () => ({
  releaseAuctionReservations: vi.fn(async () => undefined),
}));
vi.mock('../../src/realtime/services/auction2-persistence.service.js', () => ({
  persistFinishedAuction2Match: persist.fn,
  loadAuction2Payout: async (matchId: string) => (await persist.fn.mock.results.at(-1)?.value.catch(() => null)) ?? (matchId ? null : null),
}));
vi.mock('../../src/core/analytics/game-events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/analytics/game-events.js')>();
  return { ...actual, trackAuctionMatchStarted: vi.fn(), trackAuctionMatchCompleted: vi.fn() };
});

const service = await import('../../src/realtime/services/auction2-realtime.service.js');
const { AUCTION2_PLAYER_LOCK_WAIT_MS } = await import('../../src/modules/auction/v2/auction2-state.store.js');

const REQUIRED: Record<PositionGroup, number> = { GK: 1, DEF: 4, MID: 3, FWD: 3 };

function makePool(perSeatMultiple = 2): Auction2CardPool {
  const out: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  for (const position of Object.keys(REQUIRED) as PositionGroup[]) {
    const count = REQUIRED[position] * 4 * perSeatMultiple;
    for (let i = 0; i < count; i++) {
      out[position].push({
        id: `${position}-${i}`,
        name: `${position} Player ${i}`,
        positionGroup: position,
        rating: 66 + ((i * 7) % 30),
        trueValue: 10_000_000,
        startingPrice: 3_000_000,
        imageUrl: null,
      });
    }
  }
  return out;
}

interface Emitted { target: string; event: string; payload: any; except?: string | string[] }

function makeIo(connected: Map<string, { id: string; data: Record<string, unknown>; leave: () => void }[]>) {
  const emitted: Emitted[] = [];
  const io = {
    to: (target: string) => ({
      emit: (event: string, payload: unknown) => { emitted.push({ target, event, payload }); },
      except: (except: string | string[]) => ({ emit: (event: string, payload: unknown) => { emitted.push({ target, event, payload, except }); } }),
    }),
    in: (target: string) => ({
      fetchSockets: async () => (target.startsWith('user:') ? connected.get(target.slice(5)) ?? [] : []),
      socketsLeave: (left: string) => { emitted.push({ target, event: 'socketsLeave', payload: left }); },
      socketsJoin: async () => undefined,
    }),
  } as unknown as QuizballServer;
  return { io, emitted };
}

function makeSocket(userId: string) {
  const sent: { event: string; payload: any }[] = [];
  const socket = {
    id: `socket-${userId}`,
    data: { user: { id: userId } } as Record<string, unknown>,
    emit: (event: string, payload: unknown) => { sent.push({ event, payload }); },
    rooms: new Set<string>(),
    disconnected: false,
    join: (name: string) => { socket.rooms.add(name); },
    leave: (name: string) => { socket.rooms.delete(name); },
  };
  return { socket: socket as unknown as QuizballSocket, raw: socket, sent };
}

/** Runs the earliest pending timer at its own due time. Returns false when nothing is pending. */
async function runNextTimer(io: QuizballServer, skip: (kind: string) => boolean = () => false): Promise<boolean> {
  const next = [...timers.pending.entries()].filter(([, t]) => !skip(t.kind)).sort((a, b) => a[1].dueAt - b[1].dueAt)[0];
  if (!next) return false;
  const [key, timer] = next;
  timers.pending.delete(key);
  if (timer.dueAt > Date.now()) vi.setSystemTime(timer.dueAt);
  if (timer.kind === 'auction2_clock') await service.runAuction2ClockTimer(io, timer.payload);
  else if (timer.kind === 'auction2_advance') await service.runAuction2AdvanceTimer(io, timer.payload);
  else if (timer.kind === 'auction2_bot') await service.runAuction2BotTimer(io, timer.payload);
  else if (timer.kind === 'auction2_disconnect') await service.runAuction2DisconnectTimer(io, timer.payload);
  return true;
}

async function runUntil(io: QuizballServer, matchId: string, done: (state: Auction2MatchState | null) => boolean, limit = 5000) {
  for (let step = 0; step < limit; step++) {
    const state = store.states.get(matchId) as Auction2MatchState | undefined;
    if (done(state ?? null)) return state ?? null;
    if (!(await runNextTimer(io))) break;
  }
  return (store.states.get(matchId) as Auction2MatchState | undefined) ?? null;
}

const humans = (...ids: string[]) => ids.map((userId) => ({ userId, displayName: `Human ${userId}` }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-06T12:00:00.000Z'));
  store.states.clear();
  store.userIndex.clear();
  store.unsaved.clear();
  timers.pending.clear();
  pool.value = makePool() as Record<string, unknown[]>;
  persist.fn.mockReset();
  persist.fn.mockImplementation(async (state: Auction2MatchState) => ({
    persisted: true,
    coinsByUserId: Object.fromEntries((state.rankings ?? []).filter((r) => !r.isBot && r.userId).map((r) => [r.userId, r.rank === 1 ? 500 : 300])),
    apByUserId: Object.fromEntries((state.rankings ?? []).filter((r) => !r.isBot && r.userId).map((r) => [r.userId, 10])),
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('auction 2.0 realtime', () => {
  it('deals a ranked table around what its players were dealt lately, and writes the new deal down', async () => {
    const content = (await import('../../src/modules/auction/v2/auction2-content.service.js')).auction2ContentService;
    dealMemory.recentAuction2Deals.mockResolvedValueOnce({ avoidCardKeys: ['aaaaaaaa', 'bbbbbbbb'], lastPackIds: ['pack-last'] });
    dealMemory.rememberAuction2Deal.mockClear();
    vi.mocked(content.pickRankedPool).mockClear();
    vi.mocked(content.getPoolByCategoryId).mockClear();
    const connected = new Map([['u1', [{ id: 's1', data: {} as Record<string, unknown>, leave: () => undefined }]]]);
    const { io } = makeIo(connected);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });

    expect(dealMemory.recentAuction2Deals).toHaveBeenLastCalledWith(['u1']);
    // Not the pack he has just played; and the match carries the cards to deal around, for every rebuild of its pool.
    expect(vi.mocked(content.pickRankedPool).mock.calls[0][3]).toEqual(['pack-last']);
    expect(started.avoidCardKeys).toEqual(['aaaaaaaa', 'bbbbbbbb']);
    // The test pool is a legacy category's (no reserve): its whole pool is not a deal, and is not written down.
    await new Promise((resolve) => setImmediate(resolve));
    expect(dealMemory.rememberAuction2Deal).not.toHaveBeenCalled();
    vi.mocked(content.getPlayerPoolByCategoryId).mockResolvedValueOnce({ ...pool.value, reserve: {} } as never);
    const second = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u2'), locale: 'en' });
    await vi.waitFor(() => expect(dealMemory.rememberAuction2Deal).toHaveBeenCalledTimes(1));
    expect(vi.mocked(dealMemory.rememberAuction2Deal).mock.calls[0].slice(0, 2)).toEqual([['u2'], 'cat-1']);
    expect(second.deckRule).toBe(2);

    connected.get('u1')![0].data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 1);
    const rebuilds = vi.mocked(content.getPoolByCategoryId).mock.calls.filter((call) => call[2] === started.matchId);
    expect(rebuilds.length).toBeGreaterThan(0);
    for (const call of rebuilds) expect(call[4]).toEqual({ rule: 2, avoid: ['aaaaaaaa', 'bbbbbbbb'] });
  });

  it('a table whose players have no past is dealt as before: nothing to deal around is written into the match', async () => {
    const { io } = makeIo(new Map());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    expect(started.avoidCardKeys).toBeUndefined();
    expect(started.deckRule).toBe(2);
  });

  it('carries the packs the draw was made from to the clients, for the reel', async () => {
    const content = (await import('../../src/modules/auction/v2/auction2-content.service.js')).auction2ContentService;
    vi.mocked(content.pickRankedPool).mockResolvedValueOnce({
      category: { id: 'cat-1', slug: 'la-liga', title: { en: 'La Liga' } }, pool: pool.value, counts: {}, drawnFrom: ['all-stars', 'la-liga', 'serie-a'],
    } as never);
    const { io, emitted } = makeIo(new Map());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    expect(started.category).toEqual({ id: 'cat-1', slug: 'la-liga', title: { en: 'La Liga' }, drawnFrom: ['all-stars', 'la-liga', 'serie-a'] });
    const sent = emitted.map((entry) => entry.payload as { state?: { category?: { drawnFrom?: string[] } } }).find((payload) => payload?.state?.category);
    expect(sent?.state?.category?.drawnFrom).toEqual(['all-stars', 'la-liga', 'serie-a']);
  });

  it('a match in play when the deck rule changed keeps the deal it began with', async () => {
    const content = (await import('../../src/modules/auction/v2/auction2-content.service.js')).auction2ContentService;
    const connected = new Map([['u1', [{ id: 's1', data: {} as Record<string, unknown>, leave: () => undefined }]]]);
    const { io } = makeIo(connected);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    connected.get('u1')![0].data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    // As a match made by the server before this change was: no rule written into its state.
    const { deckRule: _rule, ...before } = store.states.get(started.matchId) as Auction2MatchState;
    store.states.set(started.matchId, before as Auction2MatchState);
    vi.mocked(content.getPoolByCategoryId).mockClear();
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 1);
    const rebuilds = vi.mocked(content.getPoolByCategoryId).mock.calls;
    expect(rebuilds.length).toBeGreaterThan(0);
    for (const call of rebuilds) expect(call[4]).toEqual({ rule: 1, avoid: undefined });
  });

  describe('the table blocks packs in turns', () => {
    const FIVE = ['la-liga', 'serie-a', 'champions-league', 'the-1990s', 'bundesliga'].map((slug) => ({ id: `id-${slug}`, slug, title: { en: slug } }));
    const HUMANS = humans('u1', 'u2', 'u3', 'u4');
    const drafting = async (ids: ReturnType<typeof humans>, prematch = false) => {
      const content = (await import('../../src/modules/auction/v2/auction2-content.service.js')).auction2ContentService;
      vi.mocked(content.pickDraftPacks).mockResolvedValueOnce(FIVE as never);
      vi.mocked(content.getPoolByCategoryId).mockClear();
      const connected = new Map(ids.map(({ userId }) => [userId, [{ id: `s-${userId}`, data: {} as Record<string, unknown>, leave: () => undefined }]]));
      const { io, emitted } = makeIo(connected);
      const opensAtMs = Date.now() + 6_000;
      const started = await service.startAuction2MatchForHumans(io, { humanPlayers: ids, locale: 'en' }, prematch ? { beforeStartEvents: () => ({ countdownEndsAtMs: opensAtMs }) } : {});
      for (const { userId } of ids) {
        connected.get(userId)![0].data.matchId = started.matchId;
        timers.pending.delete(`auction2_disconnect:${started.matchId}:${userId}`);
      }
      const now = () => store.states.get(started.matchId) as Auction2MatchState;
      return { io, emitted, started, now, opensAtMs, content };
    };
    const turnOf = (state: Auction2MatchState) => state.seats.find((seat) => seat.seatId === state.packDraft!.order[state.packDraft!.bans.length])!;

    it('four people each block one, in the drawn order, and the auction is held on the pack left over', async () => {
      const { io, emitted, started, now, opensAtMs, content } = await drafting(HUMANS, true);
      expect(started.packDraft!.packs.map((pack) => pack.slug)).toEqual(FIVE.map((pack) => pack.slug));
      expect(new Set(started.packDraft!.order)).toEqual(new Set(started.seats.map((seat) => seat.seatId)));
      // The first turn starts when the table has been introduced.
      expect(started.packDraft!.turnStartsAt).toBe(new Date(opensAtMs).toISOString());

      const blocked: string[] = [];
      for (let turn = 0; turn < 4; turn += 1) {
        vi.setSystemTime(Date.parse(now().packDraft!.turnStartsAt) + 1_500);
        const mine = turnOf(now());
        const other = makeSocket(now().seats.find((seat) => seat !== mine && seat.userId !== mine.userId)!.userId!);
        await service.handleAuction2BanPack(io, other.socket, { matchId: started.matchId, slug: FIVE[turn].slug });
        expect(other.sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_pack_not_your_turn' } });
        await service.handleAuction2BanPack(io, makeSocket(mine.userId!).socket, { matchId: started.matchId, slug: FIVE[turn].slug });
        blocked.push(FIVE[turn].slug);
        expect(now().packDraft!.bans.map((ban) => ban.slug)).toEqual(blocked);
      }
      const settled = now();
      expect(settled.category).toMatchObject({ id: 'id-bundesliga', slug: 'bundesliga', drawnFrom: FIVE.map((pack) => pack.slug) });
      // Shown for three seconds, then fifteen to pick a formation.
      expect(Date.parse(settled.firstLotAt!) - Date.now()).toBe(18_000);
      await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');
      expect(now().phase).toBe('bidding');
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(settled.firstLotAt!) - 200);
      expect(new Set(vi.mocked(content.getPoolByCategoryId).mock.calls.map((call) => call[0]))).toEqual(new Set(['id-bundesliga']));

      // Never told: which pack stands in while the draft is open, or anything of the server's own about a pack.
      const states = emitted.filter((entry) => entry.event === 'auction2:state').map((entry) => entry.payload.state);
      expect(states[0]).toMatchObject({ category: null, packDraft: { turnSeatId: started.packDraft!.order[0], bans: [] } });
      expect(Object.keys(states[0].packDraft.packs[0]).sort()).toEqual(['slug', 'title']);
      expect(states.find((state) => state.category)).toMatchObject({ category: { slug: 'bundesliga' }, packDraft: { turnSeatId: null } });
    });

    it('takes no block once the turn has run out, and a late save never gives a turn its full clock back', async () => {
      const { io, started, now } = await drafting(HUMANS);
      const mine = turnOf(now());
      const key = `auction2_advance:${started.matchId}`;
      const full = now();
      await service.scheduleAuction2Timers(full);
      const due = timers.pending.get(key)!.dueAt;
      // He is marked away, which shortens his turn; then a save from before that reaches the timers.
      await service.scheduleAuction2Timers({ ...full, packDraft: { ...full.packDraft!, turnEndsAt: new Date(Date.parse(full.packDraft!.turnEndsAt) - 5_000).toISOString() } });
      const shorter = timers.pending.get(key)!.dueAt;
      expect(shorter).toBeLessThan(due);
      await service.scheduleAuction2Timers(full);
      expect(timers.pending.get(key)!.dueAt).toBe(shorter);

      vi.setSystemTime(Date.parse(now().packDraft!.turnEndsAt) + 2_000);
      const late = makeSocket(mine.userId!);
      await service.handleAuction2BanPack(io, late.socket, { matchId: started.matchId, slug: FIVE[0].slug });
      expect(late.sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_pack_not_your_turn' } });
      expect(now().packDraft!.bans).toEqual([]);
    });

    it('computer seats block for themselves and a clock that runs out blocks for a person', async () => {
      const { io, started, now } = await drafting(humans('u1'));
      const before = Date.now();
      await runUntil(io, started.matchId, (state) => (state?.packDraft?.bans.length ?? 0) === 4);
      const settled = now();
      expect(settled.packDraft!.bans.map((ban) => ban.seatId)).toEqual(started.packDraft!.order);
      expect(new Set(settled.packDraft!.bans.map((ban) => ban.slug)).size).toBe(4);
      expect(settled.packDraft!.bans.map((ban) => ban.slug)).not.toContain(settled.category!.slug);
      expect(Date.now() - before).toBeLessThan(5_000 + 4 * 11_300);
      const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
      expect(final?.phase).toBe('finished');
    });

    it('nobody blocks twice, a blocked pack, or before the table has been introduced', async () => {
      const { io, started, now } = await drafting(HUMANS, true);
      const first = makeSocket(turnOf(now()).userId!);
      await service.handleAuction2BanPack(io, first.socket, { matchId: started.matchId, slug: 'la-liga' });
      expect(now().packDraft!.bans).toEqual([]);
      vi.setSystemTime(Date.parse(now().packDraft!.turnStartsAt) + 500);
      await service.handleAuction2BanPack(io, first.socket, { matchId: started.matchId, slug: 'nothing-like-it' });
      expect(now().packDraft!.bans).toEqual([]);
      await service.handleAuction2BanPack(io, first.socket, { matchId: started.matchId, slug: 'la-liga' });
      await service.handleAuction2BanPack(io, first.socket, { matchId: started.matchId, slug: 'serie-a' });
      expect(now().packDraft!.bans.map((ban) => ban.slug)).toEqual(['la-liga']);
      vi.setSystemTime(Date.parse(now().packDraft!.turnStartsAt) + 500);
      await service.handleAuction2BanPack(io, makeSocket(turnOf(now()).userId!).socket, { matchId: started.matchId, slug: 'la-liga' });
      expect(now().packDraft!.bans).toHaveLength(1);
    });

    it('a table ready before the packs are settled waits for them, and then starts at once', async () => {
      const { io, started, now } = await drafting(HUMANS);
      const planned = now().firstLotAt;
      for (const { userId } of HUMANS) await service.handleAuction2Formation(io, makeSocket(userId).socket, { matchId: started.matchId, formation: '4-4-2', ready: true });
      expect(now().firstLotAt).toBe(planned);
      await runUntil(io, started.matchId, (state) => (state?.packDraft?.bans.length ?? 0) === 4);
      expect(Date.parse(now().firstLotAt!) - Date.now()).toBeLessThanOrEqual(4_500);
      expect(now().phase).toBe('created');
    });

    it('a manager who quits in his turn does not hold the table up', async () => {
      rank.on = true;
      try {
        const { io, started, now } = await drafting(HUMANS);
        vi.setSystemTime(Date.parse(now().packDraft!.turnStartsAt) + 1_000);
        const seat = turnOf(now());
        await service.forfeitAuction2Seat(io, started.matchId, seat.userId!, 'quit');
        await runUntil(io, started.matchId, (state) => (state?.packDraft?.bans.length ?? 0) === 1);
        expect(now().packDraft!.bans[0].seatId).toBe(seat.seatId);
        expect(Date.now()).toBeLessThan(Date.parse(started.packDraft!.turnEndsAt));
      } finally { rank.on = false; }
    });

    it('auctions managers only when the pack left over has one for every seat', async () => {
      const content = (await import('../../src/modules/auction/v2/auction2-content.service.js')).auction2ContentService;
      vi.mocked(content.listManagers).mockImplementation(async (id) => (id === 'id-bundesliga' ? [] : [1, 2, 3, 4]) as never);
      try {
        const { io, started, now } = await drafting(HUMANS);
        for (let turn = 0; turn < 4; turn += 1) {
          vi.setSystemTime(Date.parse(now().packDraft!.turnStartsAt) + 1_000);
          await service.handleAuction2BanPack(io, makeSocket(turnOf(now()).userId!).socket, { matchId: started.matchId, slug: FIVE[turn].slug });
        }
        expect(started.seats.every((seat) => seat.needsManager)).toBe(true);
        expect(now().seats.some((seat) => seat.needsManager)).toBe(false);
      } finally { vi.mocked(content.listManagers).mockImplementation(async () => (pool.value.managers ?? []) as never); }
    });
  });

  describe('a friendly table plays the ranked rules, but for what its host set', () => {
    const PACKS = ['la-liga', 'serie-a', 'champions-league'].map((slug) => ({ id: `id-${slug}`, slug, title: { en: slug } }));
    const friendlyStart = async (ids: string[], roomOptions: unknown, more: Record<string, unknown> = {}) => {
      const { auction2FriendlyTableOf } = await import('../../src/modules/auction/v2/auction2.friendly.js');
      const connected = new Map(ids.map((id) => [id, [{ id: `s-${id}`, data: {} as Record<string, unknown>, leave: () => undefined }]]));
      const { io, emitted } = makeIo(connected);
      const started = await service.startAuction2MatchForHumans(io, {
        humanPlayers: humans(...ids), locale: 'en', origin: 'lobby', sourceLobbyId: 'room', friendly: { ...auction2FriendlyTableOf(roomOptions), hostUserId: ids[0], ...more },
      } as never);
      for (const id of ids) timers.pending.delete(`auction2_disconnect:${started.matchId}:${id}`);
      return { io, emitted, started, now: () => store.states.get(started.matchId) as Auction2MatchState };
    };
    const contentOf = async () => (await import('../../src/modules/auction/v2/auction2-content.service.js')).auction2ContentService;

    it('untouched: introduces the managers, lets them block a pack each, and runs on the ranked clocks with silent auctions and no window', async () => {
      const content = await contentOf();
      const usablePacks = () => true;
      vi.mocked(content.pickDraftPacks).mockClear();
      vi.mocked(content.pickDraftPacks).mockResolvedValueOnce(PACKS as never);
      dealMemory.recentAuction2Deals.mockResolvedValueOnce({ avoidCardKeys: ['aaaaaaaa'], lastPackIds: ['pack-last'] });
      const before = Date.now();
      const { io, emitted, started, now } = await friendlyStart(['u1', 'u2'], null, { usablePacks });
      const asked = vi.mocked(content.pickDraftPacks).mock.calls[0] as unknown[];
      expect([asked[0], asked[4], asked[5]]).toEqual([3, ['pack-last'], { seatCount: 2, usable: usablePacks }]);
      expect(started).toMatchObject({ bidClockMs: 10_000, raiseClockMs: 6_000, duelClockMs: 4_000, transfers: false, avoidCardKeys: ['aaaaaaaa'] });
      expect(started.silent?.plan.length).toBeGreaterThan(0);
      expect(started.seats).toHaveLength(2);
      // The first turn starts when the managers have been introduced, and the page is told when that is.
      expect(Date.parse(started.introEndsAt!) - before).toBe(7_000);
      expect(started.packDraft!.turnStartsAt).toBe(started.introEndsAt);
      const first = emitted.find((entry) => entry.event === 'auction2:state')!.payload.state;
      expect(first).toMatchObject({ friendly: true, transfers: false, introEndsAt: started.introEndsAt, category: null });

      for (let turn = 0; turn < 2; turn += 1) {
        vi.setSystemTime(Date.parse(now().packDraft!.turnStartsAt) + 1_000);
        const mine = now().seats.find((seat) => seat.seatId === now().packDraft!.order[turn])!;
        await service.handleAuction2BanPack(io, makeSocket(mine.userId!).socket, { matchId: started.matchId, slug: PACKS[turn].slug });
      }
      expect(now().category).toMatchObject({ slug: 'champions-league' });
      expect(Date.parse(now().firstLotAt!) - Date.now()).toBe(18_000);
      await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');
      expect(now().phase).toBe('bidding');
    });

    it('a pack the host chose is played at once, with the formations on a clock the page can show', async () => {
      const content = await contentOf();
      vi.mocked(content.pickDraftPacks).mockClear();
      const before = Date.now();
      const { io, started, now } = await friendlyStart(['u1', 'u2', 'u3'], { pack: 'la-liga', clock: 15, silent: false, transfers: true, budget: 500 });
      expect(content.pickDraftPacks).not.toHaveBeenCalled();
      expect(started.packDraft).toBeUndefined();
      expect(started).toMatchObject({ category: { slug: 'la-liga' }, bidClockMs: 15_000, raiseClockMs: 9_000, duelClockMs: 6_000, transfers: true });
      expect(started.silent).toBeUndefined();
      expect(started.seats.every((seat) => seat.budget === 500_000_000)).toBe(true);
      expect(Date.parse(started.firstLotAt!) - before).toBe(7_000 + 15_000);
      await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');
      expect(now().phase).toBe('bidding');
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(started.firstLotAt!) - 200);
    });

    it('with too few packs to draft plays the first its host may, and a table of five has no introduction', async () => {
      const { started } = await friendlyStart(['u1', 'u2', 'u3', 'u4', 'u5'], null);
      expect(started.packDraft).toBeUndefined();
      expect(started.category).toMatchObject({ slug: 'first' });
      expect(started.introEndsAt).toBeUndefined();
      expect(started.firstLotAt).toBeTruthy();
    });

    it('a friend who leaves is played on by a computer to a full squad, and finishes last', async () => {
      const { io, started, now } = await friendlyStart(['u1', 'u2', 'u3'], { pack: 'la-liga' });
      await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 2);
      const gone = makeSocket('u2');
      await service.handleAuction2Forfeit(io, gone.socket, started.matchId);
      expect(now().seats.find((seat) => seat.userId === 'u2')).toMatchObject({ forfeited: true, botTakeover: true });
      const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
      const seat = final!.seats.find((entry) => entry.userId === 'u2')!;
      expect(Object.values(seat.team.slots).flat()).toHaveLength(11);
      expect(final!.rankings!.find((entry) => entry.userId === 'u2')).toMatchObject({ rank: 3, forfeited: true });
    });
  });

  it('begins closing a friendly table before slow reward writes can block Play Again', async () => {
    const { io } = makeIo(new Map());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const state = store.states.get(started.matchId) as Auction2MatchState;
    store.states.set(started.matchId, { ...state, origin: 'lobby', sourceLobbyId: 'table' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, state => state?.phase === 'finished');
    expect(closeTable).toHaveBeenCalledWith(io, expect.objectContaining({ sourceLobbyId: 'table', phase: 'finished' }));
    expect(closeTable.mock.invocationCallOrder[0]).toBeLessThan(persist.fn.mock.invocationCallOrder[0]!);
  });

  it('plays a whole match on timers alone: four full squads, a league, a final, rewards', async () => {
    const connected = new Map([['u1', [{ id: 's1', data: {} as Record<string, unknown>, leave: () => undefined }]]]);
    const { io, emitted } = makeIo(connected);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    connected.get('u1')![0].data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);

    const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(final?.phase).toBe('finished');
    for (const seat of final!.seats) {
      // Bot managers pick their own shape; every seat fills the eleven its formation asks for.
      for (const position of ['GK', 'DEF', 'MID', 'FWD'] as const) {
        expect(seat.team.slots[position]).toHaveLength(seat.team.formation.required[position]);
      }
      expect(Object.values(seat.team.formation.required).reduce((sum, count) => sum + count, 0)).toBe(11);
      expect(seat.budget).toBeGreaterThanOrEqual(0);
    }
    expect(final!.tournament!.league).toHaveLength(12);
    expect(final!.rankings!.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
    expect(persist.fn).toHaveBeenCalledTimes(1);

    const finished = emitted.filter((e) => e.event === 'auction2:finished');
    expect(finished).toHaveLength(1);
    expect(finished[0].target).toBe('user:u1');
    expect(finished[0].payload).toMatchObject({ matchId: started.matchId, auctionPoints: 10 });

    // The human never bid, so every one of his players was a forced signing — and he still has eleven.
    const human = final!.seats.find((seat) => seat.userId === 'u1')!;
    expect(final!.completedLots.filter((lot) => lot.winnerSeatId === human.seatId)).toHaveLength(11);
  });

  it('tells a page that reads patches only what changed, and from those it rebuilds every state the others get', async () => {
    const connected = new Map([['u1', [{ id: 's1', data: {} as Record<string, unknown>, leave: () => undefined }]]]);
    const { io, emitted } = makeIo(connected);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    connected.get('u1')![0].data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');

    const table = emitted.filter((e) => e.target === `match:${started.matchId}` && (e.event === 'auction2:state' || e.event === 'auction2:patch'));
    // The start goes whole to everybody: nobody holds the match yet.
    expect(table[0]).toMatchObject({ event: 'auction2:state', payload: { event: { type: 'match_started' } } });
    expect(table[0].except).toBeUndefined();
    let held = structuredClone(table[0].payload.state);
    let patched = 0;
    let whole = 0;
    for (const { event, payload, except } of table.slice(1)) {
      if (event === 'auction2:patch') {
        const wire = JSON.parse(JSON.stringify(payload));
        expect(wire.fromVersion).toBe(held.version);
        for (const { path, ...op } of wire.ops) {
          const parent = path.slice(0, -1).reduce((node: any, key: string | number) => node[key], held);
          if ('value' in op) parent[path.at(-1)] = op.value;
          else delete parent[path.at(-1)];
        }
        patched += JSON.stringify(wire).length;
        continue;
      }
      expect(except).toEqual(['auction2:patch-readers']);
      expect(held).toEqual(JSON.parse(JSON.stringify(payload.state)));
      whole += JSON.stringify(payload).length;
    }
    expect(held.phase).toBe('finished');
    expect(patched).toBeLessThan(whole / 8);
  });

  it('spares the whole table only to a socket that says it reads patches', async () => {
    const { io } = makeIo(new Map());
    const page = makeSocket('u1');
    const readsPatches = () => page.raw.rooms.has('auction2:patch-readers');
    await service.handleAuction2Sync(io, page.socket);
    expect(readsPatches()).toBe(false);
    await service.handleAuction2Sync(io, page.socket, undefined, true);
    expect(readsPatches()).toBe(true);
    // Another page on the same connection that does not read them.
    await service.handleAuction2Sync(io, page.socket);
    expect(readsPatches()).toBe(false);
  });

  it('sends a returning page the state as it is once the page is in the room, not as it was before', async () => {
    const { io } = makeIo(new Map());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');
    const page = makeSocket('u1');
    const join = page.raw.join;
    const saved = store.states.get(started.matchId) as Auction2MatchState;
    // The other server saves, and tells the room, just before this page is in it.
    page.raw.join = (name: string) => { store.states.set(started.matchId, { ...saved, version: saved.version + 1 }); join(name); };
    await service.handleAuction2Sync(io, page.socket, started.matchId);
    expect(page.sent[0]).toMatchObject({ event: 'auction2:state', payload: { stateVersion: saved.version + 1 } });

    const late = makeSocket('u1');
    late.raw.join = (name: string) => { store.states.set(started.matchId, { ...saved, version: saved.version + 2, phase: 'finished' }); join(name); late.raw.rooms.add(name); };
    await service.handleAuction2Sync(io, late.socket, started.matchId);
    expect(late.sent[0]).toMatchObject({ event: 'auction2:state', payload: { state: { phase: 'finished' } } });
    expect(late.raw.rooms.size).toBe(0);
    expect(late.raw.data.matchId).toBeUndefined();
  });

  it('a connection lost while it is being seated leaves its grace clock running, and its match to come back to', async () => {
    const { io } = makeIo(new Map<string, any[]>());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');
    const clock = `auction2_disconnect:${started.matchId}:u1`;
    const away = () => (store.states.get(started.matchId) as Auction2MatchState).seats[0].awaySince;
    const { cancelRealtimeTimer } = await import('../../src/realtime/realtime-timer-scheduler.js');
    const load = store.load;
    for (const when of ['joining', 'the clock is stopped', 'the second read']) {
      timers.pending.set(clock, { kind: 'auction2_disconnect', dueAt: Date.now() + 60_000, payload: {} });
      const page = makeSocket('u1');
      const { join } = page.raw;
      const drop = () => { page.raw.disconnected = true; page.raw.rooms.clear(); };
      if (when === 'joining') page.raw.join = (name: string) => { join(name); drop(); };
      if (when === 'the clock is stopped') vi.mocked(cancelRealtimeTimer).mockImplementationOnce(async () => { drop(); timers.pending.delete(clock); });
      if (when === 'the second read') page.raw.join = (name: string) => { join(name); store.load = async (id) => { store.load = load; drop(); return load(id); }; };
      await service.auction2LifecycleService.rejoinOnConnect(io, page.socket);
      expect(timers.pending.has(clock), when).toBe(true);
      expect(away(), when).toBeTruthy();
      expect(store.userIndex.get('u1'), when).toBe(started.matchId);
    }
  });

  it('a second read that fails is tried again: a replay left in another tab meanwhile stays left', async () => {
    const { io } = makeIo(new Map());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const page = makeSocket('u1');
    const { join } = page.raw;
    const load = store.load;
    const saved = store.states.get(started.matchId) as Auction2MatchState;
    page.raw.join = (name: string) => {
      join(name);
      store.states.set(started.matchId, { ...saved, seats: saved.seats.map((seat) => (seat.userId === 'u1' ? { ...seat, leftReplay: true } : seat)) });
      store.load = async () => { store.load = load; throw new Error('redis blip'); };
    };
    await service.handleAuction2Sync(io, page.socket, started.matchId);
    expect(page.sent.filter(({ event }) => event === 'auction2:state')).toEqual([]);
    expect(page.raw.data.matchId).toBeUndefined();
  });

  it('a second read that fails twice seats him with the first', async () => {
    const { io } = makeIo(new Map());
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const page = makeSocket('u1');
    const { join } = page.raw;
    const load = store.load;
    let failures = 0;
    page.raw.join = (name: string) => { join(name); store.load = async () => { if (++failures === 2) store.load = load; throw new Error('redis away'); }; };
    await service.handleAuction2Sync(io, page.socket, started.matchId);
    expect(page.sent[0]).toMatchObject({ event: 'auction2:state', payload: { matchId: started.matchId } });
    expect(page.raw.rooms.has(`match:${started.matchId}`)).toBe(true);
  });

  it('a manager who leaves the replay leaves no gap in what the others follow', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    connected.set('u2', [makeSocket('u2').raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1', 'u2'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    for (const user of ['u1', 'u2']) timers.pending.delete(`auction2_disconnect:${started.matchId}:${user}`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);
    const told = emitted.at(-2)!;
    expect(told).toMatchObject({ event: 'auction2:patch', except: 'user:u1', payload: { event: { type: 'sync' } } });
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    const patches = emitted.filter((e) => e.event === 'auction2:patch').map((e) => e.payload);
    for (let index = 1; index < patches.length; index++) expect(patches[index].fromVersion).toBe(patches[index - 1].stateVersion);
  });

  describe('an account that sees ratings early', () => {
    const isState = (e: Emitted) => e.event === 'auction2:state' || e.event === 'auction2:patch';
    /** Rebuilds what a page in `target` holds, checking the whole state sent beside each patch against it. */
    const follow = (sent: Emitted[], look: (state: any) => void) => {
      let held: any = null;
      for (const { event, payload } of sent) {
        const wire = JSON.parse(JSON.stringify(payload));
        if (event === 'auction2:state') {
          if (held) expect(held).toEqual(wire.state);
          held = wire.state;
        } else {
          expect(wire.fromVersion).toBe(held.version);
          for (const { path, ...op } of wire.ops) {
            const parent = path.slice(0, -1).reduce((node: any, key: string | number) => node[key], held);
            if ('value' in op) parent[path.at(-1)] = op.value;
            else delete parent[path.at(-1)];
          }
        }
        look(held);
      }
    };
    const openLot = (state: any) => (state.currentLot && state.currentLot.resolution === null && state.currentLot.positionGroup !== 'MGR' ? state.currentLot : null);

    it.each(['queue', 'lobby'])('is told the rating of every open lot, and the rest of the table is not (%s)', async (origin) => {
      const connected = new Map<string, any[]>([[VIEWER, [makeSocket(VIEWER).raw]], ['u2', [makeSocket('u2').raw]]]);
      const { io, emitted } = makeIo(connected);
      const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans(VIEWER, 'u2'), locale: 'en', ...(origin === 'lobby' ? { origin, sourceLobbyId: 'l1' } : {}) } as never);
      for (const user of [VIEWER, 'u2']) timers.pending.delete(`auction2_disconnect:${started.matchId}:${user}`);
      await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
      const table = `match:${started.matchId}`;
      const his = `${table}:ratings`;

      const shared = emitted.filter((e) => e.target === table && isState(e));
      const own = emitted.filter((e) => e.target === his && isState(e));
      // His room is closed by its own name: a friendly table's teardown has emptied the shared one by then.
      expect(emitted).toContainEqual({ target: his, event: 'socketsLeave', payload: his });
      expect(own).toHaveLength(shared.length);
      // Nobody is sent both: the shared copy skips his room every time.
      for (const { except } of shared) expect(except).toContain(his);

      let lots = 0;
      follow(own, (state) => { const lot = openLot(state); if (lot) { lots += 1; expect(typeof lot.footballer.rating).toBe('number'); } });
      expect(lots).toBeGreaterThan(20);
      follow(shared, (state) => { const lot = openLot(state); if (lot) expect(lot.footballer.rating).toBeUndefined(); });
    });

    it('puts only his page in the ratings room, sends it the rating on a return, and takes it out when he leaves', async () => {
      const connected = new Map<string, any[]>();
      const { io } = makeIo(connected);
      const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans(VIEWER, 'u2'), locale: 'en' });
      await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');
      const his = `match:${started.matchId}:ratings`;
      const page = makeSocket(VIEWER);
      const rival = makeSocket('u2');
      connected.set(VIEWER, [page.raw]);
      connected.set('u2', [rival.raw]);
      await service.handleAuction2Sync(io, page.socket, started.matchId, true);
      await service.handleAuction2Sync(io, rival.socket, started.matchId, true);
      expect(page.raw.rooms.has(his)).toBe(true);
      expect(rival.raw.rooms.has(his)).toBe(false);
      expect(typeof page.sent[0].payload.state.currentLot.footballer.rating).toBe('number');
      expect(rival.sent[0].payload.state.currentLot.footballer.rating).toBeUndefined();
      await service.handleAuction2Forfeit(io, page.socket, started.matchId);
      expect(page.raw.rooms.has(his)).toBe(false);
    });
  });

  it('never tells a client a rating before the sale, or which seats are bots', async () => {
    const connected = new Map([['u1', [{ id: 's1', data: {} as Record<string, unknown>, leave: () => undefined }]]]);
    const { io, emitted } = makeIo(connected);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    connected.get('u1')![0].data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');

    const states = emitted.filter((e) => e.event === 'auction2:state').map((e) => e.payload);
    expect(states.length).toBeGreaterThan(50);
    let sawBidding = false;
    let sawSold = false;
    for (const payload of states) {
      const text = JSON.stringify(payload);
      expect(text).not.toContain('isBot');
      expect(text).not.toContain('botProfile');
      expect(text).not.toContain('trueValue');
      const lot = payload.state.currentLot;
      if (!lot) continue;
      if (payload.state.phase === 'bidding' || lot.resolution === 'unsold') {
        sawBidding = sawBidding || payload.state.phase === 'bidding';
        expect(lot.footballer.rating).toBeUndefined();
      } else if (lot.resolution === 'sold' || lot.resolution === 'assigned') {
        sawSold = true;
        expect(typeof lot.footballer.rating).toBe('number');
      }
    }
    expect(sawBidding).toBe(true);
    expect(sawSold).toBe(true);
    // Events a client can animate from.
    const kinds = new Set(states.map((payload) => payload.event.type));
    for (const kind of ['match_started', 'lot_opened', 'bid', 'lot_settled', 'tournament_started', 'finished']) {
      expect(kinds).toContain(kind);
    }
  });

  it('takes a human bid, resets the clock, and refuses bids on a closed lot', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const { socket, raw, sent } = makeSocket('u1');
    connected.set('u1', [raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = started.matchId;

    const open = await runUntil(io, started.matchId, (state) => (
      state?.phase === 'bidding' && state.currentLot!.eligibleSeatIds.includes('seat-human-1') && state.currentLot!.bids.length === 0
    ));
    const lot = open!.currentLot!;
    const clockBefore = lot.clockEndsAt!;
    vi.setSystemTime(Date.now() + 2_000);

    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 3_000_000 });
    const after = store.states.get(started.matchId) as Auction2MatchState;
    expect(sent.filter((s) => s.event === 'auction2:error')).toHaveLength(0);
    expect(after.currentLot!.highestBidderSeatId).toBe('seat-human-1');
    // Ranked: the opening clock ran ten seconds; once the lot has a bid every bid restarts a six-second one.
    expect(clockBefore).toBeTruthy();
    expect(Date.parse(after.currentLot!.clockEndsAt!)).toBe(Date.now() + 6_000);
    expect(emitted.at(-1)!.payload.event).toEqual({ type: 'bid', seatId: 'seat-human-1', amount: 3_000_000 });

    // Bidding against yourself, and bidding on a lot that is not the open one.
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 4_000_000 });
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: 'another-lot', amount: 5_000_000 });
    const errors = sent.filter((s) => s.event === 'auction2:error').map((s) => s.payload.code);
    // Each refusal says why: he already leads; the lot is closed.
    expect(errors).toEqual(['auction2_bid_leader', 'auction2_lot_closed']);

    // A stranger cannot bid in someone else's match.
    const stranger = makeSocket('intruder');
    await service.handleAuction2Bid(io, stranger.socket, { matchId: started.matchId, lotId: lot.lotId, amount: 9_000_000 });
    expect(stranger.sent.map((s) => s.payload.code)).toEqual(['auction2_not_in_match']);
  });

  it('waits longer for a busy table for what a player does than for a timer', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const { socket, raw } = makeSocket('u1');
    connected.set('u1', [raw]);
    const { matchId } = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = matchId;
    const mutate = vi.spyOn(store, 'mutate');
    const waits = async (run: () => Promise<unknown>) => { mutate.mockClear(); await run(); return mutate.mock.calls.map(([, , options]) => options.lockWaitMs); };
    try {
      const lotId = 'any';
      for (const run of [
        () => service.runAuction2AdvanceTimer(io, { kind: 'auction2_advance', matchId }),
        () => service.runAuction2ClockTimer(io, { kind: 'auction2_clock', matchId, lotId, clockEndsAt: '' }),
        () => service.runAuction2BotTimer(io, { kind: 'auction2_bot', matchId, lotId, seatId: 'seat-human-1', stateVersion: 0 }),
        () => service.runAuction2DisconnectTimer(makeIo(new Map()).io, { kind: 'auction2_disconnect', matchId, userId: 'nobody' }),
      ]) expect(await waits(run)).toEqual([undefined]);
      for (const act of [
        () => service.handleAuction2Bid(io, socket, { matchId, lotId, amount: 1 }),
        () => service.handleAuction2Out(io, socket, { matchId, lotId }),
        () => service.handleAuction2Formation(io, socket, { matchId, formation: '4-3-3' } as never),
        () => service.handleAuction2Lineup(io, socket, { matchId, formation: '4-3-3', order: [] } as never),
        () => service.handleAuction2Tactic(io, socket, { matchId, tactic: 'balanced' } as never),
        () => service.handleAuction2Transfer(io, socket, { matchId, choice: null } as never),
        () => service.handleAuction2Forfeit(io, socket, matchId),
      ]) expect(await waits(act)).toEqual([AUCTION2_PLAYER_LOCK_WAIT_MS]);
    } finally { mutate.mockRestore(); }
  });

  it('refuses a bid that arrives after the clock (plus grace) ran out', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const { socket, raw, sent } = makeSocket('u1');
    connected.set('u1', [raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = started.matchId;
    const open = await runUntil(io, started.matchId, (state) => (
      state?.phase === 'bidding' && state.currentLot!.eligibleSeatIds.includes('seat-human-1')
    ));
    const lot = open!.currentLot!;
    vi.setSystemTime(Date.parse(lot.clockEndsAt!) + 5_000);
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 200_000_000 });
    expect(sent.map((s) => s.payload.code)).toEqual(['auction2_lot_closed']);
  });

  it('forfeits a manager who stays disconnected, and the others play on', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    const b = makeSocket('u2');
    connected.set('u1', [a.raw]);
    connected.set('u2', [b.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1', 'u2'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    b.raw.data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u2`);
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 5);

    // u2 drops: the grace timer is armed, and when it fires with him still gone his seat forfeits.
    connected.set('u2', []);
    await service.auction2LifecycleService.handleSocketDisconnect(io, b.socket);
    expect(timers.pending.has(`auction2_disconnect:${started.matchId}:u2`)).toBe(true);

    const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(final?.phase).toBe('finished');
    const quitter = final!.seats.find((seat) => seat.userId === 'u2')!;
    expect(quitter.forfeited).toBe(true);
    expect(final!.rankings!.at(-1)).toMatchObject({ userId: 'u2', forfeited: true, rank: 4 });
    expect([final!.tournament!.final.homeSeatId, final!.tournament!.final.awaySeatId]).not.toContain(quitter.seatId);
    const stayer = final!.seats.find((seat) => seat.userId === 'u1')!;
    expect(Object.values(stayer.team.slots).flat()).toHaveLength(11);
    expect(store.userIndex.has('u2')).toBe(false);
  });

  it('keeps the seat of a manager who reconnects inside the grace period', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    connected.set('u1', []);
    await service.auction2LifecycleService.handleSocketDisconnect(io, a.socket);
    expect(timers.pending.has(`auction2_disconnect:${started.matchId}:u1`)).toBe(true);

    const back = makeSocket('u1');
    connected.set('u1', [back.raw]);
    expect(await service.auction2LifecycleService.rejoinOnConnect(io, back.socket)).toBe(true);
    expect(back.raw.data.matchId).toBe(started.matchId);
    expect(timers.pending.has(`auction2_disconnect:${started.matchId}:u1`)).toBe(false);
    expect(back.sent[0]).toMatchObject({ event: 'auction2:state', payload: { event: { type: 'sync' } } });
  });

  it('drops the match when the only human quits during the auction', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 2);
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);
    expect(store.states.has(started.matchId)).toBe(false);
    expect(persist.fn).not.toHaveBeenCalled();
    expect(a.raw.data.matchId).toBeUndefined();
  });

  it('a ranked table the only human left plays on to its end, so his result comes when it would with people still there', async () => {
    rank.on = true;
    try {
      const connected = new Map<string, any[]>();
      const { io } = makeIo(connected);
      const a = makeSocket('u1');
      connected.set('u1', [a.raw]);
      const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
      // Its roster bots count the match for their day once it is on.
      expect(countRated).toHaveBeenCalledWith(started.matchId, ['roster-0', 'roster-1', 'roster-2']);
      a.raw.data.matchId = started.matchId;
      await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 2);
      await service.handleAuction2Forfeit(io, a.socket, started.matchId);
      expect(a.raw.data.matchId).toBeUndefined();
      expect(rank.finished.filter((f) => f.matchId === started.matchId)).toHaveLength(0);

      const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
      expect(final!.rankings!.find((r) => r.userId === 'u1')!.forfeited).toBe(true);
      expect(rank.finished.filter((f) => f.matchId === started.matchId).map((f) => f.phase)).toEqual(['finished']);
    } finally {
      rank.on = false;
    }
  });

  it('a table called off while it is being made is not saved', async () => {
    const { io } = makeIo(new Map());
    let looks = 0;
    await expect(service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en', origin: 'practice' }, {
      stillWanted: async () => { looks += 1; return looks === 1; }, claimSeating: () => true,
    })).rejects.toThrow();
    expect([looks, store.states.size]).toEqual([2, 0]);
  });

  it('a ranked table that cannot be rated does not start (its tickets are refunded, not spent on an unrated game)', async () => {
    rank.on = true;
    rank.admit = false;
    try {
      const { io } = makeIo(new Map());
      await expect(service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' })).rejects.toThrow(/could not be rated/);
      expect(store.states.size).toBe(0);
    } finally {
      rank.on = false;
      rank.admit = undefined;
    }
  });

  it('a ranked table the roster cannot fill does not start (no one-off seat at a rated table)', async () => {
    rank.on = true;
    rank.rosterShort = true;
    countRated.mockClear();
    const { releaseAuctionReservations } = await import('../../src/realtime/services/auction-bot-reservation.service.js');
    try {
      const { io } = makeIo(new Map());
      await expect(service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' })).rejects.toThrow(/could not be rated/);
      expect(store.states.size).toBe(0);
      expect(releaseAuctionReservations).toHaveBeenCalledWith(expect.any(String), 'seating_failed');
      // Nobody played: no bot used up a match of its day.
      expect(countRated).not.toHaveBeenCalled();
    } finally {
      rank.on = false;
      rank.rosterShort = false;
    }
  });

  it('a rated table saved before its start failed keeps its bots seated and counts them once', async () => {
    rank.on = true;
    store.failAfterSave = true;
    countRated.mockClear();
    const { releaseAuctionReservations } = await import('../../src/realtime/services/auction-bot-reservation.service.js');
    vi.mocked(releaseAuctionReservations).mockClear();
    try {
      const { io } = makeIo(new Map());
      await expect(service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' })).rejects.toThrow(/index write failed/);
      expect(releaseAuctionReservations).not.toHaveBeenCalled();
      expect(countRated).toHaveBeenCalledTimes(1);
      expect(countRated).toHaveBeenCalledWith(expect.any(String), ['roster-0', 'roster-1', 'roster-2']);
    } finally {
      rank.on = false;
      store.failAfterSave = false;
    }
  });

  it('a rated table whose state could not be saved is taken back from the rank layer (it never started)', async () => {
    rank.on = true;
    store.failSave = true;
    try {
      const { io } = makeIo(new Map());
      await expect(service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' })).rejects.toThrow(/claim lost/);
      expect(rank.withdrawn).toHaveLength(1);
    } finally {
      rank.on = false;
      store.failSave = false;
      rank.withdrawn.length = 0;
    }
  });

  it('a rated table plays on to its end even if the ranked switch goes off meanwhile', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    rank.on = true;
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    rank.on = false;
    a.raw.data.matchId = started.matchId;
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 1);
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);
    expect(store.states.has(started.matchId)).toBe(true);
    const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(final!.phase).toBe('finished');
  });

  it('does not punish leaving while the league is only being replayed', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);

    const final = await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(final!.seats.find((seat) => seat.userId === 'u1')!.forfeited).toBeFalsy();
    expect(final!.rankings!.find((r) => r.userId === 'u1')!.forfeited).toBe(false);
    expect(emitted.filter((e) => e.event === 'auction2:finished')).toHaveLength(1);
  });

  it('a tab that asks for a replay its player left in another tab is not seated in it again', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);
    const other = makeSocket('u1');
    await service.handleAuction2Sync(io, other.socket, started.matchId);
    expect(other.sent).toEqual([{ event: 'auction2:error', payload: expect.objectContaining({ code: 'auction2_match_not_found', meta: { matchId: started.matchId, reason: 'left' } }) }]);
    expect(other.raw.data.matchId).toBeUndefined();
  });

  it('what a player leaves the replay with stays: no late choice from another tab, and no podium for it either', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);
    const other = makeSocket('u1');
    const version = (await store.load(started.matchId))!.version;
    await service.handleAuction2Tactic(io, other.socket, { matchId: started.matchId, tactic: 'attack', ready: true } as never);
    expect((await store.load(started.matchId))!.version).toBe(version);
    expect(other.sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_forfeited' } });
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    const late = makeSocket('u1');
    await service.handleAuction2Sync(io, late.socket, started.matchId);
    expect(late.sent).toEqual([{ event: 'auction2:error', payload: expect.objectContaining({ meta: { matchId: started.matchId, reason: 'left' } }) }]);
  });

  it.each([['queue', 'board'], ['queue', 'room'], ['queue', 'unknown'], ['lobby', 'board']] as const)('someone already in another match changes nothing in a rated league (%s, %s)', async (origin, elsewhere) => {
    const { roomRepo } = await import('../../src/modules/room/room.repo.js');
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en', origin, ...(origin === 'lobby' ? { sourceLobbyId: 'l1' } : {}) } as never);
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    const session = vi.spyOn(userSessionGuardService, 'resolveState').mockImplementation(() => (elsewhere === 'unknown' ? new Promise(() => undefined) : Promise.resolve({ activeMatchId: elsewhere === 'board' ? 'board-2' : null } as never)));
    // Kick Off is a room game: its seats are kept apart.
    const room = vi.spyOn(roomRepo, 'liveMatchForUser').mockResolvedValue(elsewhere === 'room' ? { id: 'kick-off', game: 'zone_match', lobby_id: null } as never : null);
    const version = (await store.load(started.matchId))!.version;
    try {
      await service.handleAuction2Tactic(io, a.socket, { matchId: started.matchId, tactic: 'attack', ready: true } as never);
      await service.handleAuction2Transfer(io, a.socket, { matchId: started.matchId, choice: null } as never);
    } finally { session.mockRestore(); room.mockRestore(); }
    expect((await store.load(started.matchId))!.version).toBe(version);
    const codes = a.sent.filter(({ event }) => event === 'auction2:error').map(({ payload }) => payload.code);
    // A check without an answer holds up nobody's few seconds to choose.
    if (origin === 'queue' && elsewhere !== 'unknown') expect(codes).toEqual(['auction2_busy_elsewhere', 'auction2_transfer_refused']);
    else expect(codes).not.toContain('auction2_busy_elsewhere');
  });

  it('a tactic that was taken is confirmed to the player alone', async () => {
    const { AUCTION2_TOURNAMENT_TIMELINE: timeline } = await import('../../src/modules/auction/v2/auction2.constants.js');
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en', origin: 'lobby', sourceLobbyId: 'l1' } as never);
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    const live = await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    // The first team talk.
    vi.setSystemTime(Date.parse(live!.tournamentStartedAt!) + timeline.introMs + timeline.changeAfterMatchday * (timeline.matchdayMs + timeline.tableMs) + 500);
    a.sent.length = 0;
    emitted.length = 0;
    await service.handleAuction2Tactic(io, a.socket, { matchId: started.matchId, tactic: 'counter', ready: true } as never);
    expect(a.sent.map(({ event, payload }) => [event, payload.own?.nextTactic ?? payload.code])).toEqual([['auction2:state', 'counter']]);
    expect(JSON.stringify(emitted)).not.toContain('nextTactic');
  });

  it('a podium whose pay cannot be read says it is still on its way', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    persist.fn.mockResolvedValueOnce(null as never);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    a.sent.length = 0;
    await service.handleAuction2Sync(io, a.socket, started.matchId);
    expect(a.sent.map(({ event, payload }) => [event, payload.payoutPending])).toEqual([['auction2:state', undefined], ['auction2:finished', true]]);
  });

  it('a table paid by a server that did not write down the amounts: the page keeps the pay it shows', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    persist.fn.mockResolvedValueOnce({ persisted: true, coinsByUserId: {}, unrecorded: true } as never);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    a.sent.length = 0;
    await service.handleAuction2Sync(io, a.socket, started.matchId);
    expect(a.sent.map(({ event }) => event)).toEqual(['auction2:state']);
  });

  it.each(['same', 'another', 'unknown'] as const)('a formation that waited while its connection went, and he came back on the %s one', async (where) => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const { socket, raw } = makeSocket('u1');
    connected.set('u1', [raw]);
    const { matchId } = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const target = store as unknown as { getPresence?: unknown };
    const original = target.getPresence;
    let generation = 1;
    target.getPresence = async () => { if (where === 'unknown') throw new Error('Redis went away'); return generation; };
    const real = store.mutate;
    const before = (await store.load(matchId))!.version;
    const mutate = vi.spyOn(store, 'mutate').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      await Promise.resolve();
      (socket as unknown as { disconnected: boolean }).disconnected = true;
      await real(matchId, (state) => ({
        kind: 'save', map: () => null,
        state: { ...state, seats: state.seats.map((seat) => (seat.userId === 'u1' ? { ...seat, awaySince: new Date().toISOString() } : seat)) },
      }) as never);
      if (where === 'another') generation = 2;
      return real(...args);
    });
    try {
      await service.handleAuction2Formation(io, socket, { matchId, formation: '4-3-3' } as never);
      const after = (await store.load(matchId))!;
      expect(after.version - before).toBe(where === 'same' ? 2 : 1);
      expect(after.seats.find((seat) => seat.userId === 'u1')!.awaySince).toBeTruthy();
    } finally { mutate.mockRestore(); target.getPresence = original; }
  });

  it.each(['formation', 'lineup'] as const)('two quick %s taps are saved in the order they were made, however long the first waits for the table', async (choice) => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const { socket, raw } = makeSocket('u1');
    connected.set('u1', [raw]);
    const { matchId } = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const saved: string[] = [];
    let free!: () => void;
    const busy = new Promise<void>((resolve) => { free = resolve; });
    const mutate = vi.spyOn(store, 'mutate')
      .mockImplementation(async () => { saved.push('second'); throw new Error('enough'); })
      .mockImplementationOnce(async () => { await busy; saved.push('first'); throw new Error('enough'); });
    const tap = () => (choice === 'formation'
      ? service.handleAuction2Formation(io, socket, { matchId, formation: '4-3-3' } as never)
      : service.handleAuction2Lineup(io, socket, { matchId, formation: '4-3-3', order: [] } as never));
    try {
      const both = [tap(), tap()];
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(saved).toEqual([]);
      free();
      await Promise.all(both);
      expect(saved).toEqual(['first', 'second']);
    } finally { mutate.mockRestore(); }
  });

  it('two quick changes of tactic end on the last one, however long the first is checked', async () => {
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const { roomRepo } = await import('../../src/modules/room/room.repo.js');
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en', origin: 'queue' } as never);
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    const { AUCTION2_TOURNAMENT_TIMELINE: timeline } = await import('../../src/modules/auction/v2/auction2.constants.js');
    const live = await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    vi.setSystemTime(Date.parse(live!.tournamentStartedAt!) + timeline.introMs + timeline.changeAfterMatchday * (timeline.matchdayMs + timeline.tableMs) + 500);
    a.sent.length = 0;
    const room = vi.spyOn(roomRepo, 'liveMatchForUser').mockResolvedValue(null);
    let answer!: (value: unknown) => void;
    const session = vi.spyOn(userSessionGuardService, 'resolveState')
      .mockResolvedValue({ activeMatchId: null } as never)
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never);
    const handled: string[] = [];
    const choose = (tactic: string) => service.handleAuction2Tactic(io, a.socket, { matchId: started.matchId, tactic, ready: true } as never).then(() => handled.push(tactic));
    try {
      const both = [choose('aggressive'), choose('counter')];
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(handled).toEqual([]);
      answer({ activeMatchId: null });
      await Promise.all(both);
      expect(handled).toEqual(['aggressive', 'counter']);
      expect(a.sent.filter(({ event }) => event === 'auction2:error')).toEqual([]);
      const seat = (await store.load(started.matchId))!.seats.find((entry: { userId: string | null }) => entry.userId === 'u1')!;
      expect(seat.nextTactic ?? seat.tactic).toBe('counter');
    } finally { session.mockRestore(); room.mockRestore(); }
  });

  it.each([1, 2])('a table that could not be read (%i times) is never reported gone', async (failures) => {
    const { io } = makeIo(new Map([['u1', [makeSocket('u1').raw]]]) as never);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const load = vi.spyOn(store, 'load');
    for (let i = 0; i < failures; i += 1) load.mockRejectedValueOnce(new Error('redis blip'));
    const back = makeSocket('u1');
    await service.handleAuction2Sync(io, back.socket, started.matchId);
    load.mockRestore();
    expect(back.sent.map(({ event, payload }) => [event, payload.code])).toEqual([['auction2:error', 'auction2_action_failed']]);
  });

  it('a reconnect whose read fails keeps the pointer to the table', async () => {
    const { io } = makeIo(new Map([['u1', [makeSocket('u1').raw]]]) as never);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const load = vi.spyOn(store, 'load').mockRejectedValueOnce(new Error('redis blip'));
    await service.auction2LifecycleService.rejoinOnConnect(io, makeSocket('u1').socket).catch(() => undefined);
    load.mockRestore();
    expect(await store.getActiveMatchIdForUser('u1')).toBe(started.matchId);
  });

  it('a sweep that looks while the end is still being written keeps the match listed', async () => {
    const { io } = makeIo(new Map([['u1', [makeSocket('u1').raw]]]) as never);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    const due = vi.spyOn(store, 'listDueUnsaved').mockResolvedValueOnce([started.matchId]);
    const saved = vi.spyOn(store, 'markSaved');
    const later = vi.spyOn(store, 'retryUnsavedAt');
    await service.saveUnfinishedAuction2Results(io);
    expect([saved.mock.calls.length, later.mock.calls.length]).toEqual([0, 1]);
    for (const spy of [due, saved, later]) spy.mockRestore();
  });

  it('the sweep writes the rank before the rest, and says when it could not', async () => {
    const { io } = makeIo(new Map([['u1', [makeSocket('u1').raw]]]) as never);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    rank.writes = false;
    try {
      await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
      expect(persist.fn.mock.calls.at(-1)?.[1]).toBe(false);
      vi.setSystemTime(Date.now() + 21_000);
      rank.finished.length = 0;
      await service.saveUnfinishedAuction2Results(io);
      expect([rank.finished.length, persist.fn.mock.calls.at(-1)?.[1]]).toEqual([1, false]);
      rank.writes = true;
      vi.setSystemTime(Date.now() + 60_000);
      await service.saveUnfinishedAuction2Results(io);
      expect(persist.fn.mock.calls.at(-1)?.[1]).toBe(true);
    } finally {
      rank.writes = true;
    }
  });

  it('a result the database refused is saved by the sweep, and its player told what it paid', async () => {
    const { io, emitted } = makeIo(new Map([['u1', [makeSocket('u1').raw]]]) as never);
    const pays = persist.fn.getMockImplementation()!;
    persist.fn.mockImplementation(async () => ({ persisted: false, coinsByUserId: {} }));
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(persist.fn).toHaveBeenCalledTimes(1);

    await service.saveUnfinishedAuction2Results(io);
    expect(persist.fn).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 21_000);
    await service.saveUnfinishedAuction2Results(io);
    expect(persist.fn).toHaveBeenCalledTimes(2);
    // Still refused: tried again later, not on every sweep.
    await service.saveUnfinishedAuction2Results(io);
    expect(persist.fn).toHaveBeenCalledTimes(2);

    persist.fn.mockImplementation(async (state: Auction2MatchState) => { await store.markSaved(state.matchId); return pays(state); });
    vi.setSystemTime(Date.now() + 60_000);
    emitted.length = 0;
    await service.saveUnfinishedAuction2Results(io);
    const told = emitted.filter((e) => e.event === 'auction2:finished');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ target: 'user:u1', payload: { matchId: started.matchId, auctionPoints: 10 } });
    expect(told[0]!.payload.coins).toBeGreaterThan(0);
    await service.saveUnfinishedAuction2Results(io);
    expect(persist.fn).toHaveBeenCalledTimes(3);
  });

  it('however long the database stays away, the next try is minutes off, and nobody is told "0 coins" meanwhile', async () => {
    const { io, emitted } = makeIo(new Map([['u1', [makeSocket('u1').raw]]]) as never);
    persist.fn.mockImplementation(async () => ({ persisted: false, coinsByUserId: {} }));
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(emitted.find((e) => e.event === 'auction2:finished')!.payload).toMatchObject({ payoutPending: true });
    vi.setSystemTime(Date.now() + 5 * 60 * 60_000);
    await service.saveUnfinishedAuction2Results(io);
    expect(persist.fn).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await service.saveUnfinishedAuction2Results(io);
    expect(persist.fn).toHaveBeenCalledTimes(3);
  });

  it('tells every tab of a manager who gave up his seat, so none keeps dead controls', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    connected.set('u2', [makeSocket('u2').raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1', 'u2'), locale: 'en' });
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 1);
    await service.handleAuction2Forfeit(io, a.socket, started.matchId);
    // The code every released client already leaves the match on.
    expect(emitted.filter((e) => e.event === 'auction2:error')).toEqual([
      { target: 'user:u1', event: 'auction2:error', payload: expect.objectContaining({ code: 'auction2_match_not_found', meta: { matchId: started.matchId, reason: 'quit' } }) },
    ]);
  });

  it('a manager who comes back after the end gets the podium and his payout; one who lost his seat is told so', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const b = makeSocket('u2');
    connected.set('u1', [makeSocket('u1').raw]);
    connected.set('u2', [b.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1', 'u2'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 1);
    await service.handleAuction2Forfeit(io, b.socket, started.matchId);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');

    const back = makeSocket('u1');
    await service.handleAuction2Sync(io, back.socket, started.matchId);
    expect(back.sent.map((m) => m.event)).toEqual(['auction2:state', 'auction2:finished']);
    expect(back.sent[0]!.payload.state.phase).toBe('finished');
    expect(back.sent[1]!.payload).toMatchObject({ matchId: started.matchId, auctionPoints: 10 });
    // Seeing the podium is not being in a match.
    expect(back.raw.data.matchId).toBeUndefined();
    expect(await service.syncAuction2Socket(io, makeSocket('u1').socket, started.matchId)).toBe(false);

    const quitter = makeSocket('u2');
    await service.handleAuction2Sync(io, quitter.socket, started.matchId);
    expect(quitter.sent).toEqual([{ event: 'auction2:error', payload: expect.objectContaining({ code: 'auction2_match_not_found', meta: { matchId: started.matchId, reason: 'quit' } }) }]);
    const stranger = makeSocket('u9');
    await service.handleAuction2Sync(io, stranger.socket, started.matchId);
    expect(stranger.sent[0]).toMatchObject({ event: 'auction2:error', payload: { meta: { matchId: started.matchId, reason: 'gone' } } });
    // An id that may be a classic auction's: nothing is said about a match this mode does not know.
    const classic = makeSocket('u1');
    expect(await service.returnToAuction2(io, classic.socket, 'some-classic-table', { quietIfUnknown: true })).toBe(false);
    expect(classic.sent).toEqual([]);
  });

  it('a seat given up by a long absence is told apart from one its manager quit', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    connected.set('u2', [makeSocket('u2').raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1', 'u2'), locale: 'en' });
    await runUntil(io, started.matchId, (state) => (state?.completedLots.length ?? 0) >= 1);
    vi.advanceTimersByTime(60_000);
    await service.runAuction2DisconnectTimer(io, { kind: 'auction2_disconnect', matchId: started.matchId, userId: 'u1' });
    const back = makeSocket('u1');
    await service.handleAuction2Sync(io, back.socket, started.matchId);
    expect(back.sent[0]).toMatchObject({ event: 'auction2:error', payload: { meta: { matchId: started.matchId, reason: 'forfeited' } } });
  });

  it('a result saved late is not announced to someone already at another table, nor by a server that lost the save to another', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    connected.set('u1', [makeSocket('u1').raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    persist.fn.mockResolvedValueOnce(null);
    await runUntil(io, started.matchId, (state) => state?.phase === 'finished');
    expect(emitted.filter((e) => e.event === 'auction2:finished')).toEqual([]);

    const next = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    expect(await store.getActiveMatchIdForUser('u1')).toBe(next.matchId);
    vi.setSystemTime(Date.now() + 60_000);
    await service.saveUnfinishedAuction2Results(io);
    expect(emitted.filter((e) => e.event === 'auction2:finished')).toEqual([]);
  });

  it('never lets a late formation save push the first lot back to the longer wait', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    const key = `auction2_advance:${started.matchId}`;
    const before = await store.load(started.matchId);
    const original = timers.pending.get(key)!.dueAt;

    await service.handleAuction2Formation(io, a.socket, { matchId: started.matchId, formation: '4-3-3', ready: true });
    const shortened = timers.pending.get(key)!.dueAt;
    expect(shortened).toBeLessThan(original);

    // A save that read the match before the table was ready reaches the scheduler last.
    await service.scheduleAuction2Timers(before as any);
    expect(timers.pending.get(key)!.dueAt).toBe(shortened);
  });
  it('says why a bid or a fold is refused, each reason with its own code', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const { socket, raw, sent } = makeSocket('u1');
    connected.set('u1', [raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = started.matchId;
    const open = await runUntil(io, started.matchId, (state) => (
      state?.phase === 'bidding' && state.currentLot!.eligibleSeatIds.includes('seat-human-1') && state.currentLot!.bids.length === 0
    ));
    const lot = open!.currentLot!;
    const codes = () => sent.filter((entry) => entry.event === 'auction2:error').map((entry) => [entry.payload.code, entry.payload.meta]);
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 290_000_000 });
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 1_000_000 });
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 3_000_000 });
    await service.handleAuction2Out(io, socket, { matchId: started.matchId, lotId: lot.lotId });
    expect(codes()).toEqual([
      ['auction2_bid_too_high', { max: 270_000_000 }],
      ['auction2_bid_too_low', { min: 3_000_000 }],
      // The bid was taken; the leader cannot then fold.
      ['auction2_fold_leader', undefined],
    ]);
    // On another lot: he folds, then tries to bid after all.
    const next = await runUntil(io, started.matchId, (state) => (
      state?.phase === 'bidding' && state.currentLot!.lotId !== lot.lotId && state.currentLot!.eligibleSeatIds.includes('seat-human-1') && state.currentLot!.highestBidderSeatId !== 'seat-human-1'
        && !state.currentLot!.outSeatIds.includes('seat-human-1')
    ));
    await service.handleAuction2Out(io, socket, { matchId: started.matchId, lotId: next!.currentLot!.lotId });
    const still = store.states.get(started.matchId) as Auction2MatchState;
    if (still.phase === 'bidding' && still.currentLot!.lotId === next!.currentLot!.lotId) {
      await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: next!.currentLot!.lotId, amount: 200_000_000 });
      expect(codes().at(-1)).toEqual(['auction2_bid_folded', undefined]);
    }
  });

  it('folds for a manager whose connection is gone within a second and a half, tells the table, and gives his seat back when he returns', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const a = makeSocket('u1');
    const b = makeSocket('u2');
    connected.set('u1', [a.raw]);
    connected.set('u2', [b.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1', 'u2'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    b.raw.data.matchId = started.matchId;
    for (const id of ['u1', 'u2']) timers.pending.delete(`auction2_disconnect:${started.matchId}:${id}`);
    await runUntil(io, started.matchId, (state) => state?.phase === 'bidding');

    // u2's connection drops: the table is told at once.
    connected.set('u2', []);
    await service.auction2LifecycleService.handleSocketDisconnect(io, b.socket);
    expect((store.states.get(started.matchId) as Auction2MatchState).seats[1].awaySince).toBeTruthy();
    expect(emitted.at(-1)).toMatchObject({ event: 'auction2:state', payload: { event: { type: 'away', seatId: 'seat-human-2' }, state: { seats: expect.arrayContaining([expect.objectContaining({ seatId: 'seat-human-2', away: true })]) } } });

    // On the next lot he needs, his seat is out of it 1.5 s after it opens, not when the clock runs down.
    const fresh = await runUntil(io, started.matchId, (state) => (
      state?.phase === 'bidding' && state.currentLot!.eligibleSeatIds.includes('seat-human-2') && state.currentLot!.bids.length === 0 && !state.currentLot!.outSeatIds.includes('seat-human-2')
        && Date.parse(state.currentLot!.startedAt) === Date.now()
    ));
    const lot = fresh!.currentLot!;
    const fold = timers.pending.get(`auction2_bot:${started.matchId}:seat-human-2`)!;
    expect(fold.dueAt).toBe(Date.parse(lot.startedAt) + 1_500);
    await runUntil(io, started.matchId, (state) => state?.currentLot?.lotId !== lot.lotId || state.currentLot.outSeatIds.includes('seat-human-2'));
    const after = store.states.get(started.matchId) as Auction2MatchState;
    const settled = after.currentLot?.lotId === lot.lotId ? after.currentLot : after.completedLots.find((entry) => entry.lotId === lot.lotId)!;
    expect(settled.outSeatIds).toContain('seat-human-2');
    expect(Date.now()).toBeLessThanOrEqual(Date.parse(lot.startedAt) + 1_500);

    // Back: the table is told, and nothing folds for him any more.
    connected.set('u2', [b.raw]);
    emitted.length = 0;
    await service.syncAuction2Socket(io, b.socket, started.matchId);
    expect((store.states.get(started.matchId) as Auction2MatchState).seats[1].awaySince).toBeUndefined();
    expect(emitted.some((entry) => entry.event === 'auction2:state' && (entry.payload as any).event.type === 'back' && (entry.payload as any).event.seatId === 'seat-human-2')).toBe(true);
    await runUntil(io, started.matchId, (state) => state?.phase === 'bidding' && state.currentLot!.eligibleSeatIds.includes('seat-human-2') && state.currentLot!.bids.length === 0 && !state.currentLot!.outSeatIds.includes('seat-human-2'));
    expect(timers.pending.has(`auction2_bot:${started.matchId}:seat-human-2`)).toBe(false);
  });

  it('never folds for a manager who is in fact connected, even if his seat is still marked away', async () => {
    const connected = new Map<string, any[]>();
    const { io } = makeIo(connected);
    const a = makeSocket('u1');
    connected.set('u1', [a.raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    a.raw.data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    const open = await runUntil(io, started.matchId, (state) => state?.phase === 'bidding' && state.currentLot!.eligibleSeatIds.includes('seat-human-1') && state.currentLot!.highestBidderSeatId !== 'seat-human-1' && !state.currentLot!.outSeatIds.includes('seat-human-1'));
    // A mark that outlived his reconnect.
    const marked = { ...open!, seats: open!.seats.map((seat) => (seat.seatId === 'seat-human-1' ? { ...seat, awaySince: new Date().toISOString() } : seat)) };
    store.states.set(started.matchId, marked);
    await service.scheduleAuction2Timers(marked);
    const fold = timers.pending.get(`auction2_bot:${started.matchId}:seat-human-1`)!;
    timers.pending.delete(`auction2_bot:${started.matchId}:seat-human-1`);
    vi.setSystemTime(fold.dueAt);
    await service.runAuction2BotTimer(io, fold.payload as never);
    const after = store.states.get(started.matchId) as Auction2MatchState;
    expect(after.seats[0].awaySince).toBeUndefined();
    expect(after.currentLot!.outSeatIds).not.toContain('seat-human-1');
  });

  it('sends a reaction to the room at the sender\'s seat, one every two seconds', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const { socket, raw } = makeSocket('u1');
    connected.set('u1', [raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = started.matchId;
    const reactions = () => emitted.filter((entry) => entry.event === 'auction2:reaction');
    await service.handleAuction2React(io, socket, { matchId: started.matchId, kind: 'shock' });
    await service.handleAuction2React(io, socket, { matchId: started.matchId, kind: 'laugh' });
    expect(reactions()).toEqual([expect.objectContaining({ target: `match:${started.matchId}`, payload: expect.objectContaining({ seatId: 'seat-human-1', kind: 'shock' }) })]);
    vi.setSystemTime(Date.now() + 2_000);
    await service.handleAuction2React(io, socket, { matchId: started.matchId, kind: 'applause' });
    expect(reactions().map((entry) => (entry.payload as any).kind)).toEqual(['shock', 'applause']);
    // Not from someone who is not at the table.
    const stranger = makeSocket('intruder');
    await service.handleAuction2React(io, stranger.socket, { matchId: started.matchId, kind: 'shock' });
    expect(reactions()).toHaveLength(2);
    expect(stranger.sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_not_in_match' } });
  });

  it('holds the silent auction live: numbers kept from the table, an old page told to reload, opened together', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const { socket, raw, sent } = makeSocket('u1');
    connected.set('u1', [raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = started.matchId;
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    const open = await runUntil(io, started.matchId, (state) => Boolean(state?.phase === 'bidding' && state.currentLot!.silentFrom));
    const lot = open!.currentLot!;
    expect(lot.footballer.rating).toBeGreaterThanOrEqual(84);
    if (!lot.eligibleSeatIds.includes('seat-human-1')) return;
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 3_000_000 });
    expect(sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_bid_failed' } });
    await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 7_000_000, sealed: true });
    const told = emitted.filter((entry) => (entry.payload as any)?.event?.type === 'sealed').at(-1);
    if (told) expect(JSON.stringify((told.payload as any).state.currentLot)).not.toMatch(/\b7000000\b/);
    if ((store.states.get(started.matchId) as Auction2MatchState).phase === 'bidding') expect(sent.at(-1)!.payload.own.sealed).toEqual({ lotId: lot.lotId, amount: 7_000_000 });
    const done = await runUntil(io, started.matchId, (state) => state?.phase === 'lot_result');
    // Every computer manager wrote or passed; nobody was left out, nothing was raised.
    expect(Object.keys(done!.currentLot!.sealed ?? {}).sort()).toEqual([...lot.eligibleSeatIds].sort());
    expect(done!.currentLot!.winningBid).toBe(Math.max(...Object.values(done!.currentLot!.sealed!).map((entry) => entry.amount)));
  });

  it('the last deal live: his choice alone, the mystery player kept secret, no bids, and matches without it unchanged', async () => {
    const { config } = await import('../../src/core/config.js');
    const before = config.AUCTION_LAST_DEAL_ENABLED;
    config.AUCTION_LAST_DEAL_ENABLED = true;
    try {
      const connected = new Map<string, any[]>();
      const { io, emitted } = makeIo(connected);
      const { socket, raw, sent } = makeSocket('u1');
      connected.set('u1', [raw]);
      const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
      raw.data.matchId = started.matchId;
      timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
      // The others buy their players; u1 passes on everything, so sooner or later a line is his alone.
      const open = await runUntil(io, started.matchId, (state) => Boolean(state?.phase === 'bidding' && state.currentLot!.deal?.seatId === 'seat-human-1'));
      const lot = open!.currentLot!;
      const mystery = lot.deal!.mystery.footballer;
      const told = emitted.filter((entry) => entry.payload?.state?.currentLot?.lotId === lot.lotId).at(-1)!;
      expect(JSON.stringify(told.payload.state.currentLot)).not.toContain(mystery.name);
      await service.handleAuction2Bid(io, socket, { matchId: started.matchId, lotId: lot.lotId, amount: 3_000_000 });
      expect(sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_bid_failed' } });
      await service.handleAuction2Deal(io, socket, { matchId: started.matchId, lotId: 'another', pick: 'named' });
      expect(sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_lot_closed' } });
      await service.handleAuction2Deal(io, socket, { matchId: started.matchId, lotId: lot.lotId, pick: 'named' });
      const done = store.states.get(started.matchId) as Auction2MatchState;
      expect(done).toMatchObject({ phase: 'lot_result', currentLot: { winnerSeatId: 'seat-human-1', winningBid: lot.deal!.named.price, deal: { pick: 'named' } } });
      // Chosen is chosen.
      await service.handleAuction2Deal(io, socket, { matchId: started.matchId, lotId: lot.lotId, pick: 'mystery' });
      expect(sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_lot_closed' } });
      const finished = await runUntil(io, started.matchId, (state) => state?.phase === 'tactics' || state?.phase === 'tournament');
      expect(['tactics', 'tournament']).toContain(finished?.phase);
      expect(finished!.completedLots.some((entry) => entry.deal?.pick)).toBe(true);
    } finally {
      config.AUCTION_LAST_DEAL_ENABLED = before;
    }
  });

  it('refuses a league speed in ranked, and says a bought emote only for someone who has it', async () => {
    const connected = new Map<string, any[]>();
    const { io, emitted } = makeIo(connected);
    const { socket, raw, sent } = makeSocket('u1');
    connected.set('u1', [raw]);
    const started = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u1'), locale: 'en' });
    raw.data.matchId = started.matchId;
    await service.handleAuction2React(io, socket, { matchId: started.matchId, kind: 'clown' });
    expect(emitted.some((entry) => entry.event === 'auction2:reaction' || entry.event === 'auction2:emote')).toBe(false);
    // "Overpaid!" and "Steal!" are everybody's.
    const anyone = makeSocket('u6');
    connected.set('u6', [anyone.raw]);
    const open = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u6'), locale: 'en' });
    await service.handleAuction2React(io, anyone.socket, { matchId: open.matchId, kind: 'steal' });
    expect(emitted.at(-1)).toMatchObject({ event: 'auction2:reaction', payload: { kind: 'steal' } });
    // Someone who has it: told so (he alone), and it is said.
    emotes.owned = new Map([['u7', ['clown']]]);
    const buyer = makeSocket('u7');
    connected.set('u7', [buyer.raw]);
    const bought = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u7'), locale: 'en' });
    emotes.owned = new Map();
    expect(emitted.find((entry) => entry.target === 'user:u7' && (entry.payload as any).own)?.payload).toMatchObject({ own: { emotes: ['applause', 'laugh', 'shock', 'overpaid', 'steal', 'clown'] } });
    await service.handleAuction2React(io, buyer.socket, { matchId: bought.matchId, kind: 'clown' });
    expect(emitted.at(-1)).toMatchObject({ event: 'auction2:emote', payload: { kind: 'clown' } });
    // A Dark Arts line is said once per match.
    emotes.owned = new Map([['u8', ['robbed']]]);
    const toxic = makeSocket('u8');
    connected.set('u8', [toxic.raw]);
    const third = await service.startAuction2MatchForHumans(io, { humanPlayers: humans('u8'), locale: 'en' });
    emotes.owned = new Map();
    const said = () => emitted.filter((entry) => entry.event === 'auction2:emote' && (entry.payload as any).kind === 'robbed');
    await service.handleAuction2React(io, toxic.socket, { matchId: third.matchId, kind: 'robbed' });
    vi.setSystemTime(Date.now() + 2_000);
    await service.handleAuction2React(io, toxic.socket, { matchId: third.matchId, kind: 'robbed' });
    expect(said()).toHaveLength(1);
    timers.pending.delete(`auction2_disconnect:${third.matchId}:u8`);
    timers.pending.delete(`auction2_disconnect:${started.matchId}:u1`);
    const league = await runUntil(io, started.matchId, (state) => state?.phase === 'tournament');
    await service.handleAuction2Speed(io, socket, { matchId: started.matchId, speed: 3 });
    expect(sent.at(-1)).toMatchObject({ event: 'auction2:error', payload: { code: 'auction2_invalid_action' } });
    expect((store.states.get(started.matchId) as Auction2MatchState).tournamentStartedAt).toBe(league!.tournamentStartedAt);
  });
});
