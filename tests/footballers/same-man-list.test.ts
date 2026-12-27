import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

// Invented footballers. The list of double records is read with a statement of its own; everything else answers.
const db = vi.hoisted(() => ({ list: 'ok' as 'ok' | 'hangs' | 'fails' | 'missing', asked: 0, reads: 0, gate: null as Promise<void> | null }));
vi.mock('../../src/db/index.js', () => {
  const sql = async (strings: TemplateStringsArray): Promise<unknown[]> => {
    const text = strings.join('?');
    if (text.includes('FROM footballer_same_man_maps')) {
      db.asked += 1;
      if (db.list === 'hangs') return new Promise(() => undefined);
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
vi.mock('../../src/modules/tenable/tenable.russian.js', () => ({ russianPinOf: async () => null, russianRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.greek.js', () => ({ greekPinOf: async () => null, greekRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.arabic.js', () => ({ arabicPinOf: async () => null, arabicRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.aliases.js', () => ({ ALIAS_KINDS: new Set(), aliasPinsOf: async () => [], withAliases: async (_db: unknown, _kind: unknown, entities: unknown[]) => { await db.gate; return [...entities]; } }));

const { forgetSameMan, recordsOfOneMan, sameManKnown, SAME_MAN_AGAIN_MS, SAME_MAN_WAIT_MS } = await import('../../src/modules/footballers/footballers.same-man.js');
const { tenableDirectories } = await import('../../src/modules/tenable/tenable.directories.js');
const { withBoards } = await import('../../src/modules/darts501-daily/darts501-daily.service.js');
const { entriesOf, readDart } = await import('../../src/modules/darts501/darts501.rules.js');

beforeEach(() => { vi.useFakeTimers(); forgetSameMan(); tenableDirectories.clear(); db.list = 'ok'; db.asked = 0; db.reads = 0; db.gate = null; });
afterEach(() => { vi.useRealTimers(); });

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
    expect([db.asked, sameManKnown()]).toEqual([1, true]);
  });

  it.each(['fails', 'missing'] as const)('%s: the caller goes on without it at once, nobody asks before the pause is over, and then what was loaded is loaded again', async (how) => {
    db.list = how;
    const again = vi.fn(async () => undefined);
    expect(await within(recordsOfOneMan('a', again), 0)).toEqual([]);
    expect(await within(recordsOfOneMan('a', again), 0)).toEqual([]);
    expect([db.asked, sameManKnown()]).toEqual([1, false]);
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([db.asked, again.mock.calls.length]).toEqual([2, 0]);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect([db.asked, again.mock.calls.length, sameManKnown()]).toEqual([3, 1, true]);
  });

  it('a read that never answers costs the first callers two seconds together, later ones nothing, and is asked again', async () => {
    db.list = 'hangs';
    const first = recordsOfOneMan('a', async () => undefined);
    await vi.advanceTimersByTimeAsync(SAME_MAN_WAIT_MS - 100);
    const second = recordsOfOneMan('b', async () => undefined);
    expect(await within(Promise.all([first, second]), 100)).toEqual([[], []]);
    expect(await within(recordsOfOneMan('c', async () => undefined), 0)).toEqual([]);
    expect(db.asked).toBe(1);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sameManKnown()).toBe(true);
  });

  it('one load that fails does not keep the others from being loaded again', async () => {
    db.list = 'fails';
    const good = vi.fn(async () => undefined);
    await recordsOfOneMan('bad', async () => { throw new Error('no'); });
    await recordsOfOneMan('good', good);
    db.list = 'ok';
    await vi.advanceTimersByTimeAsync(SAME_MAN_AGAIN_MS);
    expect(good).toHaveBeenCalledTimes(1);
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
    expect([sameManKnown(), db.reads]).toEqual([true, 1]);
    open();
    expect((await slow).entity('voro')?.records).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(db.reads).toBe(2);
    expect((await tenableDirectories.get('player', 'slow')).entity('voro')?.records).toEqual(['voro', 'twin']);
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
    await vi.advanceTimersByTimeAsync(60_000);
    const later = await within(boards(), 1_000);
    if (later === 'waits') throw new Error('today is not served');
    expect(board(later).directory.entity('voro')?.records).toEqual(['voro', 'twin']);
    // A run in which both were thrown reads on, and he is not scored a third time.
    for (const name of ['Voro Tamsel', 'Tamsel Voro']) expect(readDart(board(later), new Set(['voro', 'twin']), 421, name, null)).toMatchObject({ free: true, verdict: 'repeat' });
    expect(readDart(board(later), new Set(['voro', 'twin']), 421, 'Ilo Marn', null)).toMatchObject({ verdict: 'score', after: 401 });
  });
});
