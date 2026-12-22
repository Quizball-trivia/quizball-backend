import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../setup.js';
import {
  __socketServerInternals,
  buildRealtimeTimerHandlers,
  SOCKET_HEARTBEAT_CONFIG,
  type QuizballServer,
} from '../../src/realtime/socket-server.js';
import { buildFinalResultsPayload, emitFinalResultsToMatchParticipants } from '../../src/realtime/services/match-final-results.service.js';

vi.mock('../../src/realtime/services/match-final-results.service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/realtime/services/match-final-results.service.js')>(),
  buildFinalResultsPayload: vi.fn(),
  emitFinalResultsToMatchParticipants: vi.fn(),
}));

describe('terminal final-results timer', () => {
  const payload = { kind: 'match_final_results' as const, matchId: 'cancelled-match', resultVersion: 123 };

  it('delivers results independently of the terminal match question timer', async () => {
    const results = { matchId: payload.matchId, cancelledNoContest: true };
    vi.mocked(buildFinalResultsPayload).mockResolvedValueOnce(results as never);
    await buildRealtimeTimerHandlers().match_final_results!({} as QuizballServer, payload);
    expect(buildFinalResultsPayload).toHaveBeenCalledWith(payload.matchId, 123);
    expect(emitFinalResultsToMatchParticipants).toHaveBeenCalledWith({}, payload.matchId, results);
  });

  it('rejects unavailable results so the scheduler retries', async () => {
    vi.mocked(buildFinalResultsPayload).mockResolvedValueOnce(null);
    await expect(buildRealtimeTimerHandlers().match_final_results!({} as QuizballServer, payload))
      .rejects.toThrow('Final results unavailable');
  });
});

vi.mock('../../src/realtime/possession-match-flow.js', () => ({
  finalizeHalftime: vi.fn(),
  resolvePossessionRound: vi.fn(),
  runPossessionAiAnswer: vi.fn(),
}));

describe('socket heartbeat config', () => {
  it('tolerates routine mobile network hiccups while keeping detection bounded', () => {
    expect(SOCKET_HEARTBEAT_CONFIG).toEqual({
      pingInterval: 4000,
      pingTimeout: 10000,
    });
    // Mobile radio wake-ups / wifi roaming / GC pauses routinely take 3-8s.
    // A timeout below that produced constant false disconnects in prod
    // (mass socket-drop bursts pausing 7+ matches at once, 2026-06-10).
    expect(SOCKET_HEARTBEAT_CONFIG.pingTimeout).toBeGreaterThanOrEqual(8000);
    // Worst-case disconnect detection must stay well inside the disconnect grace
    // window so the opponent overlay + grace flow remain meaningful.
    expect(
      SOCKET_HEARTBEAT_CONFIG.pingInterval + SOCKET_HEARTBEAT_CONFIG.pingTimeout
    ).toBeLessThanOrEqual(15000);
    // Every socket ping/pongs on this interval for its whole lifetime, so it
    // sets a per-socket egress floor that scales with concurrency rather than
    // with play. This is a cost floor, not a safety property — keep it well
    // above the old 2500ms without pinning a value that blocks future tuning.
    expect(SOCKET_HEARTBEAT_CONFIG.pingInterval).toBeGreaterThanOrEqual(4000);
  });
});

describe('socket compression config', () => {
  it('keeps permessage-deflate DISABLED on the live server (iOS incident 2026-09-04)', () => {
    // Fixed 13-bit window negotiation broke every WebKit client: Safari/iOS
    // does not offer client_max_window_bits, and RFC 7692 obliges a client to
    // fail the connection when the server responds with a parameter it never
    // offered (~124 iOS users, ~9K "websocket error" failures in 12h).
    // SOCKET_COMPRESSION_CONFIG stays exported for a future WebKit-safe
    // re-attempt, but it must NOT be wired to the server until proven on
    // staging against a real iOS client.
    const src = readFileSync(
      resolve(__dirname, '../../src/realtime/socket-server.ts'), 'utf8');
    expect(src).toContain('perMessageDeflate: false');
    expect(src).not.toContain('perMessageDeflate: SOCKET_COMPRESSION_CONFIG');
  });
});

describe('socket disconnect DB task routing', () => {
  it('retains both recovery lookups for unbound or inconsistent sockets', () => {
    expect(__socketServerInternals.selectDisconnectDbTasks({}))
      .toEqual(['lobby_disconnect', 'match_disconnect']);
    expect(__socketServerInternals.selectDisconnectDbTasks({
      lobbyId: 'lobby-1',
      matchId: 'match-1',
    })).toEqual(['lobby_disconnect', 'match_disconnect']);
  });

  it('still ends a match another server started while the lobby is bound here', () => {
    expect(__socketServerInternals.selectDisconnectDbTasks({ lobbyId: 'lobby-1', roomsLeft: ['user:u', 'match:m1'] }))
      .toEqual(['lobby_disconnect', 'match_disconnect']);
    expect(__socketServerInternals.selectDisconnectDbTasks({ lobbyId: 'lobby-1', roomsLeft: ['user:u', 'lobby:lobby-1'] }))
      .toEqual(['lobby_disconnect']);
  });
});

describe('searches of a player whose connection closed', () => {
  const setup = async (serverMove: boolean) => {
    vi.useFakeTimers();
    const { auctionMatchmakingService } = await import('../../src/realtime/services/auction-matchmaking.service.js');
    const { rankedMatchmakingService } = await import('../../src/realtime/services/ranked-matchmaking.service.js');
    const { footballGridMatchmakingService } = await import('../../src/realtime/services/football-grid-matchmaking.service.js');
    const { zoneMatchMatchmakingService } = await import('../../src/realtime/services/zone-match-matchmaking.service.js');
    const auction = vi.spyOn(auctionMatchmakingService, 'handleSocketDisconnect').mockResolvedValue(undefined);
    const others = [rankedMatchmakingService, footballGridMatchmakingService, zoneMatchMatchmakingService]
      .map((service) => vi.spyOn(service, 'handleSocketDisconnect').mockResolvedValue(undefined as never));
    vi.spyOn(rankedMatchmakingService, 'currentSearchId').mockResolvedValue('search-1');
    const back: unknown[] = [];
    const io = { in: () => ({ fetchSockets: async () => back }) } as unknown as QuizballServer;
    __socketServerInternals.endSearchesOf(io, { id: 's', data: { user: { id: 'u' }, serverMove } } as never);
    await vi.advanceTimersByTimeAsync(0);
    return { auction, others, back };
  };
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('all end at once after a drop', async () => {
    const { auction, others } = await setup(false);
    for (const end of [auction, ...others]) expect(end).toHaveBeenCalledTimes(1);
  });

  it('of a moved player: Auction ends at once, before its table can start without them; the rest wait for them', async () => {
    const { auction, others, back } = await setup(true);
    expect(auction).toHaveBeenCalledTimes(1);
    for (const end of others) expect(end).not.toHaveBeenCalled();
    back.push({ id: 'new' });
    await vi.advanceTimersByTimeAsync(5_000);
    for (const end of others) expect(end).not.toHaveBeenCalled();
  });

  it('of a moved player who stays away end after a moment', async () => {
    const { others } = await setup(true);
    await vi.advanceTimersByTimeAsync(5_000);
    for (const end of others) expect(end).toHaveBeenCalledTimes(1);
  });
});
