import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => []) }));

import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { createNameChainDailyService } from '../../src/modules/name-chain-daily/name-chain-daily.service.js';
import { createSharedPlayerDailyService } from '../../src/modules/shared-player-daily/shared-player-daily.service.js';
import { createTenableDailyService } from '../../src/modules/tenable-daily/tenable-daily.service.js';
import { buildDirectory } from '../../src/modules/tenable/tenable.identify.js';

// Invented footballers and clubs only: the repository is public.
const NOW = new Date('2026-12-26T15:00:00Z');
const [TODAY, BEFORE] = ['2026-12-26', '2026-12-20'];
const P = (pid: string, name: string): UniversePlayer => ({ pid, name, game: name.split(' ')[1]!, fame: 50, aliases: [] });
const universe = buildUniverse('rel-1', [P('p-orlen', 'Tarin Orlen'), P('p-nesto', 'Nesto Valdi')]);
const me = { kind: 'member', userId: 'u-1' } as const;

/** A service whose player has one run, on content version 1. */
const withRun = (create: (deps: never) => unknown, day: string, served: object, state: object, version = 1) => {
  const file = vi.fn(async () => undefined);
  const service = create({
    repo: { getRun: async () => ({ id: 'run-1', day, content_version: version, state }), isClosed: async () => true, clock: async () => NOW.getTime() },
    content: async () => new Map([[day, { day, number: 1, contentVersion: 1, ...served }]]), contentStale: () => undefined, now: () => NOW, reports: { file }, random: () => 0,
  } as never);
  return { service: service as never, file };
};

describe('what an "I was right" is checked for, by the old button and by the flag alike', () => {
  const pair = { a: { key: 'club-a' }, b: { key: 'club-b' }, accepted: ['p-orlen'] };
  const pairs = (state: object, version?: number) => withRun(createSharedPlayerDailyService as never, TODAY, { pairs: [pair, pair], universe }, { v: 1, r: 0, open: false, dl: null, lock: 0, att: 0, last: null, end: null, res: [], done: false, ...state }, version) as unknown as { service: ReturnType<typeof createSharedPlayerDailyService>; file: ReturnType<typeof vi.fn> };

  it('Played for Both: a finished pair of the same content, and a name it does not take', async () => {
    const { service, file } = pairs({ res: [{}] });
    expect(await service.refused(me, TODAY, 0, 'Nesto Valdi')).toEqual({ runId: 'run-1', refusal: { release: 'rel-1', subject: 'club-a|club-b', resolvedPid: 'p-nesto' } });
    expect(await service.refused(me, TODAY, 0, 'Tarin Orlen')).toBeNull();
    expect(await service.refused(me, TODAY, 1, 'Nesto Valdi')).toBeNull();
    expect(await pairs({ res: [{}] }, 2).service.refused(me, TODAY, 0, 'Nesto Valdi')).toBeNull();
    await service.report(me, TODAY, 0, 'Nesto Valdi');
    await service.report(me, TODAY, 0, 'Tarin Orlen');
    expect(file).toHaveBeenCalledTimes(1);
  });

  it('Played for Both: a last pair whose time ran out counts as finished, though nothing stored it yet', async () => {
    const open = (dl: number) => pairs({ r: 1, open: true, dl, res: [{}] }).service.refused(me, TODAY, 1, 'Nesto Valdi');
    expect(await open(NOW.getTime() + 5_000)).toBeNull();
    expect(await open(NOW.getTime() - 60_000)).toMatchObject({ runId: 'run-1' });
  });

  it('Last Letter: a name the game does not know, once a chain was begun', async () => {
    const chain = (state: object) => (withRun(createNameChainDailyService as never, TODAY, { release: 'rel-1', seed: 1, universe }, { ch: [], n: [], ...state }).service as ReturnType<typeof createNameChainDailyService>);
    expect(await chain({ ch: [{ p: 'p-orlen' }] }).refused(me, TODAY, 'Milo Vantar')).toMatchObject({ refusal: { release: 'rel-1' } });
    expect(await chain({ ch: [{ p: 'p-orlen' }] }).refused(me, TODAY, 'Nesto Valdi')).toBeNull();
    expect(await chain({}).refused(me, TODAY, 'Milo Vantar')).toBeNull();
  });

  it('Football Tower: the old button for a closed day only; the flag also on a day still open, once the run is over', async () => {
    const clubs = Array.from({ length: 11 }, (_, i) => ({ eid: `c${i}`, name: `Mossford ${'abcdefghijk'[i]}dale`, known: `Mossford ${'abcdefghijk'[i]}dale`, fame: 50, aliases: [], qualifier: null }));
    const list = { id: 'list-1', kind: 'club', release: 'rel-1', slots: clubs.slice(0, 10).map((c) => ({ eid: c.eid })) };
    const tower = (day: string, state: object, version?: number) => (withRun(createTenableDailyService as never, day, { list, directory: buildDirectory('club', 'rel-1', clubs) }, { v: 1, f: [], w: [], l: 3, k: 2, done: false, ...state }, version).service as ReturnType<typeof createTenableDailyService>);
    const [on, off] = [clubs[0]!.name, clubs[10]!.name];
    expect(await tower(BEFORE, {}).refused(me, BEFORE, off)).toMatchObject({ refusal: { subject: 'list-1', resolvedPid: 'c10' } });
    expect(await tower(BEFORE, {}).refused(me, BEFORE, on)).toBeNull();
    expect(await tower(BEFORE, { k: 0 }).refused(me, BEFORE, off)).toBeNull();
    expect(await tower(BEFORE, {}, 2).refused(me, BEFORE, off)).toBeNull();
    expect(await tower(TODAY, { done: true }).refused(me, TODAY, off)).toBeNull();
    expect(await tower(TODAY, {}).refused(me, TODAY, off, true)).toBeNull();
    expect(await tower(TODAY, { done: true }).refused(me, TODAY, off, true)).toMatchObject({ runId: 'run-1' });
  });
});
