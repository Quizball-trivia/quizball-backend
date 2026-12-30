import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Invented footballers. The list of double records is read with a statement of its own; everything else answers.
const db = vi.hoisted(() => ({ list: 'ok' as 'ok' | 'hangs' | 'fails' | 'missing', asked: 0, reads: 0, hanging: null as null | ((error: Error) => void), gate: null as Promise<void> | null }));
vi.mock('../../src/db/index.js', () => {
  const sql = async (strings: TemplateStringsArray): Promise<unknown[]> => {
    const text = strings.join('?');
    if (text.includes('FROM footballer_same_man_maps')) {
      db.asked += 1;
      if (db.list === 'hangs') return new Promise((_resolve, reject) => { db.hanging = reject; });
      if (db.list === 'fails') throw new Error('CONNECTION_CLOSED');
      return db.list === 'missing' ? [] : [{ pid: 'voro', same_as: 'twin' }];
    }
    if (text.includes('FROM darts501_coverage')) return ['voro', 'twin', 'other'].map((pid) => ({ pid }));
    db.reads += 1;
    return [
      { eid: 'other', name: 'Ilo Marn', known: 'Marn', fame: 30, aliases: [], qualifier: null },
      { eid: 'twin', name: 'Tamsel Voro', known: 'Tamsel', fame: 5, aliases: [], qualifier: null },
      { eid: 'voro', name: 'Voro Tamsel', known: 'Tamsel', fame: 60, aliases: [], qualifier: null },
    ];
  };
  return { sql, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(sql) };
});
vi.mock('../../src/modules/footballers/footballers.repo.js', async () => {
  const { MATCHER_VERSION } = await import('../../src/modules/footballers/footballers.universe.js');
  return { footballersRepo: {
    release: async () => ({ matcher_version: MATCHER_VERSION, players: 2 }),
    players: async () => [{ pid: 'voro', name: 'Voro Tamsel', game: 'Tamsel', fame: 60, aliases: [] }, { pid: 'twin', name: 'Tamsel Voro', game: 'Tamsel', fame: 5, aliases: [] }],
  } };
});
vi.mock('../../src/modules/tenable/tenable.russian.js', () => ({ russianPinOf: async () => null, russianRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.greek.js', () => ({ greekPinOf: async () => null, greekRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.arabic.js', () => ({ arabicPinOf: async () => null, arabicRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.aliases.js', () => ({ ALIAS_KINDS: new Set(), aliasPinsOf: async () => [], withAliases: async (_db: unknown, _kind: unknown, entities: unknown[]) => { await db.gate; return [...entities]; } }));

const { forgetSameMan, LOAD_AGAIN_REST_MS, needRecordsOfOneMan, recordsOfOneMan, SAME_MAN_AGAIN_MS, SAME_MAN_GIVE_UP_MS, SAME_MAN_WAIT_MS, timesLoadedAgain } = await import('../../src/modules/footballers/footballers.same-man.js');
const { logger } = await import('../../src/core/logger.js');
const { LOAD_DEADLINE_MS, MAX_EXTRA, tenableDirectories } = await import('../../src/modules/tenable/tenable.directories.js');
const { withBoards } = await import('../../src/modules/darts501-daily/darts501-daily.service.js');
const { frozenUniverse } = await import('../../src/modules/wordgame-daily/wordgame-daily.shared.js');
const { entriesOf, readDart } = await import('../../src/modules/darts501/darts501.rules.js');

beforeEach(() => { vi.useFakeTimers(); forgetSameMan(); tenableDirectories.clear(); db.list = 'ok'; db.asked = 0; db.reads = 0; db.gate = null; });
afterEach(() => { vi.useRealTimers(); });

const known = () => needRecordsOfOneMan().then(() => true, () => false);

/** What a promise gives within `ms`, or 'waits'. */
const within = async <T>(work: Promise<T>, ms: number): Promise<T | 'waits'> => {
  let out: T | 'waits' = 'waits';
  void work.then((value) => { out = value; });
  await vi.advanceTimersByTimeAsync(ms);
  return out;
};

describe('the list of footballers with two records', () => {
  it('is read once and kept', async () => {
    expect(await recordsOfOneMan('a', async () => undefined)).toEqual([['voro', 'twin']]);
    expect(await recordsOfOneMan('b', async () => undefined)).toEqual([['voro', 'twin']]);
    expect([await known(), db.asked]).toEqual([true, 1]);
  });

  it.each(['fails', 'missing'] as const)('%s: the caller goes on without it at once, nobody asks before the pause is over, and then what was loaded is loaded again', async (how) => {
    db.list = how;
    const again = vi.fn(async () => undefined);
    expect(await within(recordsOfOneMan('a', again), 0)).toEqual([]);
    expect(await within(recordsOfOneMan('a', again), 0)).toEqual([]);
    expect([await known(), db.asked]).toEqual([false, 1]);
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([db.asked, again.mock.calls.length]).toEqual([2, 0]);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([db.asked, again.mock.calls.length, await known()]).toEqual([3, 1, true]);
  });

  it('a read that hangs costs the first callers two seconds together and later ones nothing; no second one is sent beside it', async () => {
    db.list = 'hangs';
    const first = recordsOfOneMan('a', async () => undefined);
    await vi.advanceTimersByTimeAsync(SAME_MAN_WAIT_MS - 100);
    const second = recordsOfOneMan('b', async () => undefined);
    expect(await within(Promise.all([first, second]), 100)).toEqual([[], []]);
    expect(await within(recordsOfOneMan('c', async () => undefined), 0)).toEqual([]);
    expect(db.asked).toBe(1);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(10 * SAME_MAN_AGAIN_MS);
    expect(db.asked).toBe(1);
    db.hanging!(new Error('statement timeout'));
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS - 1);
    expect(db.asked).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect([db.asked, await known()]).toEqual([2, true]);
  });

  it('a read that never answers is said once, given up after ten minutes, and asked anew', async () => {
    const said = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    db.list = 'hangs';
    const again = vi.fn(async () => undefined);
    await within(recordsOfOneMan('a', again), SAME_MAN_WAIT_MS);
    await within(recordsOfOneMan('a', again), SAME_MAN_WAIT_MS);
    expect(said.mock.calls.map(([, text]) => text)).toEqual(['Footballers with two records do not answer: the games go on without them']);
    said.mockRestore();
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_GIVE_UP_MS - 2 * SAME_MAN_WAIT_MS - 1);
    expect(db.asked).toBe(1);
    await vi.advanceTimersByTimeAsync(1 + SAME_MAN_AGAIN_MS);
    expect([db.asked, again.mock.calls.length]).toEqual([2, 1]);
  });

  it('never has more than three reads without an answer', async () => {
    db.list = 'hangs';
    await within(recordsOfOneMan('a', async () => undefined), SAME_MAN_WAIT_MS);
    await vi.advanceTimersByTimeAsync(12 * SAME_MAN_GIVE_UP_MS);
    expect(db.asked).toBe(3);
    db.list = 'ok';
    db.hanging!(new Error('CONNECTION_CLOSED'));
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([db.asked, await known()]).toEqual([4, true]);
  });

  it('a load that ends well long after its deadline counts then, and nothing is started beside it', async () => {
    db.list = 'fails';
    let end!: () => void;
    const slow = vi.fn(() => new Promise<void>((resolve) => { end = resolve; }));
    await recordsOfOneMan('slow', slow);
    const before = timesLoadedAgain();
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS + 180_000 + 20 * SAME_MAN_AGAIN_MS);
    expect([slow.mock.calls.length, timesLoadedAgain() - before]).toEqual([1, 0]);
    end();
    await vi.advanceTimersByTimeAsync(5 * SAME_MAN_AGAIN_MS);
    expect([slow.mock.calls.length, timesLoadedAgain() - before]).toEqual([1, 1]);
  });

  it('one load that fails does not keep the others from being loaded again, and is tried again itself', async () => {
    db.list = 'fails';
    const [good, once, never] = [vi.fn(async () => undefined), vi.fn(async () => undefined).mockRejectedValueOnce(new Error('no')), vi.fn(async () => { throw new Error('no'); })];
    await recordsOfOneMan('once', once);
    await recordsOfOneMan('never', never);
    await recordsOfOneMan('good', good);
    db.list = 'ok';
    const calls = () => [good, once, never].map((load) => load.mock.calls.length);
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect(calls()).toEqual([1, 1, 1]);
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect(calls()).toEqual([1, 2, 2]);
    // One that fails five times rests, and is never given up: the database comes back.
    await vi.advanceTimersByTimeAsync(20 * SAME_MAN_AGAIN_MS);
    expect(calls()).toEqual([1, 2, 5]);
    never.mockResolvedValue(undefined as never);
    await vi.advanceTimersByTimeAsync(LOAD_AGAIN_REST_MS);
    expect(calls()).toEqual([1, 2, 6]);
    await vi.advanceTimersByTimeAsync(2 * LOAD_AGAIN_REST_MS);
    expect(calls()).toEqual([1, 2, 6]);
  });
});

describe('a list that comes while a release still loads', () => {
  it('waits for that load before the release is read a second time', async () => {
    db.list = 'fails';
    let open!: () => void;
    db.gate = new Promise<void>((resolve) => { open = resolve; });
    const slow = tenableDirectories.get('player', 'slow');
    await vi.advanceTimersByTimeAsync(0);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([await known(), db.reads]).toEqual([true, 1]);
    open();
    expect((await slow).entity('voro')?.records).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(db.reads).toBe(2);
    expect((await tenableDirectories.get('player', 'slow')).entity('voro')?.records).toEqual(['voro', 'twin']);
  });

  it('a first load that was given up and ends hours later has the names too in the end', async () => {
    db.list = 'fails';
    let open!: () => void;
    db.gate = new Promise<void>((resolve) => { open = resolve; });
    const refused = expect(tenableDirectories.get('player', 'stuck')).rejects.toThrow('tenable_directory_load_timeout');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
    await refused;
    const other = vi.fn(async () => undefined);
    // It holds nobody else up.
    await recordsOfOneMan('other', other);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect(other).toHaveBeenCalledTimes(1);
    // Longer than five tries take.
    await vi.advanceTimersByTimeAsync(40 * SAME_MAN_AGAIN_MS);
    expect(db.reads).toBe(1);
    open();
    await vi.advanceTimersByTimeAsync(2 * SAME_MAN_AGAIN_MS);
    expect(db.reads).toBe(2);
    expect((await tenableDirectories.get('player', 'stuck')).entity('voro')?.records).toEqual(['voro', 'twin']);
  });

  it('a second load leaves alone what was dropped and asked for anew meanwhile', async () => {
    db.list = 'fails';
    await within(tenableDirectories.get('player', 'dropped'), 1_000);
    let open!: () => void;
    db.gate = new Promise<void>((resolve) => { open = resolve; });
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    db.gate = null;
    for (let i = 0; i <= MAX_EXTRA; i += 1) await tenableDirectories.get('player', `other-${i}`);
    expect(tenableDirectories.loaded('player', 'dropped')).toBe(false);
    const newer = await tenableDirectories.get('player', 'dropped');
    open();
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect(newer.entity('voro')?.records).toEqual(['voro', 'twin']);
    expect(await tenableDirectories.get('player', 'dropped')).toBe(newer);
  });

  it('a second load that ends long after every deadline is still put in, and whoever keeps the release is told', async () => {
    db.list = 'fails';
    await within(tenableDirectories.get('player', 'late'), 1_000);
    let open!: () => void;
    db.gate = new Promise<void>((resolve) => { open = resolve; });
    const before = timesLoadedAgain();
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(40 * SAME_MAN_AGAIN_MS);
    expect([db.reads, timesLoadedAgain() - before]).toEqual([2, 0]);
    expect((await tenableDirectories.get('player', 'late')).entity('voro')?.records).toBeUndefined();
    open();
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([db.reads, timesLoadedAgain() - before]).toEqual([2, 1]);
    expect((await tenableDirectories.get('player', 'late')).entity('voro')?.records).toEqual(['voro', 'twin']);
  });
});

describe('today’s Darts board while that list does not answer', () => {
  const entries = [{ eid: 'voro', value: 40 }, { eid: 'twin', value: 40 }, { eid: 'other', value: 20 }];
  const day = { day: '2026-12-27', number: 1, contentVersion: '1', category: { release: 'rel', coverage: 'cov', entries } };
  const days = new Map([['2026-12-27', day]]) as never;

  it.each(['hangs', 'fails', 'missing'] as const)('%s: is served, and knows him by both records as soon as the list is there; what was thrown before stays thrown', async (how) => {
    db.list = how;
    const boards = withBoards(async () => days, undefined, undefined, undefined, () => '2026-12-27');
    const served = await within(boards(), 4_000);
    if (served === 'waits') throw new Error('today is not served');
    const board = (from: typeof served) => { const today = from.get('2026-12-27')!; return { directory: today.directory, coverage: today.coverage, entries: entriesOf({ entries }) }; };
    expect(board(served).directory.entity('voro')?.records).toBeUndefined();
    // As before the list: his two records are two footballers.
    expect(readDart(board(served), new Set(['voro']), 501, 'Tamsel Voro', null)).toMatchObject({ verdict: 'score', eid: 'twin' });

    db.list = 'ok';
    if (how === 'hangs') db.hanging!(new Error('statement timeout'));
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS + 1_000);
    const later = await within(boards(), 1_000);
    if (later === 'waits') throw new Error('today is not served');
    expect(board(later).directory.entity('voro')?.records).toEqual(['voro', 'twin']);
    // A run in which both were thrown reads on, and he is not scored a third time.
    for (const name of ['Voro Tamsel', 'Tamsel Voro']) expect(readDart(board(later), new Set(['voro', 'twin']), 421, name, null)).toMatchObject({ free: true, verdict: 'repeat' });
    expect(readDart(board(later), new Set(['voro', 'twin']), 421, 'Ilo Marn', null)).toMatchObject({ verdict: 'score', after: 401 });
  });
});

describe('the daily word games', () => {
  it('take the release that was loaded again, though their days have not changed', async () => {
    db.list = 'fails';
    const read = () => frozenUniverse('words', {}, 'latin', true);
    const before = await read();
    expect(before.player('voro')?.records).toBeUndefined();
    expect(await read()).toBe(before);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS + 1_000);
    expect((await read()).player('voro')?.records).toEqual(['voro', 'twin']);
    expect((await frozenUniverse('words', {}, 'latin', false)).player('voro')?.records).toEqual(['voro', 'twin']);
  });

  it('a release let go meanwhile comes back with the records too', async () => {
    db.list = 'fails';
    const read = (release: string) => frozenUniverse(release, {}, 'latin', true);
    const kept = await read('words-a');
    for (const release of ['words-b', 'words-c']) await read(release);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS + 1_000);
    expect(kept.player('voro')?.records).toBeUndefined();
    expect((await read('words-a')).player('voro')?.records).toEqual(['voro', 'twin']);
  });
});
