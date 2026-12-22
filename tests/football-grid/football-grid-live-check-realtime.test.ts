import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ start: null as null | ((event: unknown) => void), end: null as null | ((event: unknown) => void) }));
vi.mock('../../src/modules/football-grid/football-grid-live-check.js', async (original) => ({
  ...(await original<object>()),
  onFootballGridLiveCheck: (onStart: (event: unknown) => void, onEnd: (event: unknown) => void) => {
    captured.start = onStart;
    captured.end = onEnd;
  },
}));

import { FootballGridJudgeUnavailableError } from '../../src/modules/football-grid/football-grid-judge.service.js';
import { footballGridRealtimeService, wireFootballGridLiveChecks } from '../../src/realtime/services/football-grid-realtime.service.js';

function fakeIo() {
  const sent: Array<{ to: string; except: string | null; event: string; data: Record<string, unknown> }> = [];
  const target = (to: string, except: string | null) => ({
    emit: (event: string, data: Record<string, unknown>) => { sent.push({ to, except, event, data }); return true; },
    except: (room: string) => target(to, room),
  });
  return { io: { to: (room: string) => target(room, null) } as never, sent };
}

const event = () => ({
  matchId: 'm1', actorUserId: 'mover', cellIndex: 4, typed: 'Ivo Lumen',
  turnNumber: 3, stateVersion: 7, startedAt: '2026-12-21T00:00:00.000Z', until: '2026-12-21T00:00:10.000Z',
});

describe('Tic Tac Toe live check over the socket', () => {
  it('sends the mover their own typed answer and the rival a check without it', () => {
    const { io, sent } = fakeIo();
    wireFootballGridLiveChecks(io);
    captured.start!(event());
    const own = sent.find((item) => item.to === 'user:mover')!;
    const rival = sent.find((item) => item.except === 'user:mover')!;
    expect(own.event).toBe('grid:checking');
    expect(own.data.typed).toBe('Ivo Lumen');
    expect(rival.event).toBe('grid:checking');
    expect(rival.to).toBe('grid:m1');
    expect(rival.data.typed).toBeNull();
    expect(rival.data).toMatchObject({ actorUserId: 'mover', cellIndex: 4, turnNumber: 3, stateVersion: 7 });
    expect(JSON.stringify(rival.data)).not.toContain('Ivo Lumen');
  });

  it('tells both players when the check is over', () => {
    const { io, sent } = fakeIo();
    wireFootballGridLiveChecks(io);
    captured.end!({ matchId: 'm1', stateVersion: 7 });
    expect(sent).toEqual([{ to: 'grid:m1', except: null, event: 'grid:checking_ended', data: { matchId: 'm1', stateVersion: 7 } }]);
  });

  it('says which answer an undecided error is about', () => {
    const emit = vi.fn();
    const socket = { data: { user: { id: 'mover' } }, emit } as never;
    footballGridRealtimeService.emitError(socket, new FootballGridJudgeUnavailableError('timeout'), 'answer-1');
    expect(emit).toHaveBeenCalledWith('grid:error', expect.objectContaining({
      meta: expect.objectContaining({ gridCode: 'GRID_JUDGE_UNAVAILABLE', commandId: 'answer-1' }) }));
  });
});
