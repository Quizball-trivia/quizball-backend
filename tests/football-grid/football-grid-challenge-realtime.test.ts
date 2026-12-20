import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callChallenge: vi.fn(),
  pickChallenge: vi.fn(),
  answerChallenge: vi.fn(),
  loadState: vi.fn(),
}));

vi.mock('../../src/modules/football-grid/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/football-grid/index.js')>();
  return {
    ...actual,
    footballGridService: { callChallenge: mocks.callChallenge, pickChallenge: mocks.pickChallenge, answerChallenge: mocks.answerChallenge },
    footballGridRepo: { loadState: mocks.loadState, getBotRuntime: vi.fn(async () => null), getSeriesInfoForMatch: vi.fn(async () => null) },
    footballGridBotService: { getSchedule: vi.fn(async () => null) },
  };
});
const timers = vi.hoisted(() => ({ schedule: vi.fn(async () => undefined) }));
vi.mock('../../src/realtime/realtime-timer-scheduler.js', () => ({
  cancelRealtimeTimer: vi.fn(async () => undefined),
  scheduleRealtimeTimer: timers.schedule,
}));
vi.mock('../../src/modules/football-grid/football-grid-challenge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/football-grid/football-grid-challenge.js')>()),
  CHALLENGE_BOT_PASS_RATE: 1,
}));

const { ConflictError } = await import('../../src/core/errors.js');
const { footballGridRealtimeService } = await import('../../src/realtime/services/football-grid-realtime.service.js');

const QUESTIONS = [{ kind: 'position', options: ['GK', 'DEF', 'MID', 'FWD'] }, { kind: 'nationality', options: ['A', 'B', 'C', 'D'] }];

function quizState(version: number, picks?: number[], status: 'quiz' | 'resolved' = 'quiz', paused = false) {
  return {
    matchId: 'm1', stateVersion: version, status: paused ? 'paused' : 'active', phase: paused ? 'paused' : 'turn', phaseDeadlineAt: new Date(Date.now() + 12_000).toISOString(),
    players: [{ userId: 'human', isBot: false }, { userId: 'bot', isBot: true }],
    challenge: { status, byUserId: 'human', targetUserId: 'bot', cellIndex: 0, playerName: 'x', pendingWin: false, questions: QUESTIONS, picks },
  };
}

function fakeIo() {
  const emit = vi.fn();
  return { io: { to: vi.fn(() => ({ emit })) } as never, emit };
}

describe('"Prove it" realtime: one answer at a time', () => {
  let current: ReturnType<typeof quizState> | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    // Bots pass and answer at 3.25 s, then 2.25 s later: the timings below rely on it.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.clearAllMocks();
    current = null;
    mocks.loadState.mockImplementation(async () => current);
  });
  const serverAnswers = (...states: Array<ReturnType<typeof quizState>>) => {
    for (const next of states) mocks.pickChallenge.mockImplementationOnce(async () => { current = next; return next; });
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a challenged bot answers the first question, then the second on the newer state, and stops when it is decided', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(6, [2]), quizState(7, [2, 0], 'resolved'));
    const { io } = fakeIo();
    const socket = { data: { user: { id: 'human' } }, emit: vi.fn() } as never;
    await footballGridRealtimeService.handleChallengeCall(io, socket, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    expect(mocks.pickChallenge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_100);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'bot', expectedStateVersion: 5, question: 0, pick: null, botRight: true }));
    await vi.advanceTimersByTimeAsync(3_100);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(2);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ expectedStateVersion: 6, question: 1, botRight: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(2);
    expect(mocks.answerChallenge).not.toHaveBeenCalled();
  });

  it('a bot whose first answer decides it asks nothing more', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(6, [1], 'resolved'));
    const { io } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
  });

  it('a pause holds the bot; after the resume it answers on the newest state', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(9, [2]), quizState(10, [2, 0], 'resolved'));
    const { io } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    current = quizState(6, undefined, 'quiz', true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(mocks.pickChallenge).not.toHaveBeenCalled();
    current = quizState(8);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ expectedStateVersion: 8, question: 0 }));
    await vi.advanceTimersByTimeAsync(3_100);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ expectedStateVersion: 9, question: 1 }));
  });

  it('two long pauses, one on each question, only delay the bot', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(7, [2]), quizState(9, [2, 0], 'resolved'));
    const { io } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    current = quizState(6, undefined, 'quiz', true);
    await vi.advanceTimersByTimeAsync(25_000);
    current = quizState(6);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
    current = quizState(8, [2], 'quiz', true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
    current = quizState(8, [2]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(2);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ expectedStateVersion: 8, question: 1 }));
  });

  it('an answer saved while the clock failed to set still goes out at once, the clock is set again, and the bot goes on', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(6, [2]), quizState(7, [2, 0], 'resolved'));
    const { io, emit } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    timers.schedule.mockRejectedValueOnce(new Error('redis down'));
    const scheduledBefore = timers.schedule.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4_100);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('grid:state', expect.objectContaining({ state: expect.objectContaining({ stateVersion: 6 }) }));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(timers.schedule.mock.calls.length).toBeGreaterThan(scheduledBefore + 1);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ expectedStateVersion: 6, question: 1 }));
  });

  it('a challenge saved while the clock failed to set still reaches both players, and the bot still answers', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(6, [2], 'resolved'));
    const { io, emit } = fakeIo();
    timers.schedule.mockRejectedValueOnce(new Error('redis down'));
    const socket = { data: { user: { id: 'human' } }, emit: vi.fn() };
    await footballGridRealtimeService.handleChallengeCall(io, socket as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    expect(emit).toHaveBeenCalledWith('grid:state', expect.objectContaining({ state: expect.objectContaining({ stateVersion: 5 }) }));
    expect(socket.emit).toHaveBeenCalledWith('grid:command_result', expect.objectContaining({ outcome: 'challenge_called' }));
    await vi.advanceTimersByTimeAsync(4_100);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
  });

  it('a failed state read is retried', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    serverAnswers(quizState(6, [2], 'resolved'));
    const { io } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    mocks.loadState.mockRejectedValueOnce(new Error('db blip'));
    await vi.advanceTimersByTimeAsync(5_200);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(1);
  });

  it('a stale version is retried on the latest state instead of losing the quiz', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    mocks.pickChallenge.mockImplementationOnce(async () => {
      current = quizState(6);
      throw new ConflictError('stale', { gridCode: 'STALE_STATE' });
    });
    serverAnswers(quizState(7, [2], 'resolved'));
    const { io } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    await vi.advanceTimersByTimeAsync(4_500);
    expect(mocks.pickChallenge).toHaveBeenCalledTimes(2);
    expect(mocks.pickChallenge).toHaveBeenLastCalledWith(expect.objectContaining({ expectedStateVersion: 6, question: 0 }));
  });

  it('a bot stops when the challenge it was answering is gone', async () => {
    current = quizState(5);
    mocks.callChallenge.mockResolvedValue(current);
    const { io } = fakeIo();
    await footballGridRealtimeService.handleChallengeCall(io, { data: { user: { id: 'human' } }, emit: vi.fn() } as never, { matchId: 'm1', commandId: 'c1', expectedStateVersion: 4 });
    current = { ...quizState(6), challenge: null } as never;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.pickChallenge).not.toHaveBeenCalled();
  });

  it('a human pick is sent through and answered with its own command result', async () => {
    mocks.pickChallenge.mockResolvedValue(quizState(9, [2]));
    const { io, emit } = fakeIo();
    const socketEmit = vi.fn();
    await footballGridRealtimeService.handleChallengePick(io, { data: { user: { id: 'bot' } }, emit: socketEmit } as never, { matchId: 'm1', commandId: 'c9', expectedStateVersion: 8, question: 0, pick: 2 });
    expect(mocks.pickChallenge).toHaveBeenCalledWith({ matchId: 'm1', userId: 'bot', expectedStateVersion: 8, question: 0, pick: 2 });
    expect(emit).toHaveBeenCalledWith('grid:state', expect.objectContaining({ state: expect.objectContaining({ stateVersion: 9 }) }));
    expect(socketEmit).toHaveBeenCalledWith('grid:command_result', expect.objectContaining({ commandId: 'c9', outcome: 'challenge_picked', stateVersion: 9 }));
  });
});
