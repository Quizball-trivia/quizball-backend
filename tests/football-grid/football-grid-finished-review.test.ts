import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const players = vi.hoisted(() => ({ byCell: new Map<number, unknown[]>() }));
vi.mock('../../src/modules/football-grid/football-grid-options.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/football-grid/football-grid-options.js')>()),
  getFootballGridBoardPlayers: vi.fn(async () => players.byCell),
}));

const { footballGridRepo } = await import('../../src/modules/football-grid/football-grid.repo.js');
const { footballGridService, FINISHED_CELL_ANSWERS_MAX } = await import('../../src/modules/football-grid/football-grid.service.js');
const { createFootballGridState } = await import('../../src/modules/football-grid/football-grid.engine.js');
const { footballGridRealtimeService } = await import('../../src/realtime/services/football-grid-realtime.service.js');

const criterion = (id: string) => ({ id, key: id, family: 'club' as const, labelEn: id, labelKa: id, assetKey: null, difficulty: 'normal' as const });
const board = (matchId: string, phase: 'terminal' | 'live', users: [string, string] = ['ana', 'beka']) => {
  const state = createFootballGridState({
    matchId,
    board: { boardId: `board-${matchId}`, boardVersion: 1, checksum: 'sum', rows: ['a', 'b', 'c'].map(criterion) as never, columns: ['d', 'e', 'f'].map(criterion) as never },
    players: [{ userId: users[0], seat: 1 }, { userId: users[1], seat: 2 }], openerUserId: users[0], nowMs: 1000,
  });
  return phase === 'terminal' ? { ...state, phase: 'terminal' as const } : state;
};
const footballer = (n: number) => ({ playerId: `p${n}`, name: `Player ${n}`, nameKa: null, nameRu: null, nameEl: null, imageUrl: null, fame: 1 });

describe('reviewing finished Tic Tac Toe boards', () => {
  const states = new Map<string, ReturnType<typeof board>>();
  beforeEach(() => {
    states.clear();
    players.byCell = new Map([[4, Array.from({ length: FINISHED_CELL_ANSWERS_MAX + 3 }, (_, i) => footballer(i))]]);
    vi.spyOn(footballGridRepo, 'loadState').mockImplementation(async (id) => (states.get(id) ?? null) as never);
    vi.spyOn(footballGridRepo, 'getMatchJudgePin').mockResolvedValue(null as never);
    vi.spyOn(footballGridRepo, 'getMatchPhase').mockResolvedValue('terminal' as never);
    vi.spyOn(footballGridRepo, 'getAliasesForRelease').mockResolvedValue([]);
    vi.spyOn(footballGridRepo, 'getBoardAnswerContext').mockResolvedValue({ aliasReleaseId: null, answers: [] } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('lists a cell\'s accepted answers once the board is over, capped, with the full count', async () => {
    states.set('m1', board('m1', 'terminal'));
    const result = await footballGridService.getFinishedCellAnswers({ matchId: 'm1', userId: 'ana', cellIndex: 4 });
    expect(result.total).toBe(FINISHED_CELL_ANSWERS_MAX + 3);
    expect(result.players).toHaveLength(FINISHED_CELL_ANSWERS_MAX);
    expect(result.players[0]).toEqual({ playerId: 'p0', name: 'Player 0', nameKa: null, nameRu: null, nameEl: null, imageUrl: null });
  });

  it('never gives answers or boards while the board is being played, or to someone outside it', async () => {
    states.set('m1', board('m1', 'live'));
    await expect(footballGridService.getFinishedCellAnswers({ matchId: 'm1', userId: 'ana', cellIndex: 4 })).rejects.toThrow();
    await expect(footballGridService.getSeriesReview('m1', 'ana')).rejects.toThrow();
    states.set('m1', board('m1', 'terminal'));
    await expect(footballGridService.getFinishedCellAnswers({ matchId: 'm1', userId: 'stranger', cellIndex: 4 })).rejects.toThrow();

    const emit = vi.fn();
    await footballGridRealtimeService.handleAnswersRequest({ emit, data: { user: { id: 'stranger' } } } as never, { matchId: 'm1', cellIndex: 4 });
    expect(emit).toHaveBeenCalledWith('grid:answers', { matchId: 'm1', cellIndex: 4, total: 0, players: null });
  });

  it('the review holds the finished boards of the series in order, only those the player was in', async () => {
    states.set('m1', board('m1', 'terminal'));
    states.set('m2', board('m2', 'live'));
    states.set('m3', board('m3', 'terminal', ['beka', 'gio']));
    states.set('m4', board('m4', 'terminal'));
    vi.spyOn(footballGridRepo, 'getEarlierSeriesMatchIds').mockResolvedValue(['m1', 'm2', 'm3']);
    const emit = vi.fn();
    await footballGridRealtimeService.handleReviewRequest({ emit, data: { user: { id: 'ana' } } } as never, 'm4');
    const [event, payload] = emit.mock.calls[0];
    expect(event).toBe('grid:review');
    expect(payload.boards.map((state: { matchId: string }) => state.matchId)).toEqual(['m1', 'm4']);
  });
});
