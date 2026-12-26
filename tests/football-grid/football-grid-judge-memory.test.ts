import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Invented footballers only: this repository is public.
const id = (n: number) => `${(n % 256).toString(16).padStart(2, '0')}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PLAYERS = 40;
/** Versions whose names are all different from every other's: nothing to share. */
const apart = new Set<string>();
const world = {
  aliases: (versionId: string) => Array.from({ length: PLAYERS }, (_, n) => {
    const name = apart.has(versionId) ? `velmor${versionId}${n}` : `velmor${n}`;
    return { id: `${versionId}:${n}`, playerId: id(n), alias: name, normalizedAlias: name, locale: 'en' as const, acceptancePolicy: 'exact' as const };
  }),
};
const within = (part: { from: string; to: string }) => (row: { playerId: string }) => row.playerId >= part.from && row.playerId <= part.to;
const readAliases = async (versionId: string, part: { from: string; to: string }) => world.aliases(versionId).filter(within(part));

vi.mock('../../src/modules/football-grid/football-grid-eligibility.repo.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  footballGridEligibilityRepo: {
    getVersionStatus: vi.fn(async () => 'ready'),
    getAliasesPart: vi.fn(),
    getNamesakesPart: vi.fn(),
    getPlayerIdentities: vi.fn(async () => new Map()),
    getRenown: vi.fn(async () => new Map()),
    isBoardCertified: vi.fn(async () => true),
    getBoardBindings: vi.fn(async () => ({ rows: ['r0', 'r1', 'r2'], columns: ['c0', 'c1', 'c2'] })),
    getBoardCells: vi.fn(async () => [{ cellIndex: 0, playerId: id(1), nameEn: 'Velmor 1', nameKa: null, nameRu: null, nameEl: null, nameAr: null, imageUrl: null }]),
  },
}));

const { footballGridJudge } = await import('../../src/modules/football-grid/football-grid-judge.service.js');
const { footballGridEligibilityRepo, FOOTBALL_GRID_LIST_PARTS } = await import('../../src/modules/football-grid/football-grid-eligibility.repo.js');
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
const loadsOf = (versionId: string) => vi.mocked(footballGridEligibilityRepo.getAliasesPart).mock.calls
  .filter(([version, part]) => version === versionId && part === FOOTBALL_GRID_LIST_PARTS[0]).length;
const names = (count: number, prefix = 'v') => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

beforeEach(() => {
  apart.clear();
  vi.mocked(footballGridEligibilityRepo.getAliasesPart).mockImplementation(readAliases);
  vi.mocked(footballGridEligibilityRepo.getNamesakesPart).mockImplementation(async (versionId, part) =>
    world.aliases(versionId).map(({ playerId, normalizedAlias }) => ({ playerId, normalized: normalizedAlias })).filter(within(part)));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); footballGridJudge.resetCaches(); vi.clearAllMocks(); });

describe('answer lists in memory', () => {
  it('share the footballers whose spellings are the same', async () => {
    await playOn('a');
    await playOn('b');
    const [a, b] = [await footballGridJudge.versionNames('a'), await footballGridJudge.versionNames('b')];
    expect(b.shared).toBe(a.shared);
    expect(a.aliasesByPlayer.size).toBe(PLAYERS);
    for (const [playerId, spellings] of a.aliasesByPlayer) expect(b.aliasesByPlayer.get(playerId)).toBe(spellings);
  });

  it('many older lists played in turn, matches included, are read once each', async () => {
    const versions = names(10);
    for (const version of versions) await playOn(version);
    for (let i = 0; i < 4; i += 1) for (const version of versions) await footballGridJudge.getJudgedBoard('board-1', version);
    expect(versions.map(loadsOf)).toEqual(versions.map(() => 1));
  });

  it('keep twelve lists: the one unused for longest leaves memory, not one still played', async () => {
    const versions = names(12);
    const refs = [];
    for (const version of versions) refs.push(await playOn(version));
    await footballGridJudge.getJudgedBoard('board-1', 'v0');
    await playOn('v12');
    expect(await inMemory(refs[0])).toBe(true);
    expect(await inMemory(refs[1])).toBe(false);
    expect(loadsOf('v0')).toBe(1);
  });

  it('of lists with nothing in common only three stay, however many are activated', async () => {
    const versions = names(5);
    for (const version of versions) apart.add(version);
    const refs = [];
    for (const version of versions) refs.push(await playOn(version));
    const held = [];
    for (const ref of refs) held.push(await inMemory(ref));
    expect(held).toEqual([false, false, true, true, true]);
  });

  it('older lists like each other but not like the new one are read once each after a restart', async () => {
    // One word more for everybody in the active list, which a new server reads first.
    apart.add('active');
    await playOn('active');
    const versions = names(6);
    for (let i = 0; i < 4; i += 1) for (const version of versions) await footballGridJudge.getJudgedBoard('board-1', version);
    expect(versions.map(loadsOf)).toEqual(versions.map(() => 1));
    expect(new Set((await Promise.all(versions.map((version) => footballGridJudge.versionNames(version)))).map((data) => data.shared)).size).toBe(1);
  });

  it('a list is not dropped where that would free nothing', async () => {
    for (const version of ['x', 'y', 'z']) apart.add(version);
    const versions = names(5);
    await footballGridJudge.warmVersion('v0');
    for (const version of versions) await footballGridJudge.getJudgedBoard('board-1', version);
    for (const version of ['x', 'y', 'z']) await footballGridJudge.getJudgedBoard('board-1', version);
    for (const version of versions) await footballGridJudge.getJudgedBoard('board-1', version);
    expect(versions.map(loadsOf)).toEqual(versions.map(() => 1));
    // Three whole ones: theirs and the two played last.
    await footballGridJudge.getJudgedBoard('board-1', 'z');
    await footballGridJudge.getJudgedBoard('board-1', 'x');
    expect([loadsOf('z'), loadsOf('x')]).toEqual([1, 2]);
  });

  it('still judge a game of a list that was let go: loaded once more, for all its boards', async () => {
    const versions = names(4);
    for (const version of versions) apart.add(version);
    for (const version of versions) await playOn(version);
    const boards = await Promise.all(['board-1', 'board-2'].map((board) => footballGridJudge.getJudgedBoard(board, 'v0')));
    expect(footballGridJudge.resolveTyped(boards[0], 0, 'Velmorv01', []).outcome).toBe('correct');
    expect(footballGridJudge.resolveTyped(boards[0], 0, 'Somebody Else', []).outcome).toBe('wrong');
    expect(loadsOf('v0')).toBe(2);
    expect(footballGridJudge.isVersionLoaded('v3')).toBe(true);
  });

  it('a new server asked for many lists at once reads the first alone, then two at a time', async () => {
    const reading = new Set<string>();
    let first = 0;
    let most = 0;
    let done = 0;
    vi.mocked(footballGridEligibilityRepo.getAliasesPart).mockImplementation(async (versionId, part) => {
      reading.add(versionId);
      if (done === 0) first = Math.max(first, reading.size);
      most = Math.max(most, reading.size);
      await new Promise((resolve) => setImmediate(resolve));
      return readAliases(versionId, part);
    });
    vi.mocked(footballGridEligibilityRepo.getRenown).mockImplementation(async (versionId) => { reading.delete(versionId); done += 1; return new Map(); });
    const versions = names(8);
    const all = await Promise.all([...versions, ...versions].map((version) => footballGridJudge.versionNames(version)));
    expect({ first, most }).toEqual({ first: 1, most: 2 });
    expect(versions.map(loadsOf)).toEqual(versions.map(() => 1));
    expect(new Set(all.map((data) => data.shared)).size).toBe(1);
  });

  it('fourteen asked for at once: the twelve read last stay', async () => {
    const versions = names(14);
    await Promise.all(versions.map((version) => footballGridJudge.versionNames(version)));
    for (const version of versions.slice(2)) await footballGridJudge.versionNames(version);
    expect(versions.map(loadsOf)).toEqual(versions.map(() => 1));
    await footballGridJudge.versionNames('v0');
    expect(loadsOf('v0')).toBe(2);
  });

  it('the active list does not wait behind the older ones', async () => {
    await footballGridJudge.versionNames('first');
    const order: string[] = [];
    vi.mocked(footballGridEligibilityRepo.getRenown).mockImplementation(async (versionId) => { order.push(versionId); return new Map(); });
    const older = names(8).map((version) => footballGridJudge.versionNames(version));
    await footballGridJudge.warmVersion('active');
    expect(order.indexOf('active')).toBeLessThan(3);
    await Promise.all(older);
  });

  it('answers on older lists share one load each while a newer one is still loading', async () => {
    const versions = names(5);
    for (const version of [...versions, 'new']) apart.add(version);
    for (const version of versions) await playOn(version);
    vi.mocked(footballGridEligibilityRepo.getAliasesPart).mockClear();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    vi.mocked(footballGridEligibilityRepo.getRenown).mockImplementation(async () => { await gate; return new Map(); });
    const warming = footballGridJudge.warmVersion('new');
    const answers = [];
    for (let i = 0; i < 20; i += 1) {
      for (const version of ['v0', 'v1']) answers.push(footballGridJudge.getJudgedBoard(`board-${1 + (i % 2)}`, version));
      await new Promise((resolve) => setImmediate(resolve));
    }
    open();
    await Promise.all([warming, ...answers]);
    vi.mocked(footballGridEligibilityRepo.getRenown).mockImplementation(async () => new Map());
    expect(['v0', 'v1', 'new'].map(loadsOf)).toEqual([1, 1, 1]);
    expect(footballGridJudge.isVersionLoaded('new')).toBe(true);
  });

  it('a load that failed gives way to the next one, and is not remembered as loading', async () => {
    for (const version of names(5)) apart.add(version);
    vi.mocked(footballGridEligibilityRepo.getAliasesPart).mockRejectedValueOnce(new Error('pooler busy'));
    const failed = await Promise.allSettled([footballGridJudge.getJudgedBoard('board-1', 'v0'), footballGridJudge.getJudgedBoard('board-2', 'v0')]);
    expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    const first = await playOn('v0');
    for (const version of ['v1', 'v2', 'v3']) await playOn(version);
    expect(await inMemory(first)).toBe(false);
  });
});

describe('what matches keep', () => {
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

  it('a match being played does not keep a list in memory, and is still judged by it', async () => {
    for (const version of ['v0', 'v1', 'v2', 'v3']) apart.add(version);
    const state = { phase: 'turn', currentPlayerUserId: 'u', turnNumber: 1, stateVersion: 1, players: [{ userId: 'u' }], claims: [], settings: { answerMode: 'choice' }, board: { boardId: 'board-1' } };
    vi.spyOn(footballGridRepo, 'loadState').mockResolvedValue(state as never);
    vi.spyOn(footballGridRepo, 'getClaimedPlayerIds').mockResolvedValue([]);
    vi.spyOn(footballGridRepo, 'getMatchPhase').mockResolvedValue('turn' as never);
    const pinned = vi.spyOn(footballGridRepo, 'getMatchJudgePin').mockResolvedValue({ boardId: 'board-1', judgeVersionId: 'v0', settings: state.settings } as never);
    const play = () => footballGridService.getOptions({ matchId: 'm', userId: 'u', cellIndex: 0 });
    await play();
    await play();
    expect(pinned).toHaveBeenCalledTimes(1);   // the match is remembered
    const names = new WeakRef((await footballGridJudge.getJudgedBoard('board-1', 'v0')).universe);
    for (const version of ['v1', 'v2', 'v3']) await playOn(version);
    expect(await inMemory(names)).toBe(false);
    await play();
    expect(pinned).toHaveBeenCalledTimes(1);
    expect(loadsOf('v0')).toBe(2);
    vi.mocked(footballGridEligibilityRepo.getVersionStatus).mockResolvedValueOnce('revoked' as never);
    await expect(play()).rejects.toThrow('temporarily unavailable');
  });

  it('a finished game shows its answers without loading its list again', async () => {
    vi.spyOn(footballGridService, 'getState').mockResolvedValue({ phase: 'terminal', board: { boardId: 'board-1' } } as never);
    vi.spyOn(footballGridRepo, 'getMatchJudgePin').mockResolvedValue({ boardId: 'board-1', judgeVersionId: 'v0', settings: {} } as never);
    const read = () => footballGridService.getFinishedCellAnswers({ matchId: 'left', userId: 'u', cellIndex: 0 });
    expect((await read()).players.map((player) => player.playerId)).toEqual([id(1)]);
    expect(loadsOf('v0')).toBe(0);
    // While its board is still judged here, not even the squares are read again.
    await playOn('v0');
    vi.mocked(footballGridEligibilityRepo.getBoardCells).mockClear();
    expect((await read()).total).toBe(1);
    expect(footballGridEligibilityRepo.getBoardCells).not.toHaveBeenCalled();
  });
});
