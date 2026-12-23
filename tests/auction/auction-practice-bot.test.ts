import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
vi.hoisted(() => { process.env.GUEST_LOBBIES_PROVISIONING_ENABLED = 'true'; process.env.GUEST_LOBBIES_RECONNECT_ENABLED = 'true'; process.env.AUCTION_ENABLED = 'true'; process.env.GUEST_BOT_MATCHES_ENABLED = 'true'; process.env.GUEST_BOT_MATCH_DELAY_MIN_MS = '0'; process.env.GUEST_BOT_MATCH_DELAY_MAX_MS = '0'; });
import '../setup.js';

// This suite exercises legacy clue auctions with an isolated content store.
// Keep it independent of the local API's Auction 2 rollout.
vi.mock('../../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/config.js')>();
  return { ...actual, config: { ...actual.config, AUCTION_V2_ENABLED: false } };
});

const auctionContentServiceMock = vi.hoisted(() => ({
  assertPublishedAuctionContentAvailable: vi.fn(),  resolveContentLocale: vi.fn(async (locale: string) => locale),
  getRandomPublishedAuctionCard: vi.fn(),
  getSeasonSnapshots: vi.fn(async () => []),
  recordSeenClueCards: vi.fn(async () => {}),
}));

const auctionStateStoreMock = vi.hoisted(() => ({
  save: vi.fn(async (state: unknown) => state),
  getActiveMatchIdForUser: vi.fn(async () => null),
  load: vi.fn(async () => null),
  clearUserMatchIndex: vi.fn(async () => {}),
}));

const clueTimerMock = vi.hoisted(() => ({
  scheduleAuctionClueRevealTimer: vi.fn(),
}));

vi.mock('../../src/modules/auction/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/auction/index.js')>();
  return {
    ...actual,
    auctionContentService: auctionContentServiceMock,
  };
});

vi.mock('../../src/modules/auction/auction-state.store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/auction/auction-state.store.js')>();
  return {
    ...actual,
    auctionStateStore: auctionStateStoreMock,
  };
});

vi.mock('../../src/realtime/services/auction-clue-timer.service.js', () => ({
  scheduleAuctionClueRevealTimer: clueTimerMock.scheduleAuctionClueRevealTimer,
}));


const guard = vi.hoisted(() => ({ blocked: false, emitBlocked: vi.fn() }));
vi.mock('../../src/realtime/services/user-session-guard.service.js', () => ({
  userSessionGuardService: {
    runWithUserTransitionLock: vi.fn(async (_io: unknown, _socket: unknown, work: () => Promise<void>) => { await work(); return true; }),
    prepareForQueueJoin: vi.fn(async () => ({
      ok: !guard.blocked,
      reason: guard.blocked ? 'ACTIVE_MATCH' : undefined,
      snapshot: { state: guard.blocked ? 'IN_ACTIVE_MATCH' : 'IDLE', activeMatchId: guard.blocked ? 'other' : null, waitingLobbyId: null, openLobbyIds: [] },
    })),
    emitBlocked: guard.emitBlocked,
  },
}));
const practice = vi.hoisted(() => ({ newer: false }));
vi.mock('../../src/realtime/services/practice-start-delay.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/realtime/services/practice-start-delay.js')>(),
  practiceStartedElsewhere: async () => practice.newer,
}));
const limits = vi.hoisted(() => ({ allow: true }));
vi.mock('../../src/modules/guest/guest-rate-limit.js', () => ({ allowGuestOperation: vi.fn(async () => limits.allow) }));
vi.mock('../../src/realtime/socket-auth.js', () => ({ socketIpBucket: () => 'ip-bucket' }));

const cancelled = vi.hoisted(() => ({ ids: new Set<string>(), all: false }));
vi.mock('../../src/realtime/services/cancelled-search.js', () => ({
  isSearchCancelled: async (searchId: string) => cancelled.all || cancelled.ids.has(searchId),
  watchCancels: async () => async () => false,
  resumesCancelledSearch: async ({ resume, searchId }: { resume?: boolean; searchId?: string }) => Boolean(resume && searchId && cancelled.ids.has(searchId)),
  rememberResumedSearch: async () => undefined,
}));

import {
  AuctionContentUnavailableError,
  AuctionStartingPriceUnavailableError,
} from '../../src/modules/auction/index.js';
import { auctionRealtimeService } from '../../src/realtime/services/auction-realtime.service.js';
import type { QuizballServer, QuizballSocket } from '../../src/realtime/socket-server.js';
import { config } from '../../src/core/config.js';

function publishedCard(overrides: Record<string, unknown> = {}) {
  return {
    id: 'football-player-1',
    footballPlayerId: 'football-player-1',
    clueCardId: '11111111-1111-1111-1111-111111111111',
    transfermarktId: '123',
    name: 'Erling Haaland',
    positionGroup: 'FWD',
    positionLabelEn: 'Forward',
    positionLabelKa: 'ფორვარდი',
    trueValue: 180_000_000,
    trueValueEur: 180_000_000,
    auctionPriceEur: 180_000_000,
    startingPrice: 30_000_000,
    startingPriceEur: 30_000_000,
    currentValueEur: 180_000_000,
    peakValueEur: 200_000_000,
    currentClub: 'Manchester City',
    nationality: 'Norway',
    imageUrl: 'https://img.example/haaland.jpg',
    clues: [
      'Scored heavily in his first Premier League campaign.',
      'Won the Champions League with a Manchester club.',
      'Represents Norway at international level.',
    ],
    locale: 'en',
    difficulty: 'easy',
    generationProvider: 'openrouter',
    generationModel: 'google/gemini-3-flash-preview',
    promptVersion: 'v2-openrouter-localgate',
    evidence: {},
    reviewNotes: null,
    createdAt: '2026-06-20T10:00:00.000Z',
    updatedAt: '2026-06-20T10:00:00.000Z',
    ...overrides,
  };
}

function createSocket(user: { id: string; nickname: string | null; is_guest?: boolean } | null = { id: 'user-1', nickname: 'Human' }) {
  return {
    connected: true,
    data: user ? { user } : {},
    join: vi.fn(),
    leave: vi.fn(),
    emit: vi.fn(),
  } as unknown as QuizballSocket & {
    join: Mock;
    emit: Mock;
    data: Record<string, unknown>;
  };
}

function createIo() {
  const roomEmit = vi.fn();
  const to = vi.fn(() => ({ emit: roomEmit }));
  return {
    io: { to } as unknown as QuizballServer,
    to,
    roomEmit,
  };
}

const deterministicContext = {
  now: () => new Date('2026-06-20T10:00:00.000Z'),
  random: () => 0,
  createId: (kind: 'match' | 'round' | 'bot-seat') => `${kind}-id`,
};


const GUEST_NAME = /^[A-Z][a-z]+ [A-Z][a-z]+ \d{4}$/;

describe('auctionRealtimeService.handleStartPracticeMatch (guest "Play now")', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.GUEST_LOBBIES_PROVISIONING_ENABLED = true;
    guard.blocked = false;
    limits.allow = true;
    auctionContentServiceMock.assertPublishedAuctionContentAvailable.mockResolvedValue(undefined);
    auctionContentServiceMock.getRandomPublishedAuctionCard.mockResolvedValue(publishedCard());
    auctionStateStoreMock.save.mockImplementation(async (state: unknown) => state);
    auctionStateStoreMock.getActiveMatchIdForUser.mockResolvedValue(null);
  });

  it('does not create a new practice auction while guest provisioning is draining', async () => {
    config.GUEST_LOBBIES_PROVISIONING_ENABLED = false;
    const { io } = createIo();
    const socket = createSocket({ id: 'draining-guest', nickname: 'Guest', is_guest: true });
    await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en', formation: '2-2-2' }, { context: deterministicContext });
    expect(auctionStateStoreMock.save).not.toHaveBeenCalled();
  });

  it('seats the guest with anonymous guest-style bots, origin practice, no ranked identity on any seat', async () => {
    const { io, to, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-1', nickname: 'Masked Keeper 4321', is_guest: true });
    await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en', formation: '2-2-2' }, { context: deterministicContext });

    expect(auctionStateStoreMock.save).toHaveBeenCalledTimes(1);
    const saved = auctionStateStoreMock.save.mock.calls[0][0] as {
      origin: string;
      seats: Array<{ userId: string | null; isBot: boolean; displayName: string; avatarUrl: string | null; isGuest?: boolean; tier?: string | null; rp?: number | null }>;
    };
    expect(saved.origin).toBe('practice');
    const human = saved.seats.find((seat) => !seat.isBot)!;
    expect(human).toMatchObject({ userId: 'guest-1', displayName: 'Masked Keeper 4321', isGuest: true });
    const bots = saved.seats.filter((seat) => seat.isBot);
    expect(bots.length).toBeGreaterThan(0);
    for (const bot of bots) {
      expect(bot.displayName).toMatch(GUEST_NAME);
      expect(bot.avatarUrl).toBeNull();
      expect(bot.tier ?? null).toBeNull();
      expect(bot.rp ?? null).toBeNull();
    }
    expect(new Set(bots.map((bot) => bot.displayName)).size).toBe(bots.length);
    expect(socket.join).toHaveBeenCalledWith('match:match-id');
    // The queue's pre-match sequence: search_start to every tab of theirs at the start of
    // the wait, then match_found (lineup/showdown/countdown schedule) with the
    // anonymous bot personas, before match_started.
    expect(to).toHaveBeenCalledWith('user:guest-1');
    expect(roomEmit).toHaveBeenCalledWith('auction:search_start', expect.objectContaining({
      queuedUserCount: 1, seatsNeeded: 2, botCount: 0,
      queuedPlayers: [expect.objectContaining({ userId: 'guest-1', displayName: 'Masked Keeper 4321' })],
    }));
    const found = roomEmit.mock.calls.find(([event]) => event === 'auction:match_found');
    expect(found).toBeDefined();
    const foundPayload = found![1] as { matchId: string; botPlayers: Array<{ displayName: string; joinDelayMs: number }>; lineupEndsAt: string; countdownEndsAt: string };
    expect(foundPayload.matchId).toBe('match-id');
    expect(foundPayload.botPlayers.length).toBe(bots.length);
    for (const bot of foundPayload.botPlayers) expect(bot.displayName).toMatch(GUEST_NAME);
    expect(Date.parse(foundPayload.countdownEndsAt)).toBeGreaterThan(Date.parse(foundPayload.lineupEndsAt));
    const searchStartOrder = roomEmit.mock.invocationCallOrder[roomEmit.mock.calls.findIndex(([event]) => event === 'auction:search_start')];
    const foundOrder = roomEmit.mock.invocationCallOrder[roomEmit.mock.calls.findIndex(([event]) => event === 'auction:match_found')];
    expect(searchStartOrder).toBeLessThan(foundOrder);
    expect(found![1]).toEqual(expect.objectContaining({ humanUserIds: ['guest-1'] }));
    const foundIndex = roomEmit.mock.calls.findIndex(([event]) => event === 'auction:match_found');
    const startedIndex = roomEmit.mock.calls.findIndex(([event]) => event === 'auction:match_started');
    expect(startedIndex).toBeGreaterThan(foundIndex);
  });

  it('the tab that was searching closed: a tab still showing that search is told it is over', async () => {
    const { io, to, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-9', nickname: 'Quiet Libero 3000', is_guest: true });
    (socket as unknown as { connected: boolean }).connected = false;
    await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
    expect(auctionStateStoreMock.save).not.toHaveBeenCalled();
    expect(to).toHaveBeenCalledWith('user:guest-9');
    expect(roomEmit.mock.calls.map(([event, payload]) => [event, payload.code])).toEqual([['auction:search_start', undefined], ['auction:error', 'auction_queue_unavailable']]);
  });

  it('but not when the guest already searches again from a page on another server', async () => {
    const { io, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-9', nickname: 'Quiet Libero 3000', is_guest: true });
    (socket as unknown as { connected: boolean }).connected = false;
    practice.newer = true;
    try {
      await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
    } finally { practice.newer = false; }
    expect(roomEmit.mock.calls.map(([event]) => event)).toEqual(['auction:search_start']);
  });

  it('nor when that page is at its table already', async () => {
    const { io, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-9', nickname: 'Quiet Libero 3000', is_guest: true });
    (socket as unknown as { connected: boolean }).connected = false;
    auctionStateStoreMock.getActiveMatchIdForUser.mockResolvedValue('its-table' as never);
    auctionStateStoreMock.load.mockResolvedValueOnce({ phase: 'bidding', seats: [{ userId: 'guest-9', isBot: false, forfeited: false }] } as never);
    await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
    expect(roomEmit.mock.calls.map(([event]) => event)).toEqual(['auction:search_start']);
  });

  it('a guest table whose search was cancelled is not seated: resumed after it, or cancelled through another server', async () => {
    const { io } = createIo();
    const socket = createSocket({ id: 'guest-15', nickname: 'Quiet Libero 3000', is_guest: true });
    cancelled.ids.add('gone');
    try {
      await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en', resume: true, searchId: 'gone' }, { context: deterministicContext });
      expect(socket.emit.mock.calls).toEqual([['auction:search_cancelled', { searchId: 'gone', reason: 'cancelled' }]]);
      cancelled.all = true;
      await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
      expect(auctionStateStoreMock.save).not.toHaveBeenCalled();
    } finally { cancelled.ids.clear(); cancelled.all = false; }
  });

  it('nor is one cancelled through another server while its table is being made, and its tabs are told', async () => {
    const { io, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-15', nickname: 'Quiet Libero 3000', is_guest: true });
    auctionContentServiceMock.getRandomPublishedAuctionCard.mockImplementation(async () => { cancelled.all = true; return publishedCard(); });
    try {
      await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
    } finally { cancelled.all = false; }
    expect(auctionStateStoreMock.save).not.toHaveBeenCalled();
    const events = roomEmit.mock.calls.filter(([event]) => String(event).startsWith('auction:search_'));
    expect(events).toEqual([['auction:search_start', expect.anything()], ['auction:search_cancelled', { searchId: (events[0][1] as { searchId: string }).searchId, reason: 'cancelled' }]]);
  });

  it('a cancel that arrives while the language is still looked up is kept', async () => {
    const { io, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-9', nickname: 'Quiet Libero 3000', is_guest: true });
    let known!: (locale: string) => void;
    auctionContentServiceMock.resolveContentLocale.mockReturnValueOnce(new Promise((resolve) => { known = resolve; }));
    const run = auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
    const { cancelPracticeStart } = await import('../../src/realtime/services/practice-start-delay.js');
    expect(cancelPracticeStart('auction:guest-9')).toBe('cancelled');
    known('en');
    await run;
    expect(auctionStateStoreMock.save).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalledWith('auction:search_start', expect.anything());
  });

  it('a refused start ends the search in every tab that was shown it, and gives its own page the reason', async () => {
    const { io, roomEmit } = createIo();
    const socket = createSocket({ id: 'guest-21', nickname: 'Quiet Libero 3000', is_guest: true });
    const { allowGuestOperation } = await import('../../src/modules/guest/guest-rate-limit.js');
    vi.mocked(allowGuestOperation).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await auctionRealtimeService.handleStartPracticeMatch(io, socket, { locale: 'en' }, { context: deterministicContext });
    const [start, end] = roomEmit.mock.calls;
    expect([start[0], end]).toEqual(['auction:search_start', ['auction:search_cancelled', { searchId: (start[1] as { searchId: string }).searchId, reason: 'cancelled' }]]);
    expect(socket.emit).toHaveBeenLastCalledWith('auction:error', expect.objectContaining({ code: 'RATE_LIMIT_EXCEEDED' }));
  });

  it('a room joined while the practice search runs is kept; so is any room when a page only resumes its search', async () => {
    const { io } = createIo();
    const { userSessionGuardService } = await import('../../src/realtime/services/user-session-guard.service.js');
    const prepare = vi.mocked(userSessionGuardService.prepareForQueueJoin);
    prepare.mockClear();
    const guest = createSocket({ id: 'guest-room', nickname: 'Brave Keeper 3000', is_guest: true });
    const before = Date.now();
    await auctionRealtimeService.handleStartPracticeMatch(io, guest, { locale: 'en' }, { context: deterministicContext });
    const options = prepare.mock.calls.at(-1)?.[3] as { pressedAtMs: number; preserveWaitingLobbies?: boolean };
    expect(options.pressedAtMs).toBeGreaterThanOrEqual(before);
    expect(options.pressedAtMs).toBeLessThanOrEqual(Date.now());
    expect(options.preserveWaitingLobbies).toBe(false);
    await auctionRealtimeService.handleStartPracticeMatch(io, guest, { locale: 'en', resume: true }, { context: deterministicContext });
    expect(prepare.mock.calls.at(-1)?.[3]).toMatchObject({ preserveWaitingLobbies: true });
  });

  it('refuses members, the rate limit and a blocked session without creating a table', async () => {
    const { io } = createIo();
    const member = createSocket({ id: 'member-1', nickname: 'Human' });
    await auctionRealtimeService.handleStartPracticeMatch(io, member, { locale: 'en' }, { context: deterministicContext });
    expect(member.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'AUCTION_PRACTICE_GUEST_ONLY' }));

    limits.allow = false;
    const limited = createSocket({ id: 'guest-2', nickname: 'Rogue Winger 1000', is_guest: true });
    await auctionRealtimeService.handleStartPracticeMatch(io, limited, { locale: 'en' }, { context: deterministicContext });
    expect(limited.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'RATE_LIMIT_EXCEEDED' }));

    limits.allow = true;
    guard.blocked = true;
    const busy = createSocket({ id: 'guest-3', nickname: 'Silent Scout 2000', is_guest: true });
    await auctionRealtimeService.handleStartPracticeMatch(io, busy, { locale: 'en' }, { context: deterministicContext });
    expect(guard.emitBlocked).toHaveBeenCalledWith(busy, expect.objectContaining({ operation: 'auction:practice_bot_start' }));

    expect(auctionStateStoreMock.save).not.toHaveBeenCalled();
  });
});
