import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { newestRelease, universe, activeGreekVersion, greekIndex, activeSpellings, installed, awaited, stopped } = vi.hoisted(() => ({
  activeSpellings: vi.fn<() => Promise<{ version: string } | null>>(),
  newestRelease: vi.fn<() => Promise<string | null>>(),
  universe: vi.fn<(releaseId: string) => Promise<{ named: () => string[] }>>(),
  activeGreekVersion: vi.fn<() => Promise<string | null>>(),
  greekIndex: vi.fn<(version: string) => Promise<{ named: () => string[] }>>(),
  installed: [] as Array<string | null>,
  awaited: { count: 0 },
  stopped: { count: 0 },
}));
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('../../src/modules/footballers/footballers.repo.js', () => ({ footballersRepo: { newestRelease } }));
vi.mock('../../src/modules/footballers/footballers.service.js', () => ({ footballersService: { universe } }));
vi.mock('../../src/modules/footballers/footballers.greek.js', () => ({
  activeGreekVersion, greekIndex, greekView: (_u: unknown, index: { named: () => string[] }) => index,
}));
vi.mock('../../src/modules/footballers/footballers.spellings.js', () => ({ activeSpellings, heldSpellings: () => null }));
vi.mock('../../src/modules/footballers/footballers.names.js', () => ({
  // Records "<release>" or "<release>+<greek>+<spellings>" (or "+loading"): what the matchers would read with.
  footballerNamesOf: (u: { named: () => string[] }, greek: { named: () => string[] } | 'loading' | null, { spellings }: { spellings?: { version: string } | null } = {}) => {
    return { holders: () => [[u.named()[0], greek === 'loading' ? 'loading' : greek?.named()[0], spellings?.version].filter(Boolean).join('+')] };
  },
  installFootballerNames: (names: { holders: () => string[] } | null) => { installed.push(names ? names.holders()[0] : null); },
  awaitFootballerNames: () => { awaited.count += 1; },
  stopAwaitingFootballerNames: () => { stopped.count += 1; },
}));

const loader = () => import('../../src/modules/footballers/footballers.names.loader.js');

let held: (id: string) => { named: () => string[] };
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  installed.length = 0;
  awaited.count = 0;
  stopped.count = 0;
  for (const mock of [newestRelease, universe, activeGreekVersion, greekIndex]) mock.mockReset();
  // A release is loaded once and kept, like the real ones.
  const releases = new Map<string, { named: () => string[] }>();
  held = (id) => { if (!releases.has(id)) releases.set(id, { named: () => [id] }); return releases.get(id)!; };
  universe.mockImplementation(async (id) => held(id));
  greekIndex.mockImplementation(async (version) => ({ named: () => [version] }));
  activeGreekVersion.mockResolvedValue(null);
  activeSpellings.mockReset().mockResolvedValue(null);
});
afterEach(() => { vi.useRealTimers(); });

describe('footballer names loader', () => {
  it('a stalled load does not block the next refresh, and an older load finishing late never replaces a newer release', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_REFRESH_MS } = await loader();
    let finishFirst!: () => void;
    newestRelease.mockResolvedValueOnce('r1').mockResolvedValue('r2');
    universe.mockImplementation((id) => (id === 'r1'
      ? new Promise((resolve) => { finishFirst = () => resolve({ named: () => ['r1'] }); })
      : Promise.resolve(held(id))));

    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed).toEqual(['r2']);
    finishFirst();
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed).toEqual(['r2']);
  });

  it('holds typos back from the start, and retries a failed first load within seconds, not the ten-minute interval', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_RETRY_MS } = await loader();
    newestRelease.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down')).mockResolvedValue('r1');
    startFootballerNamesLoader();
    expect(awaited.count).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toEqual([]);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_RETRY_MS[0]);
    expect(installed).toEqual([]);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_RETRY_MS[0] * 2);
    expect(installed).toEqual(['r1']);
  });

  it('reads Greek texts with the active Greek names; a Greek load that fails holds Greek typos back and is retried soon', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_RETRY_MS } = await loader();
    newestRelease.mockResolvedValue('r1');
    activeGreekVersion.mockResolvedValue('el-1');
    greekIndex.mockRejectedValueOnce(new Error('incomplete'));
    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toEqual(['r1+loading']);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_RETRY_MS[0]);
    expect(installed).toEqual(['r1+loading', 'r1+el-1']);
  });

  it('does not wait for a spelling list that is slow, and reads with it once it is there', async () => {
    const { startFootballerNamesLoader } = await loader();
    let finish!: () => void;
    newestRelease.mockResolvedValue('r1');
    activeSpellings.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ version: 's1' }); }));
    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toEqual(['r1']);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toEqual(['r1', 'r1+s1']);
  });

  it('reads with the active spelling list, takes a newer one at the next refresh, and does without one it cannot read until it can', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_REFRESH_MS, FOOTBALLER_NAMES_RETRY_MS } = await loader();
    newestRelease.mockResolvedValue('r1');
    activeSpellings.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({ version: 'sp-1' });
    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toEqual(['r1']);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_RETRY_MS[0]);
    expect(installed).toEqual(['r1', 'r1+sp-1']);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed).toHaveLength(2);
    activeSpellings.mockResolvedValue({ version: 'sp-2' });
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed).toEqual(['r1', 'r1+sp-1', 'r1+sp-2']);
    activeSpellings.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed.at(-1)).toBe('r1');
  });

  it('a load that never settles holds typos back for the gate only, then the matchers judge without the veto', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_GATE_MS } = await loader();
    newestRelease.mockResolvedValue('r1');
    universe.mockImplementation(() => new Promise(() => undefined));
    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_GATE_MS - 1);
    expect(stopped.count).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped.count).toBe(1);
    expect(installed).toEqual([]);
  });

  it('takes the same release again when it was loaded anew', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_REFRESH_MS } = await loader();
    newestRelease.mockResolvedValue('r1');
    const first = { named: () => ['r1'] };
    universe.mockResolvedValue(first);
    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed).toEqual(['r1']);
    universe.mockResolvedValue({ named: () => ['r1 anew'] });
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS);
    expect(installed).toEqual(['r1', 'r1 anew']);
  });

  it('a failed Greek refresh keeps the complete install of the same release', async () => {
    const { startFootballerNamesLoader, FOOTBALLER_NAMES_REFRESH_MS } = await loader();
    newestRelease.mockResolvedValue('r1');
    activeGreekVersion.mockResolvedValueOnce('el-1').mockRejectedValue(new Error('db blip'));
    startFootballerNamesLoader();
    await vi.advanceTimersByTimeAsync(0);
    expect(installed).toEqual(['r1+el-1']);
    await vi.advanceTimersByTimeAsync(FOOTBALLER_NAMES_REFRESH_MS * 2);
    expect(installed).toEqual(['r1+el-1']);
  });
});
