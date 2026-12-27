import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const NEVER = new Promise<never>(() => undefined);
const state = vi.hoisted(() => ({ loaded: true, directory: null as unknown, days: vi.fn(), names: vi.fn() }));
vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => []) }));
vi.mock('../../src/modules/tenable/tenable.directories.js', () => ({
  tenableDirectories: { loaded: () => state.loaded, get: async () => state.directory },
}));
vi.mock('../../src/modules/tenable/tenable.names.js', async (original) => ({
  ...await original<typeof import('../../src/modules/tenable/tenable.names.js')>(), displayNamesReady: () => state.names(),
}));
vi.mock('../../src/modules/tenable-daily/tenable-daily.service.js', () => ({ tenableDailyContent: { get: () => state.days() }, tenableRoomPairs: async () => [] }));
vi.mock('../../src/modules/darts501-daily/darts501-daily.service.js', () => ({ darts501DailyContent: { get: async () => new Map() }, darts501RoomPairs: async () => [] }));

const { suggest, SUGGEST_WAIT_MS } = await import('../../src/modules/tenable/tenable.suggest.js');

const directory = { suggest: () => [{ eid: 'n1', label: 'Northgate', qualifier: null }], entity: () => undefined };

beforeEach(() => {
  vi.useFakeTimers();
  state.loaded = true;
  state.directory = directory;
  state.days.mockReset().mockResolvedValue(new Map());
  state.names.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); });

async function refusedInTime(request: Promise<unknown>): Promise<void> {
  const refused = expect(request).rejects.toMatchObject({ statusCode: 503 });
  await vi.advanceTimersByTimeAsync(SUGGEST_WAIT_MS);
  await refused;
}

it('answers 503 before the answer box gives up, whichever part is still loading', async () => {
  expect(SUGGEST_WAIT_MS).toBeLessThan(4_000);
  state.directory = NEVER;
  await refusedInTime(suggest('player', 'loading', 'Aro'));
  state.directory = directory;
  state.names.mockReturnValue(NEVER);
  await refusedInTime(suggest('club', 'loading', 'Nor', 'es'));
});

it('slow parts share one wait: together they never take longer than one', async () => {
  const slowly = <T>(value: T) => new Promise<T>((resolve) => { setTimeout(() => resolve(value), SUGGEST_WAIT_MS - 500); });
  state.loaded = false;
  state.days.mockImplementation(() => slowly(new Map([['d', { list: { kind: 'club', release: 'slow' } }]])));
  state.names.mockImplementation(() => slowly(undefined));
  await refusedInTime(suggest('club', 'slow', 'Nor', 'es'));
  await vi.advanceTimersByTimeAsync(10_000);
});

it('requests that stop waiting do not leave one database read each behind', async () => {
  vi.advanceTimersByTime(3_600_000);
  state.loaded = false;
  state.days.mockReturnValue(NEVER);
  for (let i = 0; i < 4; i += 1) await refusedInTime(suggest('club', `cold-${i}`, 'Nor'));
  expect(state.days).toHaveBeenCalledTimes(1);
  // One that hangs is not waited for for ever.
  await vi.advanceTimersByTimeAsync(5_000);
  state.days.mockResolvedValue(new Map([['d', { list: { kind: 'club', release: 'cold-1' } }]]));
  expect(await suggest('club', 'cold-1', 'Nor')).toHaveLength(1);
});
