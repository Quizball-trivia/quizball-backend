import { beforeEach, describe, expect, it, vi } from 'vitest';

const allow = vi.hoisted(() => vi.fn());
vi.mock('../../src/realtime/services/football-grid-rate-limit.service.js', () => ({ allowFootballGridOperation: allow }));

import { registerFootballGridHandlers } from '../../src/realtime/handlers/football-grid.handler.js';
import { footballGridRealtimeService } from '../../src/realtime/services/football-grid-realtime.service.js';

const answer = {
  matchId: '00000000-0000-4000-8000-000000000001', commandId: '00000000-0000-4000-8000-000000000002',
  expectedStateVersion: 3, cellIndex: 4, text: 'Ivo Lumen', locale: 'en',
};

describe('Tic Tac Toe answer errors name their answer', () => {
  const emit = vi.fn();
  const handlers: Record<string, (payload: unknown) => void> = {};
  beforeEach(() => {
    vi.restoreAllMocks();
    emit.mockReset();
    allow.mockReset().mockResolvedValue(true);
    registerFootballGridHandlers({} as never, {
      data: { user: { id: 'mover' } }, emit, on: (event: string, handler: (payload: unknown) => void) => { handlers[event] = handler; },
    } as never);
  });
  const reply = async (payload: unknown) => {
    handlers['grid:submit_answer'](payload);
    await vi.waitFor(() => expect(emit).toHaveBeenCalled());
    return emit.mock.calls[0][1] as { code: string; meta?: { commandId?: string } };
  };

  it.each(['too many requests', 'an invalid name', 'a failure'])('on %s', async (reason) => {
    if (reason === 'too many requests') allow.mockResolvedValue(false);
    vi.spyOn(footballGridRealtimeService, 'handleAnswer').mockRejectedValue(new Error('down'));
    const error = await reply({ ...answer, text: reason === 'an invalid name' ? 'x'.repeat(161) : answer.text });
    expect(error.code).toBe({ 'too many requests': 'GRID_RATE_LIMITED', 'an invalid name': 'VALIDATION_ERROR', 'a failure': 'GRID_INTERNAL_ERROR' }[reason]);
    expect(error.meta?.commandId).toBe(answer.commandId);
  });
});
