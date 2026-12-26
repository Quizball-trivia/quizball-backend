import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Invented footballers only: this repository is public.
vi.mock('../../src/modules/football-grid/football-grid-eligibility.repo.js', () => ({
  footballGridEligibilityRepo: {
    getVersionStatus: vi.fn(async () => 'ready'),
    getAliasesPage: vi.fn(async (versionId: string) => [
      { id: `${versionId}:1`, playerId: 'p1', alias: 'Tavo Velmor', normalizedAlias: 'tavovelmor', locale: 'en', acceptancePolicy: 'exact' },
    ]),
    getNamesakesPage: vi.fn(async () => []),
    getPlayerIdentities: vi.fn(async () => new Map()),
    getRenown: vi.fn(async () => new Map([['p1', 5]])),
    isBoardCertified: vi.fn(async () => true),
    getBoardBindings: vi.fn(async () => ({ rows: ['r0', 'r1', 'r2'], columns: ['c0', 'c1', 'c2'] })),
    getBoardCells: vi.fn(async () => [{ cellIndex: 0, playerId: 'p1', nameEn: 'Tavo Velmor', nameKa: null, nameRu: null, nameEl: null, nameAr: null, imageUrl: null }]),
  },
}));

const { footballGridJudge } = await import('../../src/modules/football-grid/football-grid-judge.service.js');
const { footballGridEligibilityRepo } = await import('../../src/modules/football-grid/football-grid-eligibility.repo.js');
const { footballGridService, releaseExpiredContent } = await import('../../src/modules/football-grid/football-grid.service.js');
const { footballGridRepo } = await import('../../src/modules/football-grid/football-grid.repo.js');

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
async function inMemory(ref: WeakRef<object>): Promise<boolean> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    collect();
  }
  return ref.deref() !== undefined;
}
/** Activates a version, plays boards on it and keeps nothing but a weak reference to its names. */
async function playOn(versionId: string): Promise<WeakRef<object>> {
  await footballGridJudge.warmVersion(versionId);
  for (const board of ['board-1', 'board-2']) await footballGridJudge.getJudgedBoard(board, versionId);
  return new WeakRef((await footballGridJudge.getJudgedBoard('board-1', versionId)).universe);
}
const loadsOf = (versionId: string) => vi.mocked(footballGridEligibilityRepo.getAliasesPage).mock.calls.filter(([id]) => id === versionId).length;

afterEach(() => { vi.useRealTimers(); footballGridJudge.resetCaches(); vi.clearAllMocks(); });

describe('answer sets that are no longer used leave memory', () => {
  it('keeps the active version and two older ones, however many are activated', async () => {
    const refs = [];
    for (const version of ['a', 'b', 'c', 'd', 'e']) refs.push(await playOn(version));
    const held = [];
    for (const ref of refs) held.push(await inMemory(ref));
    expect(held).toEqual([false, false, true, true, true]);
  });

  it('still judges a match of a version it let go: loaded once more, for all its boards', async () => {
    for (const version of ['a', 'b', 'c', 'd']) await playOn(version);
    expect(loadsOf('a')).toBe(1);
    const boards = await Promise.all(['board-1', 'board-2'].map((board) => footballGridJudge.getJudgedBoard(board, 'a')));
    expect(boards.map((board) => board.judgeVersionId)).toEqual(['a', 'a']);
    expect(footballGridJudge.resolveTyped(boards[0], 0, 'Tavo Velmor', []).outcome).toBe('correct');
    expect(loadsOf('a')).toBe(2);
    expect(footballGridJudge.isVersionLoaded('d')).toBe(true);
  });

  it('two older versions played in turn are read once each', async () => {
    for (const version of ['a', 'b', 'c']) await playOn(version);
    for (let i = 0; i < 6; i += 1) for (const version of ['a', 'b']) await footballGridJudge.getJudgedBoard('board-1', version);
    expect(['a', 'b', 'c'].map(loadsOf)).toEqual([1, 1, 1]);
  });

  it('lets go of the version unused for longest, not the one still played', async () => {
    for (const version of ['a', 'b', 'c']) await playOn(version);
    await footballGridJudge.getJudgedBoard('board-1', 'a');
    await playOn('d');
    await footballGridJudge.getJudgedBoard('board-1', 'a');
    expect(loadsOf('a')).toBe(1);
  });

  it('answers on versions it let go share one load each while a newer version is still loading', async () => {
    for (const version of ['a', 'b', 'c', 'd', 'e']) await playOn(version);
    vi.mocked(footballGridEligibilityRepo.getAliasesPage).mockClear();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    vi.mocked(footballGridEligibilityRepo.getNamesakesPage).mockImplementation(async () => { await gate; return []; });
    const warming = footballGridJudge.warmVersion('f');
    const answers = [];
    for (let i = 0; i < 20; i += 1) {
      for (const version of ['a', 'b']) answers.push(footballGridJudge.getJudgedBoard(`board-${1 + (i % 2)}`, version));
      await new Promise((resolve) => setImmediate(resolve));
    }
    open();
    await Promise.all([warming, ...answers]);
    vi.mocked(footballGridEligibilityRepo.getNamesakesPage).mockImplementation(async () => []);
    expect(['a', 'b', 'f'].map(loadsOf)).toEqual([1, 1, 1]);
    expect(footballGridJudge.isVersionLoaded('f')).toBe(true);
  });

  it('a load that failed is not remembered as loading', async () => {
    vi.mocked(footballGridEligibilityRepo.getAliasesPage).mockRejectedValueOnce(new Error('pooler busy'));
    await expect(footballGridJudge.getJudgedBoard('board-1', 'a')).rejects.toThrow('pooler busy');
    const first = await playOn('a');
    for (const version of ['b', 'c', 'd']) await playOn(version);
    expect(await inMemory(first)).toBe(false);
  });
});

describe('content of matches nobody reads again', () => {
  it('is let go once expired; its generation stays and a reader that holds it is not disturbed', () => {
    const old = { generation: 3, value: { universe: {} }, expiresAt: 1_000 };
    const live = { generation: 0, value: { universe: {} }, expiresAt: 5_000 };
    const cache = new Map<string, { generation: number; value: object | null; expiresAt: number }>([['old', old], ['live', live]]);
    releaseExpiredContent(cache, 1_000);
    expect(cache.get('old')).toEqual({ generation: 3, value: null, expiresAt: 1_000 });
    expect(cache.get('live')).toBe(live);
    expect(old.value).not.toBeNull();
    expect([...cache.keys()]).toEqual(['old', 'live']);
  });

  it('a match left alone does not keep its answer set: the next match to be read clears it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const pins: Record<string, string> = { left: 'a', next: 'e' };
    const spies = [
      vi.spyOn(footballGridService, 'getState').mockResolvedValue({ phase: 'terminal', board: { boardId: 'board-1' } } as never),
      vi.spyOn(footballGridRepo, 'getMatchJudgePin').mockImplementation(async (id) => ({ boardId: 'board-1', judgeVersionId: pins[id], settings: {} }) as never),
      vi.spyOn(footballGridRepo, 'getMatchPhase').mockResolvedValue('turn' as never),
    ];
    const read = (matchId: string) => footballGridService.getFinishedCellAnswers({ matchId, userId: 'u', cellIndex: 0 });
    await footballGridJudge.warmVersion('a');
    await read('left');
    const names = await playOn('a');
    for (const version of ['b', 'c', 'd', 'e']) await playOn(version);
    expect(await inMemory(names)).toBe(true);   // the match may still be read
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await read('next');
    expect(await inMemory(names)).toBe(false);
    spies.forEach((spy) => spy.mockRestore());
  });
});
