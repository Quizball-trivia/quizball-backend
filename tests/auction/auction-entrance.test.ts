import { expect, it, vi } from 'vitest';
import { emitAuctionMatchFound } from '../../src/realtime/services/auction-prematch.js';
import type { QuizballServer } from '../../src/realtime/socket-server.js';

vi.mock('../../src/core/analytics/game-events.js', () => ({ trackAuctionMatchFound: vi.fn() }));

// 6 s since 2026-12-24 (3.5 s for the table to gather, 2.5 s of countdown); it was 12.5 s.
it.each([0, 1, 2, 3])('shares a 6 second room clock with %i bots', count => {
  const emit = vi.fn();
  const io = { to: () => ({ emit }) } as unknown as QuizballServer;
  const humans = Array.from({ length: 4 - count }, (_, i) => ({ userId: String(i), displayName: 'Player' }));
  const bots = Array.from({ length: count }, (_, i) => ({ seatId: String(i), displayName: 'Player' }));
  const result = emitAuctionMatchFound(io, 'test', humans, bots, 'en', '4-3-3', 'queue', true);
  expect(emit).toHaveBeenCalledTimes(humans.length);
  for (const [event, payload] of emit.mock.calls) {
    expect(event).toBe('auction:match_found');
    expect(payload.lineupEndsAt).toBe(payload.serverNow);
    expect(Date.parse(payload.countdownEndsAt)).toBe(result.countdownEndsAtMs);
    expect(result.countdownEndsAtMs - Date.parse(payload.serverNow)).toBe(6_000);
    expect(Date.parse(payload.showdownEndsAt) - Date.parse(payload.serverNow)).toBe(3_500);
  }
});
