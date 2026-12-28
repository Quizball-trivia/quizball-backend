import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const repo = vi.hoisted(() => ({
  version: vi.fn(), boards: vi.fn(), criteria: vi.fn(), offBoards: vi.fn(), offBoard: vi.fn(), playerNames: vi.fn(), days: vi.fn(), disagreements: vi.fn(),
  answerCounts: vi.fn(), refusals: vi.fn(), shortNames: vi.fn(), definitionsHeld: vi.fn(), playerName: vi.fn(), updates: vi.fn(), nights: vi.fn(),
  runs: vi.fn(), inUse: vi.fn(), switchedOnBy: vi.fn(), makeup: vi.fn(), liveChecks: vi.fn(), lastNightly: vi.fn(),
}));
const judge = vi.hoisted(() => ({ getJudgedBoard: vi.fn(), getBoardAnswers: vi.fn(), resolveTyped: vi.fn() }));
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
  repo.runs.mockResolvedValue([]);
  repo.inUse.mockResolvedValue(null);
  repo.switchedOnBy.mockResolvedValue(null);
  repo.liveChecks.mockResolvedValue(null);
  repo.lastNightly.mockResolvedValue(null);
  repo.criteria.mockResolvedValue(criteria);
  repo.offBoards.mockResolvedValue([{ boardId: 'b3', reason: 'Wrong label' }]);
  repo.offBoard.mockImplementation(async (id: string) => (id === 'b3' ? 'Wrong label' : null));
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
    repo.days.mockResolvedValue([{ day: '2030-01-01', boardId: 'b2', reserved: false }, { day: '2030-01-02', boardId: 'gone', reserved: false }, { day: '2030-01-03', boardId: 'old', reserved: false }]);
    repo.answerCounts.mockResolvedValue([
      { outcome: 'correct', reason: 'accepted', n: 8 }, { outcome: 'wrong', reason: 'recognized_not_in_cell', n: 3 }, { outcome: 'wrong', reason: 'no_matching_alias', n: 1 },
    ]);
    const overview = await footballGridHqService.overview();
    expect(overview.packs).toEqual([{ theme: 'european', boards: 5, live: 2, daily: 0, pointless: 1, unanswerable: 1, off: 1 }]);
    expect(overview.liveWithPointless).toBe(1);
    expect(overview.typed).toEqual({ accepted: 8, known: 3, unknown: 1 });
    expect(overview.days).toEqual([
      { day: '2030-01-01', boardId: 'b2', reserved: false, pointless: true, state: 'pointless' }, { day: '2030-01-02', boardId: 'gone', reserved: false, pointless: false, state: null },
      { day: '2030-01-03', boardId: 'old', reserved: false, pointless: true, state: 'pointless' },
    ]);
  });

  it('counts every wrong typed name, a typo near someone outside the square as not known, and leaves out ambiguous and used ones', async () => {
    repo.days.mockResolvedValue([]);
    repo.answerCounts.mockResolvedValue([
      { outcome: 'correct', reason: 'accepted', n: 80 }, { outcome: 'wrong', reason: 'recognized_not_in_cell', n: 10 },
      { outcome: 'wrong', reason: 'nearest_typo_not_in_cell', n: 6 }, { outcome: 'wrong', reason: 'no_matching_alias', n: 4 },
      { outcome: 'ambiguous', reason: 'multiple_cell_candidates', n: 7 }, { outcome: 'already_used', reason: 'player_already_used', n: 3 },
    ]);
    // The counts are kept 15 minutes: a fresh copy of the service, so an earlier test's counts are not read.
    vi.resetModules();
    const { footballGridHqService: fresh } = await import('../../src/modules/football-grid/football-grid-hq.service.js');
    expect((await fresh.overview()).typed).toEqual({ accepted: 80, known: 10, unknown: 10 });
  });

  it('daily boards are ready up to the first day players cannot get, a reserved or missing one, counted from the daily game\'s today', async () => {
    repo.answerCounts.mockResolvedValue([]);
    const served = { boardId: '00000000-0000-4000-8000-000000000001' };
    repo.days.mockResolvedValue([
      { day: '2030-01-01', boardId: 'b1', reserved: false, board: served, found: true }, { day: '2030-01-02', boardId: 'b1', reserved: false, board: served, found: true },
      { day: '2030-01-03', boardId: null, reserved: true, board: { reserved: true }, found: false }, { day: '2030-01-04', boardId: 'b1', reserved: false, board: served, found: true },
    ]);
    // 02:00 UTC on Jan 1 is still Dec 31 for the daily game (Buenos Aires); 05:00 UTC is Jan 1.
    await footballGridHqService.overview(new Date('2030-01-01T02:00:00Z'));
    expect(repo.days).toHaveBeenLastCalledWith('2029-12-31');
    const overview = await footballGridHqService.overview(new Date('2030-01-01T05:00:00Z'));
    expect(repo.days).toHaveBeenLastCalledWith('2030-01-01');
    expect(repo.boards).toHaveBeenCalledWith('v1', '2030-01-01');
    expect(overview.readyUntil).toBe('2030-01-02');
    expect(overview.days[2]).toMatchObject({ day: '2030-01-03', reserved: true, state: null });
    repo.days.mockResolvedValue([{ day: '2030-01-02', boardId: 'b1', reserved: false, board: served, found: true }]);
    expect((await footballGridHqService.overview(new Date('2030-01-01T05:00:00Z'))).readyUntil).toBeNull();
    // A day the daily game cannot read (no board id) is not served either.
    repo.days.mockResolvedValue([{ day: '2030-01-01', boardId: 'b1', reserved: false, board: served, found: true }, { day: '2030-01-02', boardId: null, reserved: false, board: {}, found: false }]);
    expect((await footballGridHqService.overview(new Date('2030-01-01T05:00:00Z'))).readyUntil).toBe('2030-01-01');
    // Nor a day whose board is gone: the game fails to load it.
    repo.days.mockResolvedValue([{ day: '2030-01-01', boardId: 'b1', reserved: false, board: served, found: true }, { day: '2030-01-02', boardId: 'gone', reserved: false, board: { boardId: '00000000-0000-4000-8000-000000000009' }, found: false }]);
    const gone = await footballGridHqService.overview(new Date('2030-01-01T05:00:00Z'));
    expect(gone.readyUntil).toBe('2030-01-01');
    expect(gone.days[1]).toMatchObject({ state: null });
    // A board of a retired release is still read by the daily game: its day counts.
    repo.days.mockResolvedValue([{ day: '2030-01-01', boardId: 'retired', reserved: false, board: { boardId: '00000000-0000-4000-8000-000000000008' }, found: true }]);
    expect((await footballGridHqService.overview(new Date('2030-01-01T05:00:00Z'))).readyUntil).toBe('2030-01-01');
  });

  it('says why a blocked board is blocked', async () => {
    repo.boards.mockResolvedValue([
      board('b1', null, null), board('b2', {}, 'unbound'), board('b3', { errors: ['Cell 4 has fewer than two recognizable answers'] }, 'rejected'),
    ]);
    repo.offBoards.mockResolvedValue([]);
    const { boards } = await footballGridHqService.boards({ limit: 10, offset: 0 });
    expect(boards.map((item) => item.blockedWhy)).toEqual([
      ['The answers in use were not checked against this board.'], ['A row or column is not linked to the answers.'], ['Cell 4 has fewer than two recognizable answers'],
    ]);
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

  it('names the languages a row lacks when only a coming daily board of a replaced release uses it', async () => {
    repo.boards.mockResolvedValue([board('old', { cellSizes, implied: [], dealable: true })]);
    repo.criteria.mockResolvedValue(criteria.map((row, i) => (i === 0 ? { ...row, labels: { ...row.labels, ru: null } } : row)));
    const { conditions } = await footballGridHqService.conditions();
    expect(conditions.filter((row) => row.missing.length > 0)).toMatchObject([{ label: 'Lumen Athletic', missing: ['ru'] }]);
  });

  it('gives a row or column no list size when it is not linked, a key of its own, and the full count of unnamed footballers', async () => {
    repo.criteria.mockResolvedValue(criteria.map((row, i) => (i === 0 ? { ...row, definitionId: null, members: null } : row)));
    repo.playerNames.mockResolvedValue(Array.from({ length: 501 }, (_, i) => ({ name: `Quill ${i}`, names: { ka: null, ru: 'Иво', el: 'Ίβο', ar: 'إيفو' } })));
    const result = await footballGridHqService.conditions();
    expect(result.conditions.find((row) => row.label === 'Lumen Athletic')).toMatchObject({ id: 'criterion:c0', players: null });
    expect(new Set(result.conditions.map((row) => row.id)).size).toBe(result.conditions.length);
    expect(result.unnamed).toHaveLength(500);
    expect(result.unnamedTotal).toBe(501);
  });

  it('shows what each update added to the one before, and says when the nightly check did not run', async () => {
    const version = (label: string, players: number, facts: number, names: number) => ({ label, at: '2030-01-02T04:00:00Z', active: false, nightly: false, players, facts, names, boards: 9, blocked: null });
    repo.updates.mockResolvedValue([version('new', 12, 130, 70), version('old', 10, 100, 60)]);
    repo.nights.mockResolvedValue([{ night: '2030-01-02', ranAt: '2030-01-02T04:30:00Z', status: 'updated' }]);
    repo.lastNightly.mockResolvedValue('2030-01-02T04:30:00Z');
    const early = await footballGridHqService.updates(Date.parse('2030-01-03T04:30:00Z'));
    expect(early.versions.map((row) => row.added)).toEqual([{ players: 2, facts: 30, names: 10 }, null]);
    expect(early.late).toBe(false);
    expect((await footballGridHqService.updates(Date.parse('2030-01-03T17:00:00Z'))).late).toBe(true);
    repo.nights.mockResolvedValue([]);
    repo.lastNightly.mockResolvedValue(null);
    expect((await footballGridHqService.updates()).late).toBe(false);
  });

  it('is late only when the nightly update itself is, and never on a server without one', async () => {
    repo.updates.mockResolvedValue([]);
    repo.nights.mockResolvedValue([{ night: '2030-01-05', ranAt: '2030-01-05T09:00:00Z', status: 'updated' }]);
    repo.runs.mockResolvedValue([{ id: 'r1', kind: 'sweep', ranAt: '2030-01-05T09:00:00Z', status: 'updated' }]);
    repo.lastNightly.mockResolvedValue('2030-01-02T04:30:00Z');
    expect(await footballGridHqService.updates(Date.parse('2030-01-05T10:00:00Z'))).toMatchObject({ late: true, nightly: true, lastNightlyAt: '2030-01-02T04:30:00Z' });
    repo.lastNightly.mockResolvedValue(null);
    expect(await footballGridHqService.updates(Date.parse('2030-01-09T10:00:00Z'))).toMatchObject({ late: false, nightly: false });
  });

  it('sends counts only: why a run broke is not shown, and a night\'s sources keep their known keys', async () => {
    repo.updates.mockResolvedValue([]);
    repo.nights.mockResolvedValue([
      { night: '2030-01-05', ranAt: '2030-01-05T09:00:00Z', status: 'failed', note: 'Error at /home/x/private/file', sources: { footballDb: '2030-01-01', path: '/home/x', typedNights: 3, freshPlayers: 'many' } },
      { night: '2030-01-04', ranAt: '2030-01-04T09:00:00Z', status: 'stopped', note: 'Right names that would no longer be accepted: 2.', sources: null },
    ]);
    repo.runs.mockResolvedValue([{ id: 'r1', kind: 'nightly', ranAt: '2030-01-05T09:00:00Z', status: 'failed', note: 'Error at /home/x' }]);
    const result = await footballGridHqService.updates();
    expect(result.nights.map((night) => [night.note, night.sources])).toEqual([[null, { footballDb: '2030-01-01', typedNights: 3 }], ['Right names that would no longer be accepted: 2.', null]]);
    expect(result.runs[0].note).toBeNull();
  });

  it('shows the set in use with the run that compared and switched it on, and none when it went in another way', async () => {
    repo.updates.mockResolvedValue([]);
    repo.nights.mockResolvedValue([]);
    const inUse = { id: 'v9', label: 'sweep-lumen', activatedAt: '2030-01-05T09:00:00Z', players: 12, facts: 30, names: 40, boards: { certified: 5, pointless: 1, rejected: 0, unbound: 0 }, rollout: { online: 100, solo: 100, daily: 100 } };
    repo.inUse.mockResolvedValue(inUse);
    const makeup = { total: 30, families: { club: 20, country: 10 }, proofs: { release: 5, records: 25, twin: 0, other: 0 } };
    repo.makeup.mockResolvedValue(makeup);
    const check = { id: 'r1', candidateLabel: 'sweep-lumen', compared: true, lost: 0, rightTyped: 100, rightAfter: 98 };
    repo.switchedOnBy.mockResolvedValue(check);
    expect((await footballGridHqService.updates()).inUse).toEqual({ ...inUse, check, makeup });
    expect(repo.switchedOnBy).toHaveBeenCalledWith('sweep-lumen');
    // A sealed set never changes: its makeup is read once.
    await footballGridHqService.updates();
    expect(repo.makeup).toHaveBeenCalledTimes(1);
    repo.inUse.mockResolvedValue(null);
    expect((await footballGridHqService.updates()).inUse).toBeNull();
  });

  it('works out a change only from counts both updates recorded', async () => {
    const version = (label: string, players: number | null, facts: number | null) => ({ label, at: '2030-01-02T04:00:00Z', active: false, nightly: false, players, facts, names: null, boards: null, blocked: null });
    repo.updates.mockResolvedValue([version('new', 12, 130), version('old', null, 100)]);
    repo.nights.mockResolvedValue([]);
    expect((await footballGridHqService.updates()).versions[0].added).toEqual({ players: null, facts: 30, names: null });
  });

  it('finds boards by the words of their conditions and by state', async () => {
    expect((await footballGridHqService.boards({ q: 'vesper title', limit: 2, offset: 0 }))).toMatchObject({ total: 5, boards: [{ id: 'b1' }, { id: 'b2' }] });
    expect((await footballGridHqService.boards({ state: 'off', limit: 10, offset: 0 })).boards).toMatchObject([{ id: 'b3', offReason: 'Wrong label' }]);
    expect((await footballGridHqService.boards({ state: 'pointless', limit: 10, offset: 0 })).boards.map((item) => item.id)).toEqual(['b2', 'b5']);
    expect((await footballGridHqService.boards({ q: 'nowhere', limit: 10, offset: 0 })).total).toBe(0);
    expect((await footballGridHqService.boards({ ids: ['b3', 'gone'], limit: 10, offset: 0 })).boards.map((item) => item.id)).toEqual(['b3']);
    expect(Object.keys((await footballGridHqService.headings('b1'))!)).toEqual(['rows', 'columns', 'cells']);
    expect(await footballGridHqService.headings('gone')).toBeNull();
  });

  it('lists the live boards with a pointless square on their own, and counts each list as it is filtered', async () => {
    repo.days.mockResolvedValue([]);
    repo.answerCounts.mockResolvedValue([]);
    expect((await footballGridHqService.boards({ state: 'live', pointless: true, limit: 10, offset: 0 })).boards.map((item) => item.id)).toEqual(['b5']);
    const overview = await footballGridHqService.overview();
    expect(overview.liveWithPointless).toBe(1);
    expect(overview.withPointless).toBe((await footballGridHqService.boards({ state: 'pointless', limit: 10, offset: 0 })).total);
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

  it('shows the names of each square from the squares alone, without loading the name index', async () => {
    judge.getBoardAnswers.mockResolvedValue(new Map([[0, [{ cellIndex: 0, playerId: 'p1', name: 'Ivo Quill' }]], [4, [{ cellIndex: 4, playerId: 'p2', name: 'Bo Quill' }]]]));
    const { squares } = await footballGridHqService.board('b1');
    expect(squares[0]).toEqual(['Ivo Quill']);
    expect(squares[4]).toEqual(['Bo Quill']);
    expect(squares[8]).toEqual([]);
    expect(judge.getBoardAnswers).toHaveBeenCalledWith('b1', 'v1');
    expect(judge.getJudgedBoard).not.toHaveBeenCalled();
  });

  it('opens a switched-off board the active answers do not cover, without its names', async () => {
    repo.offBoards.mockResolvedValue([{ boardId: 'b4', reason: 'Wrong label' }]);
    repo.offBoard.mockResolvedValue('Wrong label');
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
    repo.refusals.mockResolvedValue([
      { playerId: 'p2', player: 'Bo Quill', lacksId: 'd3', lacks: 'Lumen League', withId: 'd4', withLabel: 'Vesper', times: 4, people: 3 },
      { playerId: 'p2', player: 'Bo Quill', lacksId: 'd3', lacks: 'Lumen League', withId: 'd5', withLabel: 'Forward', times: 2, people: 2 },
    ]);
    repo.shortNames.mockResolvedValue([]);
    repo.disagreements.mockResolvedValue([
      { playerId: 'p1', player: 'Ivo Quill', hasId: 'd0', lacksId: 'd3' }, { playerId: 'p2', player: 'Bo Quill', hasId: 'd2', lacksId: 'd3' },
    ]);
    const refused = await footballGridHqService.refused();
    expect(refused.doubts).toEqual({ total: 2, rows: [
      { player: 'Bo Quill', has: 'Lumen Rovers', lacks: 'Lumen League', refused: 6 }, { player: 'Ivo Quill', has: 'Lumen Athletic', lacks: 'Lumen League', refused: 0 },
    ] });
    expect(refused.most).toEqual([
      { player: 'Bo Quill', lacks: 'Lumen League', withLabel: 'Vesper', times: 4, people: 3 }, { player: 'Bo Quill', lacks: 'Lumen League', withLabel: 'Forward', times: 2, people: 2 },
    ]);
  });

  it('reads the switch of a board fresh: a switch made through another server shows at once', async () => {
    repo.days.mockResolvedValue([]);
    expect((await footballGridHqService.board('b3')).board).toMatchObject({ state: 'off', offReason: 'Wrong label' });
    repo.offBoard.mockResolvedValue(null);
    expect((await footballGridHqService.board('b3')).board).toMatchObject({ state: 'live', offReason: null });
    repo.offBoard.mockResolvedValue('Bad square');
    expect((await footballGridHqService.board('b1')).board).toMatchObject({ state: 'off', offReason: 'Bad square' });
  });
});

