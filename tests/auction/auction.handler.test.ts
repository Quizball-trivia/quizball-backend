import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import '../setup.js';

// The release kill switch defaults OFF; these tests exercise the enabled path.
vi.mock('../../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/config.js')>();
  return { ...actual, config: { ...actual.config, AUCTION_ENABLED: true } };
});

const auctionRealtimeServiceMock = vi.hoisted(() => ({
  handleStartAiMatch: vi.fn(),
}));

const rejoinMock = vi.hoisted(() => ({ auction2: vi.fn(), classic: vi.fn() }));
vi.mock('../../src/realtime/services/auction2-realtime.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/realtime/services/auction2-realtime.service.js')>()),
  returnToAuction2: rejoinMock.auction2,
}));
vi.mock('../../src/realtime/services/auction-disconnect.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/realtime/services/auction-disconnect.service.js')>()),
  handleAuctionRejoin: rejoinMock.classic,
}));

const auctionTurnServiceMock = vi.hoisted(() => ({
  handleAuctionBid: vi.fn(),
  handleAuctionFold: vi.fn(),
  handleAuctionSoloPickSelect: vi.fn(),
}));

const auctionMatchmakingServiceMock = vi.hoisted(() => ({
  handleSearchStart: vi.fn(),
  handleSearchCancel: vi.fn(),
}));

vi.mock('../../src/realtime/services/auction-realtime.service.js', () => ({
  auctionRealtimeService: auctionRealtimeServiceMock,
}));

vi.mock('../../src/realtime/services/auction-matchmaking.service.js', () => ({
  auctionMatchmakingService: auctionMatchmakingServiceMock,
}));

vi.mock('../../src/realtime/services/auction-turn.service.js', () => ({
  handleAuctionBid: auctionTurnServiceMock.handleAuctionBid,
  handleAuctionFold: auctionTurnServiceMock.handleAuctionFold,
  handleAuctionSoloPickSelect: auctionTurnServiceMock.handleAuctionSoloPickSelect,
}));

import { registerAuctionHandlers } from '../../src/realtime/handlers/auction.handler.js';
import type { QuizballServer, QuizballSocket } from '../../src/realtime/socket-server.js';

function createSocket() {
  const handlers = new Map<string, (payload?: unknown) => Promise<void> | void>();
  const socket = {
    data: { user: { id: 'user-1' } },
    on: vi.fn((event: string, handler: (payload?: unknown) => Promise<void> | void) => {
      handlers.set(event, handler);
    }),
    emit: vi.fn(),
  } as unknown as QuizballSocket & {
    on: Mock;
    emit: Mock;
  };

  return { socket, handlers };
}

describe('registerAuctionHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers auction:start_ai_match and applies default locale', async () => {
    const { socket, handlers } = createSocket();
    const io = {} as QuizballServer;

    registerAuctionHandlers(io, socket);
    await handlers.get('auction:start_ai_match')?.({ formation: '2-2-2' });

    expect(socket.on).toHaveBeenCalledWith('auction:start_ai_match', expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith('auction:bid', expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith('auction:fold', expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith('auction:solo_pick_select', expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith('auction:search_start', expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith('auction:search_cancel', expect.any(Function));
    expect(auctionRealtimeServiceMock.handleStartAiMatch).toHaveBeenCalledWith(
      io,
      socket,
      { formation: '2-2-2', locale: 'en' }
    );
  });

  it('routes valid auction actions to their services', async () => {
    const { socket, handlers } = createSocket();
    const io = {} as QuizballServer;

    registerAuctionHandlers(io, socket);
    await handlers.get('auction:search_start')?.({ formation: '2-2-2' });
    await handlers.get('auction:search_cancel')?.();
    await handlers.get('auction:bid')?.({ matchId: 'match-1', amount: 30_000_000 });
    await handlers.get('auction:fold')?.({ matchId: 'match-1' });
    await handlers.get('auction:solo_pick_select')?.({ matchId: 'match-1', option: 'B' });

    expect(auctionMatchmakingServiceMock.handleSearchStart).toHaveBeenCalledWith(
      io,
      socket,
      { formation: '2-2-2', locale: 'en' }
    );
    expect(auctionMatchmakingServiceMock.handleSearchCancel).toHaveBeenCalledWith(io, socket, undefined);
    expect(auctionTurnServiceMock.handleAuctionBid).toHaveBeenCalledWith(
      io,
      socket,
      { matchId: 'match-1', amount: 30_000_000 }
    );
    expect(auctionTurnServiceMock.handleAuctionFold).toHaveBeenCalledWith(
      io,
      socket,
      { matchId: 'match-1' }
    );
    expect(auctionTurnServiceMock.handleAuctionSoloPickSelect).toHaveBeenCalledWith(
      io,
      socket,
      { matchId: 'match-1', option: 'B' }
    );
  });

  it('emits a validation error for invalid payloads', async () => {
    const { socket, handlers } = createSocket();

    registerAuctionHandlers({} as QuizballServer, socket);
    await handlers.get('auction:start_ai_match')?.({ formation: '9-9-9' });

    expect(socket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction start payload',
      })
    );
    expect(auctionRealtimeServiceMock.handleStartAiMatch).not.toHaveBeenCalled();
  });

  it('emits validation errors for invalid bid and fold payloads', async () => {
    const { socket, handlers } = createSocket();

    registerAuctionHandlers({} as QuizballServer, socket);
    await handlers.get('auction:bid')?.({ matchId: 'match-1', amount: 0 });
    await handlers.get('auction:fold')?.({});
    await handlers.get('auction:solo_pick_select')?.({ matchId: 'match-1', option: 'C' });
    await handlers.get('auction:search_start')?.({ formation: '9-9-9' });

    expect(socket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction bid payload',
      })
    );
    expect(socket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction fold payload',
      })
    );
    expect(socket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction solo pick payload',
      })
    );
    expect(socket.emit).toHaveBeenCalledWith(
      'auction:error',
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: 'Invalid auction search payload',
      })
    );
    expect(auctionMatchmakingServiceMock.handleSearchStart).not.toHaveBeenCalled();
    expect(auctionTurnServiceMock.handleAuctionBid).not.toHaveBeenCalled();
    expect(auctionTurnServiceMock.handleAuctionFold).not.toHaveBeenCalled();
    expect(auctionTurnServiceMock.handleAuctionSoloPickSelect).not.toHaveBeenCalled();
  });

  it('coming back to a classic auction never says the Auction 2.0 seat is lost; an id nobody knows does', async () => {
    const matchId = '11111111-1111-4111-8111-111111111111';
    const { socket, handlers } = createSocket();
    registerAuctionHandlers({} as QuizballServer, socket);
    rejoinMock.auction2.mockResolvedValue(false);
    rejoinMock.classic.mockResolvedValueOnce(true);
    await handlers.get('auction:rejoin')?.({ matchId });
    expect(rejoinMock.auction2.mock.calls.map((call) => call[3])).toEqual([{ quietIfUnknown: true }]);
    expect(socket.emit).not.toHaveBeenCalled();

    rejoinMock.auction2.mockClear();
    rejoinMock.classic.mockResolvedValueOnce(false);
    await handlers.get('auction:rejoin')?.({ matchId });
    expect(rejoinMock.auction2.mock.calls.map((call) => call[3])).toEqual([{ quietIfUnknown: true }, undefined]);
    expect(socket.emit).toHaveBeenCalledWith('auction:error', expect.objectContaining({ code: 'auction_rejoin_unavailable' }));
  });

  it('a guest\'s cancel ends the waiting table it is about, not one started since', async () => {
    const { beginPracticeStart, attachPracticeSearchId, isPracticeStartCurrent } = await import('../../src/realtime/services/practice-start-delay.js');
    const { socket, handlers } = createSocket();
    const roomEmit = vi.fn();
    const to = vi.fn(() => ({ emit: roomEmit }));
    registerAuctionHandlers({ to } as unknown as QuizballServer, socket);
    const [old, running] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const key = `auction:${socket.data.user!.id}`;
    const token = beginPracticeStart(key);
    attachPracticeSearchId(key, token, running);
    await handlers.get('auction:search_cancel')?.({ searchId: old });
    expect(isPracticeStartCurrent(key, token)).toBe(true);
    expect(auctionMatchmakingServiceMock.handleSearchCancel).toHaveBeenLastCalledWith(expect.anything(), socket, old);
    await handlers.get('auction:search_cancel')?.({ searchId: running });
    expect(isPracticeStartCurrent(key, token)).toBe(false);
    // Every tab that shows the search hears it.
    expect(to).toHaveBeenLastCalledWith('user:user-1');
    expect(roomEmit).toHaveBeenLastCalledWith('auction:search_cancelled', { searchId: running, reason: 'cancelled' });
    // Cancelled before its id was known: the tabs that show it are told by name, a page still starting without one.
    const next = beginPracticeStart(key);
    attachPracticeSearchId(key, next, old);
    roomEmit.mockClear();
    await handlers.get('auction:search_cancel')?.(undefined);
    expect(roomEmit.mock.calls.map(([, payload]) => (payload as { searchId: string | null }).searchId)).toEqual([old, null]);
  });

  it('nor one started while the ids are compared', async () => {
    const { beginPracticeStart, attachPracticeSearchId, isPracticeStartCurrent } = await import('../../src/realtime/services/practice-start-delay.js');
    const cancelled = await import('../../src/realtime/services/cancelled-search.js');
    const { socket, handlers } = createSocket();
    registerAuctionHandlers({ to: () => ({ emit: vi.fn() }) } as unknown as QuizballServer, socket);
    const key = 'auction:user-1';
    attachPracticeSearchId(key, beginPracticeStart(key), '22222222-2222-4222-8222-222222222222');
    let fresh = 0;
    const same = vi.spyOn(cancelled, 'isSameSearch').mockImplementationOnce(async () => {
      fresh = beginPracticeStart(key);
      attachPracticeSearchId(key, fresh, '33333333-3333-4333-8333-333333333333');
      return true;
    });
    await handlers.get('auction:search_cancel')?.({ searchId: '11111111-1111-4111-8111-111111111111' });
    same.mockRestore();
    expect(isPracticeStartCurrent(key, fresh)).toBe(true);
  });

  it('a table that could not be read is a failed try, not a match that is gone', async () => {
    const { socket, handlers } = createSocket();
    registerAuctionHandlers({} as QuizballServer, socket);
    rejoinMock.auction2.mockResolvedValue(false).mockRejectedValueOnce(new Error('redis blip'));
    rejoinMock.classic.mockResolvedValueOnce(false);
    await handlers.get('auction:rejoin')?.({ matchId: '11111111-1111-4111-8111-111111111111' });
    expect(vi.mocked(socket.emit).mock.calls.map(([event, payload]) => [event, (payload as { code: string }).code])).toEqual([['auction:error', 'auction_action_failed']]);
    // The same when only the last look at it fails.
    vi.mocked(socket.emit).mockClear();
    rejoinMock.auction2.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('redis blip'));
    rejoinMock.classic.mockResolvedValueOnce(false);
    await handlers.get('auction:rejoin')?.({ matchId: '11111111-1111-4111-8111-111111111111' });
    expect(vi.mocked(socket.emit).mock.calls.map(([, payload]) => (payload as { code: string }).code)).toEqual(['auction_action_failed']);
  });
});
