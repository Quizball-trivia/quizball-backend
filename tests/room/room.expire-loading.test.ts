import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({ getMatch: vi.fn(), withTx: vi.fn(async () => null) }));
const russian = vi.hoisted(() => ({ version: vi.fn(async (): Promise<string | null> => null), index: vi.fn() }));
vi.mock('../../src/modules/room/room.repo.js', () => ({ roomRepo: repo }));
vi.mock('../../src/modules/footballers/footballers.russian.js', async (original) => ({
  ...await original<typeof import('../../src/modules/footballers/footballers.russian.js')>(), activeRussianVersion: () => russian.version(), russianIndex: russian.index,
}));
vi.mock('../../src/modules/footballers/footballers.greek.js', async (original) => ({
  ...await original<typeof import('../../src/modules/footballers/footballers.greek.js')>(), activeGreekVersion: async () => null,
}));

afterEach(() => { vi.useRealTimers(); });

const unavailable = { code: 'room_content_unavailable' };
let roomService: typeof import('../../src/modules/room/room.service.js')['roomService'];
beforeEach(async () => {
  vi.resetModules();
  ({ roomService } = await import('../../src/modules/room/room.service.js'));
  vi.useFakeTimers();
  repo.getMatch.mockReset();
  repo.withTx.mockClear();
  russian.version.mockReset().mockResolvedValue(null);
});

/** Tries like the timer scheduler: again a second after each refusal. */
async function retried(matchId: string, forMs: number): Promise<void> {
  const until = Date.now() + forMs;
  while (Date.now() < until && repo.withTx.mock.calls.length === 0) {
    const attempt = roomService.expire(matchId, 1).catch((error: unknown) => { expect(error).toMatchObject(unavailable); });
    await vi.advanceTimersByTimeAsync(1_000);
    await attempt;
  }
}

it('a deadline whose content is still loading gives its worker back and runs once it is there', async () => {
  let loaded!: (row: null) => void;
  repo.getMatch.mockReturnValue(new Promise((resolve) => { loaded = resolve; }));
  await retried('m1', 2_500);
  expect(repo.getMatch).toHaveBeenCalledTimes(1);
  expect(repo.withTx).not.toHaveBeenCalled();
  loaded(null);
  await retried('m1', 1_000);
  expect(repo.withTx).toHaveBeenCalledTimes(1);
});

it('a preparation that ends just after the wait serves the next try, however slow each one is', async () => {
  // An optional name list that fails slowly every time, and a match that ended meanwhile (its content is not kept).
  russian.version.mockImplementation(() => new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('slow')), 800); }));
  repo.getMatch.mockResolvedValue(null);
  await retried('slow', 20_000);
  expect(repo.withTx).toHaveBeenCalledTimes(1);
  expect(russian.version).toHaveBeenCalledTimes(1);
  expect(repo.getMatch).toHaveBeenCalledTimes(1);
});

it('one read that hangs does not hold the match: a later try reads again, and few reads pile up', async () => {
  repo.getMatch.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValue(null);
  const started = Date.now();
  await retried('m2', 45_000);
  expect(repo.withTx).toHaveBeenCalledTimes(1);
  expect(Date.now() - started).toBeLessThan(5_000);

  repo.withTx.mockClear();
  repo.getMatch.mockReset().mockReturnValue(new Promise(() => undefined));
  await retried('m3', 45_000);
  expect(repo.getMatch.mock.calls.length).toBeLessThanOrEqual(4);
});

it('a full batch of rooms whose content is loading leaves the timer workers free for other games', async () => {
  repo.getMatch.mockReturnValue(new Promise(() => undefined));
  const rooms = Array.from({ length: 100 }, (_, i) => `cold-${i}`);
  const started = Date.now();
  let took = Infinity;
  const workers = Promise.all(Array.from({ length: 4 }, async () => {
    for (let room = rooms.shift(); room; room = rooms.shift()) await expect(roomService.expire(room, 1)).rejects.toMatchObject(unavailable);
  })).then(() => { took = Date.now() - started; });
  await vi.advanceTimersByTimeAsync(60_000);
  await workers;
  expect(took).toBeLessThan(2_000);
});

it('rooms that waited for one list do not all read the database when it is there', async () => {
  let listLoaded!: () => void;
  russian.version.mockResolvedValue('v1');
  russian.index.mockReturnValue(new Promise<void>((resolve) => { listLoaded = resolve; }));
  let reading = 0;
  let most = 0;
  repo.getMatch.mockImplementation(async () => {
    reading += 1;
    most = Math.max(most, reading);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    reading -= 1;
    return null;
  });
  const waiting = Array.from({ length: 100 }, (_, i) => `room-${i}`);
  const done = new Set<string>();
  /** The four timer workers, over whatever is still due. */
  const batch = async () => {
    const due = waiting.filter((id) => !done.has(id));
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let id = due.shift(); id; id = due.shift()) {
        const room = id;
        await roomService.expire(room, 1).then(() => { done.add(room); }, (error: unknown) => { expect(error).toMatchObject(unavailable); });
      }
    }));
  };
  const first = batch();
  await vi.advanceTimersByTimeAsync(3_000);
  await first;
  expect(done.size).toBe(0);
  listLoaded();
  await vi.advanceTimersByTimeAsync(1_000);
  const second = batch();
  await vi.advanceTimersByTimeAsync(3_000);
  await second;
  expect(done.size).toBe(100);
  expect(most).toBeLessThanOrEqual(7);
});

it('slow version lookups before the match read do not pile up either', async () => {
  let reading = 0;
  let most = 0;
  russian.version.mockImplementation(async () => {
    reading += 1;
    most = Math.max(most, reading);
    await new Promise((resolve) => { setTimeout(resolve, 800); });
    reading -= 1;
    return null;
  });
  repo.getMatch.mockResolvedValue(null);
  const rooms = Array.from({ length: 20 }, (_, i) => `slow-${i}`);
  const workers = Promise.all(Array.from({ length: 4 }, async () => {
    for (let room = rooms.shift(); room; room = rooms.shift()) await roomService.expire(room, 1).catch(() => undefined);
  }));
  await vi.advanceTimersByTimeAsync(10_000);
  await workers;
  expect(most).toBeLessThanOrEqual(5);
});

it('reads that hang never take more than a few places', async () => {
  repo.getMatch.mockReturnValue(new Promise(() => undefined));
  for (let second = 0; second < 60; second += 1) {
    const attempts = Array.from({ length: 4 }, (_, i) => roomService.expire(`hung-${(second * 4 + i) % 100}`, 1).catch(() => undefined));
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(attempts);
  }
  expect(repo.getMatch).toHaveBeenCalledTimes(7);
});
