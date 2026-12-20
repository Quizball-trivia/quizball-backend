import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const repo = vi.hoisted(() => ({
  version: vi.fn(), boards: vi.fn(), criteria: vi.fn(), offBoards: vi.fn(), playerNames: vi.fn(), days: vi.fn(), disagreements: vi.fn(),
  answerCounts: vi.fn(), refusals: vi.fn(), shortNames: vi.fn(), definitionsHeld: vi.fn(), playerName: vi.fn(), updates: vi.fn(), nights: vi.fn(),
}));
const judge = vi.hoisted(() => ({ getJudgedBoard: vi.fn(), resolveTyped: vi.fn() }));
vi.mock('../../src/modules/football-grid/football-grid-hq.repo.js', () => ({ footballGridHqRepo: repo }));
vi.mock('../../src/modules/football-grid/football-grid-judge.service.js', () => ({ footballGridJudge: judge }));

import { boardState, footballGridHqService } from '../../src/modules/football-grid/football-grid-hq.service.js';

// Invented universe: Lumen clubs, Vesper nations, Quill footballers.
const names = ['Lumen Athletic', 'Lumen Title', 'Lumen Rovers', 'Lumen League', 'Vesper', 'Forward'];
const keys = ['club:lumen-a', 'trophy:la-liga-title', 'club:lumen-r', 'league:la-liga', 'country:vesper', 'wildcard:position-fwd'];
const locales = ['es', 'en', 'tr', 'pt', 'de', 'fr', 'it', 'id'];
const labelsOf = (text: string) => ({ ...Object.fromEntries(locales.map((l) => [l, text])), ka: 'ლუმენი', ru: 'Люмен', el: 'Λούμεν', ar: 'لومن' });
const criteria = keys.map((key, i) => ({ id: `c${i}`, labels: labelsOf(names[i]), key, family: key.split(':')[0], label: names[i], definitionId: `d${i}`, members: 50 }));
const board = (id: string, metrics: object | null, status: string | null = 'certified') =>
  ({ id, releaseId: 'r1', inPool: id !== 'old', theme: 'european', difficulty: 'easy', rows: ['c0', 'c1', 'c2'], columns: ['c3', 'c4', 'c5'], status, metrics });
const cellSizes = [9, 8, 7, 6, 5, 4, 3, 2, 1];

beforeEach(() => {
  vi.clearAllMocks();
  footballGridHqService.forgetBoards();
  repo.version.mockResolvedValue({ id: 'v1', activatedAt: null, players: 10 });
  repo.criteria.mockResolvedValue(criteria);
  repo.offBoards.mockResolvedValue([{ boardId: 'b3', reason: 'Wrong label' }]);
  repo.playerNames.mockResolvedValue([{ name: 'Ivo Quill', names: { ka: 'ივო', ru: 'Иво', el: 'Ίβο', ar: 'إيفو' } }]);
  repo.boards.mockResolvedValue([
    board('b1', { cellSizes, implied: [], dealable: true }),
    board('b2', { cellSizes, implied: [{ cell: 3, why: 'rule' }], dealable: false }),
    board('b3', { cellSizes, implied: [], dealable: true }),
    board('b4', null, null),
    board('b5', { cellSizes }),
    board('old', { cellSizes, implied: [{ cell: 0, why: 'measured' }], dealable: false }),
  ]);
});

describe('Tic Tac Toe in HQ', () => {
  it('says what stops a board, a person first', () => {
    expect(boardState({ status: 'certified', metrics: { dealable: false } }, true)).toBe('off');
    expect(boardState({ status: 'rejected', metrics: {} }, false)).toBe('unanswerable');
    expect(boardState({ status: null, metrics: null }, false)).toBe('unanswerable');
    expect(boardState({ status: 'certified', metrics: {} }, false)).toBe('live');
    expect(boardState({ status: 'certified', metrics: {}, daily: true }, false)).toBe('daily');
    expect(boardState({ status: 'certified', metrics: { dealable: false }, daily: true }, false)).toBe('pointless');
  });

  it('counts each pack by state, and names a live board whose pointless square no version marked', async () => {
    repo.days.mockResolvedValue([{ day: '2030-01-01', boardId: 'b2' }, { day: '2030-01-02', boardId: 'gone' }, { day: '2030-01-03', boardId: 'old' }]);
    repo.answerCounts.mockResolvedValue([
      { outcome: 'correct', reason: 'accepted', n: 8 }, { outcome: 'wrong', reason: 'recognized_not_in_cell', n: 3 }, { outcome: 'wrong', reason: 'no_matching_alias', n: 1 },
    ]);
    const overview = await footballGridHqService.overview();
    expect(overview.packs).toEqual([{ theme: 'european', boards: 5, live: 2, daily: 0, pointless: 1, unanswerable: 1, off: 1 }]);
    expect(overview.liveWithPointless).toBe(1);
    expect(overview.typed).toEqual({ accepted: 8, known: 3, unknown: 1 });
    expect(overview.days).toEqual([{ day: '2030-01-01', boardId: 'b2', pointless: true, state: 'pointless' }, { day: '2030-01-02', boardId: 'gone', pointless: false, state: null }, { day: '2030-01-03', boardId: 'old', pointless: true, state: 'pointless' }]);
  });

  it('names the languages a label or a footballer lacks, a Latin name left in Georgian among them', async () => {
    repo.criteria.mockResolvedValue(criteria.map((row, i) => (i === 0 ? { ...row, labels: { ...row.labels, ka: 'Lumen Athletic', el: null } } : row)));
    repo.playerNames.mockResolvedValue([{ name: 'Ivo Quill', names: { ka: 'ივო', ru: null, el: 'Ivo', ar: 'إيفو' } }]);
    repo.days.mockResolvedValue([]);
    repo.answerCounts.mockResolvedValue([]);
    expect((await footballGridHqService.overview()).untranslated).toEqual({ conditions: 1, players: 1 });
    const { conditions, unnamed } = await footballGridHqService.conditions();
    expect(conditions.filter((row) => row.missing.length > 0)).toMatchObject([{ label: 'Lumen Athletic', missing: ['ka', 'el'] }]);
    expect(unnamed).toEqual([{ player: 'Ivo Quill', missing: ['ru', 'el'] }]);
  });

  it('shows what each update added to the one before, and says when the nightly check did not run', async () => {
    const version = (label: string, players: number, facts: number, names: number) => ({ label, at: '2030-01-02T04:00:00Z', active: false, nightly: false, players, facts, names, boards: 9, blocked: null });
    repo.updates.mockResolvedValue([version('new', 12, 130, 70), version('old', 10, 100, 60)]);
    repo.nights.mockResolvedValue([{ night: '2030-01-02', ranAt: '2030-01-02T04:30:00Z', status: 'updated' }]);
    const early = await footballGridHqService.updates(Date.parse('2030-01-03T04:30:00Z'));
    expect(early.versions.map((row) => row.added)).toEqual([{ players: 2, facts: 30, names: 10 }, null]);
    expect(early.late).toBe(false);
    expect((await footballGridHqService.updates(Date.parse('2030-01-03T17:00:00Z'))).late).toBe(true);
    repo.nights.mockResolvedValue([]);
    expect((await footballGridHqService.updates()).late).toBe(false);
  });

  it('finds boards by the words of their conditions and by state', async () => {
    expect((await footballGridHqService.boards({ q: 'vesper title', limit: 2, offset: 0 }))).toMatchObject({ total: 5, boards: [{ id: 'b1' }, { id: 'b2' }] });
    expect((await footballGridHqService.boards({ state: 'off', limit: 10, offset: 0 })).boards).toMatchObject([{ id: 'b3', offReason: 'Wrong label' }]);
    expect((await footballGridHqService.boards({ state: 'pointless', limit: 10, offset: 0 })).boards.map((item) => item.id)).toEqual(['b2', 'b5']);
    expect((await footballGridHqService.boards({ q: 'nowhere', limit: 10, offset: 0 })).total).toBe(0);
  });

  it('says which condition a refused footballer lacks', async () => {
    judge.getJudgedBoard.mockResolvedValue({});
    judge.resolveTyped.mockReturnValue({ outcome: 'wrong', playerId: null, diagnostics: { reason: 'recognized_not_in_cell', candidateCount: 1, candidatePlayerIds: ['p1'] } });
    repo.playerName.mockResolvedValue('Ivo Quill');
    repo.definitionsHeld.mockResolvedValue(new Set(['d1']));
    expect(await footballGridHqService.test('b1', 4, 'Quill')).toEqual({ accepted: false, ambiguous: false, player: 'Ivo Quill', sharedBy: 1, lacks: ['Vesper'] });
    expect(repo.definitionsHeld).toHaveBeenCalledWith('v1', 'p1', ['d1', 'd4']);
  });

  it('a typo near someone outside the square is not reported as that footballer', async () => {
    judge.getJudgedBoard.mockResolvedValue({});
    judge.resolveTyped.mockReturnValue({ outcome: 'wrong', playerId: null, diagnostics: { reason: 'nearest_typo_not_in_cell', candidateCount: 1, candidatePlayerIds: ['p1'] } });
    expect(await footballGridHqService.test('b1', 4, 'Quil')).toMatchObject({ accepted: false, player: null });
    expect(repo.playerName).not.toHaveBeenCalled();
  });

  it('opens a switched-off board the active answers do not cover, without its names', async () => {
    repo.offBoards.mockResolvedValue([{ boardId: 'b4', reason: 'Wrong label' }]);
    expect(await footballGridHqService.board('b4')).toMatchObject({ board: { state: 'off', judged: false }, squares: [] });
    await expect(footballGridHqService.test('b4', 0, 'Quill')).rejects.toThrow(/do not cover/);
    expect(judge.getJudgedBoard).not.toHaveBeenCalled();
  });

  it('does without a read over recent play that failed', async () => {
    repo.version.mockResolvedValue({ id: 'v2', activatedAt: null, players: 10 });
    repo.refusals.mockRejectedValue(new Error('timeout'));
    repo.shortNames.mockRejectedValue(new Error('timeout'));
    repo.disagreements.mockResolvedValue([{ playerId: 'p1', player: 'Ivo Quill', hasId: 'd0', lacksId: 'd3' }]);
    expect(await footballGridHqService.refused()).toMatchObject({ shortNames: null, most: null, doubts: { total: 1 } });
    await footballGridHqService.refused();
    expect(repo.refusals).toHaveBeenCalledTimes(1);
  });

  it('puts the disagreements players actually hit first', async () => {
    repo.refusals.mockResolvedValue([{ playerId: 'p2', player: 'Bo Quill', lacksId: 'd3', lacks: 'Lumen League', withLabel: 'Vesper', times: 4, people: 3 }]);
    repo.shortNames.mockResolvedValue([]);
    repo.disagreements.mockResolvedValue([
      { playerId: 'p1', player: 'Ivo Quill', hasId: 'd0', lacksId: 'd3' }, { playerId: 'p2', player: 'Bo Quill', hasId: 'd2', lacksId: 'd3' },
    ]);
    const refused = await footballGridHqService.refused();
    expect(refused.doubts).toEqual({ total: 2, rows: [
      { player: 'Bo Quill', has: 'Lumen Rovers', lacks: 'Lumen League', refused: 4 }, { player: 'Ivo Quill', has: 'Lumen Athletic', lacks: 'Lumen League', refused: 0 },
    ] });
    expect(refused.most).toEqual([{ player: 'Bo Quill', lacks: 'Lumen League', withLabel: 'Vesper', times: 4, people: 3 }]);
  });
});
