import { afterEach, describe, expect, it, vi } from 'vitest';

// The first read never answers (a connection that stopped responding); later reads work.
const db = vi.hoisted(() => ({ calls: 0, hang: true, settle: null as null | ((rows: unknown[]) => void) }));
vi.mock('../../src/db/index.js', () => {
  const mocked = {
  sql: () => {
    db.calls += 1;
    if (db.hang) return new Promise((resolve) => { db.settle = resolve; });
    return Promise.resolve([{ eid: 'n1', name: 'Northgate', known: 'Northgate', fame: 50, aliases: [], qualifier: null }]);
  },
  };
  return { ...mocked, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(mocked.sql) };
});
vi.mock('../../src/modules/tenable/tenable.russian.js', () => ({ russianPinOf: async () => null, russianRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.greek.js', () => ({ greekPinOf: async () => null, greekRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.arabic.js', () => ({ arabicPinOf: async () => null, arabicRows: async () => null }));
vi.mock('../../src/modules/tenable/tenable.aliases.js', () => ({ ALIAS_KINDS: new Set(), aliasPinsOf: async () => [], withAliases: async (_db: unknown, _kind: unknown, entities: unknown[]) => [...entities] }));

// How long building an index takes on this machine.
const machine = vi.hoisted(() => ({ buildMs: 0 }));
vi.mock('../../src/modules/tenable/tenable.identify.js', async (original) => {
  const real = await original<typeof import('../../src/modules/tenable/tenable.identify.js')>();
  return {
    ...real,
    loadDirectoryIndex: async (...args: Parameters<typeof real.loadDirectoryIndex>) => {
      if (machine.buildMs > 0) await new Promise((resolve) => { setTimeout(resolve, machine.buildMs); });
      return real.loadDirectoryIndex(...args);
    },
  };
});

const { tenableDirectories, FAILED_RETRY_MS, LOAD_DEADLINE_MS, MAX_EXTRA } = await import('../../src/modules/tenable/tenable.directories.js');

afterEach(() => { vi.useRealTimers(); });

describe('a directory load that never settles', () => {
  it('fails at the deadline, starts no second load while it still runs, and loads again once it has settled', async () => {
    vi.useFakeTimers();
    tenableDirectories.clear();
    const first = tenableDirectories.get('club', 'pinned');
    const failed = expect(first).rejects.toThrow('tenable_directory_load_timeout:club:pinned');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
    await failed;
    // The cached promise is gone (a later call is not stuck behind it) ...
    expect(tenableDirectories.loaded('club', 'pinned')).toBe(false);
    // ... but while the abandoned read still holds its connection, no second read is started.
    db.hang = false;
    await vi.advanceTimersByTimeAsync(FAILED_RETRY_MS + 1);
    await expect(tenableDirectories.get('club', 'pinned')).rejects.toThrow('tenable_directory_load_timeout');
    expect(db.calls).toBe(1);
    // The abandoned read finally answers: the release loads on the next try.
    db.settle?.([]);
    await vi.advanceTimersByTimeAsync(FAILED_RETRY_MS + 1);
    expect((await tenableDirectories.get('club', 'pinned')).size).toBe(1);
    expect(db.calls).toBe(2);
  });

  it('a read that answers after all is used, not read again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    tenableDirectories.clear();
    db.calls = 0;
    db.hang = true;
    const failed = expect(tenableDirectories.get('club', 'late')).rejects.toThrow('tenable_directory_load_timeout:club:late');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
    await failed;
    db.settle?.([{ eid: 'n1', name: 'Northgate', known: 'Northgate', fame: 50, aliases: [], qualifier: null }]);
    await vi.waitFor(() => expect(tenableDirectories.ready('club', 'late')?.size).toBe(1));
    expect((await tenableDirectories.get('club', 'late')).size).toBe(1);
    expect(db.calls).toBe(1);
  });

  it('a load that ends after a newer one was asked for leaves the newer one alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    tenableDirectories.clear();
    db.hang = true;
    const failed = expect(tenableDirectories.get('club', 'twice')).rejects.toThrow('tenable_directory_load_timeout:club:twice');
    await vi.advanceTimersByTimeAsync(1_000);
    const settleFirst = db.settle!;
    // Other releases push it out of memory while it still loads; then it is asked for again.
    db.hang = false;
    for (let i = 0; i <= MAX_EXTRA; i += 1) await tenableDirectories.get('club', `other-${i}`);
    expect(tenableDirectories.loaded('club', 'twice')).toBe(false);
    const newer = await tenableDirectories.get('club', 'twice');
    await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
    await failed;
    settleFirst([{ eid: 'old', name: 'Oldgate', known: 'Oldgate', fame: 50, aliases: [], qualifier: null }]);
    await new Promise((resolve) => { setImmediate(resolve); });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(await tenableDirectories.get('club', 'twice')).toBe(newer);
    expect(tenableDirectories.ready('club', 'twice')).toBe(newer);
  });

  it('an overloaded machine that builds the index for longer than the deadline still gets its list, loaded once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    tenableDirectories.clear();
    db.calls = 0;
    db.hang = false;
    machine.buildMs = LOAD_DEADLINE_MS + 45_000;
    const warmed = tenableDirectories.warm([{ kind: 'club', release: 'slow' }]);
    await vi.advanceTimersByTimeAsync(machine.buildMs);
    expect(await warmed).toBe(true);
    expect(tenableDirectories.ready('club', 'slow')?.size).toBe(1);
    expect(db.calls).toBe(1);
    machine.buildMs = 0;
  });
});
